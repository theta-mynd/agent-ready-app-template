# infra/azure/light

Azure Bicep + Azure Verified Modules (AVM) Infrastructure as Code for the **Light** architecture on Microsoft Azure (`japaneast`, `<$10/month`, `minReplicas = 0`, scale-to-zero: Container Apps Consumption, Cosmos DB for NoSQL Serverless, Key Vault RBAC, and Microsoft Entra ID).

## Provisioned Resources

All resources are deployed at **Resource Group scope** (`targetScope = 'resourceGroup'`) using official AVM modules from `br/public`:

- **Log Analytics Workspace (`avm/res/operational-insights/workspace:0.16.2`):** `PerGB2018` with 30-day retention (5 GB/month free tier).
- **User-Assigned Managed Identities (`avm/res/managed-identity/user-assigned-identity:0.6.0`):**
  - `id-web`: Runtime identity for `apps/web` (`AcrPull`, `Key Vault Secrets User`, and Cosmos DB `Built-in Data Contributor`).
  - `id-deploy` *(optional)*: GitHub Actions OIDC identity (`githubOidc.enabled = true`) with Federated Identity Credentials scoped to your repository and GitHub Environment (`AcrPush`).
- **Azure Container Registry (`avm/res/container-registry/registry:0.13.3`):** `Basic` SKU (`~$5/month`, 10 GiB included), `acrAdminUserEnabled: false`, `anonymousPullEnabled: false`, `AcrPull` granted to `id-web` and `AcrPush` to `id-deploy`.
- **Azure Key Vault (`avm/res/key-vault/vault:0.15.0`):** `standard` SKU, Azure RBAC (`enableRbacAuthorization: true`), soft delete (90 days), and purge protection enabled; `Key Vault Secrets User` granted to `id-web`.
- **Azure Cosmos DB for NoSQL (`avm/res/document-db/database-account:0.21.2`):** `capacityMode: 'Serverless'` (`$0` idle), `disableLocalAuthentication: true`, `disableKeyBasedMetadataWriteAccess: true`, database `app`, container `todos` partitioned by `/userId`, and data-plane RBAC `Cosmos DB Built-in Data Contributor` (`00000000-0000-0000-0000-000000000002`) assigned to `id-web`.
- **Azure Container Apps Environment (`avm/res/app/managed-environment:0.17.1`):** Workload Profiles v2 with **Consumption-only** profile on Azure Managed Network (no VNet, no NAT Gateway, no Private Endpoint, `zoneRedundant: false`, connected to Log Analytics).
- **Azure Container App (`avm/res/app/container-app:0.23.1`):** `apps/web` (`linux/amd64`, `minReplicas: 0`, `maxReplicas: 2` dev / `5` prod, `external: true`, `allowInsecure: false`, `targetPort: 8080`, `/api/health` readiness & liveness probes, two-step Key Vault secret references, and `ENABLE_E2E_PASSWORD_AUTH` forced to `"false"` in `prod`).
- **Azure Consumption Budget (`avm/res/consumption/budget/rg-scope:0.1.0`):** Conditionally provisioned when `budget.alertEmail` is non-empty (default `$10` monthly alerts at 50% / 80% / 100%).

## Prerequisites

- [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) with Bicep CLI (`az bicep install` / `az bicep version`)
- Docker with `buildx` support (for building `--platform linux/amd64` container images)
- An Azure subscription where you hold `Owner` (or `Contributor` + `User Access Administrator`) on the target Resource Group for initial RBAC provisioning

```bash
az login
az account set --subscription "<YOUR_SUBSCRIPTION_ID>"

# Create the target Resource Group in japaneast
az group create \
  --name rg-agentapp-dev-japaneast \
  --location japaneast
```

## Bootstrap Workflow (Two-Step Key Vault Secret Mount)

Azure Container Apps validates Key Vault secret references at revision creation time and fails if a referenced secret does not yet exist in Key Vault. Use the two-step workflow below (matching the GCP Terraform bootstrap pattern):

### 1. Preview & Deploy Initial Infrastructure (`enableKeyVaultSecretRefs = false`)

Review and customize a local copy (or pass CLI overrides) without committing real secrets or tenant IDs:

```bash
# Preview changes with what-if
az deployment group what-if \
  --resource-group rg-agentapp-dev-japaneast \
  --template-file infra/azure/light/main.bicep \
  --parameters infra/azure/light/main.dev.bicepparam

# Initial bootstrap deploy (deploys placeholder container + all core Azure resources)
az deployment group create \
  --resource-group rg-agentapp-dev-japaneast \
  --name azure-light-bootstrap \
  --template-file infra/azure/light/main.bicep \
  --parameters infra/azure/light/main.dev.bicepparam
```

Capture the deployment outputs:

```bash
APP_URL=$(az deployment group show -g rg-agentapp-dev-japaneast -n azure-light-bootstrap --query properties.outputs.appUrl.value -o tsv)
ACR_NAME=$(az deployment group show -g rg-agentapp-dev-japaneast -n azure-light-bootstrap --query properties.outputs.containerRegistryName.value -o tsv)
ACR_SERVER=$(az deployment group show -g rg-agentapp-dev-japaneast -n azure-light-bootstrap --query properties.outputs.containerRegistryLoginServer.value -o tsv)
KV_NAME=$(az deployment group show -g rg-agentapp-dev-japaneast -n azure-light-bootstrap --query properties.outputs.keyVaultName.value -o tsv)
```

### 2. Register Microsoft Entra ID Application (and/or Google OAuth 2.0)

Register a Microsoft Entra ID (Workforce) application with Web redirect URI `${APP_URL}/api/auth/callback/microsoft`:

```bash
APP_ID=$(az ad app create \
  --display-name "agent-ready-app-dev" \
  --sign-in-audience AzureADMyOrg \
  --web-redirect-uris "${APP_URL}/api/auth/callback/microsoft" \
  --query appId -o tsv)

MS_CLIENT_SECRET=$(az ad app credential reset \
  --id "$APP_ID" \
  --display-name "aca-light-dev" \
  --query password -o tsv)

# Enable verified-email optional claims on ID tokens so allowlist verification
# (`apps/web/src/lib/server/auth.ts`) receives `xms_edov` / `verified_primary_email`
cat <<'EOF' > /tmp/entra-optional-claims.json
{
  "idToken": [
    { "name": "email", "essential": false },
    { "name": "xms_edov", "essential": false },
    { "name": "verified_primary_email", "essential": false },
    { "name": "verified_secondary_email", "essential": false }
  ]
}
EOF
az ad app update --id "$APP_ID" --optional-claims @/tmp/entra-optional-claims.json
rm -f /tmp/entra-optional-claims.json

TENANT_ID=$(az account show --query tenantId -o tsv)
```

*(Optional)* For Google OAuth 2.0, add `${APP_URL}/api/auth/callback/google` as an Authorized Redirect URI in Google Cloud Console.

### 3. Populate Key Vault Secrets Out-of-Band

Grant your own user account `Key Vault Secrets Officer` on the vault if not already assigned, then store the secrets (never commit secret values to Git):

```bash
USER_OID=$(az ad signed-in-user show --query id -o tsv)
KV_ID=$(az keyvault show --name "$KV_NAME" --query id -o tsv)

az role assignment create \
  --assignee-object-id "$USER_OID" \
  --assignee-principal-type User \
  --role "Key Vault Secrets Officer" \
  --scope "$KV_ID"

# Required: 32+ byte random secret for Better Auth Stateless JWE cookies
BETTER_AUTH_SECRET=$(openssl rand -base64 36)
az keyvault secret set --vault-name "$KV_NAME" --name better-auth-secret --value "$BETTER_AUTH_SECRET" --output none

# Required when Microsoft Entra ID login is enabled
az keyvault secret set --vault-name "$KV_NAME" --name microsoft-client-secret --value "$MS_CLIENT_SECRET" --output none

# Optional: only when Google OAuth 2.0 is enabled (enableGoogleOAuthSecretRef = true)
# az keyvault secret set --vault-name "$KV_NAME" --name google-client-secret --value "REPLACE_WITH_GOOGLE_CLIENT_SECRET" --output none
```

### 4. Build & Push `apps/web` (`linux/amd64`) and Enable Key Vault Secret References

Azure Container Apps requires `linux/amd64` container images. On Apple Silicon / ARM64 hosts (where local QEMU emulation can lack AVX2 required by `oven/bun:1`), prefer **ACR Tasks** (`az acr build`) to build natively on Azure `linux/amd64` infrastructure:

```bash
IMAGE_TAG="$(git rev-parse --short HEAD)"
IMAGE_REF="${ACR_SERVER}/web:${IMAGE_TAG}"

# Recommended (especially on Apple Silicon / ARM64): build natively on Azure linux/amd64 via ACR Tasks.
# `az acr build` runs without BuildKit and cannot parse `FROM --platform=$BUILDPLATFORM`, so strip the flag first.
ACR_DOCKERFILE="$(mktemp)"
sed 's/^FROM --platform=\$BUILDPLATFORM /FROM /' apps/web/Dockerfile > "$ACR_DOCKERFILE"
az acr build \
  --registry "$ACR_NAME" \
  --platform linux/amd64 \
  --image "web:${IMAGE_TAG}" \
  --file "$ACR_DOCKERFILE" \
  apps/web

# Alternative on native x86_64 Docker hosts:
# az acr login --name "$ACR_NAME"
# docker buildx build --platform linux/amd64 --file apps/web/Dockerfile --tag "$IMAGE_REF" --push apps/web

# Preview & deploy apps/web with Key Vault secret references enabled
az deployment group what-if \
  --resource-group rg-agentapp-dev-japaneast \
  --template-file infra/azure/light/main.bicep \
  --parameters infra/azure/light/main.dev.bicepparam \
  --parameters \
    containerImage="$IMAGE_REF" \
    appUrl="$APP_URL" \
    enableKeyVaultSecretRefs=true \
    auth="{\"accessMode\":\"allowlist\",\"allowedEmails\":\"you@example.com\",\"allowedDomains\":\"\",\"microsoftClientId\":\"${APP_ID}\",\"microsoftTenantId\":\"${TENANT_ID}\",\"microsoftAuthority\":\"https://login.microsoftonline.com\",\"googleClientId\":\"\",\"enableGoogleOAuthSecretRef\":false,\"enableE2ePasswordAuth\":false}"

az deployment group create \
  --resource-group rg-agentapp-dev-japaneast \
  --name azure-light-app \
  --template-file infra/azure/light/main.bicep \
  --parameters infra/azure/light/main.dev.bicepparam \
  --parameters \
    containerImage="$IMAGE_REF" \
    appUrl="$APP_URL" \
    enableKeyVaultSecretRefs=true \
    auth="{\"accessMode\":\"allowlist\",\"allowedEmails\":\"you@example.com\",\"allowedDomains\":\"\",\"microsoftClientId\":\"${APP_ID}\",\"microsoftTenantId\":\"${TENANT_ID}\",\"microsoftAuthority\":\"https://login.microsoftonline.com\",\"googleClientId\":\"\",\"enableGoogleOAuthSecretRef\":false,\"enableE2ePasswordAuth\":false}"

# Smoke check
curl -fsSL "${APP_URL}/api/health"
```

## Keyless CI/CD Deployment (GitHub Actions + OIDC)

[`.github/workflows/deploy-azure-light.yml`](../../../.github/workflows/deploy-azure-light.yml) authenticates to Azure via `azure/login@v2` using Workload Identity Federation (zero client secrets), builds `apps/web` for `linux/amd64`, pushes to ACR, runs `az deployment group what-if`, deploys `infra/azure/light/main.bicep`, and verifies `/api/health`.

### 1. Provision `id-deploy` OIDC Identity & Resource Group RBAC

Deploy with `githubOidc.enabled = true` and `githubOidc.repository = "<owner>/<repo>"`, then grant `id-deploy` Resource Group deployment roles (scoped strictly to the target Resource Group):

```bash
DEPLOY_CLIENT_ID=$(az deployment group show -g rg-agentapp-dev-japaneast -n azure-light-bootstrap --query properties.outputs.deployIdentityClientId.value -o tsv)
DEPLOY_PRINCIPAL_ID=$(az deployment group show -g rg-agentapp-dev-japaneast -n azure-light-bootstrap --query properties.outputs.deployIdentityPrincipalId.value -o tsv)
RG_ID=$(az group show -n rg-agentapp-dev-japaneast --query id -o tsv)

az role assignment create \
  --assignee-object-id "$DEPLOY_PRINCIPAL_ID" \
  --assignee-principal-type ServicePrincipal \
  --role "Contributor" \
  --scope "$RG_ID"

# Needed so incremental Bicep re-deployments can evaluate idempotent RBAC roleAssignments
az role assignment create \
  --assignee-object-id "$DEPLOY_PRINCIPAL_ID" \
  --assignee-principal-type ServicePrincipal \
  --role "Role Based Access Control Administrator" \
  --scope "$RG_ID"
```

### 2. Configure GitHub Environment Variables / Secrets

Under **Settings -> Environments -> `dev` (or `prod`)**, configure:

| Name | Required | Description |
|---|---|---|
| `AZURE_CLIENT_ID` | Yes | `deployIdentityClientId` output (`id-deploy`) |
| `AZURE_TENANT_ID` | Yes | Microsoft Entra ID tenant ID |
| `AZURE_SUBSCRIPTION_ID` | Yes | Target Azure subscription ID |
| `AZURE_RESOURCE_GROUP` | Yes | Target Resource Group name (e.g. `rg-agentapp-dev-japaneast`) |
| `AZURE_APP_URL` | No | Overrides `appUrl` (defaults to existing Container App HTTPS URL) |
| `AZURE_AUTH_JSON` | No | Optional JSON object overriding `auth` parameter (non-secret values only) |

### 3. Production Branch Guard & Environment Protection Rules

- **Workflow default-branch guard (`prod`):** When `environment` is `prod`, `.github/workflows/deploy-azure-light.yml` checks `GITHUB_REF == refs/heads/<default_branch>` as its first step before running `azure/login` (`dev` deployments remain allowed from any branch). The guard catches a mistaken ref selection; a `workflow_dispatch` run uses the workflow file from the selected ref, so the guard alone does not enforce the restriction.
- **Recommended GitHub Environment rules (`prod`):** Under **Settings -> Environments -> `prod`**, restrict **Deployment branches and tags** to the repository's default branch (e.g., `main`) and optionally configure **Required reviewers**. This Environment rule is what enforces the restriction: the Azure federated credential is bound to the `prod` Environment, so a run that GitHub does not admit to that Environment cannot obtain the production credentials.

## Local Validation

Validate Bicep compilation, linting, and `.bicepparam` files locally with zero errors and zero warnings:

```bash
az bicep build --file infra/azure/light/main.bicep --outfile /tmp/azure-light.json
az bicep lint --file infra/azure/light/main.bicep
az bicep build-params --file infra/azure/light/main.dev.bicepparam --outfile /tmp/azure-light-dev.params.json
az bicep build-params --file infra/azure/light/main.prod.bicepparam --outfile /tmp/azure-light-prod.params.json
rm -f /tmp/azure-light*.json
```

## Teardown

Remove all provisioned Light resources cleanly by deleting the Resource Group:

```bash
az group delete --name rg-agentapp-dev-japaneast --yes --no-wait
```

> **Key Vault Purge Protection Note:** Because `enablePurgeProtection: true` and `enableSoftDelete: true` are enabled per Azure security baselines, the deleted Key Vault enters soft-deleted state for 90 days (at `$0` cost) and its exact vault name cannot be reused until the retention period expires. Changing `projectName` or deploying into a new Resource Group generates a new deterministic suffix automatically.
