# Optional Module: `cache` (AWS Standard)

Tenant-scoped shared cache backed by **Amazon ElastiCache Serverless for Valkey 9** (cluster mode) for the **AWS Standard** variant.

> **Fixed monthly cost (`~$7/month` minimum in Tokyo):**
> ElastiCache Serverless for Valkey bills a minimum of **100 MB** of data storage even when idle (~`$7/month` in `ap-northeast-1`), plus ECPU consumption.
> **Only add this module after measuring that PostgreSQL 18 is too slow for your workload.** Keep it disabled otherwise.

## When to Use This Module (and When PostgreSQL Is Enough)

- **Use `cache`** for values that are expensive to compute, read frequently across multiple API tasks, and safe to recompute after a miss or outage (for example, heavy cross-row aggregations or external API responses).
- **Keep data in PostgreSQL 18** when queries already meet latency targets with proper indexes, or when the value is authoritative state that cannot be lost or recomputed.

## Monthly Cost & Safety Caps (Tokyo `ap-northeast-1`)

- **`~$7/month` fixed minimum** (100 MB storage floor), plus ECPU usage.
- `ValkeyCache` sets explicit upper caps without minimum reservations:
  - **`dev`:** `DataStorage.Maximum = 1 GB`, `ECPUPerSecond.Maximum = 1,000`
  - **`prod`:** `DataStorage.Maximum = 5 GB`, `ECPUPerSecond.Maximum = 10,000`
- Snapshots are disabled (`snapshotRetentionLimit: 0`) because cached data is always recomputable.
- The cache is deleted with its stack in every environment, including `prod`, so removing the module also ends the monthly minimum.

## Tenant Isolation & Graceful Degradation

- **Only the tenant is separated for you.** Every member of a tenant who asks for the same key gets the same value, so:
  - Put everything the value depends on into the key: the user or role when the result differs by permission, filters, page, and language.
  - Check permissions before calling `get_or`. A cached value is returned without running `make`.
  - Put a version into the key (`dashboard:stats:v2`) when the meaning of the cached type changes. Tasks of the old and the new version run side by side during a deployment.
- **Mandatory tenant scoping:** `get_or` and `forget` both require `tenant_id: Uuid`. Every Valkey key is generated strictly as `<tenant_id>:<key>` by `cache::cache_key` (rejecting empty keys, keys over 256 bytes, whitespace, and control characters). Hash tags (`{...}`) are intentionally avoided to prevent hot shards.
- **A cache outage never fails a request:**
  - Startup is lazy: an unreachable cache never prevents `apps/api` from booting.
  - Every command runs under a short timeout (`500 ms` default, well below the web BFF's `10s` RPC limit).
  - Connections open in the background (`5 s` limit). The request that starts one waits at most `500 ms`, and all others bypass Valkey until it is open.
  - After a connection or timeout error, the store enters a brief cooldown (`5 s` default) so subsequent requests bypass Valkey immediately instead of stalling.
  - Schema changes or corrupt JSON entries are treated as cache misses and atomically upgraded via `IFEQ`.
  - Encoded values larger than `512 KiB` (`MAX_VALUE_BYTES`) are returned directly to the caller without being stored.

## Preventing Stale Writes After `forget`

A request that started computing from old database rows must never store its result after another request committed new rows and called `forget`. `get_or` prevents this race using a computation marker and Valkey 8.1+ `SET ... IFEQ`:

1. `SET <key> ?<random-id> NX GET PX 10000` returns the cached value (`=<json>`) if present, or plants a marker (`?<random-id>`) claiming the right to populate this key.
2. Compute the value with `make()` outside Valkey.
3. `SET <key> =<json> IFEQ ?<random-id> PX <keep>` stores the value **only if the marker is still there**. If another request called `forget` in the meantime, the marker is gone and the stale write is rejected.

If `make()` returns `Err` (or exceeds `MAX_VALUE_BYTES`), the marker is immediately deleted with `SET <key> "" IFEQ ?<random-id> PXAT 1` (an expiry in the past) so the next request can cache without waiting 10 seconds.

- **Always call `forget` after committing the PostgreSQL transaction**, never before.
- **Never call `get_or` inside a transaction that has written rows**, or in one that keeps an older snapshot (`REPEATABLE READ`). It would cache rows that are not committed yet, or rows from before a `forget`.
- Keep `make()` under 10 seconds. The marker expires after that, so a slower result is returned but never cached.

## Consistency Boundary

- Cached entries never share a transaction with PostgreSQL.
- Multi-key `forget` issues one `DEL` per key concurrently under a single timeout, so keys across different cluster hash slots never fail with `CROSSSLOT`.
- **When Valkey does not confirm a `DEL`** (timeout, outage, cooldown), `forget` still returns. From then on this API task computes those keys instead of reading them from the cache, and repeats the `DEL` in the background until it succeeds (up to 10,000 keys). Until that happens, other API tasks that can still reach Valkey may return the old value. If the task stops first, the old value stays until `keep` ends, so choose a `keep` you can accept as the longest staleness.
- Treat `cache` strictly as a performance optimization; PostgreSQL remains the source of truth.

## Usage Example (`apps/api`)

```rust
use std::time::Duration;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::connect::ConnectError;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DashboardStats {
    pub open_items: i64,
    pub overdue_items: i64,
}

pub async fn load_dashboard_stats(
    state: &crate::AppState,
    tenant_id: Uuid,
) -> Result<DashboardStats, ConnectError> {
    state
        .cache
        .get_or(tenant_id, "dashboard:stats", Duration::from_secs(60), || async {
            // Replace with your measured expensive PostgreSQL query.
            Ok(DashboardStats {
                open_items: 0,
                overdue_items: 0,
            })
        })
        .await
}

pub async fn after_item_committed(state: &crate::AppState, tenant_id: Uuid) {
    // Call strictly AFTER committing the PostgreSQL transaction.
    state.cache.forget(tenant_id, ["dashboard:stats"]).await;
}
```

## Testing with the Cache

A row that a test changes with SQL does not pass through the API. Nothing calls `forget` for it, so a value that was cached before is still returned until `keep` ends.

- **API tests:** every test has its own database, but all of them, and the runs before, share the local Valkey. Do not give a tenant a fixed ID, and change the rows through the RPC that calls `forget`.
- **E2E specs:** the tests of a group are signed in as the same user, with the same tenant. Call `clearCache` when the rows are in place, before the page opens:

```ts
// apps/web/e2e/dashboard.spec.ts
import { clearCache } from './cache';

await sql('TRUNCATE app.items');
await sql("INSERT INTO app.items (tenant_id, title) SELECT id, 'First' FROM app.tenants");
await clearCache();
await page.goto('/dashboard');
```

`clearCache` empties the whole Valkey. For the other `--parallel` groups that only means computing their values again, but do not run it while `cargo test` uses the same Valkey.

## Local Development

Root `compose.yaml` runs `valkey/valkey:9-alpine` as a single-node **cluster** (matching ElastiCache Serverless) with slots `0..=16383` assigned automatically on `${COMPOSE_HOST_IP:-127.0.0.1}:${VALKEY_PORT:-6379}:6379`.

- **macOS / Linux:** `docker compose --profile standard up -d` starts PostgreSQL 18 and Valkey 9.
- **Windows (`wslc`):** run the `wslc run` and `wslc exec ... cluster addslotsrange 0 16383` commands commented at the top of `compose.yaml`.
- **Environment (`apps/api/.env`):** `CACHE_ENDPOINT=127.0.0.1`, `CACHE_PORT=6379`, `CACHE_TLS=false`. Leave `CACHE_CLUSTER_NAME` and `CACHE_IAM_USER` unset locally.
- **Parallel worktrees:** override `VALKEY_PORT` in your shell or root `.env` and match `CACHE_PORT` in `apps/api/.env`. The container sets `--cluster-announce-port` from `VALKEY_PORT` so cluster slot discovery returns the overridden port.

## AWS Security, IAM Auth & Live Verification Checklist

- **Network:** Placed in `PRIVATE_ISOLATED` subnets with ingress restricted to TCP `6379-6380` exclusively from the API ECS service Security Group.
- **TLS & IAM authentication:** ElastiCache Serverless enforces TLS in transit and encryption at rest. `ValkeyCache` provisions a single IAM-enabled Valkey user (`userId === userName`) with least-privilege ACL commands (`+set +del +@connection +asking +readonly +cluster|slots +cluster|shards +cluster|nodes`), and grants the API task role `elasticache:Connect` strictly on the cache and user ARNs.
- **Token lifecycle:** `ElastiCacheIamCredentialsProvider` generates SigV4 tokens (`Action=connect&ResourceType=ServerlessCache&User=...`, `X-Amz-Expires=900`, 15-minute validity) using `aws-sigv4` (RustCrypto, zero `aws-lc-sys`) and refreshes them every **10 minutes** so connections re-authenticate well before the 12-hour connection limit.
- **To verify on live AWS** (local/CI tests run against `valkey/valkey:9-alpine` without TLS or IAM auth):
  1. Confirm the ECS `api` task connects over TLS with IAM SigV4 tokens and populates/reads a cached key.
  2. Confirm IAM auth refreshes cleanly after >15 minutes (new connections) and >12 hours (long-lived connections).
  3. Confirm non-API Security Groups cannot reach ports `6379-6380` on the cache Security Group.
  4. Confirm `DescribeServerlessCaches` reports `Engine: valkey`, `MajorEngineVersion: 9`, and the configured `CacheUsageLimits`.
