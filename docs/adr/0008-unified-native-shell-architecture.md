---
type: ADR
title: "ADR-0008: Unified Native Shell Architecture (Tauri v2 Desktop & Mobile — iOS / Android)"
description: "Unifies the cloud-backed Tauri v2 desktop and mobile shell under apps/native/ with committed gen/android/ and gen/apple/ projects, CLI platform pruning (--platforms / --native), OS-browser OAuth + custom URL scheme confirmation handoff, security-first minimum OS versions (Android minSdk 34 / targetSdk 36, iOS 26.0+), zero-IPC bundled license notices, mobile runtime safeguards, and full --name mobile identifier/project renaming."
tags:
  - architecture
  - native
  - desktop
  - mobile
  - ios
  - android
  - tauri
  - oauth
  - deep-link
  - webview
status: draft
x-adr-id: "ADR-0008"
x-adr-status: "proposed"
x-adr-deciders:
  - "human:theta"
generated:
  by: "claude-code/claude-opus-5-6"
  at: "2026-12-25T14:54:00+09:00"
stale_after: "2027-06-25T00:00:00Z"
sources:
  - id: tauri-v2-mobile
    resource: https://v2.tauri.app/develop/
    title: "Tauri v2 Desktop & Mobile Development Guide"
    author: "team:tauri"
  - id: tauri-v2-deep-link
    resource: https://v2.tauri.app/plugin/deep-link/
    title: "Tauri v2 Deep Link Plugin Documentation"
    author: "team:tauri"
  - id: rfc-8252
    resource: https://datatracker.ietf.org/doc/html/rfc8252
    title: "RFC 8252: OAuth 2.0 for Native Apps"
    author: "org:ietf"
  - id: apple-guideline-4-2
    resource: https://developer.apple.com/app-store/review/guidelines/#minimum-functionality
    title: "App Store Review Guidelines — 4.2 Minimum Functionality"
    author: "org:apple"
  - id: google-play-target-api
    resource: https://developer.android.com/google/play/requirements/target-sdk
    title: "Google Play Target API Level Requirements"
    author: "org:google"
  - id: issue-253
    resource: https://github.com/theta-mynd/agent-ready-app-template/issues/253
    title: "Issue #253: feat(mobile): add apps/mobile, a Tauri v2 shell for iOS and Android that wraps apps/web (the mobile counterpart of apps/desktop)"
    author: "human:theta"
---

> Language: **English** | [日本語](../ja/adr/0008-unified-native-shell-architecture.md)

# ADR-0008: Unified Native Shell Architecture (Tauri v2 Desktop & Mobile — iOS / Android)

- **Related ADRs:** [ADR-0001: Light (GCP)](./0001-light-architecture.md) | [ADR-0002: Standard (GCP)](./0002-standard-architecture.md) | [ADR-0003: Light (AWS)](./0003-aws-light-architecture.md) | [ADR-0004: Standard (AWS)](./0004-aws-standard-architecture.md) | [ADR-0005: Light (Azure)](./0005-azure-light-architecture.md) | [ADR-0006: Standard (Azure)](./0006-azure-standard-architecture.md) | [ADR-0007: Standalone Local Desktop](./0007-desktop-local-architecture.md)
- **Implementation Tracking:** [Issue #253](https://github.com/theta-mynd/agent-ready-app-template/issues/253) (parent) | [Issue #373](https://github.com/theta-mynd/agent-ready-app-template/issues/373) (Phase 1: rename `apps/desktop/` -> `apps/native/`) | [Issue #374](https://github.com/theta-mynd/agent-ready-app-template/issues/374) (Phase 2a: Android & mobile Rust foundation) | [Issue #401](https://github.com/theta-mynd/agent-ready-app-template/issues/401) (Phase 2b: iOS `gen/apple/` & Simulator verification) | [Issue #375](https://github.com/theta-mynd/agent-ready-app-template/issues/375) (Phase 3: CLI `--platforms` / `--native` & mobile renaming) | [Issue #376](https://github.com/theta-mynd/agent-ready-app-template/issues/376) (Phase 4: docs, ADR, diagrams) | Follow-ups: [#405](https://github.com/theta-mynd/agent-ready-app-template/issues/405) (hosted macOS CI runner) | [#408](https://github.com/theta-mynd/agent-ready-app-template/issues/408) (remaining template display names)

---

## 1. Context and Constraints

Prior to this decision, the cloud-backed remote WebView shell lived under `apps/desktop/` and targeted Windows, macOS, and Linux only. Adding **iOS and Android** support via Tauri v2 mobile raised four core design questions:[^issue-253][^tauri-v2-mobile]

1. **Avoid duplicating Rust shell security logic:** Navigation trust boundaries, IdP interception, `state` prefix handoff, deep-link validation, release-identity checks, and third-party license generation should live in one crate rather than splitting across `apps/desktop/` and `apps/mobile/`.
2. **Review and maintain native platform files directly:** Android (`ACCESS_LOCAL_NETWORK` evaluation, `CookieManager.flush()`, edge-to-edge `WindowInsetsCompat`, `android:allowBackup="false"`) and iOS (`UIScene` cold-start deep-link forwarding, `CFBundleURLTypes`, ATS, deployment target) require explicit native edits that must be reviewed in Git rather than hidden behind ephemeral `tauri android/ios init` generation.
3. **Keep desktop-only consumers free of Gradle/Xcode clutter:** Teams that only ship desktop binaries should be able to prune `gen/android/`, `gen/apple/`, and mobile CI workflows cleanly through `scaffold.ts` and `init.ts`.
4. **Stay strictly separate from `apps/desktop-local/`:** The standalone local SQLite app (`apps/desktop-local/`, [ADR-0007](./0007-desktop-local-architecture.md)) has the opposite trust boundary (bundled local SPA with scoped IPC vs. remote `APP_URL` with zero IPC) and remains untouched and isolated.

---

## 2. Decisions

| Layer | Technology / Choice | Rationale |
| :--- | :--- | :--- |
| **Directory & Crate Layout** | Single unified Tauri v2 project at **`apps/native/`** (breaking `v0.x` rename from `apps/desktop/`, no compatibility shim) | Shares navigation policy, identity validation, deep-link parsing, and license tooling across desktop and mobile in one crate. Desktop-only plugins (`tauri-plugin-single-instance`, menu bar) are isolated behind `#[cfg(desktop)]` in `src/desktop.rs`. |
| **Native Projects in Git** | Commit **`apps/native/src-tauri/gen/android/`** and **`apps/native/src-tauri/gen/apple/`** | Keeps security-critical native edits directly reviewable in PR diffs and eliminates drift from regenerating projects on CI. Generated build outputs and signing material stay gitignored and filtered by `IGNORED_ANDROID_PROJECT_PATHS` / `IGNORED_APPLE_PROJECT_PATHS` in `scripts/scaffold.ts`. |
| **Platform Pruning (CLI)** | `scaffold.ts`: `--platforms <all\|desktop\|mobile>`; `init.ts`: `--native <all\|desktop\|mobile\|none>` | Gives desktop-only teams a clean tree (prunes `gen/android/`, `gen/apple/`, and `native-mobile-ci.yml`) and web-only teams `--native=none`. `desktop-local` rejects both flags. |
| **OAuth & Deep-Link Bridge** | Custom URL scheme (`<scheme>://auth/callback/<provider>?...`) + OS browser (`tauri-plugin-opener`) + explicit confirmation handoff page (`arat-native.`) | Avoids embedded WebView `disallowed_useragent` blocks and shares OS Passkey/SSO sessions across desktop and mobile.[^rfc-8252][^tauri-v2-deep-link] Unified `apps/web` bridge naming (`native-auth.ts`, `NATIVE_DEEP_LINK_SCHEME`, `arat-native.`). Optional **App Links** / **Universal Links** hardening is documented for higher threat models. |
| **Minimum OS Policy** | **Android:** `minSdk = 34` (Android 14) / `targetSdk = 36` (Android 16); **iOS:** `minimumSystemVersion = "26.0"` (dropping iOS 18 and earlier) | Prioritizes security-patched OS baselines while aligning Android `targetSdk` with Google Play requirements (API 37 `ACCESS_LOCAL_NETWORK` evaluated separately).[^google-play-target-api] iOS `26.0` gives an N-1 baseline (`27.0` optional for strict latest-only). Reviewed annually; enforced by Rust unit tests. |
| **Mobile Runtime Safeguards** | `#[cfg(mobile)]` background-thread `open_in_os_browser`, `DeepLinkGate` cold-start buffering, Android `CookieManager.flush()` + edge-to-edge insets + `android:allowBackup="false"`, iOS 26 `UIScene` `URLContexts` forwarding | Fixes real emulator/simulator bugs found during verification: ANR from synchronous opener calls inside `on_navigation`, initial `APP_URL` load overwriting cold-start deep links, lost session cookies on force-stop, WebView cookie backup exposure, and `tao` 0.37 dropping cold-start deep links on iOS 26+. |
| **Third-Party Licenses (Zero IPC)** | Single superset `src-tauri/about.toml` (10 desktop + Android + iOS targets) -> `public/licenses.html` + `public/licenses.css` + static `public/licenses-viewer.html` opened via **`<scheme>://licenses`** | Keeps loaded remote pages completely free of Tauri IPC while allowing mobile users to view Rust notices offline via an iframe wrapper with a **← Back to App** link (`/back-to-app`) and `target="_top"` crate links. Explicitly documents that `cargo-about` covers **Rust crates only** (not AndroidX/Material/Kotlin or iOS/Swift/CocoaPods libraries). |
| **Full `--name=<slug>` Mobile Renaming** | `scripts/init.ts` rewrites Android (`-` -> `_` package/namespace/`applicationId`, Kotlin & `buildSrc` directory moves, manifest/strings/themes), Apple/iOS (`project.yml`, `Podfile`, `Sources/<pkg>/`, `<pkg>_iOS/`, entitlements, `.xcodeproj`, `project.pbxproj`, `.xcscheme`, `Info.plist`), and `native-mobile-ci.yml` | Ensures `CI=true tauri ios build` and `tauri android build` succeed on renamed scaffolded projects with zero diff in `gen/`. Single-pass package-name replacement prevents double expansion for slugs ending in `agent-ready-app`. |
| **Mobile CI & Caveat** | `.github/workflows/native-mobile-ci.yml` (Android `aarch64` debug APK + unsigned iOS Simulator `aarch64-sim` debug app, both asserting clean `git diff` on `gen/`) | Verifies native compilation and committed project sync on every native change. Because `native-desktop-ci.yml` currently owns `cargo fmt --check`, `cargo test`, and `cargo about`, mobile-only repos (`--platforms=mobile` / `--native=mobile`) must run those checks locally or add a Rust check job to `native-mobile-ci.yml`. |
| **Store Distribution Guidance** | Document App Store Review Guideline 4.2 (Minimum Functionality) and the `tauri android dev` / `tauri ios dev` `://licenses` caveat | Alerts downstream adopters that thin WebView wrappers require genuine native value for App Store approval,[^apple-guideline-4-2] and that the license viewer has to be checked in a built app. |

---

## 3. Alternatives Considered

### 3.1 Separate `apps/desktop/` and `apps/mobile/` Directories
- **Why rejected:** Duplicates Rust navigation policies, OAuth handoff/state validation, identity checks, capabilities, and license workflows across two crates, creating security drift between desktop and mobile.

### 3.2 Generating `gen/android/` and `gen/apple/` on Demand (Gitignored)
- **Why rejected:** Forces every platform customization (edge-to-edge insets, `CookieManager.flush()`, `android:allowBackup="false"`, iOS 26 `UIScene` deep-link forwarding) to be scripted or patched during CI/build instead of being directly reviewed in Git diffs.

### 3.3 Custom Tauri IPC Command for Mobile License Viewing
- **Why rejected:** Exposing a custom IPC command breaks the zero-IPC trust boundary for remote `APP_URL` pages. A static bundled `licenses-viewer.html` navigated via `<scheme>://licenses` preserves strict isolation.

---

## 4. Consequences & Verification Status

- **Positive:**
  - Single source of truth for Rust security boundaries, deep-link routing, and `apps/web` native auth bridging (`native-auth.ts`).
  - The template app was run on an Android emulator (API 37 / WebView 145 / `arm64`: identity provider hand-off, warm and cold-start deep links, cookie persistence, edge-to-edge insets, license viewer links) and on an iOS Simulator (iPhone 18 Pro / iOS 27.3 / Xcode 27.3: identity provider hand-off, warm and cold-start deep links, license viewer).
  - Renamed projects build with no diff in `gen/` (iOS: `--name=my-desk` and `--name=my-agent-ready-app`; Android: `--name=my-desk`). They were built only, not launched.
  - Clean desktop-only, mobile-only, and web-only outputs via `scaffold.ts` and `init.ts`, with Rust consistency tests adapting automatically to renamed or pruned `gen/` trees.
- **Known Limitations / Follow-Ups:**
  - The iOS CI job has not passed yet: no hosted arm64 macOS runner has been assigned to it, so the iOS build is verified only locally ([Issue #405](https://github.com/theta-mynd/agent-ready-app-template/issues/405)).
  - Not verified yet: a completed sign-in with a real identity provider on mobile, physical devices, Android 14–16, and release (minified) mobile builds.
  - Three remaining `"Agent Ready App"` display-name strings (`src-tauri/src/lib.rs`, `public/index.html`, `capabilities/default.json`) are tracked in [Issue #408](https://github.com/theta-mynd/agent-ready-app-template/issues/408).
  - The navigation policy only covers what each WebView reports. Cross-origin `http(s)` frames load on Windows and Android, and on Android a cross-origin form `POST` also loads in the window. These pages get no IPC access.
  - `tauri ios build` does not pass `APP_URL` from the shell to the Rust build; `apps/native/README.md` documents the `.cargo/config.toml` setting that works on both mobile platforms.
  - `cargo-about` covers Rust crates only; downstream teams distributing store binaries should add Gradle/iOS notice generation for native platform libraries.
  - Under `tauri android dev` and `tauri ios dev`, `<scheme>://licenses` resolves against `devUrl` instead of the bundled `public/licenses-viewer.html` (built apps are not affected).

[^tauri-v2-mobile]: Tauri v2 Desktop & Mobile Development Guide — https://v2.tauri.app/develop/
[^tauri-v2-deep-link]: Tauri v2 Deep Link Plugin Documentation — https://v2.tauri.app/plugin/deep-link/
[^rfc-8252]: RFC 8252: OAuth 2.0 for Native Apps — https://datatracker.ietf.org/doc/html/rfc8252
[^apple-guideline-4-2]: App Store Review Guidelines — 4.2 Minimum Functionality — https://developer.apple.com/app-store/review/guidelines/#minimum-functionality
[^google-play-target-api]: Google Play Target API Level Requirements — https://developer.android.com/google/play/requirements/target-sdk
[^issue-253]: Issue #253: feat(mobile): add apps/mobile, a Tauri v2 shell for iOS and Android that wraps apps/web (the mobile counterpart of apps/desktop) — https://github.com/theta-mynd/agent-ready-app-template/issues/253
