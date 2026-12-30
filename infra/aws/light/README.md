# AWS Light CDK (`infra/aws/light/`)

Standalone AWS CDK (TypeScript executed with `bun`) implementing the `<$10/month` scale-to-zero **AWS Light** architecture (CloudFront + OAC, Lambda Web Functions, Amazon Aurora DSQL, and Amazon Cognito Managed Login).

## Architecture & Stacks

| Stack | Region | Resources |
|---|---|---|
| `<Prefix>Data` | `ap-northeast-1` | Amazon Aurora DSQL cluster (IAM auth, public TLS endpoint, zero VPC) + versioned S3 `CodeBucket` scoped to Lambda Web Function revisions |
| `<Prefix>Edge` *(optional)* | `us-east-1` | CloudFront-scoped AWS WAFv2 Web ACL (when `wafMode != 'none'`) and ACM DNS-validated certificates for `<domain>` and `auth.<domain>` (when `domain` is configured) |
| `<Prefix>Auth` | `ap-northeast-1` | Amazon Cognito User Pool (Essentials, admin-only, MFA required: TOTP + Passkey) + Managed Login v2 prefix domain (when no custom domain is set) |
| `<Prefix>Web` | `ap-northeast-1` | Lambda Web Function (`nodejs26.x`), CloudFront Distribution + OAC (`always-amz-auth`) + CloudFront Function (`x-client-ip`, `x-viewer-host`, `x-viewer-proto`), Resource Policy (`Allow` distribution + explicit `Deny` others), optional CloudFront Flat-Rate Free subscription, Cognito App Client (`aws.cognito.signin.user.admin` + `/account/passkey` & `/account/passkey/callback` + `COGNITO_PASSKEY_MANAGEMENT_ENABLED=true`) + Secrets Manager + SSM runtime parameters (zero CloudFormation cycles), `BetterAuthSecret`, optional `GoogleOAuthSecret`, and `DbJob` Lambda Event Function |
| `<Prefix>Budget` | `ap-northeast-1` | AWS Budgets monthly alert (`$10` USD default; alerts at 50% / 80% / 100%) routed to SNS and optional email |
| `<Prefix>GithubOidc` *(optional)* | `ap-northeast-1` | Keyless GitHub Actions OIDC provider + least-privilege deploy role (skipped while `githubRepository` is still the placeholder) |

## Local Verification Commands

```bash
bun install
bun run check   # TypeScript typecheck
bun run lint    # Biome lint & format check
bun run test    # Vitest unit & CloudFormation template assertions
bun run synth   # Offline cdk synth (dev) + cdk-nag
bun run nag     # Summarize validation-report.json (exits non-zero on violations)
bun run synth -- -c env=prod
bun run nag
```

## Configuration Context Flags

Pass CDK context flags via `-c key=value` or customize presets in [`lib/config.ts`](./lib/config.ts):

- `env`: `dev` (default) | `prod`
- `wafMode`: `none` (default, `$0`) | `flat-rate-free` (`$0` with CloudFront Flat-Rate Free plan, max 5 custom WAF rules, no Rule Groups, max 16 KB body inspection) | `pay-as-you-go` (AWS Managed Rule Groups with `SizeRestrictions_BODY` set to `Count`, custom `MaxRequestBodySize` rule, and rate limiting)
- `wafMaxBodyBytes`: Request body size limit in bytes enforced by WAF `MaxRequestBodySize` (defaults to `16384`, i.e., 16 KB at no extra cost for `pay-as-you-go`, and to `none` for `flat-rate-free`, which has no managed body-inspecting rules; `flat-rate-free` accepts opt-in values up to `16384`, `pay-as-you-go` accepts up to `65536` with `AssociationConfig` at extra inspection cost; pass `none` or `0` to disable WAF body-size blocking and enforce a higher limit at the web server (`BODY_SIZE_LIMIT`, 512 KB by default); upload larger files directly to object storage such as S3 presigned URLs)
- `allowedCountries`: Optional comma-separated ISO 3166-1 alpha-2 country codes (e.g., `JP,US`) when `wafMode != 'none'`
- `domainName`, `hostedZoneId`, `zoneName`: Optional custom domain (must be passed together)
- `enableGoogleOAuth`: `false` (default) | `true` (provisions `<prefix>/google-oauth` secret container)
- `enableE2ePasswordAuth`: `false` (default; strictly blocked in `prod` by both `resolveConfig` and `PasswordLoginGuard`)
- `authAccessMode`: `allowlist` (default) | `open`
- `budgetAmountUsd`: Monthly budget limit in USD (default `10`)
- `budgetAlertEmail`: Optional email address for AWS Budgets alerts (SNS topic is always provisioned)
- `githubRepository`: `<owner>/<repo>` required to synthesize `<Prefix>GithubOidc`
- `githubRepositoryId`: Optional `<OWNER>@<OWNER-ID>/<REPO>@<REPO-ID>` for immutable repository ID OIDC subjects
- `githubOidcHost`: Default `token.actions.githubusercontent.com` (or `token.actions.<subdomain>.ghe.com`)
- `githubOidcProviderArn`: Reuse an existing GitHub OIDC provider ARN in the AWS account
- `codeKey` / `jobCodeKey`: Immutable S3 keys (`app/<sha>.zip`) used during deployment

## Two-Phase Deployment (`scripts/deploy-light.sh`)

```bash
eval "$(bun scripts/env-names.ts dev)"
export CODE_KEY="app/$(git rev-parse --short HEAD).zip"

# 1. Deploy foundational stacks (Data, Auth, Budget, and Edge when enabled)
bun x cdk deploy "${STACK_PREFIX}Data" "${STACK_PREFIX}Auth" "${STACK_PREFIX}Budget" --require-approval never

# 2. Upload Lambda Web Function zip to CodeBucket
aws s3 cp ../../../apps/web/.lambda/app.zip "s3://${CODE_BUCKET}/${CODE_KEY}"

# 3. Phase 1: Update and run DB bootstrap/migrations job (keeps live Web Function on previous revision)
./scripts/deploy-light.sh migrations

# 4. Phase 2: Roll out the new Web Function revision to 100%
./scripts/deploy-light.sh rollout
```

## Keyless CI/CD Deployment (GitHub Actions + OIDC)

1. **Provision the GitHub OIDC deploy role once (per environment):**
   ```bash
   bun x cdk deploy AgentReadyLightDevGithubOidc --exclusively \
     -c env=dev -c githubRepository=<owner>/<repo>
   ```
   Store the `DeployRoleArn` output in the GitHub Environment (`dev` or `prod`) secret/variable `AWS_ROLE_TO_ASSUME`.
   - **GHE.com (`*.ghe.com`):** pass `-c githubOidcHost=token.actions.<subdomain>.ghe.com` (defaults to `token.actions.githubusercontent.com`).
   - **Immutable ID-based OIDC subject claims (default for github.com repositories created, renamed, or transferred after July 15, 2026):** check the repository's subject claim format before deploying (on GHE.com, add `--hostname <subdomain>.ghe.com`):
     ```bash
     gh api repos/<owner>/<repo>/actions/oidc/customization/sub
     ```
     If `sub_claim_prefix` contains numeric IDs (`repo:<OWNER>@<OWNER-ID>/<REPO>@<REPO-ID>`), pass that value without the leading `repo:` as `-c githubRepositoryId=<OWNER>@<OWNER-ID>/<REPO>@<REPO-ID>` alongside `-c githubRepository=<owner>/<repo>`. Without it, the role trusts the name-based subject and `AssumeRoleWithWebIdentity` is denied.
   - **Sharing an AWS account across environments:** pass `-c githubOidcProviderArn=<provider-arn>` to the second environment (the provider ARN must match `githubOidcHost`).

2. **Trigger [`.github/workflows/deploy-aws-light.yml`](../../../.github/workflows/deploy-aws-light.yml)** once `AWS_ROLE_TO_ASSUME` is configured in the GitHub `dev` and `prod` Environments.

- **Default-branch guard (`prod`):** When `environment` is `prod`, the workflow verifies `GITHUB_REF == refs/heads/<default_branch>` as its first step before obtaining AWS credentials (`dev` deployments remain allowed from any branch). The guard catches a mistaken ref selection; a `workflow_dispatch` run uses the workflow file from the selected ref, so the guard alone does not enforce the restriction.
- **Recommended GitHub Environment protection rules (`prod`):** Under **Settings → Environments → `prod`**, restrict **Deployment branches and tags** to the repository's default branch (e.g., `main`) and optionally configure **Required reviewers**. This Environment rule is what enforces the restriction: the AWS OIDC role trust is bound to the `prod` Environment, so a run that GitHub does not admit to that Environment cannot obtain the production credentials.
