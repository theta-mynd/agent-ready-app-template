# Azure Standard Infrastructure (Bicep + AVM)

Production-oriented **Standard** multi-service architecture on Microsoft Azure, composed with [Azure Verified Modules (AVM)](https://azure.github.io/Azure-Verified-Modules/):

- **VNet (`10.0.0.0/16`) & NSGs:** Delegated `snet-aca` (`/23`, `Microsoft.App/environments`), delegated `snet-pg` (`/27`, `Microsoft.DBforPostgreSQL/flexibleServers`, NSG restricts TCP `5432` strictly to `snet-aca`), Private DNS Zone (`privatelink.postgres.database.azure.com`), and optional `snet-appgw` (`/26`).
- **VNet-injected Azure Container Apps (Workload Profiles v2, Consumption profile):**
  - `web` (`apps/web`, SvelteKit `adapter-bun`, `linux/amd64`, external HTTPS ingress `allowInsecure: false`, `ARCHITECTURE_VARIANT=standard`).
  - `api` (`apps/api`, Rust Connect RPC / Axum / `sqlx`, `linux/amd64`, **internal-only ingress** `external: false` reachable only at `http://<api-app-name>` via built-in Envoy mesh).
  - Manual-trigger **Container Apps Jobs** (`db-bootstrap`, `api-migrate`) running inside the same VNet.
- **Azure Database for PostgreSQL 18 Flexible Server:** Private VNet Integration (`publicNetworkAccess: 'Disabled'`, zero Public IP), TLS 1.3 (`require_secure_transport = ON`, `ssl_min_protocol_version = TLSv1.3`), `SCRAM-SHA-256`, initial database `app`, and 4-layer security with `FORCE ROW LEVEL SECURITY` (`migrator`, `auth_user`, `app_user`).
- **Least-Privilege Identities & Secrets:** Dedicated User-Assigned Managed Identities (`id-web`, `id-api`, `id-migrate`, optional `id-deploy` with GitHub Actions OIDC), ACR (`acrAdminUserEnabled: false`, `anonymousPullEnabled: false`, `AcrPull`), and Key Vault Standard (`enableRbacAuthorization: true`, `enablePurgeProtection: true`, `Key Vault Secrets User`).
- **Configurable Edge Mode (`edgeMode`):**
  - `'direct'` (default): External ACA HTTPS ingress for `web`; internal-only `api`.
  - `'app-gateway-waf'`: Internal-only ACA Environment + Private DNS Zone + Public IP + **Application Gateway WAF_v2** (OWASP 3.2 Prevention).

---

## Prerequisites

- [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) (`az`) with Bicep CLI (`az bicep version`)
- Docker Buildx capable of building `linux/amd64` images (Azure Container Apps requires `linux/amd64`)
- Logged-in Azure session (`az login` and `az account set --subscription <SUBSCRIPTION_ID>`)
- **Key Vault Secrets Officer** role (or equivalent) on the target Resource Group for the operator performing Step 2 secret bootstrap

---

## Regional SKU & Dev Cost Options

| Profile | Parameter File | Region | PostgreSQL SKU | Estimated Monthly Cost |
| :--- | :--- | :--- | :--- | :--- |
| **`dev` (default)** | [`main.dev.bicepparam`](./main.dev.bicepparam) | `japaneast` | `GeneralPurpose` (`Standard_D2ds_v5`, HA Disabled) | `~$165–$200 / mo` |
| **`dev` (cost-optimized)** | [`main.dev.japanwest.bicepparam`](./main.dev.japanwest.bicepparam) | `japanwest` | `Burstable` (`Standard_B2als_v2`, HA Disabled) | `~$50–$75 / mo` |
| **`prod` (HA)** | [`main.prod.bicepparam`](./main.prod.bicepparam) | `japaneast` | `GeneralPurpose` (`Standard_D2ds_v5`, `ZoneRedundant` HA) | `~$370–$490 / mo` (`+$250–$300` with `app-gateway-waf`) |

> **Note:** Microsoft Azure does not offer PostgreSQL Burstable (`Basv2`) SKUs in `japaneast`. Use `main.dev.japanwest.bicepparam` for lower-cost always-on `dev`, or stop the `japaneast` `dev` PostgreSQL server when idle (see [Dev Cost Control](#dev-cost-control-stopstart-postgresql) below).

---

## Step-by-Step Deployment (Two-Step Key Vault Secret Bootstrap)

Container Apps rejects Key Vault secret references until the referenced secrets exist in Key Vault. Deploy with `enableKeyVaultSecretRefs=false` first, populate secrets, then redeploy with `enableKeyVaultSecretRefs=true`.

### 1. Create Resource Group and Deploy Base Stack (Step 1)

```bash
RG="rg-agentapp-dev"
LOCATION="japaneast"
PG_ADMIN_PASSWORD="$(openssl rand -base64 32 | tr -dc 'A-Za-z0-9_-' | head -c 32)"

az group create --name "$RG" --location "$LOCATION"

# Preview changes with what-if
az deployment group what-if \
  --resource-group "$RG" \
  --parameters infra/azure/standard/main.dev.bicepparam \
  --parameters postgresAdminPassword="$PG_ADMIN_PASSWORD"

# Deploy base resources (enableKeyVaultSecretRefs = false)
az deployment group create \
  --resource-group "$RG" \
  --name azure-standard-step1 \
  --parameters infra/azure/standard/main.dev.bicepparam \
  --parameters postgresAdminPassword="$PG_ADMIN_PASSWORD"
```

Capture deployment outputs:

```bash
eval "$(az deployment group show -g "$RG" -n azure-standard-step1 --query properties.outputs -o json | jq -r '
  "ACR_NAME=" + (.acrName.value | @sh),
  "ACR_LOGIN_SERVER=" + (.acrLoginServer.value | @sh),
  "KV_NAME=" + (.keyVaultName.value | @sh),
  "PG_FQDN=" + (.postgresFqdn.value | @sh),
  "WEB_APP=" + (.webAppName.value | @sh),
  "API_APP=" + (.apiAppName.value | @sh),
  "DB_BOOTSTRAP_JOB=" + (.dbBootstrapJobName.value | @sh),
  "API_MIGRATE_JOB=" + (.apiMigrateJobName.value | @sh)
')"
```

### 2. Register Microsoft Entra ID Application & Populate Key Vault Secrets (Step 2)

Register a Microsoft Entra ID (Workforce) application with Web redirect URI `${WEB_URL}/api/auth/callback/microsoft` and enable verified-email ID token optional claims (`email`, `xms_edov`, `verified_primary_email`, `verified_secondary_email`) so allowlist verification accepts verified users (see `infra/azure/light/README.md` §2 for the exact `az ad app create` + `az ad app update --optional-claims` commands).

Grant your signed-in operator user `Key Vault Secrets Officer` on `$KV_NAME` if not already assigned (allow ~30–60s for RBAC propagation), then run the idempotent helper script:

```bash
KEY_VAULT_NAME="$KV_NAME" \
POSTGRES_FQDN="$PG_FQDN" \
PG_ADMIN_PASSWORD="$PG_ADMIN_PASSWORD" \
MICROSOFT_CLIENT_SECRET="<your-entra-client-secret>" \
  ./infra/azure/standard/scripts/bootstrap-secrets.sh
```

This creates/preserves:
- `pg-admin-password`, `pg-migrator-password`, `pg-auth-user-password`, `pg-app-user-password`
- `migrator-database-url`, `auth-database-url`, `api-database-url` (all configured with `sslmode=verify-full&sslrootcert=/certs/azure-pg-root-ca.pem`)
- `better-auth-secret`, `internal-api-jwt-secret`
- Optional `microsoft-client-secret` / `google-client-secret`

### 3. Build & Push `linux/amd64` Images to ACR

On Apple Silicon / ARM64 hosts (where local QEMU emulation can lack AVX2 required by `oven/bun:1`), prefer **ACR Tasks** (`az acr build`) to build natively on Azure `linux/amd64` infrastructure:

```bash
TAG="$(git rev-parse --short HEAD)"

# Recommended (especially on Apple Silicon / ARM64): build natively on Azure linux/amd64 via ACR Tasks.
# `az acr build` runs without BuildKit and cannot parse `FROM --platform=$BUILDPLATFORM`, so strip the flag first
# and pass the architectures that BuildKit would otherwise set for apps/api/Dockerfile.
ACR_DOCKERFILES="$(mktemp -d)"
for app in web api; do
  sed 's/^FROM --platform=\$BUILDPLATFORM /FROM /' "apps/${app}/Dockerfile" > "${ACR_DOCKERFILES}/${app}.Dockerfile"
done
az acr build --registry "$ACR_NAME" --platform linux/amd64 --image "web:${TAG}" --file "${ACR_DOCKERFILES}/web.Dockerfile" apps/web
az acr build --registry "$ACR_NAME" --platform linux/amd64 --image "api:${TAG}" --file "${ACR_DOCKERFILES}/api.Dockerfile" \
  --build-arg BUILDARCH=amd64 --build-arg TARGETARCH=amd64 .

# Alternative on native x86_64 Docker hosts:
# az acr login --name "$ACR_NAME"
# docker buildx build --platform linux/amd64 --push -t "${ACR_LOGIN_SERVER}/web:${TAG}" -f apps/web/Dockerfile apps/web
# docker buildx build --platform linux/amd64 --push -t "${ACR_LOGIN_SERVER}/api:${TAG}" -f apps/api/Dockerfile .
```

### 4. Wire Key Vault Secret References, Run Migration Jobs (`db-bootstrap` -> `api-migrate`), and Roll Out Apps

Wire Key Vault secret references and migration Job images first, run `db-bootstrap` -> `api-migrate` so the `app_user` / `auth_user` roles and schemas exist, and then roll out `api` and `web` (mirroring `.github/workflows/deploy-azure-standard.yml`):

```bash
# 4a. Enable Key Vault secret references and point migration Jobs at the new images
az deployment group create \
  --resource-group "$RG" \
  --name azure-standard-step2-jobs \
  --parameters infra/azure/standard/main.dev.bicepparam \
  --parameters \
    enableKeyVaultSecretRefs=true \
    dbBootstrapContainerImage="${ACR_LOGIN_SERVER}/web:${TAG}" \
    apiMigrateContainerImage="${ACR_LOGIN_SERVER}/api:${TAG}"

# 4b. Run db-bootstrap and api-migrate sequentially inside the VNet
AZURE_RESOURCE_GROUP="$RG" \
DB_BOOTSTRAP_JOB_NAME="$DB_BOOTSTRAP_JOB" \
API_MIGRATE_JOB_NAME="$API_MIGRATE_JOB" \
  ./infra/azure/standard/scripts/run-jobs.sh

# 4c. Roll out apps/api and apps/web onto the bootstrapped & migrated database
az deployment group create \
  --resource-group "$RG" \
  --name azure-standard-step2-apps \
  --parameters infra/azure/standard/main.dev.bicepparam \
  --parameters \
    enableKeyVaultSecretRefs=true \
    webContainerImage="${ACR_LOGIN_SERVER}/web:${TAG}" \
    apiContainerImage="${ACR_LOGIN_SERVER}/api:${TAG}"
```

**Optional — Organization tenants (`autoCreatePersonalTenant`):** Defaults to `true` (`AUTO_CREATE_PERSONAL_TENANT=true` on the `api` Container App). Set `autoCreatePersonalTenant = false` in your `.bicepparam` for organization-only B2B deployments where users without a tenant see `/no-tenant` until invited. Create an organization tenant by starting the `api-migrate` Container Apps Job with a copy of its template that has different args:

```bash
CREATE_TENANT_TEMPLATE="$(mktemp)"
az containerapp job show --resource-group "$RG" --name "$API_MIGRATE_JOB" \
  --query properties.template --output json \
  | jq '.containers[0].args = ["--create-tenant", "Acme Corp", "--owner", "alice@example.com"]' \
  > "$CREATE_TENANT_TEMPLATE"

EXECUTION="$(az containerapp job start --resource-group "$RG" --name "$API_MIGRATE_JOB" \
  --yaml "$CREATE_TENANT_TEMPLATE" --query name --output tsv)"

# `job start` does not wait for the result: repeat until the status is Succeeded (or Failed)
az containerapp job execution show --resource-group "$RG" --name "$API_MIGRATE_JOB" \
  --job-execution-name "$EXECUTION" --query properties.status --output tsv
```

Do not use `az containerapp job start --args` here: `az` rejects values that start with `--`, and an override replaces the whole template of the execution, so the image and `DATABASE_URL` would be missing.

Verify the public `/api/health` endpoint:

```bash
WEB_URL="$(az deployment group show -g "$RG" -n azure-standard-step2-apps --query properties.outputs.webUrl.value -o tsv)"
curl -fsS "${WEB_URL}/api/health"
```

---

## GitHub Actions OIDC Deployment

The workflow [`.github/workflows/deploy-azure-standard.yml`](../../../.github/workflows/deploy-azure-standard.yml) deploys keyless via `azure/login@v2` OIDC:

1. Enable `githubOidc.enabled = true` with your `owner/repo` and GitHub Environment (`dev` / `prod`), then grant `id-deploy` `Contributor` on the target Resource Group (plus `User Access Administrator` / RBAC role if managing role assignments in CI).
2. Configure GitHub Environment variables/secrets for `dev` and `prod`:
   - `AZURE_CLIENT_ID` (`deployIdentityClientId` output)
   - `AZURE_TENANT_ID`
   - `AZURE_SUBSCRIPTION_ID`
   - `AZURE_RESOURCE_GROUP`
   - Optional overrides: `AZURE_STANDARD_LOCATION`, `AZURE_STANDARD_PUBLIC_APP_URL`, `AZURE_STANDARD_ALLOWED_EMAILS`, `AZURE_STANDARD_ALLOWED_DOMAINS`, `AZURE_STANDARD_MICROSOFT_CLIENT_ID`, `AZURE_STANDARD_MICROSOFT_TENANT_ID`, `AZURE_STANDARD_GOOGLE_CLIENT_ID`, `AZURE_STANDARD_BUDGET_EMAIL`
3. Trigger **Deploy Standard to Container Apps (Azure)** via `workflow_dispatch`. The workflow builds & pushes `linux/amd64` images, runs `what-if` + Bicep deployment for migration Jobs, executes `db-bootstrap` -> `api-migrate`, rolls out `web` & `api`, and smoke-checks `/api/health`.

### Production Branch Guard & Environment Protection Rules

- **Workflow default-branch guard (`prod`):** When `environment` is `prod`, `.github/workflows/deploy-azure-standard.yml` enforces `GITHUB_REF == refs/heads/<default_branch>` as its first step before running `azure/login` (`dev` deployments remain allowed from any branch). The guard catches a mistaken ref selection; a `workflow_dispatch` run uses the workflow file from the selected ref, so the guard alone does not enforce the restriction.
- **Recommended GitHub Environment rules (`prod`):** Under **Settings → Environments → `prod`**, restrict **Deployment branches and tags** to the repository's default branch (e.g., `main`) and optionally configure **Required reviewers**. This Environment rule is what enforces the restriction: the Azure federated credential is bound to the `prod` Environment, so a run that GitHub does not admit to that Environment cannot obtain the production credentials.

---

## Option B Downstream Hardening (Passwordless Entra Managed Identity DB Auth)

This template ships with **Option A** (`SCRAM-SHA-256` + Key Vault UAMI secret references) so `apps/web` and `apps/api` stay 100% cloud-agnostic across GCP, AWS, and Azure. Because dedicated UAMIs (`id-web`, `id-api`, `id-migrate`) and `activeDirectoryAuth: 'Enabled'` are already provisioned by `main.bicep`, downstream Azure-only projects can upgrade to **Option B** (pure passwordless Entra Managed Identity token auth with `passwordAuth: 'Disabled'`) by following the [upstream template's Azure Standard Option B blueprint](https://github.com/theta-mynd/agent-ready-app-template/blob/main/docs/adr/0006-azure-standard-architecture.md#45-option-b-downstream-blueprint-pure-passwordless-microsoft-entra-managed-identity-db-auth).

---

## Dev Cost Control (Stop/Start PostgreSQL)

Stopping an idle `dev` PostgreSQL Flexible Server suspends compute billing immediately (`$0` compute for up to 7 days, after which Azure automatically restarts it):

```bash
PG_NAME="$(az postgres flexible-server list -g "$RG" --query '[0].name' -o tsv)"

# Stop compute billing when idle
az postgres flexible-server stop --resource-group "$RG" --name "$PG_NAME"

# Start again before resuming dev/test work
az postgres flexible-server start --resource-group "$RG" --name "$PG_NAME"
```

---

## Teardown

Delete the entire Resource Group to remove all resources cleanly (including the Container Apps Environment's auto-managed `ME_*` Resource Group):

```bash
az group delete --name "$RG" --yes --no-wait
```

> **Note:** Key Vault has `enablePurgeProtection: true` and soft-delete enabled (`7` days in `dev`, `90` days in `prod`). Choose a new `appName` or wait out the retention window if recreating a vault with the exact same name in the same subscription.
