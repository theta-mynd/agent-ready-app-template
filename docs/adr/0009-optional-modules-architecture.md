---
type: ADR
title: "ADR-0009: Optional Modules Architecture for the Standard Variant"
description: "Defines the catalog layout (modules/<id>/), dual-path installation (--with at scaffold/init time and post-scaffold add <module>), zero-trace exclusion of unselected modules, anchor-based idempotent patching with non-guessing manual fallback, mandatory per-module API/test/local-substitute/IaC/doc contracts, anti-rot CI verification, and phased roadmap for Standard optional modules."
tags:
  - architecture
  - standard
  - optional-modules
  - scaffolding
  - cli
  - multi-tenant
  - rust
  - aws
  - cdk
  - dx
status: draft
x-adr-id: "ADR-0009"
x-adr-status: "proposed"
x-adr-deciders:
  - "human:theta"
generated:
  by: "antigravity/gemini"
  at: "2027-01-02T18:16:00+09:00"
stale_after: "2027-06-30T00:00:00Z"
sources:
  - id: issue-434
    resource: https://github.com/theta-mynd/agent-ready-app-template/issues/434
    title: "Issue #434: Optional modules for the Standard variant that can be added at scaffold time or later"
    author: "human:t-devinec"
  - id: issue-439
    resource: https://github.com/theta-mynd/agent-ready-app-template/issues/439
    title: "Issue #439: apps/api: idempotent orchestration for updates that span several domain APIs"
    author: "human:t-devinec"
  - id: issue-435
    resource: https://github.com/theta-mynd/agent-ready-app-template/issues/435
    title: "Issue #435: Optional module: files in S3 (Standard on AWS)"
    author: "human:t-devinec"
  - id: issue-436
    resource: https://github.com/theta-mynd/agent-ready-app-template/issues/436
    title: "Issue #436: Optional module: items found by their key in DynamoDB (Standard on AWS)"
    author: "human:t-devinec"
  - id: issue-438
    resource: https://github.com/theta-mynd/agent-ready-app-template/issues/438
    title: "Issue #438: Optional module: a cache in ElastiCache for Valkey (Standard on AWS)"
    author: "human:t-devinec"
  - id: issue-437
    resource: https://github.com/theta-mynd/agent-ready-app-template/issues/437
    title: "Issue #437: Optional module: Aurora DSQL for simple tables, next to Aurora PostgreSQL (Standard on AWS)"
    author: "human:t-devinec"
  - id: aws-s3-get-object
    resource: https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html
    title: "GetObject - Amazon S3 API Reference"
    author: "org:aws"
  - id: cloud-run-billing
    resource: https://docs.cloud.google.com/run/docs/configuring/billing-settings
    title: "Billing settings for services - Cloud Run"
    author: "org:google"
---

> Language: **English** | [日本語](../ja/adr/0009-optional-modules-architecture.md)

# ADR-0009: Optional Modules Architecture for the Standard Variant

- **Related ADRs:** [ADR-0002: Standard (GCP)](./0002-standard-architecture.md) | [ADR-0004: Standard (AWS)](./0004-aws-standard-architecture.md) | [ADR-0006: Standard (Azure)](./0006-azure-standard-architecture.md)
- **Implementation Tracking:** [Issue #434](https://github.com/theta-mynd/agent-ready-app-template/issues/434) (framework) | [Issue #439](https://github.com/theta-mynd/agent-ready-app-template/issues/439) (Pilot 1: `orchestration`) | [Issue #435](https://github.com/theta-mynd/agent-ready-app-template/issues/435) (Pilot 2: `files`) | [Issue #436](https://github.com/theta-mynd/agent-ready-app-template/issues/436) (`kvs`) | [Issue #438](https://github.com/theta-mynd/agent-ready-app-template/issues/438) (`cache`, later priority) | [Issue #437](https://github.com/theta-mynd/agent-ready-app-template/issues/437) (Aurora DSQL, not planned)

---

## 1. Context and Constraints

The Standard architecture ships with a single business data store: **PostgreSQL 18** with row-level security (`FORCE RLS`). Real applications frequently outgrow PostgreSQL-only storage for specific workloads—uploaded files, expiring key-value drafts, cross-domain idempotent workflows, or shared caches.[^issue-434]

Today, every derived project rebuilds the client wrapper, local substitute container, CI service, isolation tests, least-privilege IAM, and cost documentation from scratch. That duplication creates two problems:

1. **Tenant isolation outside PostgreSQL is security-sensitive:** Object stores, key-value stores, and caches have no PostgreSQL RLS. Getting key scoping, presigned URLs, expiry checks, or cache invalidation wrong risks cross-tenant data leaks.
2. **Needs emerge after scaffolding:** Most teams only discover they need file uploads or KVS long after initial scaffolding, once the repository has already been renamed and modified.

Any optional module mechanism must satisfy four hard constraints:

- **Zero trace when unselected:** A project that does not choose a module must receive zero dependencies, containers, CDK resources, CI services, or docs for it.
- **Safe on modified downstream projects:** Post-scaffold installation must be idempotent and must never guess or corrupt edited files when an expected edit location is missing.
- **Cloud-extensible with AWS Standard first:** Initial cloud IaC modules target AWS Standard (`infra/aws/standard/`), while cloud-agnostic PostgreSQL modules (such as `orchestration`) need no cloud-specific resources on GCP, AWS, or Azure Standard. They still have to work where an idle service gets no CPU (see 2.4).
- **Offline and pinned Release compatibility:** Modules must work both from a checkout and from the slim `scaffold-source.tar.gz` Release archive (`scripts/pack-scaffold-source.ts`).

---

## 2. Decisions

| Area | Decision | Rationale |
| :--- | :--- | :--- |
| **Catalog Layout** | `modules/<id>/` with `module.json` manifest, `files/` payload, and `docs/modules/<id>.md` | Keeps each optional feature self-contained, discoverable, and excluded from derived projects by default while staying inside the Release scaffold archive. |
| **Dual-Path Install** | `--with=<m1,m2>` on `scaffold.ts` / `init.ts` **plus** `scripts/add.ts` (`add <module>`) for existing projects | Covers greenfield creation and the more common post-scaffold adoption flow with one installer implementation. |
| **Project Metadata** | Optional `.arat.json` (`templateVersion`, `variant`, `cloud`, `name`, `modules`) with fallback auto-detection | Enables reproducible, version-pinned adds while still supporting pre-ADR-0009 projects (`v0.11.x` / `v0.12.0`). |
| **Safe Patching** | Explicit comment anchors + `arat:module:<id>:start/end` idempotency markers + non-guessing manual fallback | Deterministic, zero-diff on re-run, and safe for humans and coding agents when downstream code has diverged. |
| **Per-Module Contract** | Tenant-required API, `<10s` timeout, `unavailable` outage mapping, configurable-port local substitute, isolation/outage/limit tests, least-privilege IaC, cost doc | Ensures every module matches Standard's security, reliability, and parallel-worktree conventions out of the box. |
| **Anti-Rot CI** | Scripted CI check installing each module via `--with` and `add`, checking idempotency, anchor-missing fallback, and running tests | Prevents modules and anchors from silently rotting as `apps/api`, `apps/web`, and `infra/aws/standard` evolve. |

### 2.1 Module Catalog Layout (`modules/<id>/`) & Zero-Trace Packaging

Each optional module lives under `modules/<id>/` at the template repository root:

```text
modules/<id>/
  module.json          # Manifest (schema version 1): id, title, description, supportedVariants, supportedClouds, requires, monthlyCost, docsPath, files, patches, postInstallCommands
  files/               # Template files copied into the target repository (rewritten for app slug / crate name)
    apps/api/src/<id>.rs
    apps/api/tests/<id>_integration.rs
    apps/api/migrations/...        # Optional
    infra/aws/standard/...         # Optional CDK constructs / tests (copied to infra/ in a derived project)
    docs/modules/<id>.md           # Required: when to use, when PG suffices, monthly cost
```

- **Zero trace in derived projects:** `scripts/init.ts` and `scripts/scaffold.ts` delete/skip `modules/` completely so unselected modules never appear in initialized repositories. Neither `Cargo.toml`, `apps/web/package.json`, `compose.yaml`, CI workflows, nor CDK stacks reference any unselected module.
- **Included in Release archive:** `scripts/pack-scaffold-source.ts` keeps `modules/` inside `agent-ready-app-template-vX.Y.Z-scaffold-source.tar.gz` so version-pinned consumers and consumers without GitHub access can run `--with` and `add`. Only the catalog is offline: a crate or npm package that a module adds still comes from its registry or a mirror.

### 2.2 Dual-Path Installation (Scaffold-Time & Post-Scaffold)

- **Scaffold / init time:** Add `--with=<m1,m2>` (comma-separated module IDs) to both `scripts/scaffold.ts` and `scripts/init.ts`.
  - Allowed only for `--variant=standard` (rejected with a clear error on `--variant=light` and `--target=desktop-local`).
  - Validated against each module's `supportedClouds` list (`["gcp", "aws", "azure"]` for cloud-agnostic modules like `orchestration`; `["aws"]` for initial AWS-only modules like `files` and `kvs`).
- **Post-scaffold:** Add `scripts/add.ts` (invocable as `bunx github:theta-mynd/agent-ready-app-template add <module> [--dir <path>] [--dry-run] [--yes]`, or from an extracted Release archive via `bun <archive>/scripts/add.ts <module>`).
  - The `bin` of `package.json` is `scripts/scaffold.ts`, which passes a leading `add` on to `scripts/add.ts`.
  - Standard repositories initialized via `init.ts` also receive an `"add"` helper script in root `package.json` pointing to `bunx github:theta-mynd/agent-ready-app-template add` so developers have a memorable command (`bun run add files`). A project created by `scaffold.ts` has no root `package.json`, so the managed section in the `AGENTS.md` of every Standard project shows the full `bunx` command. Append `#vX.Y.Z` to pin a version.
  - `--dry-run` previews every file creation, anchor patch, already-applied no-op, and missing-anchor manual edit without modifying disk.
- **Project metadata & legacy detection:**
  - `init.ts` and `scaffold.ts` write a small `.arat.json` recording `{ templateVersion, variant, cloud, name, modules }`.
  - When `.arat.json` is absent (it was not committed, for example), `add.ts` infers the crate name from `apps/api/Cargo.toml`, the cloud provider from `infra/` (accepting explicit `--cloud` / `--name` overrides), and proceeds without failing. It does not guess the cloud: when `infra/` matches no cloud, `--cloud` is required, and when it matches several (this repository before `init`), it stops.
  - In projects from `v0.12.2` or earlier, `apps/api` is a single crate, without the `server/` and `test-support/` crates that the modules change. `add.ts` stops there before it writes anything, and prints the command that adds the modules of `v0.12.2`. Rule 2 of 2.3 would leave such a project with half of a module, and with manual edits of files that it does not have.
- **Identifier and path rewriting:** Copied files and patch snippets rewrite template placeholders (`agent_ready_app_api`, `agent-ready-app`, CDK `prefix` / `stackPrefix`) using the same deterministic helpers as `scripts/init.ts`. A derived project has `infra/aws/standard/` directly under `infra/` (`promoteInfraDirectory`), so the same mapping applies to the paths of `files/` and of the anchors.

### 2.3 Anchor-Based Idempotent Patching & Non-Guessing Fallback

Shared integration files carry unobtrusive comment anchors where optional modules plug in:

- **API (`apps/api/`):** `Cargo.toml`, `build.rs` (the directories of `proto/` that the library compiles), `src/lib.rs` (`AppState`, `Domain`, `build_router`), `server/src/main.rs`, `src/config.rs`, `.env.example`, and `test-support/` (`TestApp` builds `AppState` by itself, so no integration test compiles while a new field is missing there; a module can also add helpers for the tests of the domains that use it). `Domain` is what a crate outside the library adds to the app. The library cannot use such a crate, so a module that takes something from it (`orchestration`: its workflows) adds a field there. `buf.yaml` needs no anchor: it picks up everything under `proto/`.
- **Local & CI:** `compose.yaml` (Docker Compose + Windows `wslc run` comment), `.github/workflows/rust-api-ci.yml` (including `ci-api-setup` for containers that need initialization such as Valkey cluster mode), and `.github/workflows/web-app-ci.yml` (the service containers, `ci-e2e-setup`, and env of `standard-e2e`). `apps/web/scripts/test-e2e-standard.ts` needs no anchor: in a derived project it starts every service of `compose.yaml`, which has only `postgres`, `postgres-test`, and the services of the modules. In this repository, `--profile standard` also selects `firestore-emulator`, so it starts only `postgres` here.
- **IaC (`infra/aws/standard/`):** `lib/app.ts` (assembles the stacks; `bin/app.ts` only calls it), `lib/config.ts`, `lib/service-stack.ts` (including `cdk-service-connections` after `apiService` is created), `lib/network-stack.ts` when a module needs a gateway endpoint (`kvs`), and `test/stacks.test.ts`, which checks the exact list of stacks.
- **Web (`apps/web/`, only when needed by a module):** `.env.example`, `src/env.ts` (`vite dev` passes only the variables declared there to `$app/env/private`), `src/lib/server/standard/api-client.ts` (the client of the RPCs that the module adds), and `src/lib/server/security-headers.ts` (CSP for the bucket of `files`).

Some files need more than an anchor in this repository:

- **Files that `scripts/init.ts` writes from its own strings:** `compose.yaml` (`standardComposeYaml`) and `aws-cdk-ci.yml` (`singleAwsCdkCiWorkflow`). An anchor in the file of this repository does not reach a derived project, so it has to be in the string.
- **Generated files:** `Cargo.lock`, `bun.lock`, `apps/api/THIRD_PARTY_LICENSES.txt`, and the TypeScript stubs in `apps/web/src/lib/gen`. CI or the Docker builds refuse outdated ones. The installer does not patch them. It prints the commands that regenerate them.
- **JSON files** (`package.json`, `cdk.json`) cannot hold comments. The installer adds a key only when it is absent, and reports a key with another value like a missing anchor.
- **Workflows** do not exist in a project that `scaffold.ts` created without `--with-ci`. When a workflow file does not exist, the installer skips its edits and says so. They do not count as remaining manual edits.

Patching rules:

1. **Idempotency:** Every inserted snippet is wrapped in markers that name the module and the slot (e.g., `// arat:module:<id>:start <slot>` ... `// arat:module:<id>:end <slot>` or language-appropriate comment syntax), because one module can patch several anchors of the same file. Re-running `add <module>` checks existing markers and produces **zero diff**.
2. **No guessing on drift:** If a target file was moved, deleted, or refactored so the expected anchor is absent, `add.ts` does **not** run fuzzy regexes or AST guesses. It applies all safe file creations and matched patches, records the unmatched edit, prints the exact file path and snippet to apply manually, and returns a structured summary (with a distinct non-zero exit code when manual edits remain) so a human or coding agent can finish the wiring cleanly.
3. **Never overwrite user edits:** If a destination file created by the module already exists with different content (outside a marker block), skip it and report the conflict unless `--force` is passed.

### 2.4 Mandatory Per-Module Contract

Every module added to `modules/` must satisfy all five requirements from Issue `#434`:[^issue-434]

1. **API implementation (`apps/api/src/<id>.rs`):**
   - `tenant_id: Uuid` is a required argument on every public data operation (no ambient/optional tenant fallback).
   - Per-operation timeout is strictly below the web BFF's `10s` Connect RPC timeout (typically `5s`–`8s`, matching `db::ACQUIRE_TIMEOUT`).
   - Store outages map to Connect `unavailable` (HTTP `503`), except optional caches (`cache`) which degrade gracefully to cache miss without failing the request.
   - Work that goes on after the response is only an optimization, and a repeated request must be able to finish it. On GCP Standard, both services scale to zero and use request-based billing (`cpu_idle = true`), so they get CPU only while they process a request.[^cloud-run-billing] On Azure, `dev` scales to zero, too. The module document says what continues unfinished work on each cloud.
2. **Local substitute & configurable ports:**
   - Wired into `compose.yaml` (with a Windows `wslc run` command comment) and CI service containers **only when installed**.
   - Host port is overridable via environment variable (e.g., `S3_PORT`, `DYNAMODB_PORT`, `VALKEY_PORT`) bound to `${COMPOSE_HOST_IP:-127.0.0.1}`, matching `POSTGRES_PORT` so parallel worktrees never collide.
   - Every test runs locally and in CI with zero cloud credentials.
3. **Tests:**
   - Cross-tenant isolation (tenant A can never read, overwrite, or delete tenant B's data).
   - Store outage handling (returns `unavailable`, or falls back cleanly for cache).
   - Store-specific limits and invariants (e.g., max size/MIME magic bytes and missing-upload handling for S3; expired-item filtering and key-order pagination for DynamoDB; crash/retry/idempotency/compensation for `orchestration`).
4. **Infrastructure (`infra/aws/standard/` initially):**
   - Encryption at rest and in transit, backup/PITR/versioning aligned with Aurora retention, and environment-aware deletion protection (`prod` protected, `dev` destroyable).
   - Strict least-privilege IAM on the API task role (for example, S3 requires `s3:ListBucket` on the bucket in addition to `files/*` object permissions so missing objects return `NoSuchKey` instead of `AccessDenied`;[^aws-s3-get-object][^issue-435] DynamoDB grants only `GetItem`/`PutItem`/`DeleteItem`/`Query` on the module table plus a free VPC Gateway Endpoint[^issue-436]).
5. **Module documentation (`docs/modules/<id>.md`):**
   - When to use the module vs. when PostgreSQL 18 is sufficient.
   - Tenant isolation model and consistency boundary (explicitly calling out lack of cross-store transactions with PostgreSQL).
   - Lowest expected monthly cost in Tokyo (`ap-northeast-1`), clearly flagging any fixed minimum cost.

### 2.5 Template Repository Verification Strategy (Anti-Rot CI)

Because unselected modules are not part of the default build, CI must exercise them explicitly:

- Run a dedicated CI job (in `Scripts CI` or a `Modules CI` workflow triggered on `modules/**`, `scripts/add.ts`, `scripts/init.ts`, and anchor-bearing files) that:
  1. Validates every `modules/*/module.json` schema and checks that all referenced anchors exist in a freshly generated Standard project, not only in this repository (see 2.3).
  2. Initializes a temporary Standard project (for the module's supported cloud), installs the module via **`--with=<id>`**, and asserts zero residual files from unselected modules.
  3. Initializes a separate temporary Standard project, installs the module via post-scaffold **`add <id>`**, re-runs **`add <id>`** to verify zero diff (idempotency), and removes one anchor to verify non-guessing manual fallback output.
  4. Runs the printed regeneration commands, then `cargo fmt --all --check`, `cargo clippy --all-targets -- -D warnings`, module integration tests (against the local substitute container), the license notice and TypeScript stub checks, web checks when the module ships UI/CSP hooks, and `cdk` lint/check/test for AWS modules.

The framework PR (`#434`) covers steps 1 to 3 with test modules (`bun run test:modules` in `Scripts CI`). Real-module checks, including step 4, run in `.github/workflows/optional-modules-ci.yml` (`Optional Modules CI`, introduced with `#439`).

---

## 3. Phased Module Roadmap & Cloud Scope

| Order | Issue | Module ID | Store / Pattern | Cloud Scope | Lowest Monthly Cost (Tokyo) | Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **0** | [#434](https://github.com/theta-mynd/agent-ready-app-template/issues/434) | *(framework)* | `modules/`, anchors, `scripts/add.ts`, `--with`, `.arat.json`, CI verifier | Framework (all Standard clouds) | `$0` | Implemented |
| **1 (Pilot 1)** | [#439](https://github.com/theta-mynd/agent-ready-app-template/issues/439) | `orchestration` | Idempotent cross-domain saga in PostgreSQL 18 (`FORCE RLS`, 2 tables)[^issue-439] | Cloud-agnostic (`gcp`, `aws`, `azure`) | `$0` fixed (existing PG) | Implemented |
| **2 (Pilot 2)** | [#435](https://github.com/theta-mynd/agent-ready-app-template/issues/435) | `files` | Amazon S3 presigned `PUT` (checksum + `If-None-Match`), `app.files` FK, daily GC, local `versity/versitygw`[^issue-435] | `aws` initially | `$0` fixed (`~$0.025/GB-mo` + requests) | Implemented |
| **3** | [#436](https://github.com/theta-mynd/agent-ready-app-template/issues/436) | `kvs` | Amazon DynamoDB on-demand (tenant+kind PK, TTL + read-time expiry filter, strong reads), local `amazon/dynamodb-local`[^issue-436] | `aws` initially | `$0` fixed (`~$0.72/M` W, `~$0.14/M` R) | Implemented |
| **4 (Later)** | [#438](https://github.com/theta-mynd/agent-ready-app-template/issues/438) | `cache` | ElastiCache Serverless for Valkey (cluster mode, `SET ... IFEQ` marker against stale writes after `forget`, IAM auth)[^issue-438] | `aws` initially | **`~$7/mo` fixed min** (100 MB floor) | Implemented |
| **Not planned** | [#437](https://github.com/theta-mynd/agent-ready-app-template/issues/437) | *(none)* | Aurora DSQL alongside Aurora PostgreSQL 18 (`40001` retry, no RLS, separate migrations)[^issue-437] | `aws` | `$0` fixed (free tier + DPU usage) | Not planned |

> **Cloud scope note:** Per Issue `#434`, cloud-specific infrastructure modules start with AWS Standard (`infra/aws/standard/`). Because `module.json` declares `supportedClouds` explicitly, GCP (e.g., GCS / Firestore / Memorystore) and Azure (e.g., Blob Storage / Cosmos DB / Managed Redis) implementations can be added later under the same module IDs without changing the CLI contract.

---

## 4. Alternatives Considered

### 4.1 Always bundling every store behind feature flags or environment toggles
- **Rejected:** Violates the zero-trace requirement. Unselected stores would still add Cargo/npm dependencies, Docker Compose services, CI container startup time, CDK constructs, IAM statements, and documentation noise to PostgreSQL-only projects.

### 4.2 Publishing optional modules as standalone crates or npm packages only
- **Rejected:** A library crate alone cannot cleanly provision `compose.yaml` services, SQL migrations, Protobuf definitions, GitHub Actions service containers, CSP headers, or AWS CDK constructs/IAM policies.

### 4.3 Heuristic or AST-based automatic code rewriting without anchors
- **Rejected:** Brittle on downstream repositories that have renamed symbols, split routers, or reformatted files. Explicit comment anchors paired with a deterministic, non-guessing manual fallback work reliably for both humans and coding agents.

### 4.4 Adding Aurora DSQL alongside Aurora PostgreSQL 18 (`#437`)
- **Not planned:** Re-evaluated after `#434`, `#439`, `#435`, `#436`, and `#438` shipped:
  - **Covered by existing Standard options:** Aurora PostgreSQL 18 already serves read-heavy master/reference tables with `FORCE RLS`, foreign keys, atomic transactions, `sqlx::migrate!`, and optional `prod` read replicas. Where latency warrants offloading reads, `cache` (Valkey 9) accelerates PostgreSQL tables without splitting SQL state, and `kvs` (DynamoDB + free Gateway VPC Endpoint) handles `$0`-fixed simple key lookups.
  - **Structural mismatch with Standard's guardrails:** Aurora DSQL lacks PostgreSQL RLS (reducing database-enforced tenant isolation to static SQL source checks that miss dynamic queries, CTEs, joins, and subqueries) and has no official local emulator (PostgreSQL 18 cannot validate DSQL transaction limits, `OC000`/`OC001` OCC conflicts, `CREATE INDEX ASYNC`, or `AWS IAM GRANT` role mapping in CI).
  - **Extra cost and toolchain friction:** Unlike S3 and DynamoDB, DSQL has no free Gateway VPC Endpoint—private ECS tasks require NAT Gateway egress or a paid VPC Interface Endpoint (`~$10/month/AZ`). It also adds a second migration/IAM-grant pipeline, and the official `aurora-dsql-sqlx-connector` crate unconditionally enables `sqlx/tls-rustls-aws-lc-rs` and default `aws-config` features (`aws-lc-sys`), breaking `apps/api/Dockerfile` cross-compilation.
  - **Guidance:** Keep read-heavy master tables in Aurora PostgreSQL 18 (adding `cache` or read replicas only after measuring), use `kvs` for `$0`-fixed key lookups, or choose **AWS Light** ([ADR-0003](./0003-aws-light-architecture.md)) when Aurora DSQL is the primary database.

---

## 5. Consequences and Open Points

- **Benefits:**
  - PostgreSQL-only Standard projects remain lean with zero extra dependencies, containers, or cloud cost.
  - Security-sensitive multi-tenant patterns (S3 key prefixing + `ListBucket`, DynamoDB tenant PK + read-time expiry checks, idempotent cross-domain orchestration) are built, reviewed, and tested once in the template.
  - Both greenfield (`--with=...`) and brownfield (`add <module>`) adoption share one catalog and one installer.
  - Anti-rot CI catches anchor drift and broken module builds before release.
- **Trade-offs:**
  - Standard template files (the list in 2.3) and the strings in `scripts/init.ts` must carry small, well-commented anchor markers.
  - Projects from `v0.12.2` or earlier cannot use the current modules, only those of that version (2.2).
  - Running per-module CI verification increases CI minutes when `modules/**` or anchor files change (mitigated by path filters).
- **Open points to finalize in the PRs of the modules:**
  - *(Settled in `#439`)* On scale-to-zero environments (GCP Cloud Run Standard and Azure `dev`), unfinished `orchestration` work is always guaranteed to resume on the next request with the same `request_id` at `$0` extra cost; instances that get CPU between requests also run the periodic recovery worker (`ORCHESTRATION_RECOVERY_INTERVAL_SECS`, default `30`). Projects that need recovery without a repeated request on GCP set `min_instance_count = 1` and `cpu_idle = false` (a minimum instance alone gets no CPU between requests[^cloud-run-billing]) or add a scheduled trigger.
  - *(Settled in `#439`)* Cross-tenant recovery scans use a minimal `SECURITY DEFINER` function (`app.list_unfinished_orchestration_tenants`) that returns only distinct `tenant_id` values with expired leases; all row reads and writes execute strictly per tenant under `FORCE RLS`. The same pattern applies to `files` (`#435`) daily cleanup.
  - *(Settled in `#435`)* `files` ships a reusable Svelte 5 file upload component (`apps/web/src/lib/components/file-field.svelte`), client SHA-256/upload helper (`apps/web/src/lib/files/upload.ts`), CSP origin helper (`apps/web/src/lib/server/standard/files-origin.ts`), and AWS CDK `FilesBucket` construct (`infra/aws/standard/lib/constructs/files-bucket.ts`).
  - *(Settled in `#436`)* `kvs` ships a pure `rustls-ring` DynamoDB store (`apps/api/src/kvs/`, using `dedupeTomlKeys` on `Cargo.toml` anchor patches so AWS modules `files` and `kvs` share `aws-config` / `aws-smithy-*` without duplicate TOML keys), `\x1F`-delimited sortable composite keys, exact millisecond read-time expiry filtering alongside DynamoDB TTL, conditional writes for requests that meet at one key (`put_new`, `update`, and a `delete` that tells whether it removed a live item), cursor safety (`k` and the requested key range checked, and `pk` always rebuilt from caller `tenant_id`), local `amazon/dynamodb-local:3.3.2`, free DynamoDB Gateway VPC Endpoint, and AWS CDK `KvsTable` (`infra/aws/standard/lib/constructs/kvs-table.ts`).
  - *(Settled in `#438`)* `cache` ships a lazy Valkey 9 cluster-mode client (`apps/api/src/cache/`, `redis` v1 with `rustls`/`ring` + `webpki-roots` and `aws-sigv4` RustCrypto — zero `aws-lc-sys`), marker-based stale-write prevention (`SET ... NX GET PX 10000` + `SET ... IFEQ ... PX <keep>`), graceful fallback on outages/timeouts/oversized payloads/schema mismatches with reconnect cooldown, connections opened in the background, `forget` retried in the background until Valkey confirms the `DEL` (the calling task stops reading the key at once), streaming IAM SigV4 token refresh (15-min token TTL, 10-min refresh), single-node cluster `valkey/valkey:9-alpine`, and AWS CDK `ValkeyCache` (`infra/aws/standard/lib/constructs/valkey-cache.ts`) with TLS, IAM-only user, storage/ECPU caps, TCP `6379-6380` ingress strictly from the API SG, and deletion with the stack in every environment (recomputable data must not keep billing). Adds `api-accepted-licenses` (`apps/api/about.toml`, for `BSL-1.0` via `redis`/`xxhash-rust`), `ci-api-setup`, `ci-e2e-setup`, and `cdk-service-connections` anchors.
  - Live AWS verification of S3 CORS + `If-None-Match` + `x-amz-checksum-sha256` + `ListBucket` behavior (`#435`), DynamoDB PITR + VPC Gateway Endpoint (`#436`), and ElastiCache Serverless Valkey 9 TLS + IAM token refresh (`#438`).
  - *(Settled in `#437`)* Aurora DSQL alongside Aurora PostgreSQL 18 was evaluated after `#434`–`#439` and closed as not planned (see §4.4).

[^issue-434]: Issue #434: Optional modules for the Standard variant that can be added at scaffold time or later — https://github.com/theta-mynd/agent-ready-app-template/issues/434
[^issue-439]: Issue #439: apps/api: idempotent orchestration for updates that span several domain APIs — https://github.com/theta-mynd/agent-ready-app-template/issues/439
[^issue-435]: Issue #435: Optional module: files in S3 (Standard on AWS) — https://github.com/theta-mynd/agent-ready-app-template/issues/435
[^issue-436]: Issue #436: Optional module: items found by their key in DynamoDB (Standard on AWS) — https://github.com/theta-mynd/agent-ready-app-template/issues/436
[^issue-438]: Issue #438: Optional module: a cache in ElastiCache for Valkey (Standard on AWS) — https://github.com/theta-mynd/agent-ready-app-template/issues/438
[^issue-437]: Issue #437: Optional module: Aurora DSQL for simple tables, next to Aurora PostgreSQL (Standard on AWS) — https://github.com/theta-mynd/agent-ready-app-template/issues/437
[^aws-s3-get-object]: GetObject - Amazon S3 API Reference — https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html
[^cloud-run-billing]: Billing settings for services - Cloud Run — https://docs.cloud.google.com/run/docs/configuring/billing-settings
