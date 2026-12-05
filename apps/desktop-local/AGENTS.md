# apps/desktop-local — Agent & Contributor Guidelines

This file defines app-scoped UI/UX, Tauri IPC, Rust backend, security, and verification rules for `apps/desktop-local/`. It lives inside the app directory so that projects derived from this template keep these conventions without needing the template repository's root docs.

---

## 1. UI, UX & Loading-State Conventions

### Async & Mutating Action Buttons (Required)

- **Show a spinner on every in-page async action:** Every button that invokes a mutating IPC command, native file dialog, authentication operation, or external API request and stays on the screen (create, save/update, toggle, delete, Export/Import JSON, password update, sign-in, first-time setup, list refresh) MUST show a spinner while pending and guard against duplicate clicks. Use `shadcn-svelte`'s `<Spinner />` (`#lib/components/ui/spinner/index.js`) in new code; the sign-in / first-time setup screen (`src/routes/login/+page.svelte`) predates it and renders the equivalent `LoaderCircleIcon` with `animate-spin`. Sign-out navigates to `/login` right away and shows none.
- **Prevent button width jitter (`stableSubmitLabel`):** For labeled buttons whose text switches while pending (e.g., `Add task` -> `Adding…`, `Save` -> `Saving…`, `Export JSON` -> `Exporting…`), overlay the idle and pending labels inside the same CSS grid cell (`inline-grid place-items-center` with `col-start-1 row-start-1` and `invisible` toggling — see `stableSubmitLabel` in `src/routes/(app)/todos/+page.svelte`) so button width never jumps.
- **Per-row pending tracking on lists:** Track row actions in a map (`pendingActions = $state<Record<string, ...>>({})`) and always clear the key in `finally` so only the active row's button spins while conflicting actions on that row stay disabled.
- **Guard filterable async lists against stale responses:** When a screen reloads on filter/tab switches, track a monotonic sequence counter (`loadSeq`) and ignore out-of-order responses.
- **Destructive & icon-only buttons:** Style destructive row/icon actions with `text-destructive hover:text-destructive` and provide localized `aria-label` attributes on every icon-only button.

### Components, Accessibility, i18n & CSP-Safe Theming

- **Use `shadcn-svelte` primitives and semantic HTML:** Prefer components under `src/lib/components/ui/` (`Button`, `Input`, `NativeSelect`, `Alert`, `Card`, `Badge`, `Spinner`, etc.) and semantic HTML elements (`<fieldset>`, `<form>`, `aria-pressed`, `aria-label` — Biome's `useSemanticElements` rule is enforced).
- **Follow bundled Svelte skills:** Consult the local skills under `.agents/skills/` (`shadcn-svelte`, `svelte-code-writer`, `svelte-core-bestpractices`; mirrored for Claude Code under `.claude/skills/`).
- **Paraglide i18n (EN & JA):** Never hardcode user-visible strings in `.svelte` files. Add matching keys to both `messages/en.json` and `messages/ja.json` and render them via `m.<key>()` from `#lib/paraglide/messages.js`.
- **Strict-CSP `mode-watcher` theming:** Keep `<ModeWatcher disableHeadScriptInjection={true} />` paired with the external `static/theme-init.js` script. Never introduce runtime-injected inline `<script>` tags — production Tauri bundles enforce `script-src 'self'` without `'unsafe-inline'`.

---

## 2. Single IPC Client Boundary & Command Synchronization

- **Single IPC entry point (`src/lib/ipc/client.ts`):** Only `src/lib/ipc/client.ts` may import `@tauri-apps/api/core` (`invoke`), mechanically enforced by Biome's `noRestrictedImports` rule. Routes and components must call typed methods on `ipcClient` so `bun run dev:web`, Vitest, and headless Playwright E2E continue working offline against `MockDesktopLocalClient`.
- **No direct WebView `fetch()` to external APIs:** Route any external or intranet HTTP calls through async Rust commands behind a swappable Rust client trait, keeping `src-tauri/tauri.conf.json` `connect-src` restricted to `'self' ipc: http://ipc.localhost https://ipc.localhost`.
- **4-way IPC command sync (enforced by `cargo test`):** Whenever adding, renaming, or removing a Tauri command, update all four locations together:
  1. `src-tauri/src/commands.rs` (`#[tauri::command]`) and `src-tauri/src/lib.rs` (`generate_handler!`)
  2. `src-tauri/src/ipc_commands.rs` (`APP_COMMANDS`)
  3. `src-tauri/capabilities/default.json` (`allow-<command>` scoped to `windows: ["main"]`)
  4. `src/lib/ipc/client.ts` plus `src/lib/ipc/types.ts`, `src/lib/ipc/mock-store.ts`, `tests/contracts/ipc-fixtures.json`, `tests/ipc-contracts.test.ts`, and `src-tauri/src/dto.rs` round-trip tests
- **Mock screens stay out of production builds and the native Tauri shell:** `ENABLE_MOCK_SCREENS=true` (fixture states via `?state=`, the `/mock` index, `bun run test:mock`) works only in a plain browser running against the Vite dev server (`mockEnabled()` disables them in the Tauri runtime, and `vite build` compiles `__MOCK_SCREENS__` to `false`). Use fixtures (`src/lib/mock/*.ts`) only through the guarded call in a `+page.ts` load, `(__MOCK_SCREENS__ ? mockState(states, event) : undefined) ?? (await withAuthRedirect(() => loadFromBackend()))`, so the bundler can drop them, and keep `bun run check:web-bundle` passing (see "Mock Screens" in `README.md`).

---

## 3. Rust Backend, Threading & Security Guardrails

- **Async commands & lock discipline:** Make Argon2id auth, native file dialogs (`tauri-plugin-dialog`), and external HTTP commands `async`. Offload CPU-heavy or blocking file/DB work via `tauri::async_runtime::spawn_blocking`, and **never** hold a SQLite `Mutex` guard across `.await`.
- **Never call blocking dialogs on the main thread:** In `src-tauri/src/lib.rs` (`setup` and window callbacks), never call `tauri-plugin-dialog`'s `blocking_*` APIs (they deadlock GTK on Linux); use the callback APIs instead.
- **Server-side auth & release seed exclusion:** Always authenticate commands via `services.auth.require_user()?` in Rust rather than trusting client-supplied user IDs. Keep development test-account seeding strictly inside `#[cfg(debug_assertions)]` (`dev_seed.rs`), and never distribute `tauri build --debug` bundles.
- **Least-privilege capabilities:** Never grant `fs:`, `dialog:`, `opener:`, `shell:`, or `http:` plugin permissions to the WebView in `src-tauri/capabilities/`.
- **Persistence & migrations:** Keep storage behind Repository traits (`src-tauri/src/repo.rs`), keep release (`app.db`) and debug (`dev/app.db`) SQLite databases isolated, and name new migrations `src-tauri/migrations/YYYYMMDDNNNN_<slug>.sql`.
- **Licenses & release identity:** Regenerate `src-tauri/resources/licenses.html` via `bun run licenses:generate:rust` whenever Rust dependencies change in `Cargo.toml` / `Cargo.lock`. Replace the template placeholder `com.example.*` bundle identifier in `src-tauri/tauri.conf.json` before release builds.

---

## 4. Verification Commands

Run these inside `apps/desktop-local/` before opening or updating a PR (on a new machine, install Playwright Chromium once with `bunx playwright install chromium`, adding `--with-deps` on Linux if OS libraries are missing):

```bash
bun run lint               # Biome lint & format check (use `bun run format` to autofix)
bun run --bun check        # Paraglide compile + client licenses + svelte-kit sync + svelte-check
bun run test:unit          # Vitest mock-store & Rust<->TS IPC contract fixture tests
bun run --bun build:web    # Static SPA build + bundled licenses.txt
bun run check:web-bundle   # Verify production bundle contains zero mock/dev-seed/mock-screen strings & safe index.html
bun run test:e2e           # Offline Playwright E2E (override DESKTOP_LOCAL_E2E_PORT for parallel checkouts; fails fast if the port is in use unless E2E_REUSE_SERVER=true)
bun run test:mock          # Mock-screen E2E & screenshots (override DESKTOP_LOCAL_E2E_MOCK_PORT for parallel checkouts; fails fast if the port is in use unless E2E_REUSE_SERVER=true)
bun run check:rust         # cargo fmt --check + clippy -D warnings + cargo test --all-targets
bun run licenses:check     # Verify src-tauri/resources/licenses.html matches Cargo.lock
bun run check:release-seed # Verify placeholder guard & zero dev_seed literals in release binary
```

Optional coverage (no thresholds): `bun run test:coverage` runs the Vitest suite with `@vitest/coverage-v8` for `src/**/*.{ts,js}` and writes `test-reports/coverage/coverage-summary.json` (including per-file branch coverage), `coverage-final.json`, and `test-reports/coverage/lcov.info` alongside `test-reports/unit.json`. For `.svelte` screen branch coverage in the same `test-reports/coverage/` directory and format, run `bun run test:coverage:screens` (pass `-- --suite=e2e` or `-- --suite=mock` for a single suite, or `bun run test:coverage && bun run test:coverage:screens -- --merge` to combine unit and screen coverage; override `DESKTOP_LOCAL_E2E_PORT` / `DESKTOP_LOCAL_E2E_MOCK_PORT` for parallel checkouts). Import `{ expect, test }` from `./fixtures` in new `e2e/*.spec.ts` files so screen coverage collects them automatically. For optional Rust coverage via `cargo-llvm-cov` (stable line/region/function reports and opt-in dated-nightly `--branch` reports), see `README.md`.

Optional Rust test report: `bun run test:rust:report` runs `cargo nextest run --profile ci` inside `src-tauri/` (configured in `src-tauri/.config/nextest.toml` with `report-skipped = "ignored"`), clears stale reports before running, and writes JUnit XML to `test-reports/rust.xml` (`bun run check:rust` and `cargo test` continue working without `cargo-nextest`; `cargo-nextest` does not run doctests — run `cargo test --manifest-path src-tauri/Cargo.toml --doc` separately when needed).
