use axum::body::Bytes;
use axum::extract::{Extension, State};
use axum::http::HeaderMap;
use axum::response::Response;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::auth::AuthenticatedUser;
use crate::connect::{ConnectCode, ConnectCodec, ConnectError};
use crate::db::{self, TodoRecord};
use crate::proto::datetime_to_proto_timestamp;
use crate::proto::orchestration::v1::{
    CreateTodoBatchRequest, CreateTodoBatchResponse, GetOrchestrationRequest,
    GetOrchestrationResponse, OrchestrationRun, OrchestrationStatus,
};
use crate::proto::todo::v1::Todo;
use crate::AppState;

use super::{
    validate_request_id, DomainRejection, OrchestrationRecord, OrchestrationStep,
    OrchestrationWorkflow, StepError, StepFuture,
};

pub const CREATE_TODO_BATCH_OPERATION: &str = "todo.v1.create_batch";
pub const MAX_TODO_BATCH_SIZE: usize = 20;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CreatedTodoStepOutput {
    id: Uuid,
    tenant_id: Uuid,
    created_by_user_id: String,
    title: String,
    completed: bool,
    created_at: String,
    updated_at: String,
}

struct CreateTodoStep {
    name: String,
    title: String,
}

impl OrchestrationStep for CreateTodoStep {
    fn name(&self) -> &str {
        &self.name
    }

    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        tenant_id: Uuid,
        caller_user_id: &'a str,
    ) -> StepFuture<'a, Result<Value, StepError>> {
        Box::pin(async move {
            let title = match db::validate_todo_title(&self.title) {
                Ok(t) => t,
                Err(err) => {
                    return Err(StepError::Rejected(DomainRejection::new(
                        err.code,
                        err.message,
                    )));
                }
            };

            let row = sqlx::query_as::<_, TodoRecord>(
                r#"
                INSERT INTO app.todos (tenant_id, created_by_user_id, title)
                VALUES ($1, $2, $3)
                RETURNING id, tenant_id, created_by_user_id, title, completed, created_at, updated_at
                "#,
            )
            .bind(tenant_id)
            .bind(caller_user_id)
            .bind(&title)
            .fetch_one(conn)
            .await?;

            let out = CreatedTodoStepOutput {
                id: row.id,
                tenant_id: row.tenant_id,
                created_by_user_id: row.created_by_user_id,
                title: row.title,
                completed: row.completed,
                created_at: row.created_at.to_rfc3339(),
                updated_at: row.updated_at.to_rfc3339(),
            };
            serde_json::to_value(out)
                .map_err(|err| StepError::Unavailable(format!("serialize todo output: {err}")))
        })
    }

    fn undo<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        tenant_id: Uuid,
        _caller_user_id: &'a str,
        result: &'a Value,
    ) -> StepFuture<'a, Result<(), StepError>> {
        Box::pin(async move {
            let out: CreatedTodoStepOutput = serde_json::from_value(result.clone())
                .map_err(|err| StepError::Unavailable(format!("parse todo step output: {err}")))?;
            sqlx::query("DELETE FROM app.todos WHERE id = $1 AND tenant_id = $2")
                .bind(out.id)
                .bind(tenant_id)
                .execute(conn)
                .await?;
            Ok(())
        })
    }
}

pub struct CreateTodoBatchWorkflow;

impl OrchestrationWorkflow for CreateTodoBatchWorkflow {
    fn operation(&self) -> &str {
        CREATE_TODO_BATCH_OPERATION
    }

    fn build_steps(
        &self,
        _caller_user_id: &str,
        request_payload: &Value,
    ) -> Result<Vec<Box<dyn OrchestrationStep>>, ConnectError> {
        let titles = request_payload
            .get("titles")
            .and_then(Value::as_array)
            .ok_or_else(|| ConnectError::invalid_argument("titles array is required"))?;
        if titles.is_empty() || titles.len() > MAX_TODO_BATCH_SIZE {
            return Err(ConnectError::invalid_argument(format!(
                "titles must contain between 1 and {MAX_TODO_BATCH_SIZE} items"
            )));
        }
        let mut steps: Vec<Box<dyn OrchestrationStep>> = Vec::with_capacity(titles.len());
        for (idx, item) in titles.iter().enumerate() {
            let title = item
                .as_str()
                .ok_or_else(|| ConnectError::invalid_argument("each title must be a string"))?;
            steps.push(Box::new(CreateTodoStep {
                name: format!("create_todo_{idx}"),
                title: title.to_string(),
            }));
        }
        Ok(steps)
    }

    fn build_response(&self, step_outputs: &[Value]) -> Result<Value, ConnectError> {
        Ok(json!({ "todos": step_outputs }))
    }
}

fn status_str_to_proto(status: &str) -> OrchestrationStatus {
    match status {
        "running" => OrchestrationStatus::Running,
        "completed" => OrchestrationStatus::Completed,
        "compensating" => OrchestrationStatus::Compensating,
        "rejected" => OrchestrationStatus::Rejected,
        "failed" => OrchestrationStatus::Failed,
        _ => OrchestrationStatus::Unspecified,
    }
}

fn record_to_proto(record: OrchestrationRecord) -> OrchestrationRun {
    OrchestrationRun {
        tenant_id: record.tenant_id.to_string(),
        request_id: record.request_id,
        operation: record.operation,
        status: status_str_to_proto(&record.status) as i32,
        error_code: record.error_code.unwrap_or_default(),
        error_message: record.error_message.unwrap_or_default(),
        error_reason: record.error_reason.unwrap_or_default(),
        created_at: Some(datetime_to_proto_timestamp(record.created_at)),
        updated_at: Some(datetime_to_proto_timestamp(record.updated_at)),
    }
}

pub async fn get_orchestration(
    State(state): State<AppState>,
    Extension(AuthenticatedUser(claims)): Extension<AuthenticatedUser>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ConnectError> {
    let codec = ConnectCodec::from_headers(&headers)?;
    let req: GetOrchestrationRequest = codec.decode(&body)?;
    let request_id = validate_request_id(&req.request_id)?;

    let tenant = db::resolve_and_authorize_tenant(
        &state.pool,
        &claims,
        &req.tenant_id,
        state.auto_create_personal_tenant,
    )
    .await?;

    let Some(record) = state.orchestration.get_run(tenant.id, &request_id).await? else {
        return Err(ConnectError::not_found("orchestration run not found"));
    };

    codec.encode_response(&GetOrchestrationResponse {
        run: Some(record_to_proto(record)),
    })
}

pub async fn create_todo_batch(
    State(state): State<AppState>,
    Extension(AuthenticatedUser(claims)): Extension<AuthenticatedUser>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ConnectError> {
    let codec = ConnectCodec::from_headers(&headers)?;
    let req: CreateTodoBatchRequest = codec.decode(&body)?;
    let request_id = validate_request_id(&req.request_id)?;
    if req.titles.is_empty() || req.titles.len() > MAX_TODO_BATCH_SIZE {
        return Err(ConnectError::invalid_argument(format!(
            "titles must contain between 1 and {MAX_TODO_BATCH_SIZE} items"
        )));
    }

    let tenant = db::resolve_and_authorize_tenant(
        &state.pool,
        &claims,
        &req.tenant_id,
        state.auto_create_personal_tenant,
    )
    .await?;

    let payload = json!({ "titles": req.titles });
    let result = state
        .orchestration
        .execute(
            tenant.id,
            &claims.sub,
            &request_id,
            CREATE_TODO_BATCH_OPERATION,
            &payload,
        )
        .await?;

    let raw_todos = result
        .get("todos")
        .and_then(Value::as_array)
        .ok_or_else(|| ConnectError::new(ConnectCode::Internal, "missing todos output"))?;
    let mut todos = Vec::with_capacity(raw_todos.len());
    for item in raw_todos {
        let out: CreatedTodoStepOutput = serde_json::from_value(item.clone()).map_err(|err| {
            tracing::error!(error = %err, "failed to decode todo batch output");
            ConnectError::internal("internal server error")
        })?;
        let created_at = chrono::DateTime::parse_from_rfc3339(&out.created_at)
            .map(|dt| datetime_to_proto_timestamp(dt.with_timezone(&chrono::Utc)))
            .ok();
        let updated_at = chrono::DateTime::parse_from_rfc3339(&out.updated_at)
            .map(|dt| datetime_to_proto_timestamp(dt.with_timezone(&chrono::Utc)))
            .ok();
        todos.push(Todo {
            id: out.id.to_string(),
            tenant_id: out.tenant_id.to_string(),
            created_by_user_id: out.created_by_user_id,
            title: out.title,
            completed: out.completed,
            created_at,
            updated_at,
        });
    }

    codec.encode_response(&CreateTodoBatchResponse { request_id, todos })
}
