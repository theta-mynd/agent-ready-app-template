> 言語: [English](../../adr/0003-aws-light-architecture.md) | **日本語**

# ADR-0003: Light 構成アーキテクチャ設計（AWS / 月額 $10 未満 / Scale-to-Zero）

- **構成図:** [aws/light-architecture.drawio.svg](../../architecture/aws/light-architecture.drawio.svg)（編集用原本: [aws/light-architecture.drawio](../../architecture/aws/light-architecture.drawio)）
- **関連 ADR:** [ADR-0001: Light 構成アーキテクチャ設計（GCP）](./0001-light-architecture.md) | [ADR-0004: Standard 構成アーキテクチャ設計（AWS）](./0004-aws-standard-architecture.md)
- **ロードマップ & 実装:** [Issue #54](https://github.com/theta-mynd/agent-ready-app-template/issues/54) | [infra/aws/](../../../infra/aws/) | [compose.yaml](../../../compose.yaml)

---

## 1. 背景と制約条件

[ADR-0001](./0001-light-architecture.md) で定義した Google Cloud 向け **Light 構成**（月額 `$10` 未満・完全 Scale-to-Zero）と同等の開発体験を AWS 上で実現するため、[Issue #54](https://github.com/theta-mynd/agent-ready-app-template/issues/54) として AWS ネイティブな Light 構成を定義します。

1. **コスト上限:** 低〜通常トラフィック時の月額 AWS 費用を **`$10` 未満**（アイドル時は **`$0〜$1.50/月`** 程度）に抑えること。
2. **完全 Scale-to-Zero & VPC オーバーヘッド排除:** ALB・NAT Gateway・常時起動 ECS タスク・プロビジョニング済み RDS/Aurora といった固定費リソースを持たないこと。
3. **Lambda@Edge 不要の AWS ネイティブエッジ保護:** パブリックなコンピュートエンドポイントを Amazon CloudFront + Origin Access Control (OAC) の背後に完全に閉じ込めつつ、SvelteKit の SSR・フォーム `actions`（`POST`）・CSRF 検証・正確な接続元 IP 取得を成立させること。
4. **AWS 標準認証とマルチプロバイダ対応:** AWS の標準 IdP として **Amazon Cognito Managed Login**（Essentials プラン、MFA 必須 + パスキー）を採用しつつ、`/login` では環境変数の有無に応じて **Cognito** と **Google OAuth 2.0** のボタン表示を動的に切り替えられるようにすること（GCP/AWS 双方で任意のプロバイダを有効化可能）。
5. **公開テンプレート安全性と対称な IaC:** Git・イメージに秘密情報を含めず、GitHub Actions は AWS IAM OIDC でキーレス認証。CDK は `infra/gcp/light/` と対称な `infra/aws/light/` に配置し、`bun run init --cloud=aws --variant=light` で昇格可能にすること。

---

## 2. 決定事項

| レイヤー | 採用技術・サービス | 選定理由 |
| :--- | :--- | :--- |
| **エッジ / CDN** | **Amazon CloudFront** + **CloudFront Functions（`cloudfront-js-2.0`, `viewer-request`）** + マネージド `SecurityHeadersPolicy` | Pay-as-you-go の永年無料枠（月 1 TB 転送・1,000 万 req・CloudFront Functions 200 万回）により `$0`。CloudFront Functions が単一値の `x-client-ip`・`x-viewer-host`・`x-viewer-proto` を viewer 送信値ごと上書き注入するため、**Lambda@Edge は不要**。 |
| **オリジン保護 (OAC)** | **CloudFront OAC**（`originType: lambda`, `signingBehavior: always-amz-auth`, SigV4）+ Web Function リソースベースポリシー | Lambda Web Functions は `always-amz-auth` 下で `POST`/`PUT`/`PATCH` の `UNSIGNED-PAYLOAD` 署名をネイティブに受け付け、viewer の `Authorization` ヘッダーも保持する（従来の Lambda Function URL OAC のような `x-amz-content-sha256` 計算不要）。リソースポリシーで自ディストリビューション（`aws:SourceArn`）のみを `Allow` し、それ以外を明示 `Deny` する。 |
| **WAF / CloudFront 課金モード** | 設定可能な `wafMode`: **`none`（既定、Pay-as-you-go `$0`）** \| `flat-rate-free`（WAF 込み `$0/月`） \| `pay-as-you-go`（`us-east-1` 従量 WAF） | 従量課金 AWS WAF は固定費（現行 `$5/ACL + $1/ルール`、2027-02-01 以降は保護リソース `~$7.30/月`）が `$10` 枠の大半を占めるため、既定を `none` とし AWS Free Tier 期間中の新規アカウントでも確実に `<$10/月` に収める。`flat-rate-free` を選べば `AWS::PricingPlanManager::Subscription`（`PlanTier: FREE`, `$0/月`, WAF 最大 5 ルール込み・超過課金なし）を有効化可能。`pay-as-you-go` では `AWSManagedRulesCommonRuleSet` の `SizeRestrictions_BODY`（8 KB）を `Count` へ上書きし、設定可能な `MaxRequestBodySize` ルール（`waf.maxBodyBytes`、既定 **16 KB** = CloudFront WAF の無料検査上限、`AssociationConfig` により追加料金で最大 64 KB まで拡張可、`none` でアプリ側制限へ委譲）で制御する。`flat-rate-free` はマネージドのボディ検査ルールを持たないため `waf.maxBodyBytes` の既定を **`none`** とし、最大 16 KB までのオプトインのみ許可する。大きなファイルはオブジェクトストレージ（S3 署名付き URL 等）への直接アップロードを推奨。 |
| **コンピュート（`apps/web`）** | **AWS Lambda Web Functions**（`AWS::Lambda::WebFunction`, `ap-northeast-1`, `nodejs26.x` ARM64, `endpointType: HomeRegion`, `authType: IamAuth`） | 1 実行環境で最大 64 並列 HTTP リクエストを処理し、アイドル時は完全 Scale-to-Zero。リクエスト数 + アクティブ CPU 時間（I/O 待機中は CPU 非課金）+ メモリ課金。バージョニング有効な S3 コードバケット上の `@sveltejs/adapter-node` zip としてデプロイし、高速 listen（`AWS_LAMBDA_HTTP_ENDPOINT`）と 1 秒以内の `SIGTERM` 終了を実装。 |
| **Web アプリ / BFF & UI** | **Svelte 5 + SvelteKit 3**（Lambda Web Functions 向け `@sveltejs/adapter-node` バンドル）+ **shadcn-svelte**（`sidebar-07` / `login-03`）+ `mode-watcher` | [ADR-0001](./0001-light-architecture.md) と同じ SvelteKit `load()` / フォーム `actions` BFF 構造と UI ベースラインを維持。 |
| **認証** | **Better Auth（Stateless JWE Cookie モード）** + **Amazon Cognito Managed Login v2**（Essentials、MFA 必須: TOTP + パスキー）+ 任意で **Google OAuth 2.0** | [ADR-0001](./0001-light-architecture.md) と完全に同じ Stateless Cookie 方式（セッション検証の DB 読み取り **0 回**）。Cognito Essentials は月 10,000 MAU 無料・セルフサインアップ無効（管理者作成）。`/login` は環境変数に応じて Cognito / Google OAuth ボタンを動的に表示・非表示切替。 |
| **データストア（アプリデータ専用）** | **Amazon Aurora DSQL**（`ap-northeast-1`、単一リージョンクラスタ、パブリック TLS エンドポイント、IAM 認証専用） | 永年無料枠（月 **100,000 DPU + 1 GB-月**）、アイドル時 **`0 DPU`（`$0`）** の完全サーバーレス分散 PostgreSQL 互換 DB。**VPC・NAT・パスワード不要**。公式 `@aws/aurora-dsql-postgresjs-connector`（`sslmode=verify-full`, Amazon Root CA 1, IAM トークン `dsql:DbConnect`）経由でアプリデータ（`todos` テーブル等）のみを格納。 |
| **DB 初期化 & マイグレーション** | 一度きりの **Lambda Event Function**（`db-job`, `nodejs26.x` ARM64, VPC 外） | デプロイ時のみ `dsql:DbConnectAdmin` で接続し、`app` ロール作成、`AWS IAM GRANT app TO '<WebExecutionRoleArn>'`、DSQL 互換マイグレーション（1 TX 1 DDL・`CREATE INDEX ASYNC`）、テーブル DML 権限付与を実行。 |
| **シークレット & 実行時設定** | **AWS Secrets Manager**（`better-auth-secret`, `cognito-client-secret`, 任意の Google OAuth 鍵）+ **SSM Parameter Store**（非秘匿の `ORIGIN`, `COGNITO_CLIENT_ID`） | Lambda Web Functions ベストプラクティスに従いリビジョン環境変数やテンプレートに秘密を置かず、起動 listen 後に非同期取得。プレフィックス固定名で参照することで CloudFormation 循環参照を回避し、**独自ドメインなし（`*.cloudfront.net`）でも Cognito ログインが初期状態から動作**する。 |
| **デスクトップ** | **Tauri**（`apps/desktop/` で `apps/web` をラップ） | Google OAuth は OS ブラウザ + Deep Link へ委譲し、Cognito Managed Login も OS ブラウザ + Deep Link（各 OS の WebView 間でパスキー/WebAuthn 動作を統一）または任意の WebView オリジン許可リストに対応。 |
| **CI/CD & IaC** | **AWS CDK**（`infra/aws/light/`, `bun bin/app.ts`）+ **`cdk-nag`** + **GitHub Actions OIDC** + **AWS Budgets**（`$5` / `$8` / `$10`） | `infra/gcp/light/` と対称な独立プロジェクト構成で、`bun run init --cloud=aws --variant=light` による `infra/` 昇格にそのまま適合。 |

---

## 3. 月額コスト見積もりと超過リスク

### 月額コスト見積もり（`ap-northeast-1`、既定 `wafMode = "none"`）

| サービス | 無料枠 / 課金モデル概要 | アイドル時 | 低トラフィック時 |
| :--- | :--- | :--- | :--- |
| **Amazon CloudFront** | 永年無料枠: 月 1 TB 転送 + 1,000 万 req（Pay-as-you-go） | $0 | $0 |
| **CloudFront Functions** | 永年無料枠: 月 200 万回（超過 `$0.10/100 万回`） | $0 | $0 |
| **AWS Lambda Web Functions** | ARM64、リクエスト + アクティブ CPU + メモリ、アイドル時 Scale-to-Zero | $0 | $0–$2.00 |
| **Amazon Aurora DSQL** | 永年無料枠: 月 100k DPU + 1 GB-月（アイドル `0 DPU`、超過 `$8/1M DPU`） | $0 | $0–$2.00 |
| **Amazon Cognito（Essentials）** | 無料枠: 月 10,000 MAU | $0 | $0 |
| **AWS Secrets Manager** | `$0.40/シークレット/月`（`better-auth-secret` + `cognito-client-secret` の 2 個、Google OAuth 追加時 +1〜2 個） | ~$0.80–$1.20 | ~$0.80–$1.60 |
| **S3（コード・ログ）& CloudWatch Logs** | CloudWatch 5 GB 無料、小容量 zip/ログは数セント規模 | ~$0–$0.20 | ~$0.10–$0.50 |
| **SSM Parameter Store（Standard）** | 標準パラメータ無料 | $0 | $0 |
| **合計（`wafMode = "none"`）** | — | **~$0.80–$1.40 / 月** | **~$1.00–$6.00 / 月** |
| *任意: `wafMode = "flat-rate-free"`* | *CloudFront Flat-Rate Free プラン: 月 `$0`・超過なし・WAF（最大 5 ルール）込み* | *+$0* | *+$0* |
| *任意: `wafMode = "pay-as-you-go"`* | *従量 WAF（現行 `$5/ACL + $1/ルール`、2027-02 以降 `~$7.30/月`）* | *+$7.30–$9.00* | *+$7.30–$9.50* |

### 主な超過リスクと対策

- **従量 WAF の誤有効化:** `wafMode = "pay-as-you-go"` を有効にするとアイドル費が `$10/月` 前後まで上昇します。既定は `none` とし、WAF が必要な場合は `$0` の `flat-rate-free`（アカウントあたり最大 3 プラン、AWS Free Tier 期間中アカウントは対象外）を選択してください。
- **Aurora DSQL の DPU 消費増大:** Stateless Cookie によりセッション検証の DPU 消費は **0** です。一覧クエリには必ず `LIMIT` を強制し、`TotalDPU` の CloudWatch アラームを設定します。
- **Lambda Web Function の同時実行暴走:** `CfnWebFunctionEndpoint` に `maxEnvironments`（dev: `2`, prod: `10`）と `rateLimit`（dev: `100` req/s, prod: `1000` req/s）を設定して費用・DB 接続数の上限を固定します。
- **S3 コードバケットのバージョン誤削除:** 稼働中・ロールバック用のリビジョンが参照するオブジェクトバージョンをライフサイクルで自動削除するとリビジョンが `Failed` になるため、自動期限切れは付けずデプロイツール側で未参照分のみ整理します。
- **AWS Budgets:** `$5`（50%）・`$8`（80%）・`$10`（100%）の段階アラートを配置します。

---

## 4. セキュリティ設計とトレードオフ

1. **CloudFront 経由のみのオリジン境界（OAC + 明示 Deny）**
   - Lambda Web Function のエンドポイントドメインは常にインターネット到達可能なため、`authType: IamAuth` + CloudFront OAC（`always-amz-auth`）に加え、リソースベースポリシーで自ディストリビューション（`aws:SourceArn`）のみ `Allow`、それ以外（同一アカウント内の強い権限を持つ IAM プリンシパル含む）を明示 `Deny` します。
   - 直接アクセスが必ず `403` で拒否される前提により、CloudFront Function が上書き注入する `x-client-ip`・`x-viewer-host`・`x-viewer-proto` を SvelteKit が安全に信頼できます。
2. **Better Auth Stateless JWE Cookie のトレードオフ**
   - **利点:** 毎リクエストの Aurora DSQL 読み取りがゼロになり低レイテンシ・低コスト（[ADR-0001](./0001-light-architecture.md) と同等）。
   - **制約:** `BETTER_AUTH_SECRET` をローテーションしない限りデバイス単位の即時失効ができません。即時失効やマルチテナント RLS が必要な場合は Standard 構成（[ADR-0004](./0004-aws-standard-architecture.md)）へ移行します。
3. **Aurora DSQL 最小権限 IAM と互換制約**
   - `WebExecutionRole` には `dsql:DbConnect` のみを付与して非管理者 `app` ロール（テーブル DML のみ、DDL 不可）で接続し、`dsql:DbConnectAdmin` はデプロイ時の `DbJobRole` のみに限定します。
   - 単一 DB `postgres`、`Repeatable Read`（OCC 衝突 `40001` のリトライ必須）、1 TX 1 DDL、`CREATE INDEX ASYNC`、最大 3,000 行/TX、最大接続時間 60 分（プール `max_lifetime` を 30〜50 分に設定し、公式コネクタで 15 分 IAM トークンを自動更新）に従います。
4. **Amazon Cognito の堅牢化（MFA 必須 + パスキー）**
   - セルフサインアップ無効、MFA 必須（TOTP のみ、SMS 不使用）、第 1 要素に `PASSWORD` と `WEB_AUTHN`（パスキー）を許可し、`WebAuthnFactorConfiguration: MULTI_FACTOR_WITH_USER_VERIFICATION` によりパスキー単体で MFA を満たす設定にします。
5. **本番 E2E パスワードログイン抑止ガード**
   - CDK Aspect（`PasswordLoginGuard`）により、本番スタックで `ENABLE_E2E_PASSWORD_AUTH` が `"false"` 以外になると synth 時点でエラー終了します。

---

## 5. アクセス制御・マルチプロバイダログイン・E2E 認証・ローカル開発

### 5.1 マルチプロバイダログイン（`/login`）と環境変数トグル

- **動的プロバイダ登録（`apps/web/src/lib/server/auth.ts`）:**
  - `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` が設定されていれば `/login` に **Google OAuth** ボタンを表示。
  - `COGNITO_CLIENT_ID` / `COGNITO_CLIENT_SECRET` / `COGNITO_DOMAIN` / `COGNITO_REGION` / `COGNITO_USER_POOL_ID` が設定されていれば **Cognito** ボタンを表示。
  - GCP・AWS いずれのクラウドでも環境変数の組み合わせだけで片方または両方を有効化できます。
- **独自ドメインなし（`*.cloudfront.net`）での初期動作:**
  - `WebRevision` には固定名の `ORIGIN_PARAMETER`・`COGNITO_CLIENT_ID_PARAMETER`・`COGNITO_CLIENT_SECRET_ID` のみを渡し、起動 listen 後に非同期で読み込むことで CloudFormation 循環参照を解消し、独自ドメインなしでも Cognito ログインが動作します。独自ドメイン指定時は `https://<domain>` と Cognito カスタムドメイン `auth.<domain>` へシームレスに対応します。

### 5.2 アクセス制限（Allowlist）と E2E パスワードログイン

- `AUTH_ACCESS_MODE`（既定 `allowlist` / `open`）・`ALLOWED_EMAILS`・`ALLOWED_DOMAINS` は Cognito・Google OAuth 双方に共通適用（DB 読み取り 0 回）。
- `ENABLE_E2E_PASSWORD_AUTH` は本番で `"false"` 固定。ローカル / CI の E2E 実行時のみ `true` でインメモリ SQLite を用いてテストユーザーをシードします。

### 5.3 ローカル開発（PostgreSQL 18 による DSQL 代替）

- Aurora DSQL に公式エミュレータが存在しないため、ローカル開発ではルート [compose.yaml](../../../compose.yaml) の **PostgreSQL 18 コンテナ** を再利用し、DSQL 互換 SQL（UUID PK・`SAVEPOINT` 不使用・単一 DDL）を保ったまま開発・結合テストを行います。
- `bun run bundle:lambda` で作成した Node.js 26 用 zip はローカルで `AWS_LAMBDA_HTTP_ENDPOINT=127.0.0.1:3999 node index.js` として事前検証できます。

---

## 6. AWS CDK 構成（`infra/aws/light/`）

`infra/gcp/light/` と対称な独立 CDK プロジェクトとして配置します:

- `bin/app.ts` / `cdk.json` — `bun bin/app.ts` で直接実行（`defaultCrossStackReferences: "weak"` で `us-east-1` → `ap-northeast-1` をカスタムリソース Lambda なしで参照）。
- `lib/config.ts` — `dev` / `prod` 設定、`wafMode`（`none` | `flat-rate-free` | `pay-as-you-go`）、独自ドメイン、DSQL 削除保護、Web Function スケール上限。
- `lib/data-stack.ts`（`LightDataStack`）— Aurora DSQL `CfnCluster` + バージョニング有効な S3 `CodeBucket`。
- `lib/edge-stack.ts`（`LightEdgeStack`, `us-east-1`, WAF または独自ドメイン有効時）— CloudFront 用 `CfnWebACL`（`cookie`/`authorization` 伏せ字）および ACM 証明書。
- `lib/auth-stack.ts`（`LightAuthStack`）— Cognito User Pool（Essentials、MFA 必須: TOTP + パスキー）+ 独自ドメイン未設定時の prefix domain。
- `lib/web-stack.ts`（`LightWebStack`）— `CfnWebFunction` / `Revision` / `Endpoint`（`IamAuth`）、リソースポリシー、CloudFront + OAC（`always-amz-auth`）+ CloudFront Function、任意で Flat-Rate Free `CfnSubscription`、Cognito App Client + Secrets Manager + SSM パラメータ、`DbJob` Lambda。
- `lib/github-oidc-stack.ts` / `lib/budget-stack.ts` / `lib/nag.ts` / `lib/password-login-guard.ts` / `test/` — GitHub OIDC、AWS Budgets、cdk-nag、本番 E2E ガード、Vitest テンプレートテスト。

---

## 7. 実機検証記録（`ap-northeast-1`、Issue #87）

AWS 実環境（`ap-northeast-1`、`dev`、`wafMode = "none"`、独自ドメインなし `*.cloudfront.net`）にてデプロイ・ブラウザ操作検証・クリーン破棄を一貫確認し、本 ADR を `stable` / `accepted` へ昇格しました。

- **オリジン直接アクセス遮断:** Lambda Web Function Endpoint（`*.lambda-web.ap-northeast-1.on.aws`）への未署名リクエストおよび IAM SigV4 署名付きリクエストの双方が `403 Forbidden` となる一方、CloudFront 経由はセキュリティヘッダー・HTTP/3 付きで `HTTP/2 200` を返却することを確認。
- **Aurora DSQL `db-job` と CRUD:** 初回実行で非管理者 `app` ロール作成・マイグレーション適用（`migrated: 2`, `grantedTables: true`）、再実行での冪等性（`migrated: 0`, `skipped: 2`）、および `sslmode=verify-full` IAM 認証での認証済み Todo CRUD を確認。
- **Cognito Managed Login v2 と UI 調整:** `CfnManagedLoginBranding` の `settings.categories.global.colorSchemeMode: "DYNAMIC"` によりブラウザ／OS のライト・ダークモードに自動追従すること、独自ドメインなしでの MFA / パスキーログイン、`/todos`・ホーム・サイドバーの Aurora DSQL 表記、および `shadcn-svelte` 製 `+error.svelte` の 404 表示を確認。
- **クリーン破棄:** S3 コード／ログバケットを空にしたうえで全スタック（`Budget` / `Web` / `Auth` / `Data`）を削除し、課金残存リソースがゼロであることを確認。
