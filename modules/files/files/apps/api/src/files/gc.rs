use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use sqlx::AssertSqlSafe;
use tokio::task::JoinHandle;
use tokio::time::Instant;
use uuid::Uuid;

use crate::connect::ConnectError;
use crate::db;

use super::FileStore;

const TENANTS_PER_PAGE: i32 = 50;
const FILES_PER_PAGE: i64 = 100;

/// The first pass does not wait for a whole interval: a service that is deployed every day would
/// never reach it.
const FIRST_PASS_DELAY: Duration = Duration::from_secs(600);

/// Builds the SQL condition "no row refers to the file `f`" from the foreign keys to `app.files`, so
/// a new domain column needs no change here. It covers every `ON DELETE` action: with `CASCADE` or
/// `SET NULL`, deleting a file in use would change the domain row instead of being refused. Tables
/// that this role cannot read are left to the foreign key itself.
const UNREFERENCED_CONDITION: &str = r#"
SELECT coalesce(string_agg(
  format('NOT EXISTS (SELECT FROM %s AS r WHERE %s)', c.conrelid::regclass, columns.pairs), ' AND '
), 'true')
FROM pg_constraint AS c
CROSS JOIN LATERAL (
  SELECT string_agg(format('r.%I = f.%I', mine.attname, theirs.attname), ' AND ') AS pairs
  FROM unnest(c.conkey, c.confkey) AS k (mine, theirs)
  JOIN pg_attribute AS mine ON mine.attrelid = c.conrelid AND mine.attnum = k.mine
  JOIN pg_attribute AS theirs ON theirs.attrelid = c.confrelid AND theirs.attnum = k.theirs
) AS columns
WHERE c.contype = 'f'
  AND c.confrelid = 'app.files'::regclass
  AND c.conparentid = 0
  AND has_table_privilege(c.conrelid, 'SELECT')
"#;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct GcReport {
    pub tenants_scanned: usize,
    pub deleted: usize,
    /// Files that a row began to refer to during the pass, or that only the foreign key protected.
    pub skipped_in_use: usize,
    pub errors: usize,
}

enum Removal {
    Deleted,
    InUse,
    /// Another instance is removing the file, or has removed it.
    Gone,
}

fn is_foreign_key_violation(err: &sqlx::Error) -> bool {
    err.as_database_error()
        .and_then(|db_err| db_err.code())
        .is_some_and(|code| code == "23503")
}

/// Removes every file older than `min_age` that no row refers to: the S3 object, then its
/// `app.files` row.
///
/// Discovery uses `app.list_gc_candidate_file_tenants`, a minimal `SECURITY DEFINER` function
/// returning only tenant IDs. Everything else runs inside tenant-scoped `FORCE RLS` transactions.
pub async fn run_gc_pass(store: &FileStore, min_age: Duration) -> Result<GcReport, ConnectError> {
    let cutoff = Utc::now() - min_age;
    let unreferenced: String = sqlx::query_scalar(UNREFERENCED_CONDITION)
        .fetch_one(store.pool())
        .await?;

    let mut report = GcReport::default();
    let mut after_tenant: Option<Uuid> = None;
    loop {
        let tenants: Vec<Uuid> = sqlx::query_scalar(
            "SELECT tenant_id FROM app.list_gc_candidate_file_tenants($1, $2, $3)",
        )
        .bind(cutoff)
        .bind(TENANTS_PER_PAGE)
        .bind(after_tenant)
        .fetch_all(store.pool())
        .await?;
        let Some(last) = tenants.last() else {
            return Ok(report);
        };
        after_tenant = Some(*last);

        for tenant_id in tenants {
            report.tenants_scanned += 1;
            if let Err(err) =
                collect_tenant(store, tenant_id, cutoff, &unreferenced, &mut report).await
            {
                tracing::warn!(tenant_id = %tenant_id, error = %err.message, "GC failed listing the files of a tenant");
                report.errors += 1;
            }
        }
    }
}

async fn collect_tenant(
    store: &FileStore,
    tenant_id: Uuid,
    cutoff: DateTime<Utc>,
    unreferenced: &str,
    report: &mut GcReport,
) -> Result<(), ConnectError> {
    let list = format!(
        "SELECT f.created_at, f.id FROM app.files AS f \
         WHERE f.tenant_id = $1 AND f.created_at < $2 \
           AND ($3::timestamptz IS NULL OR (f.created_at, f.id) > ($3, $4)) AND {unreferenced} \
         ORDER BY f.created_at, f.id LIMIT $5"
    );
    let mut after: Option<(DateTime<Utc>, Uuid)> = None;
    loop {
        let mut tx = db::begin_tenant_tx(store.pool(), tenant_id).await?;
        let page: Vec<(DateTime<Utc>, Uuid)> = sqlx::query_as(AssertSqlSafe(list.clone()))
            .bind(tenant_id)
            .bind(cutoff)
            .bind(after.map(|(created_at, _)| created_at))
            .bind(after.map(|(_, id)| id))
            .bind(FILES_PER_PAGE)
            .fetch_all(&mut *tx)
            .await?;
        tx.commit().await?;
        // Continue after the last file, so that files which cannot be removed do not block the rest.
        let Some(last) = page.last() else {
            return Ok(());
        };
        after = Some(*last);

        for (_, file_id) in page {
            match remove_file(store, tenant_id, file_id, unreferenced).await {
                Ok(Removal::Deleted) => report.deleted += 1,
                Ok(Removal::InUse) => report.skipped_in_use += 1,
                Ok(Removal::Gone) => {}
                Err(err) => {
                    tracing::warn!(tenant_id = %tenant_id, file_id = %file_id, error = %err.message, "GC failed removing a file");
                    report.errors += 1;
                }
            }
        }
    }
}

async fn remove_file(
    store: &FileStore,
    tenant_id: Uuid,
    file_id: Uuid,
    unreferenced: &str,
) -> Result<Removal, ConnectError> {
    let mut tx = db::begin_tenant_tx(store.pool(), tenant_id).await?;
    let locked: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM app.files WHERE tenant_id = $1 AND id = $2 FOR UPDATE SKIP LOCKED",
    )
    .bind(tenant_id)
    .bind(file_id)
    .fetch_optional(&mut *tx)
    .await?;
    if locked.is_none() {
        return Ok(Removal::Gone);
    }

    // The lock keeps new references out, so this check is final.
    let deleted = sqlx::query(AssertSqlSafe(format!(
        "DELETE FROM app.files AS f WHERE f.tenant_id = $1 AND f.id = $2 AND {unreferenced}"
    )))
    .bind(tenant_id)
    .bind(file_id)
    .execute(&mut *tx)
    .await;
    match deleted {
        Ok(result) if result.rows_affected() == 0 => return Ok(Removal::InUse),
        Ok(_) => {}
        Err(err) if is_foreign_key_violation(&err) => return Ok(Removal::InUse),
        Err(err) => return Err(err.into()),
    }

    // The object goes before the commit: when this fails, the row stays and the next pass tries again.
    store
        .delete_object_ignoring_missing(tenant_id, file_id)
        .await?;
    tx.commit().await?;
    Ok(Removal::Deleted)
}

pub fn spawn_gc_worker(
    store: Arc<FileStore>,
    interval: Duration,
    min_age: Duration,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let first_pass = Instant::now() + FIRST_PASS_DELAY.min(interval);
        let mut ticker = tokio::time::interval_at(first_pass, interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            ticker.tick().await;
            match run_gc_pass(&store, min_age).await {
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
