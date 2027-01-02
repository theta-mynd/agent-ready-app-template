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
4. **Outages:** A step that cannot run now returns `StepError::Unavailable`. The caller gets Connect `unavailable` (`reason = "orchestration_in_progress"`), the cause is only logged, and the run stays unfinished. Values that PostgreSQL refuses (SQLSTATE classes 22 and 23, such as a broken constraint) would fail again on every retry, so `?` on a `sqlx::Error` in a step turns them into a rejection. The `db::` functions of the API report them as `internal`, which counts as an outage: map the ones you expect to `StepError::Rejected`.
5. **Caller `< 10s` deadline:** `ORCHESTRATION_CALLER_TIMEOUT_MS` defaults to `7000` ms (capped at `9500` ms), below `apps/web`'s `10_000` ms `DEFAULT_API_CALL_TIMEOUT_MS`. If work exceeds that window, the caller receives Connect `unavailable` (`reason = "orchestration_in_progress"`) while the background task continues running.
6. **Cross-tenant recovery under `FORCE RLS`:** The API connects as `app_user` (`NOBYPASSRLS`). `app.list_unfinished_orchestration_tenants(p_limit)` is a `SECURITY DEFINER` SQL function that returns **only distinct `tenant_id` values** whose leases have expired (no payloads, request IDs, or caller IDs). Recovery then queries and resumes each run strictly inside that tenant's RLS transaction.

## Request IDs in Forms

Create the ID in `load()`, not in the component: a component runs on the server and again in the browser, and would create two IDs. The ID then has to follow the outcome:

- **Unknown outcome** (`ApiUnavailableError`, `internal`): keep the ID. The run may still finish, and a new ID would run the operation twice.
- **Known outcome** (success or a rejection): use a new ID. A corrected form that is sent with the old ID gets `request_conflict`.

To tell the user that the request is stored and that sending it again finishes it, check `findApiErrorReason(err.cause) === 'orchestration_in_progress'` on the `ApiUnavailableError`. `findApiErrorReason(err)` finds nothing, because the web helper wraps the error of the API. Without the reason, the request may or may not be stored.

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

## Writing a Workflow

The example reserves stock and then charges the account, which are two domains. A charge that is refused releases the stock.

**1. Write each domain operation as one function on a connection.** The RPC of the domain and the step both call it, so both check and refuse the same things. Return `StepError`: with `?`, a broken constraint becomes a rejection and an outage is tried again.

```rust
// apps/api/src/service/stock.rs
pub async fn reserve_stock(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    req: &ReserveStockRequest,
) -> Result<ReserveStockResponse, StepError> {
    let price: i32 = sqlx::query_scalar(
        "UPDATE app.stock SET amount = amount - 1 WHERE tenant_id = $1 AND sku = $2 AND amount > 0 RETURNING price",
    )
    .bind(tenant_id)
    .bind(&req.sku)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or_else(|| ConnectError::aborted("out of stock").with_reason("out_of_stock"))?;
    Ok(ReserveStockResponse { price })
}

// In the RPC of the domain, `?` turns the StepError into a ConnectError.
let mut tx = db::begin_tenant_tx(&state.pool, tenant.id).await?;
let out = reserve_stock(&mut tx, tenant.id, &req).await?;
tx.commit().await?;
codec.encode_response(&out)
```

**2. Write the steps, the workflow, and the RPC that starts it.** The messages that `buf` generates can be stored as they are.

```rust
// apps/api/src/service/order_flow.rs
const PLACE_ORDER: &str = "order_flow.v1.place_order";

// In the RPC, after `db::resolve_and_authorize_tenant`:
let out = state
    .orchestration
    .execute(tenant.id, &claims.sub, &req.request_id, PLACE_ORDER, &to_payload(&req)?)
    .await?;
codec.encode_response(&from_payload::<PlaceOrderResponse>(&out)?)

pub struct PlaceOrder;

impl OrchestrationWorkflow for PlaceOrder {
    fn operation(&self) -> &str {
        PLACE_ORDER
    }

    fn build_steps(
        &self,
        _caller_user_id: &str,
        payload: &Value,
    ) -> Result<Vec<Box<dyn OrchestrationStep>>, ConnectError> {
        let req: PlaceOrderRequest = from_payload(payload)?;
        Ok(vec![Box::new(ReserveStock(req.clone())), Box::new(Charge(req))])
    }

    fn build_response(&self, outputs: &[Value]) -> Result<Value, ConnectError> {
        let charge: Option<ChargeResponse> = from_payload(&outputs[1])?;
        Ok(to_payload(&PlaceOrderResponse {
            charge_id: charge.map(|x| x.charge_id),
        })?)
    }
}

struct ReserveStock(PlaceOrderRequest);

impl OrchestrationStep for ReserveStock {
    fn name(&self) -> &str {
        "reserve_stock"
    }

    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        ctx: StepContext<'a>,
    ) -> StepFuture<'a, Result<Value, StepError>> {
        Box::pin(async move {
            let req = ReserveStockRequest { sku: self.0.sku.clone() };
            to_payload(&stock::reserve_stock(conn, ctx.tenant_id, &req).await?)
        })
    }

    fn undo<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        tenant_id: Uuid,
        _caller_user_id: &'a str,
        _result: &'a Value, // what `run` returned
    ) -> StepFuture<'a, Result<(), StepError>> {
        Box::pin(async move {
            let req = ReleaseStockRequest { sku: self.0.sku.clone() };
            stock::release_stock(conn, tenant_id, &req).await?;
            Ok(())
        })
    }
}

struct Charge(PlaceOrderRequest);

impl OrchestrationStep for Charge {
    // `name` is "charge". `undo` is `Box::pin(async { Ok(()) })`: no later step can be refused.
    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        ctx: StepContext<'a>,
    ) -> StepFuture<'a, Result<Value, StepError>> {
        Box::pin(async move {
            let reserved: ReserveStockResponse = from_payload(&ctx.outputs[0])?;
            if reserved.price == 0 {
                return Ok(Value::Null); // nothing to do
            }
            let req = ChargeRequest { account_id: self.0.account_id.clone(), amount: reserved.price };
            to_payload(&billing::charge(conn, ctx.tenant_id, &req).await?)
        })
    }
}
```

**3. Register the workflow** in `OrchestrationRuntime::with_default_workflows` (`apps/api/src/orchestration/engine.rs`), which the server and `TestApp` use:

```rust
runtime.register_workflow(Arc::new(crate::service::order_flow::PlaceOrder));
```

A domain crate ("Domain crates" in `apps/api/README.md`) cannot be named there. It puts its workflows into its `Domain`, from which the server and `TestApp::with_domains` register them:

```rust
domain.workflows.push(Arc::new(PlaceOrder));
```

Keep in mind:

- `build_steps` runs before a request is stored and again on every retry. Check the request there, and give the same steps for the same request.
- A retry must send the same request. The example stores the whole message, so a retry that leaves out the `tenant_id` of the first request, or adds one, gets `request_conflict`, even for the same tenant. If your callers can differ in such a field, store only the fields of the domain, as `CreateTodoBatch` does.
- A shared domain function does not check the role of the caller. If the RPC of a domain requires one (`tenant.role`), the RPC of the workflow must require it, too, before it calls `execute`. Otherwise the workflow is a way around the check.
- Read the results of earlier steps from `ctx.outputs` instead of sharing in-memory state between steps: a resumed run skips completed steps, so shared state would be empty. A step that has nothing to do for a request can return `null`, and its `undo` should check for it.
- A step knows the ID of the caller (`ctx.caller_user_id`), but not the name or email of the token. Read them from `app.tenant_memberships`.
- Only what a step writes through `conn` is stored together with its result. Anything else, such as a call to another service, can happen twice.
- Step names are unique within a workflow, have at most 123 characters, and do not start with `undo:`. Do not rename the steps of a workflow while runs of it are unfinished.
- Stored requests, step results, and responses outlive a release, and a generated message refuses a field that it does not know. If you remove or rename a field, unfinished runs that stored it are stuck and finished ones no longer return their response. Keep the field and mark it `deprecated` instead. Adding a field is safe, but an older version of the API cannot read what the new one stored until it is replaced.
- `CreateTodoBatch` is a reference that uses the TODO sample. If your project removed the sample, also remove `CreateTodoBatch` from `rpc.rs`, `engine.rs`, `lib.rs`, `orchestration.proto`, the web helper, and the tests.

To stop a run halfway in a test, rename a table of a later step through `app.admin` and send the request: it returns `unavailable` with the reason `orchestration_in_progress`. Rename the table back, and the same `request_id` finishes the run.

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
# From apps/api/ with the local postgres-test (PostgreSQL 18) running
cargo test --test orchestration_integration
```
