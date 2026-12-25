# apps/native

Unified **Tauri v2** native shell for [`apps/web`](../web/README.md) in the **Light** and **Standard** architectures, targeting both **desktop** (Windows, macOS, and Linux) and **mobile** (Android API 34+ and iOS 26.0+).

The native Android (`src-tauri/gen/android/`) and Apple (`src-tauri/gen/apple/`) projects are committed so platform-specific security and lifecycle changes are directly reviewed and maintained in Git. Desktop-only projects can prune them with `--platforms=desktop` (scaffold) or `--native=desktop` (init); see [Platform Selection & Pruning](#platform-selection--pruning).

## Overview

- **Local Development:** Loads `http://localhost:5173` (overridable via `APP_URL`). On Android emulators/devices, forward port `5173` with `adb reverse tcp:5173 tcp:5173`.
- **Production / Cloud Run:** Set `APP_URL=https://<service>-<hash>.a.run.app` (at compile time or runtime) to wrap the deployed web service; Android and iOS apps only use the compile-time value (see [Mobile Build Configuration](#mobile-build-configuration)). If unset in a release build, the bundled [`public/index.html`](./public/index.html) setup page is displayed. Release builds only accept `https://` URLs (plain `http://` is limited to loopback hosts). A refused runtime value falls back to the compile-time value; if neither is accepted, a release build shows the setup page with a notice naming the kind of refusal (the reason is also printed to standard error), and a debug build falls back to `http://localhost:5173`.
- **WebView Trust Boundary:** The main window/WebView only loads the `APP_URL` origin; other links open in the OS browser, and the loaded pages get no Tauri IPC access. See [WebView Trust Boundary](#webview-trust-boundary).
- **OS Browser OAuth + Deep Link:** Embedded WebViews face OAuth restrictions (such as Google `disallowed_useragent`) and cannot share OS-level Passkey / SSO sessions. The Rust shell intercepts navigations to Google (`accounts.google.com` / `oauth2.googleapis.com`), Amazon Cognito (`*.auth.<region>.amazoncognito.com` or optional `COGNITO_DOMAIN`), and Microsoft Entra ID (`login.microsoftonline.com`, `login.live.com`, `login.microsoft.com`, or optional `MICROSOFT_AUTHORITY`) via `on_navigation`, opens them in the OS default browser (`tauri-plugin-opener`), enforces single-instance focus on desktop (`tauri-plugin-single-instance`), and handles `agentreadyapp://` Deep Link callbacks (`tauri-plugin-deep-link`).

## Prerequisites

### Shared & Desktop

- [Rust](https://www.rust-lang.org/tools/install) pinned in [`src-tauri/rust-toolchain.toml`](./src-tauri/rust-toolchain.toml) with `clippy` and `rustfmt` (`rustup` installs the pinned channel automatically)
- [Bun](https://bun.sh/) (`bun install`). CI installs the version in root [`.bun-version`](../../.bun-version); Bun itself does not read that file, so install the same version locally
- OS WebView runtime (desktop):
  - **Windows:** Microsoft Edge WebView2 Runtime (preinstalled on Windows 10/11) + MSVC Build Tools
  - **macOS:** Xcode Command Line Tools
  - **Linux:** `libwebkit2gtk-4.1-dev` and standard Tauri v2 system packages

### Android

- **JDK 17** (`JAVA_HOME`)
- **Android SDK** (`ANDROID_HOME`) with `platform-tools`, `platforms;android-36`, and `build-tools;36.0.0`
- **Android NDK `27.2.12479018`** (`NDK_HOME`)
- **Rust Android targets:**

  ```bash
  rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android i686-linux-android
  ```

### iOS (macOS Only)

- **Xcode 26+** with iOS 26.0+ SDK and Simulator runtime
- **Rust iOS targets:**

  ```bash
  rustup target add aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios
  ```

> **Toolchain bumps:** Dependabot monitors Dockerfiles (`docker` ecosystem) and Cargo/Bun manifests, but does not update `rust-toolchain.toml` or `.bun-version`. When upgrading Rust, update [`src-tauri/rust-toolchain.toml`](./src-tauri/rust-toolchain.toml) together with `apps/api/rust-toolchain.toml`, `apps/desktop-local/src-tauri/rust-toolchain.toml`, `apps/api/Dockerfile`, and the `dtolnay/rust-toolchain` `toolchain:` inputs in `.github/workflows/{native-desktop-ci,native-mobile-ci,desktop-local-ci,rust-api-ci,web-app-ci}.yml`, and re-verify (updating together if needed) the opt-in nightly branch-coverage date (`nightly-2026-12-01`) documented in `apps/api/README.md`, `apps/native/README.md`, and `apps/desktop-local/README.md`. When upgrading Bun, update root `.bun-version` together with `apps/web/Dockerfile`.

## Platform Selection & Pruning

The template keeps desktop and mobile projects together in `apps/native/` so Rust navigation, identity, deep-link, and license logic is never duplicated.

- **Existing repository (`scaffold.ts`):** pass `--platforms <all|desktop|mobile>` (default: `all`; valid only with `--target=native` or `--target=both`).
- **New repository (`init.ts`):** pass `--native <all|desktop|mobile|none>` (default: `all`; for `--target=cloud`).

| Mode | Effect |
| --- | --- |
| `all` | Keeps desktop and mobile (`gen/android/`, `gen/apple/`) plus both CI workflows (`native-desktop-ci.yml`, `native-mobile-ci.yml`). |
| `desktop` | Removes `gen/android/`, `gen/apple/`, `.github/workflows/native-mobile-ci.yml`, and any `tauri.{android,ios}.conf.json` you added. |
| `mobile` | Keeps `gen/android/`, `gen/apple/`, and `.github/workflows/native-mobile-ci.yml`; removes `.github/workflows/native-desktop-ci.yml`. |
| `none` (`init` only) | Removes `apps/native/` and both native CI workflows. |

> **Mobile-only CI caveat:** `.github/workflows/native-desktop-ci.yml` is currently the only workflow that runs `cargo fmt --check`, `cargo test`, and the `cargo about` license-notice drift check. When you prune it with `--platforms=mobile` or `--native=mobile`, run `bun run check` and `bun run licenses:check` locally (or add a Rust check job to `native-mobile-ci.yml`).

## Local Development

### Desktop

1. Start the SvelteKit web app in `apps/web/`:

   ```bash
   cd apps/web
   bun install
   bun run --bun dev
   ```

2. In another terminal, install the Tauri CLI wrapper dependencies and launch the desktop window:

   ```bash
   cd apps/native
   bun install
   bun run dev
   ```

3. To point the desktop shell at a deployed Cloud Run URL instead of `http://localhost:5173`:

   ```bash
   APP_URL=https://<service>-<hash>.a.run.app bun run dev
   ```

### Android (Emulator or USB Device)

1. Start `apps/web` locally on port `5173`, then forward the port to the emulator/device so `http://localhost:5173` resolves inside Android:

   ```bash
   adb reverse tcp:5173 tcp:5173
   ```

2. Run the Android dev build or produce a debug APK:

   ```bash
   cd apps/native
   bun install
   bun run tauri android dev

   # Build a debug APK for aarch64 (CI runs this check)
   bun run tauri android build --debug --apk --target aarch64
   ```

3. Debug-only cleartext HTTP to `localhost` is enabled through `src-tauri/gen/android/app/src/debug/res/xml/network_security_config.xml` and `usesCleartextTraffic` in the `debug` build type (`app/build.gradle.kts`). Release builds keep `usesCleartextTraffic = "false"`.

### iOS (macOS Only)

1. Start `apps/web` locally on port `5173` (the iOS Simulator shares the host loopback interface).
2. Run on the Simulator or build an unsigned Simulator bundle:

   ```bash
   cd apps/native
   bun install
   bun run tauri ios dev

   # Build an unsigned Simulator debug app (CI runs this check)
   bun run tauri ios build --debug --target aarch64-sim --no-sign
   ```

3. App Transport Security (ATS) remains enabled (`Info.plist` omits `NSAllowsArbitraryLoads`).

### Mobile Build Configuration

A mobile app is not started from your shell, so `APP_URL`, `COGNITO_DOMAIN`, and `MICROSOFT_AUTHORITY` must be known at compile time. `tauri ios build` does not pass shell variables on to the Rust build that Xcode starts: `APP_URL=... bun run tauri ios build` succeeds, but the app ignores the value. Set the variables in `apps/native/.cargo/config.toml`, which works for both Android and iOS builds (these builds do not read a file under `src-tauri/.cargo/`):

```toml
[env]
APP_URL = "https://<service>-<hash>.a.run.app"
```

The file also applies to development builds started from `apps/native/`, so remove or change the value for local development. A variable that is also set in the shell takes precedence where the shell environment does reach Cargo (desktop and Android builds).

## Deep Link & OAuth Flow

The shell registers the custom URI scheme `agentreadyapp://` in [`src-tauri/tauri.conf.json`](./src-tauri/tauri.conf.json) (both `plugins.deep-link.desktop.schemes` and `plugins.deep-link.mobile[].scheme`):

- **`agentreadyapp://auth/callback?...` / `agentreadyapp://auth/callback/<provider>?...`:** Rewrites onto `<app-origin>/api/auth/callback/<provider>?...` (`google` default, `cognito`, or `microsoft`) and navigates the main WebView window. On desktop it also focuses and unminimizes the window.
- **`agentreadyapp://open/<path>?<query>`:** Navigates the main WebView window to `<app-origin>/<path>?<query>` (sanitized to stay strictly within `<app-origin>`).
- **`agentreadyapp://licenses`:** Shows the third-party license notices without IPC. On mobile the WebView loads the bundled [`public/licenses-viewer.html`](./public/licenses-viewer.html) page (wrapping [`public/licenses.html`](./public/licenses.html) in a same-origin `<iframe>` with a **← Back to App** link to `/back-to-app`); on desktop the bundled notice opens in the OS browser. A link followed inside the WebView shares the external-link rate limit. `apps/web`'s `/licenses` page links to `<scheme>://licenses` when `NATIVE_DEEP_LINK_SCHEME` is configured.
  - **`tauri android dev` / `tauri ios dev` caveat:** In dev mode, Tauri serves bundled pages from `devUrl` (`http://localhost:5173`) on mobile, so `://licenses` does not show the bundled `public/licenses-viewer.html`. Built apps (including `--debug` builds) serve the bundled viewer.
- **WebView OAuth Interception & Return Handoff:** Any attempt to navigate directly to Google OAuth (`accounts.google.com`, `oauth2.googleapis.com`), Amazon Cognito (`*.auth.<region>.amazoncognito.com` or `COGNITO_DOMAIN`), or Microsoft Entra ID (`login.microsoftonline.com`, `login.live.com`, `login.microsoft.com`, or `MICROSOFT_AUTHORITY`) inside the WebView is cancelled and handed off to the OS default browser via `tauri-plugin-opener`. When the authorization URL carries a single `redirect_uri` targeting `<app-origin>/api/auth/callback/<provider>` and a `state` parameter, `NavigationPolicy::prepare_handoff_url` prefixes `state` with `arat-native.` before opening the OS browser. After sign-in, the web server (`apps/web/src/lib/server/native-auth.ts`) recognizes the prefix on `GET /api/auth/callback/<provider>`, strips it, and returns a script-free HTML handoff page with an **Open App** button targeting `<scheme>://auth/callback/<provider>?...` (carrying only `state`, `code`, `iss`, `error` and `error_description`). The page does not redirect by itself: the person confirms that they started the sign-in from the app and selects the button. Tauri receives the deep link and navigates the WebView to `<app-origin>/api/auth/callback/<provider>?...`, where Better Auth verifies the unwrapped `state` against the WebView's own state cookie and sets the session cookie on the WebView.
- **Web Server Configuration (`NATIVE_DEEP_LINK_SCHEME`):** In local development (`NODE_ENV !== 'production'`), `apps/web` defaults `NATIVE_DEEP_LINK_SCHEME` to `agentreadyapp` (`DEFAULT_DEV_NATIVE_DEEP_LINK_SCHEME` in `apps/web/src/lib/server/native-auth.ts`; `bun run init --name=<slug>` and the scaffold CLI rewrite it together with the native scheme). In production, set `NATIVE_DEEP_LINK_SCHEME` on the web server to the same custom scheme configured in `src-tauri/tauri.conf.json` and `src-tauri/src/identity.rs` (when unset in production, the native handoff bridge stays disabled). The bundled `infra/` stacks do not set this variable, so add it to the environment of the deployed web service yourself. A value that is not a usable custom scheme (a placeholder such as `your-app-scheme`, `http`, …) disables the bridge and is logged once at server startup.
- **Handoff Trust Model & Optional App Links / Universal Links Hardening:** A custom URL scheme is not owned by one application: the operating system delivers `<scheme>://` links to whichever installed application registered the scheme, and the `arat-native.` prefix is not a secret. The authorization response is only redeemable together with the state cookie (and PKCE verifier) of the client that started the sign-in, which protects a sign-in started in the native WebView. It cannot protect a person who is led to the handoff page by a sign-in they did not start, which is why the page asks for confirmation instead of forwarding automatically. Enable the bridge only on deployments that ship the native app, choose an application-specific scheme (see [Release Identity Checklist](#release-identity-checklist)), and if untrusted local applications are part of your threat model, move the sign-in to a redirect that the operating system binds to your application — **Android App Links** (`assetlinks.json`, `"appLink": true`) / **iOS Universal Links** (`apple-app-site-association`, `com.apple.developer.associated-domains`) or a loopback redirect (RFC 8252 §7.2–7.3) — instead of a custom scheme. Universal Links add the associated-domains entitlement, which the `ios_project_matches_tauri_config_and_minimum_os_policy` test in `src-tauri/src/lib.rs` rejects by default; update that test together with the configuration.
- **Custom Identity Provider Hosts:** If the web app uses a Cognito custom domain or a non-default Entra ID authority, pass the same `COGNITO_DOMAIN` / `MICROSOFT_AUTHORITY` values to the native build (at compile time or runtime on desktop; for mobile, see [Mobile Build Configuration](#mobile-build-configuration)). Without them the shell does not recognise that host as a sign-in page: it still opens in the OS browser, but as an ordinary external link that shares the rate limit of external links (see [WebView Trust Boundary](#webview-trust-boundary)).
- **Mobile Lifecycle & Runtime Safeguards:**
  - **Off-UI-thread OS browser launch (`#[cfg(mobile)]`):** `open_in_os_browser` in `src-tauri/src/lib.rs` spawns a background thread on mobile because calling the opener plugin synchronously inside `on_navigation` deadlocks/ANRs on Android.
  - **Cold-start deep-link buffering (`DeepLinkGate`):** On mobile, `src-tauri/src/deep_link.rs` buffers launch deep links until the initial page load begins, so that load does not overwrite an OAuth callback or `://licenses` link. Android releases them on the first `PageLoadEvent::Started`; iOS already releases them on the first navigation decision, because WKWebView reports `Started` only after the server has answered.
  - **Android (`MainActivity.kt` & `AndroidManifest.xml`):** Uses `launchMode="singleTask"`, calls `CookieManager.getInstance().flush()` in `onPause()` so session cookies survive force-stops, applies edge-to-edge `WindowInsetsCompat` padding (`systemBars() | displayCutout()`), and sets `android:allowBackup="false"` (enforced by a Rust unit test) so WebView session cookies are excluded from device backups.
  - **iOS (`main.mm`):** Forwards cold-start `UIScene` `connectionOptions.URLContexts` to `scene:openURLContexts:` to work around `tao` 0.37 dropping cold-start deep links on iOS 26+.
- **OS Deep-Link Registration (Dev vs. Bundled App):** In debug builds on Windows and on Linux, `register_all()` registers the `agentreadyapp://` scheme automatically for local testing. On macOS, Launch Services reads custom URL schemes from the `.app` bundle's `Info.plist`, so `bun run dev` (bare debug binary) cannot receive deep links; test the full deep-link return on macOS with a bundled debug app (`bun run build -- --debug --bundles app`, then open `src-tauri/target/debug/bundle/macos/Agent Ready App.app`) or a release installer (`bun run build`). On Android and iOS, the scheme is registered from `AndroidManifest.xml` and `Info.plist` (both kept in sync with `plugins.deep-link.mobile` in `tauri.conf.json`).

## WebView Trust Boundary

The shell keeps the surface around the loaded web content small:

- **In-window navigation:** Only the `APP_URL` origin (same scheme, host, and port) loads inside the window. `APP_URL` must therefore be the origin the app is finally served from, not a URL that redirects to another host. The bundled setup page loads only in a window that started on it (initial load and reload, with the notice chosen at startup or none); a window that started on the app never navigates to it. The check runs in Tauri's navigation handler for every URL Tauri can parse; a URL the WebView reports that Tauri cannot parse is let through by the runtime without reaching the handler. Android also does not report `POST` navigations, so a form that posts to another origin loads the response inside the window there; such a page still gets no IPC access.
- **Other links:** Identity provider sign-in pages open in the OS browser as described above. Any other `http(s)` URL is cancelled in the WebView and opened in the OS browser instead. Both kinds of hand-off are rate limited to one per second, counted separately for sign-in pages and for other links; extra requests are dropped. The sign-in limit applies to any URL whose host matches a supported identity provider, so the OS browser opens at most twice per second in total. URLs with other schemes (`mailto:`, `tel:`, `javascript:`, `data:`, `file:`, ...) are not opened at all, except empty documents (`about:blank`, `about:srcdoc`) and `blob:` URLs created by an in-window origin.
- **New windows:** `target="_blank"` links and `window.open()` never create a second window. App-origin URLs load in the main window, except on iOS, where such a link or call does nothing (the WebView runtime has no new-window support there); use ordinary links for navigation inside the app. Sign-in pages, origins listed in `EXTRA_IN_WINDOW_ORIGINS` and other `http(s)` URLs open in the OS browser, within the rate limits above. For empty documents, `blob:` URLs, the bundled setup page and every other scheme, nothing happens.
- **Embedded frames:** On Linux, macOS, and iOS (WebKit), the WebView reports frame navigations to the same handler, so a cross-origin `<iframe>` whose origin is not listed in `EXTRA_IN_WINDOW_ORIGINS` is not loaded, and its URL opens in the OS browser instead (within the rate limit above). On Windows (WebView2), frame navigations are not reported, so frames are not restricted there. The same applies to `http(s)` frames on Android: a cross-origin `<iframe>` loads inside the page. A project that embeds third-party content (payment forms, CAPTCHA, video, maps, ...) has to list those origins.
- **Per-platform shell differences:**
  - **Desktop (`src-tauri/src/desktop.rs`, `#[cfg(desktop)]`):** Enables `tauri-plugin-single-instance`, attaches the application menu bar (**Help → Third-Party Licenses**), and registers the desktop custom URL scheme in debug builds on Windows/Linux.
  - **Mobile (`#[cfg(mobile)]`):** Uses OS lifecycle single-task/scene delivery (`singleTask` on Android, `UIScene` on iOS), has no desktop menu bar (licenses open via `<scheme>://licenses`), spawns `open_in_os_browser` off the UI thread, and buffers cold-start deep links via `DeepLinkGate`.
- **IPC:** The shell registers no custom commands, and [`capabilities/default.json`](./src-tauri/capabilities/default.json) has no `remote` entry, so pages loaded from `APP_URL` cannot call Tauri commands or plugins. The only permission left is the devtools shortcut, for local pages (the bundled page, and the `devUrl` page under `bun run dev`).
- **Bundled page CSP:** `app.security.csp` in [`tauri.conf.json`](./src-tauri/tauri.conf.json) restricts bundled pages (`index.html`, `licenses-viewer.html`, and `licenses.html`) to same-origin stylesheets and frames (`style-src 'self'; frame-src 'self'`). Extend it if you add scripts or images to `public/`.

Extending the boundary in a derived project:

- **Another origin inside the window** (for example a cross-origin `<iframe>`): add the exact origin to `EXTRA_IN_WINDOW_ORIGINS` in [`src-tauri/src/config.rs`](./src-tauri/src/config.rs). The handler cannot tell a frame from the top-level page, so a listed origin can also be navigated to at the top level of the window: list only origins you trust. Listed origins get no IPC access, and a new window for one of them opens in the OS browser.
- **`mailto:` / `tel:` links:** these are not opened. To open them, widen `NavigationPolicy::decide` in [`src-tauri/src/navigation.rs`](./src-tauri/src/navigation.rs) and, before the URL is handed to the OS, percent-encode its path and query; for `mailto:`, keep only the `to`, `cc`, `bcc`, `subject` and `body` query fields.
- **IPC from the web app:** declare the command with `tauri_build::AppManifest::commands` in `build.rs`, then add a capability whose `remote.urls` lists only your exact origin (for example `https://app.example.com/*`) and only the permissions you need, and update the `capability_files_grant_no_remote_access` test in `src-tauri/src/lib.rs` to match. Do not use wildcard hosts such as `https://*.run.app/*`; they also match services you do not own.

## Minimum OS Policy & Store Distribution

| Platform | Minimum / Target | Rationale |
| --- | --- | --- |
| **Android** | `minSdk = 34` (Android 14) / `targetSdk = 36` (Android 16) | Focuses on security-patched OS releases; `targetSdk` stays pinned to API 36 (evaluate API 37's `ACCESS_LOCAL_NETWORK` runtime permission separately before bumping). |
| **iOS** | `minimumSystemVersion = "26.0"` (`IPHONEOS_DEPLOYMENT_TARGET = 26.0`) | Drops iOS 18 and earlier to establish an N-1 security baseline. Strict latest-only deployments can bump to `27.0`. |

- **Annual review policy:** Re-evaluate `minSdk`, `targetSdk`, and `IPHONEOS_DEPLOYMENT_TARGET` annually against vendor security patch lifecycles and Google Play / App Store requirements. Rust unit tests in `src-tauri/src/lib.rs` assert consistency across `tauri.conf.json`, `build.gradle.kts`, `project.yml`, `project.pbxproj`, and `Podfile`.
- **App Store Review Guideline 4.2 (Minimum Functionality):** A thin WebView wrapper around a website is frequently rejected under Guideline 4.2. Before submitting an iOS app to the App Store, add genuine native capabilities (push notifications, offline caching, biometric unlock, share extensions, or native navigation) beyond the baseline wrapper.

## Release Identity Checklist

Before building a release installer (`bun run build` / `cargo build --release`), customize **both** the bundle identifier and the deep-link URI scheme so separate apps derived from this template do not collide on user machines:

1. **Bundle identifier (`identifier` in [`src-tauri/tauri.conf.json`](./src-tauri/tauri.conf.json)):** Replace the template placeholder `com.example.agent-ready-app` (or any `com.example.*` value) with a reverse-DNS identifier under a domain you own (for example, `com.yourcompany.yourapp`). Sharing a bundle identifier causes different apps to share OS WebView data directories, local storage, and single-instance locks.
2. **Deep-link URI scheme (`plugins.deep-link.desktop.schemes` and `plugins.deep-link.mobile[].scheme` in [`src-tauri/tauri.conf.json`](./src-tauri/tauri.conf.json) and `DEEP_LINK_SCHEME` in [`src-tauri/src/identity.rs`](./src-tauri/src/identity.rs)):** Replace the template placeholder `agentreadyapp` in **both** files with the same application-specific scheme (for example, `yourapp`), and set `NATIVE_DEEP_LINK_SCHEME=yourapp` on the deployed `apps/web` service so OS-browser OAuth callbacks hand back to your custom scheme. On Android the deep-link plugin drops every URL whose scheme is missing from `mobile`, and each Android build regenerates the `AndroidManifest.xml` intent filter from it; each iOS build does the same for `CFBundleURLTypes` in `Info.plist`. Commit the regenerated files. Sharing a URL scheme causes OS deep-link registration collisions so OAuth callbacks can be routed to another application.
3. **Committed mobile projects (`src-tauri/gen/`; skip this step in desktop-only projects):** Editing `identifier` by hand does not update these projects, and `cargo test` and `tauri android build` fail until they match. The Tauri CLI then suggests deleting `gen/android` and running `tauri android init`; do not do that, because it discards the security and lifecycle changes kept in the committed project. For `com.yourcompany.your-app` (Android uses `_` instead of `-`):
   - **Android:** set `namespace` and `applicationId` in `gen/android/app/build.gradle.kts` to `com.yourcompany.your_app`, move `MainActivity.kt` to `gen/android/app/src/main/java/com/yourcompany/your_app/`, and update its `package` line.
   - **iOS:** replace the old identifier in `gen/apple/project.yml` and in `gen/apple/<pkg>.xcodeproj/project.pbxproj`.
   - Run `bun run check` to confirm that both projects match `tauri.conf.json`.

> **Note on `bun run init` / scaffold CLI:** Passing `--name <slug>` rewrites `identifier` (`com.example.<slug>`), package/crate names, the deep-link scheme (across `tauri.conf.json`, `src/identity.rs`, and `apps/web/src/lib/server/native-auth.ts`), and the committed mobile projects:
>
> - **Android (`src-tauri/gen/android/`):** converts hyphens to underscores (`com.example.<snake>`), updates `namespace` / `applicationId` in `app/build.gradle.kts`, theme and scheme in `AndroidManifest.xml`, `strings.xml`, `themes.xml` / `values-night/themes.xml`, and `MainActivity.kt` package, and relocates the Kotlin and `buildSrc` package directories.
> - **Apple / iOS (`src-tauri/gen/apple/`):** updates `project.yml`, `Podfile`, `Info.plist`, `project.pbxproj`, and `<pkg>_iOS.xcscheme`, and renames `Sources/<pkg>/`, `<pkg>_iOS/`, `<pkg>_iOS.entitlements`, and `<pkg>.xcodeproj` (keeping `CFBundleShortVersionString` / `CFBundleVersion` synchronized with `tauri.conf.json`).
> - **Mobile CI:** updates the `<Display>.app` bundle path and scheme check in `.github/workflows/native-mobile-ci.yml`.
>
> Even with `--name`, the rewritten `identifier` still keeps the RFC 2606 `com.example.` prefix (`com.example.<slug>`), so you must still replace `com.example.` with your own reverse-DNS domain (steps 1 and 3) before building a release. Some template display-name strings in `src-tauri/src/lib.rs`, `public/index.html`, and `capabilities/default.json` are tracked separately in [#408](https://github.com/theta-mynd/agent-ready-app-template/issues/408).

**Debug vs. release behavior:**

- **Debug builds** (`bun run dev`, `cargo check`, `cargo test`) continue to work with the template defaults for local development.
- **Release builds** (`bun run build`, `cargo check --release`, `cargo build --release`) fail fast at compile time in [`src-tauri/build.rs`](./src-tauri/build.rs) — and also refuse to start at runtime in [`src-tauri/src/lib.rs`](./src-tauri/src/lib.rs) — until `identifier` is outside `com.example.*` and the deep-link scheme is customized and matches across `tauri.conf.json` and `src/identity.rs`.
- **Not covered:** `bun run build -- --debug` (`tauri build --debug`) bundles an installer from the debug profile, so neither check runs. Do not distribute such an installer.
- **Configuration overrides:** the compile-time check reads `src-tauri/tauri.conf.json` only. An identity supplied through `tauri build --config <file>` or a platform file (`tauri.<platform>.conf.json`) is checked at startup, after Tauri has merged it; keep the real identity in `tauri.conf.json` so the compile-time check sees it.

## Third-Party Licenses

Third-party license notices for the compiled Rust crates are generated with [`cargo-about`](https://embarkstudios.github.io/cargo-about/) using [`src-tauri/about.toml`](./src-tauri/about.toml) and [`src-tauri/about.hbs`](./src-tauri/about.hbs), committed at [`public/licenses.html`](./public/licenses.html) (styled by [`public/licenses.css`](./public/licenses.css)), and bundled as a Tauri resource (`bundle.resources` in [`src-tauri/tauri.conf.json`](./src-tauri/tauri.conf.json)).

- **In-app access:**
  - **Desktop:** Choose **Help → Third-Party Licenses** from the application menu. The shell resolves the bundled `resources/licenses.html` file and opens it in the OS default browser via `tauri-plugin-opener` without creating a second WebView window.
    - **macOS:** the item is added to the Help menu of Tauri's default macOS menu bar (application, File, Edit, View, Window, Help).
    - **Windows / Linux:** Tauri attaches no default menu there, so the window gets a menu bar with only a **Help** menu holding this item.
  - **Mobile (Android & iOS):** Navigate to `<scheme>://licenses` (linked from `apps/web`'s `/licenses` page when `NATIVE_DEEP_LINK_SCHEME` is set). The shell loads the bundled `public/licenses-viewer.html` wrapper (zero IPC, with **← Back to App** linking to `/back-to-app`). External crate links inside `licenses.html` use `target="_top"` so tapping them opens the OS browser instead of being blocked by the iframe CSP. (See the dev-mode caveat under [Deep Link & OAuth Flow](#deep-link--oauth-flow).)
- **Regenerating and verifying locally:** use cargo-about **0.9.2**, the version CI installs (another version can generate different output and fail the CI drift check). Its binary needs the `cli` feature: `cargo install --locked --features cli cargo-about@0.9.2`.

  ```bash
  cd apps/native
  bun run licenses:generate
  bun run licenses:check
  ```

  `licenses:check` runs [`scripts/check-licenses.ts`](./scripts/check-licenses.ts) with Bun (no POSIX shell needed, so it also works on Windows), ignoring CRLF/LF differences.
- **After dependency updates:** whenever `src-tauri/Cargo.lock` changes (including Dependabot `cargo` pull requests), run `bun run licenses:generate` and commit the regenerated `public/licenses.html` in the same change.
- **CI enforcement:** [`.github/workflows/native-desktop-ci.yml`](../../.github/workflows/native-desktop-ci.yml) runs `cargo about generate --locked --fail` and fails on either an unapproved crate license (any SPDX license outside `accepted` in `src-tauri/about.toml`) or drift (other than CRLF/LF differences) against the committed `public/licenses.html`.
- **Coverage boundary:**
  - **Covered:** Compiled **Rust crates only** in `apps/native/src-tauri` for the 10 `targets` listed in `src-tauri/about.toml` (`x86_64-unknown-linux-gnu`, `x86_64-apple-darwin`, `aarch64-apple-darwin`, `x86_64-pc-windows-msvc`, plus the Android and iOS targets) (`public/licenses.html`). When the web app is also placed (`--target=both`), its npm dependencies are covered separately via `apps/web/build/licenses.txt` and the in-app `/licenses` page in [`apps/web`](../web/README.md).
  - **Not covered:** Android native / Gradle dependencies (AndroidX, Material, Kotlin stdlib), iOS / Swift / CocoaPods dependencies, OS-provided WebView runtimes (macOS WebKit, Windows Edge WebView2 Runtime, Linux WebKitGTK, Android System WebView, iOS WKWebView), host OS system shared libraries, and container base-image OS packages (`distroless`, `glibc`, `ca-certificates`) for server workloads. Teams publishing Android/iOS store binaries should evaluate Gradle/iOS notice tools (such as `aboutlibraries` or `LicensePlist`) alongside `public/licenses.html`.

## Verification & Build

Run formatting, lint, and unit tests from `apps/native/` (or directly with `cargo`):

```bash
cd apps/native
bun run check
```

Equivalent `cargo` commands inside `apps/native/src-tauri/`:

```bash
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

For an opt-in machine-readable Rust coverage summary inside `apps/native/src-tauri/` (`target/llvm-cov/coverage-summary.json`, git-ignored under `target/`), install optional [`cargo-llvm-cov`](https://github.com/taiki-e/cargo-llvm-cov) and the `llvm-tools` rustup component on the pinned toolchain, then run:

```bash
mkdir -p target/llvm-cov
cargo llvm-cov --all-targets --json --summary-only --output-path target/llvm-cov/coverage-summary.json
```

For line-level LCOV output next to the summary, follow up with `cargo llvm-cov report --lcov --output-path target/llvm-cov/lcov.info`, which reuses the previous run without rerunning the tests (`--output-path` cannot be passed twice to one command). The pinned stable toolchain (`src-tauri/rust-toolchain.toml`) reports line, region, and function coverage; branch coverage (`--branch` / `-Z coverage-options=branch`) requires a nightly Rust toolchain.

For opt-in **branch coverage** inside `apps/native/src-tauri/` without changing `src-tauri/rust-toolchain.toml` or `src-tauri/Cargo.lock`, install the tested dated nightly toolchain once (~650 MB) and run `cargo-llvm-cov` with a separate `CARGO_LLVM_COV_TARGET_DIR` (~1.0 GB under git-ignored `target/`) so switching between stable and nightly does not rebuild dependencies:

```bash
# One-time setup
rustup toolchain install nightly-2026-12-01 --profile minimal --component llvm-tools

# Run branch coverage and write non-clobbering JSON + LCOV next to the stable reports
mkdir -p target/llvm-cov
CARGO_LLVM_COV_TARGET_DIR=target/llvm-cov-nightly \
  cargo +nightly-2026-12-01 llvm-cov --branch --all-targets --json --summary-only \
    --output-path target/llvm-cov/branch-summary.json
CARGO_LLVM_COV_TARGET_DIR=target/llvm-cov-nightly \
  cargo +nightly-2026-12-01 llvm-cov report --lcov \
    --output-path target/llvm-cov/lcov-branch.info
```

In Windows PowerShell, set `$env:CARGO_LLVM_COV_TARGET_DIR = "target/llvm-cov-nightly"` before running the `cargo` commands and clear it afterwards with `Remove-Item Env:CARGO_LLVM_COV_TARGET_DIR`, so later stable runs keep using their own target directory. `branch-summary.json` populates `branches` and `lcov-branch.info` adds `BRDA:` records while keeping line, function, and region totals identical to the stable run. `cargo-llvm-cov` prints `warning: --branch option is unstable` on each run, `--mcdc` is not supported on this nightly, and LLVM branch coverage counts `if`/`else`, `let ... else`, `while`, `&&`/`||` operands, and `match` guards (`match` arms and `?` early returns are reported as regions rather than branches).

The unit tests cover the URL decisions and the configuration files only. After changing the navigation policy, capabilities, or CSP, also check the following by hand in a running window (`bun run dev` unless noted):

1. The app loads, and sign-in still opens the identity provider in the OS browser and returns through the deep link.
2. A link to another site, and a `target="_blank"` link, open in the OS browser while the window stays on the app.
3. Clicking several external links quickly opens at most one browser tab per second, and a sign-in started right after an external link still opens.
4. A `mailto:` link does nothing and the window stays on the app.
5. On Linux or macOS, a cross-origin `<iframe>` loads only after its origin is added to `EXTRA_IN_WINDOW_ORIGINS`.
6. A release build (the template's own identity is refused, so first set a non-placeholder `identifier` and deep-link scheme per the [Release Identity Checklist](#release-identity-checklist), and revert afterwards) made without a compile-time `APP_URL`, started without `APP_URL`, shows the styled setup page, and reloading keeps it; started with `APP_URL=http://<non-loopback-host>`, `APP_URL=ftp://example.com` or `APP_URL=not-a-url` it shows the same page with the matching "not accepted" notice instead of the "No target application URL" line. (A release built with an accepted compile-time `APP_URL` falls back to that URL instead.)
7. With `APP_URL=https://<deployed-app> bun run dev`, a Tauri IPC call made from the page in the devtools console (for example the `plugin:opener|open_url` command) is rejected.

To build a release installer pointing to Cloud Run (after completing the [Release Identity Checklist](#release-identity-checklist)):

```bash
APP_URL=https://<service>-<hash>.a.run.app bun run build
```
