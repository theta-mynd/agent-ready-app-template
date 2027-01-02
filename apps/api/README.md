# apps/api

Rust backend API service for the **Standard** multi-service architecture (internal API behind the SvelteKit BFF).

Implements **Connect RPC** (`application/json` and `application/proto`) over **Axum** and **`sqlx`** with **PostgreSQL `FORCE ROW LEVEL SECURITY`**, packaged in a hardened multi-stage **distroless** container image.

## Endpoints

| Method & Path | Auth | Description |
| :--- | :--- | :--- |
| `GET /healthz` | Public (internal Cloud Run probe) | Returns `200 OK` JSON `{"status":"ok","service":"agent-ready-app-api"}` |
| `POST /tenant.v1.TenantService/EnsurePersonalTenant` | `x-app-user-token` | Idempotently provisions and returns the caller's personal tenant |
| `POST /tenant.v1.TenantService/ListTenants` | `x-app-user-token` | Lists tenants the caller belongs to |
| `POST /tenant.v1.TenantService/GetActiveTenant` | `x-app-user-token` | Resolves and validates the caller's active tenant |
| `POST /tenant.v1.TenantService/ListMembers` | `x-app-user-token` | Lists current members and pending email invitations for a tenant (`owner`/`admin` only) |
| `POST /tenant.v1.TenantService/InviteMember` | `x-app-user-token` | Creates a pending email invitation for an organization tenant (`owner`/`admin` only; rejects personal tenants with `personal_tenant`, owner invites require `owner`) |
| `POST /tenant.v1.TenantService/RevokeInvitation` | `x-app-user-token` | Revokes a pending invitation (`owner`/`admin` only; owner invitations require `owner`) |
| `POST /tenant.v1.TenantService/UpdateMemberRole` | `x-app-user-token` | Changes a member's role (`owner`/`admin` only; owner changes require `owner`, protects last owner with `last_owner`) |
| `POST /tenant.v1.TenantService/RemoveMember` | `x-app-user-token` | Removes a member (`owner`/`admin` only; owner removals require `owner`, protects last owner with `last_owner`) |
| `POST /todo.v1.TodoService/ListTodos` | `x-app-user-token` | Lists tasks in the caller's authorized tenant (newest-first) |
| `POST /todo.v1.TodoService/CreateTodo` | `x-app-user-token` | Creates a new task in the caller's authorized tenant |
| `POST /todo.v1.TodoService/UpdateTodo` | `x-app-user-token` | Updates a task title within the caller's authorized tenant |
| `POST /todo.v1.TodoService/ToggleTodo` | `x-app-user-token` | Toggles task completion within the caller's authorized tenant |
| `POST /todo.v1.TodoService/DeleteTodo` | `x-app-user-token` | Deletes a task within the caller's authorized tenant |

Protobuf definitions live in [`../../proto/`](../../proto/) and are compiled at build time using `prost-build` + `pbjson-build`. Each crate compiles only the directories of `proto/` that its `build.rs` lists: add a new one to [`build.rs`](./build.rs), or to the `build.rs` of its [domain crate](#domain-crates).

## Security & Tenant RLS Model

1. **Signed User Assertion (`x-app-user-token`):** Every RPC endpoint validates a short-lived HS256 JWT (`iss = "agent-ready-app-bff"`, `aud = "agent-ready-app-api"`, non-empty `sub`, fail-closed `email_verified` boolean defaulting to `false`, 10s `exp` leeway) signed with `INTERNAL_API_JWT_SECRET`.
2. **Membership Verification & Pending Invitations (`SECURITY DEFINER` helpers):** Tenant lookup, personal tenant provisioning, and verified invitation acceptance run via `app.resolve_user_tenant`, `app.list_user_tenants`, `app.ensure_personal_tenant`, and `app.accept_pending_invitations` (invoked only when `email_verified = true`). Requesting an unauthorized `tenant_id` fails with Connect `permission_denied` (`403`). Set `AUTO_CREATE_PERSONAL_TENANT=false` (default `true`) for organization-only B2B deployments where users without a membership receive `not_found` (`no_tenant`) and `EnsurePersonalTenant` fails with `permission_denied` (`personal_tenant_disabled`).
3. **Transaction-Local RLS Binding (`app_user`, `NOBYPASSRLS`):** Every `TodoService` and member-management query runs inside a `sqlx` transaction after executing:
   ```sql
   SELECT set_config('app.current_tenant_id', $1, true);
   ```
   Every tenant-scoped table (for example `app.tenants`, `app.tenant_memberships`, `app.tenant_invitations`, and `app.todos`) enforces both `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` with fail-closed policies bound to `nullif(current_setting('app.current_tenant_id', true), '')::uuid`. `UpdateMemberRole` and `RemoveMember` re-read the caller's role under `FOR UPDATE` row locks so concurrent removals or demotions always preserve at least one `owner` (`aborted` / `last_owner`).

## Errors

Handlers return `ConnectError` (`src/connect.rs`), which is sent as a Connect error with the matching HTTP status:

- **Conflicts:** `ConnectError::already_exists(..)` and `ConnectError::aborted(..)` (both `409`). Add `.with_reason("period_closed")` when the web app has to tell several refusals apart: it sends a `common.v1.ErrorReason` detail, which `findApiErrorReason(err)` in `apps/web/src/lib/server/standard/api-client.ts` reads.
- **Database errors:** use `?` on a `sqlx` result. A connection I/O error, a closed pool, and no usable connection within 8 seconds (`db::ACQUIRE_TIMEOUT`) become `unavailable` (`503`); every other error, including a query that PostgreSQL itself ends while shutting down, becomes `internal` (`500`). The cause is only logged, together with the RPC path, `user_id`, and `tenant_id` of the request (`spans` in the JSON log).

`db::ACQUIRE_TIMEOUT` must stay below the web app's 10-second call timeout (`DEFAULT_API_CALL_TIMEOUT_MS`). Otherwise the web app gives up first and reports an outage as a timeout.

## Crates

`apps/api` is a Cargo workspace. Run the commands of this README here, in its root: they cover every crate except `proto-build`. CI also covers that one, with `--workspace`.

| Directory | Package | Contents |
| :--- | :--- | :--- |
| `src/`, `tests/` | The library | The router, authentication, tenants, errors, database helpers, and the services in `src/service/` |
| `server/` | `api-server` | The binary: startup, command-line modes, the embedded SQL migrations, and the list of domain crates |
| `test-support/` | `api-test-support` | The [shared helper](#shared-integration-test-helper-test-support) of the integration tests |
| `proto-build/` | `api-proto-build` | What the `build.rs` of a crate calls to compile directories of `proto/` |
| `domains/<name>/` | `<name>` | Optional: a [domain crate](#domain-crates) |

## Domain crates

A domain starts as a module in `src/service/`, like `todo`. A small app needs nothing else.

After a change in `src/`, Cargo compiles the whole library again, and everything that uses it. After a change in a domain crate, it compiles only that crate and the server. Move domains into crates of their own when these builds take too long. An example with eight domains and 37,000 lines of Rust, on 16 arm64 cores: after a change of one line, `cargo clippy --all-targets` took 1 s instead of 10 s, building the tests of that domain 3 s instead of 10 s, and building the server 5 s instead of 10 s.

A domain crate can use the library, but the library cannot use a domain crate: Cargo does not allow two packages to depend on each other. Keep what several domains need in the library.

### 1. Write the Crate

The example adds the domain `invoice`. Its contract is in `../../proto/invoice/v1/` and its SQL migration in `migrations/`, next to those of the library. The crate itself has four files.

`domains/invoice/Cargo.toml`:

```toml
[package]
name = "invoice"
edition = "2021"
publish = false

[dependencies]
agent-ready-app-api = { path = "../.." }
axum = "0.8"
pbjson = "0.9"
prost = "0.14"
serde = "1"
sqlx = { version = "0.9", default-features = false, features = ["postgres"] }

[build-dependencies]
api-proto-build = { path = "../../proto-build" }

[dev-dependencies]
api-test-support = { path = "../../test-support" }
serde_json = "1"
tokio = { version = "1", features = ["macros", "rt-multi-thread"] }
```

The generated code needs `pbjson`, `prost`, and `serde`. It also needs `pbjson-types = "0.9"` when the contract uses a type of `google.protobuf`, such as `Timestamp`.

`domains/invoice/build.rs`:

```rust
fn main() -> Result<(), Box<dyn std::error::Error>> {
    api_proto_build::compile(&["invoice"])
}
```

`domains/invoice/src/lib.rs`:

```rust
use axum::body::Bytes;
use axum::extract::{Extension, State};
use axum::http::HeaderMap;
use axum::response::Response;
use axum::routing::post;

use agent_ready_app_api::auth::AuthenticatedUser;
use agent_ready_app_api::connect::{ConnectCodec, ConnectError};
use agent_ready_app_api::{db, AppState, Domain};

use crate::proto::invoice::v1::{ListInvoicesRequest, ListInvoicesResponse};

pub mod proto {
    include!(concat!(env!("OUT_DIR"), "/packages.rs"));
}

pub fn domain() -> Domain {
    let mut domain = Domain::default();
    domain.routes = domain.routes.route(
        "/invoice.v1.InvoiceService/ListInvoices",
        post(list_invoices),
    );
    domain
}

async fn list_invoices(
    State(state): State<AppState>,
    Extension(AuthenticatedUser(claims)): Extension<AuthenticatedUser>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ConnectError> {
    let codec = ConnectCodec::from_headers(&headers)?;
    let req: ListInvoicesRequest = codec.decode(&body)?;

    let tenant = db::resolve_and_authorize_tenant(
        &state.pool,
        &claims,
        &req.tenant_id,
        state.auto_create_personal_tenant,
    )
    .await?;
    let mut tx = db::begin_tenant_tx(&state.pool, tenant.id).await?;

    let numbers =
        sqlx::query_scalar("SELECT number FROM app.invoices WHERE tenant_id = $1 ORDER BY number")
            .bind(tenant.id)
            .fetch_all(&mut *tx)
            .await?;

    tx.commit().await?;

    codec.encode_response(&ListInvoicesResponse { numbers })
}
```

`domains/invoice/tests/invoice_integration.rs`, with the [shared helper](#shared-integration-test-helper-test-support):

```rust
use axum::http::StatusCode;
use serde_json::json;

use api_test_support::{TestApp, TestUser};

const LIST_INVOICES: &str = "/invoice.v1.InvoiceService/ListInvoices";

#[tokio::test]
async fn a_new_tenant_has_no_invoices() {
    let app = TestApp::with_domains(vec![invoice::domain()]).await;
    let user = TestUser::new("user-1", "user@example.com");

    let (status, body) = app.call(LIST_INVOICES, &user, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body, json!({}));
}
```

### 2. Add It to the App

1. In `Cargo.toml`, add `"domains/*"` to both `members` and `default-members`. Once is enough for all domain crates. Without it, the server still builds, but `cargo test` and `cargo clippy` leave the crate out.
2. In `server/Cargo.toml`, add the dependency `invoice = { path = "../domains/invoice" }`.
3. In `server/src/main.rs`, add the line `invoice::domain(),` to the list in `domains()`.

Its routes now have the same user-token check, body limit, and request log as those of the library. `cargo test -p invoice` builds and runs only the tests of this crate. `cargo test` runs the tests of all crates.

Keep in mind:

- When a domain needs another feature of a crate that the library also uses, enable it in `apps/api/Cargo.toml`, not in the domain crate. Otherwise, Cargo compiles that crate and the library twice: with the feature, and without it for the other crates.
- Start from `Domain::default()`, as in the example. The crate then still compiles when `Domain` gets another field.
- When a `.proto` file imports another package, the crate gets Rust types of its own for that package, and not those of the library.
- A crate logs under its own name. Set `RUST_LOG=agent_ready_app_api=debug,invoice=debug` to see the debug logs of both.

## Local Development

### Prerequisites

- Rust toolchain pinned in [`rust-toolchain.toml`](./rust-toolchain.toml) (`cargo`, `rustfmt`, `clippy`; installed automatically by `rustup`)
- `protoc` (Protocol Buffers compiler)
- Docker (for local PostgreSQL 18 via root `compose.yaml`)

### Pinned Toolchain Updates

Dependabot monitors [`Dockerfile`](./Dockerfile) under the `docker` ecosystem, but does not update `rust-toolchain.toml` or GitHub Actions `toolchain:` inputs. When upgrading Rust, bump all of the following together and re-verify `cargo fmt --all --check`, `cargo clippy --all-targets -- -D warnings`, and `cargo test`:

- [`apps/api/rust-toolchain.toml`](./rust-toolchain.toml), `apps/native/src-tauri/rust-toolchain.toml`, and `apps/desktop-local/src-tauri/rust-toolchain.toml`
- `FROM rust:<version>-bookworm` in [`apps/api/Dockerfile`](./Dockerfile)
- `dtolnay/rust-toolchain` `toolchain:` inputs in `.github/workflows/rust-api-ci.yml`, `.github/workflows/web-app-ci.yml`, `.github/workflows/native-desktop-ci.yml`, and `.github/workflows/desktop-local-ci.yml`
- Re-verify (and update together if needed) the opt-in nightly branch-coverage toolchain date (`nightly-2026-12-01`) documented in `apps/api/README.md`, `apps/native/README.md`, and `apps/desktop-local/README.md`

### 1. Start PostgreSQL 18 (Standard profile)

From the repository root:

```bash
docker compose --profile standard up -d --wait postgres
```

When finished, stop the container from the repository root with `docker compose --profile standard down` (keeps the named volume; add `-v` to wipe data and re-run `docker/postgres/initdb.d/*.sql`).

`cargo test` does not use this container. It has one of its own, `postgres-test` (see [Testing & Verification](#testing--verification)).

### 2. Run Embedded SQL Migrations (`--migrate-only`)

Migrations run using the schema-owner `migrator` role (and do **not** require `INTERNAL_API_JWT_SECRET`):

```bash
cd apps/api
DATABASE_URL="postgres://migrator:local-dev-migrator-password@127.0.0.1:5432/app" \
  cargo run -- --migrate-only
```

### 2b. Provision an Organization Tenant (`--create-tenant`)

Create a non-personal organization tenant (`is_personal = false`) with a pending `owner` invitation for the first owner's email address (also uses the schema-owner `migrator` role and does **not** require `INTERNAL_API_JWT_SECRET`):

```bash
cd apps/api
DATABASE_URL="postgres://migrator:local-dev-migrator-password@127.0.0.1:5432/app" \
  cargo run -- --create-tenant "Acme Corp" --owner alice@example.com
# Optional custom slug: --slug acme-corp
```

The invitation converts into an `owner` membership automatically on the user's first verified sign-in.

### 3. Run the API Server (`app_user`, `NOBYPASSRLS`)

Copy [`.env.example`](./.env.example) to `.env` (read automatically by debug `cargo run` and `cargo test`; shell environment variables always take precedence, and release binaries ignore `.env` files) or pass the variables inline:

```bash
cd apps/api
DATABASE_URL="postgres://app_user:local-dev-app-password@127.0.0.1:5432/app" \
INTERNAL_API_JWT_SECRET="CHANGE_ME_LOCAL_DEV_INTERNAL_API_JWT_SECRET_32_BYTES_MIN" \
PORT=8080 \
RUST_LOG=info \
  cargo run
```

## Testing & Verification

```bash
cd apps/api

# Unit tests only (no PostgreSQL required)
cargo test --lib

# Full suite including PostgreSQL RLS integration tests
# (requires `docker compose --profile standard up -d --wait postgres-test`)
cargo test

# When `postgres-test` is published on another host port (e.g. a second checkout or worktree),
# give `cargo test` the same TEST_POSTGRES_PORT, in apps/api/.env or in the shell (the shell wins).
# `docker compose` does not read apps/api/.env: pass it the port in the shell or in the root .env.
#   TEST_POSTGRES_PORT=55433 docker compose --profile standard up -d --wait postgres-test
#   TEST_POSTGRES_PORT=55433 cargo test
# (TEST_MIGRATOR_DATABASE_URL / TEST_APP_DATABASE_URL / TEST_AUTH_DATABASE_URL override the full URLs.
# The tests create and drop `test_*` databases there, so the migrator role must be allowed to create
# databases and roles.)

# Formatting & lint checks
cargo fmt --all --check
cargo clippy --all-targets -- -D warnings
```

### Shared Integration Test Helper (`test-support/`)

The tests in `tests/` use `api_test_support::TestApp::new().await`, which gives every parallel test its own empty, freshly migrated PostgreSQL database (`test_<slot>`) cloned from a schema-hashed template database via `CREATE DATABASE ... STRATEGY FILE_COPY`:

- `TestApp::with_domains(vec![..]).await` does the same and adds [domain crates](#domain-crates) to the router.
- `app.call(path, &user, json)` / `app.call_proto(path, &user, &req)` send signed requests through the real Axum router.
- `api_test_support::error_reason(&body)` returns the reason of a refusal (`.with_reason(..)`), or `None`. Check it together with the status: several refusals share one code.
- `app.admin` connects as `migrator` to arrange or inspect rows directly; `app.pool` connects as `app_user` (`NOBYPASSRLS`) and can be closed to simulate a database outage.
- `api_test_support::logged(work).await` captures tracing events emitted on the current thread at every level without cross-test subscriber interference.

The `test_*` databases stay on the server (about 8 MB each) so that the next run can reuse the template. After a schema change, the run that builds the new template drops those of other schemas, except the ones that another run is using. `postgres-test` keeps its data in memory, so all these databases are gone when it stops. The development data in `postgres` is not affected.

Both PostgreSQL containers of the local `compose.yaml` enable `-c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_connections=500` for fast parallel database copies, and `postgres-test` also `-c file_copy_method=clone` (local development/test only — never use these flags in production).

> **Tip (password hashing in debug tests):** If your derived project adds a CPU-heavy crate such as `argon2`, debug builds run it unoptimized. Add the snippet below to `apps/api/Cargo.toml` to keep integration tests fast without slowing down the whole dependency build:
>
> ```toml
> [profile.dev.package.argon2]
> opt-level = 3
> ```

> **Tip (debuggers):** Dev builds keep only line tables for the code of the API, and no debug information for its dependencies, so that tests link fast. Panics and backtraces show the file and the line in the code of the API, but not for most frames inside a dependency, and a debugger shows no variables. Build with `CARGO_PROFILE_DEV_DEBUG=full cargo build` (or `cargo test`) when you need the variables of the API. To look inside a dependency, name it: `cargo test --config 'profile.dev.package.axum.debug="full"'`.

For a machine-readable JUnit XML report (`test-reports/api.xml`, git-ignored, configured in [`.config/nextest.toml`](./.config/nextest.toml) with `report-skipped = "ignored"` so `#[ignore]` tests are recorded as `<skipped>`), run the same suite with optional [`cargo-nextest`](https://nexte.st/):

```bash
bun scripts/test-report.ts
```

The wrapper clears any previous report before running `cargo nextest run --profile ci` (so a build failure cannot leave a stale `test-reports/api.xml` behind) and forwards extra arguments (for example `bun scripts/test-report.ts --lib` for unit tests without PostgreSQL). `cargo-nextest` does not run doctests; run `cargo test --doc` separately when doctest verification is needed.

For an opt-in machine-readable coverage summary (`target/llvm-cov/coverage-summary.json`, git-ignored under `target/`), run the suite with optional [`cargo-llvm-cov`](https://github.com/taiki-e/cargo-llvm-cov) (requires the `llvm-tools` rustup component on the pinned toolchain):

```bash
mkdir -p target/llvm-cov
cargo llvm-cov --workspace --ignore-filename-regex 'proto-build|test-support' --all-targets \
  --json --summary-only --output-path target/llvm-cov/coverage-summary.json
```

Without `--workspace`, the report has only the library: no server and no [domain crates](#domain-crates). The pattern leaves out the helpers of the build and the tests.

Pass `--lib` instead of `--all-targets` to measure unit tests only without PostgreSQL. For line-level LCOV output next to the summary, follow up with `cargo llvm-cov report --workspace --ignore-filename-regex 'proto-build|test-support' --lcov --output-path target/llvm-cov/lcov.info`, which reuses the previous run without rerunning the tests (`--output-path` cannot be passed twice to one command). The pinned stable toolchain ([`rust-toolchain.toml`](./rust-toolchain.toml)) reports line, region, and function coverage; branch coverage (`--branch` / `-Z coverage-options=branch`) requires a nightly Rust toolchain.

For opt-in **branch coverage** without changing [`rust-toolchain.toml`](./rust-toolchain.toml) or `Cargo.lock`, install the tested dated nightly toolchain once (~650 MB) and run `cargo-llvm-cov` with a separate `CARGO_LLVM_COV_TARGET_DIR` (~900 MB under git-ignored `target/`) so switching between stable and nightly does not rebuild dependencies:

```bash
# One-time setup
rustup toolchain install nightly-2026-12-01 --profile minimal --component llvm-tools

# Run branch coverage and write non-clobbering JSON + LCOV next to the stable reports
mkdir -p target/llvm-cov
CARGO_LLVM_COV_TARGET_DIR=target/llvm-cov-nightly \
  cargo +nightly-2026-12-01 llvm-cov --branch --workspace \
    --ignore-filename-regex 'proto-build|test-support' --all-targets --json --summary-only \
    --output-path target/llvm-cov/branch-summary.json
CARGO_LLVM_COV_TARGET_DIR=target/llvm-cov-nightly \
  cargo +nightly-2026-12-01 llvm-cov report --workspace \
    --ignore-filename-regex 'proto-build|test-support' --lcov \
    --output-path target/llvm-cov/lcov-branch.info
```

Pass `--lib` instead of `--all-targets` to measure unit tests only without PostgreSQL (in Windows PowerShell, set `$env:CARGO_LLVM_COV_TARGET_DIR = "target/llvm-cov-nightly"` before running the `cargo` commands and clear it afterwards with `Remove-Item Env:CARGO_LLVM_COV_TARGET_DIR`, so later stable runs keep using their own target directory). `branch-summary.json` populates `branches` and `lcov-branch.info` adds `BRDA:` records while keeping line, function, and region totals identical to the stable run. `cargo-llvm-cov` prints `warning: --branch option is unstable` on each run, `--mcdc` is not supported on this nightly, and LLVM branch coverage counts `if`/`else`, `let ... else`, `while`, `&&`/`||` operands, and `match` guards (`match` arms and `?` early returns are reported as regions rather than branches).

## Third-Party Licenses

Third-party license notices for the compiled Rust crates are generated with [`cargo-about`](https://embarkstudios.github.io/cargo-about/) using [`about.toml`](./about.toml) and [`about.hbs`](./about.hbs) for the package that is shipped (`server/`), committed at [`THIRD_PARTY_LICENSES.txt`](./THIRD_PARTY_LICENSES.txt), and copied into the runtime container image at `/licenses/THIRD_PARTY_LICENSES.txt` by [`Dockerfile`](./Dockerfile).

- **Regenerating and verifying locally:** use cargo-about **0.9.2**, the version CI installs (another version can generate different output and fail the CI drift check). Its binary needs the `cli` feature: `cargo install --locked --features cli cargo-about@0.9.2`.

  ```bash
  cd apps/api
  cargo about generate --locked --fail --manifest-path server/Cargo.toml -o THIRD_PARTY_LICENSES.txt about.hbs

  # Drift check
  tmp="$(mktemp)" && trap 'rm -f "$tmp"' EXIT
  cargo about generate --locked --fail --manifest-path server/Cargo.toml -o "$tmp" about.hbs
  diff -u THIRD_PARTY_LICENSES.txt "$tmp"
  ```

- **After dependency updates:** whenever `Cargo.lock` changes (including Dependabot `cargo` pull requests), regenerate `THIRD_PARTY_LICENSES.txt` with the command above and commit it in the same change.
- **CI enforcement:** [`.github/workflows/rust-api-ci.yml`](../../.github/workflows/rust-api-ci.yml) runs the same command and fails if any dependency introduces an unapproved SPDX license (outside `accepted` in `about.toml`) or if `THIRD_PARTY_LICENSES.txt` drifts out of sync with `Cargo.lock`.
- **Coverage boundary:**
  - **Covered:** Compiled Rust crates in `apps/api` across `x86_64-unknown-linux-gnu` and `aarch64-unknown-linux-gnu` targets (`/licenses/THIRD_PARTY_LICENSES.txt`), and web npm dependencies via `apps/web/build/licenses.txt` in [`apps/web`](../web/README.md).
  - **Not covered:** Base container image OS packages shipped in `gcr.io/distroless/cc-debian12:nonroot` (such as `glibc`, `libgcc`, and `ca-certificates`) or OS-provided WebView runtimes for the desktop wrapper. Derived projects distributing container images should decide whether to collect or mirror base-image notices separately.

## Container Build (Distroless)

Build from the **repository root** so `proto/` and `apps/api/` are both available in the Docker build context:

```bash
docker build -f apps/api/Dockerfile -t agent-ready-app-api .
```

The resulting `gcr.io/distroless/cc-debian12:nonroot` image serves HTTP on `PORT=8080` by default and accepts `--migrate-only` and `--create-tenant "<name>" --owner <email> [--slug <slug>]` as container arguments for one-off jobs.
