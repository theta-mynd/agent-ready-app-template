use axum::body::Bytes;
use axum::extract::{Extension, State};
use axum::http::HeaderMap;
use axum::response::Response;
use serde_json::{json, Value};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::auth::AuthenticatedUser;
use crate::connect::{ConnectCodec, ConnectError};
use crate::db::{self, TodoRecord};
use crate::proto::datetime_to_proto_timestamp;
use crate::proto::orchestration::v1::{
    CreateTodoBatchRequest, CreateTodoBatchResponse, GetOrchestrationRequest,
    GetOrchestrationResponse, OrchestrationRun, OrchestrationStatus,
};
use crate::proto::todo::v1::Todo;
use crate::AppState;

use super::{
    from_payload, to_payload, validate_request_id, OrchestrationRecord, OrchestrationStep,
    OrchestrationWorkflow, StepContext, StepError, StepFuture,
};

pub const CREATE_TODO_BATCH_OPERATION: &str = "todo.v1.create_batch";
pub const MAX_TODO_BATCH_SIZE: usize = 20;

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
        ctx: StepContext<'a>,
    ) -> StepFuture<'a, Result<Value, StepError>> {
        Box::pin(async move {
            let title = db::validate_todo_title(&self.title)?;

            let row = sqlx::query_as::<_, TodoRecord>(
                r#"
                INSERT INTO app.todos (tenant_id, created_by_user_id, title)
                VALUES ($1, $2, $3)
                RETURNING id, tenant_id, created_by_user_id, title, completed, created_at, updated_at
                "#,
            )
            .bind(ctx.tenant_id)
            .bind(ctx.caller_user_id)
            .bind(&title)
            .fetch_one(conn)
            .await?;

            to_payload(&Todo::from(row))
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
            let todo: Todo = from_payload(result)?;
            sqlx::query("DELETE FROM app.todos WHERE id = $1 AND tenant_id = $2")
                .bind(db::parse_uuid(&todo.id, "id")?)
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

    codec.encode_response(&CreateTodoBatchResponse {
        request_id,
        ..from_payload(&result)?
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn results_stored_by_v0_12_0_are_still_read() {
        let stored = json!({
            "id": "11111111-1111-4111-8111-111111111111",
            "tenant_id": "22222222-2222-4222-8222-222222222222",
            "created_by_user_id": "alice",
            "title": "Buy milk",
            "completed": false,
            "created_at": "2026-12-31T01:02:03.123456+00:00",
            "updated_at": "2026-12-31T01:02:04+00:00",
        });
        let time = |seconds, nanos| Some(pbjson_types::Timestamp { seconds, nanos });
        let todo = Todo {
            id: "11111111-1111-4111-8111-111111111111".to_string(),
            tenant_id: "22222222-2222-4222-8222-222222222222".to_string(),
            created_by_user_id: "alice".to_string(),
            title: "Buy milk".to_string(),
            completed: false,
            created_at: time(1_798_678_923, 123_456_000),
            updated_at: time(1_798_678_924, 0),
        };
        assert_eq!(from_payload::<Todo>(&stored).unwrap(), todo);

        let response: CreateTodoBatchResponse =
            from_payload(&json!({ "todos": [stored] })).unwrap();
        assert_eq!(response.todos, [todo]);
    }
}
