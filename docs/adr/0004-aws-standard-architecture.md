---
type: ADR
title: "ADR-0004: Standard Architecture Design (AWS / ECS Fargate + Service Connect + Rust Connect RPC API + Aurora PostgreSQL RLS)"
description: "Defines the Standard architecture on AWS (ap-northeast-1) using CloudFront + VPC Origin + Internal ALB, ECS Fargate ARM64 (SvelteKit adapter-bun BFF + internal Rust Connect RPC/Axum/sqlx API via ECS Service Connect + one-off migration tasks), Better Auth PostgreSQL DB sessions + Amazon Cognito Managed Login (with env-toggled Google OAuth), Aurora PostgreSQL 18 Serverless v2 with 4-layer security & FORCE RLS, and AWS CDK."
tags:
  - architecture
  - aws
  - cloudfront
  - vpc-origin
  - ecs
  - fargate
  - service-connect
  - aurora
  - postgresql
  - rls
  - cognito
  - rust
  - connect-rpc
  - sveltekit
  - better-auth
  - tauri
  - cdk
status: stable
x-adr-id: "ADR-0004"
x-adr-status: "accepted"
x-adr-deciders:
  - "human:theta"
generated:
  by: "claude-code/claude-opus-5-6"
  at: "2027-01-02T17:10:00+09:00"
verified:
  - by: "human:theta"
    at: "2026-11-29T20:41:00+09:00"
stale_after: "2027-05-29T00:00:00Z"
sources:
  - id: cloudfront-vpc-origins
    resource: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html
    title: "Amazon CloudFront VPC Origins"
    author: "team:aws-docs"
  - id: cloudfront-flat-rate
    resource: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/flat-rate-pricing-plan.html
    title: "Amazon CloudFront Flat-Rate Pricing Plans"
    author: "team:aws-docs"
  - id: ecs-service-connect
    resource: https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service-connect.html
    title: "Amazon ECS Service Connect Overview & Pricing"
    author: "team:aws-docs"
  - id: ecs-pricing
    resource: https://aws.amazon.com/ecs/pricing/
    title: "Amazon ECS & AWS Fargate Pricing"
    author: "team:aws-docs"
  - id: aurora-serverless-v2-zero
    resource: https://aws.amazon.com/blogs/database/introducing-scaling-to-0-capacity-with-amazon-aurora-serverless-v2/
    title: "Scaling to 0 Capacity (Auto-Pause) with Amazon Aurora Serverless v2"
    author: "team:aws-docs"
  - id: aurora-pricing
    resource: https://aws.amazon.com/rds/aurora/pricing/
    title: "Amazon Aurora Pricing"
    author: "team:aws-docs"
  - id: aws-waf-pricing
    resource: https://aws.amazon.com/waf/pricing/
    title: "AWS WAF Pricing"
    author: "team:aws-docs"
  - id: aws-waf-body-inspection
    resource: https://docs.aws.amazon.com/waf/latest/developerguide/web-acl-setting-body-inspection-limit.html
    title: "Considerations for Managing Body Inspection in AWS WAF"
    author: "team:aws-docs"
  - id: better-auth-postgres
    resource: https://www.better-auth.com/docs/adapters/postgresql
    title: "Better Auth PostgreSQL Database Adapter"
    author: "team:better-auth"
  - id: connect-rpc
    resource: https://connectrpc.com/docs/introduction
    title: "Connect RPC Protocol & Documentation"
    author: "team:bufbuild"
  - id: postgres-rls
    resource: https://www.postgresql.org/docs/current/ddl-rowsecurity.html
    title: "PostgreSQL Row Security Policies (RLS)"
    author: "team:postgresql-docs"
  - id: roadmap-aws-issue
    resource: https://github.com/theta-mynd/agent-ready-app-template/issues/54
    title: "Roadmap: Add AWS architecture support (Light & Standard with AWS CDK)"
    author: "human:theta"
  - id: okf-spec-v03
    resource: https://github.com/open-knowledge-format/open-knowledge-format
    title: "Open Knowledge Format (OKF) v0.3 Specification"
    author: "team:open-knowledge-format"
---

> Language: **English** | [日本語](../ja/adr/0004-aws-standard-architecture.md)

# ADR-0004: Standard Architecture Design (AWS / ECS Fargate + Service Connect + Rust Connect RPC API + Aurora PostgreSQL RLS)

- **Diagram:** [aws/standard-architecture.drawio.svg](../architecture/aws/standard-architecture.drawio.svg) (editable source: [aws/standard-architecture.drawio](../architecture/aws/standard-architecture.drawio))
- **Related ADRs:** [ADR-0002: Standard Architecture Design (GCP)](./0002-standard-architecture.md) | [ADR-0003: Light Architecture Design (AWS)](./0003-aws-light-architecture.md)
- **Roadmap & Implementation Tracking:** [Issue #54](https://github.com/theta-mynd/agent-ready-app-template/issues/54) | [infra/aws/](../../infra/aws/) | [compose.yaml](../../compose.yaml)

---

## 1. Context and Constraints

[ADR-0003](./0003-aws-light-architecture.md) established the `<$10/month`, scale-to-zero AWS **Light** baseline (CloudFront + Lambda Web Functions + Aurora DSQL + Stateless Cookies). For production multi-tenant SaaS workloads on AWS that require full PostgreSQL 18 relational features, database-enforced tenant Row-Level Security (`FORCE ROW LEVEL SECURITY`), immediate per-device DB session revocation, and a dedicated Rust Connect RPC backend (`apps/api/`), we define the AWS **Standard** architecture following AWS Well-Architected best practices.[^roadmap-aws-issue]

### AWS Light vs. AWS Standard Comparison

| Dimension | AWS Light ([ADR-0003](./0003-aws-light-architecture.md)) | AWS Standard (ADR-0004) |
| :--- | :--- | :--- |
| **Target Monthly Cost (`ap-northeast-1`)** | `<$10/month` (`~$0.80–$1.40` idle, `~$1–$6` light) | `~$85–$95/month` (`dev` cost-minimized) / `~$300+/month` (`prod` 2-AZ HA) |
| **Edge & Ingress** | CloudFront + CF Function + OAC (`always-amz-auth`) -> Lambda Web Function | CloudFront + WAF + CF Function + **VPC Origin** -> **Internal ALB** (no Public IP) |
| **Compute Topology** | 1 Lambda Web Function (`nodejs26.x` ARM64, scale-to-zero) + 1 Event Function (`db-job`) | 2 **ECS Fargate ARM64** services (`apps/web` + internal `apps/api` via **ECS Service Connect**) + one-off Fargate tasks (`db-bootstrap`, `api-migrate`) |
| **Backend Language & RPC** | TypeScript inside SvelteKit BFF (`adapter-node`) | Shared cloud-agnostic `apps/web` (`adapter-bun`) -> **Rust** `apps/api/` (Connect RPC + Axum + `sqlx`) |
| **Database** | Amazon Aurora DSQL (VPC-less, IAM auth, app data only) | **Amazon Aurora PostgreSQL 18 Serverless v2** (`PRIVATE_ISOLATED` subnet, `minAcu: 0` dev / `0.5` prod) |
| **Auth & Sessions** | Better Auth Stateless JWE Cookie + Cognito Managed Login (+ optional Google OAuth) | Better Auth **PostgreSQL DB sessions** (`auth` schema, instant per-device revoke) + **Cognito Managed Login** (+ optional Google OAuth) |
| **Multi-Tenant Isolation** | Application-scoped queries in DSQL | 4-layer defense in depth ending in PostgreSQL **`FORCE ROW LEVEL SECURITY`** (`app_user` `NOBYPASSRLS`) |

### Key Constraints

1. **AWS Well-Architected network isolation:** Neither the ALB, ECS tasks (`apps/web`, `apps/api`), nor Aurora PostgreSQL may have Public IP addresses. Inbound internet traffic enters exclusively through **CloudFront -> VPC Origin -> Internal ALB**.[^cloudfront-vpc-origins]
2. **Cloud-agnostic application core:** Reuse the exact `apps/web -> BFF -> apps/api (Rust Connect RPC) -> PostgreSQL 18 RLS` application stack from [ADR-0002](./0002-standard-architecture.md) with zero business-logic forks between GCP and AWS.
3. **AWS Well-Architected best practices over minimum cost:** In the AWS Standard variant, **AWS Well-Architected best practices (Private Subnets + NAT Gateway + VPC Origin + Internal ALB + Aurora Serverless v2) take precedence over minimizing fixed monthly cost**. Unlike GCP Cloud Run (scale-to-zero + `$0` Direct VPC Egress, `~$12–$20/mo`), AWS Standard incurs predictable hourly charges (`~$85–$95/mo` in `dev`); this trade-off is documented explicitly along with dev stop/teardown procedures, while `<$10/month` workloads should choose AWS Light ([ADR-0003](./0003-aws-light-architecture.md)).
4. **Public template safety & symmetric IaC:** Zero secrets in Git or container images; keyless GitHub Actions OIDC; independent CDK project under `infra/aws/standard/` matching `infra/gcp/standard/` for `bun run init --cloud=aws --variant=standard`.

---

## 2. Decisions

| Layer | Technology / Service | Rationale |
| :--- | :--- | :--- |
| **Edge, WAF & Headers** | **Amazon CloudFront** + **AWS WAF (`us-east-1`)** + **CloudFront Functions (`cloudfront-js-2.0`)** + managed `SecurityHeadersPolicy` | WAF evaluates real viewer IPs at the edge with `cookie` and `authorization` header redaction (`DataProtectionConfig` + `RedactedFields`). `AWSManagedRulesCommonRuleSet`'s `SizeRestrictions_BODY` (8 KB) is overridden to `Count` and replaced by a configurable `MaxRequestBodySize` rule (`waf.maxBodyBytes`, default **16 KB** = CloudFront WAF's free inspection ceiling; up to 64 KB via `AssociationConfig` at extra cost with pay-as-you-go pricing, since Flat-Rate `Free` / `Pro` cap body inspection at 16 KB, or `none` to enforce higher limits in the app).[^aws-waf-body-inspection][^cloudfront-flat-rate] Upload larger files directly to object storage (e.g., S3 presigned URLs). CloudFront Functions inject `x-client-ip`, `x-viewer-host`, and `x-viewer-proto` (overwriting viewer headers) for SvelteKit CSRF checks and rate limiting. Supports Pay-as-you-go or CloudFront Flat-Rate Pricing Plans (`Free` / `Pro`).[^cloudfront-flat-rate] |
| **Private Ingress** | **CloudFront VPC Origin** -> **Internal ALB** (`PRIVATE_WITH_EGRESS` subnet, zero Public IP) | CloudFront VPC Origins support ALB, NLB, and EC2 (not ECS tasks directly), so an internal ALB bridges CloudFront to `apps/web`.[^cloudfront-vpc-origins] ALB SG accepts only the regional CloudFront managed prefix list (`pl-58a04531` in `ap-northeast-1`), tightened post-deploy to `CloudFront-VPCOrigins-Service-SG`. Uses `origin.<domain>` ACM HTTPS (TLS 1.3) in `prod` and VPC-internal HTTP in domainless `dev`. |
| **Networking (`NetworkStack`)** | **3-tier VPC** across 2 AZs (`public`: NAT Gateway only + IGW; `app`: `PRIVATE_WITH_EGRESS`; `db`: `PRIVATE_ISOLATED`) + **S3 Gateway Endpoint (`$0`)** + VPC Flow Logs | IGW is required by CloudFront VPC Origins (not used for public ingress). NAT Gateway provides outbound access to Cognito/Google OAuth, ECR, Secrets Manager, and CloudWatch Logs while avoiding costly multi-AZ Interface VPC Endpoints; the free S3 Gateway Endpoint keeps ECR image layer downloads off NAT. **Tokyo AZ note:** exclude AZ ID `apne1-az3` (unsupported by CloudFront VPC Origins). |
| **Compute (`apps/web`, `apps/api`)** | **ECS Fargate (ARM64 / Graviton)** with `readonlyRootFilesystem: true`, `ContainerInsights.ENHANCED`, and deployment circuit breaker with rollback | Runs the exact `apps/web` (`adapter-bun`, port `3000`) and `apps/api` (Rust distroless, port `8080`) container images with strong Graviton price-performance and zero host OS patching.[^ecs-pricing] |
| **Service-to-Service Mesh** | **Amazon ECS Service Connect** (`http://api:8080` in `<prefix>.internal` HTTP namespace) | Provides built-in service discovery, client-side load balancing, retries, and telemetry at **`$0` additional cost** (Cloud Map included free).[^ecs-service-connect] `apps/api` is never attached to the ALB and accepts port `8080` exclusively from the `apps/web` Security Group. |
| **DB Bootstrap & Migrations** | One-off **ECS Fargate tasks (`run-task`)**: `db-bootstrap` and `api-migrate` | Decouples DDL from request-serving tasks; executed sequentially by the deploy workflow before rolling out new `apps/web` / `apps/api` task revisions. |
| **Authentication** | **Better Auth (PostgreSQL DB sessions)** in `auth` schema (`auth_user`) + **Amazon Cognito Managed Login v2** (Essentials, MFA required: TOTP + Passkey) + optional **Google OAuth 2.0** | Enables immediate per-device logout and revocation via `auth.session`.[^better-auth-postgres] `/login` dynamically renders Cognito and/or Google OAuth buttons based on configured environment variables. User Pool lives in a dedicated `AuthStack` so service redeploys never delete users. |
| **Database (`DataStack`)** | **Amazon Aurora PostgreSQL 18 Serverless v2** (`PRIVATE_ISOLATED` subnet, `storageEncrypted: true`, `rds.force_ssl = 1`) | Full PostgreSQL 18 with native `FORCE ROW LEVEL SECURITY`. `dev` sets `minAcu: 0` (auto-pause after 300s idle -> `$0` compute while idle, `~15s` wake-up) / `maxAcu: 2` / 0 readers; `prod` sets `minAcu: 0.5` / `maxAcu: 8` / 1 reader (Multi-AZ) / deletion protection.[^aurora-serverless-v2-zero][^aurora-pricing] Both `apps/web` and `apps/api` enforce `sslmode=verify-full` with the pinned `rds-global-bundle.pem` CA bundle. |
| **Container Registry & Secrets** | **Amazon ECR** (`IMMUTABLE` SHA tags, scan-on-push, keep 30 images) + **AWS Secrets Manager** (ECS `secrets` injection) | Secrets (`db/master`, `db/migrator`, `db/auth_user`, `db/app_user`, `internal-api-jwt-secret`, `better-auth-secret`, `cognito-client-secret`, optional Google OAuth) are injected by ECS at task start and never appear in images or templates. |
| **Desktop** | **Tauri** (`apps/desktop/` wrapping `apps/web`) | Same as [ADR-0003](./0003-aws-light-architecture.md): OS browser + Deep Link for Google OAuth and Cognito Managed Login (or optional WebView origin allowlist for Cognito). |
| **CI/CD & IaC** | **AWS CDK** (`infra/aws/standard/`, `bun bin/app.ts`) + **`cdk-nag`** + **GitHub Actions OIDC** + **AWS Budgets** | Symmetric with `infra/gcp/standard/` for `bun run init --cloud=aws --variant=standard`; enforces SHA-pinned actions and environment-gated deploys. |

---

## 3. Monthly Cost Estimate and Overrun Risks

### Estimated Monthly Cost (`ap-northeast-1`)

| Service | `dev` (Cost-Minimized) | `prod` (2-AZ HA Baseline) | Notes |
| :--- | :--- | :--- | :--- |
| **CloudFront + CF Functions + WAF** | **$0** (Flat-Rate Free) – **~$8** (Pay-as-you-go WAF) | **$15** (Flat-Rate Pro) – **~$20+** | Pay-as-you-go WAF `~$7.30/mo` from Feb 2027[^aws-waf-pricing][^cloudfront-flat-rate] |
| **Internal ALB** | **~$18–$20 / mo** | **~$20–$25 / mo** | Required by CloudFront VPC Origin (`$0.0243/hr` + LCU) |
| **NAT Gateway** | **~$45 / mo** (1 NAT GW) | **~$90 / mo** (2 NAT GWs, 2 AZs) | S3 Gateway Endpoint (`$0`) offloads ECR image layers |
| **ECS Fargate ARM64 (`web` + `api`)** | **~$18 / mo** (`0.25 vCPU / 512 MiB` × 2 tasks) | **~$70 / mo** (`0.5 vCPU / 1 GiB` × 4 tasks) | ECS Service Connect adds `$0`[^ecs-service-connect] |
| **Aurora PostgreSQL 18 Serverless v2** | **~$1–$5 / mo** (`minAcu: 0`, auto-pause) | **~$100–$120 / mo** (`minAcu: 0.5` × writer + reader) | Single `0.5 ACU` writer without reader is `~$55/mo`[^aurora-pricing] |
| **Secrets Manager / ECR / CloudWatch** | **~$3–$5 / mo** | **~$6–$12 / mo** | Secrets `$0.40/secret/mo`; Flow Logs & Container Insights |
| **Total** | **~$85–$95 / mo** | **~$300+ / mo** | — |

### Key Overrun Risks & Mitigations

- **Always-on VPC/ALB/Fargate fixed costs in `dev`:** Even with Aurora Serverless v2 auto-paused at `0 ACU`, NAT Gateway (`~$45/mo`), Internal ALB (`~$18/mo`), and two minimal Fargate tasks (`~$18/mo`) accrue hourly charges.
  - **Pause compute when idle:** Set ECS services to `desiredCount = 0` (`-c desiredCount=0`) during inactive stretches, or run `cdk destroy` in reverse stack order (`Service -> Auth -> Edge -> Data -> Network`) for disposable verification environments.
- **Aurora Serverless v2 `0 ACU` wake-up latency (`dev`):** Resuming from auto-pause takes `~12–16 seconds`. The template's `apps/web` auth DB pool timeouts (`10s` connect / `5s` statement / `8s` query, `src/lib/server/standard/auth-db.ts`), `apps/api` DB pool acquire timeout (`8s`, `db::ACQUIRE_TIMEOUT` in `src/db.rs` / `server/src/main.rs`), and `apps/web` RPC timeout (`10s` per call within a `15s` budget per backend operation, `src/lib/server/standard/api-client.ts`) are shorter than that, so the first request after 5+ minutes of inactivity can fail while the second succeeds. These limits apply per step, not per request: a session lookup runs at least two auth DB queries before the RPC budget starts, so several slow steps in a row can add up to more than the CloudFront origin response timeout (`30s` by default). Either adjust dev timeouts/retry accordingly (keep the total below that timeout) or raise `minAcu: 0.5` when instant wake-up is required.
- **Avoiding AWS Private CA (`$400/month`):** ECS Service Connect TLS encryption requires AWS Private CA (`$400/month` per CA plus per-certificate fees).[^ecs-service-connect] We deliberately omit Private CA from the template baseline and rely on VPC private subnet + Security Group isolation + Layer 3 signed `x-app-user-token` (HMAC-SHA256) + Layer 4 PostgreSQL RLS.
- **Avoiding redundant Interface VPC Endpoints:** Adding Interface Endpoints for `ecr.api`, `ecr.dkr`, `logs`, `secretsmanager`, and `ecs` across 2 AZs costs more than a single NAT Gateway while still requiring NAT for outbound Cognito / Google OAuth calls. Use NAT Gateway + free S3 Gateway Endpoint.
- **Budget alerts:** Provision AWS Budgets alerting at 50% / 75% / 100% of the environment budget (`$100` dev default).

---

## 4. 4-Layer Security & Tenant RLS Design

Matching [ADR-0002](./0002-standard-architecture.md), the AWS Standard architecture enforces **four independent defense-in-depth layers**:

```text
Browser / Tauri
  │  HTTPS (Better Auth HttpOnly Session Cookie)
  ▼
[CloudFront + AWS WAF (us-east-1) + CloudFront Function]
  │  VPC Origin (Private ENI, Zero Public IP on ALB)
  ▼
[Internal ALB (Private Subnet, SG: CloudFront Prefix List / VPCOrigins-Service-SG)]
  │  HTTP :3000 (VPC-internal)
  ▼
[ECS Fargate ARM64: apps/web (SvelteKit BFF, Private Subnet)]
  │  1. Validates session in Aurora PostgreSQL `auth` schema (`auth_user`)
  │  2. Signs short-lived HMAC-SHA256 JWT (`x-app-user-token`: sub, email, tid)
  │  3. Calls `http://api:8080` via ECS Service Connect ($0)
  ▼
[ECS Fargate ARM64: apps/api (Rust Connect RPC / Axum, Private Subnet, No ALB)]
  │  Layer 1: No Public IP & no ALB target; Private Subnet only
  │  Layer 2: Security Group allows TCP 8080 exclusively from `apps/web` SG (+ optional `x-api-key`)
  │  Layer 3: Verifies `x-app-user-token` HMAC-SHA256 + checks `app.tenant_memberships`
  │  Layer 4: Opens TX -> `SELECT set_config('app.current_tenant_id', $1, true)`
  ▼
[Aurora PostgreSQL 18 Serverless v2 (Isolated Subnet, rds.force_ssl=1)]
  └─ `app` schema accessed as `app_user` (`NOSUPERUSER NOBYPASSRLS`)
     with `ENABLE` & `FORCE ROW LEVEL SECURITY` on all tenant-scoped tables
```

### Layer 1: Network Boundary (Private-Only East-West & Database)

- **Zero Public IPs on workloads:** Internal ALB (`internetFacing: false`), `apps/web` (`assignPublicIp: false`), and `apps/api` (`assignPublicIp: false`) run strictly in `PRIVATE_WITH_EGRESS` subnets; Aurora PostgreSQL runs in `PRIVATE_ISOLATED` subnets with zero outbound route.
- **Tightened Security Groups:**
  - `AlbSecurityGroup`: inbound exclusively from CloudFront Managed Prefix List (`pl-58a04531` in `ap-northeast-1`) or `CloudFront-VPCOrigins-Service-SG`; outbound exclusively to `apps/web` port `3000`.
  - `ApiSecurityGroup`: inbound port `8080` exclusively from `apps/web` Security Group.
  - `DbSecurityGroup`: inbound port `5432` exclusively from `apps/web`, `apps/api`, and `JobSecurityGroup`.

### Layer 2: Service-to-Service Isolation (ECS Service Connect + SG)

- `apps/api` is exposed only inside the private `<prefix>.internal` ECS Service Connect HTTP namespace (`http://api:8080`).
- Because `apps/web` skips the GCP metadata OIDC token helper (`getGcpIdToken`) outside GCP, the same Connect RPC client (`apps/web/src/lib/server/standard/api-client.ts`) works seamlessly over ECS Service Connect with zero cloud-specific branching in domain code. An optional shared `INTERNAL_API_KEY` header can be layered on top when additional service-level authentication is desired alongside the mandatory Layer 3 signed JWT.

### Layer 3: Signed User Assertion & Tenant Membership Verification

Identical to [ADR-0002](./0002-standard-architecture.md): `apps/web` mints a 60-second HMAC-SHA256 JWT (`x-app-user-token` with `sub`, `email`, fail-closed `email_verified`, optional `tid`) using `INTERNAL_API_JWT_SECRET` from Secrets Manager. `apps/api` verifies the signature/expiry, accepts pending email invitations when `email_verified` is `true`, and validates tenant membership against `app.tenant_memberships` before binding the tenant context. Organization tenants (`--create-tenant` via the `api-migrate` task), member/invitation management RPCs, and the `autoCreatePersonalTenant` CDK setting (`AUTO_CREATE_PERSONAL_TENANT`, default `true`) follow [ADR-0002](./0002-standard-architecture.md).

### Layer 4: PostgreSQL Schema, Role & Row-Level Security (RLS) Isolation

Identical to [ADR-0002](./0002-standard-architecture.md), using three least-privilege roles inside Aurora PostgreSQL 18 (plus `dbadmin` master used solely by `db-bootstrap`):

| PostgreSQL Role | Used By | Privileges | RLS Bypass? |
| :--- | :--- | :--- | :--- |
| `dbadmin` (master) | One-off `db-bootstrap` task only | Bootstraps `auth`/`app` schemas & roles (sets SCRAM verifiers; never used at runtime) | Master |
| `migrator` | One-off `api-migrate` task (`sqlx`) | Schema owner / DDL on `app` and `auth` | Owner (never used by runtime services) |
| `auth_user` | `apps/web` (Better Auth) | DML only on `auth.*`; **zero access to `app.*`** | `NOSUPERUSER NOBYPASSRLS` |
| `app_user` | `apps/api` (Rust `sqlx`) | DML only on `app.*`; **zero access to `auth.*`** | `NOSUPERUSER NOBYPASSRLS` |

Every tenant-scoped table enforces `ENABLE` & `FORCE ROW LEVEL SECURITY` with fail-closed policies (`tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid`) and transaction-local `SELECT set_config('app.current_tenant_id', $1, true)` inside every `sqlx` transaction.[^postgres-rls]

---

## 5. Access Control, Multi-Provider Login, E2E Auth, and Local Development

### 5.1 Multi-Provider Login (`/login`) & Cognito Custom Domain Ordering

- **Dynamic `/login` buttons:** Identical to [ADR-0003](./0003-aws-light-architecture.md) — `apps/web` renders **Cognito** and/or **Google OAuth** buttons dynamically from configured environment variables so either provider (or both) can be enabled on AWS or GCP.
- **Cognito Managed Login domain strategy:**
  - Without custom domain (`dev` default): `AuthStack` creates the prefix domain `<prefix>-<account>.auth.<region>.amazoncognito.com`, and `ServiceStack` creates the App Client with callbacks on `https://<distribution>.cloudfront.net` (`/api/auth/callback/cognito`, `/account/passkey`, and `/account/passkey/callback`; no cycle because `appTask` depends on `CognitoAppClient` after `Distribution`).
  - With custom domain (`prod` required so CloudFront -> Internal ALB is end-to-end HTTPS): `EdgeStack` (`us-east-1`) creates both `<domain>` and `auth.<domain>` ACM certificates; `ServiceStack` creates the app Route 53 alias first, then Cognito custom domain `auth.<domain>` (`DependsOn` the parent alias, as required by Cognito), and sequences `appTask` after the `auth.<domain>` alias so new tasks never resolve a missing auth domain.
- **WAF log & sampled request hygiene:** `WebAcl` redacts `cookie` and `authorization` headers in both CloudWatch Logs (`redactedFields`) and sampled requests (`dataProtectionConfig` substituting `REDACTED`).

### 5.2 Restricted User Access & E2E Test Auth

- **Allowlist:** Retains `AUTH_ACCESS_MODE` (`allowlist` default | `open`), `ALLOWED_EMAILS`, and `ALLOWED_DOMAINS` uniformly across Cognito and Google OAuth.
- **E2E Password Login:** `ENABLE_E2E_PASSWORD_AUTH="false"` is enforced in `prod` by a CDK Aspect (`PasswordLoginGuard`) and unit tests. In `dev`/CI E2E runs (`true`), Better Auth enables `emailAndPassword` against PostgreSQL `auth` schema to exercise real DB sessions, Connect RPC calls, and RLS end to end.

### 5.3 Local Development

Fully shared with [ADR-0002](./0002-standard-architecture.md): `docker compose --profile standard up -d` starts PostgreSQL 18 with `docker/postgres/initdb.d/` creating `auth`/`app` schemas and `auth_user`/`app_user`/`migrator` roles. Running `apps/web` (`ARCHITECTURE_VARIANT=standard`) against local `apps/api` exercises identical Better Auth DB sessions, `x-app-user-token` signing, Connect RPC, and `FORCE ROW LEVEL SECURITY`.

---

## 6. AWS CDK Layout (`infra/aws/standard/`)

Symmetric with [infra/gcp/standard/](../../infra/gcp/standard/) so `bun run init --cloud=aws --variant=standard` promotes `infra/aws/standard/` directly into `infra/` in alignment with OKF v0.3 governance:[^okf-spec-v03]

- `bin/app.ts` / `cdk.json` — TypeScript CDK entry run with `bun bin/app.ts` (`@aws-cdk/core:defaultCrossStackReferences: "weak"`).
- `lib/config.ts` — `dev` / `prod` environment sizing, Tokyo AZs (excluding `apne1-az3`), `cloudFrontOriginPrefixListId` (`pl-58a04531`), optional `cloudFrontOriginSecurityGroupId`, Aurora ACU/reader settings, WAF config, and GitHub OIDC settings.
- `lib/network-stack.ts` (`NetworkStack`) — 3-tier VPC (`public`/`app`/`db`), IGW, NAT Gateway(s), free S3 Gateway Endpoint, VPC Flow Logs.
- `lib/data-stack.ts` (`DataStack`) — Aurora PostgreSQL 18 Serverless v2 (`rds.force_ssl = 1`), DB role secrets in Secrets Manager, and ECR repositories (`app`, `api`, `IMMUTABLE`, scan-on-push, lifecycle keep 30).
- `lib/edge-stack.ts` (`EdgeStack`, `us-east-1`) — CloudFront-scoped AWS WAF Web ACL (rate limit, optional geo filter, `cookie`/`authorization` redaction) + ACM certificates for `<domain>` and `auth.<domain>`.
- `lib/auth-stack.ts` (`AuthStack`) — Amazon Cognito User Pool (Essentials, MFA required: TOTP + Passkey) + prefix domain when no custom domain is set.
- `lib/service-stack.ts` (`ServiceStack`) — ECS Cluster (Container Insights Enhanced + Service Connect namespace), Internal ALB, CloudFront Distribution + `VpcOrigin.withApplicationLoadBalancer` + `CloudFrontFunction` + optional Flat-Rate `CfnSubscription`, Cognito App Client & custom domain, `app`/`api` Fargate services (`ARM64`, `readonlyRootFilesystem`, circuit breaker), and one-off Fargate tasks (`db-bootstrap`, `api-migrate`).
- `lib/github-oidc-stack.ts` (`GithubOidcStack`) — Keyless GitHub Actions OIDC provider & deploy role.
- `lib/budget-stack.ts` (`BudgetStack`) — AWS Budgets alerts.
- `lib/nag.ts` / `lib/password-login-guard.ts` / `test/` — `cdk-nag` (`AwsSolutions`) validation, prod E2E guard Aspect, and Vitest template tests.

---

## 7. Live Verification Record (`ap-northeast-1` + `us-east-1`, Issue #87)

End-to-end deployment, interactive browser verification, and clean reverse-order stack teardown were verified on AWS (`ap-northeast-1` + `us-east-1`, `dev`, domainless `*.cloudfront.net`):

- **Edge, WAF & Private Ingress:** Verified CloudFront + AWS WAFv2 (`us-east-1`, actively blocking Log4j/KnownBadInputs probes with `403` and redacting `cookie`/`authorization`) → CloudFront VPC Origin → Internal ALB → ECS Fargate ARM64 (`app` & `api`, `readonlyRootFilesystem: true`) communicating over ECS Service Connect.
- **Aurora PostgreSQL 18 `db-bootstrap` & `api-migrate`:** Verified least-privilege role/schema creation over `sslmode=verify-full` with pinned `/certs/rds-global-bundle.pem`, including Aurora `rds_superuser` idempotent `ALTER ROLE` handling, Secrets Manager `ClientRequestToken` UUID sync, and a dedicated `migrations` schema (`search_path = migrations` for `migrator`) so `sqlx::migrate!` runs without granting `CREATE` on `public`.
- **Cognito Managed Login v2 & Tenant RLS:** Verified `colorSchemeMode: "DYNAMIC"` adaptive Light/Dark branding, Better Auth PostgreSQL DB sessions (`auth` schema), internal Connect RPC calls, and tenant-scoped Todo CRUD under `FORCE ROW LEVEL SECURITY`.
- **Clean reverse-order teardown:** Emptied ECR repositories and S3 log buckets and deleted `Budget`, `Service`, `Auth`, `Edge` (`us-east-1`), `Data`, and `Network` with zero residual billable resources.

[^cloudfront-vpc-origins]: Amazon CloudFront VPC Origins
[^cloudfront-flat-rate]: Amazon CloudFront Flat-Rate Pricing Plans
[^ecs-service-connect]: Amazon ECS Service Connect Overview & Pricing
[^ecs-pricing]: Amazon ECS & AWS Fargate Pricing
[^aurora-serverless-v2-zero]: Scaling to 0 Capacity (Auto-Pause) with Amazon Aurora Serverless v2
[^aurora-pricing]: Amazon Aurora Pricing
[^aws-waf-pricing]: AWS WAF Pricing
[^aws-waf-body-inspection]: Considerations for Managing Body Inspection in AWS WAF
[^better-auth-postgres]: Better Auth PostgreSQL Database Adapter
[^connect-rpc]: Connect RPC Protocol & Documentation
[^postgres-rls]: PostgreSQL Row Security Policies (RLS)
[^roadmap-aws-issue]: Roadmap: Add AWS architecture support (Light & Standard with AWS CDK)
[^okf-spec-v03]: Open Knowledge Format (OKF) v0.3 Specification
