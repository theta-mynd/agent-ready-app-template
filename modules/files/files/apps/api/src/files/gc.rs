use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::connect::ConnectError;
use crate::db;

use super::FileStore;

const MAX_FILES_PER_TENANT: i64 = 100;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct GcReport {
    pub tenants_scanned: usize,
    pub deleted: usize,
    pub skipped_in_use: usize,
    pub errors: usize,
}

fn is_foreign_key_violation(err: &sqlx::Error) -> bool {
    err.as_database_error()
        .and_then(|db_err| db_err.code())
        .is_some_and(|code| code == "23503")
}

/// Removes unreferenced `app.files` rows (and their S3 objects) older than `min_age`.
///
/// Discovery uses `app.list_gc_candidate_file_tenants`, a minimal `SECURITY DEFINER` function
/// returning only tenant IDs. Each deletion runs inside a tenant-scoped `FORCE RLS` transaction;
/// PostgreSQL foreign keys (`SQLSTATE 23503`) protect any file still referenced by domain tables.
pub async fn run_gc_pass(
    store: &FileStore,
    min_age: Duration,
    max_tenants: i32,
) -> Result<GcReport, ConnectError> {
    let cutoff = Utc::now() - chrono::Duration::seconds(min_age.as_secs() as i64);
    let tenants: Vec<Uuid> =
        sqlx::query_scalar("SELECT tenant_id FROM app.list_gc_candidate_file_tenants($1, $2)")
            .bind(cutoff)
            .bind(max_tenants)
            .fetch_all(store.pool())
            .await?;

    let mut report = GcReport {
        tenants_scanned: tenants.len(),
        ..GcReport::default()
    };

    for tenant_id in tenants {
        let candidate_ids: Vec<Uuid> = {
            let mut tx = db::begin_tenant_tx(store.pool(), tenant_id).await?;
            let rows = sqlx::query_scalar(
                r#"
                SELECT id
                FROM app.files
                WHERE tenant_id = $1 AND created_at < $2
                ORDER BY created_at ASC
                LIMIT $3
                "#,
            )
            .bind(tenant_id)
            .bind(cutoff)
            .bind(MAX_FILES_PER_TENANT)
            .fetch_all(&mut *tx)
            .await?;
            tx.commit().await?;
            rows
        };

        for file_id in candidate_ids {
            let mut tx = match db::begin_tenant_tx(store.pool(), tenant_id).await {
                Ok(tx) => tx,
                Err(err) => {
                    tracing::warn!(tenant_id = %tenant_id, error = %err.message, "GC failed opening tenant tx");
                    report.errors += 1;
                    continue;
                }
            };

            let locked: Option<Uuid> = match sqlx::query_scalar(
                r#"
                SELECT id
                FROM app.files
                WHERE tenant_id = $1 AND id = $2
                FOR UPDATE SKIP LOCKED
                "#,
            )
            .bind(tenant_id)
            .bind(file_id)
            .fetch_optional(&mut *tx)
            .await
            {
                Ok(row) => row,
                Err(err) => {
                    tracing::warn!(tenant_id = %tenant_id, file_id = %file_id, error = %err, "GC failed locking row");
                    report.errors += 1;
                    continue;
                }
            };
            if locked.is_none() {
                continue;
            }

            if let Err(err) = sqlx::query("SAVEPOINT files_gc_delete")
                .execute(&mut *tx)
                .await
            {
                tracing::warn!(tenant_id = %tenant_id, file_id = %file_id, error = %err, "GC failed creating savepoint");
                report.errors += 1;
                continue;
            }

            match sqlx::query("DELETE FROM app.files WHERE tenant_id = $1 AND id = $2")
                .bind(tenant_id)
                .bind(file_id)
                .execute(&mut *tx)
                .await
            {
                Ok(_) => {
                    if let Err(err) = store
                        .delete_object_ignoring_missing(tenant_id, file_id)
                        .await
                    {
                        tracing::warn!(
                            tenant_id = %tenant_id,
                            file_id = %file_id,
                            error = %err.message,
                            "GC rolling back DB delete because S3 DeleteObject failed"
                        );
                        report.errors += 1;
                        continue;
                    }
                    if let Err(err) = tx.commit().await {
                        tracing::warn!(tenant_id = %tenant_id, file_id = %file_id, error = %err, "GC failed committing delete");
                        report.errors += 1;
                        continue;
                    }
                    report.deleted += 1;
                }
                Err(err) if is_foreign_key_violation(&err) => {
                    let _ = sqlx::query("ROLLBACK TO SAVEPOINT files_gc_delete")
                        .execute(&mut *tx)
                        .await;
                    let _ = tx.rollback().await;
                    report.skipped_in_use += 1;
                }
                Err(err) => {
                    tracing::warn!(tenant_id = %tenant_id, file_id = %file_id, error = %err, "GC failed deleting row");
                    report.errors += 1;
                }
            }
        }
    }

    Ok(report)
}

pub fn spawn_gc_worker(
    store: Arc<FileStore>,
    interval: Duration,
    min_age: Duration,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        // Skip immediate startup tick so the server binds cleanly before scanning.
        ticker.tick().await;
        loop {
            ticker.tick().await;
            match run_gc_pass(&store, min_age, 50).await {
                Ok(report) => {
                    tracing::info!(
                        tenants_scanned = report.tenants_scanned,
                        deleted = report.deleted,
                        skipped_in_use = report.skipped_in_use,
                        errors = report.errors,
                        "files GC pass completed"
                    );
                }
                Err(err) => {
                    tracing::warn!(
                        code = err.code.as_str(),
                        error = %err.message,
                        "files GC pass failed"
                    );
                }
            }
        }
    })
}
