> Language: **English** | [日本語](../ja/architecture/README.md)

# Architecture Diagrams

This directory stores architecture diagrams (`.drawio` / `.drawio.svg`) organized by cloud provider (`gcp/`, `aws/`, and `azure/`) and standalone local desktop (`desktop-local/`).
Architecture Decision Records (ADRs) are maintained in [../adr/index.md](../adr/index.md) using the Open Knowledge Format (OKF) v0.3 bundle format.
For the MCP servers, agent skills/plugins, and `draw.io` CLI setup used to design and update these GCP, AWS, and Azure architectures, see [Architecture Design & Diagramming Tooling](./TOOLING.md).

## Google Cloud (`gcp/`)

### Light Architecture

![Light Architecture (GCP)](./gcp/light-architecture.drawio.svg)

- **Editable Diagram:** [gcp/light-architecture.drawio](./gcp/light-architecture.drawio)
- **ADR (OKF v0.3):** [ADR-0001: Light Architecture Design](../adr/0001-light-architecture.md) | [ADR-0008: Unified Native Shell Architecture](../adr/0008-unified-native-shell-architecture.md)
- **Summary:** `<$10/month`, Cloud Run v2 (`min_instance_count = 0`, `asia-northeast1`), single-container Svelte 5 + SvelteKit 3 (`adapter-bun`, distroless, `shadcn-svelte` `sidebar-07` / `login-03`), `better-auth` Stateless Cookie + Google OAuth only (with env-based Allowlist & E2E toggle), Cloud Firestore Standard (Always Free tier), and unified Tauri v2 desktop & mobile shell (`apps/native`, OS browser + Deep Link OAuth).

### Standard Architecture (Roadmap in Progress)

![Standard Architecture (GCP)](./gcp/standard-architecture.drawio.svg)

- **Editable Diagram:** [gcp/standard-architecture.drawio](./gcp/standard-architecture.drawio)
- **Roadmap Tracking:** [Issue #2](https://github.com/theta-mynd/agent-ready-app-template/issues/2) (sub-issues #30–#38)
- **Summary:** `~$12–$20/month`, Cloud Run v2 (`min_instance_count = 0`, `asia-northeast1`) with **Direct VPC Egress (`$0` compute & intra-region transfer)**, two services (`apps/web` SvelteKit BFF public HTTPS + `apps/api` Rust Connect RPC / Axum / `sqlx` on **`INGRESS_TRAFFIC_INTERNAL_ONLY`** with Cloud Run IAM `roles/run.invoker`), **Better Auth PostgreSQL DB sessions** (`auth` schema / `auth_user`, HttpOnly Cookie with immediate revocation), **Cloud SQL for PostgreSQL** (Enterprise `db-f1-micro` Zonal, **Private IP only** via Private Services Access), tenant-scoped **PostgreSQL `ENABLE & FORCE ROW LEVEL SECURITY`** (`app_user` `NOBYPASSRLS`, verified against `tenant_memberships` via signed `x-app-user-token`), and a Cloud Run Job for `sqlx` migrations.

## AWS (`aws/` — Architecture Designed, Implementation Tracked in [#54](https://github.com/theta-mynd/agent-ready-app-template/issues/54))

### Light Architecture

![Light Architecture (AWS)](./aws/light-architecture.drawio.svg)

- **Editable Diagram:** [aws/light-architecture.drawio](./aws/light-architecture.drawio)
- **ADR (OKF v0.3):** [ADR-0003: Light Architecture Design (AWS)](../adr/0003-aws-light-architecture.md)
- **Summary:** `<$10/month` (`~$0.80–$1.40` idle, `~$1–$6` light), `ap-northeast-1`, zero VPC/NAT/ALB, **Amazon CloudFront** + **CloudFront Functions** + **OAC (`always-amz-auth`, no Lambda@Edge)** (default Pay-as-you-go WAF off, optional Flat-Rate Free `$0` with WAF or Pay-as-you-go WAF), **AWS Lambda Web Functions** (`nodejs26.x` ARM64, SvelteKit `adapter-node` zip, scale-to-zero), **Better Auth Stateless JWE Cookie** + **Amazon Cognito Managed Login** (Essentials, MFA required: TOTP + Passkey; `/login` dynamically toggles Cognito and/or Google OAuth), **Amazon Aurora DSQL** (Always Free 100k DPU + 1 GB, passwordless IAM auth, app data only), Secrets Manager, and `infra/aws/light/` AWS CDK.

### Standard Architecture

![Standard Architecture (AWS)](./aws/standard-architecture.drawio.svg)

- **Editable Diagram:** [aws/standard-architecture.drawio](./aws/standard-architecture.drawio)
- **ADR (OKF v0.3):** [ADR-0004: Standard Architecture Design (AWS)](../adr/0004-aws-standard-architecture.md)
- **Summary:** AWS Well-Architected baseline (`~$85–$95/month` `dev` / `~$300+/month` `prod` 2-AZ HA, prioritizing AWS best practices over minimum cost), **CloudFront** + **AWS WAF (`us-east-1`)** + **VPC Origin** -> **Internal ALB** (zero Public IP) -> **ECS Fargate ARM64** (`apps/web` SvelteKit `adapter-bun` BFF -> **ECS Service Connect** `$0` -> internal `apps/api` Rust Connect RPC / Axum / `sqlx` + one-off `db-bootstrap`/`api-migrate` tasks), **Better Auth PostgreSQL DB sessions** + **Amazon Cognito Managed Login** (with env-toggled Google OAuth), **Amazon Aurora PostgreSQL 18 Serverless v2** (`PRIVATE_ISOLATED`, `minAcu: 0` dev / `0.5` prod, `rds.force_ssl=1`, 4-layer defense & `FORCE ROW LEVEL SECURITY`), and `infra/aws/standard/` AWS CDK.

## Azure (`azure/` — Architecture Designed, Implementation Tracked in [#55](https://github.com/theta-mynd/agent-ready-app-template/issues/55))

### Light Architecture

![Light Architecture (Azure)](./azure/light-architecture.drawio.svg)

- **Editable Diagram:** [azure/light-architecture.drawio](./azure/light-architecture.drawio)
- **ADR (OKF v0.3):** [ADR-0005: Light Architecture Design (Azure)](../adr/0005-azure-light-architecture.md)
- **Summary:** `<$10/month` (`~$5.00` idle with ACR Basic, `~$5.10–$7.00` light), `japaneast`, zero VNet/NAT/LB/Front Door, **Azure Container Apps** (Workload Profiles v2 Consumption profile, `minReplicas: 0`, `linux/amd64`, `oven/bun:distroless`, built-in managed HTTPS ingress), **Better Auth Stateless JWE Cookie** + env-toggled **Microsoft Entra ID (Workforce)** and/or **Google OAuth 2.0**, **Azure Cosmos DB for NoSQL (Serverless)** (`$0` idle, `disableLocalAuth: true`, Entra ID data-plane RBAC), **Azure Key Vault** (Standard, RBAC + Purge Protection), **ACR Basic** (UAMI `AcrPull`), Log Analytics + Consumption Budget, and `infra/azure/light/` Azure Bicep + AVM.

### Standard Architecture

![Standard Architecture (Azure)](./azure/standard-architecture.drawio.svg)

- **Editable Diagram:** [azure/standard-architecture.drawio](./azure/standard-architecture.drawio)
- **ADR (OKF v0.3):** [ADR-0006: Standard Architecture Design (Azure)](../adr/0006-azure-standard-architecture.md)
- **Summary:** VNet-injected **Azure Container Apps** (`japaneast` default; `japanwest` Burstable `Basv2` dev cost option documented): `web` (`apps/web` `adapter-bun` BFF, external HTTPS by default or optional `prod` **Application Gateway WAF_v2**) -> built-in Envoy internal service discovery (`http://api`, `$0`) -> internal-only `api` (`apps/api` Rust Connect RPC / Axum / `sqlx`, `external: false`) + manual-trigger **Container Apps Jobs** (`db-bootstrap`, `api-migrate`), **Better Auth PostgreSQL DB sessions** + **Microsoft Entra ID (Workforce)** / Google OAuth 2.0, Private VNet-integrated **Azure Database for PostgreSQL 18 Flexible Server** (zero Public IP, TLS 1.3 `sslmode=verify-full`, `SCRAM-SHA-256` + Key Vault UAMI secret refs, 4-layer defense & `FORCE ROW LEVEL SECURITY`, plus Option B passwordless Entra Managed Identity downstream blueprint), and `infra/azure/standard/` Azure Bicep + AVM.

## Standalone Local Desktop (`desktop-local/`)

### Cloud-Free Single-Binary Desktop Architecture

![Standalone Local Desktop Architecture](./desktop-local/desktop-local-architecture.drawio.svg)

- **Editable Diagram:** [desktop-local/desktop-local-architecture.drawio](./desktop-local/desktop-local-architecture.drawio)
- **ADR (OKF v0.3):** [ADR-0007: Standalone Local Desktop Architecture](../adr/0007-desktop-local-architecture.md)
- **Summary:** `$0` cloud cost, single native **Tauri v2** binary (`apps/desktop-local/`, zero sidecars, zero localhost HTTP ports in release) embedding a **Svelte 5 + SvelteKit 3** static SPA (`@sveltejs/adapter-static`, `shadcn-svelte` `sidebar-07` / `login-03`, Paraglide EN/JA, CSP-safe `mode-watcher` with `disableHeadScriptInjection` + `static/theme-init.js`), strict `script-src 'self'` and external-origin-free `connect-src`, a single Biome-enforced IPC boundary (`src/lib/ipc/client.ts` with dev/test `MockDesktopLocalClient` and shared Rust ↔ TS fixtures), Rust in-memory `AuthState` (Argon2id + throttling, debug-only `dev_seed` vs. release First-Time Setup), swappable Repository traits over bundled **SQLite** (`rusqlite`, WAL, `app_local_data_dir()/app.db` isolated from debug `dev/app.db`, set-difference migrations + unknown-version refusal), async `tauri-plugin-dialog` JSON Export/Import (`1 MiB` bounded read, zero WebView `fs:` grants), and a swappable `PetApiClient` (`reqwest` `rustls-tls-native-roots`) sample targeting a local multi-arch Petstore container (`127.0.0.1:18080`, `bun run petstore:up`) by default with opt-in HTTPS / intranet REST API override.
