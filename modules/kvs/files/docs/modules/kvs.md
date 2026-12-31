# Optional Module: `kvs` (AWS Standard)

Tenant-scoped key-value store backed by **Amazon DynamoDB (on-demand)** for the **AWS Standard** variant.

## When to Use This Module (and When PostgreSQL Is Enough)

- **Use `kvs`** for items looked up strictly by key with no relational joins to PostgreSQL tables — for example, form drafts, per-user UI preferences, and short-lived expiring tokens — especially when they are written frequently or expire automatically.
- **Keep data in PostgreSQL 18** when you need foreign keys, ad-hoc filtering, aggregation, sorting by arbitrary columns, or atomic transactions alongside other business tables.

## Lowest Monthly Cost (Tokyo `ap-northeast-1`)

- **`$0` fixed** beyond your existing AWS Standard deployment.
- On-demand pricing: **`~$0.72` per million writes**, **`~$0.14` per million reads**, plus storage (`~$0.285/GB-month` beyond the free tier) and PITR backups.
- Adds a **free DynamoDB Gateway VPC Endpoint** in `NetworkStack` (zero hourly fee, keeping traffic off the NAT Gateway).

## Tenant Isolation & Security Model

- **Partition key:** `pk = "<tenant_id>#<kind>"` generated exclusively by `kvs::partition_key`.
- **Mandatory tenant scoping:** `put`, `get`, `delete`, and `list` all require `tenant_id: Uuid`. There is no unscoped table handle or `Scan` API exposed.
- **Safe pagination cursors:** Cursors encode only `{ k: <kind>, sk: <last_sk> }`. `list` rejects a cursor whose `k` differs from `T::KIND` and always reconstructs `ExclusiveStartKey.pk` from the caller's `tenant_id`, so a cursor from one tenant can never read another tenant's partition.
- **Least-privilege IAM:** The API task role receives only `dynamodb:GetItem`, `dynamodb:PutItem`, `dynamodb:DeleteItem`, and `dynamodb:Query` on this table's ARN (no wildcards, no `Scan`).
- **Strongly consistent reads:** `get` and `list` always set `consistent_read(true)`.

## Key Design & Sortable Types

Composite sort keys (`KvsKey`) join encoded `KeyPart` segments with ASCII Unit Separator (`\x1F`) and terminate with `\x1F`:

| `KeyPart` | Encoding | Ordering Guarantee |
| :--- | :--- | :--- |
| `str` | Raw UTF-8 (rejects empty and control chars `< 0x20`) | Standard UTF-8 byte order |
| `u64` | 20-digit zero-padded decimal | Exact unsigned integer order |
| `i64` | Sign-bit-biased 20-digit zero-padded decimal | Exact signed integer order (`i64::MIN..=i64::MAX`) |
| `date` | `YYYY-MM-DD` (years `0..=9999`) | Exact calendar order |
| `timestamp` | `YYYY-MM-DDTHH:MM:SS.nnnnnnnnnZ` (years `0..=9999`) | Exact UTC chronological order |
| `uuid` | Lowercase hyphenated UUID | Canonical string order |

Because every encoded key ends with `\x1F`, `KeyFilter::Prefix(KvsKey::single("u1"))` matches `["u1"]` and `["u1", "a"]` but **never** matches `["u10", "a"]`.

`KeyFilter::Range { start, end }` appends `\u{10FFFF}` to `end` so child keys under `end` are included (e.g., `end = [2026-01-31]` includes `[2026-01-31, "z"]` and excludes `[2026-02-01, "a"]`).

## Expiry & TTL

DynamoDB deletes expired items asynchronously (often hours or days after TTL passes). To guarantee **expired items are never returned**:

- Items with `expires_at() -> Some(DateTime<Utc>)` store both:
  - `expires_at` (epoch seconds, rounded up so TTL never removes an item early) for DynamoDB TTL cleanup, and
  - `expires_at_ms` (exact epoch milliseconds) checked on **every** `get` and `list` (both in DynamoDB's `FilterExpression` and again in Rust).
- `list` loops inside an `8s` overall deadline (below the web BFF's `10s` RPC limit) until it fills `limit` live items or reaches the end of the key range, so runs of expired items do not produce empty intermediate pages.

## Consistency Boundary (No Cross-Store Transactions)

**DynamoDB writes never share a transaction with PostgreSQL.**

- Always commit your PostgreSQL transaction first, then write or delete the KVS item idempotently.
- Do not rely on KVS as the authoritative source for financial or relational invariants that must change atomically with PostgreSQL rows.
- If a workflow must coordinate PostgreSQL and KVS updates with retry and compensation, combine this module with `orchestration`.

## Usage Example (`apps/api`)

```rust
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use agent_ready_app_api::connect::ConnectError;
use agent_ready_app_api::kvs::{KvsItem, KvsKey, ListOptions};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Draft {
    pub user_id: String,
    pub draft_id: String,
    pub body: String,
    pub expires_at_ms: Option<i64>,
}

impl KvsItem for Draft {
    const KIND: &'static str = "draft";

    fn key(&self) -> KvsKey {
        KvsKey::single(self.user_id.as_str()).push(self.draft_id.as_str())
    }

    fn expires_at(&self) -> Option<DateTime<Utc>> {
        self.expires_at_ms.and_then(DateTime::from_timestamp_millis)
    }
}

pub async fn save_and_list_drafts(
    state: &agent_ready_app_api::AppState,
    tenant_id: Uuid,
    draft: &Draft,
) -> Result<Vec<Draft>, ConnectError> {
    let kvs = state
        .kvs
        .as_deref()
        .ok_or_else(|| ConnectError::unavailable("key-value store temporarily unavailable"))?;

    kvs.put(tenant_id, draft).await?;
    let page = kvs
        .list::<Draft>(
            tenant_id,
            ListOptions::new()
                .with_prefix(KvsKey::single(draft.user_id.as_str()))
                .with_limit(20),
        )
        .await?;
    Ok(page.items)
}
```

## Local Development

Root `compose.yaml` includes `amazon/dynamodb-local:3.3.2` (`-sharedDb -inMemory`) on `${COMPOSE_HOST_IP:-127.0.0.1}:${DYNAMODB_PORT:-8000}:8000`.

- **macOS / Linux:** `docker compose --profile standard up -d` starts both PostgreSQL 18 and DynamoDB Local.
- **Windows (`wslc`):** run the `wslc run` command commented at the top of `compose.yaml`.
- **Environment (`apps/api/.env`):** `KVS_TABLE_NAME=app-kvs-local`, `KVS_DYNAMODB_REGION=ap-northeast-1`, `KVS_DYNAMODB_ENDPOINT=http://127.0.0.1:8000`, and local-only alphanumeric `KVS_DYNAMODB_ACCESS_KEY_ID` / `KVS_DYNAMODB_SECRET_ACCESS_KEY` (DynamoDB Local rejects hyphens and underscores in access keys). When those credentials are set, the API creates the table and enables TTL automatically at startup. Leave them unset on AWS so the API uses its ECS task role.
- **Parallel worktrees:** override `DYNAMODB_PORT` in your shell or root `.env`, and match `KVS_DYNAMODB_ENDPOINT` in `apps/api/.env`.

## AWS Operations & Live Verification Checklist

- **`prod` protection & teardown:** `KvsTable` enables `deletionProtection` and `RemovalPolicy.RETAIN` in `prod` (mirroring Aurora). Before intentionally destroying a non-prod or retired `prod` table, disable deletion protection first.
- **PITR:** Enabled in both `dev` (`1` day) and `prod` (`14` days, matching Aurora `backupRetentionDays` clamped to `1..=35`). Restoring a table creates a new table name; update `KVS_TABLE_NAME` accordingly.
- **To verify on live AWS** (local tests run against DynamoDB Local 3.3.2):
  1. Confirm the ECS `api` task reaches DynamoDB through the Gateway VPC Endpoint (`NetworkStack`).
  2. Confirm `DescribeTable` reports `BillingMode: PAY_PER_REQUEST`, `TimeToLiveStatus: ENABLED` on `expires_at`, and `PointInTimeRecoveryStatus: ENABLED`.
  3. Confirm IAM rejects `dynamodb:Scan` on the API task role while `GetItem`, `PutItem`, `DeleteItem`, and `Query` succeed.
