> 言語: [English](../../adr/0006-azure-standard-architecture.md) | **日本語**

# ADR-0006: Standard 構成アーキテクチャ設計（Azure / VNet Container Apps + Rust Connect RPC API + Private PostgreSQL 18 RLS）

- **構成図:** [azure/standard-architecture.drawio.svg](../../architecture/azure/standard-architecture.drawio.svg)（編集用原本: [azure/standard-architecture.drawio](../../architecture/azure/standard-architecture.drawio)）
- **関連 ADR:** [ADR-0002: Standard 構成アーキテクチャ設計（GCP）](./0002-standard-architecture.md) | [ADR-0004: Standard 構成アーキテクチャ設計（AWS）](./0004-aws-standard-architecture.md) | [ADR-0005: Light 構成アーキテクチャ設計（Azure）](./0005-azure-light-architecture.md)
- **ロードマップ & 実装:** [Issue #55](https://github.com/theta-mynd/agent-ready-app-template/issues/55) | [infra/azure/](../../../infra/azure/) | [compose.yaml](../../../compose.yaml)

---

## 1. 背景と制約条件

[ADR-0005](./0005-azure-light-architecture.md) で定義した Azure **Light 構成**（月額 `$10` 未満・Scale-to-Zero）に対し、PostgreSQL 18 の本格的なリレーショナル機能・DB 強制のテナント行レベルセキュリティ（`FORCE ROW LEVEL SECURITY`）・デバイス単位の即時セッション失効・プライベート VNet 隔離・共有 Rust Connect RPC バックエンド（`apps/api/`）を必要とする本番マルチテナント SaaS 向けに、Azure Well-Architected Framework に基づく Azure **Standard 構成**を定義します。

### Azure Light vs. Azure Standard 比較

| 観点 | Azure Light（[ADR-0005](./0005-azure-light-architecture.md)） | Azure Standard（ADR-0006） |
| :--- | :--- | :--- |
| **月額コスト目安** | `<$10/月`（アイドル `~$5.00`、低利用 `~$5.10–$7.00`） | `dev` `japaneast` GP `~$165–$200/月` / `dev` `japanwest` Burstable `~$50–$75/月` / `prod` `japaneast` ZR-HA `~$370–$490/月` |
| **ネットワーク & Ingress** | Azure Managed Network（VNet なし）+ Container Apps 組み込み HTTPS | カスタム **VNet**（`/16`）+ 委任サブネット（ACA `/23`・PostgreSQL `/27`）+ Private DNS + NSG。既定 `edgeMode: direct`（`prod` 任意で `app-gateway-waf`） |
| **コンピュート構成** | Container App × 1（`apps/web`, `linux/amd64`, Scale-to-Zero） | VNet 注入 **Container Apps** × 2（`web` 外部 HTTPS + `api` **内部限定** Envoy 経由）+ **Container Apps Jobs** × 2（`db-bootstrap`, `api-migrate`） |
| **バックエンド & RPC** | SvelteKit BFF 内 TypeScript（`adapter-bun`） | クラウド非依存 `apps/web`（`adapter-bun`）→ **Rust** `apps/api/`（Connect RPC + Axum + `sqlx`） |
| **データベース** | Azure Cosmos DB for NoSQL（Serverless、アプリデータ専用） | **Azure Database for PostgreSQL 18 Flexible Server**（Private VNet Integration、Public IP ゼロ、TLS 1.3 `sslmode=verify-full`） |
| **認証 & セッション** | Better Auth Stateless JWE Cookie + Microsoft Entra ID（Workforce）/ Google OAuth | Better Auth **PostgreSQL DB セッション**（`auth` スキーマ、即時失効）+ **Microsoft Entra ID（Workforce）**/ Google OAuth |
| **マルチテナント分離** | Cosmos DB のパーティションキー（`/userId`）による分離 | PostgreSQL **`FORCE ROW LEVEL SECURITY`**（`app_user` `NOBYPASSRLS`）を終端とする 4 層防御 |

### 主な制約条件

1. **DB と内部 API の完全プライベート化:** Azure Database for PostgreSQL 18 Flexible Server は **Public IP ゼロ**（委任サブネットによる VNet 統合 + Private DNS Zone）とし、`apps/api` は **内部限定 Ingress**（`external: false`）でインターネットおよび Container Apps Environment 外から完全に遮断すること。
2. **クラウド非依存アプリコアの再利用:** GCP・AWS と完全に同一の `apps/web -> BFF -> apps/api (Rust Connect RPC) -> PostgreSQL 18 RLS` をビジネスロジックの分岐ゼロで再利用すること。
3. **リージョン別 SKU 制約（`japaneast` vs. `japanwest`）:** 既定リージョンは **`japaneast`**（Container Apps・ACR・PostgreSQL General Purpose の 3AZ Zone-Redundant HA 対応）とする一方、Microsoft Learn の公式リージョン表では **`japaneast` の PostgreSQL Flexible Server が Burstable (`Basv2`) 非対応**（`japanwest` は `Basv2` 対応だが Zone-Redundant HA 非対応）であるため、`location` と SKU を `.bicepparam` で切替可能とし、`dev` 費用を抑える運用（`japaneast` で未使用時 Stop、または `japanwest` + `Basv2`）を明文化すること。
4. **公開テンプレート安全性と対称な IaC:** Git・コンテナイメージに秘密を置かず、GitHub Actions OIDC キーレス認証と `infra/azure/standard/` の対称配置を守ること。

---

## 2. 決定事項

| レイヤー | 採用技術・サービス | 選定理由 |
| :--- | :--- | :--- |
| **リージョン** | **`japaneast`（東日本・東京）** 既定（`.bicepparam` で `japanwest` 等へ変更可） | GCP `asia-northeast1`・AWS `ap-northeast-1` と揃え、本番の Zone-Redundant HA に対応。 |
| **エッジ & Ingress** | 切替可能な `edgeMode`: **`direct`（既定: External ACA HTTPS で `web` 公開、`api` は `external: false` 内部限定）** \| `app-gateway-waf`（`prod` 任意: Internal ACA + Application Gateway WAF_v2） | `dev` に月額 `$250–$400` のエッジプロキシ（Application Gateway WAF_v2 や Front Door Premium + ACA Private Endpoint 管理費）を強制せず、本番向けの WAF 強化パスをオプションで提供。 |
| **ネットワーク** | **Virtual Network（`10.0.0.0/16`）**: `snet-aca`（`/23`、`Microsoft.App/environments` 委任）、`snet-pg`（`/27`、`Microsoft.DBforPostgreSQL/flexibleServers` 委任）、任意の `snet-appgw`（`/26`）、**Private DNS Zone**（`privatelink.postgres.database.azure.com`）、**NSG** | Container Apps のゼロダウンタイム展開を見据えた公式推奨 `/23` と、Public IP ゼロのプライベート PostgreSQL 委任サブネットを採用。 |
| **コンピュート（`apps/web`, `apps/api`）** | **Azure Container Apps**（Workload Profiles v2 / Consumption、`linux/amd64`）: `web`（`targetPort: 8080`, `external: true`）および `api`（`targetPort: 8080`, `external: false`） | 既存の distroless `linux/amd64` コンテナをそのまま実行。`dev` は `minReplicas: 0`（Scale-to-Zero）、`prod` は `zoneRedundant: true` + `minReplicas: 2`。 |
| **サービス間通信** | **Container Apps 組み込み Envoy プロキシ & 内部 DNS**（`http://api`） | 追加費用 **`$0`** でサービスディスカバリ・ロードバランシング・環境内隔離を提供（AWS ECS Service Connect 相当）。`web` → `api` 通信は環境外に出ない。 |
| **DB 初期化 & マイグレーション** | 手動トリガーの **Container Apps Jobs**（`db-bootstrap`, `api-migrate`、同一 VNet 環境内） | DDL をリクエスト処理コンテナから分離し、GitHub Actions から順次実行。`Microsoft.App/jobs/start/action` はデプロイ用 UAMI のみに限定。 |
| **認証** | **Better Auth（PostgreSQL DB セッション）**（`auth` スキーマ / `auth_user`）+ **Microsoft Entra ID（Workforce）**（`microsoft` プロバイダ）and/or **Google OAuth 2.0** | `auth.session` によるデバイス単位の即時ログアウト・失効を実現。`/login` は環境変数でプロバイダを動的切替。Entra External ID（CIAM）は本テンプレートでは検証しない。 |
| **データベース** | **Azure Database for PostgreSQL 18 Flexible Server**（Private VNet Integration、`require_secure_transport = ON`、`ssl_min_protocol_version = TLSv1.3`、`password_encryption = SCRAM-SHA-256`） | Azure Flexible Server で PostgreSQL 18 が GA 済み（2030 年 11 月までサポート）のため、GCP・AWS と完全に同一の `FORCE ROW LEVEL SECURITY` とマイグレーションを共有可能。Azure 公式ルート CA（**DigiCert Global Root G2** + **Microsoft RSA Root CA 2017**）をコンテナに同梱し `sslmode=verify-full` で検証。 |
| **DB 認証方式（案 A + 案 B 構想）** | **案 A（本テンプレート既定）:** 混合認証（`activeDirectoryAuth: 'Enabled'`, `passwordAuth: 'Enabled'`, `SCRAM-SHA-256`）とし、`migrator` / `auth_user` / `app_user` の資格情報を Key Vault に格納して機能別 UAMI（`id-web`, `id-api`, `id-migrate`）から参照 | `apps/web`（`pg`）および `apps/api`（Rust `sqlx`）のコード改修ゼロで 4 層防御・`FORCE RLS` を実現。下流プロジェクト向けの **案 B（完全パスワードレス Entra Managed Identity トークン更新）** 構想を §4.5 に明記。 |
| **レジストリ & シークレット** | **Azure Container Registry**（`dev`: Basic / `prod`: Standard または Premium、`anonymousPullEnabled: false`、UAMI `AcrPull`）+ **Azure Key Vault**（Standard、RBAC、`enablePurgeProtection: true`） | 役割別の UAMI（`id-web`・`id-api`・`id-migrate`・`id-deploy`）で最小権限分離。 |
| **可観測性 & 予算** | **Log Analytics Workspace** + 任意 **Application Insights** + **Azure Consumption Budget** | Container Apps・Job 実行・PostgreSQL 診断ログを一元収集。 |
| **CI/CD & IaC** | **Azure Bicep + AVM（`br/public:avm/res/*`）**（`infra/azure/standard/`）+ **GitHub Actions OIDC**（`azure/login@v2`） | `infra/gcp/standard/`・`infra/aws/standard/` と対称な構成で `bun run init --cloud=azure --variant=standard` に対応。 |

---

## 3. 月額コスト見積もりと超過リスク

### 月額コスト見積もり

| サービス | `dev`（`japanwest` Burstable `Basv2`） | `dev`（`japaneast` General Purpose） | `prod`（`japaneast` Zone-Redundant HA） | 備考 |
| :--- | :--- | :--- | :--- | :--- |
| **Container Apps（`web` + `api` + Jobs）** | `$0–$5`（`minReplicas: 0`） | `$0–$5`（`minReplicas: 0`） | `~$40–$80`（`minReplicas: 2`, ZR） | Consumption 無料枠適用 |
| **ACA カスタム VNet 管理リソース** | `~$25` | `~$25` | `~$25` | `ME_*` RG の自動管理 Standard LB + Static Public IP |
| **PostgreSQL 18 Flexible Server（32 GiB）** | `~$20–$35`（`Basv2`） | `~$135–$160`（`D2ds_v5` / `D2s_v6`） | `~$280–$330`（ZR-HA プライマリ + スタンバイ） | `dev` は最大 7 日間 Stop 可能（停止中コンピュート費 `$0`） |
| **ACR + Key Vault + Private DNS + Logs** | `~$6–$8` | `~$6–$8` | `~$25–$55` | `dev`: ACR Basic（`~$5`）、`prod`: Standard/Premium |
| *任意: Application Gateway WAF_v2* | *—* | *—* | *`+$250–$300`* | `edgeMode = 'app-gateway-waf'` 時のみ |
| **合計（既定 `edgeMode = 'direct'`）** | **`~$50–$75 / 月`** | **`~$165–$200 / 月`** | **`~$370–$490 / 月`** | — |

### 主な超過リスクと対策

- **`japaneast` における `dev` PostgreSQL GP の時間課金:** `japaneast` では Burstable (`Basv2`) が利用できないため、検証以外の時間は `az postgres flexible-server stop` で停止する（コンピュート課金即時 `$0`、最大 7 日間）か、`dev` のみ `japanwest` + `Basv2` を選択し検証後はリソースグループごと削除します。
- **ACA Environment の Private Endpoint 管理費:** Container Apps Environment に Private Endpoint を付けると Consumption のみでも月額 `~$65–$75` の管理費が発生するため、Front Door Premium（`$330/月`）を併用する大規模本番以外では有効化しません。
- **カスタム VNet の自動管理リソース（`ME_*` RG）:** 使い捨て検証環境は `az group delete` でリソースグループごと削除し、残存課金を防ぎます。
- **Consumption Budget:** 環境別予算の `50%` / `75%` / `100%` でアラートを設定します。

---

## 4. 4 層セキュリティ・テナント RLS・案 B（下流構想）

[ADR-0002](./0002-standard-architecture.md)・[ADR-0004](./0004-aws-standard-architecture.md) と同一の **4 層多層防御** を強制します。

```text
Browser / Tauri
  │  HTTPS (TLS 1.2/1.3, Better Auth HttpOnly Session Cookie)
  ▼
[Edge: ACA 外部 HTTPS Ingress (既定) | 任意 App Gateway WAF_v2 (prod)]
  ▼
[VNet: snet-aca (/23, Microsoft.App/environments 委任)]
  ├─ Container App: `web` (apps/web SvelteKit BFF, external: true, UAMI `id-web`)
  │    1. PostgreSQL `auth` スキーマでセッション検証 (`auth_user`)
  │    2. 60 秒有効の HMAC-SHA256 JWT (`x-app-user-token`: sub, email, tid) を署名
  │    3. Container Apps 組み込み Envoy 経由で `http://api` を呼び出し ($0)
  │
  └─ Container App: `api` (apps/api Rust Connect RPC / Axum, external: false, UAMI `id-api`)
       Layer 1: 内部限定 Ingress (`external: false`) — インターネット・ACA 環境外から 404
       Layer 2: ACA 環境内 Envoy 境界 (+ 任意 `INTERNAL_API_KEY`)
       Layer 3: `x-app-user-token` 署名検証 + `app.tenant_memberships` 所属確認
       Layer 4: TX 内で `SELECT set_config('app.current_tenant_id', $1, true)`
  │  Private VNet + Private DNS (privatelink.postgres.database.azure.com)
  │  TLS 1.3 (`sslmode=verify-full` + Azure Root CA バンドル)
  ▼
[VNet: snet-pg (/27, Microsoft.DBforPostgreSQL/flexibleServers 委任)]
  └─ Azure Database for PostgreSQL 18 Flexible Server (Public IP ゼロ)
       └─ `app` スキーマを `app_user` (`NOSUPERUSER NOBYPASSRLS`) で操作
          全テナントテーブルに `ENABLE` & `FORCE ROW LEVEL SECURITY` を強制
```

### 4.1 Layer 1〜4 の要点

- **Layer 1（ネットワーク境界）:** PostgreSQL は `publicNetworkAccess: 'Disabled'`（NSG で `snet-aca` からの TCP `5432` のみ許可）。`apps/api` は `external: false` により環境外から HTTP `404` で遮断。
- **Layer 2（サービス間隔離）:** 同一 Container Apps Environment 内の組み込み Envoy（`http://api`）のみで通信（任意で `INTERNAL_API_KEY` を重畳可能）。
- **Layer 3（ユーザー表明とテナント所属検証）:** `apps/web` が `INTERNAL_API_JWT_SECRET`（Key Vault 参照）で 60 秒 JWT（`x-app-user-token`: `sub` / `email` / fail-closed `email_verified` / 任意 `tid`）を署名し、`apps/api` が署名・期限・認証済み招待受諾・`app.tenant_memberships` を検証。組織テナント（`api-migrate` Job での `--create-tenant`）、メンバー・招待管理 RPC、および Bicep の `autoCreatePersonalTenant` パラメータ（`AUTO_CREATE_PERSONAL_TENANT`、既定 `true`）は [ADR-0002](./0002-standard-architecture.md) に準拠。
- **Layer 4（PostgreSQL ロール分離 & `FORCE RLS`）:** `pgadmin`（`db-bootstrap` 専用）、`migrator`（`api-migrate` 専用、`search_path = migrations`）、`auth_user`（`apps/web` 専用、`auth.*` DML のみ、`NOBYPASSRLS`）、`app_user`（`apps/api` 専用、`app.*` DML のみ、`NOBYPASSRLS`）の 4 ロールに分離し、全テナントテーブルへフェイルクローズな `FORCE ROW LEVEL SECURITY` を適用。

### 4.5 案 B（下流プロジェクト向け構想）: 完全パスワードレス Microsoft Entra Managed Identity DB 認証

本テンプレートでは GCP / AWS / Azure 間のアプリコード共通化を優先し **案 A**（`SCRAM-SHA-256` + Key Vault UAMI 参照）を既定としますが、Azure 専用の下流プロジェクトでローカル DB パスワードを完全廃止（`passwordAuth: 'Disabled'`）したい場合は、以下の設計で **案 B** を実装できます。

1. **インフラ設定（Bicep / PostgreSQL Flexible Server）:**
   - `authConfig.activeDirectoryAuth = 'Enabled'`、`authConfig.passwordAuth = 'Disabled'` に変更。
   - `administrators` に Entra 管理者（`id-migrate` UAMI または Entra DBA グループ）を設定。
   - 本テンプレートで既に機能分離済みの UAMI（`id-web`, `id-api`, `id-migrate`）をそのまま活用。
2. **DB 初期化（`db-bootstrap` Job）:**
   - Entra 管理者として Entra アクセストークン（スコープ `https://ossrdbms-aad.database.windows.net/.default`）をパスワードに指定して接続。
   - `pgaadauth_create_principal_with_oid(role_name, principal_oid, 'service', false, false)` で各 UAMI を `auth_user`（`id-web`）・`app_user`（`id-api`）・`migrator`（`id-migrate`）へ紐付け、`auth_user` / `app_user` の `NOSUPERUSER NOBYPASSRLS` を維持。
3. **`apps/web`（`auth-db.ts`）のトークン自動更新:**
   - `@azure/identity` の `ManagedIdentityCredential({ clientId: process.env.AZURE_CLIENT_ID })`（または Container Apps のローカル `IDENTITY_ENDPOINT` / `IDENTITY_HEADER`）から `https://ossrdbms-aad.database.windows.net/.default` トークンを取得。
   - `pg.Pool` の `password: async () => getAzurePgToken()` コールバックと `maxLifetimeSeconds`（例: 2700 秒）を設定し、約 60 分のトークン期限前にキャッシュ更新・接続ローテーションを実施。
4. **`apps/api`（Rust `sqlx::PgPool`）のトークン自動更新:**
   - Container Apps のローカルエンドポイント（`GET $IDENTITY_ENDPOINT?api-version=2019-08-01&resource=https://ossrdbms-aad.database.windows.net&client_id=$AZURE_CLIENT_ID`、`X-IDENTITY-HEADER: $IDENTITY_HEADER`）からトークンを取得。
   - バックグラウンド Tokio タスクで 45 分ごとにトークンを更新し、`PgPool::set_connect_options(...)` と `max_lifetime(Duration::from_secs(2700))` を組み合わせることで、無停止かつ Key Vault の DB パスワードローテーション不要な完全パスワードレス接続を実現。

---

## 5. アクセス制御・マルチプロバイダログイン・E2E 認証・ローカル開発

- **マルチプロバイダログイン（`/login`）:** [ADR-0005](./0005-azure-light-architecture.md) と同一。環境変数に応じて **Microsoft Entra ID（Workforce）** / **Google OAuth 2.0**（および Cognito）を動的切替。Entra External ID（CIAM）は本テンプレートでは検証しない。
- **Allowlist & E2E ガード:** `AUTH_ACCESS_MODE`（既定 `allowlist` / `open`）・`ALLOWED_EMAILS`・`ALLOWED_DOMAINS` を共通適用。`prod` では `ENABLE_E2E_PASSWORD_AUTH="false"` を強制。
- **ローカル開発:** [ADR-0002](./0002-standard-architecture.md)・[ADR-0004](./0004-aws-standard-architecture.md) と完全共通（`docker compose --profile standard up -d` で PostgreSQL 18 を起動）。

---

## 6. Azure Bicep + AVM 構成（`infra/azure/standard/`）

[infra/gcp/standard/](../../../infra/gcp/standard/)・[infra/aws/standard/](../../../infra/aws/standard/) と対称な構成で、`bun run init --cloud=azure --variant=standard` により `infra/` へそのまま昇格します。

- `bicepconfig.json` — Bicep Linter 厳格ルールおよび `br/public` MCR 設定。
- `main.bicep` — リソースグループスコープのルートテンプレート（User-Defined Types・`@secure()`・実在確認済み AVM モジュール使用）:
  - `br/public:avm/res/network/network-security-group:0.5.4`（`snet-aca`・`snet-pg` 用 NSG、`snet-pg` への TCP `5432` は `snet-aca` のみ許可）
  - `br/public:avm/res/network/virtual-network:0.10.2`（`10.0.0.0/16`、委任 `snet-aca` `/23`・`snet-pg` `/27`）
  - `br/public:avm/res/network/private-dns-zone:0.8.1`（`privatelink.postgres.database.azure.com` + VNet リンク）
  - `br/public:avm/res/operational-insights/workspace:0.16.2` + 任意 `br/public:avm/res/insights/component:0.8.0`
  - `br/public:avm/res/managed-identity/user-assigned-identity:0.6.0`（`id-web`・`id-api`・`id-migrate`・GitHub Actions OIDC 用 `id-deploy`）
  - `br/public:avm/res/container-registry/registry:0.13.3`（ACR、`anonymousPullEnabled: false`）
  - `br/public:avm/res/key-vault/vault:0.15.0`（Key Vault Standard、RBAC + Purge Protection）
  - `br/public:avm/res/db-for-postgre-sql/flexible-server:0.16.2`（PostgreSQL 18 Flexible Server、Private VNet Integration、TLS 1.3、`SCRAM-SHA-256`）
  - `br/public:avm/res/app/managed-environment:0.17.1`（VNet 注入 Container Apps Environment、Consumption プロファイル、`prod` ZR 対応）
  - `br/public:avm/res/app/container-app:0.23.1`（`web` 外部 HTTPS + `api` `external: false` 内部限定）
  - `br/public:avm/res/app/job:0.7.2`（手動トリガー `db-bootstrap` / `api-migrate` Jobs）
  - `br/public:avm/res/consumption/budget/rg-scope:0.1.0`（予算アラート）
  - *任意（`edgeMode = 'app-gateway-waf'`）:* `br/public:avm/res/network/application-gateway-web-application-firewall-policy:0.3.0` + `br/public:avm/res/network/application-gateway:0.10.0`
- `main.dev.bicepparam` / `main.prod.bicepparam` — 環境別 `.bicepparam`（`japaneast` 既定、`dev` の `japanwest` Burstable `Basv2` 切替例を併記）。
- `README.md` — デプロイ・Job 実行順序（`db-bootstrap` → `api-migrate` → ロールアウト）・PostgreSQL Stop/Start 手順・リソースグループ削除手順。

---

## 7. 実環境検証記録

- **ステータス:** `2026-11-30` に `japaneast` 実環境で **検証完了・承認済み**（[Issue #117](https://github.com/theta-mynd/agent-ready-app-template/issues/117) / 親 Issue [#55](https://github.com/theta-mynd/agent-ready-app-template/issues/55)）。
- **検証済み項目:**
  - Azure Bicep + AVM で VNet（`10.0.0.0/16`）・委任サブネット（`snet-aca` `/23`・`snet-pg` `/27`）・NSG・Private DNS Zone（`privatelink.postgres.database.azure.com`）・PostgreSQL 18 Flexible Server（`Standard_D2ds_v5`・`publicNetworkAccess: 'Disabled'`・`activeDirectoryAuth: 'Enabled'`）・Key Vault・ACR・VNet 統合 Container Apps Environment・`web` / 内部専用 `api`・`db-bootstrap` / `api-migrate` Jobs を一括プロビジョニング。
  - `infra/azure/standard/scripts/bootstrap-secrets.sh` で Key Vault 10 シークレットを投入し、ACR Tasks（`az acr build --platform linux/amd64`）で `apps/web`・`apps/api`（`linux/amd64` distroless）をビルド・プッシュ。
  - `infra/azure/standard/scripts/run-jobs.sh` で `db-bootstrap`（`migrator` / `auth_user` / `app_user` ロールおよび `auth` / `app` スキーマ初期化）→ `api-migrate`（Rust `sqlx --migrate-only`）を順次実行し、Private VNet + TLS 1.3 `sslmode=verify-full` + 結合 Azure Root CA バンドル（`/certs/azure-pg-root-ca.pem`）経由で両方 `Succeeded` を確認。
  - `GET /api/health`（`{"status":"ok","architecture":"standard","api":"configured","authDb":"configured"}`）、セキュリティヘッダー、内部専用 `api`（`external: false`）のインターネットからの直接アクセス `404` 遮断、ブラウザでの **Microsoft Entra ID（Workforce）** ログイン＋ Better Auth PostgreSQL DB セッション（`auth` スキーマ）、および内部 Rust Connect RPC API 経由のテナント分離 `FORCE ROW LEVEL SECURITY` Todo CRUD を実機確認。
  - リソースグループおよび一時 Entra ID アプリ登録を削除し、課金残存リソースゼロを確認。
- **実機検証で発見・修正した点:**
  - **Step 1 プレースホルダのポート / プローブ（`infra/azure/standard/main.bicep`）:** `useApiAppImage` / `useWebAppImage` ガードを追加し、Step 1 の `containerapps-helloworld` がポート `80`・プローブなしで正常起動するよう修正。
  - **マイグレーション先行ロールアウト順（`infra/azure/standard/README.md`）:** `.github/workflows/deploy-azure-standard.yml` と同じく、Key Vault 参照＋ Job イメージ更新 → `run-jobs.sh` 実行 → `api` / `web` ロールアウトの順序へ揃え、`db-bootstrap` 前に `api` が起動して `ActivationFailed` になるのを防止。
  - **Entra ID `optionalClaims.idToken` & Apple Silicon ビルド:** `xms_edov` / `verified_primary_email` の任意クレーム設定と `az acr build --platform linux/amd64` 手順を `infra/azure/standard/README.md` に追記。
