> 言語: [English](../../adr/0004-aws-standard-architecture.md) | **日本語**

# ADR-0004: Standard 構成アーキテクチャ設計（AWS / ECS Fargate + Service Connect + Rust Connect RPC API + Aurora PostgreSQL RLS）

- **構成図:** [aws/standard-architecture.drawio.svg](../../architecture/aws/standard-architecture.drawio.svg)（編集用原本: [aws/standard-architecture.drawio](../../architecture/aws/standard-architecture.drawio)）
- **関連 ADR:** [ADR-0002: Standard 構成アーキテクチャ設計（GCP）](./0002-standard-architecture.md) | [ADR-0003: Light 構成アーキテクチャ設計（AWS）](./0003-aws-light-architecture.md)
- **ロードマップ & 実装:** [Issue #54](https://github.com/theta-mynd/agent-ready-app-template/issues/54) | [infra/aws/](../../../infra/aws/) | [compose.yaml](../../../compose.yaml)

---

## 1. 背景と制約条件

[ADR-0003](./0003-aws-light-architecture.md) で月額 `$10` 未満・完全 Scale-to-Zero の AWS **Light 構成**を定義しました。一方、本番マルチテナント SaaS において PostgreSQL 18 のリレーショナル機能・DB 強制の行レベルセキュリティ（`FORCE ROW LEVEL SECURITY`）・DB セッションによるデバイス単位即時失効・独立した Rust Connect RPC バックエンド（`apps/api/`）が求められるユースケースに向けて、AWS Well-Architected ベストプラクティスに基づく AWS **Standard 構成**を定義します。

### AWS Light 構成 vs. AWS Standard 構成の比較

| 観点 | AWS Light（[ADR-0003](./0003-aws-light-architecture.md)） | AWS Standard（ADR-0004） |
| :--- | :--- | :--- |
| **月額コスト目安（`ap-northeast-1`）** | `$10` 未満（アイドル `~$0.80–$1.40`、低利用 `~$1–$6`） | `~$85–$95/月`（`dev` 最小構成）/ `~$300+/月`（`prod` 2AZ HA） |
| **エッジ & 入口経路** | CloudFront + CF Function + OAC（`always-amz-auth`）→ Lambda Web Function | CloudFront + WAF + CF Function + **VPC Origin** → **内部 ALB**（Public IP なし） |
| **コンピュート構成** | Lambda Web Function（`nodejs26.x` ARM64, Scale-to-Zero）+ `db-job` | **ECS Fargate ARM64** 2 サービス（`apps/web` + **ECS Service Connect** 経由の内部 `apps/api`）+ 単発 Fargate タスク（`db-bootstrap`, `api-migrate`） |
| **バックエンド & RPC** | SvelteKit BFF 内 TypeScript（`adapter-node`） | クラウド非依存の `apps/web`（`adapter-bun`）→ **Rust** `apps/api/`（Connect RPC + Axum + `sqlx`） |
| **データベース** | Amazon Aurora DSQL（VPC レス、IAM 認証、アプリデータのみ） | **Amazon Aurora PostgreSQL 18 Serverless v2**（`PRIVATE_ISOLATED`、`dev`: `minAcu: 0` / `prod`: `0.5`） |
| **認証 & セッション** | Better Auth Stateless JWE Cookie + Cognito Managed Login（+ 任意 Google OAuth） | Better Auth **PostgreSQL DB セッション**（`auth` スキーマ、即時失効）+ **Cognito Managed Login**（+ 任意 Google OAuth） |
| **マルチテナント分離** | DSQL アプリ層スコープ | 4 層多層防御 + PostgreSQL **`FORCE ROW LEVEL SECURITY`**（`app_user` `NOBYPASSRLS`） |

### 主な制約条件

1. **AWS Well-Architected ネットワーク隔離:** ALB・ECS タスク（`apps/web`, `apps/api`）・Aurora PostgreSQL のいずれも Public IP を持たず、外部トラフィックは必ず **CloudFront → VPC Origin → 内部 ALB** を経由すること。
2. **クラウド非依存のアプリケーションコア:** [ADR-0002](./0002-standard-architecture.md) と同一の `apps/web → BFF → apps/api (Rust Connect RPC) → PostgreSQL 18 RLS` をそのまま再利用し、ビジネスロジックをクラウドごとに分岐させないこと。
3. **費用より AWS ベストプラクティス優先:** AWS Standard 構成では**最小コストよりも AWS Well-Architected ベストプラクティス（Private Subnet + NAT Gateway + VPC Origin + 内部 ALB + Aurora Serverless v2）を優先**します。GCP Standard（Cloud Run Scale-to-Zero + Direct VPC Egress `$0` で `~$12–$20/月`）と比べて固定費（`dev` で `~$85–$95/月`）が高くなる理由と、検証時の停止・破棄手順を明記します（月額 `$10` 未満を優先する場合は [ADR-0003](./0003-aws-light-architecture.md) の AWS Light を選択）。
4. **公開テンプレート安全性と対称な IaC:** Git やコンテナイメージに秘密を含めず、GitHub Actions は AWS IAM OIDC 認証。CDK は `infra/gcp/standard/` と対称な `infra/aws/standard/` に配置し、`bun run init --cloud=aws --variant=standard` で昇格可能にすること。

---

## 2. 決定事項

| レイヤー | 採用技術・サービス | 選定理由 |
| :--- | :--- | :--- |
| **エッジ・WAF・ヘッダー** | **Amazon CloudFront** + **AWS WAF（`us-east-1`）** + **CloudFront Functions（`cloudfront-js-2.0`）** + マネージド `SecurityHeadersPolicy` | エッジで実接続元 IP を判定する WAF を適用し、`cookie`・`authorization` をログと sampled requests の双方で伏せ字化（`DataProtectionConfig` + `RedactedFields`）。`AWSManagedRulesCommonRuleSet` の `SizeRestrictions_BODY`（8 KB）を `Count` へ上書きし、設定可能な `MaxRequestBodySize` ルール（`waf.maxBodyBytes`、既定 **16 KB** = CloudFront WAF の無料検査上限、Pay-as-you-go では `AssociationConfig` により追加料金で最大 64 KB まで拡張可（Flat-Rate `Free` / `Pro` の検査上限は 16 KB）、`none` でアプリ側制限へ委譲）で制御する。大きなファイルはオブジェクトストレージ（S3 署名付き URL 等）への直接アップロードを推奨。CloudFront Functions が `x-client-ip`・`x-viewer-host`・`x-viewer-proto` を上書き注入。Pay-as-you-go または CloudFront Flat-Rate（`Free` / `Pro`）に対応。 |
| **プライベート入口経路** | **CloudFront VPC Origin** → **内部 ALB**（`PRIVATE_WITH_EGRESS` サブネット、Public IP なし） | CloudFront VPC Origin の対象は ALB/NLB/EC2 のみ（ECS タスク直接指定不可）のため内部 ALB を配置。ALB SG は東京の CloudFront Managed Prefix List（`pl-58a04531`）で初期構築し、デプロイ後に `CloudFront-VPCOrigins-Service-SG` へ絞り込み可能。`prod` は `origin.<domain>` ACM 証明書で HTTPS（TLS 1.3）、独自ドメインなし `dev` は VPC 内 HTTP。 |
| **ネットワーク（`NetworkStack`）** | 2 AZ・3 層 VPC（`public`: NAT GW と IGW のみ / `app`: `PRIVATE_WITH_EGRESS` / `db`: `PRIVATE_ISOLATED`）+ **S3 Gateway Endpoint（`$0`）** + VPC Flow Logs | VPC Origin の要件として IGW を保持（外部インバウンド経路には不使用）。Private Subnet からの Cognito/Google OAuth・ECR・Secrets Manager・Logs 通信は NAT GW を使用し、高額なマルチ AZ Interface Endpoint 乱立を回避しつつ S3 Gateway Endpoint（無料）で ECR レイヤー転送費を削減。**東京 AZ 注意:** VPC Origin 非対応の AZ ID `apne1-az3` を除外。 |
| **コンピュート（`apps/web`, `apps/api`）** | **ECS Fargate（ARM64 / Graviton）**（`readonlyRootFilesystem: true`、`ContainerInsights.ENHANCED`、デプロイサーキットブレーカー自動ロールバック） | `apps/web`（`adapter-bun`, port `3000`）と `apps/api`（Rust distroless, port `8080`）のコンテナをそのまま高コスパな Graviton 上で実行。 |
| **サービス間通信** | **Amazon ECS Service Connect**（`<prefix>.internal` HTTP 名前空間、`http://api:8080`） | 追加料金 **`$0`**（Cloud Map 込み）でサービスディスカバリ・クライアント負荷分散・リトライを提供。`apps/api` は ALB に紐付けず、`apps/web` SG からの `8080` 番のみ許可。 |
| **DB 初期化 & マイグレーション** | 単発 **ECS Fargate タスク（`run-task`）**: `db-bootstrap` / `api-migrate` | DDL をサービス起動から分離し、デプロイワークフローでサービスロールアウト前に順次実行。 |
| **認証** | **Better Auth（PostgreSQL DB セッション）**（`auth` スキーマ / `auth_user`）+ **Amazon Cognito Managed Login v2**（Essentials、MFA 必須: TOTP + パスキー）+ 任意で **Google OAuth 2.0** | `auth.session` によるデバイス単位の即時失効を実現。`/login` は環境変数に応じて Cognito / Google OAuth ボタンを動的に切り替え。User Pool は独立した `AuthStack` に置き、サービス再構築でもユーザーを保持。 |
| **データベース（`DataStack`）** | **Amazon Aurora PostgreSQL 18 Serverless v2**（`PRIVATE_ISOLATED`、`storageEncrypted: true`、`rds.force_ssl = 1`） | ネイティブ `FORCE ROW LEVEL SECURITY` 対応の PostgreSQL 18。`dev` は `minAcu: 0`（300 秒無通信で自動停止→アイドル時コンピュート `$0`、復帰約 15 秒）/ `maxAcu: 2` / reader 0、`prod` は `minAcu: 0.5` / `maxAcu: 8` / reader 1（Multi-AZ）/ 削除保護有効。`apps/web`・`apps/api` 双方に `rds-global-bundle.pem` を同梱し `sslmode=verify-full` を強制。 |
| **レジストリ & シークレット** | **Amazon ECR**（`IMMUTABLE` SHA タグ、プッシュ時スキャン、最新 30 世代保持）+ **AWS Secrets Manager**（ECS `secrets` 注入） | DB ロール・`internal-api-jwt-secret`・`better-auth-secret`・`cognito-client-secret` 等をタスク起動時に安全に注入。 |
| **デスクトップ** | **Tauri**（`apps/desktop/` で `apps/web` をラップ） | [ADR-0003](./0003-aws-light-architecture.md) と同様、Google OAuth・Cognito 双方を OS ブラウザ + Deep Link（または Cognito 向け任意 WebView オリジン許可）でサポート。 |
| **CI/CD & IaC** | **AWS CDK**（`infra/aws/standard/`, `bun bin/app.ts`）+ **`cdk-nag`** + **GitHub Actions OIDC** + **AWS Budgets** | `infra/gcp/standard/` と対称構成で `bun run init --cloud=aws --variant=standard` に適合。 |

---

## 3. 月額コスト見積もりと超過リスク

### 月額コスト見積もり（`ap-northeast-1`）

| サービス | `dev`（最小構成） | `prod`（2-AZ HA ベースライン） | 備考 |
| :--- | :--- | :--- | :--- |
| **CloudFront + CF Functions + WAF** | **$0**（Flat-Rate Free）〜 **~$8**（従量 WAF） | **$15**（Flat-Rate Pro）〜 **~$20+** | 従量 WAF 単体は 2027-02 以降 `~$7.30/月` |
| **内部 ALB** | **~$18–$20 / 月** | **~$20–$25 / 月** | VPC Origin に必須（`$0.0243/h` + LCU） |
| **NAT Gateway** | **~$45 / 月**（1 台） | **~$90 / 月**（2 台、2 AZ） | S3 Gateway Endpoint（`$0`）で ECR 転送を逃がす |
| **ECS Fargate ARM64（`web` + `api`）** | **~$18 / 月**（0.25 vCPU / 512 MiB × 2） | **~$70 / 月**（0.5 vCPU / 1 GiB × 4） | ECS Service Connect は追加費 `$0` |
| **Aurora PostgreSQL 18 Serverless v2** | **~$1–$5 / 月**（`minAcu: 0` 自動停止） | **~$100–$120 / 月**（`minAcu: 0.5` × 2 台） | writer 単体 `0.5 ACU` なら `~$55/月` |
| **Secrets Manager / ECR / CloudWatch** | **~$3–$5 / 月** | **~$6–$12 / 月** | Secrets `$0.40/個/月`、Flow Logs / Container Insights |
| **合計目安** | **~$85–$95 / 月** | **~$300+ / 月** | — |

### 主な超過リスクと対策

- **`dev` 環境の常時固定費（NAT GW + ALB + Fargate）:** Aurora が `0 ACU` で自動停止しても NAT Gateway（`~$45/月`）・内部 ALB（`~$18/月`）・Fargate 最小 2 タスク（`~$18/月`）の時間課金が発生します。
  - **利用しない期間の停止・破棄:** ECS は `-c desiredCount=0` でタスク停止可能。検証用の一時環境は逆順（`Service → Auth → Edge → Data → Network`）で `cdk destroy` して完全停止してください。
- **Aurora `0 ACU` 復帰レイテンシ（`dev`）:** 自動停止からの復帰には約 12〜16 秒かかります。テンプレートの `apps/web` 認証 DB プールタイムアウト（接続 `10s` / statement `5s` / query `8s`、`src/lib/server/standard/auth-db.ts`）、`apps/api` の DB プール取得タイムアウト（`8s`、`src/db.rs` / `server/src/main.rs` の `db::ACQUIRE_TIMEOUT`）、および `apps/web` の RPC タイムアウト（1 回 `10s`、バックエンド操作ごとの合計 `15s`、`src/lib/server/standard/api-client.ts`）はいずれもこれより短いため、5 分以上空けた初回リクエストは失敗することがあり、次のリクエストから成功します。これらの上限は 1 リクエストの合計ではなく段階ごとに適用されます。セッション確認は RPC の合計時間の計測が始まる前に認証 DB へ 2 回以上クエリを発行するため、遅い段階が続くと合計が CloudFront のオリジン応答タイムアウト（既定 `30s`）を超えることがあります。開発環境のタイムアウト調整・リトライを入れるか（合計はこのタイムアウトより短く保つ）、即時応答が必要なら `minAcu: 0.5` へ変更します。
- **AWS Private CA（`$400/月`）の回避:** ECS Service Connect の自動 TLS 暗号化は AWS Private CA（`$400/月`）を要求するためテンプレート既定では無効とし、Private Subnet + SG 隔離 + Layer 3 署名付き `x-app-user-token` + Layer 4 PostgreSQL RLS で担保します。
- **過剰な Interface VPC Endpoint の回避:** `ecr` / `logs` / `secretsmanager` / `ecs` を 2 AZ で Interface Endpoint 化すると NAT Gateway 1 台より割高になり、かつ外部 IdP 呼び出しに結局 NAT が必要なため、NAT Gateway + 無料 S3 Gateway Endpoint を採用します。
- **AWS Budgets:** 環境予算（`dev` 既定 `$100`）の 50% / 75% / 100% でアラート通知します。

---

## 4. 4 層セキュリティ & テナント RLS 設計

[ADR-0002](./0002-standard-architecture.md) と同様に、**独立した 4 層の多層防御**を強制します:

```text
Browser / Tauri
  │  HTTPS（Better Auth HttpOnly Session Cookie）
  ▼
[CloudFront + AWS WAF (us-east-1) + CloudFront Function]
  │  VPC Origin（プライベート ENI、ALB に Public IP なし）
  ▼
[内部 ALB（Private Subnet、SG: CloudFront Prefix List / VPCOrigins-Service-SG）]
  │  HTTP :3000（VPC 内通信）
  ▼
[ECS Fargate ARM64: apps/web（SvelteKit BFF、Private Subnet）]
  │  1. Aurora PostgreSQL `auth` スキーマ（`auth_user`）でセッション検証
  │  2. 短命 HMAC-SHA256 JWT（`x-app-user-token`: sub, email, tid）を発行
  │  3. ECS Service Connect（$0）経由で `http://api:8080` を呼び出し
  ▼
[ECS Fargate ARM64: apps/api（Rust Connect RPC / Axum、Private Subnet、ALB なし）]
  │  Layer 1: Public IP・ALB ターゲットなし（Private Subnet 専用）
  │  Layer 2: SG で `apps/web` SG からの TCP 8080 のみ許可（任意で `x-api-key` 追加可）
  │  Layer 3: `x-app-user-token` HMAC-SHA256 検証 + `app.tenant_memberships` 所属確認
  │  Layer 4: TX 開始 → `SELECT set_config('app.current_tenant_id', $1, true)`
  ▼
[Aurora PostgreSQL 18 Serverless v2（Isolated Subnet, rds.force_ssl=1）]
  └─ `app` スキーマへ `app_user`（`NOSUPERUSER NOBYPASSRLS`）で接続
     全テナントテーブルに `ENABLE` & `FORCE ROW LEVEL SECURITY` を強制
```

- **Layer 1（ネットワーク境界）:** ワークロード・DB すべて Public IP なし。`AlbSecurityGroup`（CloudFront のみ）→ `apps/web` → `ApiSecurityGroup`（`apps/web` SG のみ）→ `DbSecurityGroup`（`apps/web`/`apps/api`/`Job` SG のみ）の最小許可。
- **Layer 2（サービス間分離）:** ECS Service Connect（`<prefix>.internal`）+ SG で隔離。GCP メタデータ OIDC トークン取得（`getGcpIdToken`）は AWS 環境では自動的にスキップされるため、`apps/web` の Connect RPC クライアントをそのまま利用可能。
- **Layer 3（署名付きユーザー表明 & テナント所属確認）:** [ADR-0002](./0002-standard-architecture.md) と完全同一（60 秒 TTL HMAC-SHA256 `x-app-user-token` の `sub` / `email` / fail-closed `email_verified` / 任意 `tid` 検証、認証済み招待受諾、`app.tenant_memberships` 検証）。組織テナント（`api-migrate` タスクでの `--create-tenant`）、メンバー・招待管理 RPC、および CDK の `autoCreatePersonalTenant` 設定（`AUTO_CREATE_PERSONAL_TENANT`、既定 `true`）も [ADR-0002](./0002-standard-architecture.md) に準拠。
- **Layer 4（PostgreSQL スキーマ・ロール・FORCE RLS 分離）:** `dbadmin`（`db-bootstrap` 専用）、`migrator`（`api-migrate` 専用）、`auth_user`（`auth.*` DML のみ）、`app_user`（`app.*` DML のみ、`NOBYPASSRLS`）の 4 ロール分離と `set_config('app.current_tenant_id', $1, true)` による fail-closed RLS をそのまま適用。

---

## 5. アクセス制御・マルチプロバイダログイン・E2E 認証・ローカル開発

### 5.1 マルチプロバイダログイン（`/login`）と Cognito ドメイン構築順

- `/login` は [ADR-0003](./0003-aws-light-architecture.md) と同じく環境変数に応じて **Cognito** / **Google OAuth** ボタンを動的に表示・非表示切替します。
- 独自ドメインなし（`dev` 既定）では `AuthStack` が prefix domain を作成し、`ServiceStack` が CloudFront URL 上のコールバック（`/api/auth/callback/cognito`・`/account/passkey`・`/account/passkey/callback`）で App Client を作成します。独自ドメインあり（`prod` 必須）では `EdgeStack`（`us-east-1`）で `<domain>` と `auth.<domain>` の ACM 証明書を作成し、`ServiceStack` 内で親アプリ Alias 作成後に Cognito カスタムドメイン `auth.<domain>` を `DependsOn` で生成、`appTask` をその Alias の後に順序付けます。
- WAF は `DataProtectionConfig` と `RedactedFields` により `cookie`・`authorization` の値をログおよび sampled requests の双方で `REDACTED` に置換します。

### 5.2 Allowlist・E2E 認証・ローカル開発

- `AUTH_ACCESS_MODE`（既定 `allowlist`）・`ALLOWED_EMAILS`・`ALLOWED_DOMAINS` は Cognito・Google OAuth 双方に共通適用。
- `ENABLE_E2E_PASSWORD_AUTH="false"` を本番スタックで CDK Aspect（`PasswordLoginGuard`）により強制。
- ローカル開発は [ADR-0002](./0002-standard-architecture.md) と完全共通（`docker compose --profile standard up -d` の PostgreSQL 18 + `docker/postgres/initdb.d/`）。

---

## 6. AWS CDK 構成（`infra/aws/standard/`）

`infra/gcp/standard/` と対称な独立 CDK プロジェクトとして配置します:

- `bin/app.ts` / `cdk.json` — `bun bin/app.ts` 実行（`defaultCrossStackReferences: "weak"`）。
- `lib/config.ts` — `dev` / `prod` サイズ、東京 AZ（`apne1-az3` 除外）、`cloudFrontOriginPrefixListId`（`pl-58a04531`）、任意 `cloudFrontOriginSecurityGroupId`、Aurora ACU、WAF、GitHub OIDC 設定。
- `lib/network-stack.ts`（`NetworkStack`）— 3 層 VPC、IGW、NAT Gateway、S3 Gateway Endpoint、VPC Flow Logs。
- `lib/data-stack.ts`（`DataStack`）— Aurora PostgreSQL 18 Serverless v2（`rds.force_ssl = 1`）、DB ロールシークレット、ECR リポジトリ（`app`, `api`, `IMMUTABLE`）。
- `lib/edge-stack.ts`（`EdgeStack`, `us-east-1`）— CloudFront 用 WAF Web ACL + `<domain>` / `auth.<domain>` ACM 証明書。
- `lib/auth-stack.ts`（`AuthStack`）— Cognito User Pool（Essentials、MFA 必須: TOTP + パスキー）+ prefix domain（独自ドメイン未設定時）。
- `lib/service-stack.ts`（`ServiceStack`）— ECS Cluster（Container Insights Enhanced + Service Connect）、内部 ALB、CloudFront + VPC Origin + CloudFront Function + 任意 Flat-Rate プラン、Cognito App Client & カスタムドメイン、`app` / `api` Fargate サービス、単発タスク（`db-bootstrap`, `api-migrate`）。
- `lib/github-oidc-stack.ts` / `lib/budget-stack.ts` / `lib/nag.ts` / `lib/password-login-guard.ts` / `test/` — GitHub OIDC、AWS Budgets、cdk-nag、本番 E2E ガード、Vitest テスト。

---

## 7. 実機検証記録（`ap-northeast-1` + `us-east-1`、Issue #87）

AWS 実環境（`ap-northeast-1` + `us-east-1`、`dev`、独自ドメインなし `*.cloudfront.net`）にてデプロイ・ブラウザ操作検証・逆順クリーン破棄を一貫確認し、本 ADR を `stable` / `accepted` へ昇格しました。

- **エッジ・WAF・プライベート入口経路:** CloudFront + AWS WAFv2（`us-east-1`、KnownBadInputs/Log4j プローブを `403` で遮断、`cookie`/`authorization` 伏せ字）→ CloudFront VPC Origin → 内部 ALB → ECS Fargate ARM64（`app`・`api` とも `readonlyRootFilesystem: true`、ECS Service Connect 連携）を確認。
- **Aurora PostgreSQL 18 `db-bootstrap` & `api-migrate`:** 固定ピン留め済み `/certs/rds-global-bundle.pem` による `sslmode=verify-full` 接続のもと、Aurora `rds_superuser` 制約に対応した冪等ロール更新、Secrets Manager への `ClientRequestToken` 付き URL 同期、`public` スキーマを閉じたまま `sqlx::migrate!` を実行するための `migrator` 専用 `migrations` スキーマ（`search_path = migrations`）を検証・確定。
- **Cognito Managed Login v2 & テナント RLS:** `colorSchemeMode: "DYNAMIC"` によるライト／ダーク自動追従、Better Auth PostgreSQL DB セッション（`auth` スキーマ）、内部 Connect RPC 経由の `FORCE ROW LEVEL SECURITY` テナント分離 CRUD を確認。
- **逆順クリーン破棄:** ECR リポジトリおよび S3 ログバケットを空にしたうえで `Budget` → `Service` → `Auth` / `Edge`（`us-east-1`） / `Data` → `Network` の順に削除し、課金残存リソースがゼロであることを確認。
