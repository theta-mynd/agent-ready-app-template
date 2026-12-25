> 言語: [English](../../adr/0008-unified-native-shell-architecture.md) | **日本語**

# ADR-0008: 統合ネイティブシェル構成アーキテクチャ設計（Tauri v2 デスクトップ & モバイル — iOS / Android）

- **関連 ADR:** [ADR-0001: Light（GCP）](./0001-light-architecture.md) | [ADR-0002: Standard（GCP）](./0002-standard-architecture.md) | [ADR-0003: Light（AWS）](./0003-aws-light-architecture.md) | [ADR-0004: Standard（AWS）](./0004-aws-standard-architecture.md) | [ADR-0005: Light（Azure）](./0005-azure-light-architecture.md) | [ADR-0006: Standard（Azure）](./0006-azure-standard-architecture.md) | [ADR-0007: ローカル完結デスクトップ](./0007-desktop-local-architecture.md)
- **実装トラッキング:** [Issue #253](https://github.com/theta-mynd/agent-ready-app-template/issues/253)（親 Issue） | [Issue #373](https://github.com/theta-mynd/agent-ready-app-template/issues/373)（Phase 1: `apps/desktop/` → `apps/native/` リネーム統合） | [Issue #374](https://github.com/theta-mynd/agent-ready-app-template/issues/374)（Phase 2a: Android & モバイル Rust 基盤） | [Issue #401](https://github.com/theta-mynd/agent-ready-app-template/issues/401)（Phase 2b: iOS `gen/apple/` & シミュレータ検証） | [Issue #375](https://github.com/theta-mynd/agent-ready-app-template/issues/375)（Phase 3: CLI `--platforms` / `--native` & モバイルリネーム） | [Issue #376](https://github.com/theta-mynd/agent-ready-app-template/issues/376)（Phase 4: ドキュメント・ADR・構成図） | フォローアップ: [#405](https://github.com/theta-mynd/agent-ready-app-template/issues/405)（hosted macOS CI ランナー） | [#408](https://github.com/theta-mynd/agent-ready-app-template/issues/408)（残存テンプレート表示名）

---

## 1. 背景と制約条件

本決定以前、クラウド接続型のリモート WebView シェルは `apps/desktop/` に配置され、Windows・macOS・Linux のみを対象としていました。Tauri v2 モバイルによって **iOS および Android** を追加するにあたり、次の 4 つの設計課題がありました。

1. **Rust セキュリティロジックの重複回避:** ナビゲーション信頼境界、IdP 割り込み、`state` プレフィックスハンドオフ、Deep Link 検証、リリース識別子検査、サードパーティライセンス生成は、`apps/desktop/` と `apps/mobile/` に分割せず 1 クレートに集約したい。
2. **ネイティブプロジェクト固有対応の直接レビュー・保守:** Android（`ACCESS_LOCAL_NETWORK` 評価、`CookieManager.flush()`、edge-to-edge `WindowInsetsCompat`、`android:allowBackup="false"`）および iOS（`UIScene` コールドスタート Deep Link 転送、`CFBundleURLTypes`、ATS、デプロイターゲット）の固有対応は、都度 `tauri android/ios init` で生成せず Git 上で直接レビューしたい。
3. **Desktop のみの利用者へ Gradle / Xcode を混ぜない:** デスクトップバイナリのみ配布するチームは、`scaffold.ts` / `init.ts` によって `gen/android/`・`gen/apple/`・モバイル CI をまとめて除外できること。
4. **`apps/desktop-local/` との厳格な分離維持:** ローカル完結 SQLite アプリ（`apps/desktop-local/`、[ADR-0007](./0007-desktop-local-architecture.md)）は信頼境界が真逆（同梱ローカル SPA・スコープ付き IPC 許可 vs リモート `APP_URL`・IPC 禁止）であるため、引き続き分離を維持する。

---

## 2. 決定事項

| レイヤー | 技術 / 方針 | 選定理由 |
| :--- | :--- | :--- |
| **ディレクトリ & クレート構成** | **`apps/native/`** に単一 Tauri v2 プロジェクトとして統合（`v0.x` 破壊更新、`apps/desktop/` 互換シムなし） | ナビゲーションポリシー・識別子検証・Deep Link 解析・ライセンス生成をデスクトップとモバイルで 1 クレートに共有。デスクトップ専用機能（`tauri-plugin-single-instance`・メニューバー）は `src/desktop.rs` の `#[cfg(desktop)]` に分離。 |
| **ネイティブプロジェクトの Git 管理** | **`apps/native/src-tauri/gen/android/`** と **`apps/native/src-tauri/gen/apple/`** をコミット | セキュリティに関わるネイティブ設定変更を PR 差分で直接レビューでき、CI での再生成ドリフトを防止。ビルド生成物と署名鍵は `.gitignore` および `scripts/scaffold.ts` の `IGNORED_ANDROID_PROJECT_PATHS` / `IGNORED_APPLE_PROJECT_PATHS` で除外。 |
| **プラットフォームの選択（CLI）** | `scaffold.ts`: `--platforms <all\|desktop\|mobile>`、`init.ts`: `--native <all\|desktop\|mobile\|none>` | Desktop 専用プロジェクトでは `gen/android/`・`gen/apple/`・`native-mobile-ci.yml` を除外し、Web 専用プロジェクトでは `--native=none` で `apps/native/` ごと削除。`desktop-local` では併用を拒否。 |
| **OAuth & Deep Link ブリッジ** | カスタム URL スキーム（`<scheme>://auth/callback/<provider>?...`）+ OS ブラウザ（`tauri-plugin-opener`）+ 明示確認ハンドオフ画面（`arat-native.`） | 組み込み WebView の `disallowed_useragent` ブロックを回避し、OS のパスキー / SSO セッションを共有。`apps/web` 側の名称も `native-auth.ts`・`NATIVE_DEEP_LINK_SCHEME`・`arat-native.` に統一。より高い脅威モデル向けに **App Links** / **Universal Links** 強化手順を文書化。 |
| **最小 OS ポリシー** | **Android:** `minSdk = 34`（Android 14）/ `targetSdk = 36`（Android 16）、**iOS:** `minimumSystemVersion = "26.0"`（iOS 18 以前は対象外） | セキュリティパッチ提供中 OS を重視しつつ、Android `targetSdk` は Google Play 要件に準拠（API 37 の `ACCESS_LOCAL_NETWORK` は別途評価）。iOS `26.0` を N-1 基準（厳格最新のみの場合は `27.0`）とし、年次見直しを実施。Rust ユニットテストで整合性を検証。 |
| **モバイルランタイム保護** | `#[cfg(mobile)]` での `open_in_os_browser` 別スレッド実行、`DeepLinkGate` によるコールドスタート保持、Android `CookieManager.flush()` + edge-to-edge インセット + `android:allowBackup="false"`、iOS 26 `UIScene` `URLContexts` 転送 | 実機相当検証で判明した不具合を解消（`on_navigation` 内同期 opener 呼び出しによる ANR、初期 `APP_URL` ロードによるコールドスタート Deep Link 上書き、強制終了時のセッション Cookie 消失、WebView Cookie の端末バックアップ混入、`tao` 0.37 による iOS 26+ コールドスタート Deep Link 欠落）。 |
| **サードパーティライセンス（ゼロ IPC）** | 統合 `src-tauri/about.toml`（デスクトップ + Android + iOS の 10 ターゲット）→ `public/licenses.html` + `public/licenses.css` + 静的 `public/licenses-viewer.html` を **`<scheme>://licenses`** で表示 | リモートページに対するゼロ IPC 境界を維持したまま、モバイルで Rust クレートのライセンス表記をオフライン閲覧可能（`← Back to App` で `/back-to-app` 復帰、クレートリンクは `target="_top"`）。`cargo-about` の対象は **Rust クレートのみ**（AndroidX/Material/Kotlin および iOS/Swift/CocoaPods は対象外）である境界を明記。 |
| **`--name=<slug>` 完全リネーム** | `scripts/init.ts` で Android（`-` → `_` 変換・`namespace`/`applicationId`・Kotlin/`buildSrc` ディレクトリ移動・manifest/strings/themes）、Apple/iOS（`project.yml`・`Podfile`・`Sources/<pkg>/`・`<pkg>_iOS/`・entitlements・`.xcodeproj`・`project.pbxproj`・`.xcscheme`・`Info.plist`）、`native-mobile-ci.yml` を一括更新 | リネーム後のプロジェクトで `CI=true tauri ios build` および `tauri android build` が `gen/` 差分なしで成功することを保証。`agent-ready-app` で終わるスラッグの二重展開を防ぐため 1 パス置換を採用。 |
| **モバイル CI と制約** | `.github/workflows/native-mobile-ci.yml`（Android `aarch64` debug APK + 署名なし iOS シミュレータ `aarch64-sim` debug app、いずれも `gen/` の `git diff` ゼロ検証） | ネイティブビルドとコミット済みプロジェクトの同期を CI で継続検証。現時点では `native-desktop-ci.yml` のみが `cargo fmt --check`・`cargo test`・`cargo about` を実行するため、mobile-only 構成ではローカル実行か `native-mobile-ci.yml` への Rust チェックジョブ追加が必要。 |
| **ストア配布時の注意** | App Store Review Guideline 4.2（Minimum Functionality）および `tauri android dev` / `tauri ios dev` 時の `://licenses` 制約を明記 | 薄い WebView ラッパーは Guideline 4.2 でリジェクトされやすいため、App Store 提出前に固有ネイティブ機能を追加する方針を案内。ライセンス表示はビルド済みアプリで確認する必要があることも明記。 |

---

## 3. 検討した代替案

### 3.1 `apps/desktop/` と `apps/mobile/` へのディレクトリ分割
- **不採用理由:** Rust のナビゲーション信頼境界・OAuth ハンドオフ・識別子検査・capability・ライセンス処理を 2 クレートへ二重化することになり、デスクトップ／モバイル間でセキュリティ仕様の乖離リスクが高まるため。

### 3.2 `gen/android/`・`gen/apple/` を Git 管理外とし都度生成
- **不採用理由:** edge-to-edge インセット・`CookieManager.flush()`・`android:allowBackup="false"`・iOS 26 `UIScene` Deep Link 転送といった固有修正をスクリプトパッチで管理することになり、PR レビュー性が著しく低下するため。

### 3.3 モバイルライセンス閲覧用カスタム IPC コマンドの追加
- **不採用理由:** リモート `APP_URL` ページに対するゼロ IPC 信頼境界を崩すため。`<scheme>://licenses` で静的 `licenses-viewer.html` を表示することで完全な分離を維持した。

---

## 4. 結果と検証状況

- **メリット:**
  - Rust のセキュリティ境界・Deep Link ルーティング・`apps/web` 認証ブリッジ（`native-auth.ts`）を単一実装として維持。
  - テンプレートのアプリを Android エミュレータ（API 37 / WebView 145 / `arm64`: IdP へのハンドオフ、起動中およびコールドスタートの Deep Link、Cookie 永続化、edge-to-edge、ライセンス画面のリンク）と iOS シミュレータ（iPhone 18 Pro / iOS 27.3 / Xcode 27.3: IdP へのハンドオフ、起動中およびコールドスタートの Deep Link、ライセンス画面）で実行して動作を確認済み。
  - リネームしたプロジェクトは `gen/` に差分を出さずにビルドできることを確認済み（iOS: `--name=my-desk` と `--name=my-agent-ready-app`、Android: `--name=my-desk`）。確認したのはビルドのみで、起動は未確認。
  - `scaffold.ts` / `init.ts` で desktop-only・mobile-only・web-only をクリーンに生成可能。Rust 整合性テストもリネーム後や除外後の `gen/` ツリーへ自動追従。
- **既知の制約・フォローアップ:**
  - iOS の CI ジョブはまだ成功していない。hosted の arm64 macOS ランナーが割り当てられないためで、iOS ビルドの検証はローカルのみ（[Issue #405](https://github.com/theta-mynd/agent-ready-app-template/issues/405)）。
  - 未検証: モバイルでの実際の IdP によるサインイン完了、実機、Android 14〜16、リリース（minify 済み）のモバイルビルド。
  - 残存する `"Agent Ready App"` 表示名 3 箇所（`src-tauri/src/lib.rs`・`public/index.html`・`capabilities/default.json`）は [Issue #408](https://github.com/theta-mynd/agent-ready-app-template/issues/408) で追跡中。
  - ナビゲーションポリシーの対象は、各 WebView が通知するナビゲーションに限られる。Windows と Android では別オリジンの `http(s)` フレームが読み込まれ、Android では別オリジンへのフォームの `POST` もウィンドウ内に表示される。これらのページに IPC の権限はない。
  - `tauri ios build` はシェルの `APP_URL` を Rust のビルドに渡さない。Android / iOS の両方で有効な `.cargo/config.toml` での設定方法を `apps/native/README.md` に記載。
  - `cargo-about` の対象は Rust クレートのみであるため、ストア配布時は Android/iOS ネイティブライブラリ用のライセンス表記ツールを別途導入する。
  - `tauri android dev` と `tauri ios dev` では `<scheme>://licenses` が `devUrl` 基準で解決されるため、バンドル済みの `public/licenses-viewer.html` を参照しない（ビルド済みアプリには影響しない）。
