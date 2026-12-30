---
okf_version: "0.3"
title: "agent-ready-app-template Architecture Decision Records"
description: "OKF v0.3 formatted Architecture Decision Records (ADRs) for agent-ready-app-template covering GCP, AWS, and Azure Light and Standard architectures, standalone local desktop architecture, unified native desktop/mobile shell architecture, auth, datastore, RLS, and IaC decisions."
license: MIT
---

# Architecture Decision Records (ADRs)

* [ADR-0001: Light Architecture Design (GCP / <$10/month / Scale-to-Zero)](./0001-light-architecture.md) - Single-container Cloud Run v2, Svelte 5 + SvelteKit 3, Better Auth Stateless Cookie + Google OAuth, Firestore Standard, Tauri, and GCP Terraform IaC.
* [ADR-0002: Standard Architecture Design (GCP / Rust Connect RPC API + Cloud SQL PostgreSQL RLS)](./0002-standard-architecture.md) - Multi-service Cloud Run v2 (`app` + internal `api` + `migrate` Job) with Direct VPC Egress, Rust Connect RPC + Axum + `sqlx`, Better Auth PostgreSQL DB sessions, Cloud SQL PostgreSQL (Private IP only), 4-layer security & tenant RLS, and `light/` vs `standard/` Terraform IaC.
* [ADR-0003: Light Architecture Design (AWS / <$10/month / Scale-to-Zero)](./0003-aws-light-architecture.md) - CloudFront + CloudFront Functions + OAC (`always-amz-auth`), AWS Lambda Web Functions (`nodejs26.x` ARM64, SvelteKit `adapter-node`), Better Auth Stateless JWE Cookie + Amazon Cognito Managed Login (with env-toggled Google OAuth), Amazon Aurora DSQL, Secrets Manager, Tauri, and `infra/aws/light/` AWS CDK.
* [ADR-0004: Standard Architecture Design (AWS / ECS Fargate + Service Connect + Rust Connect RPC API + Aurora PostgreSQL RLS)](./0004-aws-standard-architecture.md) - CloudFront + WAF + VPC Origin + Internal ALB, ECS Fargate ARM64 (`apps/web` + internal `apps/api` via ECS Service Connect + one-off migration tasks), Better Auth PostgreSQL DB sessions + Amazon Cognito Managed Login (with env-toggled Google OAuth), Aurora PostgreSQL 18 Serverless v2 with 4-layer security & `FORCE RLS`, and `infra/aws/standard/` AWS CDK.
* [ADR-0005: Light Architecture Design (Azure / <$10/month / Scale-to-Zero)](./0005-azure-light-architecture.md) - Azure Container Apps (Workload Profiles v2 Consumption, `linux/amd64`, managed HTTPS ingress, scale-to-zero), Better Auth Stateless JWE Cookie + Microsoft Entra ID (Workforce) and/or Google OAuth, Azure Cosmos DB for NoSQL (Serverless, `disableLocalAuth`, Entra RBAC), Key Vault, ACR Basic, Tauri, and `infra/azure/light/` Azure Bicep + AVM.
* [ADR-0006: Standard Architecture Design (Azure / VNet Container Apps + Rust Connect RPC API + Private PostgreSQL 18 RLS)](./0006-azure-standard-architecture.md) - VNet-injected Azure Container Apps (`web` external HTTPS + internal-only `api` via built-in Envoy + `db-bootstrap`/`api-migrate` Jobs, optional `prod` App Gateway WAF), Better Auth PostgreSQL DB sessions + Microsoft Entra ID (Workforce) / Google OAuth, Private VNet Azure Database for PostgreSQL 18 Flexible Server with 4-layer security & `FORCE RLS`, and `infra/azure/standard/` Azure Bicep + AVM.
* [ADR-0007: Standalone Local Desktop Architecture (Tauri v2 + SvelteKit Static SPA + Bundled SQLite)](./0007-desktop-local-architecture.md) - Cloud-free, single-binary Tauri v2 desktop app (`apps/desktop-local/`, preserved as `apps/desktop-local/` on scaffold) with Svelte 5 + SvelteKit 3 (`@sveltejs/adapter-static`), bundled `rusqlite` behind swappable Repository traits, Argon2id local user authentication (debug-only test seed / release First-Time Setup), and Rust-encapsulated native file dialog JSON export/import.
* [ADR-0008: Unified Native Shell Architecture (Tauri v2 Desktop & Mobile — iOS / Android)](./0008-unified-native-shell-architecture.md) - Unified cloud-backed Tauri v2 shell (`apps/native/`) with committed `gen/android/` and `gen/apple/` projects, CLI pruning (`--platforms` / `--native`), OS-browser OAuth + custom scheme confirmation handoff, minimum OS policy (Android `minSdk = 34` / `targetSdk = 36`, iOS `26.0+`), zero-IPC bundled licenses (`<scheme>://licenses`), mobile runtime safeguards, and full `--name` mobile renaming.
* [ADR-0009: Optional Modules Architecture for the Standard Variant](./0009-optional-modules-architecture.md) - Catalog layout (`modules/<id>/`), dual-path installation (`--with` at scaffold/init time and post-scaffold `add <module>`), zero-trace exclusion of unselected modules, anchor-based idempotent patching with non-guessing manual fallback, tenant-required API/test/local-substitute/IaC/doc contracts, anti-rot CI, and phased roadmap (`#434`, `#439`, `#435`, `#436`, `#438`, `#437`).

# Bundle & Supporting Files

* [Directory Update Log](./log.md) - Chronological history of ADR additions and updates.
* [ADR Authoring Guide](./README.md) - Human-facing guide and template for this repository's OKF v0.3 ADR customization.
* [ADR-0001 (Japanese Mirror)](../ja/adr/0001-light-architecture.md) - Synchronized Japanese translation outside the OKF bundle.
* [ADR-0002 (Japanese Mirror)](../ja/adr/0002-standard-architecture.md) - Synchronized Japanese translation outside the OKF bundle.
* [ADR-0003 (Japanese Mirror)](../ja/adr/0003-aws-light-architecture.md) - Synchronized Japanese translation outside the OKF bundle.
* [ADR-0004 (Japanese Mirror)](../ja/adr/0004-aws-standard-architecture.md) - Synchronized Japanese translation outside the OKF bundle.
* [ADR-0005 (Japanese Mirror)](../ja/adr/0005-azure-light-architecture.md) - Synchronized Japanese translation outside the OKF bundle.
* [ADR-0006 (Japanese Mirror)](../ja/adr/0006-azure-standard-architecture.md) - Synchronized Japanese translation outside the OKF bundle.
* [ADR-0007 (Japanese Mirror)](../ja/adr/0007-desktop-local-architecture.md) - Synchronized Japanese translation outside the OKF bundle.
* [ADR-0008 (Japanese Mirror)](../ja/adr/0008-unified-native-shell-architecture.md) - Synchronized Japanese translation outside the OKF bundle.
* [ADR-0009 (Japanese Mirror)](../ja/adr/0009-optional-modules-architecture.md) - Synchronized Japanese translation outside the OKF bundle.
* [Light Architecture Diagram (GCP / SVG)](../architecture/gcp/light-architecture.drawio.svg) - Editable diagram source in [gcp/light-architecture.drawio](../architecture/gcp/light-architecture.drawio).
* [Standard Architecture Diagram (GCP / SVG)](../architecture/gcp/standard-architecture.drawio.svg) - Editable diagram source in [gcp/standard-architecture.drawio](../architecture/gcp/standard-architecture.drawio).
* [Light Architecture Diagram (AWS / SVG)](../architecture/aws/light-architecture.drawio.svg) - Editable diagram source in [aws/light-architecture.drawio](../architecture/aws/light-architecture.drawio).
* [Standard Architecture Diagram (AWS / SVG)](../architecture/aws/standard-architecture.drawio.svg) - Editable diagram source in [aws/standard-architecture.drawio](../architecture/aws/standard-architecture.drawio).
* [Light Architecture Diagram (Azure / SVG)](../architecture/azure/light-architecture.drawio.svg) - Editable diagram source in [azure/light-architecture.drawio](../architecture/azure/light-architecture.drawio).
* [Standard Architecture Diagram (Azure / SVG)](../architecture/azure/standard-architecture.drawio.svg) - Editable diagram source in [azure/standard-architecture.drawio](../architecture/azure/standard-architecture.drawio).
* [Standalone Local Desktop Architecture Diagram (SVG)](../architecture/desktop-local/desktop-local-architecture.drawio.svg) - Editable diagram source in [desktop-local/desktop-local-architecture.drawio](../architecture/desktop-local/desktop-local-architecture.drawio).
