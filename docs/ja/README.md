> 言語: [English](../../README.md) | **日本語**

# agent-ready-app-template

**AI コーディングエージェントがそのまま開発を始められる** Google Cloud / AWS / Microsoft Azure 対応 Web・デスクトップ & モバイルアプリテンプレートです（**Svelte 5 + SvelteKit 3 + Tauri v2** ベース、`apps/native/` でデスクトップ + Android/iOS 対応、スタンドアロン `apps/desktop-local/` 同梱、**Light** 月額 $10 未満 / **Standard** Rust Connect RPC + PostgreSQL 18 RLS の 2 構成に対応）。毎回のアーキテクチャ設計や試行錯誤によるトークン消費を抑え、ビジネスロジックとカスタマイズに集中できます。

> **ステータス:** **GCP**（Light / Standard）・**AWS**（Light / Standard）・**Microsoft Azure**（Light: Container Apps Consumption + Cosmos DB Serverless + Entra ID、Standard: VNet 統合 Container Apps + 内部 Rust API + PostgreSQL 18 Flexible Server RLS）の全 6 クラウド構成、**統合ネイティブシェル**（`apps/native/`: Windows/macOS/Linux + Android API 34+ & iOS 26.0+）、および **ローカル完結デスクトップ**（`apps/desktop-local/`、クラウド非依存 Tauri v2 + SQLite）がアプリ・IaC・CI/CD・CLI（`--cloud=gcp|aws|azure`、`--platforms=all|desktop|mobile`、`--native=all|desktop|mobile|none`、`--target=desktop-local`）まで実装済み・検証済みです。ただし iOS ビルドの検証は現時点でローカルの Simulator のみです（CI ジョブはまだ成功していません。[#405](https://github.com/theta-mynd/agent-ready-app-template/issues/405) を参照）。既存リポジトリへの `bunx` 配置と新規リポジトリ向けの `bun run init` の両方に対応しています。変更履歴は [CHANGELOG.md](../../CHANGELOG.md) を参照してください。

---

## コンセプト：なぜこのテンプレートを使うのか

AI コーディングエージェントにゼロからアプリを作らせると、**アーキテクチャ設計 → プロトタイプ作成 → 認証/セキュリティ修正 → IaC デバッグ** の手戻りループで大量のトークンと時間を消費しがちです。

**agent-ready-app-template** はこのムダをなくすために設計されています：

1. **ボイラープレートを省き、機能開発にトークンを集中:** マルチプロバイダー認証（Google OAuth 2.0 / Amazon Cognito Managed Login / Microsoft Entra ID Workforce OAuth を環境変数で `/login` に動的切替）、Allowlist 認可、セキュリティヘッダー（CSP/HSTS）、PostgreSQL RLS、distroless コンテナ / Lambda Web Functions、Terraform / AWS CDK / Azure Bicep (+ AVM) IaC、鍵なし OIDC CI/CD まで検証済みの土台から開発を開始できます。
2. **AI エージェント前提のガードレール設計:** `AGENTS.md` / `GEMINI.md` / `CLAUDE.md`、OKF v0.3 準拠の ADR（`docs/adr/`）、バンドル済み Svelte 5 / `shadcn-svelte` スキル（`apps/web/.agents/skills/`）、層分離された BFF（`src/lib/server/`）により、エージェントが設計を崩さず安全に拡張・カスタマイズできます。
3. **クラウド（`gcp` / `aws` / `azure`）と構成（`light` / `standard`）を選んで自由に改造:** まずは `bunx` または `bun run init` でクラウドと構成を確定し、不要なスキャフォールドを整理してから自由にカスタマイズできます。

---

## サンプル UI

[`shadcn-svelte`](https://www.shadcn-svelte.com)（`sidebar-07` / `login-03`）・[`mode-watcher`](https://mode-watcher.svecosystem.com)（Light / Dark / System 対応 — 下のプレビューは GitHub のテーマに自動連動します）・[Paraglide JS](https://paraglidejs.com)（日英 i18n）で構成されたスターター Web 画面です：

<table>
  <tr>
    <td width="50%" align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="../screenshots/web-overview-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="../screenshots/web-overview-light.png" />
        <img alt="sidebar-07 ナビゲーションとランタイムカードを備えた Overview 画面" src="../screenshots/web-overview-light.png" />
      </picture>
      <br />
      <sub><strong>Overview</strong>（<code>/</code>）— <code>sidebar-07</code> レイアウト &amp; ステータスカード</sub>
    </td>
    <td width="50%" align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="../screenshots/web-login-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="../screenshots/web-login-light.png" />
        <img alt="Cognito / Microsoft Entra ID / Google OAuth に対応した Login 画面" src="../screenshots/web-login-light.png" />
      </picture>
      <br />
      <sub><strong>Login</strong>（<code>/login</code>）— <code>login-03</code> &amp; マルチプロバイダー OAuth</sub>
    </td>
  </tr>
</table>

---

## クイックスタート

### 方法 A：既存リポジトリへ配置する（`bunx`・クローン不要）

既存（または空）のリポジトリルートから直接実行することで、`web` のみ・`native` のみ・両方・`desktop-local` を既存ファイルを壊さずに配置できます：

```bash
# 対話モード（配置対象・クラウド・構成・アプリ名スラッグ・CI/ドキュメント有無を順に入力）
bunx github:theta-mynd/agent-ready-app-template

# ファイルを変更せずに追加内容と既存ファイルとの衝突を確認（ドライラン）
bunx github:theta-mynd/agent-ready-app-template --target=web --variant=light --cloud=gcp --name=my-app --dry-run

# GCP Light 構成の web（apps/web + Terraform infra/ + compose.yaml）のみ配置
bunx github:theta-mynd/agent-ready-app-template --target=web --variant=light --cloud=gcp --name=my-app --yes

# AWS Light 構成の web（apps/web + Lambda Web Functions + AWS CDK infra/ + compose.yaml）＋ CI/CD を配置
bunx github:theta-mynd/agent-ready-app-template --target=web --variant=light --cloud=aws --name=my-app --with-ci --yes

# Azure Light 構成の web（apps/web + Cosmos DB + Azure Bicep infra/ + compose.yaml）＋ CI/CD を配置
bunx github:theta-mynd/agent-ready-app-template --target=web --variant=light --cloud=azure --name=my-app --with-ci --yes

# クラウド接続型 Tauri v2 ネイティブシェル（デスクトップ + Android/iOS）のみ配置
bunx github:theta-mynd/agent-ready-app-template --target=native --name=my-app --yes

# デスクトップ専用ネイティブシェルを配置（gen/android/, gen/apple/, native-mobile-ci.yml を除外）
bunx github:theta-mynd/agent-ready-app-template --target=native --platforms=desktop --name=my-app --with-ci --yes

# モバイル専用ネイティブシェルを配置（gen/android/, gen/apple/, native-mobile-ci.yml を残し native-desktop-ci.yml を除外）
bunx github:theta-mynd/agent-ready-app-template --target=native --platforms=mobile --name=my-app --with-ci --yes

# クラウド非依存のローカル完結 Tauri デスクトップアプリ（apps/desktop-local/ + SQLite。クラウド関連ファイルなし）を配置
bunx github:theta-mynd/agent-ready-app-template --target=desktop-local --name=my-app --with-ci --yes

# Azure Standard 構成の web（apps/web + apps/api + Azure Bicep infra/ + proto/ + docker/）＋ native ＋ CI/CD を配置
bunx github:theta-mynd/agent-ready-app-template --target=both --variant=standard --cloud=azure --name=my-saas --with-ci --yes
```

既存リポジトリ向けの主な挙動：
- **`infra/` 直下へ必要構成のみ展開（`desktop-local` はクラウド関連ファイル 0 件）:** クラウドターゲットでは選択したクラウド・構成（例: `gcp/light`、`aws/standard`、`azure/light`）だけが `infra/` 直下に配置されます。`--target=desktop-local` は `apps/desktop-local/` のみを配置（`infra/`・ルート `compose.yaml`・`docker/`・`proto/` は生成せず、`--cloud` / `--variant` / `--keep-api` との併用は即時エラー）、`--name` から衝突しない `-local` 識別子を生成し、既存のクラウド構成リポジトリにも追加共存できます（`.github/dependabot.yml` も自動マージ）。
- **プラットフォームの選択（`--platforms`）:** `--target=native` または `--target=both` では `--platforms <all|desktop|mobile>`（既定: `all`）を指定できます。`desktop` は `gen/android/`・`gen/apple/`・`native-mobile-ci.yml` を除外し、`mobile` は `native-desktop-ci.yml` を除外します（mobile-only 時の CI 制約は [`apps/native/README.md`](../../apps/native/README.md) を参照）。`--target=web` / `--target=desktop-local` との併用はエラーになります。
- **アプリごとの `.gitignore`:** `apps/web/`・`apps/api/`・`apps/native/`・`apps/desktop-local/`・`infra/` はそれぞれ専用の `.gitignore`（依存パッケージ・ビルド成果物・生成コード・`.env*`）を持つため、既存のルート `.gitignore` は変更されません。
- **安全な衝突ハンドリング:** `compose.yaml` などの既存ファイルがある場合はデフォルトで上書きせずスキップし一覧表示します（上書きしたい場合のみ `--force` を指定）。
- **上流フィードバック用スキルを必須配置:** `arat-feedback` Agent Skill（`.agents/skills/arat-feedback/SKILL.md`）を配置し、Claude Code 用に `.claude/skills/arat-feedback` からリンクします（web および `desktop-local` ターゲットでは、同梱の Svelte スキルへの `apps/<app>/.claude/skills/<name>` のリンクも作成。シンボリックリンクを作成できない環境ではディレクトリをコピー）。あわせて `AGENTS.md` にマネージドエリアを追記・更新します（既存の `AGENTS.md` 内容は保持）。テンプレート由来の不具合・表記ミス発見時に、ユーザー承認のもと機密除外して上流 Issue を報告できます。
- **ルート周辺ファイルはオプトイン:** `.github/workflows/*`・`.github/dependabot.yml`・`.gitleaks.toml`（`--with-ci`）やフル版の `AGENTS.md` / `GEMINI.md` / `CLAUDE.md` / `docs/`（`--with-docs`）は明示指定したときだけコピーされます。
- **タグ / ブランチ固定:** `github:theta-mynd/agent-ready-app-template#vX.Y.Z`（または `#<branch>`）のようにバージョン指定も可能です。

#### オフライン / 同梱しての配置（Release アセット）

`bunx github:...` は実行のたびに GitHub からテンプレートを取得します。`v0.9.0` より後の Release には、配置 CLI に必要なファイルだけを収めたチェックサム付きのアーカイブ `agent-ready-app-template-vX.Y.Z-scaffold-source.tar.gz` と `agent-ready-app-template-vX.Y.Z-scaffold-source.tar.gz.sha256`（`sha256sum` 形式）がアセットとして添付されます。チェックサムでバージョンを固定したい場合、自前のツールに同梱したい場合、GitHub に届かない環境で配置したい場合に使えます：

```bash
VERSION=vX.Y.Z
ASSET="agent-ready-app-template-${VERSION}-scaffold-source.tar.gz"

# 2 つのファイルを取得（Release ページからでも可）し、検証して展開
gh release download "$VERSION" --repo theta-mynd/agent-ready-app-template --pattern "$ASSET" --pattern "$ASSET.sha256"
sha256sum -c "$ASSET.sha256"   # macOS: shasum -a 256 -c "$ASSET.sha256"
tar -xzf "$ASSET"              # agent-ready-app-template-${VERSION}-scaffold-source/ ができる

# 配置先リポジトリのルートで実行（オプションは bunx と同じ。GitHub へのアクセスは不要）
bun /path/to/agent-ready-app-template-${VERSION}-scaffold-source/scripts/scaffold.ts --target=desktop-local --name=my-app --with-ci --yes
```

- **中身:** タグのコミット済みツリー（`scripts/pack-scaffold-source.ts` が作成し、`.github/workflows/release-assets.yml` が添付）から、配置 CLI が読まないパスを除いたものです（除外したパスは作成のたびに表示）。現在の除外はレンダリング済みのアーキテクチャ図（`docs/architecture/**/*.svg`）だけで、編集用の `.drawio` と `LICENSE` は含まれます。展開したアーカイブからの配置がチェックアウトからの配置と全ターゲットで同じファイルになることを Scripts CI で検証しています。
- **`--with-docs`:** アーカイブにある `docs/` をそのままコピーするため、レンダリング済みの SVG は含まれません。必要な場合は `.drawio` から書き出すか、リポジトリから取得してください。
- **引き続きネットワークが必要なもの:** 配置したアプリのインストールとビルド（`bun install`、cargo、Playwright のブラウザ、コンテナイメージ）。web ターゲットでは配置 CLI が `bun install --lockfile-only` で `apps/web/bun.lock` を更新し、Bun のキャッシュにないパッケージは npm レジストリから解決します。失敗した場合は警告を表示し、lockfile を更新しないまま残します（後から更新できます）。

### 方法 B：このテンプレートから新規リポジトリを作成する（`bun run init`）

このテンプレートからリポジトリを作成した後、リポジトリルートで `bun run init` を実行すると **GCP / AWS / Azure**（**Light** / **Standard**）またはローカル完結の **Desktop Local** リポジトリ（`--target=desktop-local`）に特化できます：

```bash
# 対話モード（ターゲット・クラウド・構成・アプリ名スラッグ・オプションを順に入力）
bun run init

# ローカル完結デスクトップ専用で初期化（apps/desktop-local/ + desktop-local-ci.yml を残し、クラウドアプリ・infra/・compose.yaml・proto/ を削除）
bun run init -- --target=desktop-local --name=my-local-app --yes

# ファイルを変更せずに変更計画のみ確認（ドライラン）
bun run init -- --variant=standard --cloud=gcp --name=my-saas-app --dry-run

# GCP Standard 構成で初期化（Cloud Run v2 + Cloud SQL PG 18。infra/gcp/standard/ -> infra/ へ昇格）
bun run init -- --variant=standard --cloud=gcp --name=my-saas-app --yes

# GCP Light 構成で初期化（Cloud Run v2 + Firestore。Standard BFF・AWS/Azure Light 関連・apps/api/・proto/ を削除）
bun run init -- --variant=light --cloud=gcp --name=my-lean-app --yes

# AWS Light 構成で初期化（CloudFront + Lambda Web Functions + Aurora DSQL。infra/aws/light/ -> infra/ へ昇格）
bun run init -- --variant=light --cloud=aws --name=my-aws-app --yes

# AWS Standard 構成で初期化（CloudFront VPC Origin + ECS Fargate + Aurora PG 18。infra/aws/standard/ -> infra/ へ昇格）
bun run init -- --variant=standard --cloud=aws --name=my-aws-saas --yes

# Azure Light 構成で初期化（Container Apps Consumption + Cosmos DB Serverless。infra/azure/light/ -> infra/ へ昇格）
bun run init -- --variant=light --cloud=azure --name=my-azure-app --yes

# Azure Standard 構成で初期化（Container Apps + VNet + PostgreSQL 18 Flexible Server RLS。infra/azure/standard/ -> infra/ へ昇格）
bun run init -- --variant=standard --cloud=azure --name=my-azure-saas --yes

# Light 構成で初期化しつつ、参考例として apps/api/ と proto/ を残す
bun run init -- --variant=light --cloud=gcp --keep-api --yes

# デスクトップ専用ネイティブシェルのみ保持（gen/android/, gen/apple/, native-mobile-ci.yml を削除）
bun run init -- --variant=light --cloud=gcp --native=desktop --name=my-desk-app --yes

# Web のみ（apps/native/ と両ネイティブ CI ワークフローを削除）
bun run init -- --variant=light --cloud=gcp --native=none --name=my-web-app --yes
```

`bun run init` による 6 パターン（`cloud × variant`）の変換内容：

| 領域 | `--cloud=gcp --variant=light` | `--cloud=gcp --variant=standard` | `--cloud=aws --variant=light` | `--cloud=aws --variant=standard` | `--cloud=azure --variant=light` | `--cloud=azure --variant=standard` |
| --- | --- | --- | --- | --- | --- | --- |
| **BFF (`apps/web/src/lib/server/`)** | `light/gcp/` を維持し `light/{aws,azure}/`・`lambda/`・`standard/`・`src/lib/gen/` を削除。`backend.ts` と `light/index.ts` を固定 | `standard/` を維持し `light/`・`lambda/` を削除。`backend.ts` を固定 | `light/aws/` と `lambda/` を維持し `light/{gcp,azure}/`・`standard/`・`src/lib/gen/` を削除。`backend.ts` と `light/index.ts` を固定 | `standard/` を維持し `light/`・`lambda/` を削除。`backend.ts` を固定 | `light/azure/` を維持し `light/{gcp,aws}/`・`lambda/`・`standard/`・`src/lib/gen/` を削除。`backend.ts` と `light/index.ts` を固定 | `standard/` を維持し `light/`・`lambda/` を削除。`backend.ts` を固定 |
| **依存 (`apps/web/package.json`)** | `@google-cloud/firestore` を維持し `pg`, `@connectrpc/*`, `@bufbuild/*`, `postgres`, `@aws-sdk/*`, `@azure/*`, `@sveltejs/adapter-node` を削除 | `pg`, `@connectrpc/*`, `@bufbuild/*` を維持し `@google-cloud/firestore`, `postgres`, `@aws-sdk/*`, `@azure/*`, `@sveltejs/adapter-node` を削除 | `postgres`, `@aws-sdk/*`, `@sveltejs/adapter-node`, `bundle:lambda` を維持し `@google-cloud/firestore`, `@azure/*`, `pg`, `@connectrpc/*`, `@bufbuild/*` を削除 | `pg`, `@connectrpc/*`, `@bufbuild/*` を維持し `@google-cloud/firestore`, `postgres`, `@aws-sdk/*`, `@azure/*`, `@sveltejs/adapter-node` を削除 | `@azure/cosmos`, `@azure/identity` を維持し `@google-cloud/firestore`, `pg`, `@connectrpc/*`, `@bufbuild/*`, `postgres`, `@aws-sdk/*`, `@sveltejs/adapter-node` を削除 | `pg`, `@connectrpc/*`, `@bufbuild/*` を維持し `@google-cloud/firestore`, `postgres`, `@aws-sdk/*`, `@azure/*`, `@sveltejs/adapter-node` を削除 |
| **Rust API & Proto** | 削除（`--keep-api` で維持） | 維持 | 削除（`--keep-api` で維持） | 維持 | 削除（`--keep-api` で維持） | 維持 |
| **ローカル Compose (`compose.yaml`)** | Firestore Emulator | PostgreSQL 18（`auth`/`app` RLS 初期化付き） | PostgreSQL 18（`postgres` DB・ローカル DSQL 代替） | PostgreSQL 18（`auth`/`app` RLS 初期化付き） | Cosmos DB Linux vNext Emulator | PostgreSQL 18（`auth`/`app` RLS 初期化付き） |
| **IaC (`infra/`)** | `gcp/light/` → `infra/`（Terraform） | `gcp/standard/` → `infra/`（Terraform） | `aws/light/` → `infra/`（AWS CDK） | `aws/standard/` → `infra/`（AWS CDK） | `azure/light/` → `infra/`（Azure Bicep + AVM） | `azure/standard/` → `infra/`（Azure Bicep + AVM） |
| **CI/CD (`.github/workflows/`)** | `terraform-validate.yml` + `deploy-gcp.yml` | `terraform-validate.yml` + `deploy-gcp-standard.yml` | `aws-cdk-ci.yml` + `deploy-aws-light.yml` | `aws-cdk-ci.yml` + `deploy-aws-standard.yml` | `azure-bicep-ci.yml` + `deploy-azure-light.yml` | `azure-bicep-ci.yml` + `deploy-azure-standard.yml` |
| **ネイティブシェル（`--native`）** | 全 6 構成で `--native <all\|desktop\|mobile\|none>`（既定: `all`）を指定可能。`desktop` は `gen/android/`・`gen/apple/`・`native-mobile-ci.yml` を削除、`mobile` は `native-desktop-ci.yml` を削除、`none` は `apps/native/` と両ネイティブ CI を削除 | （同上） | （同上） | （同上） | （同上） | （同上） |
| **リネーム (`--name=<slug>`)** | パッケージ名・Tauri 設定 + Android/iOS `gen/` 完全リネーム・Terraform `service_name`・デプロイ既定値 | 左記 + `apps/api/Cargo.toml`・crate の import | パッケージ名・Tauri 設定 + Android/iOS `gen/` 完全リネーム・CDK `prefix`/`stackPrefix` & テスト | 左記 + `apps/api/Cargo.toml`・crate の import | パッケージ名・Tauri 設定 + Android/iOS `gen/` 完全リネーム・Bicep `projectName`（`main.bicep` / `*.bicepparam`） | 左記（`appName`）+ `apps/api/Cargo.toml`・crate の import |

> **マルチプロバイダー認証:** GCP / AWS / Azure 共通の Better Auth 設定により、`/login` は環境変数（`GOOGLE_CLIENT_*`, `COGNITO_*`, `MICROSOFT_*`）で設定されているプロバイダーに応じて **Google OAuth 2.0**・**Amazon Cognito Managed Login**・**Microsoft Entra ID（Workforce）** のボタンを動的に表示・非表示します。どのクラウドでも任意の組み合わせで併用可能です。

### オプションモジュール（Standard のみ）

ファイルストアやキーバリューストアのように、一部のプロジェクトだけが必要とする機能は [`modules/`](../../modules/README.md) にあります。プロジェクトの作成時、または作成後に指定した場合だけ追加されます（[ADR-0009](./adr/0009-optional-modules-architecture.md)）。最新の一覧は `add --list` で確認できます。現在は `orchestration`（既存 PostgreSQL 18 の 2 テーブルを使った冪等クロスドメイン Saga・逆順取消・中断再開）、`files`（AWS Standard 向け Amazon S3 直接署名付き `PUT`・SHA-256 チェックサム・`If-None-Match`・マジックバイト検証・FK ベース日次 GC・ローカル `versitygw`・CDK）、`kvs`（AWS Standard 向けオンデマンド DynamoDB キーバリューストア・ソート可能複合キー・読取時期限検査＋TTL・強整合読取・ローカル `dynamodb-local`・無料 Gateway VPC Endpoint・CDK）、および `cache`（AWS Standard 向け ElastiCache Serverless for Valkey 9 クラスターモードキャッシュ・`SET ... IFEQ` による古い書込の防止・障害時フォールバック・IAM 認証・CDK。東京リージョンで月額 `~$7` の固定最小コストあり、PostgreSQL の性能不足を実測してから導入）が利用可能です。

```bash
# プロジェクトの作成時（`bun run init -- --variant=standard ...` でも同じ --with を指定可能）
bunx github:theta-mynd/agent-ready-app-template --target=web --variant=standard --cloud=aws --name=my-saas --with=<module>,<module> --yes

# 作成後に、既存の Standard プロジェクトのルートで実行
bunx github:theta-mynd/agent-ready-app-template add --list
bunx github:theta-mynd/agent-ready-app-template add <module> --dry-run
bunx github:theta-mynd/agent-ready-app-template add <module> --yes
```

- **変更済みのプロジェクトでも安全:** `add` はモジュールのファイルをコピーし、`arat:module:*` コメントの位置にコードを挿入します。コメントが見つからない場合や、同じファイルが別の内容で存在する場合は推測せず、残りの作業を表示して終了コード `2` で終了します。同じモジュールを 2 回追加しても、差分は発生しません。
- **`.arat.json`:** Standard プロジェクトは、テンプレートのバージョン・クラウド・名前・導入済みモジュールをこのファイルに記録します。コミットしてください。このファイルがないプロジェクトでは、`add` がこれらの値を検出します（`--cloud` と `--name` でも指定可能）。
- **`v0.12.2` 以前で作成したプロジェクト:** `apps/api` が 1 つのクレートですが、現在のモジュールは `server/` と `test-support/` のクレートを必要とするため、`add` は何も書き込む前に停止します。そのバージョンのモジュールを追加してください: `bunx github:theta-mynd/agent-ready-app-template#v0.12.2 add <module>`。
- **オフラインのカタログ:** Release アーカイブにも `modules/` が含まれます: `bun /path/to/agent-ready-app-template-${VERSION}-scaffold-source/scripts/add.ts <module>`。

---

## アーキテクチャ構成

### 1. GCP Light 構成（標準デフォルト — 月額 $10 未満・Scale-to-Zero）

![GCP Light Architecture](../architecture/gcp/light-architecture.drawio.svg)

- **コスト目標:** **月額 $10 未満**（小規模運用で **$0〜$5/月**、アイドル時は **$0/月**）。`min_instance_count = 0` とし、常時課金リソースを排除
- **Compute (`apps/web`):** Cloud Run v2 単一コンテナ（`asia-northeast1`、`min_instance_count = 0`、1 vCPU / 512 MiB、`*.run.app`）上で Svelte 5 + SvelteKit 3（`adapter-bun`）＋ **distroless** イメージを稼働
- **UI & 多言語対応 (i18n):** `shadcn-svelte`（Home: `sidebar-07` / Login: `login-03`）＋ `mode-watcher`（`light` / `dark` / `system`）＋ **Paraglide JS**（`@inlang/paraglide-js`、英語/日本語対応・Cookie 優先 + SSR `Accept-Language` 検出）＋ `apps/web/.agents/skills/` 配下に `shadcn-svelte` と公式 Svelte スキルを配置済み
- **認証:** `better-auth`（**Stateless JWE Cookie モード**）＋ **Google OAuth 2.0**（環境変数で Cognito Managed Login の追加表示にも対応）、Allowlist 認可、E2E テスト専用パスワードログイン切替（本番は `ENABLE_E2E_PASSWORD_AUTH=false` 固定）
- **データストア:** **Cloud Firestore（Standard Edition, Native Mode）** を永年無料枠内で利用。Cloud Run ランタイム SA 経由のサーバーサイド専用アクセスとし、ローカル開発では `compose.yaml` で公式 Firestore Emulator を使用
- **ネイティブシェル (`apps/native`):** `apps/web` をラップする統合 Tauri v2 デスクトップ & モバイルシェル（Windows/macOS/Linux + Android API 34+ & iOS 26.0+。Google OAuth / Cognito / Microsoft Entra ID を OS 標準ブラウザへ委譲し Deep Link で復帰。[apps/native/README.md](../../apps/native/README.md) / [ADR-0008 (日本語)](./adr/0008-unified-native-shell-architecture.md)）
- **Infra & 安全装置 (`infra/gcp/light`):** Terraform により Cloud Run v2、Firestore、Artifact Registry（Cleanup Policy 付き）、Secret Manager、Workload Identity Federation（OIDC）、Cloud Logging、Cloud Billing Budget アラート（`$5` / `$8` / `$10`）を構築
- **設計ドキュメント:** [gcp/light-architecture.drawio](../architecture/gcp/light-architecture.drawio) | [構成図 README](./architecture/README.md) | [ADR 一覧 (OKF v0.3 正本)](../adr/index.md) | [ADR-0001 (日本語)](./adr/0001-light-architecture.md)

### 2. GCP Standard 構成（専用バックエンド API + PostgreSQL 18 RLS）

![GCP Standard Architecture](../architecture/gcp/standard-architecture.drawio.svg)

専用のバックエンド API や PostgreSQL の Row-Level Security（RLS）が必要な案件向けの構成：

- **BFF (`apps/web`):** Svelte 5 + SvelteKit 3。Better Auth は PostgreSQL の `auth` スキーマで DB セッション管理し、業務 CRUD はすべて `src/lib/server/standard/` 経由で短命 HS256 JWT（`x-app-user-token`）＋ GCP OIDC ID トークンを付与して内部 API へ委譲
- **Backend API (`apps/api`):** Rust（`Connect RPC + Axum + sqlx + PostgreSQL 18 RLS`）、内部専用 Cloud Run v2（`INGRESS_TRAFFIC_INTERNAL_ONLY` + Cloud Run IAM）＋ `--migrate-only` の Cloud Run Job
- **Database:** Cloud SQL for PostgreSQL 18（Private IP 専用 + Direct VPC Egress `$0`。※Cloud SQL は Scale-to-Zero 非対応で最小構成でも約 $10〜$15+/月かかるため、月額 $10 未満を重視する場合は **Light** 構成を推奨）
- **Infra (`infra/gcp/standard`):** Terraform によりカスタム VPC + Private Services Access + Private Cloud DNS（`run.app.` → `private.googleapis.com`）、Cloud SQL for PostgreSQL 18（Private IP 専用）、Cloud Run v2（`app`・内部専用 `api`・`migrate` Job、Direct VPC Egress 経由）、最小権限 SA、Secret Manager、WIF（OIDC）、Cloud Billing Budget アラート（`$10` / `$15` / `$20`）を構築
- **設計ドキュメント:** [gcp/standard-architecture.drawio](../architecture/gcp/standard-architecture.drawio) | [構成図 README](./architecture/README.md) | [ADR-0002 (日本語)](./adr/0002-standard-architecture.md)

### 3. AWS Light 構成（月額 $10 未満・Scale-to-Zero サーバーレス）

![AWS Light Architecture](../architecture/aws/light-architecture.drawio.svg)

- **コスト目標:** **月額 $10 未満**（小規模運用で **$0〜$3/月**）。VPC / NAT Gateway / 常時稼働リソースを排除
- **Edge & Compute (`apps/web` + `apps/web/lambda/`):** **Amazon CloudFront**（CloudFront Function によるヘッダー転送 + `wafMode` で `none` / `flat-rate-free` / `pay-as-you-go` を選択可能） → **AWS Lambda Web Functions**（`nodejs26.x` ARM64、`@sveltejs/adapter-node`、IAM SigV4 OAC）＋ DSQL 初期化・マイグレーション専用の **Lambda `db-job`**
- **認証:** `better-auth`（**Stateless JWE Cookie モード**）＋ **Amazon Cognito Managed Login v2**（Essentials、MFA 必須: TOTP + Passkey、Google OAuth 2.0 併用可）
- **データストア:** **Amazon Aurora DSQL**（Scale-to-Zero 分散 PostgreSQL、`@aws-sdk/dsql-signer` による IAM トークン認証＋OCC リトライ対応。ローカル開発は `docker compose --profile aws-light up -d postgres-dsql` で PostgreSQL 18 を代替利用）
- **Infra & 安全装置 (`infra/aws/light`):** スタンドアロン TypeScript **AWS CDK**（`Data`, `Edge`, `Auth`, `Web`, `Budget`, `GithubOidc`）、`cdk-nag` 検査、Secrets Manager + SSM Parameter Store、鍵なし GitHub OIDC、月額 `$10` の AWS Budgets アラート
- **設計ドキュメント:** [aws/light-architecture.drawio](../architecture/aws/light-architecture.drawio) | [infra/aws/README.md](../../infra/aws/README.md) | [ADR-0003 (日本語)](./adr/0003-aws-light-architecture.md)

### 4. AWS Standard 構成（Well-Architected 準拠 ECS Fargate + Aurora PostgreSQL 18 RLS）

![AWS Standard Architecture](../architecture/aws/standard-architecture.drawio.svg)

最小コストよりも **AWS Well-Architected ベストプラクティス**（Private Subnet・NAT Gateway・VPC Origin・Internal ALB・ECS Service Connect・Aurora Serverless v2）を優先した構成：

- **Edge & Ingress:** **Amazon CloudFront** + **AWS WAFv2**（`us-east-1`） → **CloudFront VPC Origin** → Private Subnet 内の **Internal ALB**
- **Compute (`apps/web` & `apps/api`):** **ECS Fargate ARM64**（`app` BFF コンテナと内部 `api` Rust Connect RPC コンテナを **ECS Service Connect** で接続＋ワンショット `db-bootstrap` / `api-migrate` タスク）
- **Database:** Isolated Subnet 上の **Amazon Aurora PostgreSQL 18 Serverless v2**（固定ピン留め済み AWS RDS グローバル CA バンドルによる `sslmode=verify-full` 検証。dev は `minAcu = 0` Scale-to-Zero、prod は Multi-AZ `minAcu = 0.5` + リーダー）
- **認証:** **Amazon Cognito Managed Login v2**（Google OAuth 2.0 併用可）＋ Better Auth PostgreSQL DB セッション（`auth` スキーマ）＋ 内部 Rust API 向け HS256 `x-app-user-token`
- **Infra (`infra/aws/standard`):** スタンドアロン TypeScript **AWS CDK**（`Network`, `Data`, `Edge`, `Auth`, `Service`, `Budget`, `GithubOidc`）、`cdk-nag` 検査、dev 検証時の停止/破棄手順、AWS Budgets アラート（`$100` dev / `$350` prod）
- **設計ドキュメント:** [aws/standard-architecture.drawio](../architecture/aws/standard-architecture.drawio) | [infra/aws/README.md](../../infra/aws/README.md) | [ADR-0004 (日本語)](./adr/0004-aws-standard-architecture.md)

### 5. Azure Light 構成（月額 $10 未満・Scale-to-Zero サーバーレス）

![Azure Light Architecture](../architecture/azure/light-architecture.drawio.svg)

- **コスト目標:** **月額 $10 未満**（ACR Basic 約 `$5/月` を含めて目安 **約 $5.10〜$7.00/月**）。`minReplicas = 0` とし、VNet / NAT Gateway / Dedicated プロファイル / Front Door 等の常時課金リソースを排除
- **Compute (`apps/web`):** **Azure Container Apps（Consumption）**（`japaneast`、`minReplicas = 0`、`0.5 vCPU / 1Gi`、`linux/amd64` 強化 **distroless** イメージを User-Assigned Managed Identity の `AcrPull` により **ACR Basic** からパスワードレスで取得）
- **認証:** `better-auth`（**Stateless JWE Cookie モード**）＋ **Microsoft Entra ID（Workforce）**（`MICROSOFT_CLIENT_*` / `MICROSOFT_TENANT_ID`、Google OAuth 2.0 併用可）、シークレットは **Azure Key Vault**（RBAC モード）から参照
- **データストア:** **Azure Cosmos DB for NoSQL（Serverless）**（アイドル時 `$0`、`disableLocalAuthentication: true`、鍵なし Entra ID データプレーン RBAC `Cosmos DB Built-in Data Contributor`、パーティションキー `/userId`。ローカル開発は `docker compose --profile azure-light up -d` で公式 Linux vNext エミュレーターを利用）
- **Infra & 安全装置 (`infra/azure/light`):** **Azure Bicep + AVM**（`br/public:avm/...`）、2 段階 Key Vault シークレット初期化（`enableKeyVaultSecretRefs = false` → 登録 → `true`）、鍵なし GitHub Actions OIDC（`id-deploy`）、月額 `$10` の Azure Consumption Budget アラート
- **設計ドキュメント:** [azure/light-architecture.drawio](../architecture/azure/light-architecture.drawio) | [infra/azure/README.md](../../infra/azure/README.md) | [ADR-0005 (日本語)](./adr/0005-azure-light-architecture.md)

### 6. Azure Standard 構成（Well-Architected 準拠 Container Apps + PostgreSQL 18 Flexible Server RLS）

![Azure Standard Architecture](../architecture/azure/standard-architecture.drawio.svg)

**Azure Well-Architected ベストプラクティス**（VNet 統合 Container Apps・内部専用 Rust API Ingress・Private DNS 委任 PostgreSQL 18・責務別 UAMI・順次マイグレーション Job）を優先した構成：

- **Edge & Ingress:** **Azure Container Apps** の直接 HTTPS Ingress（既定）または **Azure Application Gateway WAF_v2** 配下の内部専用 ACA Environment（`edgeMode = 'app-gateway-waf'`）を選択可能
- **Compute (`apps/web` & `apps/api`):** **Azure Container Apps（VNet 統合）** 上で外部公開 `apps/web` BFF ＋ 内部専用 `apps/api` Rust Connect RPC（`external: false`）＋ 順次実行の `db-bootstrap` / `api-migrate` **Container Apps Jobs** を稼働（責務分離された UAMI: `id-web`, `id-api`, `id-migrate`）
- **Database:** 委任プライベートサブネット + Private DNS Zone 上の **Azure Database for PostgreSQL 18 Flexible Server**（固定ピン留め済み結合 Azure Root CA バンドル `apps/*/certs/azure-pg-root-ca.pem` による `sslmode=verify-full` 検証。既定 `japaneast` General Purpose / prod は `ZoneRedundant` HA、コスト重視の dev 向けに `japanwest` Burstable `Basv2` パラメータファイルも同梱）
- **認証:** **Microsoft Entra ID（Workforce）**（Google OAuth 2.0 併用可）＋ Better Auth PostgreSQL DB セッション（`auth` スキーマ）＋ 内部 Rust API 向け HS256 `x-app-user-token`。ベースラインは案 A（Entra + SCRAM-SHA-256 併用・Key Vault 管理）、下流向けの完全パスワードレス Entra MI 実装ブループリントを ADR-0006 §4.5 に記載
- **Infra (`infra/azure/standard`):** **Azure Bicep + AVM**、ACR + Key Vault（RBAC + soft-delete + purge protection）、Log Analytics（+ 任意の Application Insights）、鍵なし GitHub Actions OIDC、Azure Consumption Budget アラート
- **設計ドキュメント:** [azure/standard-architecture.drawio](../architecture/azure/standard-architecture.drawio) | [infra/azure/README.md](../../infra/azure/README.md) | [ADR-0006 (日本語)](./adr/0006-azure-standard-architecture.md)

### 7. ローカル完結デスクトップ構成（クラウド費用 `$0`・単一ネイティブバイナリ）

![Standalone Local Desktop Architecture](../architecture/desktop-local/desktop-local-architecture.drawio.svg)

クラウドへ `apps/web` をホストせず、オフラインや閉域／イントラネット環境で単一ネイティブバイナリとして動かしたい業務デスクトップ向け構成：

- **ランタイム (`apps/desktop-local`):** **Svelte 5 + SvelteKit 3** 静的 SPA（`@sveltejs/adapter-static`、`ssr = false`、`shadcn-svelte` `sidebar-07` / `login-03`、Paraglide EN/JA、`disableHeadScriptInjection` + `static/theme-init.js` による厳格 CSP 対応 `mode-watcher`）を同梱した単一ネイティブ **Tauri v2** バイナリ。クラウド資源不要・Sidecar 不要・リリース時ローカル HTTP ポート不要
- **ローカル認証 & 永続化:** Argon2id（`V0x13`・`Params::DEFAULT`・PHC）＋ Rust インメモリ `AuthState`（直列化失敗回数制限、`#[cfg(debug_assertions)]` による Debug 限定シード vs リリース初回セットアップ・リリースバイナリ内シードリテラル 0 件）。差し替え可能な `UserRepository` / `TodoRepository` trait の裏側に同梱 **SQLite**（`rusqlite`・WAL・`app_local_data_dir()/app.db` と Debug 用 `dev/app.db` の分離・差集合マイグレーション＆未知バージョン起動拒否）を配置
- **ネイティブファイルダイアログ & 外部 REST API サンプル:** 非同期 `tauri-plugin-dialog` による JSON エクスポート／インポート（`1 MiB` 読み込み上限・追記トランザクション・WebView へ `fs:` 権限なし）に加え、`/pets` CRUD サンプルを差し替え可能な `PetApiClient` trait（非同期 Rust `reqwest` + `rustls-tls-native-roots`）経由で実装。既定ではローカルのマルチアーキ Petstore コンテナ（`apps/desktop-local/compose.yaml`、`127.0.0.1:18080`、`bun run petstore:up`）に接続し、任意の HTTPS / 社内 API は `DESKTOP_LOCAL_PETSTORE_API_URL` でオプトイン可能（WebView の `connect-src` へ外部オリジンを追加しない）
- **エージェント向けテスト容易性 & CLI 統合:** Biome で強制される単一 IPC 境界（`src/lib/ipc/client.ts`）に dev/test 用 `MockDesktopLocalClient` と Rust ↔ TypeScript 共通 JSON 契約フィクスチャを備え、Vitest・Playwright E2E・`cargo test` を完全オフラインで実行可能。`bunx ... --target=desktop-local` と `bun run init -- --target=desktop-local` の両方に対応しています（`--name` 指定時は衝突しない `-local` 識別子を自動生成）。
- **設計ドキュメント:** [desktop-local/desktop-local-architecture.drawio](../architecture/desktop-local/desktop-local-architecture.drawio) | [apps/desktop-local/README.md](../../apps/desktop-local/README.md) | [ADR-0007 (日本語)](./adr/0007-desktop-local-architecture.md)

---

## ディレクトリ構成

```text
agent-ready-app-template/
├── .github/
│   ├── ISSUE_TEMPLATE/        # Bug / Feature Issue テンプレート（Issue のみ受付）
│   ├── workflows/             # CI（Web App / Rust API / Native Desktop / Native Mobile / Desktop Local / Scripts / Terraform / AWS CDK / Azure Bicep / Gitleaks）、GCP/AWS/Azure デプロイ & Release アセット
│   ├── CONTRIBUTING.md
│   ├── SECURITY.md
│   ├── dependabot.yml
│   └── release.yml
├── apps/
│   ├── web/                   # Svelte 5 + SvelteKit 3 (adapter-bun / adapter-node) + shadcn-svelte + better-auth
│   │   ├── certs/             # 公開 CA バンドル（AWS RDS グローバル CA / Azure PostgreSQL ルート CA）
│   │   ├── lambda/            # AWS Light Lambda Web Functions エントリポイント & Aurora DSQL db-job
│   │   └── src/lib/server/    # 共通ファサード（backend.ts, auth.ts）+ light/{gcp,aws,azure}/ + standard/
│   ├── api/                   # Rust Connect RPC + Axum + sqlx + PostgreSQL 18 RLS API（Standard）
│   ├── native/                # 統合 Tauri v2 デスクトップ & モバイルシェル（gen/android, gen/apple。Google OAuth / Cognito / Microsoft Entra ID + Deep Link）
│   └── desktop-local/         # クラウド非依存・単一バイナリ Tauri v2 アプリ（SvelteKit 静的 SPA + 同梱 SQLite + Argon2id + reqwest API サンプル）
├── infra/
│   ├── gcp/                   # Terraform（light/ と standard/ のルートモジュール）
│   │   ├── light/             # Scale-to-Zero Cloud Run v2 + Firestore（月額 $10 未満）
│   │   └── standard/          # Cloud Run v2（app/api/migrate）+ VPC + Cloud SQL PG 18
│   ├── aws/                   # AWS CDK TypeScript（light/ と standard/ のスタンドアロンプロジェクト）
│   │   ├── light/             # CloudFront + Lambda Web Functions + Aurora DSQL + Cognito（月額 $10 未満）
│   │   └── standard/          # CloudFront VPC Origin + ECS Fargate + Service Connect + Aurora PG 18
│   └── azure/                 # Azure Bicep + AVM（light/ と standard/ のルートテンプレート）
│       ├── light/             # Scale-to-Zero Container Apps + Cosmos DB Serverless + Entra ID（月額 $10 未満）
│       └── standard/          # VNet 統合 Container Apps（web/api/jobs）+ PostgreSQL 18 Flexible Server RLS
├── docker/
│   └── postgres/initdb.d/     # ローカル PostgreSQL 18 初期化スクリプト（`01-init.sql`: auth/app スキーマ & RLS ロール）
├── docs/
│   ├── adr/                   # OKF v0.3 準拠 ADR（英語正本）
│   ├── architecture/          # .drawio / .drawio.svg アーキテクチャ図（gcp/, aws/, azure/, desktop-local/）
│   ├── ja/                    # 主要人間向けドキュメントの日本語ミラー
│   └── screenshots/           # README.md に埋め込む Light/Dark サンプル UI スクリーンショット
├── modules/                   # Standard 向けオプションモジュール（`--with`・`add <module>`。派生プロジェクトからは削除）
├── proto/                     # Buf v2 Protobuf 定義（TenantService, TodoService）
├── scripts/
│   ├── add.ts                 # 既存の Standard プロジェクトへオプションモジュールを追加（`add <module>`）
│   ├── init.ts                # 構成切替スクリプト（`bun run init`、GCP/AWS/Azure の Light/Standard・`--native`・`desktop-local` 対応）
│   ├── init.test.ts           # `bun run init` の E2E マトリクス検証テスト（`bun run test:init`）
│   ├── modules.ts             # モジュールのカタログ・アンカー・インストーラー（`add.ts`・`init.ts`・`scaffold.ts` で共用）
│   ├── modules.test.ts        # オプションモジュールの検証テスト（`bun run test:modules`）
│   ├── pack-scaffold-source.ts      # Release アセット用の配置ソースアーカイブ + `.sha256` を作成（`bun run pack:scaffold-source`）
│   ├── pack-scaffold-source.test.ts # アーカイブからの配置がチェックアウトからの配置と一致するかの検証（`bun run test:scaffold-source`）
│   ├── scaffold.ts            # 既存リポジトリ向け `bunx` 配置 CLI（web / native / both / desktop-local + `--platforms`）
│   ├── scaffold.test.ts       # `scripts/scaffold.ts` の検証テスト（`bun run test:scaffold`）
│   └── upstream-feedback.ts   # `arat-feedback` スキル（`.agents/skills/arat-feedback/SKILL.md`）& `AGENTS.md` マネージドエリア生成
├── AGENTS.md                  # AI エージェント共通リポジトリルール・リリースポリシー
├── CHANGELOG.md               # 変更履歴（Keep a Changelog）
├── CLAUDE.md                  # Claude Code 用ルール（AGENTS.md を読込）
├── GEMINI.md                  # Antigravity / Gemini 用ルール（AGENTS.md を読込）
├── compose.yaml               # ローカル用 Firestore（既定）、AWS Light PG 18（`aws-light`）、Azure Light Cosmos（`azure-light`）、Standard PG 18（`standard`）
├── package.json               # ルート CLI bin（`bunx`）& スクリプト（`init`, `scaffold`, `add`, `pack:scaffold-source`, `test:modules`, `test:init`, `test:scaffold`, `test:scaffold-source`）
├── .gitleaks.toml
├── .gitignore
├── LICENSE                    # MIT License
└── README.md
```

---

## ドキュメント言語ポリシー

- 本リポジトリの正本（Canonical）は **英語** です。
- 主要な人間向けドキュメント（`README.md`, `docs/adr/NNNN-*.md`, `docs/architecture/README.md`）のみ `docs/ja/` 配下に日本語ミラーを同期維持します。詳細は [AGENTS.md](../../AGENTS.md) および [GEMINI.md](../../GEMINI.md) を参照してください。

---

## セキュリティ & 秘密情報の取り扱い

本リポジトリは **Public テンプレート** です。実際の認証情報や環境固有のステートは絶対に含めないでください。

- コミット対象は `*.example`（`.env.example`, `terraform.tfvars.example`）のみとし、ダミー値（`CHANGE_ME` 等）を記載します。
- 実 `.env*`, `*.tfvars`, `*.tfstate*`, `*.pem`, `*.key`, サービスアカウント JSON 等は `.gitignore` で除外しています（`apps/*/certs/rds-global-bundle.pem` および `apps/*/certs/azure-pg-root-ca.pem` の公開 CA バンドルのみ明示的に追跡）。
- CI から Google Cloud（Workload Identity Federation）・AWS（IAM OIDC Identity Provider）・Microsoft Azure（Entra ID Federated Identity Credential）への認証は長期鍵を使わず **鍵なし OIDC** を利用します。
- `main` への全コミットは **Gitleaks**（`.github/workflows/secret-scan.yml`）でスキャンされます。

---

## Issue & ライセンス

- **フィードバック / バグ報告:** 用意された Issue テンプレートから起票してください（外部フォークからの PR は受け付けていません。詳細は [.github/CONTRIBUTING.md](../../.github/CONTRIBUTING.md)）。
- **ライセンス:** [MIT](../../LICENSE)
