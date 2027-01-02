> Language: **English** | [日本語](./docs/ja/README.md)

# agent-ready-app-template

An **agent-ready** full-stack cloud web, desktop & mobile application template (**Light** `<$10/month` & **Standard** Rust Connect RPC + PostgreSQL 18 RLS) for **Google Cloud**, **AWS**, and **Microsoft Azure**, built around **Svelte 5 + SvelteKit 3** and **Tauri v2** (`apps/native/` desktop + Android/iOS, plus standalone `apps/desktop-local/`) — designed so AI coding agents skip repetitive architecture boilerplate and spend tokens on your product.

> **Status:** **GCP** (Light & Standard), **AWS** (Light & Standard), **Microsoft Azure** (Light: Container Apps Consumption + Cosmos DB Serverless + Entra ID; Standard: VNet Container Apps + internal Rust API + PostgreSQL 18 Flexible Server RLS), **Unified Native Shell** (`apps/native/`: Windows/macOS/Linux + Android API 34+ & iOS 26.0+), and **Standalone Local Desktop** (`apps/desktop-local/`, cloud-free Tauri v2 + SQLite) architectures are all implemented and verified across app, IaC, CI/CD, and CLI (`--cloud=gcp|aws|azure`, `--platforms=all|desktop|mobile`, `--native=all|desktop|mobile|none`, `--target=desktop-local`), except that the iOS build is verified only on a local Simulator so far (its CI job has not passed yet; see [#405](https://github.com/theta-mynd/agent-ready-app-template/issues/405)). Supports both `bunx` scaffolding for existing repositories and `bun run init` for new repositories. See [CHANGELOG.md](./CHANGELOG.md).

---

## Why This Template? (Concept)

Asking an AI coding agent to build an application from scratch often burns tokens and time on repeated **architecture design -> scaffolding -> auth/security fixes -> IaC debugging** loops before any actual product feature exists.

**agent-ready-app-template** flips that workflow:

1. **Skip boilerplate, spend tokens on features:** Start from a verified baseline that already solves multi-provider auth (Google OAuth 2.0, Amazon Cognito Managed Login, and Microsoft Entra ID Workforce OAuth, env-toggled on `/login`), allowlist authorization, security headers (CSP/HSTS), PostgreSQL Row-Level Security, distroless containers / Lambda Web Functions, Terraform / AWS CDK / Azure Bicep (+ AVM) IaC, and keyless OIDC CI/CD.
2. **Built for AI coding agents from day one:** Ships with explicit guardrails (`AGENTS.md`, `GEMINI.md`, `CLAUDE.md`), OKF v0.3 Architecture Decision Records (`docs/adr/`), bundled Svelte 5 / `shadcn-svelte` skills (`apps/web/.agents/skills/`), and a cleanly layered BFF (`src/lib/server/`) so agents can extend or customize safely without architectural drift.
3. **Pick Cloud (`gcp` / `aws` / `azure`) and Variant (`light` / `standard`), then customize freely:** Run `bunx` or `bun run init` to lock in your target cloud and variant, drop unused scaffolding, and customize freely from there.

---

## Sample UI

Starter web screens built with [`shadcn-svelte`](https://www.shadcn-svelte.com) (`sidebar-07` / `login-03`), [`mode-watcher`](https://mode-watcher.svecosystem.com) (Light / Dark / System — the previews below follow your GitHub theme), and [Paraglide JS](https://paraglidejs.com) (EN / JA):

<table>
  <tr>
    <td width="50%" align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/web-overview-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="./docs/screenshots/web-overview-light.png" />
        <img alt="Overview dashboard with sidebar-07 navigation and runtime status cards" src="./docs/screenshots/web-overview-light.png" />
      </picture>
      <br />
      <sub><strong>Overview</strong> (<code>/</code>) — <code>sidebar-07</code> layout &amp; runtime cards</sub>
    </td>
    <td width="50%" align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/web-login-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="./docs/screenshots/web-login-light.png" />
        <img alt="Multi-provider OAuth login screen with Cognito, Microsoft Entra ID, and Google sign-in" src="./docs/screenshots/web-login-light.png" />
      </picture>
      <br />
      <sub><strong>Login</strong> (<code>/login</code>) — <code>login-03</code> &amp; multi-provider OAuth</sub>
    </td>
  </tr>
</table>

---

## Quick Start

### Option A: Add to an Existing Repository (`bunx` — No Clone Required)

Run directly from the root of an existing (or empty) repository to place `web`, `native`, `both`, or `desktop-local` without overwriting existing files by default:

```bash
# Interactive mode (prompts for target, cloud, variant, app slug, and optional CI/docs)
bunx github:theta-mynd/agent-ready-app-template

# Preview additions and file conflicts without modifying anything
bunx github:theta-mynd/agent-ready-app-template --target=web --variant=light --cloud=gcp --name=my-app --dry-run

# Place GCP Light web stack (apps/web + Terraform infra/ + compose.yaml)
bunx github:theta-mynd/agent-ready-app-template --target=web --variant=light --cloud=gcp --name=my-app --yes

# Place AWS Light web stack (apps/web + Lambda Web Functions + AWS CDK infra/ + compose.yaml) with CI/CD
bunx github:theta-mynd/agent-ready-app-template --target=web --variant=light --cloud=aws --name=my-app --with-ci --yes

# Place Azure Light web stack (apps/web + Cosmos DB + Azure Bicep infra/ + compose.yaml) with CI/CD
bunx github:theta-mynd/agent-ready-app-template --target=web --variant=light --cloud=azure --name=my-app --with-ci --yes

# Place the cloud-backed Tauri v2 native shell (desktop + Android/iOS) only
bunx github:theta-mynd/agent-ready-app-template --target=native --name=my-app --yes

# Place desktop-only native shell (prunes gen/android/, gen/apple/, and native-mobile-ci.yml)
bunx github:theta-mynd/agent-ready-app-template --target=native --platforms=desktop --name=my-app --with-ci --yes

# Place mobile-only native shell (keeps gen/android/, gen/apple/, and native-mobile-ci.yml; prunes native-desktop-ci.yml)
bunx github:theta-mynd/agent-ready-app-template --target=native --platforms=mobile --name=my-app --with-ci --yes

# Place the cloud-free standalone local Tauri desktop app (apps/desktop-local/ + SQLite; zero cloud files)
bunx github:theta-mynd/agent-ready-app-template --target=desktop-local --name=my-app --with-ci --yes

# Place both web (Azure Standard: apps/web + apps/api + Azure Bicep infra/ + proto/ + docker/) and native, plus CI/CD
bunx github:theta-mynd/agent-ready-app-template --target=both --variant=standard --cloud=azure --name=my-saas --with-ci --yes
```

Key behaviors for existing repositories:
- **Focused `infra/` (or zero cloud files for `desktop-local`):** Cloud targets promote only the selected cloud & variant (e.g., `gcp/light`, `aws/standard`, or `azure/light`) directly under `infra/`; `--target=desktop-local` places only `apps/desktop-local/` (no `infra/`, root `compose.yaml`, `docker/`, or `proto/`), rejects `--cloud` / `--variant` / `--keep-api`, derives non-colliding `-local` package/bundle IDs from `--name`, and can be added side-by-side into an existing cloud repository (merging `.github/dependabot.yml` losslessly).
- **Platform pruning (`--platforms`):** For `--target=native` or `--target=both`, pass `--platforms <all|desktop|mobile>` (default: `all`). `desktop` prunes `gen/android/`, `gen/apple/`, and `native-mobile-ci.yml`; `mobile` prunes `native-desktop-ci.yml` (see the mobile-only CI caveat in [`apps/native/README.md`](./apps/native/README.md)). `--platforms` is rejected for `--target=web` and `--target=desktop-local`.
- **Per-app `.gitignore`:** `apps/web/`, `apps/api/`, `apps/native/`, `apps/desktop-local/`, and `infra/` each carry their own `.gitignore` (dependencies, build output, generated code, `.env*`), so your root `.gitignore` is never modified.
- **Safe conflict handling:** Existing files (such as `compose.yaml`) are skipped by default and listed in the summary; pass `--force` only if you want to overwrite them.
- **Upstream feedback skill (always placed):** Places the `arat-feedback` Agent Skill (`.agents/skills/arat-feedback/SKILL.md`), links it at `.claude/skills/arat-feedback` for Claude Code (web and `desktop-local` targets also get `apps/<app>/.claude/skills/<name>` links to the bundled Svelte skills; a directory copy is used where symlinks cannot be created), and appends/updates a managed section in `AGENTS.md` (preserving existing `AGENTS.md` content) instructing agents to use it for sanitized upstream issues after user approval.
- **Opt-in root extras:** `.github/workflows/*` + `.github/dependabot.yml` + `.gitleaks.toml` (`--with-ci`) and full `AGENTS.md` / `GEMINI.md` / `CLAUDE.md` / `docs/` (`--with-docs`) are only copied when explicitly requested.
- **Pin a version or branch:** Append `#vX.Y.Z` (or `#<branch>`) to `github:theta-mynd/agent-ready-app-template`.

#### Offline / Vendored Scaffolding (Release Asset)

`bunx github:...` downloads the template from GitHub every time it runs. Releases after `v0.9.0` also carry a slim, checksummed copy of the scaffold source as assets — `agent-ready-app-template-vX.Y.Z-scaffold-source.tar.gz` and `agent-ready-app-template-vX.Y.Z-scaffold-source.tar.gz.sha256` (`sha256sum` format) — so you can pin a version by checksum, ship it alongside your own tooling, or scaffold where GitHub is unreachable:

```bash
VERSION=vX.Y.Z
ASSET="agent-ready-app-template-${VERSION}-scaffold-source.tar.gz"

# Download both files (or take them from the Release page), verify, and extract
gh release download "$VERSION" --repo theta-mynd/agent-ready-app-template --pattern "$ASSET" --pattern "$ASSET.sha256"
sha256sum -c "$ASSET.sha256"   # macOS: shasum -a 256 -c "$ASSET.sha256"
tar -xzf "$ASSET"              # creates agent-ready-app-template-${VERSION}-scaffold-source/

# From the root of the target repository: same options as bunx, no GitHub access needed
bun /path/to/agent-ready-app-template-${VERSION}-scaffold-source/scripts/scaffold.ts --target=desktop-local --name=my-app --with-ci --yes
```

- **Contents:** The committed tree of the tag (built by `scripts/pack-scaffold-source.ts`, attached by `.github/workflows/release-assets.yml`) without the paths the scaffolder never reads, printed on every build. Today that is the rendered architecture diagrams (`docs/architecture/**/*.svg`); their editable `.drawio` sources and `LICENSE` are kept. Scripts CI checks that every target scaffolds the same files from the extracted archive as from a checkout.
- **`--with-docs`:** Copies `docs/` as it is in the archive, i.e. without the rendered SVGs. Export them from the `.drawio` files (or take them from the repository) if you need them.
- **Still needs network:** Installing and building the scaffolded apps (`bun install`, cargo, Playwright browsers, container images). For web targets the scaffolder also refreshes `apps/web/bun.lock` with `bun install --lockfile-only`, which resolves packages from the npm registry unless Bun's cache already has them; if that fails it prints a warning and leaves the lockfile for you to refresh later.

### Option B: Create a New Repository from This Template (`bun run init`)

After creating a repository from this template, run `bun run init` from the repository root to lock the project to **GCP, AWS, or Azure** (**Light** or **Standard**) or to a standalone **Desktop Local** repository (`--target=desktop-local`):

```bash
# Interactive mode (prompts for target, cloud, variant, optional app slug, and options)
bun run init

# Standalone local desktop app only (keeps apps/desktop-local/ + desktop-local-ci.yml; removes cloud apps, infra/, compose.yaml, proto/)
bun run init -- --target=desktop-local --name=my-local-app --yes

# Preview changes without modifying files
bun run init -- --variant=standard --cloud=gcp --name=my-saas-app --dry-run

# GCP Standard (Cloud Run v2 + Cloud SQL PG 18; promotes infra/gcp/standard/ -> infra/)
bun run init -- --variant=standard --cloud=gcp --name=my-saas-app --yes

# GCP Light (Cloud Run v2 + Firestore; removes Standard BFF, AWS/Azure Light code, apps/api/, proto/)
bun run init -- --variant=light --cloud=gcp --name=my-lean-app --yes

# AWS Light (CloudFront + Lambda Web Functions + Aurora DSQL; promotes infra/aws/light/ -> infra/)
bun run init -- --variant=light --cloud=aws --name=my-aws-app --yes

# AWS Standard (CloudFront VPC Origin + ECS Fargate + Aurora PG 18; promotes infra/aws/standard/ -> infra/)
bun run init -- --variant=standard --cloud=aws --name=my-aws-saas --yes

# Azure Light (Container Apps Consumption + Cosmos DB Serverless; promotes infra/azure/light/ -> infra/)
bun run init -- --variant=light --cloud=azure --name=my-azure-app --yes

# Azure Standard (Container Apps + VNet + PostgreSQL 18 Flexible Server RLS; promotes infra/azure/standard/ -> infra/)
bun run init -- --variant=standard --cloud=azure --name=my-azure-saas --yes

# Initialize as Light while keeping apps/api/ & proto/ as reference examples
bun run init -- --variant=light --cloud=gcp --keep-api --yes

# Keep desktop native shell only (prunes gen/android/, gen/apple/, and native-mobile-ci.yml)
bun run init -- --variant=light --cloud=gcp --native=desktop --name=my-desk-app --yes

# Web-only (removes apps/native/ and both native CI workflows)
bun run init -- --variant=light --cloud=gcp --native=none --name=my-web-app --yes
```

What `bun run init` does across the 6 supported `(cloud, variant)` combinations:

| Area | `--cloud=gcp --variant=light` | `--cloud=gcp --variant=standard` | `--cloud=aws --variant=light` | `--cloud=aws --variant=standard` | `--cloud=azure --variant=light` | `--cloud=azure --variant=standard` |
| --- | --- | --- | --- | --- | --- | --- |
| **BFF (`apps/web/src/lib/server/`)** | Keeps `light/gcp/`; removes `light/{aws,azure}/`, `lambda/`, `standard/`, `src/lib/gen/`; locks `backend.ts` & `light/index.ts` | Keeps `standard/`; removes `light/` & `lambda/`; locks `backend.ts` | Keeps `light/aws/` & `lambda/`; removes `light/{gcp,azure}/`, `standard/`, `src/lib/gen/`; locks `backend.ts` & `light/index.ts` | Keeps `standard/`; removes `light/` & `lambda/`; locks `backend.ts` | Keeps `light/azure/`; removes `light/{gcp,aws}/`, `lambda/`, `standard/`, `src/lib/gen/`; locks `backend.ts` & `light/index.ts` | Keeps `standard/`; removes `light/` & `lambda/`; locks `backend.ts` |
| **Dependencies (`apps/web/package.json`)** | Keeps `@google-cloud/firestore`; removes `pg`, `@connectrpc/*`, `@bufbuild/*`, `postgres`, `@aws-sdk/*`, `@azure/*`, `@sveltejs/adapter-node` | Keeps `pg`, `@connectrpc/*`, `@bufbuild/*`; removes `@google-cloud/firestore`, `postgres`, `@aws-sdk/*`, `@azure/*`, `@sveltejs/adapter-node` | Keeps `postgres`, `@aws-sdk/*`, `@sveltejs/adapter-node`, `bundle:lambda`; removes `@google-cloud/firestore`, `@azure/*`, `pg`, `@connectrpc/*`, `@bufbuild/*` | Keeps `pg`, `@connectrpc/*`, `@bufbuild/*`; removes `@google-cloud/firestore`, `postgres`, `@aws-sdk/*`, `@azure/*`, `@sveltejs/adapter-node` | Keeps `@azure/cosmos`, `@azure/identity`; removes `@google-cloud/firestore`, `pg`, `@connectrpc/*`, `@bufbuild/*`, `postgres`, `@aws-sdk/*`, `@sveltejs/adapter-node` | Keeps `pg`, `@connectrpc/*`, `@bufbuild/*`; removes `@google-cloud/firestore`, `postgres`, `@aws-sdk/*`, `@azure/*`, `@sveltejs/adapter-node` |
| **Rust API & Proto** | Removed (retained with `--keep-api`) | Kept | Removed (retained with `--keep-api`) | Kept | Removed (retained with `--keep-api`) | Kept |
| **Local Compose (`compose.yaml`)** | Firestore Emulator | PostgreSQL 18 (`auth`/`app` RLS init) | PostgreSQL 18 (`postgres` DB, local DSQL substitute) | PostgreSQL 18 (`auth`/`app` RLS init) | Cosmos DB Linux vNext Emulator | PostgreSQL 18 (`auth`/`app` RLS init) |
| **IaC (`infra/`)** | Promotes `gcp/light/` → `infra/` (Terraform) | Promotes `gcp/standard/` → `infra/` (Terraform) | Promotes `aws/light/` → `infra/` (AWS CDK) | Promotes `aws/standard/` → `infra/` (AWS CDK) | Promotes `azure/light/` → `infra/` (Azure Bicep + AVM) | Promotes `azure/standard/` → `infra/` (Azure Bicep + AVM) |
| **CI/CD (`.github/workflows/`)** | `terraform-validate.yml` + `deploy-gcp.yml` | `terraform-validate.yml` + `deploy-gcp-standard.yml` | `aws-cdk-ci.yml` + `deploy-aws-light.yml` | `aws-cdk-ci.yml` + `deploy-aws-standard.yml` | `azure-bicep-ci.yml` + `deploy-azure-light.yml` | `azure-bicep-ci.yml` + `deploy-azure-standard.yml` |
| **Native Shell (`--native`)** | Controlled by `--native <all\|desktop\|mobile\|none>` (default: `all`) across all 6 cloud/variant combinations; `desktop` prunes `gen/android/`, `gen/apple/`, and `native-mobile-ci.yml`, `mobile` prunes `native-desktop-ci.yml`, `none` removes `apps/native/` and both native CI workflows | (same) | (same) | (same) | (same) | (same) |
| **Rename (`--name=<slug>`)** | Package names, Tauri app/scheme + full Android/iOS `gen/` renaming, Terraform `service_name`, deploy defaults | Same + `apps/api/Cargo.toml` & crate imports | Package names, Tauri app/scheme + full Android/iOS `gen/` renaming, CDK `prefix`/`stackPrefix` & tests | Same + `apps/api/Cargo.toml` & crate imports | Package names, Tauri app/scheme + full Android/iOS `gen/` renaming, Bicep `projectName` (`main.bicep` & `*.bicepparam`) | Same (`appName`) + `apps/api/Cargo.toml` & crate imports |

> **Multi-provider authentication:** GCP, AWS, and Azure share the same Better Auth setup in `apps/web`: `/login` dynamically renders **Google OAuth 2.0**, **Amazon Cognito Managed Login**, and/or **Microsoft Entra ID (Workforce)** buttons based on which credentials are configured in environment variables (`GOOGLE_CLIENT_*`, `COGNITO_*`, `MICROSOFT_*`), so you can enable any combination on any cloud.

### Optional Modules (Standard Only)

Parts that only some projects need, such as a file store or a key-value store, live in [`modules/`](./modules/README.md). A project gets them only when it asks for them, while it is created or later ([ADR-0009](./docs/adr/0009-optional-modules-architecture.md)). `add --list` shows the current catalog: `orchestration` (cloud-agnostic PostgreSQL 18 two-table idempotent saga with reverse-order undo and crash recovery), `files` (AWS Standard direct-to-S3 presigned `PUT` uploads with SHA-256 checksum, `If-None-Match`, magic-byte verification, FK-driven daily GC, local `versitygw`, and CDK), `kvs` (AWS Standard on-demand DynamoDB key-value store with sortable composite keys, read-time expiry filtering + TTL, strongly consistent reads, local `dynamodb-local`, free Gateway VPC endpoint, and CDK), and `cache` (AWS Standard ElastiCache Serverless for Valkey 9 cluster-mode cache with `SET ... IFEQ` stale-write protection, graceful outage fallback, IAM auth, and CDK; `~$7/month` fixed minimum in Tokyo — add only after measuring that PostgreSQL is too slow).

```bash
# While creating the project (`bun run init -- --variant=standard ...` takes the same --with option)
bunx github:theta-mynd/agent-ready-app-template --target=web --variant=standard --cloud=aws --name=my-saas --with=<module>,<module> --yes

# Later, from the root of an existing Standard project
bunx github:theta-mynd/agent-ready-app-template add --list
bunx github:theta-mynd/agent-ready-app-template add <module> --dry-run
bunx github:theta-mynd/agent-ready-app-template add <module> --yes
```

- **Safe on changed projects:** `add` copies the files of the module and inserts its code at the `arat:module:*` comments. When such a comment is missing, or a file already exists with other content, it does not guess: it prints what is left to do and exits with code `2`. Adding a module twice changes nothing.
- **`.arat.json`:** Standard projects record their template version, cloud, name, and installed modules in this file. Commit it. In a project without the file, `add` detects these values, or takes `--cloud` and `--name`.
- **Projects created with `v0.12.2` or earlier:** Their `apps/api` is a single crate, but the current modules need its `server/` and `test-support/` crates, so `add` stops before it writes anything. Add the modules of that version: `bunx github:theta-mynd/agent-ready-app-template#v0.12.2 add <module>`.
- **Offline catalog:** The Release archive contains `modules/`, too: `bun /path/to/agent-ready-app-template-${VERSION}-scaffold-source/scripts/add.ts <module>`.

---

## Architecture Variants

### 1. GCP Light Architecture (Primary Default — `<$10/month`, Scale-to-Zero)

![GCP Light Architecture](./docs/architecture/gcp/light-architecture.drawio.svg)

- **Cost target:** **<$10/month** (typically **$0–$5/month**, idle **$0/month**) with `min_instance_count = 0` and zero always-on fixed-cost resources
- **Compute (`apps/web`):** Cloud Run v2 single container (`asia-northeast1`, `min_instance_count = 0`, 1 vCPU / 512 MiB, `*.run.app`) running Svelte 5 + SvelteKit 3 (`adapter-bun`) on a hardened **distroless** image
- **UI & i18n:** `shadcn-svelte` (Home: `sidebar-07`, Login: `login-03`) with `mode-watcher` (`light` / `dark` / `system`), **Paraglide JS** (`@inlang/paraglide-js`, `en` / `ja`, cookie-first strategy with SSR `Accept-Language` detection), and bundled `shadcn-svelte` and official Svelte skills under `apps/web/.agents/skills/`
- **Authentication:** `better-auth` in **Stateless JWE Cookie** mode + **Google OAuth 2.0** (optional Cognito Managed Login toggle via env vars), env-based user/domain allowlist, and E2E-only password login (`ENABLE_E2E_PASSWORD_AUTH=false` in production)
- **Datastore:** **Cloud Firestore (Standard Edition, Native Mode)** within the Always Free daily tier, accessed server-side only via the Cloud Run runtime service account (local dev uses the official Firestore Emulator via `compose.yaml`)
- **Native shell (`apps/native`):** Unified Tauri v2 desktop & mobile wrapper (Windows/macOS/Linux + Android API 34+ & iOS 26.0+) around `apps/web` (delegates OAuth / Cognito / Entra ID sign-ins to the OS browser and returns via Deep Link; see [apps/native/README.md](./apps/native/README.md) and [ADR-0008](./docs/adr/0008-unified-native-shell-architecture.md))
- **Infra & Guardrails (`infra/gcp/light`):** Terraform for Cloud Run v2, Firestore, Artifact Registry (cleanup policy), Secret Manager, Workload Identity Federation (OIDC), Cloud Logging, and Cloud Billing Budget alerts (`$5` / `$8` / `$10`)
- **Design Docs:** [gcp/light-architecture.drawio](./docs/architecture/gcp/light-architecture.drawio) | [Architecture Diagrams](./docs/architecture/README.md) | [ADRs (OKF v0.3)](./docs/adr/index.md) | [ADR-0001](./docs/adr/0001-light-architecture.md)

### 2. GCP Standard Architecture (Dedicated Backend API + PostgreSQL 18 RLS)

![GCP Standard Architecture](./docs/architecture/gcp/standard-architecture.drawio.svg)

For workloads requiring a dedicated backend API and relational database with Row-Level Security (RLS):

- **BFF (`apps/web`):** Svelte 5 + SvelteKit 3 with Better Auth DB sessions in PostgreSQL (`auth` schema) and Connect RPC client (`src/lib/server/standard/`) forwarding short-lived HS256 `x-app-user-token` + GCP OIDC ID tokens to the internal API
- **Backend API (`apps/api`):** Rust (`Connect RPC + Axum + sqlx + PostgreSQL 18 RLS`) on internal-only Cloud Run v2 (`INGRESS_TRAFFIC_INTERNAL_ONLY` + Cloud Run IAM) + `--migrate-only` Cloud Run Job
- **Database:** Cloud SQL for PostgreSQL 18 (Private IP only + Direct VPC Egress `$0`; note: Cloud SQL has no native scale-to-zero and typically costs `~$10–$15+/month` minimum, which is why **Light** is recommended for `<$10/month`)
- **Infra (`infra/gcp/standard`):** Terraform for Custom VPC + Private Services Access + Private Cloud DNS (`run.app.` -> `private.googleapis.com`), Cloud SQL for PostgreSQL 18 (Private IP only), Cloud Run v2 (`app`, internal `api`, and `migrate` Job via Direct VPC Egress), least-privilege SAs, Secret Manager, WIF (OIDC), and Cloud Billing Budget alerts (`$10` / `$15` / `$20`)
- **Design Docs:** [gcp/standard-architecture.drawio](./docs/architecture/gcp/standard-architecture.drawio) | [Architecture Diagrams](./docs/architecture/README.md) | [ADR-0002](./docs/adr/0002-standard-architecture.md)

### 3. AWS Light Architecture (`<$10/month`, Scale-to-Zero Serverless)

![AWS Light Architecture](./docs/architecture/aws/light-architecture.drawio.svg)

- **Cost target:** **<$10/month** (typically **$0–$3/month** at low traffic) with zero VPC / NAT Gateway / always-on compute
- **Edge & Compute (`apps/web` + `apps/web/lambda/`):** **Amazon CloudFront** (CloudFront Function header forwarding + optional WAF via `wafMode`: `none` / `flat-rate-free` / `pay-as-you-go`) → **AWS Lambda Web Functions** (`nodejs26.x` ARM64, `@sveltejs/adapter-node`, IAM SigV4 OAC) + dedicated **Lambda `db-job`** for DSQL bootstrap & migrations
- **Authentication:** `better-auth` in **Stateless JWE Cookie** mode + **Amazon Cognito Managed Login v2** (Essentials, MFA required: TOTP + Passkey; optional Google OAuth 2.0 toggle)
- **Datastore:** **Amazon Aurora DSQL** (scale-to-zero distributed PostgreSQL with IAM token auth via `@aws-sdk/dsql-signer` and OCC retry; local dev uses PostgreSQL 18 via `docker compose --profile aws-light up -d postgres-dsql`)
- **Infra & Guardrails (`infra/aws/light`):** Standalone TypeScript **AWS CDK** (`Data`, `Edge`, `Auth`, `Web`, `Budget`, `GithubOidc`), `cdk-nag` checks, AWS Secrets Manager + SSM Parameter Store, keyless GitHub OIDC, and `$10/mo` AWS Budgets alerts
- **Design Docs:** [aws/light-architecture.drawio](./docs/architecture/aws/light-architecture.drawio) | [infra/aws/README.md](./infra/aws/README.md) | [ADR-0003](./docs/adr/0003-aws-light-architecture.md)

### 4. AWS Standard Architecture (Well-Architected ECS Fargate + Aurora PostgreSQL 18 RLS)

![AWS Standard Architecture](./docs/architecture/aws/standard-architecture.drawio.svg)

Prioritizes **AWS Well-Architected best practices** (Private Subnets, NAT Gateway, VPC Origin, Internal ALB, ECS Service Connect, and Aurora Serverless v2) over minimum cost:

- **Edge & Ingress:** **Amazon CloudFront** + **AWS WAFv2** (`us-east-1`) → **CloudFront VPC Origin** → **Internal ALB** in Private Subnets
- **Compute (`apps/web` & `apps/api`):** **ECS Fargate ARM64** (`app` BFF container + internal `api` Rust Connect RPC container communicating over **ECS Service Connect**, plus one-off `db-bootstrap` and `api-migrate` Fargate tasks)
- **Database:** **Amazon Aurora PostgreSQL 18 Serverless v2** in Isolated Subnets (TLS `sslmode=verify-full` with pinned AWS RDS global CA bundle; dev `minAcu = 0` scale-to-zero, prod Multi-AZ `minAcu = 0.5` + reader)
- **Authentication:** **Amazon Cognito Managed Login v2** (optional Google OAuth 2.0) + Better Auth PostgreSQL DB sessions (`auth` schema) + HS256 `x-app-user-token` to internal Rust API
- **Infra (`infra/aws/standard`):** Standalone TypeScript **AWS CDK** (`Network`, `Data`, `Edge`, `Auth`, `Service`, `Budget`, `GithubOidc`), `cdk-nag` checks, dev pause/teardown runbook, and AWS Budgets alerts (`$100` dev / `$350` prod)
- **Design Docs:** [aws/standard-architecture.drawio](./docs/architecture/aws/standard-architecture.drawio) | [infra/aws/README.md](./infra/aws/README.md) | [ADR-0004](./docs/adr/0004-aws-standard-architecture.md)

### 5. Azure Light Architecture (`<$10/month`, Scale-to-Zero Serverless)

![Azure Light Architecture](./docs/architecture/azure/light-architecture.drawio.svg)

- **Cost target:** **<$10/month** (typically **~$5.10–$7.00/month** including ACR Basic `~$5/mo`) with `minReplicas = 0` and zero VNet / NAT Gateway / Dedicated profile / Front Door fixed charges
- **Compute (`apps/web`):** **Azure Container Apps (Consumption)** (`japaneast`, `minReplicas = 0`, `0.5 vCPU / 1Gi`, `linux/amd64` hardened **distroless** image pulled passwordlessly from **ACR Basic** via User-Assigned Managed Identity `AcrPull`)
- **Authentication:** `better-auth` in **Stateless JWE Cookie** mode + **Microsoft Entra ID (Workforce)** (`MICROSOFT_CLIENT_*` / `MICROSOFT_TENANT_ID`; optional Google OAuth 2.0 toggle) with secrets referenced from **Azure Key Vault** (RBAC mode)
- **Datastore:** **Azure Cosmos DB for NoSQL (Serverless)** (`$0` idle, `disableLocalAuthentication: true`, keyless Entra ID data-plane RBAC `Cosmos DB Built-in Data Contributor`, partition key `/userId`; local dev uses the official Linux vNext Emulator via `docker compose --profile azure-light up -d`)
- **Infra & Guardrails (`infra/azure/light`):** **Azure Bicep + AVM** (`br/public:avm/...`), two-step Key Vault secret bootstrap (`enableKeyVaultSecretRefs = false` -> populate -> `true`), keyless GitHub Actions OIDC (`id-deploy`), and `$10/mo` Azure Consumption Budget alerts
- **Design Docs:** [azure/light-architecture.drawio](./docs/architecture/azure/light-architecture.drawio) | [infra/azure/README.md](./infra/azure/README.md) | [ADR-0005](./docs/adr/0005-azure-light-architecture.md)

### 6. Azure Standard Architecture (Well-Architected Container Apps + PostgreSQL 18 Flexible Server RLS)

![Azure Standard Architecture](./docs/architecture/azure/standard-architecture.drawio.svg)

Prioritizes **Azure Well-Architected best practices** (VNet-integrated Container Apps, internal Rust API ingress, Private DNS-delegated PostgreSQL 18, scoped UAMIs, and sequential migration Jobs):

- **Edge & Ingress:** Direct HTTPS ingress on **Azure Container Apps** (default) or optional internal-only ACA Environment behind **Azure Application Gateway WAF_v2** (`edgeMode = 'app-gateway-waf'`)
- **Compute (`apps/web` & `apps/api`):** **Azure Container Apps (VNet-integrated)** running external `apps/web` BFF + internal-only `apps/api` Rust Connect RPC (`external: false` inside ACA Environment) + sequential `db-bootstrap` and `api-migrate` **Container Apps Jobs** (separate scoped UAMIs: `id-web`, `id-api`, `id-migrate`)
- **Database:** **Azure Database for PostgreSQL 18 Flexible Server** in a delegated private subnet + Private DNS Zone (`sslmode=verify-full` with pinned combined Azure Root CA bundle `apps/*/certs/azure-pg-root-ca.pem`; `japaneast` General Purpose default with `ZoneRedundant` HA in prod, plus cost-optimized `japanwest` Burstable `Basv2` dev param file)
- **Authentication:** **Microsoft Entra ID (Workforce)** (optional Google OAuth 2.0) + Better Auth PostgreSQL DB sessions (`auth` schema) + HS256 `x-app-user-token` to internal Rust API; Option A baseline (mixed Entra + SCRAM-SHA-256 via Key Vault) with downstream passwordless Entra MI blueprint in ADR-0006 §4.5
- **Infra (`infra/azure/standard`):** **Azure Bicep + AVM**, ACR + Key Vault (RBAC + soft-delete + purge protection), Log Analytics (+ optional Application Insights), keyless GitHub Actions OIDC, and Azure Consumption Budget alerts
- **Design Docs:** [azure/standard-architecture.drawio](./docs/architecture/azure/standard-architecture.drawio) | [infra/azure/README.md](./infra/azure/README.md) | [ADR-0006](./docs/adr/0006-azure-standard-architecture.md)

### 7. Standalone Local Desktop Architecture (`$0` Cloud Cost, Single Native Binary)

![Standalone Local Desktop Architecture](./docs/architecture/desktop-local/desktop-local-architecture.drawio.svg)

For cloud-free, offline, or intranet desktop workloads where a single native binary is preferred over hosting `apps/web` in the cloud:

- **Runtime (`apps/desktop-local`):** Single native **Tauri v2** binary embedding a **Svelte 5 + SvelteKit 3** static SPA (`@sveltejs/adapter-static`, `ssr = false`, `shadcn-svelte` `sidebar-07` / `login-03`, Paraglide EN/JA, CSP-safe `mode-watcher` with `disableHeadScriptInjection` + `static/theme-init.js`) — zero cloud resources, zero sidecars, and zero localhost HTTP ports in release builds
- **Local Auth & Persistence:** Argon2id (`V0x13`, `Params::DEFAULT`, PHC) + Rust in-memory `AuthState` with serialized failed-attempt throttling (`#[cfg(debug_assertions)]` dev-only seeding vs. release First-Time Setup with zero seed literals in release binaries), backed by bundled **SQLite** (`rusqlite`, WAL, `app_local_data_dir()/app.db` isolated from debug `dev/app.db`) behind swappable `UserRepository` / `TodoRepository` traits and timestamped set-difference migrations
- **Native File Dialogs & External REST API Sample:** Async `tauri-plugin-dialog` JSON Export/Import (`1 MiB` bounded read, append-only transactional insert, zero WebView `fs:` grants), plus a sibling `/pets` CRUD sample routed strictly through async Rust `reqwest` (`rustls-tls-native-roots`) behind a swappable `PetApiClient` trait targeting a local multi-arch Petstore container (`apps/desktop-local/compose.yaml`, `127.0.0.1:18080`, `bun run petstore:up`) by default with opt-in `DESKTOP_LOCAL_PETSTORE_API_URL` override and zero external origins in WebView `connect-src`
- **Agent-Ready Testability & CLI Integration:** Biome-enforced single IPC boundary (`src/lib/ipc/client.ts`) with dev/test `MockDesktopLocalClient` and shared Rust ↔ TypeScript JSON contract fixtures so Vitest, Playwright E2E, and `cargo test` run 100% offline. Supported by both `bunx ... --target=desktop-local` and `bun run init -- --target=desktop-local` (with non-colliding `-local` identifiers when combined with `--name`).
- **Design Docs:** [desktop-local/desktop-local-architecture.drawio](./docs/architecture/desktop-local/desktop-local-architecture.drawio) | [apps/desktop-local/README.md](./apps/desktop-local/README.md) | [ADR-0007](./docs/adr/0007-desktop-local-architecture.md)

---

## Directory Structure

```text
agent-ready-app-template/
├── .github/
│   ├── ISSUE_TEMPLATE/        # Bug & feature request forms (Issues-only workflow)
│   ├── workflows/             # CI (Web App, Rust API, Native Desktop, Native Mobile, Desktop Local, Scripts, Terraform, AWS CDK, Azure Bicep, Gitleaks), GCP/AWS/Azure Deploy & Release Assets
│   ├── CONTRIBUTING.md
│   ├── SECURITY.md
│   ├── dependabot.yml
│   └── release.yml
├── apps/
│   ├── web/                   # Svelte 5 + SvelteKit 3 (adapter-bun / adapter-node) + shadcn-svelte + better-auth
│   │   ├── certs/             # Pinned public CA bundles (AWS RDS global CA & Azure PostgreSQL root CAs)
│   │   ├── lambda/            # AWS Light Lambda Web Functions entrypoint & Aurora DSQL db-job
│   │   └── src/lib/server/    # Core facade (backend.ts, auth.ts) + light/{gcp,aws,azure}/ + standard/
│   ├── api/                   # Rust Connect RPC + Axum + sqlx + PostgreSQL 18 RLS API (Standard)
│   ├── native/                # Unified Tauri v2 desktop & mobile shell (gen/android, gen/apple; Google OAuth, Cognito, & Entra ID + Deep Link)
│   └── desktop-local/         # Cloud-free single-binary Tauri v2 app (SvelteKit static SPA + bundled SQLite + Argon2id + reqwest API sample)
├── infra/
│   ├── gcp/                   # Terraform (light/ and standard/ root modules)
│   │   ├── light/             # Scale-to-zero Cloud Run v2 + Firestore (<$10/month)
│   │   └── standard/          # Cloud Run v2 (app/api/migrate) + VPC + Cloud SQL PG 18
│   ├── aws/                   # AWS CDK TypeScript (light/ and standard/ standalone projects)
│   │   ├── light/             # CloudFront + Lambda Web Functions + Aurora DSQL + Cognito (<$10/month)
│   │   └── standard/          # CloudFront VPC Origin + ECS Fargate + Service Connect + Aurora PG 18
│   └── azure/                 # Azure Bicep + AVM (light/ and standard/ root templates)
│       ├── light/             # Scale-to-zero Container Apps + Cosmos DB Serverless + Entra ID (<$10/month)
│       └── standard/          # VNet Container Apps (web/api/jobs) + PostgreSQL 18 Flexible Server RLS
├── docker/
│   └── postgres/initdb.d/     # Local PostgreSQL 18 init scripts (`01-init.sql`: auth/app schemas & RLS roles)
├── docs/
│   ├── adr/                   # OKF v0.3 Architecture Decision Records (English canonical)
│   ├── architecture/          # .drawio / .drawio.svg architecture diagrams (gcp/, aws/, azure/, and desktop-local/)
│   ├── ja/                    # Synchronized Japanese documentation mirrors
│   └── screenshots/           # Light/Dark sample UI screenshots embedded in README.md
├── modules/                   # Optional modules for Standard (`--with`, `add <module>`; removed from derived projects)
├── proto/                     # Buf v2 Protobuf definitions (TenantService, TodoService)
├── scripts/
│   ├── add.ts                 # Adds optional modules to an existing Standard project (`add <module>`)
│   ├── init.ts                # Template initializer (`bun run init`) for GCP/AWS/Azure (Light/Standard), `--native`, & `desktop-local`
│   ├── init.test.ts           # End-to-end matrix tests for `bun run init` (`bun run test:init`)
│   ├── modules.ts             # Module catalog, anchors, & installer shared by `add.ts`, `init.ts`, and `scaffold.ts`
│   ├── modules.test.ts        # Tests for optional modules (`bun run test:modules`)
│   ├── pack-scaffold-source.ts      # Builds the slim scaffold source Release asset + `.sha256` (`bun run pack:scaffold-source`)
│   ├── pack-scaffold-source.test.ts # Scaffold-from-archive equals scaffold-from-checkout tests (`bun run test:scaffold-source`)
│   ├── scaffold.ts            # `bunx` scaffold CLI for existing repositories (web / native / both / desktop-local + `--platforms`)
│   ├── scaffold.test.ts       # Tests for `scripts/scaffold.ts` (`bun run test:scaffold`)
│   └── upstream-feedback.ts   # Shared `arat-feedback` skill (`.agents/skills/arat-feedback/SKILL.md`) & managed `AGENTS.md` generator
├── AGENTS.md                  # Shared repository rules & release policy for AI agents
├── CHANGELOG.md               # Release history (Keep a Changelog)
├── CLAUDE.md                  # Claude Code workspace rules (imports AGENTS.md)
├── GEMINI.md                  # Antigravity / Gemini workspace rules (includes AGENTS.md)
├── compose.yaml               # Local Firestore (default), AWS Light PG 18 (`aws-light`), Azure Light Cosmos (`azure-light`), & Standard PG 18 (`standard`)
├── package.json               # Root CLI bin (`bunx`) & scripts (`init`, `scaffold`, `add`, `pack:scaffold-source`, `test:modules`, `test:init`, `test:scaffold`, `test:scaffold-source`)
├── .gitleaks.toml
├── .gitignore
├── LICENSE                    # MIT License
└── README.md
```

---

## Documentation Language Policy

- **English** is the canonical language for all documentation, ADRs, diagrams, and agent rules.
- Synchronized **Japanese mirrors** for key human-facing docs live under [`docs/ja/`](./docs/ja/README.md). See [AGENTS.md](./AGENTS.md) for contributor and agent rules.

---

## Security & Secret Handling

This is a **public template repository**. Never commit real credentials or environment-specific state:

- Only commit `*.example` files (`.env.example`, `terraform.tfvars.example`) with dummy placeholder values (`CHANGE_ME`).
- Real `.env*`, `*.tfvars`, `*.tfstate*`, `*.pem`, `*.key`, and service account JSON files are blocked via `.gitignore` (pinned public CA bundles under `apps/*/certs/rds-global-bundle.pem` and `apps/*/certs/azure-pg-root-ca.pem` are explicitly allowed).
- CI authentication uses **keyless OIDC** across Google Cloud (Workload Identity Federation), AWS (IAM OIDC Identity Provider), and Microsoft Azure (Entra ID Federated Identity Credential) instead of long-lived static credentials.
- All commits to `main` are scanned with **Gitleaks** (`.github/workflows/secret-scan.yml`).

---

## Issues & License

- **Feedback / Questions:** Please open an Issue using the provided templates (pull requests from external forks are not accepted; see [.github/CONTRIBUTING.md](.github/CONTRIBUTING.md)).
- **License:** [MIT](LICENSE)
