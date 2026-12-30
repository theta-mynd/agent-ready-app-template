use std::sync::Arc;
use std::time::Duration;

use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::connect::ConnectError;
use crate::db;

use super::OrchestrationRuntime;

const MAX_RUNS_PER_TENANT: i64 = 20;

/// Discovers tenants with expired-lease unfinished orchestrations via the minimal
/// `SECURITY DEFINER` function `app.list_unfinished_orchestration_tenants`, then resumes each
/// unfinished run strictly inside its own tenant's `FORCE RLS` context.
///
/// Returns the number of orchestration runs attempted during this pass.
pub async fn run_recovery_pass(
    runtime: &Arc<OrchestrationRuntime>,
    max_tenants: i32,
) -> Result<usize, ConnectError> {
    let tenants: Vec<Uuid> =
        sqlx::query_scalar("SELECT tenant_id FROM app.list_unfinished_orchestration_tenants($1)")
            .bind(max_tenants)
            .fetch_all(runtime.pool())
            .await?;

    let mut attempted = 0usize;
    for tenant_id in tenants {
        let request_ids: Vec<String> = {
            let mut tx = db::begin_tenant_tx(runtime.pool(), tenant_id).await?;
            let rows = sqlx::query_scalar(
                r#"
                SELECT request_id
                FROM app.orchestrations
                WHERE tenant_id = $1
                  AND status IN ('running', 'compensating')
                  AND lease_expires_at <= now()
                ORDER BY lease_expires_at ASC, created_at ASC
                LIMIT $2
                "#,
            )
            .bind(tenant_id)
            .bind(MAX_RUNS_PER_TENANT)
            .fetch_all(&mut *tx)
            .await?;
            tx.commit().await?;
            rows
        };

        for request_id in request_ids {
            attempted += 1;
            if let Err(err) = runtime.resume_in_tenant(tenant_id, &request_id).await {
                // Terminal domain rejections are an expected outcome of resuming a rejected run.
                tracing::debug!(
                    tenant_id = %tenant_id,
                    request_id = %request_id,
                    code = err.code.as_str(),
                    error = %err.message,
                    "recovery pass finished run with error response"
                );
            }
        }
    }

    Ok(attempted)
}

/// Spawns a periodic background task that resumes expired-lease orchestrations.
///
/// It is only an optimization: a repeated request with the same `request_id` always resumes
/// unfinished work. On GCP Standard (`cpu_idle = true`) the loop gets CPU only while the instance
/// handles a request, and in Azure `dev` it stops when the service scales to zero.
pub fn spawn_recovery_worker(
    runtime: Arc<OrchestrationRuntime>,
    interval: Duration,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        // Skip the immediate startup tick so the server accepts traffic cleanly first.
        ticker.tick().await;
        loop {
            ticker.tick().await;
            if let Err(err) = run_recovery_pass(&runtime, 50).await {
                tracing::warn!(
                    code = err.code.as_str(),
                    error = %err.message,
                    "orchestration recovery pass failed"
                );
            }
        }
    })
}
