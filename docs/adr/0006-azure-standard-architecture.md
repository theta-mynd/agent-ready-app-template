---
type: ADR
title: "ADR-0006: Standard Architecture Design (Azure / VNet Container Apps + Rust Connect RPC API + Private PostgreSQL 18 RLS)"
description: "Defines the Standard architecture on Microsoft Azure (japaneast default) using VNet-injected Azure Container Apps (apps/web external HTTPS BFF -> built-in Envoy internal service discovery -> internal apps/api Rust Connect RPC/Axum/sqlx + one-off db-bootstrap/api-migrate Container Apps Jobs), optional prod Application Gateway WAF v2, Better Auth PostgreSQL DB sessions + Microsoft Entra ID (Workforce) / Google OAuth 2.0, Private VNet-integrated Azure Database for PostgreSQL 18 Flexible Server with 4-layer security & FORCE RLS (plus Option B passwordless Entra Managed Identity downstream blueprint), and Azure Bicep + AVM."
tags:
  - architecture
  - azure
  - container-apps
  - container-apps-jobs
  - vnet
  - postgresql
  - rls
  - key-vault
  - container-registry
  - entra-id
  - rust
  - connect-rpc
  - sveltekit
  - better-auth
  - tauri
  - bicep
  - avm
status: stable
x-adr-id: "ADR-0006"
x-adr-status: "accepted"
x-adr-deciders:
  - "human:theta"
generated:
  by: "antigravity/gemini-4"
  at: "2026-12-30T19:35:00+09:00"
verified:
  - by: "human:theta"
    at: "2026-11-30T11:21:53+09:00"
stale_after: "2027-05-30T00:00:00Z"
sources:
  - id: aca-waf-guide
    resource: https://learn.microsoft.com/azure/well-architected/service-guides/azure-container-apps
    title: "Architecture Best Practices for Azure Container Apps (Azure Well-Architected Framework)"
    author: "team:microsoft-learn"
  - id: aca-custom-vnet
    resource: https://learn.microsoft.com/azure/container-apps/custom-virtual-networks
    title: "Virtual Network Configuration in Azure Container Apps (Subnets & Managed Resources)"
    author: "team:microsoft-learn"
  - id: aca-connect-apps
    resource: https://learn.microsoft.com/azure/container-apps/connect-apps
    title: "Communicate Between Container Apps in Azure Container Apps (Internal Ingress & Envoy DNS)"
    author: "team:microsoft-learn"
  - id: aca-jobs
    resource: https://learn.microsoft.com/azure/container-apps/jobs
    title: "Jobs in Azure Container Apps (Manual Triggers & Permissions)"
    author: "team:microsoft-learn"
  - id: aca-waf-appgw
    resource: https://learn.microsoft.com/azure/container-apps/waf-app-gateway
    title: "Protect Azure Container Apps with Web Application Firewall on Application Gateway"
    author: "team:microsoft-learn"
  - id: pg-overview
    resource: https://learn.microsoft.com/azure/postgresql/overview
    title: "Azure Database for PostgreSQL Flexible Server Overview & Regional SKU Availability"
    author: "team:microsoft-learn"
  - id: pg-version-policy
    resource: https://learn.microsoft.com/azure/postgresql/configure-maintain/concepts-version-policy
    title: "Azure Database for PostgreSQL Flexible Server Version Policy (PostgreSQL 18 GA)"
    author: "team:microsoft-learn"
  - id: pg-vnet-private
    resource: https://learn.microsoft.com/azure/postgresql/network/concepts-networking-private
    title: "Network with Private Access (Virtual Network Integration) in Azure Database for PostgreSQL"
    author: "team:microsoft-learn"
  - id: pg-tls
    resource: https://learn.microsoft.com/azure/postgresql/security/security-tls
    title: "Transport Layer Security (TLS) and Root CAs in Azure Database for PostgreSQL"
    author: "team:microsoft-learn"
  - id: pg-entra-mi
    resource: https://learn.microsoft.com/azure/postgresql/security/security-connect-with-managed-identity
    title: "Connect with Managed Identity in Azure Database for PostgreSQL Flexible Server"
    author: "team:microsoft-learn"
  - id: better-auth-postgres
    resource: https://www.better-auth.com/docs/adapters/postgresql
    title: "Better Auth PostgreSQL Database Adapter"
    author: "team:better-auth"
  - id: postgres-rls
    resource: https://www.postgresql.org/docs/current/ddl-rowsecurity.html
    title: "PostgreSQL Row Security Policies (RLS)"
    author: "team:postgresql-docs"
  - id: roadmap-azure-issue
    resource: https://github.com/theta-mynd/agent-ready-app-template/issues/55
    title: "Roadmap: Add Azure architecture support (Light & Standard with Azure Bicep)"
    author: "human:theta"
  - id: okf-spec-v03
    resource: https://github.com/open-knowledge-format/open-knowledge-format
    title: "Open Knowledge Format (OKF) v0.3 Specification"
    author: "team:open-knowledge-format"
---

> Language: **English** | [日本語](../ja/adr/0006-azure-standard-architecture.md)

# ADR-0006: Standard Architecture Design (Azure / VNet Container Apps + Rust Connect RPC API + Private PostgreSQL 18 RLS)

- **Diagram:** [azure/standard-architecture.drawio.svg](../architecture/azure/standard-architecture.drawio.svg) (editable source: [azure/standard-architecture.drawio](../architecture/azure/standard-architecture.drawio))
- **Related ADRs:** [ADR-0002: Standard Architecture Design (GCP)](./0002-standard-architecture.md) | [ADR-0004: Standard Architecture Design (AWS)](./0004-aws-standard-architecture.md) | [ADR-0005: Light Architecture Design (Azure)](./0005-azure-light-architecture.md)
- **Roadmap & Implementation Tracking:** [Issue #55](https://github.com/theta-mynd/agent-ready-app-template/issues/55) | [infra/azure/](../../infra/azure/) | [compose.yaml](../../compose.yaml)

---

## 1. Context and Constraints

[ADR-0005](./0005-azure-light-architecture.md) established the `<$10/month`, scale-to-zero Azure **Light** baseline (Container Apps Consumption + Cosmos DB Serverless + Stateless Cookies). For production multi-tenant SaaS workloads on Azure that require full PostgreSQL 18 relational features, database-enforced tenant Row-Level Security (`FORCE ROW LEVEL SECURITY`), immediate per-device DB session revocation, private VNet isolation, and the shared Rust Connect RPC backend (`apps/api/`), we define the Azure **Standard** architecture grounded in the Azure Well-Architected Framework.[^aca-waf-guide][^roadmap-azure-issue]

### Azure Light vs. Azure Standard Comparison

| Dimension | Azure Light ([ADR-0005](./0005-azure-light-architecture.md)) | Azure Standard (ADR-0006) |
| :--- | :--- | :--- |
| **Target Monthly Cost** | `<$10/month` (`~$5.00` idle, `~$5.10–$7.00` light) | `~$165–$200/month` (`dev` `japaneast` GP) / `~$50–$75/month` (`dev` `japanwest` Burstable `Basv2`) / `~$370–$490/month` (`prod` `japaneast` ZR-HA) |
| **Networking & Ingress** | Azure Managed Network (no VNet) + Container Apps built-in HTTPS | Custom **VNet** (`/16`) + Delegated ACA (`/23`) & PostgreSQL (`/27`) subnets + Private DNS + NSGs; `edgeMode: direct` default (or optional `app-gateway-waf` in `prod`) |
| **Compute Topology** | 1 Container App (`apps/web`, `linux/amd64`, scale-to-zero) | 2 VNet-injected **Container Apps** (`web` external HTTPS + `api` **internal-only** via built-in Envoy) + 2 **Container Apps Jobs** (`db-bootstrap`, `api-migrate`) |
| **Backend Language & RPC** | TypeScript inside SvelteKit BFF (`adapter-bun`) | Shared cloud-agnostic `apps/web` (`adapter-bun`) -> **Rust** `apps/api/` (Connect RPC + Axum + `sqlx`) |
| **Database** | Azure Cosmos DB for NoSQL (Serverless, app data only) | **Azure Database for PostgreSQL 18 Flexible Server** (Private VNet Integration, zero Public IP, TLS 1.3 `sslmode=verify-full`) |
| **Auth & Sessions** | Better Auth Stateless JWE Cookie + Microsoft Entra ID (Workforce) / Google OAuth | Better Auth **PostgreSQL DB sessions** (`auth` schema, instant per-device revoke) + **Microsoft Entra ID (Workforce)** / Google OAuth |
| **Multi-Tenant Isolation** | Partition-key scoped queries (`/userId`) in Cosmos DB | 4-layer defense in depth ending in PostgreSQL **`FORCE ROW LEVEL SECURITY`** (`app_user` `NOBYPASSRLS`) |

### Key Constraints

1. **Private database & internal API isolation:** Azure Database for PostgreSQL 18 Flexible Server must have **zero Public IP** (Private Access via delegated VNet subnet + Private DNS Zone). `apps/api` must use **internal-only ingress** (`external: false`) so it is unreachable from the internet and from outside the Container Apps Environment.[^aca-connect-apps][^pg-vnet-private]
2. **Cloud-agnostic application core:** Reuse `apps/web -> BFF -> apps/api (Rust Connect RPC) -> PostgreSQL 18 RLS` identically across GCP, AWS, and Azure with zero business-logic forks.
3. **Regional SKU reality (`japaneast` vs. `japanwest`):** `japaneast` is the default region (full 3-AZ Zone-Redundant HA for Container Apps, ACR, and PostgreSQL General Purpose). Because Microsoft Learn's regional matrix lists **Burstable (`Basv2`) unavailable in `japaneast`** (`japanwest` supports Burstable `Basv2` without Zone-Redundant HA),[^pg-overview] Bicep parameterizes both `location` and PostgreSQL SKU/tier so `dev` teams can either use `japaneast` General Purpose (with Stop/Start when idle) or deploy `dev` in `japanwest` with Burstable `Basv2`.
4. **Public template safety & symmetric IaC:** Zero secrets in Git or container images; keyless GitHub Actions OIDC; independent Bicep + AVM project under `infra/azure/standard/` matching `infra/gcp/standard/` and `infra/aws/standard/`.

---

## 2. Decisions

| Layer | Technology / Service | Rationale |
| :--- | :--- | :--- |
| **Region** | **`japaneast` (Japan East, Tokyo)** default (configurable via `.bicepparam`, e.g., `japanwest` for Burstable `dev`) | Matches GCP `asia-northeast1` / AWS `ap-northeast-1` and supports Zone-Redundant HA for `prod`.[^pg-overview] |
| **Edge & Ingress** | Configurable `edgeMode`: **`direct` (default: External ACA Environment HTTPS for `web`, `external: false` Internal Ingress for `api`)** \| `app-gateway-waf` (optional `prod`: Internal-only ACA Environment + Application Gateway WAF_v2) | Avoids forcing `$250–$400/month` edge proxies (Application Gateway WAF_v2 or Front Door Premium + ACA Private Endpoint management fee) on `dev` environments while preserving an official WAF-aligned upgrade path for `prod`.[^aca-waf-appgw] |
| **Networking** | **Virtual Network (`10.0.0.0/16`)**: `snet-aca` (`/23`, delegated to `Microsoft.App/environments`), `snet-pg` (`/27`, delegated to `Microsoft.DBforPostgreSQL/flexibleServers`), optional `snet-appgw` (`/26`), **Private DNS Zone** (`privatelink.postgres.database.azure.com`), and **NSGs** | Follows Microsoft Learn's recommended `/23` sizing for Container Apps zero-downtime revision rollouts[^aca-custom-vnet] and isolates PostgreSQL on a private delegated subnet with zero internet exposure.[^pg-vnet-private] |
| **Compute (`apps/web`, `apps/api`)** | **Azure Container Apps** (Workload Profiles v2, Consumption profile, `linux/amd64`): `web` (`apps/web`, `targetPort: 8080`, `external: true`) and `api` (`apps/api`, `targetPort: 8080`, `external: false`) | Runs identical distroless `linux/amd64` containers. `dev` scales to zero (`minReplicas: 0`); `prod` enables `zoneRedundant: true` and `minReplicas: 2`. |
| **Service-to-Service Mesh** | **Container Apps Built-in Envoy Proxy & Internal DNS** (`http://api`) | Provides automatic service discovery, load balancing, and environment-scoped isolation at **`$0` additional cost**.[^aca-connect-apps] Traffic between `web` and `api` never leaves the Container Apps Environment. |
| **DB Bootstrap & Migrations** | Manual-trigger **Container Apps Jobs** (`db-bootstrap`, `api-migrate`) inside the same VNet-injected environment | Decouples DDL from request-serving apps; executed sequentially by GitHub Actions before rolling out new `web`/`api` revisions. Access to `Microsoft.App/jobs/start/action` is strictly restricted to the deploy UAMI.[^aca-jobs] |
| **Authentication** | **Better Auth (PostgreSQL DB sessions)** in `auth` schema (`auth_user`) + **Microsoft Entra ID (Workforce)** (`microsoft` provider) and/or **Google OAuth 2.0** | Enables immediate per-device session revocation via `auth.session`.[^better-auth-postgres] `/login` dynamically toggles configured providers via environment variables. Entra External ID (CIAM) is not verified in this template. |
| **Database** | **Azure Database for PostgreSQL 18 Flexible Server** (Private VNet Integration, `require_secure_transport = ON`, `ssl_min_protocol_version = TLSv1.3`, `password_encryption = SCRAM-SHA-256`) | PostgreSQL 18 is GA on Azure Flexible Server (supported through Nov 2030),[^pg-version-policy] giving full feature & `FORCE ROW LEVEL SECURITY` parity with GCP and AWS. Both `apps/web` and `apps/api` verify server identity with `sslmode=verify-full` against the bundled Azure Root CA PEM (**DigiCert Global Root G2** + **Microsoft RSA Root CA 2017**).[^pg-tls] |
| **DB Auth (Option A + Option B Blueprint)** | **Option A (Baseline):** Mixed auth (`activeDirectoryAuth: 'Enabled'`, `passwordAuth: 'Enabled'`, `SCRAM-SHA-256`) with `migrator` / `auth_user` / `app_user` credentials stored in Key Vault and referenced via scoped UAMIs (`id-web`, `id-api`, `id-migrate`) | Zero application-code fork in `apps/web` (`pg`) or `apps/api` (`sqlx`) while maintaining full 4-layer defense & `FORCE RLS`. **Option B** (pure passwordless Entra Managed Identity token refresh) is documented in §4.5 as a ready-to-implement downstream hardening blueprint. |
| **Container Registry & Secrets** | **Azure Container Registry** (Basic `dev` / Standard or Premium `prod`, `anonymousPullEnabled: false`, UAMI `AcrPull`) + **Azure Key Vault** (Standard, RBAC, `enablePurgeProtection: true`) | Least-privilege UAMIs (`id-web`, `id-api`, `id-migrate`, `id-deploy`) ensure each workload only reads its own secrets and pulls from ACR without passwords. |
| **Observability & Budget** | **Log Analytics Workspace** + optional **Application Insights** + **Azure Consumption Budget** | Centralizes Container Apps, Job execution, and PostgreSQL audit/diagnostic logs. |
| **CI/CD & IaC** | **Azure Bicep + AVM (`br/public:avm/res/*`)** (`infra/azure/standard/`) + **GitHub Actions OIDC** (`azure/login@v2`) | Symmetric with `infra/gcp/standard/` and `infra/aws/standard/` for `bun run init --cloud=azure --variant=standard`. |

---

## 3. Monthly Cost Estimate and Overrun Risks

### Estimated Monthly Cost

| Service | `dev` (`japanwest` Burstable `Basv2`) | `dev` (`japaneast` General Purpose) | `prod` (`japaneast` Zone-Redundant HA) | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **Container Apps (`web` + `api` + Jobs)** | `$0–$5` (`minReplicas: 0`) | `$0–$5` (`minReplicas: 0`) | `~$40–$80` (`minReplicas: 2`, ZR) | Consumption profile free grant applies per subscription |
| **ACA Custom VNet Managed Resources** | `~$25` | `~$25` | `~$25` | Auto-managed Standard LB + Static Public IP(s) in `ME_*` RG[^aca-custom-vnet] |
| **PostgreSQL 18 Flexible Server (32 GiB)** | `~$20–$35` (`Basv2`) | `~$135–$160` (`D2ds_v5` / `D2s_v6`) | `~$280–$330` (ZR-HA primary + standby) | `dev` server can be stopped up to 7 days (`$0` compute while stopped)[^pg-overview] |
| **ACR + Key Vault + Private DNS + Logs** | `~$6–$8` | `~$6–$8` | `~$25–$55` | ACR Basic (`~$5`) in `dev`; Standard (`~$20`) / Premium (`~$50`) in `prod` |
| *Optional: Application Gateway WAF_v2* | *—* | *—* | *`+$250–$300`* | Enabled only when `edgeMode = 'app-gateway-waf'` |
| **Total (default `edgeMode = 'direct'`)** | **`~$50–$75 / mo`** | **`~$165–$200 / mo`** | **`~$370–$490 / mo`** | — |

### Key Overrun Risks & Mitigations

- **PostgreSQL `japaneast` General Purpose hourly cost in `dev`:** Because `japaneast` does not offer Burstable (`Basv2`) SKUs,[^pg-overview] stop the `dev` PostgreSQL Flexible Server during inactive stretches (`az postgres flexible-server stop` stops compute billing immediately for up to 7 days), or deploy disposable `dev` stacks in `japanwest` with `Basv2` and delete the Resource Group when done.
- **ACA Environment Private Endpoint management fee:** Enabling a Private Endpoint on the Container Apps Environment incurs a Dedicated plan management fee (`~$65–$75/month`) even when using only Consumption profiles. Do not attach an environment Private Endpoint unless pairing with Front Door Premium (`$330/month`) in enterprise `prod`.
- **Managed `ME_*` resources from custom VNet:** Deleting the Container Apps Environment cleans up its managed `ME_*` Resource Group (LB and Public IPs); always tear down entire disposable `dev` Resource Groups (`az group delete`) to leave zero residual billing.
- **Consumption Budget alerts:** Provision `avm/res/consumption/budget/rg-scope` alerting at `50%` / `75%` / `100%` of the configured environment budget.

---

## 4. 4-Layer Security, Tenant RLS, and Option B Downstream Blueprint

Matching [ADR-0002](./0002-standard-architecture.md) and [ADR-0004](./0004-aws-standard-architecture.md), the Azure Standard architecture enforces **four independent defense-in-depth layers**:

```text
Browser / Tauri
  │  HTTPS (TLS 1.2/1.3, Better Auth HttpOnly Session Cookie)
  ▼
[Edge: ACA External HTTPS Ingress (default) | Optional App Gateway WAF_v2 (prod)]
  ▼
[VNet: snet-aca (/23, delegated to Microsoft.App/environments)]
  ├─ Container App: `web` (apps/web SvelteKit BFF, external: true, UAMI `id-web`)
  │    1. Validates session in PostgreSQL `auth` schema (`auth_user`)
  │    2. Signs short-lived 60s HMAC-SHA256 JWT (`x-app-user-token`: sub, email, tid)
  │    3. Calls `http://api` via Container Apps built-in Envoy proxy ($0)
  │
  └─ Container App: `api` (apps/api Rust Connect RPC / Axum, external: false, UAMI `id-api`)
       Layer 1: Internal-only ingress (`external: false`) — 404 from internet & outside ACA env
       Layer 2: ACA environment Envoy boundary (+ optional `INTERNAL_API_KEY` header)
       Layer 3: Verifies `x-app-user-token` HMAC-SHA256 + checks `app.tenant_memberships`
       Layer 4: Opens TX -> `SELECT set_config('app.current_tenant_id', $1, true)`
  │  Private VNet + Private DNS (privatelink.postgres.database.azure.com)
  │  TLS 1.3 (`sslmode=verify-full` + Azure Root CA bundle)
  ▼
[VNet: snet-pg (/27, delegated to Microsoft.DBforPostgreSQL/flexibleServers)]
  └─ Azure Database for PostgreSQL 18 Flexible Server (Zero Public IP)
       └─ `app` schema accessed as `app_user` (`NOSUPERUSER NOBYPASSRLS`)
          with `ENABLE` & `FORCE ROW LEVEL SECURITY` on all tenant-scoped tables
```

### 4.1 Layer 1: Network Boundary (Private VNet & Internal-Only API)

- **Zero Public IP on PostgreSQL:** `publicNetworkAccess: 'Disabled'`; reachable exclusively over `snet-pg` via Private DNS Zone linked to the VNet. NSGs restrict `snet-pg` inbound port `5432` strictly to `snet-aca`.
- **Internal-only `apps/api`:** Configured with `ingress.external: false` (and never referenced by any environment-level HTTP route rule), ensuring requests from the public internet or even elsewhere in the VNet receive HTTP `404` at the Envoy boundary.[^aca-connect-apps]

### 4.2 Layer 2: Service-to-Service Isolation (Built-in Envoy Proxy)

- `apps/web` calls `http://api` inside the same Container Apps Environment; DNS resolves to the environment's internal Envoy proxy so traffic never leaves the environment.[^aca-connect-apps]
- Because `apps/web` skips the GCP metadata ID-token helper outside GCP, `apps/web/src/lib/server/standard/api-client.ts` works unmodified on Azure. An optional `INTERNAL_API_KEY` header may be layered on top of the mandatory Layer 3 signed JWT.

### 4.3 Layer 3: Signed User Assertion & Tenant Membership Verification

Identical to [ADR-0002](./0002-standard-architecture.md) and [ADR-0004](./0004-aws-standard-architecture.md): `apps/web` signs a 60-second HMAC-SHA256 JWT (`x-app-user-token` with `sub`, `email`, fail-closed `email_verified`, optional `tid`) with `INTERNAL_API_JWT_SECRET` from Key Vault; `apps/api` verifies signature/expiry, accepts pending email invitations when `email_verified` is `true`, and confirms tenant membership in `app.tenant_memberships`. Organization tenants (`--create-tenant` via the `api-migrate` Container Apps Job), member/invitation management RPCs, and the `autoCreatePersonalTenant` Bicep parameter (`AUTO_CREATE_PERSONAL_TENANT`, default `true`) follow [ADR-0002](./0002-standard-architecture.md).

### 4.4 Layer 4: PostgreSQL 18 Schema, Role & Row-Level Security (RLS) Isolation

| PostgreSQL Role | Used By | Privileges | RLS Bypass? |
| :--- | :--- | :--- | :--- |
| `pgadmin` (server admin) | One-off `db-bootstrap` Job only | Bootstraps `auth`/`app`/`migrations` schemas & least-privilege roles (never used at runtime) | Admin |
| `migrator` | One-off `api-migrate` Job (`sqlx`) | Schema owner / DDL on `app`, `auth`, and `migrations` (`search_path = migrations`) | Owner (never used by runtime apps) |
| `auth_user` | `apps/web` (Better Auth) | DML only on `auth.*`; **zero access to `app.*`** | `NOSUPERUSER NOBYPASSRLS` |
| `app_user` | `apps/api` (Rust `sqlx`) | DML only on `app.*`; **zero access to `auth.*`** | `NOSUPERUSER NOBYPASSRLS` |

Every tenant-scoped table enforces `ENABLE` & `FORCE ROW LEVEL SECURITY` with fail-closed policies (`tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid`) and transaction-local `SELECT set_config('app.current_tenant_id', $1, true)`.[^postgres-rls]

### 4.5 Option B Downstream Blueprint: Pure Passwordless Microsoft Entra Managed Identity DB Auth

This template ships with **Option A** (`SCRAM-SHA-256` + Key Vault UAMI secret references) to preserve zero-fork compatibility across GCP, AWS, and Azure. Downstream teams adopting Azure exclusively who wish to disable local PostgreSQL passwords entirely (`passwordAuth: 'Disabled'`) can implement **Option B** as follows:[^pg-entra-mi]

1. **Infrastructure (Bicep / PostgreSQL Flexible Server):**
   - Set `authConfig.activeDirectoryAuth = 'Enabled'` and `authConfig.passwordAuth = 'Disabled'`.
   - Assign a Microsoft Entra admin (e.g., `id-migrate` UAMI or an Entra DBA group) via `administrators` on `avm/res/db-for-postgre-sql/flexible-server`.
   - Attach dedicated User-Assigned Managed Identities (`id-web`, `id-api`, `id-migrate`) to `web`, `api`, and the migration Jobs (already provisioned separately by this template).
2. **Database Bootstrap (`db-bootstrap` Job):**
   - Authenticate as the Entra admin using an Entra access token (scope `https://ossrdbms-aad.database.windows.net/.default`) as the PostgreSQL password.
   - Map each UAMI to its least-privilege PostgreSQL role using Azure's `pgaadauth_create_principal(role_name, is_admin, is_mfa)` (or `pgaadauth_create_principal_with_oid(role_name, principal_oid, 'service', false, false)`), preserving `NOSUPERUSER NOBYPASSRLS` on `auth_user` (`id-web`) and `app_user` (`id-api`) and schema ownership on `migrator` (`id-migrate`).
3. **Runtime Token Refresh in `apps/web` (`auth-db.ts`):**
   - Use `@azure/identity`'s `ManagedIdentityCredential({ clientId: process.env.AZURE_CLIENT_ID })` (or Container Apps' local `IDENTITY_ENDPOINT` + `IDENTITY_HEADER` HTTP endpoint) to fetch tokens for `https://ossrdbms-aad.database.windows.net/.default`.
   - Pass an async `password: async () => getAzurePgToken()` callback into `pg.Pool` so every newly opened connection transparently receives a fresh cached token (refresh ~5 minutes before the ~60-minute expiry) and set `maxLifetimeSeconds` (e.g., 2700s) to recycle connections cleanly.
4. **Runtime Token Refresh in `apps/api` (Rust `sqlx::PgPool`):**
   - Fetch the Managed Identity token from Container Apps' `IDENTITY_ENDPOINT` (`GET $IDENTITY_ENDPOINT?api-version=2019-08-01&resource=https://ossrdbms-aad.database.windows.net&client_id=$AZURE_CLIENT_ID` with header `X-IDENTITY-HEADER: $IDENTITY_HEADER`) using `reqwest` (or `azure_identity`).
   - Run a lightweight background Tokio task that refreshes the token every 45 minutes and updates `PgPool::set_connect_options(...)` (with `PgPoolOptions::max_lifetime(Duration::from_secs(2700))`) so all pooled connections authenticate passwordlessly with zero downtime and zero Key Vault DB password rotation overhead.

---

## 5. Access Control, Multi-Provider Login, E2E Auth, and Local Development

- **Multi-Provider Login (`/login`):** Identical to [ADR-0005](./0005-azure-light-architecture.md) — dynamically registers **Microsoft Entra ID (Workforce)** and/or **Google OAuth 2.0** (and Cognito) from environment variables; Entra External ID (CIAM) is not verified in this template.
- **Allowlist & E2E Guardrail:** Retains `AUTH_ACCESS_MODE` (`allowlist` default | `open`), `ALLOWED_EMAILS`, and `ALLOWED_DOMAINS`. `ENABLE_E2E_PASSWORD_AUTH="false"` is enforced in `prod` `.bicepparam` and CI checks.
- **Local Development:** Fully shared with [ADR-0002](./0002-standard-architecture.md) and [ADR-0004](./0004-aws-standard-architecture.md) via `docker compose --profile standard up -d` (PostgreSQL 18 + `docker/postgres/initdb.d/`).

---

## 6. Azure Bicep + AVM Layout (`infra/azure/standard/`)

Symmetric with [infra/gcp/standard/](../../infra/gcp/standard/) and [infra/aws/standard/](../../infra/aws/standard/) so `bun run init --cloud=azure --variant=standard` promotes `infra/azure/standard/` directly into `infra/` in alignment with OKF v0.3 governance:[^okf-spec-v03]

- `bicepconfig.json` — Strict Bicep linter rules and `br/public` MCR alias.
- `main.bicep` — Resource-group-scoped composition root using User-Defined Types, `@secure()`, and verified AVM modules:
  - `br/public:avm/res/network/network-security-group:0.5.4` — NSGs for `snet-aca` and `snet-pg` (allowing TCP `5432` exclusively from `snet-aca`)
  - `br/public:avm/res/network/virtual-network:0.10.2` — VNet (`10.0.0.0/16`) with delegated `snet-aca` (`/23`) and `snet-pg` (`/27`)
  - `br/public:avm/res/network/private-dns-zone:0.8.1` — `privatelink.postgres.database.azure.com` linked to the VNet
  - `br/public:avm/res/operational-insights/workspace:0.16.2` + optional `br/public:avm/res/insights/component:0.8.0` — Log Analytics & Application Insights
  - `br/public:avm/res/managed-identity/user-assigned-identity:0.6.0` — Dedicated UAMIs (`id-web`, `id-api`, `id-migrate`, and `id-deploy` with GitHub Actions OIDC Federated Identity Credentials)
  - `br/public:avm/res/container-registry/registry:0.13.3` — ACR (`Basic` dev / `Standard` or `Premium` prod, `anonymousPullEnabled: false`)
  - `br/public:avm/res/key-vault/vault:0.15.0` — Key Vault Standard (`enableRbacAuthorization: true`, `enablePurgeProtection: true`)
  - `br/public:avm/res/db-for-postgre-sql/flexible-server:0.16.2` — PostgreSQL 18 Flexible Server (Private VNet Integration, `publicNetworkAccess: 'Disabled'`, `require_secure_transport = ON`, `ssl_min_protocol_version = TLSv1.3`, `password_encryption = SCRAM-SHA-256`)
  - `br/public:avm/res/app/managed-environment:0.17.1` — VNet-injected Container Apps Environment (Workload Profiles v2, Consumption profile, optional `zoneRedundant: true` in `prod`)
  - `br/public:avm/res/app/container-app:0.23.1` — `web` (`external: true` under `edgeMode = 'direct'`, Key Vault secret refs) and `api` (`external: false` internal-only, Key Vault secret refs)
  - `br/public:avm/res/app/job:0.7.2` — Manual-trigger `db-bootstrap` and `api-migrate` Container Apps Jobs
  - `br/public:avm/res/consumption/budget/rg-scope:0.1.0` — Environment spend alerts
  - *Optional (`edgeMode = 'app-gateway-waf'`):* `br/public:avm/res/network/application-gateway-web-application-firewall-policy:0.3.0` + `br/public:avm/res/network/application-gateway:0.10.0`
- `main.dev.bicepparam` / `main.prod.bicepparam` — Environment parameter files (`japaneast` default; documented `japanwest` Burstable `Basv2` override for cost-minimized `dev`).
- `README.md` — Deployment, Job execution order (`db-bootstrap` -> `api-migrate` -> rollout), PostgreSQL stop/start cost control, and Resource Group teardown instructions.

---

## 7. Live Verification Record

- **Status:** **Verified & Accepted** on `2026-11-30` in `japaneast` ([Issue #117](https://github.com/theta-mynd/agent-ready-app-template/issues/117), parent [Issue #55](https://github.com/theta-mynd/agent-ready-app-template/issues/55)).
- **Verified Behaviors:**
  - Provisioned the full VNet (`10.0.0.0/16`), delegated subnets (`snet-aca` `/23`, `snet-pg` `/27`), NSGs, Private DNS Zone (`privatelink.postgres.database.azure.com`), PostgreSQL 18 Flexible Server (`Standard_D2ds_v5`, `publicNetworkAccess: 'Disabled'`, `activeDirectoryAuth: 'Enabled'`), Key Vault, ACR, VNet-injected Container Apps Environment, `web` + internal `api` Container Apps, and `db-bootstrap` / `api-migrate` Container Apps Jobs via Azure Bicep + AVM.
  - Populated all 10 Key Vault secrets via `infra/azure/standard/scripts/bootstrap-secrets.sh` and built/pushed `apps/web` and `apps/api` (`linux/amd64` distroless) via ACR Tasks (`az acr build --platform linux/amd64`).
  - Executed `infra/azure/standard/scripts/run-jobs.sh` sequentially: both `db-bootstrap` (creating `migrator`, `auth_user`, `app_user` roles and `auth`/`app` schemas) and `api-migrate` (`sqlx --migrate-only`) succeeded over Private VNet + TLS 1.3 `sslmode=verify-full` verified against `/certs/azure-pg-root-ca.pem`.
  - Verified `GET /api/health` (`{"status":"ok","architecture":"standard","api":"configured","authDb":"configured"}`), security headers, internal `api` (`external: false`) returning `404` from the public internet, interactive **Microsoft Entra ID (Workforce)** login with Better Auth PostgreSQL DB sessions (`auth` schema), and tenant-scoped `FORCE ROW LEVEL SECURITY` Todo CRUD through the internal Rust Connect RPC API.
  - Verified clean Resource Group deletion and temporary Entra ID App Registration removal with zero residual billable resources.
- **Findings Fixed During Live Verification:**
  - **Step 1 placeholder port/probes (`infra/azure/standard/main.bicep`):** Added `useApiAppImage` / `useWebAppImage` guards so the initial `containerapps-helloworld` placeholder runs cleanly on port `80` without `/api/health` probes (preventing stale `Activating` Step 1 revisions).
  - **Migration-first rollout ordering (`infra/azure/standard/README.md`):** Aligned manual Step 4 instructions with `.github/workflows/deploy-azure-standard.yml` (wire Key Vault secret refs and Job images -> run `run-jobs.sh` -> roll out `api` and `web`) so `api` never starts before `db-bootstrap` creates `app_user`.
  - **Entra ID `optionalClaims.idToken` & Apple Silicon ACR Tasks builds:** Documented `xms_edov` / `verified_primary_email` optional claims and `az acr build --platform linux/amd64` in `infra/azure/standard/README.md`.

[^aca-waf-guide]: Architecture Best Practices for Azure Container Apps (Azure Well-Architected Framework)
[^aca-custom-vnet]: Virtual Network Configuration in Azure Container Apps (Subnets & Managed Resources)
[^aca-connect-apps]: Communicate Between Container Apps in Azure Container Apps (Internal Ingress & Envoy DNS)
[^aca-jobs]: Jobs in Azure Container Apps (Manual Triggers & Permissions)
[^aca-waf-appgw]: Protect Azure Container Apps with Web Application Firewall on Application Gateway
[^pg-overview]: Azure Database for PostgreSQL Flexible Server Overview & Regional SKU Availability
[^pg-version-policy]: Azure Database for PostgreSQL Flexible Server Version Policy (PostgreSQL 18 GA)
[^pg-vnet-private]: Network with Private Access (Virtual Network Integration) in Azure Database for PostgreSQL
[^pg-tls]: Transport Layer Security (TLS) and Root CAs in Azure Database for PostgreSQL
[^pg-entra-mi]: Connect with Managed Identity in Azure Database for PostgreSQL Flexible Server
[^better-auth-postgres]: Better Auth PostgreSQL Database Adapter
[^postgres-rls]: PostgreSQL Row Security Policies (RLS)
[^roadmap-azure-issue]: Roadmap: Add Azure architecture support (Light & Standard with Azure Bicep)
[^okf-spec-v03]: Open Knowledge Format (OKF) v0.3 Specification
