---
type: ADR
title: "ADR-0003: Light Architecture Design (AWS / <$10/month / Scale-to-Zero)"
description: "Defines the <$10/month Light architecture on AWS (ap-northeast-1) using CloudFront + CloudFront Functions + OAC (always-amz-auth), AWS Lambda Web Functions (nodejs26.x ARM64, SvelteKit adapter-node), Better Auth Stateless JWE Cookie + Amazon Cognito Managed Login (with env-toggled multi-provider Google OAuth support), Amazon Aurora DSQL, Secrets Manager, Tauri, and AWS CDK."
tags:
  - architecture
  - aws
  - cloudfront
  - lambda-web-functions
  - aurora-dsql
  - cognito
  - sveltekit
  - better-auth
  - tauri
  - cdk
status: stable
x-adr-id: "ADR-0003"
x-adr-status: "accepted"
x-adr-deciders:
  - "human:theta"
generated:
  by: "antigravity/gemini-4"
  at: "2026-12-30T09:10:00+09:00"
verified:
  - by: "human:theta"
    at: "2026-11-29T20:41:00+09:00"
stale_after: "2027-05-29T00:00:00Z"
sources:
  - id: lambda-web-functions-overview
    resource: https://docs.aws.amazon.com/lambda/latest/dg/welcome.html
    title: "AWS Lambda Compute Primitives & Lambda Web Functions"
    author: "team:aws-docs"
  - id: lambda-web-functions-oac
    resource: https://docs.aws.amazon.com/lambda/latest/dg/web-functions-endpoint-access-control.html
    title: "Lambda Web Function Endpoint Access Control & CloudFront OAC"
    author: "team:aws-docs"
  - id: lambda-web-functions-best-practices
    resource: https://docs.aws.amazon.com/lambda/latest/dg/web-functions-best-practices.html
    title: "Best Practices for AWS Lambda Web Functions"
    author: "team:aws-docs"
  - id: lambda-pricing
    resource: https://aws.amazon.com/lambda/pricing/
    title: "AWS Lambda Pricing (including Lambda Web Functions)"
    author: "team:aws-docs"
  - id: cloudfront-pricing
    resource: https://aws.amazon.com/cloudfront/pricing/
    title: "Amazon CloudFront Pricing, Always Free Tier, and Flat-Rate Pricing Plans"
    author: "team:aws-docs"
  - id: cloudfront-flat-rate
    resource: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/flat-rate-pricing-plan.html
    title: "Amazon CloudFront Flat-Rate Pricing Plans"
    author: "team:aws-docs"
  - id: aws-waf-pricing
    resource: https://aws.amazon.com/waf/pricing/
    title: "AWS WAF Pricing"
    author: "team:aws-docs"
  - id: aws-waf-body-inspection
    resource: https://docs.aws.amazon.com/waf/latest/developerguide/web-acl-setting-body-inspection-limit.html
    title: "Considerations for Managing Body Inspection in AWS WAF"
    author: "team:aws-docs"
  - id: aurora-dsql-pricing
    resource: https://aws.amazon.com/rds/aurora/dsql/pricing/
    title: "Amazon Aurora DSQL Pricing & Always Free Tier"
    author: "team:aws-docs"
  - id: aurora-dsql-compat
    resource: https://docs.aws.amazon.com/aurora-dsql/latest/userguide/working-with-postgresql-compatibility-migration-guide.html
    title: "Amazon Aurora DSQL PostgreSQL Compatibility & Migration Guide"
    author: "team:aws-docs"
  - id: roadmap-aws-issue
    resource: https://github.com/theta-mynd/agent-ready-app-template/issues/54
    title: "Roadmap: Add AWS architecture support (Light & Standard with AWS CDK)"
    author: "human:theta"
  - id: okf-spec-v03
    resource: https://github.com/open-knowledge-format/open-knowledge-format
    title: "Open Knowledge Format (OKF) v0.3 Specification"
    author: "team:open-knowledge-format"
---

> Language: **English** | [日本語](../ja/adr/0003-aws-light-architecture.md)

# ADR-0003: Light Architecture Design (AWS / <$10/month / Scale-to-Zero)

- **Diagram:** [aws/light-architecture.drawio.svg](../architecture/aws/light-architecture.drawio.svg) (editable source: [aws/light-architecture.drawio](../architecture/aws/light-architecture.drawio))
- **Related ADRs:** [ADR-0001: Light Architecture Design (GCP)](./0001-light-architecture.md) | [ADR-0004: Standard Architecture Design (AWS)](./0004-aws-standard-architecture.md)
- **Roadmap & Implementation Tracking:** [Issue #54](https://github.com/theta-mynd/agent-ready-app-template/issues/54) | [infra/aws/](../../infra/aws/) | [compose.yaml](../../compose.yaml)

---

## 1. Context and Constraints

[ADR-0001](./0001-light-architecture.md) defined the `<$10/month`, scale-to-zero **Light** baseline on Google Cloud. To bring the same agent-ready Light experience to AWS under [Issue #54](https://github.com/theta-mynd/agent-ready-app-template/issues/54), we need an AWS-native Light architecture that satisfies:[^roadmap-aws-issue]

1. **Cost ceiling:** Keep monthly AWS spend **under $10/month** at low/normal traffic (near **$0–$1.50/month** when idle).
2. **Strict scale-to-zero & zero VPC overhead:** Eliminate always-on fixed-cost networking and compute resources (no ALB, no NAT Gateway, no ECS always-on tasks, no provisioned RDS/Aurora compute).
3. **AWS-native edge security without Lambda@Edge:** Lock the public compute endpoint strictly behind Amazon CloudFront using Origin Access Control (OAC) while supporting SvelteKit SSR, form `actions` (`POST`), CSRF validation, and accurate viewer IP extraction.
4. **Cloud-aligned authentication with multi-provider flexibility:** Use **Amazon Cognito Managed Login** (Essentials plan, MFA + Passkey) as the default AWS identity provider while letting `/login` dynamically show/hide **Cognito** and/or **Google OAuth 2.0** buttons based on environment variables across both GCP and AWS.
5. **Public template safety & symmetric IaC:** Never commit secrets or credentials; authenticate GitHub Actions via AWS IAM OIDC; place Light CDK in `infra/aws/light/` symmetric with `infra/gcp/light/` for `bun run init --cloud=aws --variant=light`.

---

## 2. Decisions

| Layer | Technology / Service | Rationale |
| :--- | :--- | :--- |
| **Edge / CDN** | **Amazon CloudFront** + **CloudFront Functions (`cloudfront-js-2.0`, `viewer-request`)** + managed `SecurityHeadersPolicy` | Always Free tier covers 1 TB transfer, 10M requests, and 2M CloudFront Functions invocations/month (`$0`).[^cloudfront-pricing] CloudFront Functions inject single-value `x-client-ip`, `x-viewer-host`, and `x-viewer-proto` (overwriting viewer-supplied values) for SvelteKit CSRF checks and rate-limit IP extraction — **no Lambda@Edge required**. |
| **Origin Locking (OAC)** | **CloudFront OAC** (`originType: lambda`, `signingBehavior: always-amz-auth`, SigV4) + Web Function Resource-Based Policy | Lambda Web Functions natively accept `UNSIGNED-PAYLOAD` on `POST`/`PUT`/`PATCH` under `always-amz-auth` while preserving the viewer `Authorization` header (unlike legacy Lambda Function URL OAC, which required `x-amz-content-sha256` payload hashing).[^lambda-web-functions-oac] The resource policy allows only `cloudfront.amazonaws.com` scoped to `aws:SourceArn` and explicitly denies all other callers. |
| **WAF / CloudFront Pricing Mode** | Configurable `wafMode`: **`none` (default, Pay-as-you-go `$0`)** \| `flat-rate-free` (`$0/mo` with WAF) \| `pay-as-you-go` (WAF in `us-east-1`) | Pay-as-you-go AWS WAF adds a fixed monthly charge (`$5/Web ACL + $1/rule`, changing Feb 1, 2027 to `~$7.30/mo` per protected resource), which consumes most of the `<$10/mo` budget.[^aws-waf-pricing] Defaulting to `none` keeps Light reliably `<$10/mo` even on new AWS Free Tier accounts; enabling `flat-rate-free` attaches `AWS::PricingPlanManager::Subscription` (`PlanTier: FREE`, `$0/mo`, up to 5 WAF rules, no overages).[^cloudfront-flat-rate] Under `pay-as-you-go`, `AWSManagedRulesCommonRuleSet`'s `SizeRestrictions_BODY` (8 KB) is overridden to `Count` and replaced by a configurable `MaxRequestBodySize` rule (`waf.maxBodyBytes`, default **16 KB** = CloudFront WAF's free inspection ceiling; up to 64 KB via `AssociationConfig` at extra cost, or `none` to enforce higher limits in the app).[^aws-waf-body-inspection] Under `flat-rate-free`, which has no managed body-inspecting rules, `waf.maxBodyBytes` defaults to **`none`** (opt-in up to 16 KB). Larger files should be uploaded directly to object storage (e.g., S3 presigned URLs). |
| **Compute (`apps/web`)** | **AWS Lambda Web Functions** (`AWS::Lambda::WebFunction`, `ap-northeast-1`, `nodejs26.x` ARM64, `endpointType: HomeRegion`, `authType: IamAuth`) | Native HTTP server runtime that handles up to 64 concurrent requests per execution environment, scales to zero when idle, and bills per request + active CPU time (I/O waits incur zero CPU charges) + memory.[^lambda-web-functions-overview][^lambda-pricing] Deployed as an `@sveltejs/adapter-node` zip bundle in a versioned S3 code bucket with fast startup (`AWS_LAMBDA_HTTP_ENDPOINT`) and 1s `SIGTERM` shutdown.[^lambda-web-functions-best-practices] |
| **Web App / BFF & UI** | **Svelte 5 + SvelteKit 3** (`@sveltejs/adapter-node` bundle for Lambda Web Functions) + **shadcn-svelte** (`sidebar-07` / `login-03`) + `mode-watcher` | Preserves the exact SvelteKit `load()` / form `actions` BFF architecture and UI baseline from [ADR-0001](./0001-light-architecture.md). |
| **Authentication** | **Better Auth (Stateless JWE Cookie mode)** + **Amazon Cognito Managed Login v2** (Essentials, MFA required: TOTP + Passkey) + optional **Google OAuth 2.0** | Maintains exact Light session parity with [ADR-0001](./0001-light-architecture.md) (encrypted HttpOnly stateless cookies -> **0 DB reads** per session check). Cognito Essentials includes 10,000 MAU free with self-signup disabled (admin-created users). `/login` toggles Cognito and/or Google OAuth buttons dynamically from environment variables. |
| **Datastore (App Data)** | **Amazon Aurora DSQL** (`ap-northeast-1`, single-region cluster, public TLS endpoint, IAM auth only) | True serverless distributed PostgreSQL-compatible SQL with Always Free **100,000 DPU + 1 GB-month storage** and **`0 DPU` (`$0`) when idle**.[^aurora-dsql-pricing] Requires **zero VPC/NAT/passwords**; accessed via `@aws/aurora-dsql-postgresjs-connector` (`sslmode=verify-full`, Amazon Root CA 1, IAM token `dsql:DbConnect`). Stores application data only (`todos` table). |
| **DB Bootstrap & Migrations** | One-off **Lambda Event Function** (`db-job`, `nodejs26.x` ARM64, outside VPC) | Uses `dsql:DbConnectAdmin` strictly at deploy time to create the scoped `app` DB role, bind `AWS IAM GRANT app TO '<WebExecutionRoleArn>'`, run DSQL-safe migrations (one DDL per transaction, `CREATE INDEX ASYNC`), and grant table DML privileges to `app`. |
| **Secrets & Runtime Config** | **AWS Secrets Manager** (`better-auth-secret`, `cognito-client-secret`, optional Google OAuth secrets) + **SSM Parameter Store** (non-secret `ORIGIN`, `COGNITO_CLIENT_ID`) | Follows Lambda Web Functions best practices by keeping secrets out of revision env vars and CloudFormation templates, loading them at runtime after listen.[^lambda-web-functions-best-practices] Using deterministic prefix-scoped names for SSM/Secrets avoids CloudFormation circular dependencies so Cognito works on `*.cloudfront.net` even without a custom domain. |
| **Desktop** | **Tauri** (`apps/desktop/` wrapping `apps/web`) | Delegates Google OAuth to the OS browser + Deep Link (avoiding Google's `disallowed_useragent` block) and supports Cognito Managed Login via OS browser + Deep Link (ensuring consistent Passkey/WebAuthn behavior across OS WebViews) or optional WebView origin allowlist. |
| **CI/CD & IaC** | **AWS CDK** (`infra/aws/light/`, TypeScript via `bun bin/app.ts`) + **`cdk-nag`** + **GitHub Actions OIDC** + **AWS Budgets** (`$5` / `$8` / `$10`) | Symmetric with `infra/gcp/light/` so `bun run init --cloud=aws --variant=light` promotes `infra/aws/light/` -> `infra/` cleanly. |

---

## 3. Monthly Cost Estimate and Overrun Risks

### Estimated Monthly Cost (`ap-northeast-1`, Default `wafMode = "none"`)

| Service | Free Tier / Pricing Summary | Idle | Light Traffic |
| :--- | :--- | :--- | :--- |
| **Amazon CloudFront** | Always Free: 1 TB transfer + 10M requests/mo (Pay-as-you-go)[^cloudfront-pricing] | $0 | $0 |
| **CloudFront Functions** | Always Free: 2M invocations/mo (`$0.10/1M` thereafter)[^cloudfront-pricing] | $0 | $0 |
| **AWS Lambda Web Functions** | ARM64; request + active CPU + active memory; scale-to-zero when idle[^lambda-pricing] | $0 | $0–$2.00 |
| **Amazon Aurora DSQL** | Always Free: 100k DPU + 1 GB-mo/month (`0 DPU` idle; `$8/1M DPU` thereafter)[^aurora-dsql-pricing] | $0 | $0–$2.00 |
| **Amazon Cognito (Essentials)** | Free Tier: 10,000 MAU/month | $0 | $0 |
| **AWS Secrets Manager** | `$0.40/secret/month` (`better-auth-secret` + `cognito-client-secret` = 2 secrets; +1–2 if Google OAuth enabled) | ~$0.80–$1.20 | ~$0.80–$1.60 |
| **S3 (Code + Logs) & CloudWatch Logs** | CloudWatch 5 GB free; S3 standard pennies for small bundles/logs | ~$0–$0.20 | ~$0.10–$0.50 |
| **SSM Parameter Store (Standard)** | Standard parameters free | $0 | $0 |
| **Total (`wafMode = "none"`)** | — | **~$0.80–$1.40 / mo** | **~$1.00–$6.00 / mo** |
| *Optional: `wafMode = "flat-rate-free"`* | *CloudFront Flat-Rate Free Plan: `$0/mo`, no overages, includes WAF (up to 5 rules)*[^cloudfront-flat-rate] | *+$0* | *+$0* |
| *Optional: `wafMode = "pay-as-you-go"`* | *Pay-as-you-go WAF (`$5/ACL + $1/rule`, `~$7.30/mo` from Feb 2027)*[^aws-waf-pricing] | *+$7.30–$9.00* | *+$7.30–$9.50* |

### Key Overrun Risks & Mitigations

- **Accidental Pay-as-you-go AWS WAF:** Enabling `wafMode = "pay-as-you-go"` pushes idle cost near or slightly above `$10/month`. Keep `wafMode = "none"` as default for `<$10/month` compliance, or opt into `wafMode = "flat-rate-free"` (`$0/month` with WAF, noting the account limit of 3 Free plans and ineligibility during AWS Free Tier).[^cloudfront-flat-rate]
- **Unbounded Aurora DSQL DPU consumption:** Because Better Auth runs in Stateless JWE Cookie mode, session checks consume **0 DPU**. Enforce `LIMIT` pagination on all application list queries and configure a CloudWatch alarm on `TotalDPU`.
- **Lambda Web Function concurrency runaway:** Bound `scalingConfig.maxEnvironments` (e.g., `2` in dev, `10` in prod) and `throttleConfig.rateLimit` (e.g., `100` req/s in dev, `1000` req/s in prod) on `CfnWebFunctionEndpoint` to cap worst-case spend and DSQL connection count.
- **S3 code bucket artifact retention:** Do **not** expire object versions referenced by active/rollback Lambda Web Function revisions (deleting an active version causes the revision to fail); retain versioned deployment zips under a small prefix and prune only unreferenced old builds via deploy tooling.
- **AWS Budgets:** Provision an AWS Budget (`budgetAmountUsd = 10`) alerting at `$5` (50%), `$8` (80%), and `$10` (100%).

---

## 4. Security Design and Trade-offs

1. **CloudFront-Only Origin Boundary (OAC + Explicit Deny)**
   - A Lambda Web Function endpoint domain (`*.lambda-web.<region>.on.aws`) is always reachable on the internet.[^lambda-web-functions-best-practices]
   - We enforce `authType: IamAuth`, CloudFront OAC (`always-amz-auth`), and a two-statement Resource-Based Policy: (1) `Allow` `cloudfront.amazonaws.com` for `lambda:InvokeWebFunctionEndpoint` only when `aws:SourceArn` matches our specific distribution ARN; (2) explicit `Deny` for `Principal: *` when `aws:SourceArn` does not match, blocking even privileged IAM principals in the same account from bypassing CloudFront/WAF.
   - Because direct calls are rejected with `403`, the `x-client-ip`, `x-viewer-host`, and `x-viewer-proto` headers injected (and viewer-overwritten) by the CloudFront Function can be trusted by SvelteKit (`ADDRESS_HEADER`, `HOST_HEADER`, `PROTOCOL_HEADER`).
2. **Better Auth Stateless JWE Cookie Trade-off**
   - **Pros:** Zero Aurora DSQL reads per request; lower latency and DPU cost; full parity with GCP Light ([ADR-0001](./0001-light-architecture.md)).
   - **Constraint:** Individual device sessions cannot be immediately revoked server-side without rotating `BETTER_AUTH_SECRET`.
   - **Mitigation:** Keep cookie TTL reasonable (e.g., 7 days), store `BETTER_AUTH_SECRET` in Secrets Manager, and upgrade to Standard ([ADR-0004](./0004-aws-standard-architecture.md)) when immediate per-device revocation or multi-tenant PostgreSQL RLS is required.
3. **Aurora DSQL Least-Privilege IAM & Compatibility Constraints**
   - **Role separation:** `WebExecutionRole` receives only `dsql:DbConnect` scoped to the cluster ARN and connects as the non-admin `app` database role (table DML only; zero DDL capability). Only `DbJobRole` receives `dsql:DbConnectAdmin` for bootstrap/migrations.
   - **DSQL constraints:** Single database `postgres`, `Repeatable Read` isolation with optimistic concurrency control (retry SQLSTATE `40001` on transient conflicts), 1 DDL statement per transaction, `CREATE INDEX ASYNC`, max 3,000 rows per transaction, and 60-minute max connection duration (set pool `max_lifetime` to 30–50 minutes and use `@aws/aurora-dsql-postgresjs-connector` for automatic 15-minute IAM token refresh).[^aurora-dsql-compat]
4. **Amazon Cognito Hardening (MFA Required + Passkeys)**
   - Self-signup is disabled (`selfSignUpEnabled: false`); administrators provision users (`aws cognito-idp admin-create-user`).
   - `MfaConfiguration: ON` (`SOFTWARE_TOKEN_MFA` TOTP only; no SMS cost/role), `AllowedFirstAuthFactors: [PASSWORD, WEB_AUTHN]`, `WebAuthnUserVerification: required`, `WebAuthnFactorConfiguration: MULTI_FACTOR_WITH_USER_VERIFICATION` (so Passkey satisfies MFA directly), and `ExplicitAuthFlows: [ALLOW_USER_AUTH, ALLOW_REFRESH_TOKEN_AUTH]` only.
5. **Production E2E Password Auth Guardrail**
   - A CDK Aspect (`PasswordLoginGuard`) fails synthesis if `ENABLE_E2E_PASSWORD_AUTH` is set to anything other than `"false"` in a production stack.

---

## 5. Access Control, Multi-Provider Login, E2E Auth, and Local Development

### 5.1 Multi-Provider Login (`/login`) & Environment Toggles

To keep `apps/web` cloud-agnostic while making Cognito the primary AWS provider and Google OAuth the primary GCP provider:

- **Dynamic provider registration (`apps/web/src/lib/server/auth.ts`):**
  - **Google OAuth 2.0:** Registered and displayed on `/login` whenever `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set.
  - **Amazon Cognito (OIDC / Better Auth `cognito` or `genericOAuth`):** Registered and displayed on `/login` whenever `COGNITO_CLIENT_ID`, `COGNITO_CLIENT_SECRET`, `COGNITO_DOMAIN`, `COGNITO_REGION`, and `COGNITO_USER_POOL_ID` are set.
  - Either or both buttons can be enabled on any cloud (GCP or AWS) purely via environment variables / Secrets Manager.
- **No-Custom-Domain Bootstrap on AWS Light:**
  - To prevent CloudFormation cycles (`WebEndpoint -> Distribution -> CognitoAppClient -> WebRevision -> WebEndpoint`) when no custom domain is set, `WebRevision` receives deterministic parameter/secret names (`ORIGIN_PARAMETER=/<prefix>/origin`, `COGNITO_CLIENT_ID_PARAMETER=/<prefix>/cognito-client-id`, `COGNITO_CLIENT_SECRET_ID=<prefix>/cognito-client-secret`) and loads their values asynchronously at runtime after binding `AWS_LAMBDA_HTTP_ENDPOINT`.
  - When a custom domain (`domainName`, `hostedZoneId`, `zoneName`) is provided, CDK configures `https://<domain>` directly along with the Cognito custom domain `auth.<domain>` (`us-east-1` ACM certificate + Route 53 alias created after the parent app alias).

### 5.2 Restricted User Access (Allowlist Authorization)

Retains the template-wide `AUTH_ACCESS_MODE` (`allowlist` default | `open`), `ALLOWED_EMAILS`, and `ALLOWED_DOMAINS` checks in Better Auth callbacks and SvelteKit `hooks.server.ts`, applying uniformly across both Cognito and Google OAuth with **0 DB reads**.

### 5.3 E2E Test Email / Password Login (Env-Gated)

- `ENABLE_E2E_PASSWORD_AUTH="false"` is enforced in production by CDK Aspect and unit tests.
- When `true` in local/CI E2E runs, `apps/web` renders the email/password form on `login-03` and uses an in-memory SQLite Better Auth store seeded with `E2E_TEST_EMAIL` / `E2E_TEST_PASSWORD`.

### 5.4 Local Development (PostgreSQL 18 as Local DSQL Substitute)

Because Amazon Aurora DSQL has no official local emulator, local AWS Light development reuses the PostgreSQL 18 container in root [compose.yaml](../../compose.yaml) (starting with `docker compose --profile aws-light up -d` or `--profile standard`):

- Local runs use standard PostgreSQL (`DATABASE_AUTH=local`) without IAM token signing, while keeping schema & SQL strictly within Aurora DSQL compatibility rules (UUID primary keys, no `SAVEPOINT`, single DDL statements).
- A local bundle check command (`bun run bundle:lambda`) lets developers and CI verify the Node.js 26 Lambda Web Function zip (`AWS_LAMBDA_HTTP_ENDPOINT=127.0.0.1:3999 node index.js`) locally before deploying to AWS.

---

## 6. AWS CDK Layout (`infra/aws/light/`)

Symmetric with [infra/gcp/light/](../../infra/gcp/light/) so `bun run init --cloud=aws --variant=light` promotes `infra/aws/light/` directly into `infra/` in alignment with OKF v0.3 governance:[^okf-spec-v03]

- `bin/app.ts` / `cdk.json` — TypeScript CDK entry executed directly with `bun bin/app.ts` (`@aws-cdk/core:defaultCrossStackReferences: "weak"` for clean `us-east-1` -> `ap-northeast-1` references without custom-resource Lambdas).
- `lib/config.ts` — Environment configs (`dev`, `prod`), `wafMode` (`none` | `flat-rate-free` | `pay-as-you-go`), optional custom domain, DSQL deletion protection, and Web Function scaling/rate limits.
- `lib/data-stack.ts` (`LightDataStack`) — Aurora DSQL `CfnCluster` + versioned S3 `CodeBucket` scoped to `lambda.amazonaws.com` (`aws:SourceArn: web-function/<name>/revision/*`).
- `lib/edge-stack.ts` (`LightEdgeStack`, `us-east-1`, created when WAF or custom domain is enabled) — Optional CloudFront-scoped `CfnWebACL` (with `cookie`/`authorization` redaction) and ACM certificates (`<domain>` and `auth.<domain>`).
- `lib/auth-stack.ts` (`LightAuthStack`) — Amazon Cognito User Pool (Essentials, MFA required: TOTP + Passkey) + prefix domain when no custom domain is configured.
- `lib/web-stack.ts` (`LightWebStack`) — `CfnWebFunction`, `CfnWebFunctionRevision`, `CfnWebFunctionEndpoint` (`IamAuth`), `CfnResourcePolicy` (CloudFront OAC allow + explicit deny), CloudFront `Distribution` + `FunctionUrlOriginAccessControl` (`always-amz-auth`) + `CloudFrontFunction` (`x-client-ip` / `x-viewer-host` / `x-viewer-proto`), optional `AWS::PricingPlanManager::Subscription` (`PlanTier: FREE`), Cognito App Client + `ClientSecret` in Secrets Manager + SSM runtime parameters, `BetterAuthSecret`, and `DbJob` Lambda Event Function.
- `lib/github-oidc-stack.ts` (`GithubOidcStack`) — Keyless GitHub Actions OIDC provider & least-privilege deploy role.
- `lib/budget-stack.ts` (`BudgetStack`) — AWS Budgets alerts at `$5` / `$8` / `$10`.
- `lib/nag.ts` / `lib/password-login-guard.ts` / `test/` — `cdk-nag` (`AwsSolutions`) checks, prod E2E guard Aspect, and Vitest CloudFormation template assertions.

---

## 7. Live Verification Record (`ap-northeast-1`, Issue #87)

End-to-end deployment, interactive browser verification, and clean stack teardown were verified on AWS (`ap-northeast-1`, `dev`, `wafMode = "none"`, domainless `*.cloudfront.net`):

- **Origin lockdown:** Unauthenticated and IAM SigV4-signed direct requests to the Lambda Web Function Endpoint (`*.lambda-web.ap-northeast-1.on.aws`) both returned `403 Forbidden`, while CloudFront requests returned `HTTP/2 200` with security headers and HTTP/3 enabled.
- **Aurora DSQL `db-job` & CRUD:** First invocation bootstrapped the non-admin `app` role, applied DSQL migrations (`migrated: 2`, `grantedTables: true`), and verified idempotent re-execution (`migrated: 0`, `skipped: 2`); authenticated Todo CRUD persisted cleanly over `sslmode=verify-full` IAM auth.
- **Cognito Managed Login v2 & UI polish:** Confirmed `CfnManagedLoginBranding` with `settings.categories.global.colorSchemeMode: "DYNAMIC"` adapts automatically to browser/OS Light & Dark modes, MFA/Passkey sign-in works without a custom domain, `/todos` and overview views reflect Amazon Aurora DSQL, and unmatched routes render the `shadcn-svelte` `+error.svelte` page.
- **Clean teardown:** Emptied S3 code/log buckets and deleted all stacks (`Budget`, `Web`, `Auth`, `Data`) with zero residual billable resources.

[^lambda-web-functions-overview]: AWS Lambda Compute Primitives & Lambda Web Functions
[^lambda-web-functions-oac]: Lambda Web Function Endpoint Access Control & CloudFront OAC
[^lambda-web-functions-best-practices]: Best Practices for AWS Lambda Web Functions
[^lambda-pricing]: AWS Lambda Pricing (including Lambda Web Functions)
[^cloudfront-pricing]: Amazon CloudFront Pricing, Always Free Tier, and Flat-Rate Pricing Plans
[^cloudfront-flat-rate]: Amazon CloudFront Flat-Rate Pricing Plans
[^aws-waf-pricing]: AWS WAF Pricing
[^aws-waf-body-inspection]: Considerations for Managing Body Inspection in AWS WAF
[^aurora-dsql-pricing]: Amazon Aurora DSQL Pricing & Always Free Tier
[^aurora-dsql-compat]: Amazon Aurora DSQL PostgreSQL Compatibility & Migration Guide
[^roadmap-aws-issue]: Roadmap: Add AWS architecture support (Light & Standard with AWS CDK)
[^okf-spec-v03]: Open Knowledge Format (OKF) v0.3 Specification
