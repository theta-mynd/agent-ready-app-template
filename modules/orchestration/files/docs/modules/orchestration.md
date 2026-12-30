# Optional Module: `orchestration`

Idempotent cross-domain orchestration backed by two tables in your existing Standard PostgreSQL 18 database (no external workflow engine, no new crates, and `$0` fixed monthly cost).

## When to Use This Module (and When a Single Transaction Is Enough)

- **Use a normal domain RPC** whenever an operation modifies tables owned by a single domain inside one PostgreSQL transaction.
- **Use `orchestration`** when one user action must coordinate multiple domain operations in order, guarantee each step executes at most once per `request_id`, undo completed steps in reverse order on a domain rejection, and resume safely after restarts or database outages.

## Lowest Monthly Cost (Tokyo)

- **`$0` fixed** beyond your existing Standard PostgreSQL 18 instance (GCP Cloud SQL, AWS Aurora PostgreSQL 18, or Azure PostgreSQL 18 Flexible Server).
- Adds two tables (`app.orchestrations` and `app.orchestration_step_results`) with `FORCE ROW LEVEL SECURITY` and one partial index for unfinished runs.

## Architecture & Consistency Guarantees

1. **Idempotent steps (`run_idempotent_step`):** Each step executes inside a tenant-scoped transaction (`db::begin_tenant_tx`) guarded by a transaction-local advisory lock (`pg_advisory_xact_lock`) and a `SAVEPOINT`. The step result is committed to `app.orchestration_step_results` in the same transaction as its domain writes.
2. **Conflict detection:** Reusing the same `(tenant_id, request_id)` with a different `operation` or canonical JSON `request_payload` returns Connect `aborted` with `common.v1.ErrorReason = "request_conflict"`.
3. **Reverse-order compensation:** When a domain step returns `StepError::Rejected`, completed forward steps are undone in reverse order under `undo:<step_name>` step keys so retries never re-run an already-undone compensation.
4. **Caller `< 10s` deadline:** `ORCHESTRATION_CALLER_TIMEOUT_MS` defaults to `7000` ms (capped at `9500` ms), below `apps/web`'s `10_000` ms `DEFAULT_API_CALL_TIMEOUT_MS`. If work exceeds that window, the caller receives Connect `unavailable` (`reason = "orchestration_in_progress"`) while the background task continues running.
5. **Cross-tenant recovery under `FORCE RLS`:** The API connects as `app_user` (`NOBYPASSRLS`). `app.list_unfinished_orchestration_tenants(p_limit)` is a `SECURITY DEFINER` SQL function that returns **only distinct `tenant_id` values** whose leases have expired (no payloads, request IDs, or caller IDs). Recovery then queries and resumes each run strictly inside that tenant's RLS transaction.
6. **Form-generated request IDs:** Generate `request_id` with `createOrchestrationRequestId()` (`apps/web/src/lib/orchestration.ts`) when rendering the form so double-clicks, retries, and reloads reuse the same key.

## Scale-to-Zero Behavior (GCP Standard & Azure `dev`)

On environments that scale to zero (`min_instance_count = 0` on GCP Cloud Run Standard and Azure Container Apps `dev`), an idle instance cannot poll in the background:

- **Primary guarantee (always `$0` extra):** Retrying the request with the same `request_id` always resumes from the first unfinished step (or unfinished undo) and finishes cleanly.
- **When instances stay warm** (e.g., AWS ECS Fargate / Azure `prod`), the built-in background worker (`ORCHESTRATION_RECOVERY_INTERVAL_SECS`, default `30`, `0` to disable) automatically picks up expired-lease runs.
- **If you need automatic recovery without retries on scale-to-zero clouds:** Either set `min_instance_count = 1` (adds fixed compute cost) or trigger an authenticated recovery endpoint from Cloud Scheduler / Azure Timer.

## Registering Custom Workflows

Implement `OrchestrationWorkflow` and `OrchestrationStep` from `crate::orchestration`, register your workflow on `OrchestrationRuntime::register_workflow(...)` in `apps/api/src/main.rs`, and expose a Connect RPC handler that calls `state.orchestration.execute(...)`.

## Post-Install Commands

```sh
cd apps/web && bun install
PATH="$PWD/apps/web/node_modules/.bin:$PATH" bunx @bufbuild/buf generate
```

## Running Tests

```sh
# From apps/api/ with local PostgreSQL 18 running
cargo test --test orchestration_integration
```
