use std::collections::{HashMap, HashSet};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD_NO_PAD;
use base64::Engine as _;
use chrono::{DateTime, Utc};
use prost::Message;
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use sqlx::{PgConnection, PgPool};
use std::future::Future;
use tokio::sync::watch;
use tokio::time::Instant;
use tracing::Instrument as _;
use uuid::Uuid;

use crate::connect::{ConnectCode, ConnectError, ERROR_REASON_TYPE};
use crate::proto::common::v1::ErrorReason;
use crate::{db, Domain};

use super::{
    canonical_json, rpc::CreateTodoBatchWorkflow, validate_request_id, DEFAULT_LEASE_DURATION,
    ERROR_REASON_IN_PROGRESS, ERROR_REASON_REQUEST_CONFLICT, MAX_OPERATION_CHARS,
};

/// Prefix of the step names under which the results of undo operations are stored.
const UNDO_PREFIX: &str = "undo:";
/// `app.orchestration_step_results.step_name` holds 128 characters, including `UNDO_PREFIX`.
const MAX_STEP_NAME_CHARS: usize = 128 - UNDO_PREFIX.len();

/// PostgreSQL ends the transaction of a step that sends nothing for this long, which frees its locks.
/// Without it, an instance that gets no CPU after its response (Cloud Run with `cpu_idle = true`) or
/// that lost its network would block the same step on every other instance.
const STEP_IDLE_TIMEOUT: &str = "15s";

pub type StepFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DomainRejection {
    pub code: ConnectCode,
    pub message: String,
    pub reason: Option<String>,
}

impl DomainRejection {
    pub fn new(code: ConnectCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            reason: None,
        }
    }

    pub fn with_reason(mut self, reason: impl Into<String>) -> Self {
        let trimmed = reason.into();
        if !trimmed.trim().is_empty() {
            self.reason = Some(trimmed);
        }
        self
    }

    pub fn into_connect_error(self) -> ConnectError {
        let err = ConnectError::new(self.code, self.message);
        match self.reason {
            Some(reason) if !reason.trim().is_empty() => err.with_reason(reason),
            _ => err,
        }
    }

    fn from_stored(code: Option<String>, message: Option<String>, reason: Option<String>) -> Self {
        let parsed = match code.as_deref() {
            Some("invalid_argument") => ConnectCode::InvalidArgument,
            Some("not_found") => ConnectCode::NotFound,
            Some("already_exists") => ConnectCode::AlreadyExists,
            Some("permission_denied") => ConnectCode::PermissionDenied,
            Some("unauthenticated") => ConnectCode::Unauthenticated,
            Some("unavailable") => ConnectCode::Unavailable,
            Some("internal") => ConnectCode::Internal,
            _ => ConnectCode::Aborted,
        };
        Self {
            code: parsed,
            message: message.unwrap_or_else(|| "operation rejected".to_string()),
            reason: reason.filter(|s| !s.trim().is_empty()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StepError {
    /// The domain refuses the step: the finished steps are undone and the caller gets the rejection.
    Rejected(DomainRejection),
    /// The step could not run now and is tried again. The text is logged, not sent to the caller.
    Unavailable(String),
}

/// For the statements of a step or of a function that it shares with an RPC. Data that PostgreSQL
/// refuses (SQLSTATE class 22, "data exception", and 23, "integrity constraint violation") is
/// refused again on every retry, so it is a rejection. Everything else counts as an outage.
impl From<sqlx::Error> for StepError {
    fn from(err: sqlx::Error) -> Self {
        let sqlstate = err.as_database_error().and_then(|db_err| db_err.code());
        let rejection = match sqlstate.as_deref().and_then(|code| code.get(..2)) {
            Some("22") => DomainRejection::new(
                ConnectCode::InvalidArgument,
                "the request contains a value that the database does not accept",
            ),
            Some("23") => DomainRejection::new(
                ConnectCode::Aborted,
                "the request conflicts with the current data",
            ),
            _ => return Self::Unavailable(err.to_string()),
        };
        tracing::warn!(error = %err, "database refused the data of a domain operation");
        Self::Rejected(rejection)
    }
}

impl From<ConnectError> for StepError {
    fn from(err: ConnectError) -> Self {
        match err.code {
            ConnectCode::Unavailable | ConnectCode::Internal => Self::Unavailable(err.message),
            code => {
                let reason = connect_error_reason(&err);
                Self::Rejected(DomainRejection {
                    code,
                    message: err.message,
                    reason,
                })
            }
        }
    }
}

/// For an RPC that runs the same domain function as a step.
impl From<StepError> for ConnectError {
    fn from(err: StepError) -> Self {
        match err {
            StepError::Rejected(rejection) => rejection.into_connect_error(),
            StepError::Unavailable(cause) => {
                tracing::error!(error = %cause, "domain operation failed");
                Self::unavailable("service temporarily unavailable")
            }
        }
    }
}

/// The reason that `ConnectError::with_reason` attached to `err`.
fn connect_error_reason(err: &ConnectError) -> Option<String> {
    err.details
        .iter()
        .filter(|detail| detail.type_name == ERROR_REASON_TYPE)
        .filter_map(|detail| STANDARD_NO_PAD.decode(&detail.value).ok())
        .filter_map(|raw| ErrorReason::decode(raw.as_slice()).ok())
        .map(|detail| detail.reason)
        .find(|reason| !reason.trim().is_empty())
}

/// For the statements of `run_idempotent_step` itself: their failure is never a domain rejection.
fn bookkeeping_error(err: sqlx::Error) -> StepError {
    StepError::Unavailable(err.to_string())
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct OrchestrationRecord {
    pub tenant_id: Uuid,
    pub request_id: String,
    pub operation: String,
    pub request_payload: String,
    pub status: String,
    pub caller_user_id: String,
    pub response_payload: Option<String>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub error_reason: Option<String>,
    pub lease_expires_at: DateTime<Utc>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, sqlx::FromRow)]
struct StepResultRow {
    status: String,
    result_payload: Option<String>,
    error_code: Option<String>,
    error_message: Option<String>,
    error_reason: Option<String>,
}

/// What a step knows about its run. A field that is added later does not change the steps of a
/// project.
#[derive(Debug, Clone, Copy)]
pub struct StepContext<'a> {
    pub tenant_id: Uuid,
    pub request_id: &'a str,
    pub caller_user_id: &'a str,
    /// The stored results of the steps before this one, in order.
    pub outputs: &'a [Value],
}

pub trait OrchestrationStep: Send + Sync {
    /// Unique within the workflow, 1 to 123 characters, and not starting with `undo:`. Results are
    /// stored under this name, so keep it stable while runs are unfinished.
    fn name(&self) -> &str;

    /// Changes the data of one domain through `conn`, the transaction that also stores the result.
    ///
    /// Take the results of earlier steps from `ctx.outputs`, not from state that the steps share: a
    /// run that resumes after an outage skips finished steps.
    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        ctx: StepContext<'a>,
    ) -> StepFuture<'a, Result<Value, StepError>>;

    /// Undoes `run`, given its stored result. There is no way back from here: every error, also a
    /// rejection, leaves the run unfinished, and the undo is tried again.
    fn undo<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        tenant_id: Uuid,
        caller_user_id: &'a str,
        result: &'a Value,
    ) -> StepFuture<'a, Result<(), StepError>>;
}

pub trait OrchestrationWorkflow: Send + Sync {
    fn operation(&self) -> &str;

    /// Checks the request and lists its steps. An error refuses the request before anything is
    /// stored. A retry calls this again, so the same request must give the same steps.
    fn build_steps(
        &self,
        caller_user_id: &str,
        request_payload: &Value,
    ) -> Result<Vec<Box<dyn OrchestrationStep>>, ConnectError>;

    fn build_response(&self, step_outputs: &[Value]) -> Result<Value, ConnectError>;
}

/// Runs a single domain operation exactly once per `(tenant_id, request_id, step_name)`. The run
/// `(tenant_id, request_id)` must exist in `app.orchestrations`.
///
/// The domain mutation and its stored result in `app.orchestration_step_results` commit in the
/// same tenant-scoped RLS transaction. Domain rejections roll back only the `SAVEPOINT` so the
/// rejection itself is persisted; transient `StepError::Unavailable` errors roll back the whole
/// transaction so the next retry executes the step cleanly.
pub async fn run_idempotent_step<T, F>(
    pool: &PgPool,
    tenant_id: Uuid,
    request_id: &str,
    step_name: &str,
    work: F,
) -> Result<T, StepError>
where
    T: Serialize + DeserializeOwned,
    F: AsyncFnOnce(&mut PgConnection) -> Result<T, StepError>,
{
    let mut tx = db::begin_tenant_tx(pool, tenant_id).await?;
    sqlx::query("SELECT set_config('idle_in_transaction_session_timeout', $1, true)")
        .bind(STEP_IDLE_TIMEOUT)
        .execute(&mut *tx)
        .await
        .map_err(bookkeeping_error)?;
    let lock_key = format!("{tenant_id}:{request_id}:{step_name}");
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(&lock_key)
        .execute(&mut *tx)
        .await
        .map_err(bookkeeping_error)?;

    if let Some(existing) = sqlx::query_as::<_, StepResultRow>(
        r#"
        SELECT status, result_payload, error_code, error_message, error_reason
        FROM app.orchestration_step_results
        WHERE tenant_id = $1 AND request_id = $2 AND step_name = $3
        "#,
    )
    .bind(tenant_id)
    .bind(request_id)
    .bind(step_name)
    .fetch_optional(&mut *tx)
    .await
    .map_err(bookkeeping_error)?
    {
        tx.commit().await.map_err(bookkeeping_error)?;
        return match existing.status.as_str() {
            "succeeded" => {
                let raw = existing
                    .result_payload
                    .unwrap_or_else(|| "null".to_string());
                serde_json::from_str::<T>(&raw).map_err(|err| {
                    StepError::Unavailable(format!("corrupt stored step result: {err}"))
                })
            }
            "rejected" => Err(StepError::Rejected(DomainRejection::from_stored(
                existing.error_code,
                existing.error_message,
                existing.error_reason,
            ))),
            other => Err(StepError::Unavailable(format!(
                "unexpected stored step status: {other}"
            ))),
        };
    }

    sqlx::query("SAVEPOINT orchestration_step")
        .execute(&mut *tx)
        .await
        .map_err(bookkeeping_error)?;

    match work(&mut tx).await {
        Ok(value) => {
            sqlx::query("RELEASE SAVEPOINT orchestration_step")
                .execute(&mut *tx)
                .await
                .map_err(bookkeeping_error)?;
            let serialized = serde_json::to_string(&value)
                .map_err(|err| StepError::Unavailable(format!("serialize step result: {err}")))?;
            sqlx::query(
                r#"
                INSERT INTO app.orchestration_step_results
                    (tenant_id, request_id, step_name, status, result_payload)
                VALUES ($1, $2, $3, 'succeeded', $4)
                "#,
            )
            .bind(tenant_id)
            .bind(request_id)
            .bind(step_name)
            .bind(serialized)
            .execute(&mut *tx)
            .await
            .map_err(bookkeeping_error)?;
            tx.commit().await.map_err(bookkeeping_error)?;
            Ok(value)
        }
        Err(StepError::Rejected(rej)) => {
            sqlx::query("ROLLBACK TO SAVEPOINT orchestration_step")
                .execute(&mut *tx)
                .await
                .map_err(bookkeeping_error)?;
            sqlx::query("RELEASE SAVEPOINT orchestration_step")
                .execute(&mut *tx)
                .await
                .map_err(bookkeeping_error)?;
            sqlx::query(
                r#"
                INSERT INTO app.orchestration_step_results
                    (tenant_id, request_id, step_name, status, error_code, error_message, error_reason)
                VALUES ($1, $2, $3, 'rejected', $4, $5, $6)
                "#,
            )
            .bind(tenant_id)
            .bind(request_id)
            .bind(step_name)
            .bind(rej.code.as_str())
            .bind(&rej.message)
            .bind(rej.reason.as_deref())
            .execute(&mut *tx)
            .await
            .map_err(bookkeeping_error)?;
            tx.commit().await.map_err(bookkeeping_error)?;
            Err(StepError::Rejected(rej))
        }
        Err(StepError::Unavailable(msg)) => {
            // Dropping `tx` rolls back the entire transaction without storing a step result.
            drop(tx);
            Err(StepError::Unavailable(msg))
        }
    }
}

type InFlightKey = (Uuid, String);
type InFlightResult = Result<Value, ConnectError>;
type InFlightMap = HashMap<InFlightKey, watch::Receiver<Option<InFlightResult>>>;

struct InFlightGuard {
    map: Arc<Mutex<InFlightMap>>,
    key: InFlightKey,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.map.lock() {
            guard.remove(&self.key);
        }
    }
}

pub struct OrchestrationRuntime {
    pool: PgPool,
    caller_timeout: Duration,
    lease_duration: Duration,
    workflows: HashMap<String, Arc<dyn OrchestrationWorkflow>>,
    in_flight: Arc<Mutex<InFlightMap>>,
}

impl OrchestrationRuntime {
    pub fn new(pool: PgPool, caller_timeout: Duration) -> Self {
        Self {
            pool,
            caller_timeout,
            lease_duration: DEFAULT_LEASE_DURATION,
            workflows: HashMap::new(),
            in_flight: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn with_default_workflows(pool: PgPool, caller_timeout: Duration) -> Self {
        let mut runtime = Self::new(pool, caller_timeout);
        runtime.register_workflow(Arc::new(CreateTodoBatchWorkflow));
        runtime
    }

    /// Registers the workflows of the domain crates.
    pub fn with_domains(mut self, domains: &[Domain]) -> Self {
        for workflow in domains.iter().flat_map(|domain| &domain.workflows) {
            self.register_workflow(Arc::clone(workflow));
        }
        self
    }

    pub fn with_lease_duration(mut self, lease_duration: Duration) -> Self {
        self.lease_duration = lease_duration;
        self
    }

    /// Panics if the operation already has a workflow. The requests of one would otherwise run the steps
    /// of the other.
    pub fn register_workflow(&mut self, workflow: Arc<dyn OrchestrationWorkflow>) {
        let operation = workflow.operation().to_string();
        assert!(
            !self.workflows.contains_key(&operation),
            "two workflows have the operation `{operation}`"
        );
        self.workflows.insert(operation, workflow);
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    pub async fn get_run(
        &self,
        tenant_id: Uuid,
        request_id: &str,
    ) -> Result<Option<OrchestrationRecord>, ConnectError> {
        let request_id = validate_request_id(request_id)?;
        let mut tx = db::begin_tenant_tx(&self.pool, tenant_id).await?;
        let record = sqlx::query_as::<_, OrchestrationRecord>(
            r#"
            SELECT tenant_id, request_id, operation, request_payload, status, caller_user_id,
                   response_payload, error_code, error_message, error_reason,
                   lease_expires_at, created_at, updated_at
            FROM app.orchestrations
            WHERE tenant_id = $1 AND request_id = $2
            "#,
        )
        .bind(tenant_id)
        .bind(&request_id)
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(record)
    }

    /// Starts or resumes an orchestration run inside `tenant_id`.
    ///
    /// If the run takes longer than `self.caller_timeout`, this method returns Connect
    /// `unavailable` with reason `"orchestration_in_progress"` before `apps/web`'s 10 s limit
    /// while the spawned task continues executing in the background.
    pub async fn execute(
        self: &Arc<Self>,
        tenant_id: Uuid,
        caller_user_id: &str,
        request_id: &str,
        operation: &str,
        request_payload: &Value,
    ) -> Result<Value, ConnectError> {
        let request_id = validate_request_id(request_id)?;
        let operation = operation.trim();
        if operation.is_empty() || operation.chars().count() > MAX_OPERATION_CHARS {
            return Err(ConnectError::invalid_argument(
                "operation must be between 1 and 128 characters",
            ));
        }
        let Some(workflow) = self.workflows.get(operation) else {
            return Err(ConnectError::invalid_argument(format!(
                "unknown orchestration operation '{operation}'"
            )));
        };

        let deadline = Instant::now() + self.caller_timeout;
        let canonical_payload = canonical_json(request_payload);
        let accept = async {
            match build_checked_steps(workflow.as_ref(), caller_user_id, request_payload) {
                Ok(_) => {
                    self.insert_or_load_run(
                        tenant_id,
                        &request_id,
                        operation,
                        &canonical_payload,
                        caller_user_id,
                    )
                    .await
                }
                // Do not store a request that can never run. An ID that is in use still gets its
                // conflict or its stored outcome.
                Err(invalid) => self.get_run(tenant_id, &request_id).await?.ok_or(invalid),
            }
        };
        let record = tokio::time::timeout_at(deadline, accept)
            .await
            .map_err(|_| {
                tracing::warn!("timed out while storing an orchestration request");
                ConnectError::unavailable("service temporarily unavailable")
            })??;

        if record.operation != operation
            || record.request_payload != canonical_payload
            || record.caller_user_id != caller_user_id
        {
            return Err(
                ConnectError::aborted("request_id already used for a different request")
                    .with_reason(ERROR_REASON_REQUEST_CONFLICT),
            );
        }

        if let Some(terminal) = terminal_result(&record) {
            return terminal;
        }

        let rx = self.spawn_or_attach(tenant_id, request_id);
        await_in_flight(rx, deadline).await
    }

    /// Resumes an existing orchestration run strictly inside `tenant_id` (used by recovery).
    pub async fn resume_in_tenant(
        self: &Arc<Self>,
        tenant_id: Uuid,
        request_id: &str,
    ) -> Result<Value, ConnectError> {
        let request_id = validate_request_id(request_id)?;
        let Some(record) = self.get_run(tenant_id, &request_id).await? else {
            return Err(ConnectError::not_found("orchestration run not found"));
        };
        if let Some(terminal) = terminal_result(&record) {
            return terminal;
        }
        let rx = self.spawn_or_attach(tenant_id, request_id);
        await_in_flight(rx, Instant::now() + self.caller_timeout).await
    }

    fn spawn_or_attach(
        self: &Arc<Self>,
        tenant_id: Uuid,
        request_id: String,
    ) -> watch::Receiver<Option<InFlightResult>> {
        let key = (tenant_id, request_id.clone());
        let (tx, rx) = {
            let mut map = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = map.get(&key) {
                return existing.clone();
            }
            let (tx, rx) = watch::channel(None);
            map.insert(key.clone(), rx.clone());
            (tx, rx)
        };

        let runtime = Arc::clone(self);
        let in_flight = Arc::clone(&self.in_flight);
        // A spawned task does not inherit the span of the request, and recovery has none.
        let span = tracing::error_span!("orchestration", %tenant_id, request_id);
        let run = async move {
            let _guard = InFlightGuard {
                map: in_flight,
                key,
            };
            let result = runtime.drive_orchestration(tenant_id, &request_id).await;
            let _ = tx.send(Some(result));
        };
        tokio::spawn(run.instrument(span));
        rx
    }

    async fn insert_or_load_run(
        &self,
        tenant_id: Uuid,
        request_id: &str,
        operation: &str,
        canonical_payload: &str,
        caller_user_id: &str,
    ) -> Result<OrchestrationRecord, ConnectError> {
        let mut tx = db::begin_tenant_tx(&self.pool, tenant_id).await?;
        let inserted = sqlx::query_as::<_, OrchestrationRecord>(
            r#"
            INSERT INTO app.orchestrations
                (tenant_id, request_id, operation, request_payload, status, caller_user_id)
            VALUES ($1, $2, $3, $4, 'running', $5)
            ON CONFLICT (tenant_id, request_id) DO NOTHING
            RETURNING tenant_id, request_id, operation, request_payload, status, caller_user_id,
                      response_payload, error_code, error_message, error_reason,
                      lease_expires_at, created_at, updated_at
            "#,
        )
        .bind(tenant_id)
        .bind(request_id)
        .bind(operation)
        .bind(canonical_payload)
        .bind(caller_user_id)
        .fetch_optional(&mut *tx)
        .await?;

        let record = if let Some(row) = inserted {
            row
        } else {
            sqlx::query_as::<_, OrchestrationRecord>(
                r#"
                SELECT tenant_id, request_id, operation, request_payload, status, caller_user_id,
                       response_payload, error_code, error_message, error_reason,
                       lease_expires_at, created_at, updated_at
                FROM app.orchestrations
                WHERE tenant_id = $1 AND request_id = $2
                "#,
            )
            .bind(tenant_id)
            .bind(request_id)
            .fetch_one(&mut *tx)
            .await?
        };
        tx.commit().await?;
        Ok(record)
    }

    async fn renew_lease(&self, tenant_id: Uuid, request_id: &str) -> Result<(), ConnectError> {
        let lease_secs = self.lease_duration.as_secs_f64();
        let mut tx = db::begin_tenant_tx(&self.pool, tenant_id).await?;
        sqlx::query(
            r#"
            UPDATE app.orchestrations
            SET lease_expires_at = now() + make_interval(secs => $3),
                updated_at = now()
            WHERE tenant_id = $1 AND request_id = $2
              AND status IN ('running', 'compensating')
            "#,
        )
        .bind(tenant_id)
        .bind(request_id)
        .bind(lease_secs)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    async fn expire_lease(&self, tenant_id: Uuid, request_id: &str) {
        let Ok(mut tx) = db::begin_tenant_tx(&self.pool, tenant_id).await else {
            return;
        };
        let _ = sqlx::query(
            r#"
            UPDATE app.orchestrations
            SET lease_expires_at = now(), updated_at = now()
            WHERE tenant_id = $1 AND request_id = $2
              AND status IN ('running', 'compensating')
            "#,
        )
        .bind(tenant_id)
        .bind(request_id)
        .execute(&mut *tx)
        .await;
        let _ = tx.commit().await;
    }

    async fn mark_compensating(
        &self,
        tenant_id: Uuid,
        request_id: &str,
        rej: &DomainRejection,
    ) -> Result<(), ConnectError> {
        let mut tx = db::begin_tenant_tx(&self.pool, tenant_id).await?;
        sqlx::query(
            r#"
            UPDATE app.orchestrations
            SET status = 'compensating',
                error_code = $3,
                error_message = $4,
                error_reason = $5,
                updated_at = now()
            WHERE tenant_id = $1 AND request_id = $2
              AND status = 'running'
            "#,
        )
        .bind(tenant_id)
        .bind(request_id)
        .bind(rej.code.as_str())
        .bind(&rej.message)
        .bind(rej.reason.as_deref())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    async fn mark_completed(
        &self,
        tenant_id: Uuid,
        request_id: &str,
        response: &Value,
    ) -> Result<(), ConnectError> {
        let response_json = serde_json::to_string(response).map_err(|err| {
            tracing::error!(error = %err, "failed to serialize orchestration response");
            ConnectError::internal("internal server error")
        })?;
        let mut tx = db::begin_tenant_tx(&self.pool, tenant_id).await?;
        sqlx::query(
            r#"
            UPDATE app.orchestrations
            SET status = 'completed',
                response_payload = $3,
                updated_at = now()
            WHERE tenant_id = $1 AND request_id = $2
              AND status = 'running'
            "#,
        )
        .bind(tenant_id)
        .bind(request_id)
        .bind(response_json)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    async fn mark_rejected(
        &self,
        tenant_id: Uuid,
        request_id: &str,
        rej: &DomainRejection,
    ) -> Result<(), ConnectError> {
        let mut tx = db::begin_tenant_tx(&self.pool, tenant_id).await?;
        sqlx::query(
            r#"
            UPDATE app.orchestrations
            SET status = 'rejected',
                error_code = $3,
                error_message = $4,
                error_reason = $5,
                updated_at = now()
            WHERE tenant_id = $1 AND request_id = $2
              AND status IN ('running', 'compensating')
            "#,
        )
        .bind(tenant_id)
        .bind(request_id)
        .bind(rej.code.as_str())
        .bind(&rej.message)
        .bind(rej.reason.as_deref())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    async fn load_succeeded_steps(
        &self,
        tenant_id: Uuid,
        request_id: &str,
    ) -> Result<HashMap<String, Value>, ConnectError> {
        let mut tx = db::begin_tenant_tx(&self.pool, tenant_id).await?;
        let rows: Vec<(String, Option<String>)> = sqlx::query_as(
            r#"
            SELECT step_name, result_payload
            FROM app.orchestration_step_results
            WHERE tenant_id = $1 AND request_id = $2 AND status = 'succeeded'
            "#,
        )
        .bind(tenant_id)
        .bind(request_id)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;

        let mut map = HashMap::with_capacity(rows.len());
        for (name, payload) in rows {
            let parsed = payload
                .as_deref()
                .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                .unwrap_or(Value::Null);
            map.insert(name, parsed);
        }
        Ok(map)
    }

    async fn drive_orchestration(
        &self,
        tenant_id: Uuid,
        request_id: &str,
    ) -> Result<Value, ConnectError> {
        let Some(record) = self.get_run(tenant_id, request_id).await? else {
            return Err(ConnectError::not_found("orchestration run not found"));
        };
        if let Some(terminal) = terminal_result(&record) {
            return terminal;
        }

        // Before anything that can fail for good: recovery takes the oldest leases first, so a run
        // that cannot continue must move behind the others.
        self.renew_lease(tenant_id, request_id).await?;

        let Some(workflow) = self.workflows.get(&record.operation).cloned() else {
            tracing::error!(
                %tenant_id,
                request_id,
                operation = %record.operation,
                "no handler registered for the operation of a stored orchestration"
            );
            return Err(ConnectError::internal(format!(
                "no handler registered for orchestration operation '{}'",
                record.operation
            )));
        };
        let payload: Value = serde_json::from_str(&record.request_payload).map_err(|err| {
            tracing::error!(error = %err, "corrupt orchestration request payload");
            ConnectError::internal("corrupt orchestration request payload")
        })?;
        let steps = build_checked_steps(workflow.as_ref(), &record.caller_user_id, &payload)
            .map_err(|err| {
                tracing::error!(
                    %tenant_id,
                    request_id,
                    operation = %record.operation,
                    error = %err.message,
                    "a stored orchestration request no longer gives its steps"
                );
                ConnectError::internal("internal server error")
            })?;

        if record.status == "running" {
            let mut outputs = Vec::with_capacity(steps.len());
            let mut rejected: Option<DomainRejection> = None;

            for step in &steps {
                let step_name = step.name();
                let caller = record.caller_user_id.as_str();
                let ctx = StepContext {
                    tenant_id,
                    request_id,
                    caller_user_id: caller,
                    outputs: &outputs,
                };
                match run_idempotent_step(
                    &self.pool,
                    tenant_id,
                    request_id,
                    step_name,
                    async |conn| step.run(conn, ctx).await,
                )
                .await
                {
                    Ok(value) => {
                        outputs.push(value);
                        let _ = self.renew_lease(tenant_id, request_id).await;
                    }
                    Err(StepError::Rejected(rej)) => {
                        rejected = Some(rej);
                        break;
                    }
                    Err(StepError::Unavailable(msg)) => {
                        return Err(self
                            .leave_unfinished(tenant_id, request_id, step_name, &msg)
                            .await);
                    }
                }
            }

            if let Some(rej) = rejected {
                if let Err(err) = self.mark_compensating(tenant_id, request_id, &rej).await {
                    self.expire_lease(tenant_id, request_id).await;
                    return Err(err);
                }
                return self
                    .compensate(tenant_id, request_id, &record.caller_user_id, &steps, rej)
                    .await;
            }

            let response = workflow.build_response(&outputs)?;
            self.mark_completed(tenant_id, request_id, &response)
                .await?;
            return Ok(response);
        }

        let rej = DomainRejection::from_stored(
            record.error_code,
            record.error_message,
            record.error_reason,
        );
        self.compensate(tenant_id, request_id, &record.caller_user_id, &steps, rej)
            .await
    }

    async fn compensate(
        &self,
        tenant_id: Uuid,
        request_id: &str,
        caller_user_id: &str,
        steps: &[Box<dyn OrchestrationStep>],
        rejection: DomainRejection,
    ) -> Result<Value, ConnectError> {
        let succeeded = self.load_succeeded_steps(tenant_id, request_id).await?;

        for step in steps.iter().rev() {
            let Some(step_result) = succeeded.get(step.name()) else {
                continue;
            };
            let undo_name = format!("{UNDO_PREFIX}{}", step.name());
            match run_idempotent_step(
                &self.pool,
                tenant_id,
                request_id,
                &undo_name,
                async |conn| {
                    step.undo(conn, tenant_id, caller_user_id, step_result)
                        .await
                        .map_err(|err| match err {
                            // A stored rejection would answer every later attempt, too, and the run
                            // could never finish. Leave no result, so that the undo is tried again.
                            StepError::Rejected(rej) => {
                                StepError::Unavailable(format!("undo rejected: {}", rej.message))
                            }
                            unavailable => unavailable,
                        })
                },
            )
            .await
            {
                Ok(()) => {
                    let _ = self.renew_lease(tenant_id, request_id).await;
                }
                Err(StepError::Unavailable(msg)) => {
                    return Err(self
                        .leave_unfinished(tenant_id, request_id, &undo_name, &msg)
                        .await);
                }
                Err(StepError::Rejected(rej)) => {
                    return Err(self
                        .leave_unfinished(tenant_id, request_id, &undo_name, &rej.message)
                        .await);
                }
            }
        }

        self.mark_rejected(tenant_id, request_id, &rejection)
            .await?;
        Err(rejection.into_connect_error())
    }

    /// Logs why `step_name` failed, lets anyone continue the run at once, and returns the answer for
    /// the caller, which does not contain the text of the failure.
    async fn leave_unfinished(
        &self,
        tenant_id: Uuid,
        request_id: &str,
        step_name: &str,
        cause: &str,
    ) -> ConnectError {
        tracing::warn!(
            %tenant_id,
            request_id,
            step = step_name,
            error = cause,
            "orchestration step failed; the run stays unfinished"
        );
        self.expire_lease(tenant_id, request_id).await;
        ConnectError::unavailable(format!(
            "orchestration step '{step_name}' is temporarily unavailable; retry with the same request_id"
        ))
        .with_reason(ERROR_REASON_IN_PROGRESS)
    }
}

/// Builds the steps of a request and checks their names. Two steps with one name would share one
/// stored result, so the second one would never run.
fn build_checked_steps(
    workflow: &dyn OrchestrationWorkflow,
    caller_user_id: &str,
    request_payload: &Value,
) -> Result<Vec<Box<dyn OrchestrationStep>>, ConnectError> {
    let steps = workflow.build_steps(caller_user_id, request_payload)?;
    let mut names = HashSet::with_capacity(steps.len());
    for step in &steps {
        let name = step.name();
        let valid = !name.trim().is_empty()
            && name.chars().count() <= MAX_STEP_NAME_CHARS
            && !name.starts_with(UNDO_PREFIX)
            && names.insert(name);
        if !valid {
            tracing::error!(
                operation = workflow.operation(),
                step = name,
                "invalid or duplicate orchestration step name"
            );
            return Err(ConnectError::internal("internal server error"));
        }
    }
    Ok(steps)
}

async fn await_in_flight(
    mut rx: watch::Receiver<Option<InFlightResult>>,
    deadline: Instant,
) -> Result<Value, ConnectError> {
    let waited = tokio::time::timeout_at(deadline, rx.wait_for(Option::is_some)).await;
    match waited {
        Ok(Ok(guard)) => guard.clone().unwrap_or_else(|| {
            Err(
                ConnectError::unavailable("orchestration interrupted; retry with same request_id")
                    .with_reason(ERROR_REASON_IN_PROGRESS),
            )
        }),
        Ok(Err(_)) => Err(ConnectError::unavailable(
            "orchestration interrupted; retry with same request_id",
        )
        .with_reason(ERROR_REASON_IN_PROGRESS)),
        Err(_) => Err(ConnectError::unavailable(
            "orchestration still in progress; retry with the same request_id",
        )
        .with_reason(ERROR_REASON_IN_PROGRESS)),
    }
}

fn terminal_result(record: &OrchestrationRecord) -> Option<Result<Value, ConnectError>> {
    match record.status.as_str() {
        "completed" => {
            let parsed = record
                .response_payload
                .as_deref()
                .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                .unwrap_or(Value::Null);
            Some(Ok(parsed))
        }
        "rejected" => Some(Err(DomainRejection::from_stored(
            record.error_code.clone(),
            record.error_message.clone(),
            record.error_reason.clone(),
        )
        .into_connect_error())),
        "failed" => Some(Err(ConnectError::internal(
            record
                .error_message
                .clone()
                .unwrap_or_else(|| "orchestration failed".to_string()),
        ))),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn step_error_keeps_the_code_message_and_reason_of_a_domain_error() {
        let err = ConnectError::already_exists("already a member").with_reason("already_member");
        assert_eq!(
            StepError::from(err),
            StepError::Rejected(
                DomainRejection::new(ConnectCode::AlreadyExists, "already a member")
                    .with_reason("already_member")
            )
        );
        assert_eq!(
            StepError::from(ConnectError::internal("internal server error")),
            StepError::Unavailable("internal server error".to_string())
        );
    }

    #[test]
    fn rpc_that_shares_a_function_with_a_step_returns_the_same_rejection() {
        let refused = ConnectError::aborted("out of stock").with_reason("out_of_stock");
        let err = ConnectError::from(StepError::from(refused.clone()));
        assert_eq!((err.code, err.message), (refused.code, refused.message));
        assert_eq!(err.details, refused.details);

        let outage = ConnectError::from(StepError::Unavailable("relation is missing".to_string()));
        assert_eq!(outage.code, ConnectCode::Unavailable);
        assert!(!outage.message.contains("relation"), "{}", outage.message);
    }

    #[test]
    fn stored_rejection_keeps_every_code() {
        for code in [
            ConnectCode::InvalidArgument,
            ConnectCode::Unauthenticated,
            ConnectCode::PermissionDenied,
            ConnectCode::NotFound,
            ConnectCode::AlreadyExists,
            ConnectCode::Aborted,
            ConnectCode::Unavailable,
            ConnectCode::Internal,
        ] {
            let stored = DomainRejection::from_stored(Some(code.as_str().to_string()), None, None);
            assert_eq!(stored.code, code);
        }
    }
}
