> 言語: [English](../../adr/0009-optional-modules-architecture.md) | **日本語**

# ADR-0009: Standard バリアント向けオプションモジュール構成アーキテクチャ設計

- **関連 ADR:** [ADR-0002: Standard（GCP）](./0002-standard-architecture.md) | [ADR-0004: Standard（AWS）](./0004-aws-standard-architecture.md) | [ADR-0006: Standard（Azure）](./0006-azure-standard-architecture.md)
- **実装トラッキング:** [Issue #434](https://github.com/theta-mynd/agent-ready-app-template/issues/434)（基盤フレームワーク） | [Issue #439](https://github.com/theta-mynd/agent-ready-app-template/issues/439)（Pilot 1: `orchestration`） | [Issue #435](https://github.com/theta-mynd/agent-ready-app-template/issues/435)（Pilot 2: `files`） | [Issue #436](https://github.com/theta-mynd/agent-ready-app-template/issues/436)（`kvs`） | [Issue #438](https://github.com/theta-mynd/agent-ready-app-template/issues/438)（`cache`、後順位） | [Issue #437](https://github.com/theta-mynd/agent-ready-app-template/issues/437)（Aurora DSQL、不採用）

---

## 1. 背景と制約条件

Standard アーキテクチャは単一のデータストアとして **PostgreSQL 18**（`FORCE RLS`）を採用しています。一方で実案件では、アップロードファイル・期限付きキーバリュー（下書き等）・複数ドメインを跨ぐ冪等オーケストレーション・共有キャッシュなど、PostgreSQL 以外の仕組みが部分的に必要になることが多くあります。

現状は派生プロジェクトごとにクライアント実装・ローカル代替コンテナ・CI サービス・テナント分離テスト・最小権限 IAM・コスト文書を個別作成しており、次の 2 つの課題があります。

1. **PostgreSQL 外でのテナント分離はセキュリティ感度が高い:** オブジェクトストレージ・KVS・キャッシュには PostgreSQL の RLS がないため、キー設計・署名付き URL・期限チェック・キャッシュ無効化を誤るとクロステナント漏洩につながります。
2. **需要はスキャフォールド後に発生する:** 多くのチームはリポジトリをリネーム・改造した後の機能追加時点で、初めて別ストアが必要になったことに気づきます。

したがって、オプションモジュール機構は次の 4 つの制約を満たす必要があります。

- **未選択時は痕跡ゼロ:** 選択しなかったモジュールについて、依存関係・コンテナ・CDK リソース・CI サービス・ドキュメントを一切含めない。
- **変更済み派生プロジェクトで安全に動作:** 後付け導入は冪等であり、想定された編集箇所が見つからない場合は推測でファイルを書き換えたり破損させたりしない。
- **AWS Standard 先行＋他クラウド拡張可能:** クラウド固有 IaC はまず AWS Standard（`infra/aws/standard/`）を対象としつつ、PostgreSQL のみで完結するモジュール（`orchestration` 等）は GCP / AWS / Azure Standard のいずれでもクラウド固有リソースを必要としない。ただし、待機中のサービスに CPU が割り当てられない環境でも動作しなければならない（2.4 を参照）。
- **オフラインおよび固定バージョン Release アーカイブ対応:** リポジトリのチェックアウトだけでなく、軽量な `scaffold-source.tar.gz` Release アーカイブ（`scripts/pack-scaffold-source.ts`）からも `--with` および後付け `add` が動作すること。

---

## 2. 決定事項

| 領域 | 決定 | 選定理由 |
| :--- | :--- | :--- |
| **カタログ配置** | `modules/<id>/` に `module.json`・`files/`・`docs/modules/<id>.md` を格納 | モジュール単位で自己完結し、派生プロジェクトからは既定で除外しつつ Release アーカイブには同梱できる。 |
| **二経路インストール** | `scaffold.ts` / `init.ts` の `--with=<m1,m2>` **＋** 既存プロジェクト向けの `scripts/add.ts`（`add <module>`） | 新規生成時と、より頻度の高い後付け導入の両方を単一インストーラーで提供する。 |
| **プロジェクトメタデータ** | 任意の `.arat.json`（`templateVersion` / `variant` / `cloud` / `name` / `modules`）＋ 未存在時の自動検出 | バージョン固定の再現可能な追加を可能にしつつ、ADR-0009 以前の既存プロジェクト（`v0.11.x` / `v0.12.0`）にも対応する。 |
| **安全なパッチ適用** | 明示コメントアンカー ＋ `arat:module:<id>:start/end` 冪等マーカー ＋ 推測しない手動適用フォールバック | 決定的で再実行時は差分ゼロとなり、派生リポジトリが分岐していても人間やコーディングエージェントが安全に仕上げられる。 |
| **モジュール契約** | テナント必須 API・`10s` 未満タイムアウト・`unavailable` 変換・ポート変更可能ローカル代替・分離/障害/制限テスト・最小権限 IaC・コスト文書 | すべてのモジュールが Standard のセキュリティ・信頼性・並列 worktree 規約を最初から満たす。 |
| **陳腐化防止 CI** | CI で各モジュールを `--with` と `add` の両方で導入し、冪等性・アンカー欠落フォールバック・テストを検証 | `apps/api`・`apps/web`・`infra/aws/standard` の更新でモジュールやアンカーが静かに壊れるのを防ぐ。 |

### 2.1 モジュールカタログ配置（`modules/<id>/`）と痕跡ゼロパッケージング

各オプションモジュールはテンプレートリポジトリ直下の `modules/<id>/` に配置します。

```text
modules/<id>/
  module.json          # マニフェスト（スキーマバージョン 1）: id, title, description, supportedVariants, supportedClouds, requires, monthlyCost, docsPath, files, patches, postInstallCommands
  files/               # 対象リポジトリへコピーするテンプレート（crate 名・アプリスラッグを置換）
    apps/api/src/<id>.rs
    apps/api/tests/<id>_integration.rs
    apps/api/migrations/...        # 任意
    infra/aws/standard/...         # 任意（CDK Construct / テスト。派生プロジェクトでは infra/ へコピー）
    docs/modules/<id>.md           # 必須（使いどころ・PG で足りる場合・月額コスト）
```

- **派生プロジェクトでは痕跡ゼロ:** `scripts/init.ts` および `scripts/scaffold.ts` は `modules/` を丸ごと削除・スキップし、未選択モジュールが派生リポジトリに残らないようにする。`Cargo.toml`・`apps/web/package.json`・`compose.yaml`・CI ワークフロー・CDK スタックにも未選択モジュールの参照を持たせない。
- **Release アーカイブには同梱:** `scripts/pack-scaffold-source.ts` は `agent-ready-app-template-vX.Y.Z-scaffold-source.tar.gz` に `modules/` を残し、GitHub 非接続やバージョン固定環境でも `--with` と `add` を実行できるようにする。オフラインで揃うのはカタログだけであり、モジュールが追加する crate や npm パッケージはレジストリ（またはミラー）から取得する。

### 2.2 二経路インストール（スキャフォールド時 & 後付け）

- **スキャフォールド / init 時:** `scripts/scaffold.ts` と `scripts/init.ts` に `--with=<m1,m2>`（カンマ区切りのモジュール ID）を追加する。
  - `--variant=standard` のみ許可し、`--variant=light` および `--target=desktop-local` では明示エラーで拒否する。
  - 各モジュールの `supportedClouds`（`orchestration` のようなクラウド非依存モジュールは `["gcp", "aws", "azure"]`、初期の AWS 専用モジュールである `files` や `kvs` は `["aws"]`）に対して検証する。
- **後付け導入:** `scripts/add.ts` を追加し、`bunx github:theta-mynd/agent-ready-app-template add <module> [--dir <path>] [--dry-run] [--yes]`（または展開済み Release アーカイブから `bun <archive>/scripts/add.ts <module>`）で実行できるようにする。
  - `package.json` の `bin` は `scripts/scaffold.ts` であり、先頭の `add` を `scripts/add.ts` へ渡す。
  - `init.ts` で初期化した Standard リポジトリのルート `package.json` にも、`bunx github:theta-mynd/agent-ready-app-template add` を呼び出す `"add"` スクリプトを配置し、`bun run add files` のように呼び出せるようにする。`scaffold.ts` で生成したプロジェクトにはルート `package.json` がないため、すべての Standard プロジェクトの `AGENTS.md` のマネージドエリアに `bunx` コマンド全体を記載する。バージョンを固定する場合は `#vX.Y.Z` を付ける。
  - `--dry-run` はファイル変更を一切行わずに、新規作成・アンカーパッチ・適用済みスキップ・手動適用フォールバックの内容をプレビューする。
- **プロジェクトメタデータと既存プロジェクト検出:**
  - `init.ts` / `scaffold.ts` は `{ templateVersion, variant, cloud, name, modules }` を記録した `.arat.json` を書き出す。
  - `.arat.json` がない既存プロジェクト（コミットしていなかった場合など）でも、`add.ts` が `apps/api/Cargo.toml` から crate 名、`infra/` からクラウド種別を検出（`--cloud` / `--name` で上書き可）して動作する。クラウドは推測しない。`infra/` がどのクラウドにも一致しない場合は `--cloud` が必須であり、複数に一致する場合（`init` 前のこのリポジトリ）は処理を中止する。
  - `v0.12.2` 以前に由来するプロジェクトの `apps/api` は 1 つのクレートで、モジュールが変更する `server/` と `test-support/` のクレートがない。`add.ts` は何も書き込む前に停止し、`v0.12.2` のモジュールを追加するコマンドを表示する。2.3 のルール 2 のままでは、モジュールが途中まで入り、存在しないファイルの手動適用が残るため。
- **識別子とパスのリライト:** コピーファイルおよびパッチ断片は `scripts/init.ts` と同じ決定的ヘルパーで `agent_ready_app_api`・`agent-ready-app`・CDK の `prefix` / `stackPrefix` を置換する。派生プロジェクトでは `infra/aws/standard/` の内容が `infra/` 直下に置かれる（`promoteInfraDirectory`）ため、`files/` とアンカーのパスにも同じ対応付けを適用する。

### 2.3 アンカーベースの冪等パッチ適用と推測しないフォールバック

共有統合ファイルに、オプションモジュール差し込み用の控えめなコメントアンカーを配置します。

- **API（`apps/api/`）:** `Cargo.toml`・`build.rs`（ライブラリがコンパイルする `proto/` のディレクトリ一覧）・`src/lib.rs`（`AppState`・`Domain`・`build_router`）・`server/src/main.rs`・`src/config.rs`・`.env.example`・`test-support/`（`TestApp` が `AppState` を独自に構築するため、新しいフィールドがここにないと結合テストが 1 つもコンパイルできない。モジュールは、自身を使うドメインのテスト用の補助もここに追加できる）。`Domain` は、ライブラリの外のクレートがアプリに追加するもの。ライブラリからそのクレートは使えないため、そこから何かを受け取るモジュール（`orchestration` のワークフロー）は `Domain` にフィールドを追加する。`buf.yaml` にアンカーは不要（`proto/` 以下をすべて対象にする）。
- **ローカル & CI:** `compose.yaml`（Docker Compose および Windows `wslc run` コメント）・`.github/workflows/rust-api-ci.yml`（Valkey クラスターモードなど初期化が必要なコンテナ向けの `ci-api-setup` を含む）・`.github/workflows/web-app-ci.yml`（`standard-e2e` のサービスコンテナ・`ci-e2e-setup`・env）。`apps/web/scripts/test-e2e-standard.ts` にアンカーは不要。派生プロジェクトでは `compose.yaml` の全サービス（`postgres`・`postgres-test` と導入済みモジュールのサービスだけ）を起動する。このリポジトリでは `--profile standard` で `firestore-emulator` も選択されるため、`postgres` だけを起動する。
- **IaC（`infra/aws/standard/`）:** `lib/app.ts`（スタックを組み立てる。`bin/app.ts` は呼び出すだけ）・`lib/config.ts`・`lib/service-stack.ts`（`apiService` 作成後の `cdk-service-connections` を含む）、モジュールがゲートウェイエンドポイントを必要とする場合（`kvs`）は `lib/network-stack.ts`、スタックの一覧を厳密に検査する `test/stacks.test.ts`。
- **Web（`apps/web/`、モジュールが必要とする場合のみ）:** `.env.example`・`src/env.ts`（`vite dev` はここで宣言した変数だけを `$app/env/private` に渡す）・`src/lib/server/standard/api-client.ts`（モジュールが追加する RPC のクライアント）・`src/lib/server/security-headers.ts`（`files` のバケット用の CSP）。

次のファイルは、このリポジトリにアンカーを置くだけでは足りません。

- **`scripts/init.ts` が内部の文字列から書き出すファイル:** `compose.yaml`（`standardComposeYaml`）と `aws-cdk-ci.yml`（`singleAwsCdkCiWorkflow`）。このリポジトリのファイルに置いたアンカーは派生プロジェクトに届かないため、文字列の側に置く。
- **生成ファイル:** `Cargo.lock`・`bun.lock`・`apps/api/THIRD_PARTY_LICENSES.txt`・`apps/web/src/lib/gen` の TypeScript スタブ。古いままだと CI または Docker ビルドが失敗する。インストーラーはこれらにパッチを適用せず、再生成するコマンドを表示する。
- **JSON ファイル**（`package.json`・`cdk.json`）にはコメントを書けない。インストーラーはキーがない場合だけ追加し、別の値のキーがある場合はアンカー欠落と同じように報告する。
- **ワークフロー**は、`scaffold.ts` で `--with-ci` を付けずに生成したプロジェクトにはない。ワークフローファイルがない場合、インストーラーはその編集をスキップして表示し、残りの手動編集には数えない。

パッチ適用のルール:

1. **冪等性:** 1 つのモジュールが同じファイルの複数のアンカーにパッチを適用できるよう、挿入スニペットはモジュールとスロットの名前を含むマーカー（例: `// arat:module:<id>:start <slot>` 〜 `// arat:module:<id>:end <slot>`。コメント形式は言語に応じる）で囲み、2 回目の `add <module>` 実行は**差分ゼロ（no-op）**とする。
2. **乖離時に推測しない:** 対象ファイルが移動・削除・リファクタリングされてアンカーが見つからない場合、`add.ts` は曖昧な正規表現や AST 推測を行わない。安全なファイル作成と一致したアンカーへのパッチのみ適用し、未一致箇所については正確なファイルパスと適用スニペットを表示する。最後に構造化した要約を出力し、手動編集が残る場合は専用の非ゼロ終了コードを返す。
3. **ユーザー編集を上書きしない:** モジュールが作成するファイルが既に別の内容（マーカーブロックの外側）で存在する場合は、`--force` がない限りスキップして競合を報告する。

### 2.4 モジュールごとの必須契約

`modules/` に追加するすべてのモジュールは、Issue `#434` の 5 要件を満たします。

1. **API 実装（`apps/api/src/<id>.rs`）:**
   - すべての公開データ操作で `tenant_id: Uuid` を必須引数とする（暗黙・任意テナントのフォールバック禁止）。
   - 各操作のタイムアウトを Web BFF の `10s` RPC タイムアウトより短く設定する（通常 `5s`〜`8s`、`db::ACQUIRE_TIMEOUT` に合わせる）。
   - ストア障害は Connect `unavailable`（HTTP `503`）へ変換する（ただし任意のキャッシュ `cache` はリクエストを失敗させずミスとしてフォールバック）。
   - 応答後に続く処理は最適化にとどめ、同じリクエストの再実行で完了できるようにする。GCP Standard では両サービスがゼロまでスケールし、リクエストベースの課金（`cpu_idle = true`）を使うため、リクエストの処理中しか CPU が割り当てられない。Azure でも `dev` はゼロまでスケールする。未完了の処理を何が再開するかを、クラウドごとにモジュールドキュメントへ記載する。
2. **ローカル代替とポート変更:**
   - 導入時のみ `compose.yaml`（Windows `wslc run` コマンドコメント付き）と CI サービスコンテナへ追加する。
   - ホストポートは `POSTGRES_PORT` と同様に環境変数（`S3_PORT`・`DYNAMODB_PORT`・`VALKEY_PORT` 等）で変更可能かつ `${COMPOSE_HOST_IP:-127.0.0.1}` にバインドし、並列 worktree での衝突を防ぐ。
   - すべてのテストがクラウド認証情報なしで実行可能であること。
3. **テスト:**
   - クロステナント分離（テナント A がテナント B のデータを読み取り・上書き・削除できない）。
   - ストア障害時挙動（`unavailable` 返却、キャッシュはフォールバック）。
   - ストア固有の上限・不変条件（S3 のサイズ/MIME マジックバイト検査と未アップロード検出、DynamoDB の期限切れ除外とキー順ページング、`orchestration` のクラッシュ/再試行/冪等性/補償など）。
4. **インフラ（初期は `infra/aws/standard/`）:**
   - 保存時・転送時の暗号化、Aurora 保持期間と整合するバックアップ/PITR/バージョニング、環境別の削除保護（`prod` 保護・`dev` 削除可）。
   - API タスクロールへの厳格な最小権限 IAM（例: S3 は存在しないオブジェクトを `AccessDenied` でなく `NoSuchKey` として返すため、`files/*` のオブジェクト権限に加えてバケットへの `s3:ListBucket` が必要。DynamoDB は対象テーブルの `GetItem`/`PutItem`/`DeleteItem`/`Query` のみ＋無料の VPC Gateway Endpoint）。
5. **モジュールドキュメント（`docs/modules/<id>.md`）:**
   - いつ使うべきか／PostgreSQL 18 で足りるケースは何か。
   - テナント分離モデルと整合性境界（PostgreSQL とのクロスストアトランザクション非対応を明記）。
   - 東京リージョン（`ap-northeast-1`）での最低月額コスト（固定費がある場合は明示）。

### 2.5 テンプレートリポジトリの陳腐化防止 CI

未選択モジュールは既定ビルドに含まれないため、CI で明示的に検証します。

- `modules/**`・`scripts/add.ts`・`scripts/init.ts`・アンカー保持ファイルの変更時に起動する検証ジョブ（`Scripts CI` 内、または専用の `Modules CI` ワークフロー）で次を実行する。
  1. すべての `modules/*/module.json` スキーマと、参照アンカーの存在確認。アンカーはこのリポジトリだけでなく、新しく生成した Standard プロジェクトで確認する（2.3 を参照）。
  2. 一時 Standard プロジェクトを **`--with=<id>`** で生成し、未選択モジュールの残骸がないことを確認。
  3. 別の一時 Standard プロジェクトへ後付け **`add <id>`** を実行し、再実行で差分ゼロ（冪等性）になること、アンカー削除時に推測せず手動適用案内を出力することを確認。
  4. 表示された再生成コマンドを実行してから、`cargo fmt --all --check`・`cargo clippy --all-targets -- -D warnings`・ローカル代替コンテナに対する結合テスト、ライセンス表記と TypeScript スタブの検査、Web フックを持つモジュールの検証、AWS モジュールの `cdk` lint/check/test を実行。

基盤の PR（`#434`）は、手順 1〜3 をテスト用モジュールで検証します（`Scripts CI` の `bun run test:modules`）。手順 4 を含む実際のモジュールの検証は、`.github/workflows/optional-modules-ci.yml`（`Optional Modules CI`、`#439` で追加）で実行します。

---

## 3. 段階的モジュールロードマップとクラウド対応範囲

| 順序 | Issue | モジュール ID | ストア / パターン | クラウド範囲 | 最低月額コスト（東京） | ステータス |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **0** | [#434](https://github.com/theta-mynd/agent-ready-app-template/issues/434) | *(フレームワーク)* | `modules/`・アンカー・`scripts/add.ts`・`--with`・`.arat.json`・検証 CI | 基盤（全 Standard クラウド） | `$0` | 実装済み |
| **1 (Pilot 1)** | [#439](https://github.com/theta-mynd/agent-ready-app-template/issues/439) | `orchestration` | PostgreSQL 18 上の冪等クロスドメイン Saga（`FORCE RLS`、2 テーブル） | クラウド非依存（`gcp` / `aws` / `azure`） | 固定費 `$0`（既存 PG） | 実装済み |
| **2 (Pilot 2)** | [#435](https://github.com/theta-mynd/agent-ready-app-template/issues/435) | `files` | Amazon S3 署名付き `PUT`（チェックサム＋`If-None-Match`）・`app.files` FK・日次 GC・ローカル `versity/versitygw` | 初期は `aws` | 固定費 `$0`（`~$0.025/GB・月`＋リクエスト） | 実装済み |
| **3** | [#436](https://github.com/theta-mynd/agent-ready-app-template/issues/436) | `kvs` | Amazon DynamoDB オンデマンド（tenant+kind PK・TTL＋読取時期限検査・強整合読取）・ローカル `amazon/dynamodb-local` | 初期は `aws` | 固定費 `$0`（`~$0.72/M` 書込、`~$0.14/M` 読取） | 実装済み |
| **4 (後順位)** | [#438](https://github.com/theta-mynd/agent-ready-app-template/issues/438) | `cache` | ElastiCache Serverless for Valkey（クラスターモード、`forget` 後の古い書込を防ぐ `SET ... IFEQ` マーカー、IAM 認証） | 初期は `aws` | **固定最低 `~$7/月`**（100 MB 下限） | 実装済み |
| **不採用** | [#437](https://github.com/theta-mynd/agent-ready-app-template/issues/437) | *(なし)* | Aurora PostgreSQL 18 と併設する Aurora DSQL（`40001` 再試行・RLS なし・別マイグレーション） | `aws` | 固定費 `$0`（無料枠＋DPU 従量） | 不採用 |

> **クラウド範囲の注記:** Issue `#434` の方針に従い、クラウド固有インフラモジュールはまず AWS Standard（`infra/aws/standard/`）を対象とします。`module.json` の `supportedClouds` により、将来 GCP（GCS / Firestore / Memorystore）や Azure（Blob Storage / Cosmos DB / Managed Redis）の実装を CLI 契約を変えずに同じモジュール ID へ追加できます。

---

## 4. 検討した代替案

### 4.1 全ストアを常に同梱し機能フラグ／環境変数で切り替える
- **不採用理由:** 「未選択時は痕跡ゼロ」の要件に反する。PostgreSQL のみを使うプロジェクトにも Cargo/npm 依存・Compose サービス・CI 起動時間・CDK リソース・IAM 権限・ドキュメントが混入する。

### 4.2 外部クレート／npm パッケージとしてのみ配布する
- **不採用理由:** ライブラリ単体では `compose.yaml`・SQL マイグレーション・Protobuf 定義・GitHub Actions サービスコンテナ・CSP ヘッダー・AWS CDK Construct/IAM を一貫して組み込めない。

### 4.3 アンカーなしのヒューリスティック／AST 自動書き換え
- **不採用理由:** 識別子変更・ルーター分割・整形済みの派生リポジトリで脆くなりやすい。明示コメントアンカー＋推測しない手動適用フォールバックの方が、人間とコーディングエージェントの双方にとって決定的かつ安全。

### 4.4 Aurora PostgreSQL 18 との Aurora DSQL 併設（`#437`）
- **不採用:** `#434`・`#439`・`#435`・`#436`・`#438` の実装完了後に再評価し、次の理由により Standard のオプションモジュールとしては採用しないこととした。
  - **既存の Standard 構成で代替可能:** 読取中心のマスタ／参照テーブルは Aurora PostgreSQL 18 上に置けば、`FORCE RLS`・外部キー・原子トランザクション・`sqlx::migrate!`・`prod` リードレプリカをそのまま利用できる。読取負荷が問題になる場合は `cache`（Valkey 9）で SQL ストアを分割せずに高速化でき、固定費 `$0` の単純キー検索には `kvs`（DynamoDB ＋ 無料 Gateway VPC Endpoint）が使える。
  - **Standard のセキュリティ／検証方針との不整合:** Aurora DSQL には PostgreSQL RLS がないため、DB 強制のテナント分離が静的 SQL 文字列チェック（動的クエリ・CTE・JOIN・サブクエリで見落としが生じる）へ後退する。また公式ローカルエミュレータがなく、PostgreSQL 18 ではトランザクション上限・`OC000`/`OC001` 競合・`CREATE INDEX ASYNC`・`AWS IAM GRANT` マッピングを CI で検証できない。
  - **追加コストとツールチェーン制約:** S3 / DynamoDB と異なり無料の Gateway VPC Endpoint がないため、Private Subnet の ECS タスクからは NAT Gateway 経由か有料の VPC Interface Endpoint（`~$10/月/AZ`）が必要になる。第 2 のマイグレーション／IAM 付与パイプラインも増え、公式の `aurora-dsql-sqlx-connector` クレートは無条件で `sqlx/tls-rustls-aws-lc-rs` と `aws-config` 既定 feature（`aws-lc-sys`）を有効化するため `apps/api/Dockerfile` のクロスコンパイルを壊す。
  - **運用指針:** 読取中心のマスタテーブルは Aurora PostgreSQL 18 に保持し（実測後に必要なら `cache` またはリードレプリカを追加）、固定費 `$0` のキー検索には `kvs` を使用し、Aurora DSQL を主 DB としたい場合は **AWS Light**（[ADR-0003](./0003-aws-light-architecture.md)）を選定する。

---

## 5. 結果と今後の論点

- **メリット:**
  - PostgreSQL のみの Standard プロジェクトは余計な依存・コンテナ・クラウド費用ゼロのまま軽量に保たれる。
  - セキュリティ感度の高いマルチテナント設計（S3 キー接頭辞＋`ListBucket`、DynamoDB テナント PK＋読取時期限検査、冪等クロスドメインオーケストレーション）をテンプレート側で一度実装・レビュー・テストできる。
  - 新規生成（`--with=...`）と後付け（`add <module>`）で単一カタログ・単一インストーラーを共有できる。
  - 陳腐化防止 CI によりアンカー乖離やビルド破損をリリース前に検知できる。
- **トレードオフ:**
  - Standard の主要ファイル（2.3 の一覧）と `scripts/init.ts` 内の文字列に、小さく明瞭なアンカーコメントを維持する必要がある。
  - `v0.12.2` 以前に由来するプロジェクトは、現在のモジュールを使えない。使えるのは、そのバージョンのモジュールだけ（2.2）。
  - `modules/**` やアンカーファイル変更時のモジュール検証 CI 実行時間が増える（パスフィルターで限定）。
- **各モジュールの PR で確定する論点:**
  - *（`#439` で確定）* スケールトゥゼロ環境（GCP Cloud Run Standard / Azure `dev`）における `orchestration` の未完了処理は、追加費用 `$0` で同じ `request_id` の次回リクエストにより必ず再開する。リクエストの合間にも CPU が割り当てられるインスタンスでは、定期リカバリワーカー（`ORCHESTRATION_RECOVERY_INTERVAL_SECS`、既定 `30`）も併用する。GCP で再試行なしの自動復旧が必要な場合のみ、`min_instance_count = 1` と `cpu_idle = false` の両方を設定する（最小インスタンスだけでは、リクエストの合間に CPU が割り当てられない）か、定期トリガーを追加する。
  - *（`#439` で確定）* テナント横断スキャンは、期限切れリースを持つ `tenant_id` のみを返す最小権限の `SECURITY DEFINER` 関数（`app.list_unfinished_orchestration_tenants`）を使用し、実データの読取・更新はすべてテナントごとの `FORCE RLS` トランザクション内で行う。`files`（`#435`）の日次クリーンアップも同じ方針とする。
  - *（`#435` で確定）* `files` に再利用可能な Svelte 5 ファイルアップロードコンポーネント（`apps/web/src/lib/components/file-field.svelte`）、SHA-256/アップロードヘルパー（`apps/web/src/lib/files/upload.ts`）、CSP オリジン検証ヘルパー（`apps/web/src/lib/server/standard/files-origin.ts`）、および AWS CDK `FilesBucket` Construct（`infra/aws/standard/lib/constructs/files-bucket.ts`）を同梱する。
  - *（`#436` で確定）* `kvs` に pure `rustls-ring` の DynamoDB ストア（`Cargo.toml` アンカーパッチに `dedupeTomlKeys` を導入し、`files` と `kvs` で `aws-config` / `aws-smithy-*` を重複キーなく共有する `apps/api/src/kvs/`）・`\x1F` 区切りソート可能複合キー・DynamoDB TTL と併用のミリ秒単位読取時期限検査・同じキーに同時に届くリクエストのための条件付き書込（`put_new`・`update`、および有効な項目を削除したかを返す `delete`）・安全なカーソル（`k` と要求されたキー範囲を検証し `pk` は常に呼び出し元 `tenant_id` から再構成）・ローカル `amazon/dynamodb-local:3.3.2`・無料 DynamoDB Gateway VPC Endpoint・AWS CDK `KvsTable` Construct（`infra/aws/standard/lib/constructs/kvs-table.ts`）を同梱する。
  - *（`#438` で確定）* `cache` に遅延接続の Valkey 9 クラスターモードクライアント（`apps/api/src/cache/`、`rustls`/`ring` + `webpki-roots` 構成の `redis` v1 と RustCrypto 版 `aws-sigv4` を採用し `aws-lc-sys` ゼロ）・マーカー方式の古い書込防止（`SET ... NX GET PX 10000` ＋ `SET ... IFEQ ... PX <keep>`）・障害/タイムアウト/サイズ超過/スキーマ不一致時のグレースフルフォールバック＋再接続クールダウン・バックグラウンドでの接続・Valkey が `DEL` を確認するまで `forget` をバックグラウンドで再試行（呼び出したタスクはそのキーの読み取りを直ちにやめる）・IAM SigV4 トークンのストリーミング更新（15 分有効期限・10 分周期更新）・シングルノードクラスター `valkey/valkey:9-alpine`・AWS CDK `ValkeyCache` Construct（`infra/aws/standard/lib/constructs/valkey-cache.ts`、TLS・IAM 専用ユーザー・ストレージ/ECPU 上限・API SG のみ許可の TCP `6379-6380`・再計算できるデータに課金が残らないよう全環境でスタックと一緒に削除）を同梱する。あわせて `api-accepted-licenses`（`apps/api/about.toml`、`redis`/`xxhash-rust` 由来の `BSL-1.0` 用）・`ci-api-setup`・`ci-e2e-setup`・`cdk-service-connections` アンカーを追加した。
  - S3 の CORS＋`If-None-Match`＋`x-amz-checksum-sha256`＋`ListBucket` 挙動（`#435`）、DynamoDB PITR＋VPC Gateway Endpoint（`#436`）、および ElastiCache Serverless Valkey 9 の TLS・IAM トークン更新（`#438`）の実 AWS 検証。
  - *（`#437` で確定）* Aurora PostgreSQL 18 との Aurora DSQL 併設は `#434`〜`#439` 完了後に再評価し、不採用（not planned）としてクローズした（§4.4 参照）。
