# Changelog

All notable changes to **agent-ready-app-template** (formerly `lean-cloud-app-template`) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.13.0] - 2027-01-02

Converts `apps/api/` into a Cargo workspace so domains can live in their own crates under `apps/api/domains/<name>/` for faster incremental builds — a breaking v0.x change for derived Standard projects ([#529](https://github.com/theta-mynd/agent-ready-app-template/issues/529), [#530](https://github.com/theta-mynd/agent-ready-app-template/pull/530)) — and switches `apps/api/` dev builds to line-tables-only debug information with dependency debuginfo disabled to speed up test linking and halve `target/` size ([#527](https://github.com/theta-mynd/agent-ready-app-template/issues/527), [#528](https://github.com/theta-mynd/agent-ready-app-template/pull/528)).

### Added

- **Standard API Domain Crates & Cargo Workspace (`apps/api/`, `modules/`, `scripts/`, `docs/`, [#529](https://github.com/theta-mynd/agent-ready-app-template/issues/529), [#530](https://github.com/theta-mynd/agent-ready-app-template/pull/530)):**
  - Converted `apps/api/` into a Cargo workspace keeping the library at the root (`src/`, `tests/`), moving the binary and embedded SQL migrations to `server/` (`api-server`), moving the shared integration test helper to `test-support/` (`api-test-support`), and extracting protobuf codegen into `proto-build/` (`api-proto-build`) so optional domain crates under `apps/api/domains/<name>/` compile independently.
  - Added the `Domain` extension struct (`routes`, plus `workflows` when the `orchestration` module is installed) and updated `build_router(state, domains)` so domain crate routes inherit the app's user-token auth, body limit, and request tracing middleware; added a **Domain crates** walkthrough and full example in `apps/api/README.md`.
  - Updated `orchestration` to register domain crate workflows via `OrchestrationRuntime::with_domains` and fail fast at startup if two workflows register the same operation.
  - Updated `scripts/init.ts`, `scripts/modules.ts`, `apps/web/scripts/test-e2e-standard.ts`, `apps/api/Dockerfile`, `.dockerignore` (tightening `**/*.pem` with `!apps/api/certs/*.pem` and excluding `apps/api/test-reports/`), CI workflows, `README.md` / `docs/ja/README.md`, and `ADR-0004` / `ADR-0009` (+ Japanese mirrors and `docs/adr/log.md`) for the workspace layout.

### Changed

- **Breaking Changes for Derived Standard Projects (`v0.12.2` → `v0.13.0`, [#529](https://github.com/theta-mynd/agent-ready-app-template/issues/529), [#530](https://github.com/theta-mynd/agent-ready-app-template/pull/530)):**
  - `build_router` now takes `domains: Vec<Domain>` as its second argument (`vec![]` when unused), and `db::MIGRATOR` / `db::run_migrations` moved out of the library (`server/` embeds migrations for `--migrate-only`, and `api-test-support` loads `apps/api/migrations` at runtime via `OnceCell`).
  - Integration tests now import `api_test_support::TestApp` (and `api_test_support::files` for the `files` module) instead of `mod common;` / `mod files;`.
  - Each crate's `build.rs` now explicitly lists the `proto/` subdirectories it compiles (`api_proto_build::compile(...)`), and `cargo about generate` targets `--manifest-path server/Cargo.toml`.
  - `add <module>` now stops before writing anything in projects created with `v0.12.2` or earlier (single-crate `apps/api`) and prints the pinned command `bunx github:theta-mynd/agent-ready-app-template#v0.12.2 add <module>`.
- **Faster `apps/api/` Dev Builds (`apps/api/Cargo.toml`, `apps/api/README.md`, [#527](https://github.com/theta-mynd/agent-ready-app-template/issues/527), [#528](https://github.com/theta-mynd/agent-ready-app-template/pull/528)):**
  - Set `[profile.dev] debug = "line-tables-only"` and `[profile.dev.package."*"] debug = false` in `apps/api/Cargo.toml` to cut incremental link times and shrink `target/` by ~50% while preserving file/line numbers in workspace panics and backtraces, and documented `CARGO_PROFILE_DEV_DEBUG=full` and per-dependency `--config` overrides in `apps/api/README.md`.

## [0.12.2] - 2027-01-01

Updates the pinned Rust toolchain to `1.101.0` across all Rust crates, builder images, and CI workflows ([#520](https://github.com/theta-mynd/agent-ready-app-template/issues/520), [#523](https://github.com/theta-mynd/agent-ready-app-template/pull/523)), applies Rust, Bun, AWS CDK, and GitHub Actions dependency updates with regenerated third-party license notices ([#495](https://github.com/theta-mynd/agent-ready-app-template/pull/495)–[#519](https://github.com/theta-mynd/agent-ready-app-template/issues/519), [#522](https://github.com/theta-mynd/agent-ready-app-template/pull/522)), and raises the AWS Standard CDK Vitest timeout to prevent CI flakiness ([#521](https://github.com/theta-mynd/agent-ready-app-template/issues/521), [#524](https://github.com/theta-mynd/agent-ready-app-template/pull/524)).

### Changed

- **Rust `1.101.0` Toolchain Alignment (`apps/api/`, `apps/native/`, `apps/desktop-local/`, `.github/workflows/`, [#520](https://github.com/theta-mynd/agent-ready-app-template/issues/520), [#523](https://github.com/theta-mynd/agent-ready-app-template/pull/523)):**
  - Bumped the pinned Rust toolchain from `1.100.1` to `1.101.0` across `apps/api/Dockerfile`, the three `rust-toolchain.toml` files (`apps/api`, `apps/native/src-tauri`, `apps/desktop-local/src-tauri`), and the six Rust-running GitHub Actions workflows (`rust-api-ci.yml`, `web-app-ci.yml`, `native-desktop-ci.yml`, `native-mobile-ci.yml`, `desktop-local-ci.yml`, `optional-modules-ci.yml`).
- **Dependency & GitHub Actions Updates:**
  - GitHub Actions: updated SHA-pinned `taiki-e/install-action` (`2.91.6` → `2.91.12`, [#502](https://github.com/theta-mynd/agent-ready-app-template/pull/502)).
  - `apps/api`: updated `base64` (`0.22.1` → `0.23.1`, [#503](https://github.com/theta-mynd/agent-ready-app-template/pull/503)) and consolidated Cargo updates (`tokio` `1.55.0` → `1.55.1`, `uuid` `1.29.3` → `1.30.0`, `thiserror` `2.0.21` → `2.0.27`) with regenerated `apps/api/THIRD_PARTY_LICENSES.txt` ([#519](https://github.com/theta-mynd/agent-ready-app-template/issues/519), [#522](https://github.com/theta-mynd/agent-ready-app-template/pull/522)).
  - `apps/desktop-local`: updated `@sveltejs/adapter-static` (`4.0.1` → `4.0.2`, [#498](https://github.com/theta-mynd/agent-ready-app-template/pull/498)), `@types/node` (`26.6.11` → `26.6.12`, [#501](https://github.com/theta-mynd/agent-ready-app-template/pull/501)), `tailwind-variants` (`4.1.0` → `4.2.2`, [#507](https://github.com/theta-mynd/agent-ready-app-template/pull/507)), `svelte-check` (`4.8.1` → `4.8.2`, [#510](https://github.com/theta-mynd/agent-ready-app-template/pull/510)), `ast-v8-to-istanbul` (`1.0.8` → `1.1.1`, [#513](https://github.com/theta-mynd/agent-ready-app-template/pull/513)), and Cargo crates (`tokio` `1.55.0` → `1.55.1`, `uuid` `1.29.3` → `1.30.0`) with regenerated `apps/desktop-local/src-tauri/resources/licenses.html` ([#519](https://github.com/theta-mynd/agent-ready-app-template/issues/519), [#522](https://github.com/theta-mynd/agent-ready-app-template/pull/522)).
  - `apps/web`: updated `acorn` (`8.19.0` → `8.19.2`, [#499](https://github.com/theta-mynd/agent-ready-app-template/pull/499)), `@lucide/svelte` (`1.87.0` → `1.96.0`, [#505](https://github.com/theta-mynd/agent-ready-app-template/pull/505)), `tw-animate-css` (`1.4.0` → `1.5.0`, [#511](https://github.com/theta-mynd/agent-ready-app-template/pull/511)), `@sveltejs/adapter-bun` (`1.0.3` → `1.0.4`, [#515](https://github.com/theta-mynd/agent-ready-app-template/pull/515)), and `postgres` (`4.3.0` → `4.4.0`, [#517](https://github.com/theta-mynd/agent-ready-app-template/pull/517)).
  - `infra/aws/{light,standard}`: updated `aws-cdk-lib` (`2.279.0` → `2.280.0`, [#495](https://github.com/theta-mynd/agent-ready-app-template/pull/495), [#516](https://github.com/theta-mynd/agent-ready-app-template/pull/516)), `aws-cdk` (`2.1151.0` → `2.1152.0`, [#508](https://github.com/theta-mynd/agent-ready-app-template/pull/508), [#518](https://github.com/theta-mynd/agent-ready-app-template/pull/518)), and `@biomejs/biome` (`2.6.11` → `2.6.12`, [#504](https://github.com/theta-mynd/agent-ready-app-template/pull/504), [#512](https://github.com/theta-mynd/agent-ready-app-template/pull/512)).

### Fixed

- **AWS Standard CDK Test Timeout (`infra/aws/standard/test/`, [#521](https://github.com/theta-mynd/agent-ready-app-template/issues/521), [#524](https://github.com/theta-mynd/agent-ready-app-template/pull/524)):**
  - Raised the Vitest test timeout to 20 seconds in `stacks.test.ts` and `auth-and-guard.test.ts` (matching `infra/aws/light/test/light.test.ts`) so the initial CDK synth does not exceed the 5000 ms default timeout on CI runners.

## [0.12.1] - 2027-01-01

Improves developer ergonomics and testability for the `orchestration` ([#489](https://github.com/theta-mynd/agent-ready-app-template/issues/489), [#490](https://github.com/theta-mynd/agent-ready-app-template/pull/490)) and `cache` ([#491](https://github.com/theta-mynd/agent-ready-app-template/issues/491), [#492](https://github.com/theta-mynd/agent-ready-app-template/pull/492)) optional modules.

### Added

- **`orchestration` Optional Module — Shared Domain Functions & Workflow Guide (`modules/orchestration/`, [#489](https://github.com/theta-mynd/agent-ready-app-template/issues/489), [#490](https://github.com/theta-mynd/agent-ready-app-template/pull/490)):**
  - Implemented `From<StepError> for ConnectError` so a single domain function can be shared between a Connect RPC and an orchestration step while preserving rejection codes, messages, and reasons and logging outage causes internally.
  - Returned `ERROR_REASON_IN_PROGRESS` (`orchestration_in_progress`) when a step or undo encounters an outage, added `to_payload` / `from_payload` payload helpers (simplifying `CreateTodoBatch` to store `Todo` directly while remaining backward-compatible with `v0.12.0` stored results), attached a `tenant_id` / `request_id` tracing span to spawned orchestration tasks, and added a **Writing a Workflow** guide section to `docs/modules/orchestration.md`.
- **`cache` Optional Module — E2E Cache Reset Helper & Testing Guide (`modules/cache/`, [#491](https://github.com/theta-mynd/agent-ready-app-template/issues/491), [#492](https://github.com/theta-mynd/agent-ready-app-template/pull/492)):**
  - Added self-contained `apps/web/e2e/cache.ts` (`clearCache()`) reading `CACHE_ENDPOINT` and `CACHE_PORT` from the shell or `apps/api/.env` via `node:util` `parseEnv`, failing fast on timeouts (5 s) or `CACHE_TLS=true` without modifying `apps/web/e2e/env-file.ts`, and added a **Testing with the Cache** section to `docs/modules/cache.md`.

## [0.12.0] - 2026-12-31

Adds Standard organization tenants with member and invitation management ([#440](https://github.com/theta-mynd/agent-ready-app-template/issues/440)), introduces the Standard Optional Modules Architecture (`ADR-0009`, [#434](https://github.com/theta-mynd/agent-ready-app-template/issues/434)) along with four optional modules — `orchestration` ([#439](https://github.com/theta-mynd/agent-ready-app-template/issues/439)), `files` ([#435](https://github.com/theta-mynd/agent-ready-app-template/issues/435)), `kvs` ([#436](https://github.com/theta-mynd/agent-ready-app-template/issues/436)), and `cache` ([#438](https://github.com/theta-mynd/agent-ready-app-template/issues/438)) — records the settled Aurora DSQL re-evaluation decision ([#437](https://github.com/theta-mynd/agent-ready-app-template/issues/437), [#486](https://github.com/theta-mynd/agent-ready-app-template/pull/486)), and lands extensive Standard API, Web, and E2E developer-experience and reliability improvements ([#426](https://github.com/theta-mynd/agent-ready-app-template/issues/426)–[#433](https://github.com/theta-mynd/agent-ready-app-template/issues/433), [#444](https://github.com/theta-mynd/agent-ready-app-template/issues/444), [#459](https://github.com/theta-mynd/agent-ready-app-template/pull/459)–[#463](https://github.com/theta-mynd/agent-ready-app-template/pull/463), [#468](https://github.com/theta-mynd/agent-ready-app-template/issues/468)–[#470](https://github.com/theta-mynd/agent-ready-app-template/issues/470), [#476](https://github.com/theta-mynd/agent-ready-app-template/issues/476)–[#485](https://github.com/theta-mynd/agent-ready-app-template/pull/485)).

### Added

- **Standard Organization Tenants, Invitations & Member Management (`apps/api/`, `apps/web/`, `infra/`, `docs/`, [#440](https://github.com/theta-mynd/agent-ready-app-template/issues/440), [#452](https://github.com/theta-mynd/agent-ready-app-template/pull/452), [#454](https://github.com/theta-mynd/agent-ready-app-template/pull/454), [#458](https://github.com/theta-mynd/agent-ready-app-template/pull/458)):**
  - Added organization tenant CLI commands, member/invitation Connect RPCs, and the `AUTO_CREATE_PERSONAL_TENANT` toggle wired across GCP, AWS, and Azure Standard infrastructure and documentation.
  - Added invited-user sign-in handling, tenant switcher, no-tenant screen, and members management UI in `apps/web/`.
- **Standard Optional Modules Architecture & Framework (`ADR-0009`) (`modules/`, `scripts/module.ts`, `scripts/scaffold.ts`, `scripts/init.ts`, `docs/adr/0009-*.md`, `docs/ja/adr/0009-*.md`, [#434](https://github.com/theta-mynd/agent-ready-app-template/issues/434), [#464](https://github.com/theta-mynd/agent-ready-app-template/pull/464), [#465](https://github.com/theta-mynd/agent-ready-app-template/pull/465), [#437](https://github.com/theta-mynd/agent-ready-app-template/issues/437), [#486](https://github.com/theta-mynd/agent-ready-app-template/pull/486)):**
  - Added `bun run module add <id>` / `list` CLI and `--modules` flag support in `scaffold` and `init`, backed by idempotent marker-based anchors (zero trace when unselected) and manifest validation.
  - Authored OKF v0.3 ADR-0009 and its synchronized Japanese mirror, including the `#437` Aurora DSQL re-evaluation recording why Aurora PostgreSQL 18 remains the Standard transactional database (not planned).
- **`orchestration` Optional Module & Optional Modules CI (`modules/orchestration/`, `.github/workflows/optional-modules-ci.yml`, [#439](https://github.com/theta-mynd/agent-ready-app-template/issues/439), [#466](https://github.com/theta-mynd/agent-ready-app-template/pull/466), [#468](https://github.com/theta-mynd/agent-ready-app-template/issues/468), [#472](https://github.com/theta-mynd/agent-ready-app-template/pull/472)):**
  - Added cloud-neutral PostgreSQL 18 RLS-backed durable workflow orchestration (`workflows`, `workflow_steps`, `WorkflowWorker`, and `StepContext` passing prior step outputs to `run`), a demo `/workflows` UI, and the `Optional Modules CI` matrix workflow.
- **`files` Optional Module — AWS Standard S3 (`modules/files/`, [#435](https://github.com/theta-mynd/agent-ready-app-template/issues/435), [#467](https://github.com/theta-mynd/agent-ready-app-template/pull/467), [#469](https://github.com/theta-mynd/agent-ready-app-template/issues/469), [#474](https://github.com/theta-mynd/agent-ready-app-template/pull/474), [#478](https://github.com/theta-mynd/agent-ready-app-template/issues/478), [#479](https://github.com/theta-mynd/agent-ready-app-template/pull/479)):**
  - Added tenant-scoped S3 object storage with presigned upload/download URLs, `attachment` `Content-Disposition` filenames, server-side `put`/`read` helpers, Rust/Web domain test helpers for entities storing file IDs, CDK bucket and IAM wiring, and local emulator support.
- **`kvs` Optional Module — AWS Standard DynamoDB (`modules/kvs/`, [#436](https://github.com/theta-mynd/agent-ready-app-template/issues/436), [#471](https://github.com/theta-mynd/agent-ready-app-template/pull/471), [#484](https://github.com/theta-mynd/agent-ready-app-template/issues/484), [#485](https://github.com/theta-mynd/agent-ready-app-template/pull/485)):**
  - Added tenant-scoped DynamoDB key-value store with single-table key prefixing, typed item attributes including `DateTime` fields, CDK table and IAM wiring, and DynamoDB Local dev support.
- **`cache` Optional Module — AWS Standard ElastiCache Serverless for Valkey 9 (`modules/cache/`, [#438](https://github.com/theta-mynd/agent-ready-app-template/issues/438), [#475](https://github.com/theta-mynd/agent-ready-app-template/pull/475)):**
  - Added tenant-scoped Valkey 9 cluster-mode cache with IAM authentication, the `arat:module:api-accepted-licenses` anchor for `BSL-1.0`, atomic `forget` with background retry and cancel-safe local bypass, CDK ServerlessCache/CfnUser/security-group wiring, and Valkey 9 local/CI integration tests.
- **Standard Rust API Auto-Discovery, Error Mapping & Test Helpers (`apps/api/`, [#429](https://github.com/theta-mynd/agent-ready-app-template/issues/429), [#445](https://github.com/theta-mynd/agent-ready-app-template/pull/445), [#430](https://github.com/theta-mynd/agent-ready-app-template/issues/430), [#447](https://github.com/theta-mynd/agent-ready-app-template/pull/447), [#431](https://github.com/theta-mynd/agent-ready-app-template/issues/431), [#446](https://github.com/theta-mynd/agent-ready-app-template/pull/446), [#459](https://github.com/theta-mynd/agent-ready-app-template/pull/459)):**
  - Auto-discovered proto packages in `build.rs` and `proto.rs`.
  - Added `Conflict` and `Unavailable` Connect error codes with structured `ErrorReason` details and `sqlx` error mapping, plus an `error_reason` integration test helper.
  - Added the shared `TestApp` helper with isolated per-test databases and log capture.
- **Standard Web Helpers & Shared E2E Fixtures (`apps/web/`, [#432](https://github.com/theta-mynd/agent-ready-app-template/issues/432), [#448](https://github.com/theta-mynd/agent-ready-app-template/pull/448), [#433](https://github.com/theta-mynd/agent-ready-app-template/issues/433), [#450](https://github.com/theta-mynd/agent-ready-app-template/pull/450), [#460](https://github.com/theta-mynd/agent-ready-app-template/pull/460), [#462](https://github.com/theta-mynd/agent-ready-app-template/pull/462), [#463](https://github.com/theta-mynd/agent-ready-app-template/pull/463), [#470](https://github.com/theta-mynd/agent-ready-app-template/issues/470), [#473](https://github.com/theta-mynd/agent-ready-app-template/pull/473), [#480](https://github.com/theta-mynd/agent-ready-app-template/issues/480), [#481](https://github.com/theta-mynd/agent-ready-app-template/pull/481), [#482](https://github.com/theta-mynd/agent-ready-app-template/issues/482), [#483](https://github.com/theta-mynd/agent-ready-app-template/pull/483)):**
  - Balanced `test:e2e:standard --parallel` groups by recorded duration and added an opt-in `--split` glob.
  - Added shared Standard E2E fixtures with cached auth state, API process control, SQL helper, `uiLocale` option, and skip / re-sign-in / deadlock retry support.
  - Added the `tenantClients` helper for Standard screens, type-checked Playwright specs in `bun run check`, and documented `update({ navigate: false })` guidance for query-bearing screens.

### Fixed

- **AWS WAF Body Size Override (`infra/aws/`, [#426](https://github.com/theta-mynd/agent-ready-app-template/issues/426), [#441](https://github.com/theta-mynd/agent-ready-app-template/pull/441)):** Overrode `SizeRestrictions_BODY` to `Count` and enforced a configurable 16 KB body size limit.
- **Cargo Binary Path Resolution (`apps/web/`, `apps/desktop-local/`, [#427](https://github.com/theta-mynd/agent-ready-app-template/issues/427), [#442](https://github.com/theta-mynd/agent-ready-app-template/pull/442), [#444](https://github.com/theta-mynd/agent-ready-app-template/issues/444), [#449](https://github.com/theta-mynd/agent-ready-app-template/pull/449)):** Preferred `default_run` and package name in `parseCargoBinaryPath` and `check-release-seed`.
- **Standard E2E Sign-In & Layout State Preservation (`apps/web/`, [#428](https://github.com/theta-mynd/agent-ready-app-template/issues/428), [#443](https://github.com/theta-mynd/agent-ready-app-template/pull/443), [#461](https://github.com/theta-mynd/agent-ready-app-template/pull/461)):** Avoided double navigation on email sign-in, waited for page load in E2E, and preserved page state on query-only navigation in the `(app)` layout.
- **`files` Module Oversized File Selection (`modules/files/`, [#476](https://github.com/theta-mynd/agent-ready-app-template/issues/476), [#477](https://github.com/theta-mynd/agent-ready-app-template/pull/477)):** Kept the current page state when a picked file exceeds `maxBytes`.

## [0.11.1] - 2026-12-26

Fixes a Standard architecture crash where the web process exited with an unhandled error event when the PostgreSQL connection dropped abruptly during a checked-out Better Auth query ([#422](https://github.com/theta-mynd/agent-ready-app-template/issues/422), [#423](https://github.com/theta-mynd/agent-ready-app-template/pull/423)).

### Fixed

- **Standard Auth `pg.Pool` Busy-Client Error Handling (`apps/web/src/lib/server/standard/auth-db.ts`, `apps/web/tests/server/standard/auth-pool.test.ts`, [#422](https://github.com/theta-mynd/agent-ready-app-template/issues/422), [#423](https://github.com/theta-mynd/agent-ready-app-template/pull/423)):**
  - Attached an `error` listener (`onBusyClientError`) via `client.on('error', ...)` on `pool.on('acquire')` and removed it on `pool.on('release')` so abrupt TCP drops or resets during a Kysely `pool.connect()` query or transaction do not terminate the web process when `pg-pool` has detached its idle listener.
  - Shared error-code formatting without logging connection strings or credentials, and added unit plus real-`pg.Pool` regression tests verifying process survival, broken-client eviction on `release()`, recovery on the next query, and zero listener leaks on client reuse.

## [0.11.0] - 2026-12-25

Unifies the Tauri v2 client into `apps/native/` for desktop and mobile (Android API 34+ & iOS 26.0+) — a breaking v0.x rename from `apps/desktop/` — with CLI `--platforms` / `--native` pruning, full mobile `gen/` renaming, ADR-0008, and updated diagrams ([#253](https://github.com/theta-mynd/agent-ready-app-template/issues/253), [#373](https://github.com/theta-mynd/agent-ready-app-template/issues/373)–[#376](https://github.com/theta-mynd/agent-ready-app-template/issues/376), [#401](https://github.com/theta-mynd/agent-ready-app-template/issues/401), [#408](https://github.com/theta-mynd/agent-ready-app-template/issues/408)). Also adds opt-in parallel Standard E2E execution ([#406](https://github.com/theta-mynd/agent-ready-app-template/issues/406), [#412](https://github.com/theta-mynd/agent-ready-app-template/pull/412)), Standard auth PostgreSQL pool timeouts and Connect RPC deadlines/budgets ([#363](https://github.com/theta-mynd/agent-ready-app-template/issues/363)–[#366](https://github.com/theta-mynd/agent-ready-app-template/pull/366)), native `$BUILDPLATFORM` Docker cross-compilation ([#367](https://github.com/theta-mynd/agent-ready-app-template/issues/367), [#370](https://github.com/theta-mynd/agent-ready-app-template/pull/370)), AWS budget replacement and OIDC documentation updates ([#368](https://github.com/theta-mynd/agent-ready-app-template/issues/368), [#369](https://github.com/theta-mynd/agent-ready-app-template/issues/369), [#371](https://github.com/theta-mynd/agent-ready-app-template/pull/371), [#372](https://github.com/theta-mynd/agent-ready-app-template/pull/372)), repository-wide dependency updates, and a security fix for the `glib` unsoundness advisory in `apps/native/` ([#417](https://github.com/theta-mynd/agent-ready-app-template/issues/417), [#418](https://github.com/theta-mynd/agent-ready-app-template/pull/418)).

### Changed

- **Unified `apps/native/` Rename & Native Auth Bridge — Breaking (`apps/native/`, `apps/web/`, `scripts/`, `.github/workflows/native-desktop-ci.yml`, [#253](https://github.com/theta-mynd/agent-ready-app-template/issues/253), [#373](https://github.com/theta-mynd/agent-ready-app-template/issues/373), [#377](https://github.com/theta-mynd/agent-ready-app-template/pull/377)):**
  - Renamed `apps/desktop/` to `apps/native/` (`agent-ready-app-native`, `agent_ready_app_native_lib`, `--target=native`) and `.github/workflows/desktop-ci.yml` to `.github/workflows/native-desktop-ci.yml` while keeping `apps/desktop-local/` isolated.
  - Unified the web native auth bridge (`desktop-auth.ts` → `native-auth.ts`, `DESKTOP_DEEP_LINK_SCHEME` → `NATIVE_DEEP_LINK_SCHEME`, `arat-desktop.` → `arat-native.`, handoff button `"Open App"`), updated `scripts/scaffold.ts`, `scripts/init.ts`, Dependabot entries, and docs/skills references.
- **Dependency & GitHub Actions Updates:**
  - GitHub Actions: updated SHA-pinned `azure/login` (`3.1.0` → `3.1.1`, [#378](https://github.com/theta-mynd/agent-ready-app-template/pull/378)), `google-github-actions/auth` (`3.0.0` → `3.1.0`, [#379](https://github.com/theta-mynd/agent-ready-app-template/pull/379)), `aws-actions/configure-aws-credentials` (`6.3.2` → `6.3.3`, [#385](https://github.com/theta-mynd/agent-ready-app-template/pull/385)), and `taiki-e/install-action` (`2.91.1` → `2.91.6`, [#409](https://github.com/theta-mynd/agent-ready-app-template/pull/409)).
  - `apps/web`: updated `@vitest/istanbul-lib-coverage` / `@vitest/istanbul-lib-report` (`2.1.1` → `2.2.0`, [#381](https://github.com/theta-mynd/agent-ready-app-template/pull/381)), `bits-ui` (`2.22.0` → `2.24.3`, [#384](https://github.com/theta-mynd/agent-ready-app-template/pull/384)), `postgres` (`4.2.0` → `4.3.0`, [#388](https://github.com/theta-mynd/agent-ready-app-template/pull/388)), `@playwright/test` (`1.65.1` → `1.66.1`, [#393](https://github.com/theta-mynd/agent-ready-app-template/pull/393)), and `@aws-sdk/dsql-signer` (`3.1185.0` → `3.1194.0`, [#399](https://github.com/theta-mynd/agent-ready-app-template/pull/399)).
  - `apps/desktop-local`: updated `@vitest/istanbul-lib-coverage` / `@vitest/istanbul-lib-report` (`2.1.1` → `2.2.0`, [#387](https://github.com/theta-mynd/agent-ready-app-template/pull/387)), `svelte-check` (`4.7.9` → `4.8.1`, [#396](https://github.com/theta-mynd/agent-ready-app-template/pull/396)), `tw-animate-css` (`1.4.0` → `1.5.0`, [#397](https://github.com/theta-mynd/agent-ready-app-template/pull/397)), `@biomejs/biome` (`2.6.9` → `2.6.11`, [#400](https://github.com/theta-mynd/agent-ready-app-template/pull/400)), `acorn` (`8.19.0` → `8.19.2`, [#413](https://github.com/theta-mynd/agent-ready-app-template/issues/413), [#414](https://github.com/theta-mynd/agent-ready-app-template/pull/414)), and Cargo crates (`rusqlite` `0.43.0` → `0.44.0`, `libsqlite3-sys` `0.40.0` → `0.41.0`, `sqlite-wasm-rs` `0.6.3` → `0.7.1`, `chrono` `0.4.45` → `0.4.46`, `tokio` `1.54.2` → `1.55.0`) with regenerated `src-tauri/resources/licenses.html` ([#415](https://github.com/theta-mynd/agent-ready-app-template/issues/415), [#416](https://github.com/theta-mynd/agent-ready-app-template/pull/416)).
  - `apps/api`: updated Cargo crates (`tracing` `0.1.44` → `0.1.45`, `tracing-attributes` `0.1.31` → `0.1.32`, `tokio` `1.54.2` → `1.55.0`, transitive `windows-link` `0.101.0`) with regenerated `THIRD_PARTY_LICENSES.txt` ([#415](https://github.com/theta-mynd/agent-ready-app-template/issues/415), [#416](https://github.com/theta-mynd/agent-ready-app-template/pull/416)).
  - `infra/aws/{light,standard}`: updated `aws-cdk` (`2.1150.0` → `2.1151.0`, [#382](https://github.com/theta-mynd/agent-ready-app-template/pull/382), [#383](https://github.com/theta-mynd/agent-ready-app-template/pull/383)) and `typescript` (`7.0.2` → `7.1.2`, [#413](https://github.com/theta-mynd/agent-ready-app-template/issues/413), [#414](https://github.com/theta-mynd/agent-ready-app-template/pull/414)).

### Added

- **Android & iOS Mobile Targets, Mobile License Viewer, and Mobile CI (`apps/native/`, `.github/workflows/native-mobile-ci.yml`, [#253](https://github.com/theta-mynd/agent-ready-app-template/issues/253), [#374](https://github.com/theta-mynd/agent-ready-app-template/issues/374), [#402](https://github.com/theta-mynd/agent-ready-app-template/pull/402), [#401](https://github.com/theta-mynd/agent-ready-app-template/issues/401), [#403](https://github.com/theta-mynd/agent-ready-app-template/pull/403)):**
  - Separated desktop-only helpers into `src/desktop.rs`, gated desktop-only window APIs with `#[cfg(desktop)]`, and added `DeepLinkGate` plus off-UI-thread external URL opening for reliable mobile OAuth callbacks.
  - Added the committed Android project (`apps/native/src-tauri/gen/android/`, `minSdk = 34`, `targetSdk = 36`, `compileSdk = 36`, custom URL scheme `agentreadyapp`, `singleTask`, debug-only `network_security_config.xml`, `CookieManager.flush()`, edge-to-edge insets, `android:allowBackup="false"`, and branded launcher icons) and Rust consistency test.
  - Added the committed Apple/iOS project (`apps/native/src-tauri/gen/apple/`, `IPHONEOS_DEPLOYMENT_TARGET = 26.0`, `TaoSceneDelegate` cold-start launch URL forwarding for iOS 26 UIScene lifecycle, navigation-decision `DeepLinkGate` release, branded AppIcon, and Rust consistency test checking `CFBundleShortVersionString` / `CFBundleVersion`).
  - Implemented the zero-IPC `<scheme>://licenses` viewer (`public/licenses.css`, `public/licenses-viewer.html`, superset `public/licenses.html` via `cargo-about` covering desktop, Android, and iOS targets) and linked it from `apps/web`'s `/licenses` page when `NATIVE_DEEP_LINK_SCHEME` is set.
  - Added `.github/workflows/native-mobile-ci.yml` with `Android Debug APK (aarch64)` and `iOS Simulator Debug App (aarch64-sim)` jobs verifying committed `gen/` trees remain unchanged.
- **CLI `--platforms` / `--native` Pruning & Full Mobile `--name` Renaming (`scripts/scaffold.ts`, `scripts/init.ts`, `.github/workflows/scripts-ci.yml`, [#375](https://github.com/theta-mynd/agent-ready-app-template/issues/375), [#407](https://github.com/theta-mynd/agent-ready-app-template/pull/407), [#408](https://github.com/theta-mynd/agent-ready-app-template/issues/408), [#411](https://github.com/theta-mynd/agent-ready-app-template/pull/411)):**
  - Added `--platforms <all|desktop|mobile>` to `scripts/scaffold.ts` and `--native <all|desktop|mobile|none>` to `scripts/init.ts` with validation, interactive prompts, per-platform pruning of `gen/android`, `gen/apple`, mobile config overrides, CI workflows, and Dependabot entries.
  - Rewrote Android identifiers/packages/directories, Apple `project.yml` / `Podfile` / `Sources/` / `_iOS/` / entitlements / `.xcodeproj` / `.xcscheme` (single-pass replacement avoiding double expansion), and remaining display-name files (`DEFAULT_WINDOW_TITLE`, `public/index.html`, `capabilities/default.json`) when `--name` is supplied, deriving the desktop window title from `productName` with a fallback unit test.
- **Unified Native Documentation, ADR-0008 & Diagrams (`docs/adr/0008-*.md`, `docs/ja/`, `docs/architecture/`, `README.md`, `apps/native/README.md`, [#376](https://github.com/theta-mynd/agent-ready-app-template/issues/376), [#410](https://github.com/theta-mynd/agent-ready-app-template/pull/410)):**
  - Authored OKF v0.3 ADR-0008 (unified native shell architecture) and its synchronized Japanese mirror, updated `docs/adr/index.md` and `log.md`, refreshed `apps/native/README.md` and root READMEs (EN/JA), and updated all six cloud `.drawio` / `.drawio.svg` diagrams to label the client box `"Native App (Tauri v2) / Desktop & Mobile (apps/native)"`.
- **Opt-In Parallel Standard E2E Mode (`apps/web/scripts/test-e2e-standard.ts`, `apps/web/playwright.config.ts`, `apps/web/README.md`, [#406](https://github.com/theta-mynd/agent-ready-app-template/issues/406), [#412](https://github.com/theta-mynd/agent-ready-app-template/pull/412)):**
  - Added opt-in `--parallel <n>` mode (default: `1`, serial unchanged) building API and web once, provisioning isolated temporary PostgreSQL databases and distinct ports/API processes per group, merging Playwright blob reports into `test-reports/e2e.json`, enforcing strict expected-test inventory checks, and cleaning up processes/temp DBs on exit, `SIGINT`, and `SIGTERM`.
- **Standard Auth PostgreSQL Pool Timeouts (`apps/web/src/lib/server/standard/auth-db.ts`, `apps/web/tests/server/standard/auth-pool.test.ts`, [#365](https://github.com/theta-mynd/agent-ready-app-template/issues/365), [#366](https://github.com/theta-mynd/agent-ready-app-template/pull/366)):**
  - Added bounded defaults for `connectionTimeoutMillis` (`10_000` ms), `statement_timeout` (`5_000` ms), and `query_timeout` (`8_000` ms), validating overrides as finite positive integers and evicting clients whose query timed out so stalled connections are not reused.
- **AWS GHE.com & Immutable OIDC Subject Documentation (`infra/aws/{light,standard}/README.md`, [#368](https://github.com/theta-mynd/agent-ready-app-template/issues/368), [#371](https://github.com/theta-mynd/agent-ready-app-template/pull/371)):**
  - Documented `-c githubOidcHost` for GHE.com and `-c githubRepositoryId` (`sub_claim_prefix`) for immutable ID-based OIDC subjects, adding the one-time OIDC setup section to `infra/aws/light/README.md`.

### Fixed

- **Standard Connect RPC Deadlines & Shared Request Budgets (`apps/web/`, `docs/adr/0004-*.md`, `docs/ja/adr/0004-*.md`, [#363](https://github.com/theta-mynd/agent-ready-app-template/issues/363), [#364](https://github.com/theta-mynd/agent-ready-app-template/pull/364)):**
  - Set `DEFAULT_API_CALL_TIMEOUT_MS` (`10s`) on `createConnectTransport` and per-call RPC wrappers, shared `DEFAULT_API_REQUEST_BUDGET_MS` (`15s`) across sequential tenant/Todo RPCs, forwarded `req.signal` to GCP metadata token fetches, mapped `Code.DeadlineExceeded` to `ApiUnavailableError` with preserved `cause`, and logged swallowed stalls in `resolveOptionalActiveTenant`.
- **Native `$BUILDPLATFORM` Docker Cross-Compilation (`apps/api/Dockerfile`, `apps/web/Dockerfile`, `.github/workflows/deploy-aws-standard.yml`, `infra/azure/standard/README.md`, [#367](https://github.com/theta-mynd/agent-ready-app-template/issues/367), [#370](https://github.com/theta-mynd/agent-ready-app-template/pull/370)):**
  - Moved heavy Rust API and web build stages onto `--platform=$BUILDPLATFORM` with GNU cross-compilation for `linux/arm64` (avoiding QEMU timeouts that outlive AWS OIDC sessions) and documented stripping `--platform=...` when using `az acr build`.
- **AWS Budget Replacement on Notification Updates (`infra/aws/{light,standard}/`, [#369](https://github.com/theta-mynd/agent-ready-app-template/issues/369), [#372](https://github.com/theta-mynd/agent-ready-app-template/pull/372)):**
  - Appended a deterministic 8-character SHA-256 hash of the resolved `NotificationsWithSubscribers` property to `BudgetName` so adding or modifying budget alert emails replaces cleanly in CloudFormation while keeping `BudgetName` stable on amount-only changes.

### Security

- **Resolved `glib` Unsoundness Advisory in `apps/native` (`GHSA-wrw7-89jp-8q8g` / `RUSTSEC-2024-0429`, `apps/native/src-tauri/Cargo.lock`, `apps/native/public/licenses.html`, [#417](https://github.com/theta-mynd/agent-ready-app-template/issues/417), [#418](https://github.com/theta-mynd/agent-ready-app-template/pull/418)):**
  - Updated the Tauri v2 crate family (`tauri`, `tauri-build`, `tauri-plugin`, `tauri-codegen`, `tauri-macros`, `tauri-runtime`, `tauri-runtime-wry`, `tauri-utils`) from `2.12.7` to `2.13.1`, upgrading transitive `glib` from `0.18.5` to `0.22.11` (`gtk 0.19.0`, `webkit2gtk 3.1.0`, `wry 0.58.2`, `tao 0.38.0`), dropping duplicate legacy transitive crates, and regenerating `apps/native/public/licenses.html`.

## [0.10.7] - 2026-12-21

Updates the pinned Bun toolchain to `1.5.0` across the repository and migrates AWS Light Lambda ZIP packaging from the external `zip` CLI to native `Bun.Archive` ([#358](https://github.com/theta-mynd/agent-ready-app-template/issues/358), [#359](https://github.com/theta-mynd/agent-ready-app-template/pull/359)).

### Changed

- **Bun `1.5.0` Toolchain Update (`.bun-version`, `apps/web/Dockerfile`, `apps/web/README.md`, [#358](https://github.com/theta-mynd/agent-ready-app-template/issues/358), [#359](https://github.com/theta-mynd/agent-ready-app-template/pull/359)):**
  - Bumped pinned Bun toolchain from `1.4.5` to `1.5.0` across `.bun-version`, all four `apps/web/Dockerfile` stages (`oven/bun:1.5.0` / `oven/bun:1.5.0-distroless`), and `apps/web/README.md`.
- **Native `Bun.Archive` Lambda ZIP Packaging (`apps/web/scripts/bundle-lambda.ts`, [#358](https://github.com/theta-mynd/agent-ready-app-template/issues/358), [#359](https://github.com/theta-mynd/agent-ready-app-template/pull/359)):**
  - Replaced the external `zip -qrX` CLI invocation with `Bun.Archive.write(..., { format: 'zip', compress: 'deflate' })` so `bun run bundle:lambda` runs natively across Windows, macOS, and Linux without requiring an external `zip` binary.
  - Added a fail-fast Bun `>= 1.5.0` version guard before clearing `.lambda/`, preserved symbolic link targets (`statSync`) and empty directory entries (matching `zip -r`), skipped macOS `._*` AppleDouble files, and rejected broken links, symlink loops (`realpathSync`), and unsupported file types.

## [0.10.6] - 2026-12-21

Fixes mock-screen E2E handling for overlay screens (`overlay_of`) with manifest reference validation across both `apps/web` and `apps/desktop-local` ([#344](https://github.com/theta-mynd/agent-ready-app-template/issues/344), [#355](https://github.com/theta-mynd/agent-ready-app-template/pull/355)), updates Bun, Cargo, AWS CDK, and GitHub Actions dependencies across the repository ([#345](https://github.com/theta-mynd/agent-ready-app-template/issues/345)–[#349](https://github.com/theta-mynd/agent-ready-app-template/issues/349), [#350](https://github.com/theta-mynd/agent-ready-app-template/pull/350)–[#354](https://github.com/theta-mynd/agent-ready-app-template/pull/354), [#317](https://github.com/theta-mynd/agent-ready-app-template/pull/317), [#324](https://github.com/theta-mynd/agent-ready-app-template/pull/324), [#330](https://github.com/theta-mynd/agent-ready-app-template/pull/330), [#335](https://github.com/theta-mynd/agent-ready-app-template/pull/335)), and updates the `LICENSE` copyright holder ([#306](https://github.com/theta-mynd/agent-ready-app-template/pull/306)).

### Fixed

- **Mock-Screen E2E Support & Validation for `overlay_of` Screens (`apps/web/`, `apps/desktop-local/`, [#344](https://github.com/theta-mynd/agent-ready-app-template/issues/344), [#355](https://github.com/theta-mynd/agent-ready-app-template/pull/355)):**
  - Added optional `overlay_of?: string` to `MockScreen` (`apps/web/src/lib/server/mock.ts`, `apps/desktop-local/src/lib/mock.ts`) and guarded path-level checks (`serves the first state without ?state=` and unknown `?state=` 404/not-found) in `e2e/mock-screens.spec.ts` with `!screen.overlay_of` so overlay screens (dialogs, sheets) sharing an underlying screen's path still run per-state checks, screenshots, `/mock` index listing, and flag-off checks without false failures.
  - Added `overlayErrors(screens)` (`e2e/mock-screens.overlay.ts`) and a `test:mock` assertion in both apps so `bun run test:mock` fails if `overlay_of` names a missing screen, another overlay (including self-references and chains), a screen at another path (ignoring query strings), or a `scaffolded: false` screen under a scaffolded overlay, backed by unit tests (`tests/mock-screens-overlay.test.ts`, `tests/server/mock.test.ts`, `tests/mock.test.ts`) and updated `README.md` documentation.

### Changed

- **Dependency & GitHub Actions Updates:**
  - `apps/web` ([#346](https://github.com/theta-mynd/agent-ready-app-template/issues/346), [#354](https://github.com/theta-mynd/agent-ready-app-template/pull/354)): updated `@aws-sdk/client-ssm` (`^3.1179.0` → `^3.1186.0`), `@biomejs/biome` (`2.6.9` → `2.6.11`), `@fontsource-variable/geist` (`^5.3.0` → `^5.3.1`), `@sveltejs/vite-plugin-svelte` (`^7.3.1` → `^7.3.3`), and `better-auth` (`^1.7.29` → `^1.7.30`).
  - `apps/desktop-local` ([#347](https://github.com/theta-mynd/agent-ready-app-template/issues/347), [#353](https://github.com/theta-mynd/agent-ready-app-template/pull/353)): updated `@inlang/paraglide-js` (`^3.2.2` → `^3.5.0`), `@lucide/svelte` (`^1.83.0` → `^1.88.0`), `@sveltejs/kit` (`^3.2.0` → `^3.5.1`), `bits-ui` (`^2.20.0` → `^2.24.0`), `svelte` (`^5.57.3` → `^5.60.2`), and Cargo crates (`serde` `1.0.230`, `serde_json` `1.0.157`, `tauri` `2.13.1`, `tauri-build` `2.8.1`, `tokio` `1.54.2`) with regenerated `resources/licenses.html`.
  - `apps/api` ([#348](https://github.com/theta-mynd/agent-ready-app-template/issues/348), [#350](https://github.com/theta-mynd/agent-ready-app-template/pull/350)): updated Cargo crates (`chrono` `0.4.46`, `serde` `1.0.230`, `serde_json` `1.0.157`, `tokio` `1.54.2`, `tracing-subscriber` `0.3.24`) with regenerated `THIRD_PARTY_LICENSES.txt`.
  - `apps/desktop` ([#349](https://github.com/theta-mynd/agent-ready-app-template/issues/349), [#352](https://github.com/theta-mynd/agent-ready-app-template/pull/352), [#324](https://github.com/theta-mynd/agent-ready-app-template/pull/324)): updated Cargo crates (`serde` `1.0.230`, `serde_json` `1.0.157`) with regenerated `resources/licenses.html`, and `@tauri-apps/cli` (`2.13.0` → `2.13.1`).
  - `infra/aws/{light,standard}` ([#345](https://github.com/theta-mynd/agent-ready-app-template/issues/345), [#351](https://github.com/theta-mynd/agent-ready-app-template/pull/351)): updated `aws-cdk-lib` (`2.278.0` → `2.279.0`), `aws-cdk` (`2.1149.0` → `2.1150.0`), `@biomejs/biome` (`2.6.9` → `2.6.11`), and `@types/node` (`26.6.11` → `26.6.12`).
  - GitHub Actions: updated SHA-pinned `dtolnay/rust-toolchain` ([#317](https://github.com/theta-mynd/agent-ready-app-template/pull/317)), `taiki-e/install-action` (`2.90.12` → `2.91.1`, [#330](https://github.com/theta-mynd/agent-ready-app-template/pull/330)), and `aws-actions/amazon-ecr-login` (`2.2.0` → `2.2.1`, [#335](https://github.com/theta-mynd/agent-ready-app-template/pull/335)).
- **License Copyright Holder (`LICENSE`, [#306](https://github.com/theta-mynd/agent-ready-app-template/pull/306)):**
  - Updated the `LICENSE` copyright line to `Copyright (c) 2026 agent-ready-app-template contributors`.

## [0.10.5] - 2026-12-06

Adds a single-command Standard full-stack E2E runner (`bun run test:e2e:standard`) shared with CI ([#293](https://github.com/theta-mynd/agent-ready-app-template/issues/293), [#298](https://github.com/theta-mynd/agent-ready-app-template/pull/298)), makes Playwright E2E/mock runs detect stale or deleted `./build` inputs and require opt-in server reuse via `E2E_REUSE_SERVER=true` ([#294](https://github.com/theta-mynd/agent-ready-app-template/issues/294), [#299](https://github.com/theta-mynd/agent-ready-app-template/pull/299)), aligns Rust `cargo-nextest` JUnit reports (including `#[ignore]` tests) under `test-reports/` across `apps/api` and `apps/desktop-local` ([#295](https://github.com/theta-mynd/agent-ready-app-template/issues/295), [#300](https://github.com/theta-mynd/agent-ready-app-template/pull/300)), loads local `.env` files with shell precedence in `apps/api` (debug & integration tests, release-gated) and `apps/desktop-local` configs ([#296](https://github.com/theta-mynd/agent-ready-app-template/issues/296), [#301](https://github.com/theta-mynd/agent-ready-app-template/pull/301)), and fills local-run documentation gaps across READMEs and `AGENTS.md` ([#297](https://github.com/theta-mynd/agent-ready-app-template/issues/297), [#302](https://github.com/theta-mynd/agent-ready-app-template/pull/302)).

### Added

- **Single-Command Standard Full-Stack E2E Runner (`apps/web/`, `.github/workflows/web-app-ci.yml`, `scripts/init.ts`, `scripts/init.test.ts`, [#293](https://github.com/theta-mynd/agent-ready-app-template/issues/293), [#298](https://github.com/theta-mynd/agent-ready-app-template/pull/298)):**
  - Added `apps/web/scripts/test-e2e-standard.ts` (wired as `bun run test:e2e:standard` with `--no-env-file`) to orchestrate local and CI Standard full-stack E2E runs: checks prerequisites and free ports (`POSTGRES_PORT`, `API_PORT`/`PORT`, `E2E_PORT`; exits `2` on failure), starts local PostgreSQL 18 via Docker Compose (`--wait`, leaving pre-existing containers untouched), builds and migrates `apps/api`, starts the Rust API with a synchronized per-run random `INTERNAL_API_JWT_SECRET` and polls `/healthz`, builds `apps/web` (unless `--no-build`), runs Playwright with `STANDARD_E2E_REQUIRED=true`, verifies `e2e/standard.spec.ts` executed (exits `3` otherwise), and stops spawned processes on exit/SIGINT/SIGTERM with API log dumps on failure.
  - Replaced inline bash API orchestration in `.github/workflows/web-app-ci.yml` (`standard-e2e` job) with `bun run test:e2e:standard -- --no-db --no-migrate --no-build`, updated `scripts/init.ts` / `scripts/init.test.ts` to prune the script and tests on `--variant=light`, and added 24 unit tests in `apps/web/tests/scripts/test-e2e-standard.test.ts`.
- **Stale-Build Detection & Opt-In Server Reuse for Playwright (`apps/web/`, `apps/desktop-local/`, [#294](https://github.com/theta-mynd/agent-ready-app-template/issues/294), [#299](https://github.com/theta-mynd/agent-ready-app-template/pull/299)):**
  - Changed `reuseExistingServer` in both `apps/web/playwright.config.ts` and `apps/desktop-local/playwright.config.ts` to require explicit `E2E_REUSE_SERVER=true` (disabled in CI and coverage runs).
  - Added `apps/web/scripts/run-e2e.ts` and `apps/desktop-local/scripts/run-e2e.ts` (wired via `bun --no-env-file` so `.env` switches do not leak into Playwright while port overrides continue reading `.env` explicitly) to fail fast when the target port is already occupied, automatically rebuild `./build` in `apps/web` when missing or older than tracked inputs (including deleted/renamed entries; skippable via `--no-build` or `E2E_SKIP_BUILD=true`), bypass checks for Playwright info flags (`--help`, `--version`, `--list`), and added unit tests in both apps.
- **Unified Rust `test-reports/` JUnit Output (`apps/api/`, `apps/desktop-local/`, [#295](https://github.com/theta-mynd/agent-ready-app-template/issues/295), [#300](https://github.com/theta-mynd/agent-ready-app-template/pull/300)):**
  - Set `report-skipped = "ignored"` under `[profile.ci.junit]` in `apps/api/.config/nextest.toml` and added `apps/desktop-local/src-tauri/.config/nextest.toml` so `#[ignore]` tests are recorded as `<skipped>` in JUnit XML.
  - Added `apps/api/scripts/test-report.ts` (`apps/api/test-reports/api.xml`, git-ignored in `apps/api/.gitignore`) and `apps/desktop-local/scripts/test-rust-report.ts` (`bun run test:rust:report` → `apps/desktop-local/test-reports/rust.xml`) to clear stale reports before running `cargo nextest run --profile ci`, copy from nextest's crate store directory, fail if no report was written, preserve `cargo test` / `check:rust` without requiring `cargo-nextest`, and note separate `cargo test --doc` runs for doctests.

### Fixed

- **Local `.env` Loading & Release Hardening (`apps/api/`, `apps/desktop-local/`, `.dockerignore`, [#296](https://github.com/theta-mynd/agent-ready-app-template/issues/296), [#301](https://github.com/theta-mynd/agent-ready-app-template/pull/301)):**
  - Added std-only `apps/api/src/env_file.rs` (zero new crates; `Cargo.lock` dependencies and `THIRD_PARTY_LICENSES.txt` unchanged) wired into `config.rs`, `main.rs` (`RUST_LOG`), and `tests/rls_integration.rs` (`POSTGRES_PORT` and `TEST_*_DATABASE_URL`) with process environment always taking precedence, `.env` fallback gated to `#[cfg(debug_assertions)]` on release server binaries, stderr warnings on unreadable `.env` files, and `**/.env` / `**/.env.*` added to root `.dockerignore`.
  - Added `apps/desktop-local/e2e/env-file.ts` and unit tests, wiring `playwright.config.ts`, `vite.config.ts`, and `scripts/dev.ts` to read local port and debug settings from `.env` with shell precedence, and clarified per-tool `POSTGRES_PORT` scoping in `apps/api/.env.example` and `apps/api/README.md`.
- **Local-Run Documentation Gaps (`apps/web/`, `apps/desktop-local/`, `apps/api/`, `scripts/init.ts`, [#297](https://github.com/theta-mynd/agent-ready-app-template/issues/297), [#302](https://github.com/theta-mynd/agent-ready-app-template/pull/302)):**
  - Documented the one-time `bunx playwright install chromium` setup (with `cd apps/desktop-local` and `--with-deps` Linux note), standardized `--bun` verification commands across `apps/web` and `apps/desktop-local` README/`AGENTS.md` to match CI, added matching `docker compose ... down` stop commands next to local start instructions, and updated `scripts/init.ts` to rewrite profiled `down` hints for profile-less initialized repositories.

## [0.10.4] - 2026-12-05

Adds opt-in `.svelte` screen branch coverage via Playwright V8 (`bun run test:coverage:screens`) in both `apps/web` and `apps/desktop-local` ([#285](https://github.com/theta-mynd/agent-ready-app-template/issues/285), [#290](https://github.com/theta-mynd/agent-ready-app-template/pull/290)), documents live-verified opt-in Rust nightly `--branch` coverage (`nightly-2026-12-01`) across all three Rust crates ([#287](https://github.com/theta-mynd/agent-ready-app-template/issues/287), [#289](https://github.com/theta-mynd/agent-ready-app-template/pull/289)), and removes bare template ADR numbers and broken relative links from scaffolded repositories ([#286](https://github.com/theta-mynd/agent-ready-app-template/issues/286), [#288](https://github.com/theta-mynd/agent-ready-app-template/pull/288)).

### Added

- **Opt-In `.svelte` Screen Branch Coverage (`apps/web/`, `apps/desktop-local/`, `scripts/init.ts`, `scripts/init.test.ts`, [#285](https://github.com/theta-mynd/agent-ready-app-template/issues/285), [#290](https://github.com/theta-mynd/agent-ready-app-template/pull/290)):**
  - Added `bun run test:coverage:screens` (no thresholds; `test:unit` and `test:coverage` stay unchanged) to collect Chromium V8 coverage during existing Playwright E2E and mock-screen runs via a worker-scoped CDP fixture (`e2e/fixtures.ts`, no-op unless `E2E_COVERAGE=true`) that preserves coverage across full-page navigations and reloads.
  - Added `scripts/coverage-screens.ts` in both apps using the already-locked `@vitest/coverage-v8` packages (`ast-v8-to-istanbul`, `@vitest/istanbul-lib-coverage`, `@vitest/istanbul-lib-report`, `@bcoe/v8-coverage`, `acorn`; zero new transitive dependencies) to write `coverage-summary.json`, `coverage-final.json`, `lcov.info`, and `lcov-report/` into `test-reports/coverage/` with all unvisited and unbundled `src/**/*.svelte` files (excluding `src/lib/components/ui/**` and generated files) represented in the denominator.
  - Added an opt-in `SVELTEKIT_COVERAGE_BUILD=true` mode in `apps/web/vite.config.ts` and all six `viteConfigTs` templates in `scripts/init.ts` that builds an isolated unminified sourcemap bundle under git-ignored `.svelte-kit/coverage-build` and deletes it afterward, leaving `./build` and Lambda builds untouched; `apps/desktop-local` collects directly from Vite dev's inline sourcemaps while keeping `vite build` and `bun run check:web-bundle` untouched.
  - Added `-- --suite=e2e`, `-- --suite=mock`, and idempotent `bun run test:coverage && bun run test:coverage:screens -- --merge` (dropping prior `.svelte` entries before merging) to combine unit (`src/**/*.{ts,js}`) and screen (`src/**/*.svelte`) coverage into one report, plus updated `README.md` (noting client-only Chromium execution in `apps/web`) and `AGENTS.md` in both apps.
- **Opt-In Rust Nightly Branch Coverage Documentation (`apps/api/README.md`, `apps/desktop/README.md`, `apps/desktop-local/README.md`, `apps/desktop-local/AGENTS.md`, `scripts/init.test.ts`, [#287](https://github.com/theta-mynd/agent-ready-app-template/issues/287), [#289](https://github.com/theta-mynd/agent-ready-app-template/pull/289)):**
  - Documented live-verified `cargo +nightly-2026-12-01 llvm-cov --branch` commands using an isolated `CARGO_LLVM_COV_TARGET_DIR=target/llvm-cov-nightly` across all three Rust crates (`apps/api`, `apps/desktop/src-tauri`, `apps/desktop-local/src-tauri`), writing non-clobbering `target/llvm-cov/branch-summary.json` and `target/llvm-cov/lcov-branch.info` next to the stable reports without modifying `rust-toolchain.toml` or `Cargo.lock`.
  - Documented one-time minimal toolchain setup, per-crate disk overhead, Windows PowerShell session cleanup (`Remove-Item Env:CARGO_LLVM_COV_TARGET_DIR`), unstable warnings, unsupported `--mcdc`, and LLVM branch coverage scope, and updated toolchain-bump checklists plus alignment checks in `scripts/init.test.ts`.

### Fixed

- **Template ADR References & Broken Links in Scaffolded Projects (`apps/api/`, `apps/desktop-local/`, `infra/`, `scripts/init.ts`, `scripts/init.test.ts`, `scripts/scaffold.test.ts`, [#286](https://github.com/theta-mynd/agent-ready-app-template/issues/286), [#288](https://github.com/theta-mynd/agent-ready-app-template/pull/288)):**
  - Replaced bare template ADR numbers (`ADR-0002` through `ADR-0007`), broken relative `docs/adr/` links, and broken sibling-variant links (`../light/`, `infra/aws/light/`) across scaffolded READMEs, AWS CDK / Azure Bicep comments, and `apps/desktop-local` test fixtures with self-contained descriptions and canonical upstream GitHub URLs.
  - Extracted `rewritePromotedReadmePaths()` in `scripts/init.ts` so `promoteInfraDirectory` skips absolute `https?://` URLs and does not rewrite upstream template links into 404 paths.
  - Added unit tests in `scripts/init.test.ts` and a 7-variant regression test in `scripts/scaffold.test.ts` verifying that no bare `ADR-\d{4}` references, relative `../docs/` or non-URL `docs/adr/` links, broken `../light/` / `../standard/` links, or non-existent upstream template URLs leak into scaffolded repositories.

## [0.10.3] - 2026-12-05

Adds opt-in, machine-readable code coverage summaries (including per-file branch coverage) alongside the existing Vitest and Playwright test reports ([#271](https://github.com/theta-mynd/agent-ready-app-template/issues/271), [#272](https://github.com/theta-mynd/agent-ready-app-template/pull/272)), aligns the pinned Rust toolchain to `1.100.1` across all crates and CI workflows ([#280](https://github.com/theta-mynd/agent-ready-app-template/issues/280), [#282](https://github.com/theta-mynd/agent-ready-app-template/pull/282)), and updates web, desktop-local, and GitHub Actions dependencies ([#279](https://github.com/theta-mynd/agent-ready-app-template/issues/279), [#281](https://github.com/theta-mynd/agent-ready-app-template/pull/281), [#275](https://github.com/theta-mynd/agent-ready-app-template/pull/275), [#265](https://github.com/theta-mynd/agent-ready-app-template/pull/265), [#273](https://github.com/theta-mynd/agent-ready-app-template/pull/273), [#274](https://github.com/theta-mynd/agent-ready-app-template/pull/274)).

### Added

- **Opt-In Machine-Readable Coverage Reports (`apps/web/`, `apps/desktop-local/`, `scripts/init.ts`, `scripts/init.test.ts`, `.github/dependabot.yml`, [#271](https://github.com/theta-mynd/agent-ready-app-template/issues/271), [#272](https://github.com/theta-mynd/agent-ready-app-template/pull/272)):**
  - Added `@vitest/coverage-v8` (`^5.1.2`) and an opt-in `bun run test:coverage` script (`vitest run --coverage`, no thresholds; `bun run test:unit` stays coverage-free) to `apps/web` and `apps/desktop-local`.
  - Configured `test.coverage` in `apps/web/vite.config.ts`, `apps/desktop-local/vite.config.ts`, and `scripts/init.ts` (`viteConfigTs`) to write `test-reports/coverage/coverage-summary.json` (per-file line, statement, function, and branch coverage), `test-reports/coverage/lcov.info`, and browsable HTML under `test-reports/coverage/lcov-report/` (already git-ignored via `test-reports/`), scoped to application sources (`src/**/*.{ts,js}`, plus `lambda/**/*.{ts,js}` on AWS Light) with generated Paraglide, protobuf, license, and shadcn-svelte UI files excluded.
  - Grouped `vitest` and `@vitest/*` in `.github/dependabot.yml` (and generated configs in `scripts/init.ts`) so `@vitest/coverage-v8` stays aligned with `vitest`.
  - Documented `bun run test:coverage` across `apps/web` and `apps/desktop-local` README/AGENTS guides and added optional `cargo-llvm-cov` coverage commands (`target/llvm-cov/coverage-summary.json` plus follow-up `cargo llvm-cov report --lcov`) across `apps/api/README.md`, `apps/desktop/README.md`, and `apps/desktop-local/README.md`, noting line/region/function coverage on stable Rust and nightly requirement for branch coverage.
  - Added regression assertions in `scripts/init.test.ts` verifying generated coverage configuration, opt-in isolation from `test:unit`, and `test:coverage` report outputs.

### Changed

- **Pinned Rust Toolchain Bump (`1.100.0` → `1.100.1`, [#280](https://github.com/theta-mynd/agent-ready-app-template/issues/280), [#282](https://github.com/theta-mynd/agent-ready-app-template/pull/282)):**
  - Updated all eight aligned Rust toolchain references (`apps/api/Dockerfile`, `apps/api/rust-toolchain.toml`, `apps/desktop/src-tauri/rust-toolchain.toml`, `apps/desktop-local/src-tauri/rust-toolchain.toml`, and `.github/workflows/{rust-api-ci,web-app-ci,desktop-ci,desktop-local-ci}.yml`) to Rust `1.100.1`.
- **Dependency & GitHub Actions Updates:**
  - Updated `apps/web` dependencies in a single batch (`svelte-check` `^4.7.9`, `postgres` `^4.2.0`, `@lucide/svelte` `^1.87.0`, `@aws-sdk/dsql-signer` `^3.1185.0`, `@aws-sdk/client-secrets-manager` `^3.1185.0`; [#279](https://github.com/theta-mynd/agent-ready-app-template/issues/279), [#281](https://github.com/theta-mynd/agent-ready-app-template/pull/281)).
  - Updated `vite` from `^8.3.8` (`8.4.0`) to `^8.4.1` in `apps/desktop-local` ([#275](https://github.com/theta-mynd/agent-ready-app-template/pull/275)).
  - Updated SHA-pinned GitHub Actions: `aws-actions/configure-aws-credentials` `6.3.1 → 6.3.2` ([#265](https://github.com/theta-mynd/agent-ready-app-template/pull/265)), `actions/setup-node` `7.1.0 → 7.2.0` ([#273](https://github.com/theta-mynd/agent-ready-app-template/pull/273)), and `taiki-e/install-action` `2.90.11 → 2.90.12` ([#274](https://github.com/theta-mynd/agent-ready-app-template/pull/274)).

## [0.10.2] - 2026-12-04

Hardens local development Docker Compose services to bind ports to loopback (`127.0.0.1`) by default via `${COMPOSE_HOST_IP:-127.0.0.1}` ([#259](https://github.com/theta-mynd/agent-ready-app-template/issues/259), [#261](https://github.com/theta-mynd/agent-ready-app-template/pull/261)), and ensures freshly scaffolded Rust crates (`apps/api`, `apps/desktop/src-tauri`, `apps/desktop-local/src-tauri`) pass `cargo fmt --check` across all valid app slugs with automated `rustfmt --check` regression coverage ([#258](https://github.com/theta-mynd/agent-ready-app-template/issues/258), [#260](https://github.com/theta-mynd/agent-ready-app-template/pull/260)).

### Changed

- **Loopback Default for Local Compose Service Ports (`compose.yaml`, `scripts/init.ts`, `scripts/init.test.ts`, `apps/web/`, [#259](https://github.com/theta-mynd/agent-ready-app-template/issues/259), [#261](https://github.com/theta-mynd/agent-ready-app-template/pull/261)):**
  - Bound all four local development Compose services (`firestore-emulator`, `postgres-dsql`, `cosmos-emulator`, `postgres`) in root `compose.yaml` and the four generated `compose.yaml` templates in `scripts/init.ts` to `${COMPOSE_HOST_IP:-127.0.0.1}` by default instead of publishing on all interfaces (`0.0.0.0`), while keeping all existing `*_PORT` overrides unchanged.
  - Documented `COMPOSE_HOST_IP` in `compose.yaml` header comments and `apps/web/README.md`, aligned Windows `wslc run` examples and runtime emulator hints to `-p 127.0.0.1:...`, and updated `scripts/init.test.ts` and `apps/web/tests/server/light/cosmos.test.ts`.

### Fixed

- **Rustfmt Cleanliness of Rewritten Scaffolded Rust Sources (`apps/api/tests/rls_integration.rs`, `apps/desktop/src-tauri/src/main.rs`, `scripts/scaffold.test.ts`, `.github/workflows/scripts-ci.yml`, [#258](https://github.com/theta-mynd/agent-ready-app-template/issues/258), [#260](https://github.com/theta-mynd/agent-ready-app-template/pull/260)):**
  - Extracted the migrator PostgreSQL connection hint in `apps/api/tests/rls_integration.rs` into a multi-line `const MIGRATOR_CONNECT_HINT: &str = concat!(...)` so shortening `docker compose --profile standard up -d --wait postgres` to `docker compose up -d --wait` during `init`/`scaffold` no longer breaks `cargo fmt --check`.
  - Separated third-party (`tauri`, `url`) and local crate imports and flattened `navigation` imports in `apps/desktop/src-tauri/src/main.rs` so short (`aaa`) and late-sorting (`zzz`) app slugs remain `rustfmt`-clean.
  - Added a `rustfmt --check` regression test across scaffolded Rust crates and slug lengths/ordering in `scripts/scaffold.test.ts`, and added `apps/api/**/*.rs`, `apps/desktop/src-tauri/**/*.rs`, and `apps/desktop-local/src-tauri/**/*.rs` to `.github/workflows/scripts-ci.yml` path filters.

## [0.10.1] - 2026-12-04

Fixes a nested HTTP 429 sign-in retry loop in the Standard full-stack Playwright E2E suite (`apps/web/e2e/standard.spec.ts`) so full-suite local runs (`STANDARD_E2E_REQUIRED=true bun run test:e2e`) pass deterministically on the first attempt without timing out or relying on CI retries ([#254](https://github.com/theta-mynd/agent-ready-app-template/issues/254), [#255](https://github.com/theta-mynd/agent-ready-app-template/pull/255)).

### Fixed

- **Standard Full-Stack E2E Nested 429 Sign-In Retries (`apps/web/e2e/standard.spec.ts`, [#254](https://github.com/theta-mynd/agent-ready-app-template/issues/254), [#255](https://github.com/theta-mynd/agent-ready-app-template/pull/255)):**
  - Removed the duplicate outer 429 retry loop and `page.waitForResponse('/api/auth/sign-in/email')` wrapper from `apps/web/e2e/standard.spec.ts` (replacing `signInWithRetry` with a thin `signIn` helper), delegating Better Auth rate-limit retries exclusively to `LoginPage.signInWithEmail` (`apps/web/e2e/pages/login-page.ts`).
  - Previously, when the initial sign-in response returned HTTP 429, the outer promise resolved with that 429 even after `LoginPage.signInWithEmail`'s inner retry succeeded; the outer loop then navigated back to `/login`, got redirected to `/` for the already-authenticated session, and timed out waiting for the email input.

## [0.10.0] - 2026-12-02

Publishes a slim, checksummed **scaffold source archive** (`agent-ready-app-template-vX.Y.Z-scaffold-source.tar.gz` + `.sha256`) as GitHub Release assets via a dedicated `Release Assets` workflow so downstream tooling can pin a template version by checksum, vendor it, and scaffold offline without GitHub access ([#249](https://github.com/theta-mynd/agent-ready-app-template/issues/249), [#250](https://github.com/theta-mynd/agent-ready-app-template/pull/250)).

### Added

- **Scaffold Source Release Asset (`scripts/pack-scaffold-source.ts`, `.github/workflows/release-assets.yml`, [#249](https://github.com/theta-mynd/agent-ready-app-template/issues/249), [#250](https://github.com/theta-mynd/agent-ready-app-template/pull/250)):**
  - Added `bun run pack:scaffold-source`, which builds `agent-ready-app-template-vX.Y.Z-scaffold-source.tar.gz` and a `sha256sum`-format `.sha256` file from the committed tree (`git archive`, so untracked and ignored files never leak in), leaving out the paths in the single `SCAFFOLD_SOURCE_EXCLUSIONS` list (today the rendered `docs/architecture/**/*.svg` diagrams, about 16 MB uncompressed; the `.drawio` sources and `LICENSE` stay) and printing them on every run. For `v0.9.0` the archive would be about 3.2 MB instead of about 14.6 MB for the full source archive.
  - Added the `Release Assets` workflow, which runs on `release: published` (and `workflow_dispatch` with a `tag` input plus opt-in `overwrite=true` to replace existing assets), checks out the tag, verifies the archive, and uploads both files with `gh release upload` using a job-scoped `contents: write` permission and SHA-pinned actions; updated `scripts/init.ts` to prune `.github/workflows/release-assets.yml` in initialized repositories.
  - Added `bun run test:scaffold-source` (`scripts/pack-scaffold-source.test.ts`, run in `Scripts CI`), which extracts the archive and checks that every target (`web` Light/Standard on GCP/AWS/Azure, `desktop`, `both`, `desktop-local`) scaffolds the same files from it as from a checkout, that `--with-docs` differs only by the excluded files, and that the extracted `scripts/scaffold.ts` runs as a CLI.
  - Documented offline / vendored scaffolding (download, verify the checksum, extract, `bun <dir>/scripts/scaffold.ts ...`) in `README.md` and `docs/ja/README.md`, and the asset check and manual re-run in the `AGENTS.md` Release Procedure.

## [0.9.0] - 2026-12-02

Adds browser-only **Mock Screens** (screen-state fixture previews, `/mock` index, `bun run test:mock` screenshot automation, and production bundle verification) to `apps/desktop-local/` ([#243](https://github.com/theta-mynd/agent-ready-app-template/issues/243), [#244](https://github.com/theta-mynd/agent-ready-app-template/pull/244)), embeds Light/Dark theme-adaptive sample web UI screenshots in `README.md` and `docs/ja/README.md` ([#245](https://github.com/theta-mynd/agent-ready-app-template/issues/245), [#246](https://github.com/theta-mynd/agent-ready-app-template/pull/246)), and upgrades `rusqlite`, `better-auth`, and `@tauri-apps/cli`.

### Added

- **Standalone Local Desktop Mock Screens (`apps/desktop-local/`, `.github/workflows/desktop-local-ci.yml`, [#243](https://github.com/theta-mynd/agent-ready-app-template/issues/243), [#244](https://github.com/theta-mynd/agent-ready-app-template/pull/244)):**
  - Added browser-only screen-state previews behind `ENABLE_MOCK_SCREENS=true` (compiled into `__MOCK_SCREENS__` in `vite.config.ts`, always `false` in `vite build`, and disabled inside the native Tauri runtime via `!isTauriRuntime()` in `src/lib/ipc/runtime.ts`), mirroring `apps/web`'s manifest and `?state=<id>` workflow without a server.
  - Added `src/lib/mock.ts` (`mockEnabled`, `mockState`, `mockServedState`, `mockStateUrl`, `mockIndex`), the `/mock` index page (`src/routes/(app)/mock/` with EN/JA Paraglide messages), `data-mock-state` root attribute tracking, and automatic signed-in / `?mockSignedOut=1` session bootstrap in `MockDesktopLocalClient`.
  - Added `isAppError` (`src/lib/ipc/types.ts`) and `withAuthRedirect` (`src/lib/ipc/load.ts`) so universal `+page.ts` IPC loaders convert `UNAUTHORIZED` errors into `redirect(307, '/login')` while keeping the `__MOCK_SCREENS__` call-site guard intact for production tree-shaking.
  - Added `bun run test:mock` (`e2e/mock-screens.spec.ts` on `DESKTOP_LOCAL_E2E_MOCK_PORT`, default `4176`) capturing every screen × state at the main window's minimum and default inner sizes, extended `scripts/check-web-bundle.ts` to verify zero mock-screen code reaches production builds, added unit tests (`tests/mock.test.ts`, `tests/load.test.ts`), updated `README.md` / `AGENTS.md` / `.env.example`, and added `bun run test:mock` to `Desktop Local CI`.
- **Sample Web UI Screenshots in README (`docs/screenshots/`, `README.md`, `docs/ja/README.md`, [#245](https://github.com/theta-mynd/agent-ready-app-template/issues/245), [#246](https://github.com/theta-mynd/agent-ready-app-template/pull/246)):**
  - Added Light and Dark Retina screenshots of the `apps/web` Overview (`/`) and multi-provider OAuth Login (`/login`) screens using GitHub theme-adaptive `<picture>` tags in both `README.md` and `docs/ja/README.md`, with official documentation links for `shadcn-svelte`, `mode-watcher`, and Paraglide JS.

### Changed

- **Dependency Updates (`apps/desktop-local/`, `apps/desktop/`, `apps/web/`):**
  - Bumped `rusqlite` from `0.32.1` to `0.43.0` in `apps/desktop-local/src-tauri` ([#239](https://github.com/theta-mynd/agent-ready-app-template/pull/239)).
  - Bumped `@tauri-apps/cli` from `2.12.6` to `2.13.0` in `apps/desktop` ([#238](https://github.com/theta-mynd/agent-ready-app-template/pull/238)).
  - Bumped `better-auth` from `1.7.28` to `1.7.29` in `apps/web` ([#240](https://github.com/theta-mynd/agent-ready-app-template/pull/240)).

## [0.8.0] - 2026-12-02

Introduces the cloud-free **Standalone Local Desktop (`desktop-local`)** architecture — a single native **Tauri v2** binary embedding a **Svelte 5 + SvelteKit 3** static SPA (`@sveltejs/adapter-static`), bundled **SQLite** (`rusqlite`), **Argon2id** local authentication, native file dialog JSON Export/Import, an external REST API CRUD sample (`/pets` via async Rust `reqwest` + local multi-arch Petstore container), editable architecture diagrams, app-scoped AI agent rules, and full `--target=desktop-local` CLI integration across `scaffold`, `init`, Dependabot, and `Desktop Local CI` ([#226](https://github.com/theta-mynd/agent-ready-app-template/issues/226), [#227](https://github.com/theta-mynd/agent-ready-app-template/issues/227), [#228](https://github.com/theta-mynd/agent-ready-app-template/issues/228), [#231](https://github.com/theta-mynd/agent-ready-app-template/issues/231), [#233](https://github.com/theta-mynd/agent-ready-app-template/issues/233), [#234](https://github.com/theta-mynd/agent-ready-app-template/issues/234)).

### Added

- **Standalone Local Desktop Architecture & ADR-0007 (`docs/adr/0007-desktop-local-architecture.md`, `docs/ja/adr/0007-desktop-local-architecture.md`, [#226](https://github.com/theta-mynd/agent-ready-app-template/issues/226), [#229](https://github.com/theta-mynd/agent-ready-app-template/pull/229)):**
  - Added OKF v0.3 **ADR-0007** (with synchronized Japanese mirror, `index.md`, and `log.md` entries) defining the cloud-free single-binary Tauri v2 + SvelteKit static SPA + bundled SQLite + Argon2id architecture, security trust boundaries, swappable repository traits, and CLI integration rules.
- **Standalone Local Desktop Application & CI (`apps/desktop-local/`, `.github/workflows/desktop-local-ci.yml`, [#227](https://github.com/theta-mynd/agent-ready-app-template/issues/227), [#230](https://github.com/theta-mynd/agent-ready-app-template/pull/230)):**
  - Implemented `apps/desktop-local/` as a single native Tauri v2 binary with zero cloud resources, zero sidecars, and zero localhost HTTP ports in release builds: Svelte 5 + SvelteKit 3 (`@sveltejs/adapter-static`, `ssr = false`), `shadcn-svelte` (`sidebar-07` / `login-03`), Paraglide EN/JA i18n, strict CSP-safe `mode-watcher` (`disableHeadScriptInjection` + `static/theme-init.js`), bundled Svelte agent skills (`.agents/skills/` + `.claude/skills/`), and `cargo-about` third-party license notices.
  - Added Argon2id (`V0x13`, `Params::DEFAULT`, PHC) local authentication with serialized failed-attempt throttling, debug-only dev seeding (`#[cfg(debug_assertions)]`) vs. release First-Time Setup (`check:release-seed` ensures zero seed literals in release builds), and bundled SQLite (`rusqlite`, WAL, `app_local_data_dir()/app.db` isolated from debug `dev/app.db`) behind swappable `UserRepository` / `TodoRepository` traits with set-difference migrations.
  - Added async `tauri-plugin-dialog` JSON Export/Import (`1 MiB` bounded read, append-only transactional insert, zero WebView `fs:` grants), release bundle ID guard (`identity.rs`), Biome-enforced single IPC boundary (`src/lib/ipc/client.ts`), dev/test `MockDesktopLocalClient`, shared Rust ↔ TypeScript contract fixtures (`tests/contracts/ipc-fixtures.json`), Vitest unit tests, Playwright E2E tests, and `Desktop Local CI`.
- **External REST API CRUD Sample (`apps/desktop-local/`, [#231](https://github.com/theta-mynd/agent-ready-app-template/issues/231), [#232](https://github.com/theta-mynd/agent-ready-app-template/pull/232)):**
  - Added a sibling `/pets` CRUD sample routed strictly through async Rust `reqwest` (`rustls-tls-native-roots`) behind a swappable `PetApiClient` trait (`src-tauri/src/petstore.rs`), keeping WebView `connect-src` free of external origins.
  - Shipped a self-contained multi-arch (`amd64` / `arm64`) local Petstore Docker container (`apps/desktop-local/compose.yaml`, `apps/desktop-local/docker/petstore/Dockerfile` on non-root `eclipse-temurin:11-jre`, `127.0.0.1:18080`, `bun run petstore:up`) as the default target, with opt-in `DESKTOP_LOCAL_PETSTORE_API_URL` override for external HTTPS or intranet APIs.
- **App-Scoped Agent Rules (`apps/web/`, `apps/desktop-local/`, [#234](https://github.com/theta-mynd/agent-ready-app-template/issues/234), [#235](https://github.com/theta-mynd/agent-ready-app-template/pull/235)):**
  - Added app-local `AGENTS.md`, `CLAUDE.md`, and `GEMINI.md` files inside both `apps/web/` and `apps/desktop-local/` so coding agents working inside either application directory inherit architecture-specific guardrails automatically.
- **Standalone Local Desktop Architecture Diagram & Docs (`docs/architecture/desktop-local/`, `README.md`, `docs/ja/README.md`, [#233](https://github.com/theta-mynd/agent-ready-app-template/issues/233), [#236](https://github.com/theta-mynd/agent-ready-app-template/pull/236)):**
  - Added editable `docs/architecture/desktop-local/desktop-local-architecture.drawio` and self-contained `.drawio.svg` diagram covering the WebView SPA, IPC ACL boundary, Rust Core, bundled SQLite, native file dialogs, and Rust `reqwest` external API boundary.
  - Updated `docs/architecture/README.md`, `docs/architecture/TOOLING.md`, `ADR-0007`, and root `README.md` (with synchronized `docs/ja/` mirrors) to document the standalone local desktop architecture.
- **CLI `--target=desktop-local` Integration, Dependabot & Lockstep Policy (`scripts/`, `.github/dependabot.yml`, `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `README.md`, `docs/ja/README.md`, [#228](https://github.com/theta-mynd/agent-ready-app-template/issues/228), [#237](https://github.com/theta-mynd/agent-ready-app-template/pull/237)):**
  - Extended `scripts/scaffold.ts` (`--target=desktop-local`) to scaffold `apps/desktop-local/` with zero cloud files, link `apps/desktop-local/.claude/skills/*` cleanly (including symlink-less tarball extraction and copy fallback), merge `.github/dependabot.yml` losslessly for bidirectional additive co-existence with cloud targets, derive non-colliding `-local` package/bundle IDs from `--name`, and fail fast when combined with `--cloud`, `--variant`, or `--keep-api`.
  - Extended `scripts/init.ts` (`--target <cloud|desktop-local>`) to initialize standalone local desktop repositories cleanly while removing `apps/desktop-local/` and `desktop-local-ci.yml` during cloud initialization, using Biome-preserving in-place JSON property renames (`setJsonStringProperties`) so `bun run lint` passes immediately in renamed apps.
  - Added `bun` `/apps/desktop-local` (with TypeScript `7.0.x` ignore) and `cargo` `/apps/desktop-local/src-tauri` to `.github/dependabot.yml`, expanded `AGENTS.md` §7 lockstep manifest versions to all nine manifests (plus `Desktop Local CI`), and expanded `scripts/scaffold.test.ts` and `scripts/init.test.ts` coverage.

### Changed

- **Gemini Commit Attribution (`GEMINI.md`, [#224](https://github.com/theta-mynd/agent-ready-app-template/issues/224), [#225](https://github.com/theta-mynd/agent-ready-app-template/pull/225)):**
  - Updated the Gemini `Co-authored-by` trailer format in `GEMINI.md` to `Co-authored-by: Gemini <176961590+gemini-code-assist[bot]@users.noreply.github.com>`.

### Fixed

- **Broken Legacy ADR Log Links (`docs/adr/log.md`, [#236](https://github.com/theta-mynd/agent-ready-app-template/pull/236)):**
  - Fixed five legacy `../jp/adr/` links in `docs/adr/log.md` to point to `../ja/adr/`.

## [0.7.2] - 2026-12-01

Documents the shared `draw.io` diagramming toolchain and official GCP, AWS, and Microsoft Azure MCP servers and agent plugins under `docs/architecture/TOOLING.md` (with synchronized Japanese mirror `docs/ja/architecture/TOOLING.md`) so contributors and coding agents can reproduce a consistent architecture design and diagramming setup ([#220](https://github.com/theta-mynd/agent-ready-app-template/issues/220), [#221](https://github.com/theta-mynd/agent-ready-app-template/pull/221)).

### Added

- **Architecture Design & Diagramming Tooling Guide (`docs/architecture/`, `docs/ja/architecture/`, `AGENTS.md`, `GEMINI.md`, [#220](https://github.com/theta-mynd/agent-ready-app-template/issues/220), [#221](https://github.com/theta-mynd/agent-ready-app-template/pull/221)):**
  - Added `docs/architecture/TOOLING.md` and synchronized Japanese mirror `docs/ja/architecture/TOOLING.md` covering the shared `draw.io` Desktop CLI + `jgraph/drawio-mcp` `drawio` skill (`find-shapes.js` for `gcp2`/`aws4`/`azure2` icons, XML repair pass, inline `data:image/svg+xml` embedding, and editable `-x -f svg -e` export), Google Cloud (`google-cloud-developer` plugin + Developer Knowledge MCP + `gcloud`/Terraform), AWS (official AWS MCP Server via `mcp-proxy-for-aws` + `uvx`, SigV4/IAM condition-key notes, AWS CLI/CDK), Microsoft Azure (`microsoft-learn`, `bicep-mcp` / `Azure.Bicep.McpServer`, `azure-mcp` / `@azure/mcp`, Azure CLI/Bicep), and troubleshooting.
  - Linked `TOOLING.md` from `docs/architecture/README.md` and `docs/ja/architecture/README.md`, updated `AGENTS.md` §2 mirror scope to `docs/architecture/*.md` <-> `docs/ja/architecture/*.md`, and added the AWS MCP note and `TOOLING.md` reference to `GEMINI.md`.

## [0.7.1] - 2026-12-01

Migrates AWS Light Lambda runtimes to **Node.js 26 (`nodejs26.x` ARM64)** alongside `aws-cdk-lib` `2.278.0` ([#211](https://github.com/theta-mynd/agent-ready-app-template/issues/211), [#214](https://github.com/theta-mynd/agent-ready-app-template/pull/214)), bumps pinned **Bun (`1.4.5`)** and **Rust (`1.100.0`)** toolchains in lockstep ([#210](https://github.com/theta-mynd/agent-ready-app-template/issues/210), [#213](https://github.com/theta-mynd/agent-ready-app-template/pull/213)), upgrades SHA-pinned GitHub Actions and web/AWS CDK dependencies, and configures Dependabot to ignore TypeScript `7.0.x` in `/apps/web` until `7.1.0` stable ([#209](https://github.com/theta-mynd/agent-ready-app-template/issues/209), [#212](https://github.com/theta-mynd/agent-ready-app-template/pull/212)).

### Changed

- **AWS Light `nodejs26.x` Runtime Migration & CDK Upgrade (`infra/aws/light/`, `infra/aws/standard/`, `apps/web/`, `.github/workflows/`, `docs/`, [#195](https://github.com/theta-mynd/agent-ready-app-template/pull/195), [#211](https://github.com/theta-mynd/agent-ready-app-template/issues/211), [#214](https://github.com/theta-mynd/agent-ready-app-template/pull/214)):**
  - Migrated AWS Light Lambda Web Function (`WEB_RUNTIME`) and `DbJob` Event Function from `nodejs24.x` to `nodejs26.x` (`Runtime.NODEJS_26_X`, ARM64 / AL2023), resolving `cdk-nag` `AwsSolutions-L1`.
  - Upgraded `aws-cdk-lib` from `2.275.0` to `2.278.0` across both `infra/aws/light/` and `infra/aws/standard/` (picking up the `minimatch` `11.0.8` CVE-2026-118764 fix).
  - Updated Lambda bundle smoke tests (`apps/web/scripts/smoke-bundle.ts`, unit tests, `web-app-ci.yml`, `deploy-aws-light.yml`) to validate against Node.js 26 (`--require-node26`), and synchronized EN/JA docs, OKF v0.3 ADRs (`ADR-0003`, `ADR-0004`, `index.md`, `log.md`), and `docs/architecture/aws/light-architecture.drawio(.svg)`.
- **Pinned Toolchain Updates (`.bun-version`, `apps/`, `.github/workflows/`, [#210](https://github.com/theta-mynd/agent-ready-app-template/issues/210), [#213](https://github.com/theta-mynd/agent-ready-app-template/pull/213)):**
  - Bumped pinned Bun toolchain from `1.4.4` to `1.4.5` across `.bun-version`, `apps/web/Dockerfile`, and `apps/web/README.md`.
  - Bumped pinned Rust toolchain from `1.99.1` to `1.100.0` across `apps/api/rust-toolchain.toml`, `apps/desktop/src-tauri/rust-toolchain.toml`, `apps/api/Dockerfile`, `web-app-ci.yml`, `rust-api-ci.yml`, and `desktop-ci.yml`.
- **Dependabot & Dependency Updates (`.github/`, `apps/web/`, `infra/aws/`, `scripts/`):**
  - Configured Dependabot in `.github/dependabot.yml` and `scripts/init.ts` to ignore TypeScript `7.0.x` in `/apps/web` until TypeScript `7.1.0` stable is released ([#209](https://github.com/theta-mynd/agent-ready-app-template/issues/209), [#212](https://github.com/theta-mynd/agent-ready-app-template/pull/212)).
  - Upgraded SHA-pinned GitHub Actions to Node.js 24 runtimes: `azure/login` `2.3.1` → `3.1.0` ([#190](https://github.com/theta-mynd/agent-ready-app-template/pull/190)), `docker/setup-qemu-action` `3.7.0` → `4.4.0` ([#193](https://github.com/theta-mynd/agent-ready-app-template/pull/193)), and `aws-actions/configure-aws-credentials` `4.3.1` → `6.3.1` ([#199](https://github.com/theta-mynd/agent-ready-app-template/pull/199)).
  - Upgraded web and AWS CDK dependencies: `tailwind-variants` `3.3.1` → `4.1.0` ([#194](https://github.com/theta-mynd/agent-ready-app-template/pull/194)), `@lucide/svelte` `1.82.0` → `1.83.0` ([#217](https://github.com/theta-mynd/agent-ready-app-template/pull/217)), `cdk-nag` `3.0.2` → `3.1.0` ([#192](https://github.com/theta-mynd/agent-ready-app-template/pull/192), [#203](https://github.com/theta-mynd/agent-ready-app-template/pull/203)), `aws-cdk` `2.1148.0` → `2.1149.0` ([#204](https://github.com/theta-mynd/agent-ready-app-template/pull/204), [#205](https://github.com/theta-mynd/agent-ready-app-template/pull/205)), `@biomejs/biome` `2.6.6` → `2.6.9` ([#191](https://github.com/theta-mynd/agent-ready-app-template/pull/191), [#202](https://github.com/theta-mynd/agent-ready-app-template/pull/202)), `@types/node` `26.6.6` → `26.6.11` ([#200](https://github.com/theta-mynd/agent-ready-app-template/pull/200), [#216](https://github.com/theta-mynd/agent-ready-app-template/pull/216)), and `vitest` `5.1.0` → `5.1.2` ([#198](https://github.com/theta-mynd/agent-ready-app-template/pull/198), [#215](https://github.com/theta-mynd/agent-ready-app-template/pull/215)).

## [0.7.0] - 2026-12-01

Adds live-verified **Amazon Cognito self-service passkey management** across AWS Light, AWS Standard, `apps/web`, and Tauri Desktop ([#173](https://github.com/theta-mynd/agent-ready-app-template/issues/173)), hardens authentication endpoints, OAuth token storage, desktop release builds, and CI/CD supply-chain pinning, expands CI coverage with Standard full-stack E2E tests, bundle smoke tests, Proto stub checks, and Rust OSS license notices, and resolves scaffolding and local-dev alignment bugs.

### Added

- **Amazon Cognito Self-Service Passkey Management ([#173](https://github.com/theta-mynd/agent-ready-app-template/issues/173), [#185](https://github.com/theta-mynd/agent-ready-app-template/issues/185), [#186](https://github.com/theta-mynd/agent-ready-app-template/issues/186), [#187](https://github.com/theta-mynd/agent-ready-app-template/issues/187), [#188](https://github.com/theta-mynd/agent-ready-app-template/pull/188), [#206](https://github.com/theta-mynd/agent-ready-app-template/pull/206)):**
  - Aligned both `infra/aws/light/` and `infra/aws/standard/` Cognito App Clients (`cognito-client.ts`) with `aws.cognito.signin.user.admin`, `/account/passkey` and `/account/passkey/callback` callback URLs, and `COGNITO_PASSKEY_MANAGEMENT_ENABLED=true`, updating `ADR-0003` / `ADR-0004` (and synchronized `docs/ja/` mirrors).
  - Added `/account/passkey` and `/account/passkey/callback` in `apps/web` using an on-demand step-up OAuth flow (`scope=aws.cognito.signin.user.admin`, PKCE `S256`, short-lived `Path=/account/passkey` `HttpOnly` AES-256-GCM cookies), Managed Login v2 `/passkeys/add` enrollment with a single-use pending cookie, verified `ListWebAuthnCredentials` / `DeleteWebAuthnCredential` calls over plain `fetch` (`application/x-amz-json-1.1`), fail-closed Cognito `sub` binding, per-user rate limiting, `POST /logout` passkey cookie cleanup, and localized `en`/`ja` UI.
  - Updated the Tauri desktop shell (`apps/desktop/src-tauri/src/navigation.rs` and `nav-user.svelte`) to open `/account/passkey` and subpaths in the OS browser rather than the embedded WebView.
  - Live-verified all end-to-end flows and edge cases (`scope` without `openid`, plain-`fetch` list/delete, `/passkeys/add`, passkey-only sign-in, password + TOTP fallback after deleting the last passkey, `?result=invalid_session`, `POST /logout`, and `sub_mismatch`) against a deployed Cognito User Pool in `ap-northeast-1`.
- **Rust Third-Party License Notices (`apps/api/`, `apps/desktop/`, [#177](https://github.com/theta-mynd/agent-ready-app-template/pull/177)):**
  - Added `cargo-about` third-party license generation and verification checks for both the Rust Connect RPC API and the Tauri desktop binary.
- **AWS Light Local Migration Script (`apps/web/`, [#182](https://github.com/theta-mynd/agent-ready-app-template/pull/182)):**
  - Added `bun run db:migrate:local` (`apps/web/scripts/migrate-local.ts`) to apply the AWS Light schema against the local PostgreSQL 18 substitute container.
- **Packaged Bundle Smoke Tests (`apps/web/`, [#183](https://github.com/theta-mynd/agent-ready-app-template/pull/183)):**
  - Added `bun run smoke:bun` and `bun run smoke:lambda` (`apps/web/scripts/smoke-bundle.ts`) to smoke-test packaged Bun and Lambda Web Functions bundles before deploy.
- **Expanded CI Coverage (`.github/workflows/`, [#167](https://github.com/theta-mynd/agent-ready-app-template/pull/167), [#178](https://github.com/theta-mynd/agent-ready-app-template/pull/178)):**
  - Added a Standard full-stack E2E CI job running the SvelteKit BFF + Rust Connect RPC API + PostgreSQL 18 together.
  - Added `Proto Stubs CI` to verify committed TypeScript Connect stubs stay in sync with `proto/`.
- **Claude Code Skill Discovery (`apps/web/`, `scripts/`, [#168](https://github.com/theta-mynd/agent-ready-app-template/pull/168)):**
  - Added relative symlinks under `.claude/skills/` pointing to canonical `.agents/skills/` definitions (including scaffolded `arat-feedback`) so bundled Agent Skills are auto-discovered by Claude Code.

### Security

- **Auth Endpoint Restriction & OAuth Token Protection (`apps/web/`, [#165](https://github.com/theta-mynd/agent-ready-app-template/pull/165)):**
  - Restricted exposed `/api/auth/*` HTTP paths to an explicit allowlist and protected stored OAuth tokens in Better Auth.
- **Tauri Desktop Release Guardrails (`apps/desktop/`, [#164](https://github.com/theta-mynd/agent-ready-app-template/pull/164)):**
  - Refused Tauri release builds when the template placeholder bundle ID (`com.example.agent-ready-app`) or default deep-link scheme (`agentreadyapp`) has not been customized.
- **Supply-Chain & Deployment Hardening (`.github/workflows/`, [#166](https://github.com/theta-mynd/agent-ready-app-template/pull/166), [#181](https://github.com/theta-mynd/agent-ready-app-template/pull/181), [#184](https://github.com/theta-mynd/agent-ready-app-template/pull/184)):**
  - Restricted production deploy workflows to the repository default branch.
  - Pinned all third-party GitHub Actions to immutable commit SHAs.
  - Pinned Bun, Rust, and Bicep toolchains and extended Dependabot coverage across stacks.

### Fixed

- **Desktop OS-Browser OAuth Callback Bridge & Env Declarations (`apps/desktop/`, `apps/web/`, [#180](https://github.com/theta-mynd/agent-ready-app-template/pull/180)):**
  - Added the server-side desktop OAuth callback bridge to hand off OS-browser OAuth callbacks cleanly back to the Tauri WebView via custom Deep Link scheme, and declared missing server environment variables.
- **Mobile Sidebar Navigation (`apps/web/`, [#171](https://github.com/theta-mynd/agent-ready-app-template/issues/171), [#174](https://github.com/theta-mynd/agent-ready-app-template/pull/174)):**
  - Closed the mobile sidebar sheet automatically after a navigation link is selected.
- **Web Test Isolation & Health Check (`apps/web/`, [#157](https://github.com/theta-mynd/agent-ready-app-template/pull/157), [#159](https://github.com/theta-mynd/agent-ready-app-template/pull/159)):**
  - Isolated `env.test.ts` from a local `apps/web/.env` file and verified the served architecture variant in the E2E `/api/health` smoke test.
- **Initializer & Scaffold CLI Fixes (`scripts/`, [#143](https://github.com/theta-mynd/agent-ready-app-template/pull/143), [#156](https://github.com/theta-mynd/agent-ready-app-template/pull/156), [#158](https://github.com/theta-mynd/agent-ready-app-template/pull/158), [#160](https://github.com/theta-mynd/agent-ready-app-template/pull/160), [#161](https://github.com/theta-mynd/agent-ready-app-template/pull/161), [#169](https://github.com/theta-mynd/agent-ready-app-template/pull/169), [#170](https://github.com/theta-mynd/agent-ready-app-template/pull/170), [#179](https://github.com/theta-mynd/agent-ready-app-template/pull/179)):**
  - Kept `apps/web/bun.lock` in sync during `init` and `scaffold`, kept generated/renamed files Biome-formatted, copied target-matched `.github/dependabot.yml` with `--with-ci`, rewrote Rust API crate imports when `--name` renames the package, and aligned local compose hints, API port, AWS Light PostgreSQL defaults, and Standard `AUTH_DATABASE_URL` / `INTERNAL_API_JWT_SECRET` defaults across AWS and Azure variants.

## [0.6.2] - 2026-11-30

Hardens the Tauri desktop WebView trust boundary ([GHSA-3pcr-x8h5-xm33](https://github.com/theta-mynd/agent-ready-app-template/security/advisories/GHSA-3pcr-x8h5-xm33), `f0d411d`), ends Amazon Cognito Managed Login sessions on sign-out ([#144](https://github.com/theta-mynd/agent-ready-app-template/pull/144)), and lists all supported clouds in the `arat-feedback` skill template ([#142](https://github.com/theta-mynd/agent-ready-app-template/pull/142)).

### Security

- **Tauri Desktop WebView Trust Boundary (`apps/desktop/`):**
  - Hardened the Tauri shell to resolve [GHSA-3pcr-x8h5-xm33](https://github.com/theta-mynd/agent-ready-app-template/security/advisories/GHSA-3pcr-x8h5-xm33) (`f0d411d`, reported and fixed by `@t-devinec`): removed wildcard remote IPC capabilities (`http://localhost:5173/*`, `https://*.run.app/*`) and unused custom commands (`get_app_target`, `start_os_browser_oauth`), restricted in-window navigation strictly to the `APP_URL` origin (plus opt-in `EXTRA_IN_WINDOW_ORIGINS`) and the startup-only bundled setup page, routed external `http(s)` and `target="_blank"`/`window.open()` requests through rate-limited OS browser hand-offs with `NewWindowResponse::Deny`, replaced `"csp": null` with a restrictive CSP (`public/setup.css`), refused non-loopback plain `http://` `APP_URL` values in release builds, and documented the trust boundary and opt-back-in steps in `apps/desktop/README.md`.

### Fixed

- **Amazon Cognito Sign-Out (`apps/web/`, [#129](https://github.com/theta-mynd/agent-ready-app-template/issues/129), [#144](https://github.com/theta-mynd/agent-ready-app-template/pull/144)):**
  - Added `POST /logout` to end the Cognito Managed Login session (redirecting to `https://<COGNITO_DOMAIN>/logout` with server-configured `logout_uri`) across both Light stateless cookies and Standard/E2E database sessions, allowed `/logout` for unauthorized users, updated CSP `form-action`, and switched sign-out buttons to native form POSTs.
- **Scaffold Feedback Skill (`scripts/`, [#139](https://github.com/theta-mynd/agent-ready-app-template/issues/139), [#142](https://github.com/theta-mynd/agent-ready-app-template/pull/142)):**
  - Updated `scripts/upstream-feedback.ts` so the generated `arat-feedback` skill lists all supported clouds (`gcp` / `aws` / `azure`) and IaC stacks (Terraform / AWS CDK / Azure Bicep).

## [0.6.1] - 2026-11-30

Hardens Better Auth authentication defaults in `apps/web` to resolve [GHSA-pw2f-fppc-vwj4](https://github.com/theta-mynd/agent-ready-app-template/security/advisories/GHSA-pw2f-fppc-vwj4) (`8065787`).

### Security

- **Better Auth Account Linking & ID-Token Defaults (`apps/web/`):**
  - Disabled implicit account linking (`account.accountLinking.disableImplicitLinking: true`) and direct provider ID-token sign-in (`disableIdTokenSignIn: true` on `google`, `cognito`, and `microsoft`) across both production and E2E configurations via a shared `buildSharedAuthOptions` helper in `apps/web/src/lib/server/auth.ts` (reported and fixed by `@t-devinec`).
  - Passed `errorCallbackURL: '/login'` from the login form with localized `en`/`ja` messaging for `account_not_linked` and a generic fallback for unknown error codes, added unit and Playwright E2E regression tests, and documented the defaults, existing-deployment impact, and checked single-row account-ID repair procedure in `apps/web/README.md`.

## [0.6.0] - 2026-11-30

Adds full, live-verified **Microsoft Azure Light** (`<$10/month`, Container Apps Consumption + Cosmos DB for NoSQL Serverless + Microsoft Entra ID + ACR Basic) and **Microsoft Azure Standard** (VNet-integrated Container Apps + internal Rust Connect RPC API + Private PostgreSQL 18 Flexible Server RLS + Key Vault + ACR) architecture support with **Azure Bicep + AVM**, alongside screen-state mock previews (`ENABLE_MOCK_SCREENS`), configurable local ports for parallel worktrees, machine-readable test reports, per-app `.gitignore` files, and `CLAUDE.md` ([#55](https://github.com/theta-mynd/agent-ready-app-template/issues/55)).

### Added

- **Azure Architecture ADRs & Editable `azure2` Diagrams ([#118](https://github.com/theta-mynd/agent-ready-app-template/pull/118), [#125](https://github.com/theta-mynd/agent-ready-app-template/pull/125)):**
  - Added OKF v0.3 ADRs (`ADR-0005` Azure Light & `ADR-0006` Azure Standard, promoted to `stable` / `accepted` after live end-to-end verification in `japaneast`), synchronized Japanese mirrors (`docs/ja/adr/0005-*`, `0006-*`), and self-contained editable `azure2` diagrams (`docs/architecture/azure/{light,standard}-architecture.drawio(.svg)`).
- **Microsoft Entra ID (Workforce) Multi-Provider Auth & Tauri Support ([#119](https://github.com/theta-mynd/agent-ready-app-template/pull/119)):**
  - Added Better Auth built-in `microsoft` provider (`MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`, `MICROSOFT_TENANT_ID`, optional `MICROSOFT_AUTHORITY`) with verified-email claim checks (`email_verified` / `xms_edov` / `verified_primary_email`), dynamic `/login` buttons alongside Google OAuth 2.0 and Amazon Cognito, and Tauri v2 OS-browser / Deep Link support.
- **Azure Light Cosmos DB BFF Adapter & Local Emulator ([#122](https://github.com/theta-mynd/agent-ready-app-template/pull/122)):**
  - Added `apps/web/src/lib/server/light/azure/` (`@azure/cosmos` + `@azure/identity` keyless Entra ID RBAC in cloud, `/userId` single-partition scoping, official Linux vNext Emulator via `docker compose --profile azure-light up -d` in `compose.yaml`) while keeping Better Auth in Stateless JWE Cookie mode.
- **Azure Light Bicep + AVM Stack (`infra/azure/light/`) & Keyless OIDC Deploy ([#120](https://github.com/theta-mynd/agent-ready-app-template/pull/120), [#125](https://github.com/theta-mynd/agent-ready-app-template/pull/125)):**
  - Composed Resource-Group-scoped Bicep + Azure Verified Modules (`br/public:avm/...`) for Container Apps (Consumption, `minReplicas: 0`, `linux/amd64`), Cosmos DB for NoSQL Serverless (`disableLocalAuthentication: true`), Key Vault Standard (RBAC + purge protection + two-step secret bootstrap), ACR Basic (`AcrPull` via UAMI), Log Analytics, optional `$10/mo` Consumption Budget, `.github/workflows/azure-bicep-ci.yml`, and `.github/workflows/deploy-azure-light.yml`.
- **Azure Standard Bicep + AVM Stack (`infra/azure/standard/`) & Azure PG CA Bundle ([#121](https://github.com/theta-mynd/agent-ready-app-template/pull/121), [#125](https://github.com/theta-mynd/agent-ready-app-template/pull/125)):**
  - Composed VNet-integrated Container Apps (`web` external HTTPS + internal-only `api` Rust Connect RPC via Envoy mesh + manual `db-bootstrap` / `api-migrate` Jobs), delegated-subnet PostgreSQL 18 Flexible Server (`publicNetworkAccess: 'Disabled'`, TLS 1.3 `sslmode=verify-full`, pinned combined Azure Root CA bundle `apps/*/certs/azure-pg-root-ca.pem` in both Dockerfiles, optional `japanwest` Burstable `Basv2` dev params & optional `app-gateway-waf` prod edge), `bootstrap-secrets.sh`, `run-jobs.sh`, and `.github/workflows/deploy-azure-standard.yml`.
- **CLI & Documentation `--cloud=azure` Support ([#124](https://github.com/theta-mynd/agent-ready-app-template/pull/124)):**
  - Enabled `--cloud=azure` across `bun run init` (`scripts/init.ts`) and `bunx` scaffold CLI (`scripts/scaffold.ts`) with full 6-way `(gcp|aws|azure) × (light|standard)` specialization, Bicep `infra/` promotion & `--name` renaming, unused cloud CA bundle & Dockerfile `COPY` pruning, E2E matrix tests (`bun run test:init`, `bun run test:scaffold`), and synchronized `README.md` / `docs/ja/README.md`.
- **Screen-State Previews / Mock Screens ([#126](https://github.com/theta-mynd/agent-ready-app-template/pull/126)):**
  - Added `ENABLE_MOCK_SCREENS` preview mode (`bun run test:mock`) with fail-closed `APP_STAGE` (`local` / `dev` / `test`) startup guardrails and production `"false"` enforcement across GCP, AWS, and Azure IaC.
- **Developer Experience & Agent Tooling ([#108](https://github.com/theta-mynd/agent-ready-app-template/pull/108), [#109](https://github.com/theta-mynd/agent-ready-app-template/pull/109), [#123](https://github.com/theta-mynd/agent-ready-app-template/pull/123)):**
  - Shipped per-app `.gitignore` files (`apps/web`, `apps/api`, `apps/desktop`, `infra/gcp/*`, `infra/aws/*`) and `CLAUDE.md` (copied with `--with-docs`).
  - Made local container and E2E host ports configurable (`POSTGRES_PORT`, `FIRESTORE_EMULATOR_PORT`, `COSMOS_EMULATOR_PORT`, `COSMOS_EXPLORER_PORT`, `E2E_PORT`, `E2E_MOCK_PORT`) for parallel worktrees.
  - Added machine-readable test report output across test suites.

### Fixed

- Preserved `paraglideVitePlugin(paraglideOptions)` in rewritten `apps/web/vite.config.ts` during `bun run init` / `bunx` scaffolding so clean builds regenerate Paraglide output without running `check` first ([#105](https://github.com/theta-mynd/agent-ready-app-template/pull/105)).

## [0.5.1] - 2026-11-29

Upgrades core Rust API (`apps/api/`) dependencies (`sqlx`, `tower-http`, `jsonwebtoken`) and adapts internal JWT key handling to `jsonwebtoken` v12's empty HMAC key rejection.

### Changed

- **Rust API Dependencies (`apps/api/`):**
  - Upgraded `sqlx` from `0.8.6` to `0.9.1` ([#76](https://github.com/theta-mynd/agent-ready-app-template/pull/76)).
  - Upgraded `tower-http` from `0.6.11` to `0.7.1` ([#77](https://github.com/theta-mynd/agent-ready-app-template/pull/77)).
  - Upgraded `jsonwebtoken` from `10.4.0` to `12.0.0`, updating `JwtVerifier::new` to return `Result` so empty HMAC secrets are rejected cleanly at startup and adding a regression unit test ([#78](https://github.com/theta-mynd/agent-ready-app-template/pull/78)).

## [0.5.0] - 2026-11-29

Adds built-in English (`en`) and Japanese (`ja`) internationalization (i18n) to `apps/web` using **Paraglide JS (`@inlang/paraglide-js`)** with a cookie-first strategy (`['cookie', 'preferredLanguage', 'baseLocale']`), keeping existing auth, API, and Tauri Deep Link URLs unchanged ([#98](https://github.com/theta-mynd/agent-ready-app-template/pull/98)).

### Added

- **Paraglide JS i18n Pipeline (`apps/web/`):**
  - Added `@inlang/paraglide-js` (`devDependencies`, zero runtime `@inlang/*` imports in compiled ESM output), shared `paraglide.config.ts` (`cookieSameSite: 'lax'`, `cookieSecure: 'auto'`, `outputStructure: 'message-modules'`, `emitTsDeclarations: true`), `project.inlang/settings.json`, `scripts/compile-i18n.ts`, and synchronized `messages/en.json` & `messages/ja.json` catalogs.
  - Integrated `paraglideMiddleware` into `apps/web/src/hooks.server.ts` for SSR-safe per-request `AsyncLocalStorage` locale isolation and dynamic `<html lang="%paraglide.lang%">` injection in `apps/web/src/app.html`.
- **Accessible Language Switchers & Localized Sample UI:**
  - Added `LanguageToggle` on `/login` and `/unauthorized` and `LanguageMenuItems` in the authenticated sidebar user menu alongside Theme, with per-option `lang="en"` / `lang="ja"` attributes.
  - Localized all sample routes (`+error.svelte`, `/login`, `/unauthorized`, `/`, `/todos`, `/licenses`), sidebar navigation, theme controls, `/todos` server form validation messages, and `Intl.DateTimeFormat` timestamps.
- **i18n Unit & E2E Tests + Documentation:**
  - Added `apps/web/tests/i18n.test.ts` (key/placeholder parity and concurrent `AsyncLocalStorage` isolation) and extended `hooks.server.test.ts`, `login-providers.test.ts`, and Playwright `e2e/smoke.spec.ts` (language switching, cookie persistence, and `Accept-Language: ja-JP` SSR detection).
  - Updated `apps/web/README.md`, `README.md`, and synchronized `docs/ja/README.md`.

## [0.4.0] - 2026-11-29

Adds full, live-verified **AWS Light** (`<$10/month`, CloudFront + Lambda Web Functions + Aurora DSQL + Cognito) and **AWS Standard** (Well-Architected CloudFront VPC Origin + Internal ALB + ECS Fargate ARM64 + ECS Service Connect + Aurora PostgreSQL 18 Serverless v2 RLS + Cognito) architecture support with standalone TypeScript AWS CDK, multi-provider Better Auth, and `--cloud=aws` CLI integration ([#54](https://github.com/theta-mynd/agent-ready-app-template/issues/54)).

### Added

- **AWS Architecture ADRs & Editable AWS4 Diagrams ([#88](https://github.com/theta-mynd/agent-ready-app-template/pull/88), [#94](https://github.com/theta-mynd/agent-ready-app-template/pull/94)):**
  - Added OKF v0.3 ADRs (`ADR-0003` AWS Light & `ADR-0004` AWS Standard, promoted to `stable` / `accepted` after live verification in `ap-northeast-1` / `us-east-1`), synchronized Japanese mirrors (`docs/ja/adr/0003-*`, `0004-*`), and editable AWS4 diagrams (`docs/architecture/aws/{light,standard}-architecture.drawio(.svg)`).
- **AWS Light CDK (`infra/aws/light/`) & Keyless OIDC Deploy ([#89](https://github.com/theta-mynd/agent-ready-app-template/pull/89), [#94](https://github.com/theta-mynd/agent-ready-app-template/pull/94)):**
  - Standalone TypeScript AWS CDK (`Data`, `Edge`, `Auth`, `Web`, `Budget`, `GithubOidc`) with `cdk-nag` checks, CloudFront + OAC (`always-amz-auth`) + CloudFront Functions, configurable `wafMode` (`none` | `flat-rate-free` | `pay-as-you-go`), Lambda Web Functions (`nodejs24.x` ARM64), Aurora DSQL + one-off `db-job`, Cognito Managed Login v2 (Essentials, MFA required: TOTP + Passkey, adaptive Light/Dark `colorSchemeMode: "DYNAMIC"`), Secrets Manager / SSM cycle-free wiring, and `.github/workflows/deploy-aws-light.yml` + `aws-cdk-ci.yml`.
- **AWS Standard CDK (`infra/aws/standard/`) & RDS CA Bundle ([#90](https://github.com/theta-mynd/agent-ready-app-template/pull/90), [#94](https://github.com/theta-mynd/agent-ready-app-template/pull/94)):**
  - Standalone TypeScript AWS CDK (`Network`, `Data`, `Edge`, `Auth`, `Service`, `Budget`, `GithubOidc`) prioritizing AWS Well-Architected best practices: 3-tier VPC (excluding `apne1-az3`), NAT Gateway, free S3 Gateway Endpoint, CloudFront + `us-east-1` WAFv2 (`cookie`/`authorization` redacted) + VPC Origin + Internal ALB, ECS Fargate ARM64 (`readonlyRootFilesystem: true`) with ECS Service Connect (`$0`), Aurora PostgreSQL 18 Serverless v2 (`rds.force_ssl = 1`), one-off `db-bootstrap` (with dedicated `migrations` schema) & `api-migrate` tasks, pinned `rds-global-bundle.pem` in both Dockerfiles for `sslmode=verify-full`, and `.github/workflows/deploy-aws-standard.yml`.
- **Multi-Provider Authentication & Desktop Support ([#91](https://github.com/theta-mynd/agent-ready-app-template/pull/91)):**
  - Dynamic `/login` provider buttons for **Amazon Cognito Managed Login** and/or **Google OAuth 2.0** toggled purely via environment variables on both GCP and AWS, plus `ORIGIN` / `ADDRESS_HEADER` support and Tauri v2 Cognito Managed Login + Deep Link support.
- **AWS Light Aurora DSQL Adapter & Lambda Web Functions Bundle ([#92](https://github.com/theta-mynd/agent-ready-app-template/pull/92), [#94](https://github.com/theta-mynd/agent-ready-app-template/pull/94)):**
  - Added `apps/web/src/lib/server/light/aws/` (IAM token auth via `@aws-sdk/dsql-signer`, OCC `40001` retry, `verify-full` TLS), `apps/web/lambda/` runtime & `db-job` handlers, `SVELTEKIT_ADAPTER=node` switch, `bun run bundle:lambda` (`.lambda/app.zip`), and dynamic Aurora DSQL labels across `/todos`, overview `/`, and sidebar.
- **Shared `shadcn-svelte` Error Page ([#94](https://github.com/theta-mynd/agent-ready-app-template/pull/94)):**
  - Added `apps/web/src/routes/+error.svelte` styled with `shadcn-svelte` (`Card`, `Badge`, `Button`, Light/Dark mode ready) for 404, 401/403, and 5xx error pages.
- **CLI & Local Compose `--cloud=aws` Support ([#93](https://github.com/theta-mynd/agent-ready-app-template/pull/93)):**
  - Enabled `--cloud=aws` across `bun run init` (`scripts/init.ts`) and `bunx` scaffold CLI (`scripts/scaffold.ts`) with full 4-way `(gcp|aws) × (light|standard)` specialization, AWS CDK `infra/` promotion & `--name` renaming, `aws-light` PostgreSQL 18 profile in `compose.yaml`, synchronized `README.md` / `docs/ja/README.md`, and end-to-end matrix tests (`bun run test:init`, `bun run test:scaffold`).

## [0.3.0] - 2026-11-29

Standardizes the public repository around a conventional flat monorepo layout (`apps/{web,api,desktop}`, `infra/`, `docs/ja/`), adds Biome linting/formatting, `.editorconfig`, root `.dockerignore`, `.github/SECURITY.md`, Dependabot coverage, and dedicated Scripts & Desktop CI workflows.

### Added

- Added `.github/SECURITY.md` for private vulnerability reporting and updated `.github/CONTRIBUTING.md` with the `bunx` workflow.
- Added `.github/workflows/scripts-ci.yml` (`bun run test:scaffold` & `bun run test:init`) and `.github/workflows/desktop-ci.yml` (`cargo fmt`, `clippy`, `test` in `apps/desktop/src-tauri`).
- Enabled Dependabot updates across `npm` (`/apps/web`, `/apps/desktop`), `cargo` (`/apps/api`, `/apps/desktop/src-tauri`), and `terraform` (`/infra/gcp/light`, `/infra/gcp/standard`).
- Added root `.editorconfig` to standardize indentation and line endings across TypeScript/Svelte, Rust, Terraform, YAML/JSON, and Protobuf.
- Added **Biome** (`@biomejs/biome`) in `apps/web/` (`biome.json`, `bun run lint`, `bun run format`) with Svelte 5 support and added `bun run lint` to `Web App CI`.
- Added root `.dockerignore` to keep root-context Docker builds (`apps/api/Dockerfile`) fast and prevent sending `node_modules/`, `target/`, `.git/`, or secret files to the Docker daemon.

### Changed

- **BREAKING:** Flattened the monorepo layout to conventional directories (`apps/web`, `apps/api`, `apps/desktop`, `infra/`) and renamed `docs/jp/` to `docs/ja/` (ISO 639-1). Updated `bunx` scaffold CLI `--target` options to `web | desktop | both` and promoted selected Terraform IaC directly under `infra/`.
- **BREAKING:** Renamed the desktop wrapper target URL environment variable from `LEAN_CLOUD_APP_URL` to `APP_URL`.
- Organized local container instructions consistently into **macOS / Linux (`docker compose`)** and **Windows (`wslc` — WSL Containers)** across `compose.yaml`, `AGENTS.md`, `scripts/init.ts`, and Light-mode Firestore emulator messages.

### Fixed

- Updated `--name` renaming in `scripts/init.ts` to also synchronize `apps/api/Dockerfile`, `apps/api/Cargo.lock`, and `apps/desktop/src-tauri/Cargo.lock` so locked Docker/Cargo builds succeed after renaming.

## [0.2.1] - 2026-11-29

Packages the upstream template feedback workflow as a standard Agent Skill (`arat-feedback`) for progressive disclosure and automatic skill discovery across coding agents.

### Changed

- Replaced `.agents/upstream-template-feedback.md` with the **`arat-feedback` Agent Skill** (`.agents/skills/arat-feedback/SKILL.md`) and updated the managed `AGENTS.md` section to instruct agents to use the `arat-feedback` skill (with a direct link to `SKILL.md`) when reporting template-originated issues.

## [0.2.0] - 2026-11-29

Rebrands the template to **`agent-ready-app-template`** and introduces a zero-dependency GitHub `bunx` scaffold CLI so users can add `web-app`, `desktop`, or `both` directly into existing repositories without cloning or npm publishing.

### Added

- **Existing-Repository Scaffold CLI (`scripts/scaffold.ts`, `bunx github:theta-mynd/agent-ready-app-template`):**
  - Zero-dependency CLI exposed via root `package.json` `bin` to place `web-app`, `desktop`, or `both` into an existing repository without npm publishing or cloning, with safe conflict skipping by default (`--force` to overwrite) and opt-in `--with-ci` / `--with-docs` flags.
- **Upstream Template Feedback Rules (`scripts/upstream-feedback.ts`):**
  - Both `bun run init` and `bunx` scaffolding now always place `.agents/upstream-template-feedback.md` and upsert a managed section in `AGENTS.md` (preserving existing `AGENTS.md` content) instructing agents to draft sanitized upstream Issues with user approval when encountering template-originated defects.

### Changed

- Rebranded repository and default identifiers from `lean-cloud-app-template` (`lean-cloud-app`) to **`agent-ready-app-template`** (`agent-ready-app`) and refreshed the concept to focus on an agent-ready Light/Standard starter that helps AI coding agents avoid repetitive architecture boilerplate.
- Promoted selected Terraform IaC directly into `web-app/infra/` (removing unused `aws/`, `azure/`, and `gcp/` provider subdirectories) in both `bun run init` and `bunx` scaffolding.
- Renamed `compose/` directory to `docker/` and moved the local PostgreSQL init script to `docker/postgres/initdb.d/01-init.sql` (mounted as a directory in `compose.yaml`) while keeping `compose.yaml` at the repository root.

### Fixed

- Updated remaining `theta-myd` organization references across docs, ADRs, and `desktop/src-tauri/Cargo.toml` to `theta-mynd`.
- Updated `--name` renaming in `scripts/init.ts` to also synchronize `desktop/src-tauri/src/main.rs`, `config.rs`, and `deep_link.rs` with the renamed crate and deep-link scheme.

## [0.1.0] - 2026-11-28

First public release establishing both **Light** (`<$10/month`, scale-to-zero) and **Standard** (multi-service Rust Connect RPC + PostgreSQL 18 RLS) architectures on Google Cloud (`asia-northeast1`), verified end-to-end on live Google Cloud infrastructure.

### Added

- **Web App & Modular BFF (`web-app/app/`):**
  - Svelte 5 + SvelteKit 3 (`@sveltejs/adapter-bun`), `shadcn-svelte` (`sidebar-07` Home / `login-03` Login), `mode-watcher` (`light` / `dark` / `system`), and hardened `oven/bun:distroless` container image (`USER nonroot`).
  - Better Auth + Google OAuth 2.0 with `AUTH_ACCESS_MODE` (`allowlist` | `open`), CSP/HSTS security headers, and env-gated local/E2E auth (`ENABLE_E2E_PASSWORD_AUTH=false` in production).
  - Clean 3-layer BFF structure under `src/lib/server/`: Core (`backend.ts`, `auth.ts`, `todos-repo.ts`, `env.ts`), Light (`light/gcp/firestore.ts` with Stateless JWE Cookies + Cloud Firestore), and Standard (`standard/` with PostgreSQL `auth` schema sessions + `pg.Pool` idle error resilience, Connect RPC client, short-lived HS256 `x-app-user-token`, and GCP OIDC ID token helper).
  - `/todos` sample CRUD page with tenant switcher in Standard mode, `/licenses` OSS notice page, and custom app/favicon icon assets.
- **Rust Backend API & Contracts (`web-app/api/`, `proto/`):**
  - Buf v2 Protobuf definitions (`TenantService`, `TodoService`) and generated TypeScript/Rust stubs.
  - Rust Connect RPC + Axum + `sqlx` service with Better Auth `auth.*` & tenant-scoped `app.*` migrations, `ENABLE` + `FORCE ROW LEVEL SECURITY`, `SECURITY DEFINER` tenant helpers, `--migrate-only` CLI mode, and distroless container image.
- **Tauri v2 Desktop Wrapper (`desktop/`):**
  - Desktop wrapper delegating Google OAuth to the OS browser with Deep Link callback and bundled app icons.
- **Google Cloud Terraform IaC (`web-app/infra/gcp/`):**
  - `light/`: Scale-to-zero Cloud Run v2, Cloud Firestore (Native Mode), Artifact Registry cleanup policies, two-step Secret Manager bootstrap, keyless GitHub Actions WIF (OIDC), and Billing Budget alerts.
  - `standard/`: Custom VPC, Private Services Access, Private Cloud DNS (`run.app.` -> `private.googleapis.com`), Private-IP-only Cloud SQL for PostgreSQL 18, Direct VPC Egress (`PRIVATE_RANGES_ONLY`), public `app` + internal-only `api` + `migrate` Job on Cloud Run v2, least-privilege SAs & Secret Manager bindings, and WIF (OIDC).
- **Template Initializer (`scripts/init.ts`, `bun run init`):**
  - Interactive and CLI template switcher (`--variant=light|standard`, `--cloud=gcp`, `--name=<slug>`, `--keep-api`, `--dry-run`, `--yes`) that cleanly prunes unused BFF layers, packages, Terraform modules, and workflows, backed by E2E tests (`bun run test:init`).
- **CI/CD & Documentation:**
  - GitHub Actions workflows for Web App CI (check, unit tests, build, Playwright E2E, Docker), Rust API CI (fmt, clippy, RLS integration tests against PostgreSQL 18), Terraform Validate matrix, Gitleaks secret scanning, and keyless GCP deploys (`deploy-gcp.yml`, `deploy-gcp-standard.yml`).
  - Architecture diagrams (`docs/architecture/gcp/`), OKF v0.3 ADRs (`ADR-0001`, `ADR-0002`), synchronized Japanese documentation (`docs/jp/`), `.github/release.yml`, and repository release policy (`AGENTS.md §7`).

[Unreleased]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.13.0...HEAD
[0.13.0]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.12.2...v0.13.0
[0.12.2]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.12.1...v0.12.2
[0.12.1]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.12.0...v0.12.1
[0.12.0]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.11.1...v0.12.0
[0.11.1]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.10.7...v0.11.0
[0.10.7]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.10.6...v0.10.7
[0.10.6]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.10.5...v0.10.6
[0.10.5]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.10.4...v0.10.5
[0.10.4]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.10.3...v0.10.4
[0.10.3]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.10.2...v0.10.3
[0.10.2]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.10.1...v0.10.2
[0.10.1]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.7.2...v0.8.0
[0.7.2]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.6.2...v0.7.0
[0.6.2]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/theta-mynd/agent-ready-app-template/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/theta-mynd/agent-ready-app-template/releases/tag/v0.1.0
