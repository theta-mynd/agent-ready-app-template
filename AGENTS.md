# Repository Rules & Agent Guidelines

This file defines shared rules for all AI coding agents and contributors working in **agent-ready-app-template** — an agent-ready full-stack cloud web & desktop application template designed so coding agents start from live-verified Light/Standard baselines rather than rebuilding architecture boilerplate from scratch.

---

## 1. Project Scope & Architecture Guardrails

- **Primary target (Light architecture):** `<$10/month` (`min_instance_count = 0`, scale-to-zero) on Google Cloud (`asia-northeast1`).
  - Single-container **Cloud Run v2** running **Svelte 5 + SvelteKit 3** (`adapter-bun`, `shadcn-svelte` `sidebar-07` Home / `login-03` Login, `better-auth` Stateless Cookie + Google OAuth only, hardened **distroless** runtime image).
  - **Cloud Firestore (Standard Edition, Native Mode)** accessed server-side only via Cloud Run runtime service account.
  - **Tauri** native shell (`apps/native/`) delegating Google OAuth to the OS browser + Deep Link callback.
- **No always-on fixed-cost resources:** Do NOT introduce Cloud SQL, Cloud Load Balancing, or non-zero `min_instance_count` into the Light architecture.
- **Standard architecture (GCP):** Multi-service variant (`apps/api/` Rust Connect RPC + Axum + `sqlx` + PostgreSQL 18 RLS, Private-IP Cloud SQL + Direct VPC Egress + Private Cloud DNS, `infra/gcp/standard/`, `bun run init` switcher) is implemented and live-verified.
- **AWS architecture (Light & Standard):** Implemented and live-verified (`infra/aws/light/` CloudFront + Lambda Web Functions + Aurora DSQL + Cognito, `infra/aws/standard/` CloudFront VPC Origin + ECS Fargate + Service Connect + Aurora PostgreSQL 18 RLS, `--cloud=aws`, ADR-0003 / ADR-0004).
- **Azure architecture (Light & Standard):** Implemented and live-verified (`infra/azure/light/` Container Apps Consumption + Cosmos DB for NoSQL Serverless + Entra ID, `infra/azure/standard/` VNet-integrated Container Apps + internal Rust API + PostgreSQL 18 Flexible Server RLS, `--cloud=azure`, ADR-0005 / ADR-0006).
- **Standalone Local Desktop architecture (`desktop-local`):** Implemented and verified (`apps/desktop-local/` single-binary Tauri v2 + Svelte 5 / SvelteKit 3 `@sveltejs/adapter-static` SPA + bundled SQLite + Argon2id local auth + Rust `reqwest` `/pets` sample, `--target=desktop-local`, ADR-0007). Zero cloud resources, zero sidecars, and zero localhost HTTP ports in release builds; see `apps/desktop-local/AGENTS.md` for app-local guardrails.

---

## 2. Language & Documentation Policy

- **English is the canonical language** for all repository files:
  - `README.md`, `AGENTS.md`, `GEMINI.md`, `CLAUDE.md`, `docs/adr/*`, `docs/architecture/*.md`, `.github/*`, subdirectory `README.md` files, `.drawio` labels, commit messages, and code comments.
- **Synchronized Japanese mirrors (`docs/ja/`):**
  Maintain Japanese translations under `docs/ja/` strictly for key human-facing documentation:
  - `README.md` <-> `docs/ja/README.md`
  - `docs/adr/NNNN-*.md` <-> `docs/ja/adr/NNNN-*.md`
  - `docs/architecture/*.md` <-> `docs/ja/architecture/*.md`
- **English-only files (not mirrored):** `AGENTS.md`, `GEMINI.md`, `CLAUDE.md`, `CHANGELOG.md`, `.github/*`, `docs/adr/index.md`, `docs/adr/log.md`, `docs/adr/README.md`, and component subdirectory READMEs (`apps/*/README.md`, `infra/*/README.md`).
- **Sync rule:** Whenever a mirrored English document is created or edited, update its corresponding `docs/ja/` file in the **same commit** and keep top language-switcher links valid.

---

## 3. ADR Governance (OKF v0.3)

- `docs/adr/` is an **Open Knowledge Format (OKF) v0.3** knowledge bundle (`okf_version: "0.3"` declared in `docs/adr/index.md`).
- **Reserved & non-concept files:**
  - `docs/adr/index.md`: Bundle root listing ADRs and supporting files.
  - `docs/adr/log.md`: No frontmatter; newest-first `## YYYY-MM-DD` entries.
  - `docs/adr/README.md`: No `type:` frontmatter so OKF consumers skip it cleanly.
- **ADR concept files (`docs/adr/NNNN-<slug>.md`):**
  - Required/standard OKF v0.3 keys: `type: ADR`, `title`, `description`, `tags`, `status` (`draft | stable | deprecated`), `superseded_by` (when `deprecated`), `generated` (`{ by, at }`), `verified` (`[{ by, at }]`), `stale_after`, and `sources` referenced via `[^id]` footnotes.
  - ADR extension keys (`x-` prefix per OKF §4.1): `x-adr-id`, `x-adr-status` (`proposed | accepted | rejected | superseded`), `x-adr-deciders`.
  - **Trust tier rule:** Keep all timestamps in strict RFC 3339 with explicit timezone offset. When an agent updates substantive content, update `generated.at` (and do not forge `human:` entries in `verified` unless a human reviewed the edit).
  - Always update `docs/adr/index.md` and `docs/adr/log.md` when adding, updating, or superseding an ADR.

---

## 4. Tooling & Development Conventions

- **JavaScript / TypeScript:** Prefer `bun` and `bunx` (`adapter-bun` for `apps/web/`, `adapter-static` for `apps/desktop-local/`). Format and lint `apps/web/` and `apps/desktop-local/` with **Biome** (`bun run lint` / `bun run format`), and follow root `.editorconfig`.
- **Local development containers:**
  - **macOS / Linux:** Use `docker compose up -d` (GCP Light: Firestore Emulator), `docker compose --profile aws-light up -d postgres-dsql` (AWS Light: local PG 18 substitute), `docker compose --profile azure-light up -d` (Azure Light: Cosmos DB Linux vNext Emulator), or `docker compose --profile standard up -d` (Standard: PostgreSQL 18) with root `compose.yaml`. For `apps/desktop-local/`'s optional `/pets` sample, run `bun run petstore:up` inside `apps/desktop-local/` (uses its self-contained `apps/desktop-local/compose.yaml`, `127.0.0.1:18080`).
  - **Windows (`wslc` — WSL Containers):** Until `wslc` supports `compose`, start containers directly with `wslc run` (see the Windows section in root `compose.yaml`).
  - **Parallel worktrees:** When another worktree may be using the default ports, override them (`POSTGRES_PORT`, `TEST_POSTGRES_PORT`, `FIRESTORE_EMULATOR_PORT`, `COSMOS_EMULATOR_PORT`, `COSMOS_EXPLORER_PORT`, `E2E_PORT`, `E2E_MOCK_PORT`; see "Running Several Checkouts Side by Side" in `apps/web/README.md`) instead of stopping its containers or reusing its servers.
- **Terraform (`infra/gcp/light/`, `infra/gcp/standard/`):** Keep HCL formatted per `terraform fmt`, pass `terraform validate`, enforce Artifact Registry cleanup policies, and keep the two-step Secret Manager bootstrap (`enable_secret_env_refs = false` -> add versions -> `true`).
- **Azure Bicep (`infra/azure/light/`, `infra/azure/standard/`):** Use Azure Verified Modules (`br/public:avm/...`), pass `az bicep build`, `az bicep lint`, and `az bicep build-params` with zero warnings, and preserve the two-step Key Vault secret bootstrap (`enableKeyVaultSecretRefs = false` -> populate secrets -> `true`).
- **Rust (Tauri / `apps/api/` / `apps/desktop-local/`):** Follow `cargo`, `clippy`, and `rustfmt`.
- **UI Components & Svelte Skills:** Use `shadcn-svelte` blocks (`sidebar-07`, `login-03`), `mode-watcher` for Light/Dark/System themes, and follow the local agent skills placed under `apps/web/.agents/skills/` and `apps/desktop-local/.agents/skills/` (`shadcn-svelte`, `svelte-code-writer`, `svelte-core-bestpractices`). Relative symlinks under `apps/web/.claude/skills/` and `apps/desktop-local/.claude/skills/` (`../../.agents/skills/<name>`) — and `.claude/skills/arat-feedback` -> `../../.agents/skills/arat-feedback` created by the scaffold CLI — expose the same canonical skills for Claude Code auto-discovery.
- **SvelteKit Routing Policy (Light Architecture):** Prefer SvelteKit `load()` functions and form `actions` (`+page.server.ts` / `+layout.server.ts`) as the default for data loading and mutations. Do NOT add custom `+server.ts` API endpoints except for asynchronous/background jobs, health checks (`/api/health`), webhooks, or external/auth integrations (`/api/auth/*`).

---

## 5. Security & Public Template Rules

- **Zero real secrets in Git:** Never commit `.env*` (except `.env.example`), `*.tfvars` (except `terraform.tfvars.example`), `*.tfstate*`, `*.pem`, `*.key`, or GCP service account JSON files. Use dummy placeholders (`CHANGE_ME`, `your-gcp-project-id`) in `*.example` files.
- **Keyless CI/CD:** Authenticate GitHub Actions to Google Cloud (Workload Identity Federation), AWS (IAM OIDC Identity Provider), and Microsoft Azure (Entra ID Federated Identity Credential) via **OIDC** only.
- **Production Auth Safety:** Keep `ENABLE_E2E_PASSWORD_AUTH="false"` and `ENABLE_MOCK_SCREENS="false"` in production across GCP (`infra/gcp/*/cloud_run.tf`), AWS (`infra/aws/*/`), and Azure (`infra/azure/*/main.bicep` & `main.prod.bicepparam`), and default `AUTH_ACCESS_MODE="allowlist"`. The CDK `PasswordLoginGuard` aspects reject both flags in production AWS stacks, and the web app refuses to start with `ENABLE_MOCK_SCREENS=true` unless `APP_STAGE` is `local`, `dev` or `test` (local development servers use `APP_STAGE=local`).
- **Public Issues-only workflow:** Keep `.github/workflows/secret-scan.yml` (Gitleaks), `.github/workflows/terraform-validate.yml`, `.github/workflows/aws-cdk-ci.yml`, and `.github/workflows/azure-bicep-ci.yml` green. External PRs are not accepted (`.github/CONTRIBUTING.md`).

---

## 6. Task Workflow (Issue -> Worktree -> Draft PR -> Merge)

- **One task per GitHub Issue:** Create a dedicated GitHub Issue before starting implementation, listing explicit **Owned Paths** so parallel work stays conflict-free.
- **Claim before starting:** Assign the Issue and add the `in-progress` label before branching (`gh issue edit <N> --add-label in-progress --add-assignee @me`).
- **Workspace Git worktree:** Create the task branch (`<type>/issue-<N>-<slug>`) under the gitignored root `.worktrees/issue-<N>` directory (outside `.agents/` so bundled skills are not double-discovered, while keeping worktree files inside the Antigravity Project workspace boundary). Multiple Issues whose Owned Paths do not overlap may run in parallel.
- **Draft PR while working:** Always open in-progress Pull Requests as **Draft** (`gh pr create --draft`) to prevent accidental merges before work and CI checks are complete. Include `Closes #<N>` (and the agent attribution line per `GEMINI.md` / `CLAUDE.md` when co-developed).
- **Ready, Merge, and Cleanup:** Once implementation is finished and all CI checks pass, mark the PR ready (`gh pr ready`). After review, squash-merge into `main`, delete the branch, remove the worktree (`git worktree remove`), and clear `in-progress` if still attached.

---

## 7. Release Policy

- **Versioning (SemVer `vMAJOR.MINOR.PATCH`):**
  - During `v0.x.y`, bump **MINOR** for new cloud providers, major architecture additions, or breaking template changes (e.g., `v0.1.0` GCP Light & Standard -> `v0.2.0` AWS -> `v0.3.0` Azure), and bump **PATCH** for bug fixes, security/dependency updates, and documentation improvements.
  - Promote to `v1.0.0` once the core template and target cloud variants are stable.
- **Lockstep Manifest Versions:** Before tagging `vX.Y.Z`, align `version` to `X.Y.Z` across all nine repository manifests:
  - `package.json`
  - `apps/web/package.json`
  - `apps/api/Cargo.toml`
  - `apps/native/package.json`
  - `apps/native/src-tauri/Cargo.toml`
  - `apps/native/src-tauri/tauri.conf.json`
  - `apps/desktop-local/package.json`
  - `apps/desktop-local/src-tauri/Cargo.toml`
  - `apps/desktop-local/src-tauri/tauri.conf.json`
  - Also set the same version in the committed Apple project: `CFBundleShortVersionString` and `CFBundleVersion` in `apps/native/src-tauri/gen/apple/agent-ready-app-native_iOS/Info.plist` (checked by the native unit tests) and in `apps/native/src-tauri/gen/apple/project.yml`.
- **Changelog & Release Notes:**
  - Maintain `CHANGELOG.md` in [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format (English-only).
  - Keep `.github/release.yml` configured so GitHub Release Notes categorize PRs cleanly.
- **Release Procedure:**
  1. Open a dedicated release-preparation Issue & Draft PR to synchronize manifest versions and update `CHANGELOG.md`.
  2. Verify all required CI checks (`Web App CI`, `Rust API CI`, `Proto Stubs CI`, `Native Desktop CI`, `Desktop Local CI`, `Terraform Validate`, `AWS CDK CI`, `Azure Bicep CI`, `Scripts CI`, `Optional Modules CI`, `Secret Scan`) and `bun run test:modules` + `bun run test:init` + `bun run test:scaffold` + `bun run test:scaffold-source` pass on `main` after merging.
  3. Create and push an **annotated tag** on the merged `main` commit (`git tag -a vX.Y.Z -m "Release vX.Y.Z" && git push origin vX.Y.Z`).
  4. Publish the GitHub Release (`gh release create vX.Y.Z`) summarizing the `CHANGELOG.md` entry.
  5. Confirm that `Release Assets` (`.github/workflows/release-assets.yml`, triggered by the published Release) attached `agent-ready-app-template-vX.Y.Z-scaffold-source.tar.gz` and its `.sha256` file (`gh release view vX.Y.Z --json assets`). The archive is the tagged tree minus `SCAFFOLD_SOURCE_EXCLUSIONS` in `scripts/pack-scaffold-source.ts`; change that list only there, and keep `bun run test:scaffold-source` green. If the run failed or did not start (a Release created with the workflow `GITHUB_TOKEN` does not trigger it), re-run it with `gh workflow run release-assets.yml -f tag=vX.Y.Z` (pass `-f overwrite=true` only when intentionally replacing existing assets, since rebuilding can change checksums for pinned consumers).
