use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::{Extension, State};
use axum::http::StatusCode;
use axum::routing::post;
use axum::Json;
use serde_json::{json, Value};
use sqlx::PgConnection;
use tokio::sync::Notify;
use uuid::Uuid;

use agent_ready_app_api::auth::AuthenticatedUser;
use agent_ready_app_api::connect::{ConnectCode, ConnectError};
use agent_ready_app_api::orchestration::{
    from_payload, run_idempotent_step, run_recovery_pass, DomainRejection, OrchestrationRuntime,
    OrchestrationStep, OrchestrationWorkflow, StepContext, StepError, StepFuture,
    ERROR_REASON_IN_PROGRESS, ERROR_REASON_REQUEST_CONFLICT,
};
use agent_ready_app_api::{db, AppState, Domain};

use api_test_support::{error_reason, logged, TestApp, TestUser};

const TEST_OPERATION: &str = "test.v1.three_step";

struct StepTracker {
    run_counts: Mutex<HashMap<String, usize>>,
    undo_counts: Mutex<HashMap<String, usize>>,
    undo_order: Mutex<Vec<String>>,
    /// Number of remaining transient `Unavailable` failures to inject per step name.
    fail_unavailable: Mutex<HashMap<String, usize>>,
    /// Number of remaining rejections to inject per step name into its undo.
    reject_undo: Mutex<HashMap<String, usize>>,
    /// Optional domain rejection for a named forward step.
    reject_step: Mutex<Option<(String, DomainRejection)>>,
    /// Optional delay before completing a named forward step.
    step_delay: Mutex<Option<(String, Duration)>>,
    /// Optional signal emitted when a named forward step begins executing.
    step_started: Mutex<Option<(String, Arc<Notify>)>>,
}

impl StepTracker {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            run_counts: Mutex::new(HashMap::new()),
            undo_counts: Mutex::new(HashMap::new()),
            undo_order: Mutex::new(Vec::new()),
            fail_unavailable: Mutex::new(HashMap::new()),
            reject_undo: Mutex::new(HashMap::new()),
            reject_step: Mutex::new(None),
            step_delay: Mutex::new(None),
            step_started: Mutex::new(None),
        })
    }

    fn set_fail_unavailable(&self, key: &str, count: usize) {
        self.fail_unavailable
            .lock()
            .unwrap()
            .insert(key.to_string(), count);
    }

    fn set_reject_undo(&self, step: &str, count: usize) {
        self.reject_undo
            .lock()
            .unwrap()
            .insert(step.to_string(), count);
    }

    fn set_reject(&self, step: &str, rej: DomainRejection) {
        *self.reject_step.lock().unwrap() = Some((step.to_string(), rej));
    }

    fn set_delay(&self, step: &str, delay: Duration) {
        *self.step_delay.lock().unwrap() = Some((step.to_string(), delay));
    }

    fn set_step_started_notify(&self, step: &str, notify: Arc<Notify>) {
        *self.step_started.lock().unwrap() = Some((step.to_string(), notify));
    }

    fn run_count(&self, step: &str) -> usize {
        *self.run_counts.lock().unwrap().get(step).unwrap_or(&0)
    }

    fn undo_count(&self, step: &str) -> usize {
        *self.undo_counts.lock().unwrap().get(step).unwrap_or(&0)
    }

    fn undo_order(&self) -> Vec<String> {
        self.undo_order.lock().unwrap().clone()
    }

    fn take_unavailable(&self, key: &str) -> bool {
        take_one(&self.fail_unavailable, key)
    }

    fn take_undo_rejection(&self, step: &str) -> bool {
        take_one(&self.reject_undo, step)
    }
}

fn take_one(counts: &Mutex<HashMap<String, usize>>, key: &str) -> bool {
    let mut map = counts.lock().unwrap();
    if let Some(remaining) = map.get_mut(key) {
        if *remaining > 0 {
            *remaining -= 1;
            return true;
        }
    }
    false
}

struct TrackedStep {
    name: String,
    tracker: Arc<StepTracker>,
}

impl OrchestrationStep for TrackedStep {
    fn name(&self) -> &str {
        &self.name
    }

    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        ctx: StepContext<'a>,
    ) -> StepFuture<'a, Result<Value, StepError>> {
        Box::pin(async move {
            let step_started = self.tracker.step_started.lock().unwrap().clone();
            if let Some((target, notify)) = step_started {
                if target == self.name {
                    notify.notify_waiters();
                }
            }
            let step_delay = self.tracker.step_delay.lock().unwrap().clone();
            if let Some((target, delay)) = step_delay {
                if target == self.name {
                    tokio::time::sleep(delay).await;
                }
            }

            {
                let mut counts = self.tracker.run_counts.lock().unwrap();
                *counts.entry(self.name.clone()).or_insert(0) += 1;
            }

            if self.tracker.take_unavailable(&self.name) {
                return Err(StepError::Unavailable(format!(
                    "injected outage at {}",
                    self.name
                )));
            }

            let maybe_rej = self
                .tracker
                .reject_step
                .lock()
                .unwrap()
                .as_ref()
                .filter(|(target, _)| target == &self.name)
                .map(|(_, rej)| rej.clone());
            if let Some(rej) = maybe_rej {
                return Err(StepError::Rejected(rej));
            }

            // Write a real RLS-scoped row so transaction rollback semantics are exercised too.
            let title = format!("orch-{}", self.name);
            let id: Uuid = sqlx::query_scalar(
                r#"
                INSERT INTO app.todos (tenant_id, created_by_user_id, title)
                VALUES ($1, 'orch-test', $2)
                RETURNING id
                "#,
            )
            .bind(ctx.tenant_id)
            .bind(&title)
            .fetch_one(conn)
            .await?;

            let after: Vec<&str> = ctx
                .outputs
                .iter()
                .filter_map(|v| v.get("step").and_then(Value::as_str))
                .collect();
            Ok(json!({
                "step": self.name,
                "todo_id": id,
                "request_id": ctx.request_id,
                "after": after,
            }))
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
            let undo_key = format!("undo:{}", self.name);
            {
                let mut counts = self.tracker.undo_counts.lock().unwrap();
                *counts.entry(self.name.clone()).or_insert(0) += 1;
            }

            if self.tracker.take_unavailable(&undo_key) {
                return Err(StepError::Unavailable(format!(
                    "injected undo outage at {}",
                    self.name
                )));
            }

            if self.tracker.take_undo_rejection(&self.name) {
                return Err(ConnectError::aborted("undo refused").into());
            }

            let todo_id = result["todo_id"]
                .as_str()
                .and_then(|s| Uuid::parse_str(s).ok())
                .expect("todo_id stored in step result");
            sqlx::query("DELETE FROM app.todos WHERE id = $1 AND tenant_id = $2")
                .bind(todo_id)
                .bind(tenant_id)
                .execute(conn)
                .await?;

            self.tracker
                .undo_order
                .lock()
                .unwrap()
                .push(self.name.clone());
            Ok(())
        })
    }
}

struct TrackedWorkflow {
    tracker: Arc<StepTracker>,
}

impl OrchestrationWorkflow for TrackedWorkflow {
    fn operation(&self) -> &str {
        TEST_OPERATION
    }

    fn build_steps(
        &self,
        _caller_user_id: &str,
        request_payload: &Value,
    ) -> Result<Vec<Box<dyn OrchestrationStep>>, ConnectError> {
        if request_payload.get("invalid").is_some() {
            return Err(ConnectError::invalid_argument("invalid request"));
        }
        let names = match request_payload.get("steps").and_then(Value::as_array) {
            Some(names) => names.iter().filter_map(Value::as_str).collect(),
            None => vec!["step_0", "step_1", "step_2"],
        };
        Ok(names
            .into_iter()
            .map(|name| {
                Box::new(TrackedStep {
                    name: name.to_string(),
                    tracker: Arc::clone(&self.tracker),
                }) as Box<dyn OrchestrationStep>
            })
            .collect())
    }

    fn build_response(&self, step_outputs: &[Value]) -> Result<Value, ConnectError> {
        Ok(json!({ "steps": step_outputs }))
    }
}

async fn ensure_tenant(app: &TestApp, user: &TestUser) -> Uuid {
    let (status, body) = app
        .call(
            "/tenant.v1.TenantService/EnsurePersonalTenant",
            user,
            json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "ensure tenant failed: {body}");
    Uuid::parse_str(body["tenant"]["id"].as_str().unwrap()).unwrap()
}

async fn count_todos(app: &TestApp, tenant_id: Uuid) -> i64 {
    let mut tx = db::begin_tenant_tx(&app.pool, tenant_id).await.unwrap();
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM app.todos WHERE tenant_id = $1")
        .bind(tenant_id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    count
}

fn make_runtime(
    app: &TestApp,
    tracker: Arc<StepTracker>,
    caller_timeout: Duration,
) -> Arc<OrchestrationRuntime> {
    let mut runtime = OrchestrationRuntime::new(app.pool.clone(), caller_timeout)
        .with_lease_duration(Duration::from_secs(10));
    runtime.register_workflow(Arc::new(TrackedWorkflow { tracker }));
    Arc::new(runtime)
}

#[tokio::test]
async fn happy_path_replays_idempotently_and_rejects_payload_conflict() {
    let app = TestApp::new().await;
    let user = TestUser::new("user-orch-1", "orch1@example.com");
    let tenant_id = ensure_tenant(&app, &user).await;
    let tracker = StepTracker::new();
    let runtime = make_runtime(&app, Arc::clone(&tracker), Duration::from_secs(7));

    let payload_a = json!({ "b": 2, "a": 1 });
    let first = runtime
        .execute(
            tenant_id,
            &user.id,
            "req-happy-1",
            TEST_OPERATION,
            &payload_a,
        )
        .await
        .expect("first run succeeds");
    assert_eq!(first["steps"].as_array().unwrap().len(), 3);
    assert_eq!(count_todos(&app, tenant_id).await, 3);

    // Equivalent JSON with reordered keys replays stored response without re-running any step.
    let payload_reordered = json!({ "a": 1, "b": 2 });
    let replay = runtime
        .execute(
            tenant_id,
            &user.id,
            "req-happy-1",
            TEST_OPERATION,
            &payload_reordered,
        )
        .await
        .expect("replay succeeds");
    assert_eq!(replay, first);
    assert_eq!(tracker.run_count("step_0"), 1);
    assert_eq!(tracker.run_count("step_1"), 1);
    assert_eq!(tracker.run_count("step_2"), 1);

    // Same request_id with different payload must return aborted with request_conflict reason.
    let err = runtime
        .execute(
            tenant_id,
            &user.id,
            "req-happy-1",
            TEST_OPERATION,
            &json!({ "a": 999 }),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, ConnectCode::Aborted);
    assert_eq!(err.details[0].type_name, "common.v1.ErrorReason");
    let body = serde_json::to_value(serde_json::json!({ "details": err.details })).unwrap();
    assert_eq!(
        error_reason(&body).as_deref(),
        Some(ERROR_REASON_REQUEST_CONFLICT)
    );

    // The run belongs to the user who started it: another member gets a conflict, not its result.
    let err = runtime
        .execute(
            tenant_id,
            "user-orch-other",
            "req-happy-1",
            TEST_OPERATION,
            &payload_a,
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, ConnectCode::Aborted);
    let body = json!({ "details": err.details });
    assert_eq!(
        error_reason(&body).as_deref(),
        Some(ERROR_REASON_REQUEST_CONFLICT)
    );
}

#[tokio::test]
async fn domain_rejection_undoes_completed_steps_in_reverse_order_and_replays() {
    let app = TestApp::new().await;
    let user = TestUser::new("user-orch-rej", "rej@example.com");
    let tenant_id = ensure_tenant(&app, &user).await;
    let tracker = StepTracker::new();
    tracker.set_reject(
        "step_2",
        DomainRejection::new(ConnectCode::Aborted, "quota exceeded").with_reason("quota_exceeded"),
    );
    let runtime = make_runtime(&app, Arc::clone(&tracker), Duration::from_secs(7));

    let err = runtime
        .execute(tenant_id, &user.id, "req-rej-1", TEST_OPERATION, &json!({}))
        .await
        .unwrap_err();
    assert_eq!(err.code, ConnectCode::Aborted);
    assert_eq!(err.message, "quota exceeded");
    assert_eq!(
        error_reason(&json!({ "details": err.details })).as_deref(),
        Some("quota_exceeded")
    );
    assert_eq!(tracker.undo_order(), vec!["step_1", "step_0"]);
    assert_eq!(count_todos(&app, tenant_id).await, 0);

    // Replaying the rejected request returns the stored rejection without re-running steps/undos.
    let replay_err = runtime
        .execute(tenant_id, &user.id, "req-rej-1", TEST_OPERATION, &json!({}))
        .await
        .unwrap_err();
    assert_eq!(replay_err.code, ConnectCode::Aborted);
    assert_eq!(replay_err.message, "quota exceeded");
    assert_eq!(
        error_reason(&json!({ "details": replay_err.details })).as_deref(),
        Some("quota_exceeded")
    );
    assert_eq!(tracker.run_count("step_0"), 1);
    assert_eq!(tracker.run_count("step_1"), 1);
    assert_eq!(tracker.run_count("step_2"), 1);
    assert_eq!(tracker.undo_count("step_1"), 1);
    assert_eq!(tracker.undo_count("step_0"), 1);
}

#[tokio::test]
async fn crash_after_each_step_resumes_without_rerunning_completed_steps() {
    for fail_step in ["step_0", "step_1", "step_2"] {
        let app = TestApp::new().await;
        let user = TestUser::new("user-orch-crash", "crash@example.com");
        let tenant_id = ensure_tenant(&app, &user).await;
        let tracker = StepTracker::new();
        tracker.set_fail_unavailable(fail_step, 1);
        let runtime = make_runtime(&app, Arc::clone(&tracker), Duration::from_secs(7));

        let err = runtime
            .execute(
                tenant_id,
                &user.id,
                &format!("req-crash-{fail_step}"),
                TEST_OPERATION,
                &json!({}),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ConnectCode::Unavailable);
        // The caller can tell a run that goes on from a request that was never stored.
        assert_eq!(
            error_reason(&json!({ "details": err.details })).as_deref(),
            Some(ERROR_REASON_IN_PROGRESS)
        );

        let req_id = format!("req-crash-{fail_step}");
        let done = runtime
            .execute(tenant_id, &user.id, &req_id, TEST_OPERATION, &json!({}))
            .await
            .expect("retry completes orchestration");
        assert_eq!(done["steps"].as_array().unwrap().len(), 3);
        // Each step received the stored results of every earlier step (and request_id),
        // even for steps that this retry skipped.
        assert_eq!(done["steps"][0]["after"], json!([]));
        assert_eq!(done["steps"][1]["after"], json!(["step_0"]));
        assert_eq!(done["steps"][2]["after"], json!(["step_0", "step_1"]));
        for idx in 0..3 {
            assert_eq!(done["steps"][idx]["request_id"], json!(req_id));
        }
        assert_eq!(count_todos(&app, tenant_id).await, 3);

        // Failed step attempted twice; all other steps executed exactly once.
        for step in ["step_0", "step_1", "step_2"] {
            let expected = if step == fail_step { 2 } else { 1 };
            assert_eq!(
                tracker.run_count(step),
                expected,
                "unexpected run count for {step} when failing {fail_step}"
            );
        }
    }
}

#[tokio::test]
async fn undo_failure_retries_without_rerunning_completed_undos() {
    let app = TestApp::new().await;
    let user = TestUser::new("user-orch-undo", "undo@example.com");
    let tenant_id = ensure_tenant(&app, &user).await;
    let tracker = StepTracker::new();
    tracker.set_reject(
        "step_2",
        DomainRejection::new(ConnectCode::InvalidArgument, "bad final step"),
    );
    tracker.set_fail_unavailable("undo:step_1", 1);
    tracker.set_fail_unavailable("undo:step_0", 1);
    let runtime = make_runtime(&app, Arc::clone(&tracker), Duration::from_secs(7));

    // Attempt 1: undo:step_1 fails transiently.
    let err1 = runtime
        .execute(
            tenant_id,
            &user.id,
            "req-undo-1",
            TEST_OPERATION,
            &json!({}),
        )
        .await
        .unwrap_err();
    assert_eq!(err1.code, ConnectCode::Unavailable);
    assert_eq!(count_todos(&app, tenant_id).await, 2);

    // Attempt 2: undo:step_1 succeeds, undo:step_0 fails transiently.
    let err2 = runtime
        .execute(
            tenant_id,
            &user.id,
            "req-undo-1",
            TEST_OPERATION,
            &json!({}),
        )
        .await
        .unwrap_err();
    assert_eq!(err2.code, ConnectCode::Unavailable);
    assert_eq!(count_todos(&app, tenant_id).await, 1);

    // Attempt 3: undo:step_0 succeeds; undo:step_1 is NOT re-run.
    let err3 = runtime
        .execute(
            tenant_id,
            &user.id,
            "req-undo-1",
            TEST_OPERATION,
            &json!({}),
        )
        .await
        .unwrap_err();
    assert_eq!(err3.code, ConnectCode::InvalidArgument);
    assert_eq!(err3.message, "bad final step");
    assert_eq!(count_todos(&app, tenant_id).await, 0);
    assert_eq!(tracker.undo_order(), vec!["step_1", "step_0"]);
    assert_eq!(tracker.undo_count("step_1"), 2);
    assert_eq!(tracker.undo_count("step_0"), 2);
}

#[tokio::test]
async fn undo_rejection_is_not_stored_and_the_undo_is_tried_again() {
    let app = TestApp::new().await;
    let user = TestUser::new("user-orch-undo-rej", "undo-rej@example.com");
    let tenant_id = ensure_tenant(&app, &user).await;
    let tracker = StepTracker::new();
    tracker.set_reject(
        "step_2",
        DomainRejection::new(ConnectCode::Aborted, "bad final step"),
    );
    tracker.set_reject_undo("step_1", 1);
    let runtime = make_runtime(&app, Arc::clone(&tracker), Duration::from_secs(7));

    let first = runtime
        .execute(
            tenant_id,
            &user.id,
            "req-undo-rej",
            TEST_OPERATION,
            &json!({}),
        )
        .await
        .unwrap_err();
    assert_eq!(first.code, ConnectCode::Unavailable);
    assert_eq!(count_todos(&app, tenant_id).await, 2);

    let second = runtime
        .execute(
            tenant_id,
            &user.id,
            "req-undo-rej",
            TEST_OPERATION,
            &json!({}),
        )
        .await
        .unwrap_err();
    assert_eq!(second.message, "bad final step");
    assert_eq!(tracker.undo_order(), vec!["step_1", "step_0"]);
    assert_eq!(count_todos(&app, tenant_id).await, 0);
}

#[tokio::test]
async fn requests_that_can_never_run_are_not_stored() {
    let app = TestApp::new().await;
    let user = TestUser::new("user-orch-invalid", "invalid@example.com");
    let tenant_id = ensure_tenant(&app, &user).await;
    let tracker = StepTracker::new();
    let runtime = make_runtime(&app, Arc::clone(&tracker), Duration::from_secs(7));

    // A second step with the same name would get the stored result of the first one and never run.
    // `undo:` and the length are reserved for the results of the undo operations.
    for (payload, code) in [
        (json!({ "invalid": true }), ConnectCode::InvalidArgument),
        (json!({ "steps": ["same", "same"] }), ConnectCode::Internal),
        (json!({ "steps": ["undo:step_0"] }), ConnectCode::Internal),
        (json!({ "steps": ["a".repeat(124)] }), ConnectCode::Internal),
    ] {
        let err = runtime
            .execute(tenant_id, &user.id, "req-invalid", TEST_OPERATION, &payload)
            .await
            .unwrap_err();
        assert_eq!(err.code, code, "unexpected code for {payload}");
        assert!(runtime
            .get_run(tenant_id, "req-invalid")
            .await
            .unwrap()
            .is_none());
    }
    assert_eq!(count_todos(&app, tenant_id).await, 0);
}

#[tokio::test]
async fn runs_that_cannot_continue_do_not_hold_up_the_recovery_of_others() {
    let app = TestApp::new().await;
    let user = TestUser::new("user-orch-stuck", "stuck@example.com");
    let tenant_id = ensure_tenant(&app, &user).await;
    let runtime = make_runtime(&app, StepTracker::new(), Duration::from_secs(7));

    // More runs than one pass takes, of an operation that no longer has a handler.
    sqlx::query(
        r#"
        INSERT INTO app.orchestrations
            (tenant_id, request_id, operation, request_payload, status, caller_user_id, lease_expires_at)
        SELECT $1, 'stuck-' || n, 'removed.v1.operation', '{}', 'running', $2, now() - interval '1 hour'
        FROM generate_series(1, 25) AS n
        UNION ALL
        SELECT $1, 'req-good', $3, '{}', 'running', $2, now()
        "#,
    )
    .bind(tenant_id)
    .bind(&user.id)
    .bind(TEST_OPERATION)
    .execute(&app.admin)
    .await
    .unwrap();

    for _ in 0..2 {
        run_recovery_pass(&runtime, 50).await.unwrap();
    }
    let run = runtime
        .get_run(tenant_id, "req-good")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(run.status, "completed");
}

#[tokio::test]
async fn failure_text_is_logged_and_not_returned_to_the_caller() {
    let app = TestApp::new().await;
    let user = TestUser::new("user-orch-log", "log@example.com");
    let tenant_id = ensure_tenant(&app, &user).await;
    let tracker = StepTracker::new();
    tracker.set_fail_unavailable("step_1", 1);
    let runtime = make_runtime(&app, Arc::clone(&tracker), Duration::from_secs(7));

    let (result, log) =
        logged(runtime.execute(tenant_id, &user.id, "req-log", TEST_OPERATION, &json!({}))).await;
    let err = result.unwrap_err();
    assert_eq!(err.code, ConnectCode::Unavailable);
    assert!(!err.message.contains("injected outage"), "{}", err.message);
    assert!(log.contains("injected outage at step_1"), "{log}");
    assert!(log.contains("req-log"), "{log}");
}

/// Has no steps, and its response cannot be built.
struct UnreadableWorkflow;

impl OrchestrationWorkflow for UnreadableWorkflow {
    fn operation(&self) -> &str {
        "test.v1.unreadable"
    }

    fn build_steps(
        &self,
        _caller_user_id: &str,
        _request_payload: &Value,
    ) -> Result<Vec<Box<dyn OrchestrationStep>>, ConnectError> {
        Ok(Vec::new())
    }

    fn build_response(&self, _step_outputs: &[Value]) -> Result<Value, ConnectError> {
        Ok(from_payload(&json!(1)).map(Value::String)?)
    }
}

#[tokio::test]
async fn failure_outside_a_step_is_logged_with_its_run() {
    let app = TestApp::new().await;
    let user = TestUser::new("user-orch-span", "span@example.com");
    let tenant_id = ensure_tenant(&app, &user).await;
    let mut runtime = OrchestrationRuntime::new(app.pool.clone(), Duration::from_secs(7));
    runtime.register_workflow(Arc::new(UnreadableWorkflow));
    let runtime = Arc::new(runtime);

    let operation = UnreadableWorkflow.operation();
    let (result, log) =
        logged(runtime.execute(tenant_id, &user.id, "req-span", operation, &json!({}))).await;
    result.unwrap_err();
    let line = log
        .lines()
        .find(|line| line.contains("read an orchestration payload"))
        .unwrap_or_else(|| panic!("no cause in {log}"));
    assert!(line.contains("req-span"), "{line}");
    assert!(line.contains(&tenant_id.to_string()), "{line}");
}

/// The route of a domain crate that starts the workflow of the same crate.
async fn run_tracked_workflow(
    State(state): State<AppState>,
    Extension(AuthenticatedUser(claims)): Extension<AuthenticatedUser>,
    Json(payload): Json<Value>,
) -> Result<Json<Value>, ConnectError> {
    let tenant = db::resolve_and_authorize_tenant(&state.pool, &claims, "", true).await?;
    let response = state
        .orchestration
        .execute(
            tenant.id,
            &claims.sub,
            "req-domain-1",
            TEST_OPERATION,
            &payload,
        )
        .await?;
    Ok(Json(response))
}

#[tokio::test]
async fn workflow_of_a_domain_crate_is_registered() {
    let path = "/tracked.v1.TrackedService/Run";
    let tracker = StepTracker::new();
    let mut domain = Domain::default();
    domain.routes = domain.routes.route(path, post(run_tracked_workflow));
    domain.workflows.push(Arc::new(TrackedWorkflow {
        tracker: Arc::clone(&tracker),
    }));
    let app = TestApp::with_domains(vec![domain]).await;
    let user = TestUser::new("user-orch-domain", "orch-domain@example.com");

    let (status, body) = app.call(path, &user, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(tracker.run_count("step_2"), 1);
}

#[tokio::test]
#[should_panic(expected = "two workflows have the operation")]
async fn two_workflows_with_the_same_operation_are_refused() {
    let domain = || {
        let mut domain = Domain::default();
        domain.workflows.push(Arc::new(UnreadableWorkflow));
        domain
    };
    TestApp::with_domains(vec![domain(), domain()]).await;
}

#[tokio::test]
async fn database_outage_returns_unavailable_within_the_caller_timeout() {
    let app = TestApp::new().await;
    let user = TestUser::new("user-orch-outage", "outage@example.com");
    let tenant_id = ensure_tenant(&app, &user).await;
    let runtime = make_runtime(&app, StepTracker::new(), Duration::from_millis(500));

    // No connection is free: the time to store the request counts, too.
    let mut held = Vec::new();
    for _ in 0..app.pool.options().get_max_connections() {
        held.push(app.pool.acquire().await.unwrap());
    }
    let started = Instant::now();
    let err = runtime
        .execute(tenant_id, &user.id, "req-out", TEST_OPERATION, &json!({}))
        .await
        .unwrap_err();
    assert_eq!(err.code, ConnectCode::Unavailable);
    assert!(started.elapsed() < Duration::from_secs(5));
    // Nothing was stored, so the caller must not hear that the run goes on.
    assert_eq!(error_reason(&json!({ "details": err.details })), None);
    drop(held);

    app.pool.close().await;
    let err = runtime
        .execute(tenant_id, &user.id, "req-out", TEST_OPERATION, &json!({}))
        .await
        .unwrap_err();
    assert_eq!(err.code, ConnectCode::Unavailable);
    assert_eq!(error_reason(&json!({ "details": err.details })), None);
}

#[tokio::test]
async fn step_transaction_does_not_keep_its_locks_while_idle() {
    let app = TestApp::new().await;
    let user = TestUser::new("user-orch-idle", "idle@example.com");
    let tenant_id = ensure_tenant(&app, &user).await;
    let runtime = make_runtime(&app, StepTracker::new(), Duration::from_secs(7));
    runtime
        .execute(tenant_id, &user.id, "req-idle", TEST_OPERATION, &json!({}))
        .await
        .unwrap();

    let timeout: String = run_idempotent_step(
        &app.pool,
        tenant_id,
        "req-idle",
        "read_timeout",
        async |conn| {
            Ok(
                sqlx::query_scalar("SHOW idle_in_transaction_session_timeout")
                    .fetch_one(conn)
                    .await?,
            )
        },
    )
    .await
    .unwrap();
    assert_eq!(timeout, "15s");
}

#[tokio::test]
async fn concurrent_duplicate_requests_run_each_step_once() {
    let app = TestApp::new().await;
    let user = TestUser::new("user-orch-conc", "conc@example.com");
    let tenant_id = ensure_tenant(&app, &user).await;
    let tracker = StepTracker::new();
    let started = Arc::new(Notify::new());
    tracker.set_step_started_notify("step_0", Arc::clone(&started));
    tracker.set_delay("step_0", Duration::from_millis(120));

    // Two separate OrchestrationRuntime instances simulate concurrent requests hitting different
    // API replicas: serialization is enforced by PostgreSQL advisory locks, not just memory.
    let runtime_a = make_runtime(&app, Arc::clone(&tracker), Duration::from_secs(7));
    let runtime_b = make_runtime(&app, Arc::clone(&tracker), Duration::from_secs(7));
    let uid_a = user.id.clone();
    let uid_b = user.id.clone();

    let task_a = tokio::spawn(async move {
        runtime_a
            .execute(tenant_id, &uid_a, "req-conc-1", TEST_OPERATION, &json!({}))
            .await
    });
    started.notified().await;
    let res_b = runtime_b
        .execute(tenant_id, &uid_b, "req-conc-1", TEST_OPERATION, &json!({}))
        .await;
    let res_a = task_a.await.unwrap();

    let val_a = res_a.expect("caller A succeeds");
    let val_b = res_b.expect("caller B succeeds");
    assert_eq!(val_a, val_b);
    assert_eq!(count_todos(&app, tenant_id).await, 3);
    assert_eq!(tracker.run_count("step_0"), 1);
    assert_eq!(tracker.run_count("step_1"), 1);
    assert_eq!(tracker.run_count("step_2"), 1);
}

#[tokio::test]
async fn caller_timeout_returns_unavailable_while_background_task_finishes() {
    let app = TestApp::new().await;
    let user = TestUser::new("user-orch-timeout", "timeout@example.com");
    let tenant_id = ensure_tenant(&app, &user).await;
    let tracker = StepTracker::new();
    tracker.set_delay("step_1", Duration::from_secs(2));
    let runtime = make_runtime(&app, Arc::clone(&tracker), Duration::from_secs(1));

    let err = runtime
        .execute(
            tenant_id,
            &user.id,
            "req-slow-1",
            TEST_OPERATION,
            &json!({}),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, ConnectCode::Unavailable);
    let body = serde_json::json!({ "details": err.details });
    assert_eq!(
        error_reason(&body).as_deref(),
        Some(ERROR_REASON_IN_PROGRESS)
    );

    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let run = runtime
            .get_run(tenant_id, "req-slow-1")
            .await
            .unwrap()
            .expect("run persisted");
        if run.status == "completed" {
            break;
        }
        assert!(Instant::now() < deadline, "run stayed {}", run.status);
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(count_todos(&app, tenant_id).await, 3);
}

#[tokio::test]
async fn recovery_pass_discovers_and_finishes_expired_runs_across_tenants() {
    let app = TestApp::new().await;
    let alice = TestUser::new("user-orch-alice", "alice@example.com");
    let bob = TestUser::new("user-orch-bob", "bob@example.com");
    let tenant_a = ensure_tenant(&app, &alice).await;
    let tenant_b = ensure_tenant(&app, &bob).await;

    let tracker = StepTracker::new();
    tracker.set_fail_unavailable("step_1", 1);
    let runtime = make_runtime(&app, Arc::clone(&tracker), Duration::from_secs(7));

    // Leave tenant A in `running` state (expired lease).
    let err_a = runtime
        .execute(
            tenant_a,
            &alice.id,
            "req-shared-id",
            TEST_OPERATION,
            &json!({}),
        )
        .await
        .unwrap_err();
    assert_eq!(err_a.code, ConnectCode::Unavailable);

    // Leave tenant B in `compensating` state with the same request_id (expired lease).
    let tracker_b = StepTracker::new();
    tracker_b.set_reject(
        "step_2",
        DomainRejection::new(ConnectCode::Aborted, "tenant b rejected"),
    );
    tracker_b.set_fail_unavailable("undo:step_0", 1);
    let runtime_b = make_runtime(&app, Arc::clone(&tracker_b), Duration::from_secs(7));
    let err_b = runtime_b
        .execute(
            tenant_b,
            &bob.id,
            "req-shared-id",
            TEST_OPERATION,
            &json!({}),
        )
        .await
        .unwrap_err();
    assert_eq!(err_b.code, ConnectCode::Unavailable);

    let attempted = run_recovery_pass(&runtime, 50).await.unwrap();
    assert_eq!(attempted, 2);

    assert_eq!(
        runtime
            .get_run(tenant_a, "req-shared-id")
            .await
            .unwrap()
            .unwrap()
            .status,
        "completed"
    );
    assert_eq!(count_todos(&app, tenant_a).await, 3);
    assert_eq!(
        runtime
            .get_run(tenant_b, "req-shared-id")
            .await
            .unwrap()
            .unwrap()
            .status,
        "rejected"
    );
    assert_eq!(count_todos(&app, tenant_b).await, 0);
}

#[tokio::test]
async fn rls_isolates_tables_and_connect_rpc_create_todo_batch_works() {
    let app = TestApp::new().await;
    let alice = TestUser::new("user-rpc-alice", "rpc-alice@example.com");
    let bob = TestUser::new("user-rpc-bob", "rpc-bob@example.com");
    let tenant_a = ensure_tenant(&app, &alice).await;
    let tenant_b = ensure_tenant(&app, &bob).await;

    // Without app.current_tenant_id GUC, runtime role sees zero rows in both tables.
    let (status, body) = app
        .call(
            "/orchestration.v1.OrchestrationService/CreateTodoBatch",
            &alice,
            json!({
                "tenantId": tenant_a,
                "requestId": "rpc-batch-1",
                "titles": ["Alpha", "Beta"]
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "CreateTodoBatch failed: {body}");
    assert_eq!(body["todos"].as_array().unwrap().len(), 2);

    let visible_runs_without_guc: i64 =
        sqlx::query_scalar("SELECT count(*) FROM app.orchestrations")
            .fetch_one(&app.pool)
            .await
            .unwrap();
    let visible_steps_without_guc: i64 =
        sqlx::query_scalar("SELECT count(*) FROM app.orchestration_step_results")
            .fetch_one(&app.pool)
            .await
            .unwrap();
    assert_eq!(visible_runs_without_guc, 0);
    assert_eq!(visible_steps_without_guc, 0);

    // Tenant B cannot see Tenant A's run with the same request_id.
    let (get_b_status, _) = app
        .call(
            "/orchestration.v1.OrchestrationService/GetOrchestration",
            &bob,
            json!({ "tenantId": tenant_b, "requestId": "rpc-batch-1" }),
        )
        .await;
    assert_eq!(get_b_status, StatusCode::NOT_FOUND);

    // Invalid second title triggers reverse-order undo so Tenant B has zero TODOs created.
    let (rej_status, rej_body) = app
        .call(
            "/orchestration.v1.OrchestrationService/CreateTodoBatch",
            &bob,
            json!({
                "tenantId": tenant_b,
                "requestId": "rpc-batch-rej",
                "titles": ["Will be undone", "   "]
            }),
        )
        .await;
    assert_eq!(
        rej_status,
        StatusCode::BAD_REQUEST,
        "expected rejection: {rej_body}"
    );
    assert_eq!(count_todos(&app, tenant_b).await, 0);

    let (get_rej_status, get_rej_body) = app
        .call(
            "/orchestration.v1.OrchestrationService/GetOrchestration",
            &bob,
            json!({ "tenantId": tenant_b, "requestId": "rpc-batch-rej" }),
        )
        .await;
    assert_eq!(get_rej_status, StatusCode::OK);
    assert_eq!(
        get_rej_body["run"]["status"],
        "ORCHESTRATION_STATUS_REJECTED"
    );

    // PostgreSQL refuses this title on every retry, so it ends the run instead of leaving the first
    // TODO behind in a run that is tried again forever.
    let (refused_status, refused_body) = app
        .call(
            "/orchestration.v1.OrchestrationService/CreateTodoBatch",
            &bob,
            json!({
                "tenantId": tenant_b,
                "requestId": "rpc-batch-refused",
                "titles": ["Will be undone", "NUL \u{0} character"]
            }),
        )
        .await;
    assert_eq!(refused_status, StatusCode::BAD_REQUEST, "{refused_body}");
    assert!(!refused_body.to_string().contains("UTF8"), "{refused_body}");
    assert_eq!(count_todos(&app, tenant_b).await, 0);
}
