# apps/native

Tauri v2 native shell for [`apps/web`](../web/README.md) in the **Light** and **Standard** architectures. It currently builds for desktop (Windows, macOS, and Linux); Android and iOS targets are planned in [#374](https://github.com/theta-mynd/agent-ready-app-template/issues/374).

## Overview

- **Local Development:** Loads `http://localhost:5173` (overridable via `APP_URL`).
- **Production / Cloud Run:** Set `APP_URL=https://<service>-<hash>.a.run.app` (at compile time or runtime) to wrap the deployed Cloud Run v2 service. If unset in a release build, the bundled [`public/index.html`](./public/index.html) setup page is displayed. Release builds only accept `https://` URLs (plain `http://` is limited to loopback hosts). A refused runtime value falls back to the compile-time value; if neither is accepted, a release build shows the setup page with a notice naming the kind of refusal (the reason is also printed to standard error), and a debug build falls back to `http://localhost:5173`.
- **WebView Trust Boundary:** The main window only loads the `APP_URL` origin; other links open in the OS browser, and the loaded pages get no Tauri IPC access. See [WebView Trust Boundary](#webview-trust-boundary).
- **OS Browser OAuth + Deep Link:** Embedded WebViews face OAuth restrictions (such as Google `disallowed_useragent`) and cannot share OS-level Passkey / SSO sessions. The Rust shell intercepts navigations to Google (`accounts.google.com` / `oauth2.googleapis.com`), Amazon Cognito (`*.auth.<region>.amazoncognito.com` or optional `COGNITO_DOMAIN`), and Microsoft Entra ID (`login.microsoftonline.com`, `login.live.com`, `login.microsoft.com`, or optional `MICROSOFT_AUTHORITY`) via `on_navigation`, opens them in the OS default browser (`tauri-plugin-opener`), enforces single-instance focus (`tauri-plugin-single-instance`), and handles `agentreadyapp://` Deep Link callbacks (`tauri-plugin-deep-link`).

## Prerequisites

- [Rust](https://www.rust-lang.org/tools/install) pinned in [`src-tauri/rust-toolchain.toml`](./src-tauri/rust-toolchain.toml) with `clippy` and `rustfmt` (`rustup` installs the pinned channel automatically)
- [Bun](https://bun.sh/) (`bun install`). CI installs the version in root [`.bun-version`](../../.bun-version); Bun itself does not read that file, so install the same version locally
- OS WebView runtime:
  - **Windows:** Microsoft Edge WebView2 Runtime (preinstalled on Windows 10/11) + MSVC Build Tools
  - **macOS:** Xcode Command Line Tools
  - **Linux:** `libwebkit2gtk-4.1-dev` and standard Tauri v2 system packages

> **Toolchain bumps:** Dependabot monitors Dockerfiles (`docker` ecosystem) and Cargo/Bun manifests, but does not update `rust-toolchain.toml` or `.bun-version`. When upgrading Rust, update [`src-tauri/rust-toolchain.toml`](./src-tauri/rust-toolchain.toml) together with `apps/api/rust-toolchain.toml`, `apps/desktop-local/src-tauri/rust-toolchain.toml`, `apps/api/Dockerfile`, and the `dtolnay/rust-toolchain` `toolchain:` inputs in `.github/workflows/{native-desktop-ci,desktop-local-ci,rust-api-ci,web-app-ci}.yml`, and re-verify (updating together if needed) the opt-in nightly branch-coverage date (`nightly-2026-12-01`) documented in `apps/api/README.md`, `apps/native/README.md`, and `apps/desktop-local/README.md`. When upgrading Bun, update root `.bun-version` together with `apps/web/Dockerfile`.

## Local Development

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

## Deep Link & OAuth Flow

The shell registers the custom URI scheme `agentreadyapp://` in [`src-tauri/tauri.conf.json`](./src-tauri/tauri.conf.json):

- **`agentreadyapp://auth/callback?...` / `agentreadyapp://auth/callback/<provider>?...`:** Rewrites onto `<app-origin>/api/auth/callback/<provider>?...` (`google` default, `cognito`, or `microsoft`) and navigates the main WebView window, focusing and unminimizing the desktop app.
- **`agentreadyapp://open/<path>?<query>`:** Navigates the main WebView window to `<app-origin>/<path>?<query>` (sanitized to stay strictly within `<app-origin>`).
- **WebView OAuth Interception & Return Handoff:** Any attempt to navigate directly to Google OAuth (`accounts.google.com`, `oauth2.googleapis.com`), Amazon Cognito (`*.auth.<region>.amazoncognito.com` or `COGNITO_DOMAIN`), or Microsoft Entra ID (`login.microsoftonline.com`, `login.live.com`, `login.microsoft.com`, or `MICROSOFT_AUTHORITY`) inside the WebView is cancelled and handed off to the OS default browser via `tauri-plugin-opener`. When the authorization URL carries a single `redirect_uri` targeting `<app-origin>/api/auth/callback/<provider>` and a `state` parameter, `NavigationPolicy::prepare_handoff_url` prefixes `state` with `arat-native.` before opening the OS browser. After sign-in, the web server (`apps/web/src/lib/server/native-auth.ts`) recognizes the prefix on `GET /api/auth/callback/<provider>`, strips it, and returns a script-free HTML handoff page with an **Open App** button targeting `<scheme>://auth/callback/<provider>?...` (carrying only `state`, `code`, `iss`, `error` and `error_description`). The page does not redirect by itself: the person confirms that they started the sign-in from the app and selects the button. Tauri receives the deep link and navigates the WebView to `<app-origin>/api/auth/callback/<provider>?...`, where Better Auth verifies the unwrapped `state` against the WebView's own state cookie and sets the session cookie on the WebView.
- **Web Server Configuration (`NATIVE_DEEP_LINK_SCHEME`):** In local development (`NODE_ENV !== 'production'`), `apps/web` defaults `NATIVE_DEEP_LINK_SCHEME` to `agentreadyapp` (`DEFAULT_DEV_NATIVE_DEEP_LINK_SCHEME` in `apps/web/src/lib/server/native-auth.ts`; `bun run init --name=<slug>` and the scaffold CLI rewrite it together with the native scheme). In production, set `NATIVE_DEEP_LINK_SCHEME` on the web server to the same custom scheme configured in `src-tauri/tauri.conf.json` and `src-tauri/src/identity.rs` (when unset in production, the native handoff bridge stays disabled). The bundled `infra/` stacks do not set this variable, so add it to the environment of the deployed web service yourself. A value that is not a usable custom scheme (a placeholder such as `your-app-scheme`, `http`, …) disables the bridge and is logged once at server startup.
- **Handoff Trust Model:** A custom URL scheme is not owned by one application: the operating system delivers `<scheme>://` links to whichever installed application registered the scheme, and the `arat-native.` prefix is not a secret. The authorization response is only redeemable together with the state cookie (and PKCE verifier) of the client that started the sign-in, which protects a sign-in started in the native WebView. It cannot protect a person who is led to the handoff page by a sign-in they did not start, which is why the page asks for confirmation instead of forwarding automatically. Enable the bridge only on deployments that ship the native app, choose an application-specific scheme (see [Release Identity Checklist](#release-identity-checklist)), and if untrusted local applications are part of your threat model, move the sign-in to a redirect that the operating system binds to your application (claimed `https` links or a loopback redirect, RFC 8252 §7.2–7.3) instead of a custom scheme.
- **Custom Identity Provider Hosts:** If the web app uses a Cognito custom domain or a non-default Entra ID authority, pass the same `COGNITO_DOMAIN` / `MICROSOFT_AUTHORITY` values to the desktop build (at compile time or runtime). Without them the shell does not recognise that host as a sign-in page: it still opens in the OS browser, but as an ordinary external link that shares the rate limit of external links (see [WebView Trust Boundary](#webview-trust-boundary)).
- **OS Deep-Link Registration (Dev vs. Bundled App):** In debug builds on Windows and on Linux, `register_all()` registers the `agentreadyapp://` scheme automatically for local testing. On macOS, Launch Services reads custom URL schemes from the `.app` bundle's `Info.plist`, so `bun run dev` (bare debug binary) cannot receive deep links; test the full deep-link return on macOS with a bundled debug app (`bun run build -- --debug --bundles app`, then open `src-tauri/target/debug/bundle/macos/Agent Ready App.app`) or a release installer (`bun run build`).

## WebView Trust Boundary

The shell keeps the surface around the loaded web content small:

- **In-window navigation:** Only the `APP_URL` origin (same scheme, host, and port) loads inside the window. `APP_URL` must therefore be the origin the app is finally served from, not a URL that redirects to another host. The bundled setup page loads only in a window that started on it (initial load and reload, with the notice chosen at startup or none); a window that started on the app never navigates to it. The check runs in Tauri's navigation handler for every URL Tauri can parse; a URL the WebView reports that Tauri cannot parse is let through by the runtime without reaching the handler.
- **Other links:** Identity provider sign-in pages open in the OS browser as described above. Any other `http(s)` URL is cancelled in the WebView and opened in the OS browser instead. Both kinds of hand-off are rate limited to one per second, counted separately for sign-in pages and for other links; extra requests are dropped. The sign-in limit applies to any URL whose host matches a supported identity provider, so the OS browser opens at most twice per second in total. URLs with other schemes (`mailto:`, `tel:`, `javascript:`, `data:`, `file:`, ...) are not opened at all, except empty documents (`about:blank`, `about:srcdoc`) and `blob:` URLs created by an in-window origin.
- **New windows:** `target="_blank"` links and `window.open()` never create a second window. App-origin URLs load in the main window. Sign-in pages, origins listed in `EXTRA_IN_WINDOW_ORIGINS` and other `http(s)` URLs open in the OS browser, within the rate limits above. For empty documents, `blob:` URLs, the bundled setup page and every other scheme, nothing happens.
- **Embedded frames:** On Linux and macOS the WebView reports frame navigations to the same handler, so a cross-origin `<iframe>` whose origin is not listed in `EXTRA_IN_WINDOW_ORIGINS` is not loaded, and its URL opens in the OS browser instead (within the rate limit above). On Windows frame navigations are not reported, so frames are not restricted there. A project that embeds third-party content (payment forms, CAPTCHA, video, maps, ...) has to list those origins.
- **IPC:** The shell registers no custom commands, and [`capabilities/default.json`](./src-tauri/capabilities/default.json) has no `remote` entry, so pages loaded from `APP_URL` cannot call Tauri commands or plugins. The only permission left is the devtools shortcut, for local pages (the bundled page, and the `devUrl` page under `bun run dev`).
- **Bundled page CSP:** `app.security.csp` in [`tauri.conf.json`](./src-tauri/tauri.conf.json) restricts the setup page to its own stylesheet. Extend it if you add scripts or images to `public/`.

Extending the boundary in a derived project:

- **Another origin inside the window** (for example a cross-origin `<iframe>`): add the exact origin to `EXTRA_IN_WINDOW_ORIGINS` in [`src-tauri/src/config.rs`](./src-tauri/src/config.rs). The handler cannot tell a frame from the top-level page, so a listed origin can also be navigated to at the top level of the window: list only origins you trust. Listed origins get no IPC access, and a new window for one of them opens in the OS browser.
- **`mailto:` / `tel:` links:** these are not opened. To open them, widen `NavigationPolicy::decide` in [`src-tauri/src/navigation.rs`](./src-tauri/src/navigation.rs) and, before the URL is handed to the OS, percent-encode its path and query; for `mailto:`, keep only the `to`, `cc`, `bcc`, `subject` and `body` query fields.
- **IPC from the web app:** declare the command with `tauri_build::AppManifest::commands` in `build.rs`, then add a capability whose `remote.urls` lists only your exact origin (for example `https://app.example.com/*`) and only the permissions you need, and update the `capability_files_grant_no_remote_access` test in `src-tauri/src/lib.rs` to match. Do not use wildcard hosts such as `https://*.run.app/*`; they also match services you do not own.

## Release Identity Checklist

Before building a release installer (`bun run build` / `cargo build --release`), customize **both** the bundle identifier and the deep-link URI scheme so separate apps derived from this template do not collide on user machines:

1. **Bundle identifier (`identifier` in [`src-tauri/tauri.conf.json`](./src-tauri/tauri.conf.json)):** Replace the template placeholder `com.example.agent-ready-app` (or any `com.example.*` value) with a reverse-DNS identifier under a domain you own (for example, `com.yourcompany.yourapp`). Sharing a bundle identifier causes different apps to share OS WebView data directories, local storage, and single-instance locks.
2. **Deep-link URI scheme (`plugins.deep-link.desktop.schemes` and `plugins.deep-link.mobile[].scheme` in [`src-tauri/tauri.conf.json`](./src-tauri/tauri.conf.json) and `DEEP_LINK_SCHEME` in [`src-tauri/src/identity.rs`](./src-tauri/src/identity.rs)):** Replace the template placeholder `agentreadyapp` in **both** files with the same application-specific scheme (for example, `yourapp`), and set `NATIVE_DEEP_LINK_SCHEME=yourapp` on the deployed `apps/web` service so OS-browser OAuth callbacks hand back to your custom scheme. On Android the deep-link plugin drops every URL whose scheme is missing from `mobile`, and each Android build regenerates the `AndroidManifest.xml` intent filter from it; commit the regenerated manifest. Sharing a URL scheme causes OS deep-link registration collisions so OAuth callbacks can be routed to another application.

> **Note on `bun run init` / scaffold CLI:** `bun run init` and the scaffold CLI only rewrite `identifier` and the deep-link scheme when `--name <slug>` is passed. Even with `--name`, the rewritten `identifier` still keeps the RFC 2606 `com.example.` prefix (`com.example.<slug>`), so you must still replace `com.example.` with your own reverse-DNS domain before building a release.

**Debug vs. release behavior:**

- **Debug builds** (`bun run dev`, `cargo check`, `cargo test`) continue to work with the template defaults for local development.
- **Release builds** (`bun run build`, `cargo check --release`, `cargo build --release`) fail fast at compile time in [`src-tauri/build.rs`](./src-tauri/build.rs) — and also refuse to start at runtime in [`src-tauri/src/lib.rs`](./src-tauri/src/lib.rs) — until `identifier` is outside `com.example.*` and the deep-link scheme is customized and matches across `tauri.conf.json` and `src/identity.rs`.
- **Not covered:** `bun run build -- --debug` (`tauri build --debug`) bundles an installer from the debug profile, so neither check runs. Do not distribute such an installer.
- **Configuration overrides:** the compile-time check reads `src-tauri/tauri.conf.json` only. An identity supplied through `tauri build --config <file>` or a platform file (`tauri.<platform>.conf.json`) is checked at startup, after Tauri has merged it; keep the real identity in `tauri.conf.json` so the compile-time check sees it.

## Third-Party Licenses

Third-party license notices for the compiled Rust crates are generated with [`cargo-about`](https://embarkstudios.github.io/cargo-about/) using [`src-tauri/about.toml`](./src-tauri/about.toml) and [`src-tauri/about.hbs`](./src-tauri/about.hbs), committed at [`public/licenses.html`](./public/licenses.html) (styled by [`public/licenses.css`](./public/licenses.css)), and bundled as a Tauri resource (`bundle.resources` in [`src-tauri/tauri.conf.json`](./src-tauri/tauri.conf.json)).

- **In-app access:** Choose **Help → Third-Party Licenses** from the application menu. The shell resolves the bundled `resources/licenses.html` file and opens it in the OS default browser via `tauri-plugin-opener` without creating a second WebView window.
  - **macOS:** the item is added to the Help menu of Tauri's default macOS menu bar (application, File, Edit, View, Window, Help).
  - **Windows / Linux:** Tauri attaches no default menu there, so the window gets a menu bar with only a **Help** menu holding this item.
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
  - **Covered:** Compiled Rust crates in `apps/native/src-tauri` for the `targets` listed in `src-tauri/about.toml` (`x86_64-unknown-linux-gnu`, `x86_64-apple-darwin`, `aarch64-apple-darwin`, `x86_64-pc-windows-msvc`, and the Android and iOS targets) (`public/licenses.html`). When the web app is also placed (`--target=both`), its npm dependencies are covered separately via `apps/web/build/licenses.txt` and the in-app `/licenses` page in [`apps/web`](../web/README.md).
  - **Not covered:** OS-provided WebView runtimes (macOS WebKit, Windows Edge WebView2 Runtime, Linux WebKitGTK) and system shared libraries supplied by the host operating system, as well as container base-image OS packages (`distroless`, `glibc`, `ca-certificates`) for server workloads. Derived projects should decide whether their distribution requires separate notices for those components.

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
