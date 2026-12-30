# infra/aws/standard

Standalone TypeScript **AWS CDK** project for the **AWS Standard** multi-service architecture:
CloudFront + AWS WAF (`us-east-1`) + VPC Origin -> Internal ALB -> ECS Fargate ARM64 (`apps/web` BFF + internal `apps/api` Rust Connect RPC via ECS Service Connect) -> Amazon Aurora PostgreSQL 18 Serverless v2 (`FORCE ROW LEVEL SECURITY`, `sslmode=verify-full`) + Amazon Cognito Managed Login v2 (Essentials, MFA required: TOTP + Passkey).

---

## Architecture & Provisioned Stacks

| Stack | Region | Key Resources |
| :--- | :--- | :--- |
| `<Prefix>Network` | `ap-northeast-1` | 3-tier VPC across 2 AZs (`public` / `app` `PRIVATE_WITH_EGRESS` / `db` `PRIVATE_ISOLATED`), IGW (required by VPC Origin), NAT Gateway(s), free S3 Gateway Endpoint, CloudWatch VPC Flow Logs |
| `<Prefix>Data` | `ap-northeast-1` | Aurora PostgreSQL 18 Serverless v2 (`rds.force_ssl = 1`, encrypted, IAM auth), 4 Secrets Manager role secrets (`db/master`, `db/migrator`, `db/auth_user`, `db/app_user`), immutable ECR repositories (`app`, `api`, scan-on-push, keep 30 images) |
| `<Prefix>Edge` | `us-east-1` | CloudFront-scoped AWS WAFv2 Web ACL (AWS Managed Rules with `SizeRestrictions_BODY` set to `Count`, custom `MaxRequestBodySize` rule defaulting to 16 KB, per-IP rate limit, and `cookie`/`authorization` header redaction in both `DataProtectionConfig` and `RedactedFields`), ACM certificates (`<domain>` and `auth.<domain>` when custom domain is set) |
| `<Prefix>Auth` | `ap-northeast-1` | Amazon Cognito User Pool (Essentials, self-signup disabled, MFA required: TOTP + Passkey `MULTI_FACTOR_WITH_USER_VERIFICATION`), Managed Login v2 prefix domain when no custom domain is set |
| `<Prefix>Service` | `ap-northeast-1` | ECS Cluster (`ContainerInsights.ENHANCED`, Service Connect `<prefix>.internal`), Internal ALB (`internetFacing: false`, CloudFront-only SG), CloudFront Distribution + VPC Origin + viewer-request CloudFront Function (`x-client-ip`, `x-viewer-host`, `x-viewer-proto`) + optional Flat-Rate `AWS::PricingPlanManager::Subscription`, Cognito App Client (`aws.cognito.signin.user.admin` + `/account/passkey` & `/account/passkey/callback` + `COGNITO_PASSKEY_MANAGEMENT_ENABLED=true`) + `auth.<domain>` custom domain, `app` & `api` ARM64 Fargate services (`readonlyRootFilesystem: true`, circuit breaker rollback), one-off `db-bootstrap` & `api-migrate` Fargate tasks |
| `<Prefix>Budget` | `ap-northeast-1` | Monthly AWS Budgets cost alert (`$100` dev / `$350` prod; optional email notifications at 50% / 75% / 100%) |
| `<Prefix>GithubOidc` | `ap-northeast-1` | Keyless GitHub Actions OIDC provider and environment-scoped deploy role (omitted while `github.repository` is placeholder) |

---

## Cost Breakdown (AWS Standard vs. GCP Standard)

In the AWS Standard variant, **AWS Well-Architected network isolation** (Private Subnets + NAT Gateway + CloudFront VPC Origin + Internal ALB + Aurora PostgreSQL 18 Serverless v2) takes precedence over minimizing fixed hourly cost:

| Component | AWS Standard `dev` | AWS Standard `prod` (2-AZ HA) | GCP Standard (`infra/gcp/standard/`) |
| :--- | :--- | :--- | :--- |
| **Edge / Ingress** | CloudFront + WAF (`$0` Flat-Rate Free – `~$8` PAYG) + Internal ALB (`~$18–$20/mo`) | CloudFront + WAF (`$15` Flat-Rate Pro – `~$20+/mo`) + Internal ALB (`~$20–$25/mo`) | Cloud Run built-in HTTPS (`$0` fixed) |
| **Private Egress** | 1 NAT Gateway (`~$45/mo`) + S3 Gateway Endpoint (`$0`) | 2 NAT Gateways (`~$90/mo`) + S3 Gateway Endpoint (`$0`) | Direct VPC Egress (`$0` fixed) |
| **Compute** | 2 Fargate ARM64 tasks (`0.25 vCPU / 512 MiB`, `~$18/mo`) + Service Connect (`$0`) | 4 Fargate ARM64 tasks (`0.5 vCPU / 1 GiB`, `~$70/mo`) + Service Connect (`$0`) | Cloud Run v2 scale-to-zero (`~$0` idle) |
| **Database** | Aurora PG 18 Serverless v2 (`minAcu: 0`, auto-pause, `~$1–$5/mo`) | Aurora PG 18 Serverless v2 (`minAcu: 0.5` writer + 1 reader, `~$100–$120/mo`) | Cloud SQL `db-f1-micro` (`~$10–$15/mo`) |
| **Secrets / Logs / ECR** | `~$3–$5/mo` | `~$6–$12/mo` | `~$1–$3/mo` |
| **Estimated Total** | **`~$85–$95 / mo`** | **`~$300+ / mo`** | **`~$12–$20 / mo`** |

> **Need `<$10/month` scale-to-zero on AWS?** See the [AWS Light variant](https://github.com/theta-mynd/agent-ready-app-template/tree/main/infra/aws/light) in the upstream template (`--cloud=aws --variant=light`: CloudFront + Lambda Web Functions + Aurora DSQL).

### Reducing `dev` Costs When Idle

1. **Pause ECS Fargate compute (`desiredCount = 0`):**
   ```bash
   bun x cdk deploy AgentReadyAppDevService --exclusively \
     -c env=dev -c imageTag=<current-sha> -c desiredCount=0
   ```
   Aurora Serverless v2 (`minAcu: 0`) pauses automatically after 5 minutes of inactivity.
2. **Full teardown of disposable `dev` environments (reverse stack order):**
   NAT Gateway (`~$45/mo`) and Internal ALB (`~$18/mo`) accrue hourly charges while provisioned. To stop all charges completely, empty the ECR repositories (`agent-ready-app-dev-app`, `agent-ready-app-dev-api`) and destroy stacks in reverse dependency order:
   ```bash
   bun x cdk destroy AgentReadyAppDevBudget --exclusively -c env=dev
   bun x cdk destroy AgentReadyAppDevService --exclusively -c env=dev
   bun x cdk destroy AgentReadyAppDevAuth --exclusively -c env=dev
   bun x cdk destroy AgentReadyAppDevEdge --exclusively -c env=dev
   bun x cdk destroy AgentReadyAppDevData --exclusively -c env=dev
   bun x cdk destroy AgentReadyAppDevNetwork --exclusively -c env=dev
   ```
   *(S3 access log buckets retain logs by policy; remove them manually if no longer needed.)*

---

## Prerequisites & Tokyo AZ Note

- **Tooling:** [Bun](https://bun.sh/), AWS CLI v2, Python 3 (for `bun run nag`), Docker Buildx with QEMU (for local `linux/arm64` builds).
- **CDK Bootstrap:** Bootstrap **both** `ap-northeast-1` and `us-east-1`:
  ```bash
  bun x cdk bootstrap aws://<ACCOUNT_ID>/ap-northeast-1 aws://<ACCOUNT_ID>/us-east-1
  ```
- **Tokyo AZ caveat (`apne1-az3`):** CloudFront VPC Origins do not support AZ ID `apne1-az3`. Verify which AZ names map to `apne1-az3` in your AWS account before deploying:
  ```bash
  aws ec2 describe-availability-zones --region ap-northeast-1 \
    --query 'AvailabilityZones[].{Name:ZoneName,Id:ZoneId}' --output table
  ```
  Update `AZS_TOKYO` in `lib/config.ts` if `ap-northeast-1a` or `ap-northeast-1c` maps to `apne1-az3` in your account.

---

## Local Verification Commands

```bash
cd infra/aws/standard
bun install
bun run check   # TypeScript strict type-check
bun run lint    # Biome lint & format check
bun run test    # Vitest template & guardrail tests
bun run synth   # Offline synth for dev + cdk-nag (AwsSolutions) validation
bun run nag     # Summarize cdk.out/validation-report.json (fails on any violation)

# Synthesize prod (requires custom domain; fails without domain or with enableE2ePasswordAuth=true)
bun run synth -- -c env=prod -c domainName=app.example.com -c hostedZoneId=Z0000000EXAMPLE -c zoneName=example.com
```

### Request Body Size Limit (`waf.maxBodyBytes` / `-c wafMaxBodyBytes`)

- `AWSManagedRulesCommonRuleSet`'s `SizeRestrictions_BODY` (8 KB) is overridden to `Count` so Japanese form submissions and normal payloads are not blocked at 8 KB.
- The template enforces its own `MaxRequestBodySize` rule configured via `waf.maxBodyBytes` in `lib/config.ts` or `-c wafMaxBodyBytes=<bytes|none>` (default: `16384`, matching CloudFront WAF's free 16 KB body inspection limit).
- Values up to `65536` (64 KB) emit `AssociationConfig` (`KB_32` / `KB_48` / `KB_64`) at extra WAF inspection cost. This needs pay-as-you-go pricing (`flatRatePlan=none`): the Flat-Rate `free` and `pro` plans cap body inspection at 16 KB, so synth rejects larger values.
- Pass `-c wafMaxBodyBytes=none` (or `0`) to disable the WAF body-size block and enforce a higher limit at the web server (`BODY_SIZE_LIMIT`, 512 KB by default). WAF then inspects only the first 16 KB of each body.
- For larger file uploads, send files directly from the browser to object storage (for example, S3 presigned URLs) rather than routing them through CloudFront WAF and the web server.

---

## Deployment Workflow (Keyless OIDC or Local)

1. **Provision GitHub OIDC deploy role once (per environment):**
   ```bash
   bun x cdk deploy AgentReadyAppDevGithubOidc --exclusively \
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
2. **Run `.github/workflows/deploy-aws-standard.yml`** (or execute locally via `scripts/deploy-service.sh` and `scripts/run-jobs.sh`):
   - Deploys `Network`, `Data`, `Edge`, `Auth`, and `Budget` stacks.
   - Builds and pushes immutable `linux/arm64` images to ECR tagged by `GITHUB_SHA`.
   - Updates `ServiceStack` job task definitions (`scripts/deploy-service.sh migrations`) without disrupting running services (or keeping `desiredCount=0` on initial deploy).
   - Runs one-off ECS Fargate tasks sequentially (`scripts/run-jobs.sh`):
     1. `db-bootstrap`: idempotently creates PostgreSQL roles (`migrator`, `auth_user`, `app_user`), isolated schemas (`auth`, `app`), and syncs `url` into `db/migrator` & `db/app_user` secrets.
     2. `api-migrate`: runs `apps/api` with `--migrate-only` (`sqlx::migrate!`) to create Better Auth tables (`auth.*`) and tenant RLS tables (`app.*`).
   - Rolls out `app` and `api` ECS Fargate services (`scripts/deploy-service.sh rollout`).
   - **Organization tenants (`autoCreatePersonalTenant`):** Defaults to `true` (`AUTO_CREATE_PERSONAL_TENANT=true` on the `api` task definition). Set it to `false` in `lib/config.ts` for organization-only B2B deployments where users without a tenant see `/no-tenant` until invited. `-c autoCreatePersonalTenant=false` applies to that one `cdk` command only: `deploy-aws-standard.yml` does not pass it, so its next run would turn personal tenants back on. Create an organization tenant by running the `api-migrate` task definition with command overrides (the `<Prefix>Service` stack outputs `ClusterName`, `ApiMigrateTaskFamily`, `JobSubnetIds`, and `JobSecurityGroupId` hold the values):
     ```bash
     aws ecs run-task \
       --cluster <cluster-name> \
       --launch-type FARGATE \
       --task-definition <prefix>-api-migrate \
       --network-configuration "awsvpcConfiguration={subnets=[<private-subnet-ids>],securityGroups=[<job-sg-id>],assignPublicIp=DISABLED}" \
       --overrides '{"containerOverrides":[{"name":"api-migrate","command":["--create-tenant","Acme Corp","--owner","alice@example.com"]}]}'
     ```
     `run-task` does not wait for the result: check the task's exit code or its log (`/ecs/<prefix>/api-migrate`).
3. **Post-first-deploy ALB Security Group hardening (recommended):**
   After the CloudFront VPC Origin creates `CloudFront-VPCOrigins-Service-SG` in your VPC, look up its SG ID and set `AWS_STANDARD_CF_ORIGIN_SG_ID` (or `-c cloudFrontOriginSecurityGroupId=sg-...`) so the Internal ALB restricts ingress exclusively to the VPC Origin service security group instead of the regional CloudFront prefix list (`pl-58a04531`).

### Production Branch Guard & GitHub Environment Protection

- **Workflow default-branch guard (`prod`):** When `environment` is `prod`, `.github/workflows/deploy-aws-standard.yml` enforces `GITHUB_REF == refs/heads/<default_branch>` as its first step before assuming the AWS OIDC role (`dev` deployments remain allowed from any branch). The guard catches a mistaken ref selection; a `workflow_dispatch` run uses the workflow file from the selected ref, so the guard alone does not enforce the restriction.
- **Recommended GitHub Environment rules (`prod`):** Under **Settings → Environments → `prod`**, restrict **Deployment branches and tags** to the repository's default branch (e.g., `main`) and optionally configure **Required reviewers**. This Environment rule is what enforces the restriction: the AWS OIDC role trust is bound to the `prod` Environment, so a run that GitHub does not admit to that Environment cannot obtain the production credentials.

---

## RDS Global CA Bundle Verification

Both `apps/web/Dockerfile` and `apps/api/Dockerfile` copy a pinned copy of the AWS RDS global root CA bundle to `/certs/rds-global-bundle.pem` for `sslmode=verify-full` connections to Aurora PostgreSQL. Check or refresh both copies atomically:

```bash
scripts/rds-ca-bundle.sh check
scripts/rds-ca-bundle.sh update
```

---

## `cdk-nag` (`AwsSolutions`) Acknowledgements

Every suppression is scoped to the narrowest construct via `lib/nag.ts`:

| Rule | Construct(s) | Rationale |
| :--- | :--- | :--- |
| `AwsSolutions-COG8` | `AuthStack/UserPool` | Essentials feature plan avoids per-MAU Plus fees for an admin-provisioned User Pool. |
| `AwsSolutions-CFR1` | `ServiceStack/Cdn` | Optional geo-blocking is enforced via WAF `AllowedCountriesOnly`. |
| `AwsSolutions-CFR4` | `ServiceStack/Cdn` (`dev` only) | Domainless `dev` uses the default `*.cloudfront.net` certificate; `prod` enforces custom domain + `TLS_V1_2_2021`. |
| `AwsSolutions-ECS2` | ECS Task Definitions | Environment variables contain non-secret configuration only; all credentials use ECS Secrets Manager injection. |
| `AwsSolutions-IAM5` | ECS Execution Roles / `GithubOidcStack/DeployRole` | Scoped strictly to `ecr:GetAuthorizationToken` (`*` required by AWS), environment stack prefix, job task families, cluster tasks, and service stack roles (`iam:PassedToService=ecs-tasks.amazonaws.com`). |
| `AwsSolutions-RDS10` | `DataStack/Cluster` (`dev` only) | Deletion protection is disabled in disposable `dev` environments and enabled in `prod`. |
| `AwsSolutions-S1` | `AccessLogBucket`, `CdnLogBucket` | Dedicated access log destination buckets (recursive self-logging is not enabled). |
| `AwsSolutions-SMG4` | Secrets Manager secrets | DB role passwords are synced by `db-bootstrap`; Cognito secret is managed by Cognito; app signing secrets rotate via coordinated rollout. |
