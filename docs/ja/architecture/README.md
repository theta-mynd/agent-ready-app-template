> 言語: [English](../../architecture/README.md) | **日本語**

# アーキテクチャ図

このディレクトリ（`docs/architecture/`）にはクラウドプロバイダ別（`gcp/`・`aws/`・`azure/`）およびローカル完結デスクトップ（`desktop-local/`）のアーキテクチャ構成図（`.drawio` / `.drawio.svg`）を格納しています。
アーキテクチャ決定記録（ADR）の英語正本は Open Knowledge Format (OKF) v0.3 バンドルとして [../../adr/index.md](../../adr/index.md) で管理し、日本語訳を `docs/ja/adr/` に配置しています。
GCP・AWS・Azure のアーキテクチャ設計および構成図更新に使用している MCP サーバー・エージェントスキル / プラグイン・`draw.io` CLI の導入手順は [アーキテクチャ設計・構成図作成ツール導入ガイド](./TOOLING.md) を参照してください。

## Google Cloud（`gcp/`）

### Light 構成

![Light Architecture (GCP)](../../architecture/gcp/light-architecture.drawio.svg)

- **編集可能な構成図:** [gcp/light-architecture.drawio](../../architecture/gcp/light-architecture.drawio)
- **ADR（日本語ミラー）:** [ADR-0001: Light 構成アーキテクチャ設計](../adr/0001-light-architecture.md) | [ADR-0008: 統合ネイティブシェル構成アーキテクチャ設計](../adr/0008-unified-native-shell-architecture.md)
- **概要:** 月額 `$10` 未満、Cloud Run v2（`min_instance_count = 0`, `asia-northeast1`）、Svelte 5 + SvelteKit 3 単一コンテナ（`adapter-bun`、distroless、`shadcn-svelte` `sidebar-07` / `login-03`）、`better-auth` Stateless Cookie + Google OAuth のみ（環境変数ベース Allowlist & E2E 切替対応）、Cloud Firestore Standard（永年無料枠）、統合 Tauri v2 デスクトップ & モバイルシェル（`apps/native`、OS ブラウザ + Deep Link OAuth）。

### Standard 構成（段階的に実装中）

![Standard Architecture (GCP)](../../architecture/gcp/standard-architecture.drawio.svg)

- **編集可能な構成図:** [gcp/standard-architecture.drawio](../../architecture/gcp/standard-architecture.drawio)
- **ロードマップ管理:** [Issue #2](https://github.com/theta-mynd/agent-ready-app-template/issues/2)（サブ Issue #30〜#38）
- **概要:** 月額目安 `$12〜$20`、Cloud Run v2（`min_instance_count = 0`, `asia-northeast1`）+ **Direct VPC Egress（コンピュート・同一リージョン転送 `$0`）**、2 サービス構成（公開 HTTPS の `apps/web` SvelteKit BFF + **`INGRESS_TRAFFIC_INTERNAL_ONLY`** かつ Cloud Run IAM `roles/run.invoker` で保護された `apps/api` Rust Connect RPC / Axum / `sqlx`）、**Better Auth PostgreSQL DB セッション**（`auth` スキーマ / `auth_user`、HttpOnly Cookie + 即時失効対応）、**Cloud SQL for PostgreSQL**（Enterprise `db-f1-micro` Zonal、Private Services Access による **Private IP 専用**）、テナント単位の **PostgreSQL `ENABLE & FORCE ROW LEVEL SECURITY`**（`app_user` `NOBYPASSRLS`、署名付き `x-app-user-token` 検証＋`tenant_memberships` 所属確認）、および `sqlx` マイグレーション用 Cloud Run Job。

## AWS（`aws/` — アーキテクチャ設計済み、実装は [Issue #54](https://github.com/theta-mynd/agent-ready-app-template/issues/54) で管理）

### Light 構成

![Light Architecture (AWS)](../../architecture/aws/light-architecture.drawio.svg)

- **編集可能な構成図:** [aws/light-architecture.drawio](../../architecture/aws/light-architecture.drawio)
- **ADR（日本語ミラー）:** [ADR-0003: Light 構成アーキテクチャ設計（AWS）](../adr/0003-aws-light-architecture.md)
- **概要:** 月額 `$10` 未満（アイドル `~$0.80–$1.40`、低利用 `~$1–$6`）、`ap-northeast-1`、VPC/NAT/ALB なし、**Amazon CloudFront** + **CloudFront Functions** + **OAC（`always-amz-auth`, Lambda@Edge 不要）**（既定は Pay-as-you-go WAF なし、任意で Flat-Rate Free `$0` WAF 込みまたは従量 WAF）、**AWS Lambda Web Functions**（`nodejs26.x` ARM64, SvelteKit `adapter-node` zip, Scale-to-Zero）、**Better Auth Stateless JWE Cookie** + **Amazon Cognito Managed Login**（Essentials, MFA 必須: TOTP + パスキー、`/login` は環境変数で Cognito / Google OAuth を動的切替）、**Amazon Aurora DSQL**（永年無料 100k DPU + 1 GB、パスワードレス IAM 認証、アプリデータ専用）、Secrets Manager、`infra/aws/light/` AWS CDK。

### Standard 構成

![Standard Architecture (AWS)](../../architecture/aws/standard-architecture.drawio.svg)

- **編集可能な構成図:** [aws/standard-architecture.drawio](../../architecture/aws/standard-architecture.drawio)
- **ADR（日本語ミラー）:** [ADR-0004: Standard 構成アーキテクチャ設計（AWS）](../adr/0004-aws-standard-architecture.md)
- **概要:** 費用より AWS Well-Architected ベストプラクティス優先（`dev` 目安 `~$85–$95/月`、`prod` 2AZ HA `~$300+/月`）、**CloudFront** + **AWS WAF（`us-east-1`）** + **VPC Origin** → **内部 ALB**（Public IP なし）→ **ECS Fargate ARM64**（`apps/web` SvelteKit `adapter-bun` BFF → **ECS Service Connect** `$0` → 内部 `apps/api` Rust Connect RPC / Axum / `sqlx` + 単発 `db-bootstrap`/`api-migrate` タスク）、**Better Auth PostgreSQL DB セッション** + **Amazon Cognito Managed Login**（任意で Google OAuth 併用可）、**Amazon Aurora PostgreSQL 18 Serverless v2**（`PRIVATE_ISOLATED`、`dev`: `minAcu: 0` / `prod`: `0.5`、`rds.force_ssl=1`、4 層防御 & `FORCE ROW LEVEL SECURITY`）、`infra/aws/standard/` AWS CDK。

## Azure（`azure/` — アーキテクチャ設計済み、実装は [Issue #55](https://github.com/theta-mynd/agent-ready-app-template/issues/55) で管理）

### Light 構成

![Light Architecture (Azure)](../../architecture/azure/light-architecture.drawio.svg)

- **編集可能な構成図:** [azure/light-architecture.drawio](../../architecture/azure/light-architecture.drawio)
- **ADR（日本語ミラー）:** [ADR-0005: Light 構成アーキテクチャ設計（Azure）](../adr/0005-azure-light-architecture.md)
- **概要:** 月額 `$10` 未満（ACR Basic 込みでアイドル `~$5.00`、低利用 `~$5.10–$7.00`）、`japaneast`、VNet/NAT/LB/Front Door なし、**Azure Container Apps**（Workload Profiles v2 Consumption プロファイル、`minReplicas: 0`、`linux/amd64`、`oven/bun:distroless`、組み込みマネージド HTTPS Ingress）、**Better Auth Stateless JWE Cookie** + 環境変数トグルで **Microsoft Entra ID（Workforce）** and/or **Google OAuth 2.0**、**Azure Cosmos DB for NoSQL（Serverless）**（アイドル `$0`、`disableLocalAuth: true`、Entra ID データプレーン RBAC）、**Azure Key Vault**（Standard・RBAC・Purge Protection）、**ACR Basic**（UAMI `AcrPull`）、Log Analytics + Consumption Budget、`infra/azure/light/` Azure Bicep + AVM。

### Standard 構成

![Standard Architecture (Azure)](../../architecture/azure/standard-architecture.drawio.svg)

- **編集可能な構成図:** [azure/standard-architecture.drawio](../../architecture/azure/standard-architecture.drawio)
- **ADR（日本語ミラー）:** [ADR-0006: Standard 構成アーキテクチャ設計（Azure）](../adr/0006-azure-standard-architecture.md)
- **概要:** VNet 注入 **Azure Container Apps**（`japaneast` 既定、`dev` 向けに `japanwest` Burstable `Basv2` 選択肢も明記）: `web`（`apps/web` `adapter-bun` BFF、既定は外部 HTTPS、本番任意で **Application Gateway WAF_v2**）→ 組み込み Envoy 内部サービスディスカバリ（`http://api`, `$0`）→ 内部限定 `api`（`apps/api` Rust Connect RPC / Axum / `sqlx`, `external: false`）+ 手動トリガー **Container Apps Jobs**（`db-bootstrap`, `api-migrate`）、**Better Auth PostgreSQL DB セッション** + **Microsoft Entra ID（Workforce）** / Google OAuth 2.0、Private VNet 統合 **Azure Database for PostgreSQL 18 Flexible Server**（Public IP ゼロ、TLS 1.3 `sslmode=verify-full`、`SCRAM-SHA-256` + Key Vault UAMI 参照、4 層防御 & `FORCE ROW LEVEL SECURITY`、下流向け案 B パスワードレス Entra Managed Identity 構想併記）、`infra/azure/standard/` Azure Bicep + AVM。

## ローカル完結デスクトップ（`desktop-local/`）

### クラウド非依存・単一バイナリ構成

![Standalone Local Desktop Architecture](../../architecture/desktop-local/desktop-local-architecture.drawio.svg)

- **編集可能な構成図:** [desktop-local/desktop-local-architecture.drawio](../../architecture/desktop-local/desktop-local-architecture.drawio)
- **ADR（日本語ミラー）:** [ADR-0007: ローカル完結デスクトップ構成アーキテクチャ設計](../adr/0007-desktop-local-architecture.md)
- **概要:** クラウド費用 `$0`、単一ネイティブ **Tauri v2** バイナリ（`apps/desktop-local/`、Sidecar 不要、リリース時ローカル HTTP ポート不要）。**Svelte 5 + SvelteKit 3** 静的 SPA（`@sveltejs/adapter-static`、`shadcn-svelte` `sidebar-07` / `login-03`、Paraglide EN/JA、`disableHeadScriptInjection` + `static/theme-init.js` による厳格 CSP 対応 `mode-watcher`）を同梱し、`script-src 'self'` と外部オリジンを含めない `connect-src`、Biome で強制する単一 IPC 境界（`src/lib/ipc/client.ts` ＋ dev/test 用モック・共通 JSON 契約フィクスチャ）、Rust インメモリ `AuthState`（Argon2id ＋失敗回数制限、Debug 限定 `dev_seed` vs Release 初回セットアップ）、差し替え可能な Repository trait 配下の同梱 **SQLite**（`rusqlite`、WAL、`app_local_data_dir()/app.db` と Debug 用 `dev/app.db` の分離、差集合マイグレーション＋未知バージョン起動拒否）、非同期 `tauri-plugin-dialog` JSON 入出力（`1 MiB` 読み込み上限、WebView へ `fs:` 権限なし）、および差し替え可能な `PetApiClient`（`reqwest` `rustls-tls-native-roots`、既定は `127.0.0.1:18080` のローカルマルチアーキ Petstore コンテナ、任意で HTTPS / 社内 REST API へ切替可）を備えます。
