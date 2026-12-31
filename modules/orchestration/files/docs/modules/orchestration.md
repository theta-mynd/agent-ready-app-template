# Optional Module: `orchestration`

Idempotent cross-domain orchestration backed by two tables in your existing Standard PostgreSQL 18 database (no external workflow engine, no new crates, and `$0` fixed monthly cost).

## When to Use This Module (and When a Single Transaction Is Enough)

- **Use a normal domain RPC** whenever an operation modifies tables owned by a single domain inside one PostgreSQL transaction.
- **Use `orchestration`** when one user action must coordinate multiple domain operations in order, guarantee each step executes at most once per `request_id`, undo completed steps in reverse order on a domain rejection, and resume safely after restarts or database outages.

## Lowest Monthly Cost (Tokyo)

- **`$0` fixed** beyond your existing Standard PostgreSQL 18 instance (GCP Cloud SQL, AWS Aurora PostgreSQL 18, or Azure PostgreSQL 18 Flexible Server).
- Adds two tables (`app.orchestrations` and `app.orchestration_step_results`) with `FORCE ROW LEVEL SECURITY` and one partial index for unfinished runs.

## Architecture & Consistency Guarantees

1. **Idempotent steps (`run_idempotent_step`):** Each step executes inside a tenant-scoped transaction (`db::begin_tenant_tx`) guarded by a transaction-local advisory lock (`pg_advisory_xact_lock`) and a `SAVEPOINT`. The step result is committed to `app.orchestration_step_results` in the same transaction as its domain writes. PostgreSQL ends a step transaction that is idle for 15 seconds, so an instance that stopped in the middle of a step does not block a retry on another one. A step must therefore not wait that long for something other than the database.
2. **Conflict detection:** Reusing the same `(tenant_id, request_id)` with a different `operation`, canonical JSON `request_payload`, or user returns Connect `aborted` with `common.v1.ErrorReason = "request_conflict"`.
3. **Reverse-order compensation:** When a domain step returns `StepError::Rejected`, completed forward steps are undone in reverse order under `undo:<step_name>` step keys so retries never re-run an already-undone compensation. An undo that fails, for whatever reason, is tried again; the run stays `compensating` until every undo succeeded.
4. **Outages:** A step that cannot run now returns `StepError::Unavailable`. The caller gets Connect `unavailable`, the cause is only logged, and the run stays unfinished. Values that PostgreSQL refuses (SQLSTATE classes 22 and 23, such as a broken constraint) would fail again on every retry, so `?` on a `sqlx::Error` in a step turns them into a rejection. The `db::` functions of the API report them as `internal`, which counts as an outage: map the ones you expect to `StepError::Rejected`.
5. **Caller `< 10s` deadline:** `ORCHESTRATION_CALLER_TIMEOUT_MS` defaults to `7000` ms (capped at `9500` ms), below `apps/web`'s `10_000` ms `DEFAULT_API_CALL_TIMEOUT_MS`. If work exceeds that window, the caller receives Connect `unavailable` (`reason = "orchestration_in_progress"`) while the background task continues running.
6. **Cross-tenant recovery under `FORCE RLS`:** The API connects as `app_user` (`NOBYPASSRLS`). `app.list_unfinished_orchestration_tenants(p_limit)` is a `SECURITY DEFINER` SQL function that returns **only distinct `tenant_id` values** whose leases have expired (no payloads, request IDs, or caller IDs). Recovery then queries and resumes each run strictly inside that tenant's RLS transaction.

## Request IDs in Forms

Create the ID in `load()`, not in the component: a component runs on the server and again in the browser, and would create two IDs. The ID then has to follow the outcome:

- **Unknown outcome** (`ApiUnavailableError`, `internal`): keep the ID. The run may still finish, and a new ID would run the operation twice.
- **Known outcome** (success or a rejection): use a new ID. A corrected form that is sent with the old ID gets `request_conflict`.

```ts
// +page.server.ts
export const load = () => ({ requestId: createOrchestrationRequestId() });

export const actions = {
	default: async ({ request }) => {
		const data = await request.formData();
		const requestId = String(data.get('requestId') ?? '');
		try {
			await createApiTodoBatch(caller, tenantId, requestId, titles);
			return { requestId: createOrchestrationRequestId() };
		} catch (err) {
			const rejected =
				err instanceof ConnectError && err.code !== Code.Internal && err.code !== Code.Unknown;
			return fail(rejected ? 400 : 503, {
				requestId: rejected ? createOrchestrationRequestId() : requestId
			});
		}
	}
};
```

```svelte
<input type="hidden" name="requestId" value={form?.requestId ?? data.requestId}>
```

A second click and a reload that sends the form again reuse the ID. Opening the page anew creates a new one.

## What Continues Unfinished Work

A repeated request with the same `request_id` always continues with the first unfinished step (or undo), on every cloud and at no extra cost. The rest is an optimization that depends on whether an instance gets CPU between requests:

| Environment | Work after the response, and the recovery worker |
| :--- | :--- |
| **AWS** (`dev`, `prod`), **Azure** `prod` | Run all the time. |
| **Azure** `dev` | Run until the API scales to zero. |
| **GCP** | Run only while the instance handles a request (`cpu_idle = true`, request-based billing). A run that outlasts the caller timeout usually stops there until the next request. |

- The recovery worker looks for unfinished runs every `ORCHESTRATION_RECOVERY_INTERVAL_SECS` seconds (default `30`, `0` turns it off).
- **Recovery without a repeated request on GCP** needs `min_instance_count = 1` **and** `cpu_idle = false` for the API service, which adds a fixed compute cost. A minimum instance alone gets no CPU between requests. The alternative is an endpoint of your own that calls `run_recovery_pass`, called by Cloud Scheduler.

## Operating

- **Stuck runs:** Every failed attempt logs a warning with `tenant_id`, `request_id`, `step`, and the cause. A run that can never finish is tried again until you end it. Repair its data, then set `status = 'failed'` in `app.orchestrations` as the `migrator` role; nothing else sets this status, and callers then get `internal`.
- **Retention:** Runs and step results, including the request and response payloads, are kept until you delete them. A request ID protects against a second run only as long as its row exists, so delete only finished runs that are older than any possible retry.

## Registering Custom Workflows

Implement `OrchestrationWorkflow` and `OrchestrationStep` from `crate::orchestration`, register your workflow in `OrchestrationRuntime::with_default_workflows` (`apps/api/src/orchestration/engine.rs`, used by the server and by `TestApp`), and expose a Connect RPC handler that authorizes the caller and then calls `state.orchestration.execute(...)`.

- `build_steps` runs before a request is stored and again on every retry. Check the request there, and give the same steps for the same request.
- `OrchestrationStep::run` receives a `#[non_exhaustive]` `StepContext` (`ctx.tenant_id`, `ctx.request_id`, `ctx.caller_user_id`, `ctx.outputs`). Read the stored results of earlier steps from `ctx.outputs` instead of sharing in-memory state between steps: a resumed run skips completed steps, so shared state would be empty. A step that has nothing to do for a request can return `null`, and its `undo` should check for it.
- Step names are unique within a workflow, have at most 123 characters, and do not start with `undo:`. Do not rename the steps of a workflow while runs of it are unfinished.
- `CreateTodoBatch` is a reference that uses the TODO sample. If your project removed the sample, also remove `CreateTodoBatch` from `rpc.rs`, `engine.rs`, `lib.rs`, `orchestration.proto`, the web helper, and the tests.

## Post-Install Commands

```sh
cd apps/web && bun install
PATH="$PWD/apps/web/node_modules/.bin:$PATH" bunx @bufbuild/buf generate
```

The module adds a migration. Apply it to the local database from `apps/api/`; the deploy workflows run it before they roll out the new version:

```sh
DATABASE_URL="postgres://migrator:local-dev-migrator-password@127.0.0.1:5432/app" cargo run -- --migrate-only
```

## Running Tests

```sh
# From apps/api/ with local PostgreSQL 18 running
cargo test --test orchestration_integration
```
