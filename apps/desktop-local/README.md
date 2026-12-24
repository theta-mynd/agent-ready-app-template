# apps/desktop-local

Cloud-free, single-binary **Tauri v2 + SvelteKit static SPA + bundled SQLite** standalone desktop application.

## Overview

- **Single Native Binary:** Compiles the Svelte 5 + SvelteKit 3 (`@sveltejs/adapter-static`) frontend into `build/` and embeds it directly into the Tauri v2 binary with bundled SQLite (`rusqlite` `bundled` feature) — zero cloud infrastructure, zero sidecar processes, and zero localhost HTTP ports in production.
- **Swappable Rust Repository Layer:** Persistence is hidden behind `UserRepository` / `TodoRepository` traits (`src-tauri/src/repo.rs`), with `SqliteStore` (`src-tauri/src/db.rs`) as the default implementation storing release data at `app_local_data_dir()/app.db` (`%LOCALAPPDATA%` on Windows, keeping WAL-mode SQLite off roaming profiles) and debug data separately at `app_local_data_dir()/dev/app.db` so debug dev-seeding never writes into a release database. Downstream enterprise apps can swap SQLite for a local or intranet RDB without changing Tauri commands or UI code.
- **Local Authentication (Argon2id):** Passwords are hashed with Argon2id (`Version::V0x13`, `Params::DEFAULT`, PHC string format) and sessions live exclusively in Rust memory (`AuthState`) with per-process failed-login throttling.
  - **Debug builds (`bun run dev`):** Conditionally compiled `dev_seed` (`#[cfg(debug_assertions)]`) auto-seeds a test account (`demo@example.com` / `demo-local-password`, overridable via `DESKTOP_LOCAL_DEV_EMAIL` / `DESKTOP_LOCAL_DEV_PASSWORD`) when `users` is empty.
  - **Release builds (`bun run build`):** The `dev_seed` module is completely excluded from compilation. When `users` is empty, the app presents a **First-Time Setup** screen so the user creates their own password. Never distribute `tauri build --debug` bundles.
- **Native File Dialogs (JSON Export/Import):** `export_todos_json` and `import_todos_json` run asynchronously via `tauri-plugin-dialog` inside Rust commands with `1 MiB` bounded streaming reads (`Read::take`), schema/length validation, and append-only transactional inserts — zero `tauri-plugin-fs` permissions are granted to the WebView.
- **External REST API CRUD Sample (`/pets`):** Demonstrates calling an external or intranet REST API (default: a local Swagger Petstore v3 server, `http://127.0.0.1:18080/api/v3`) strictly from async Rust `reqwest` (`rustls-tls-native-roots`) commands behind a swappable `PetApiClient` trait (`src-tauri/src/petstore.rs`), requiring local login (`AuthState`), enforcing `10s` per-request timeout / `1 MiB` response cap / no redirects / 30-item list cap, and keeping `tauri.conf.json` CSP `connect-src` completely free of external origins. Override the base URL via `DESKTOP_LOCAL_PETSTORE_API_URL` (`https://` or loopback `http://` only in release builds). All automated Rust, Vitest, and Playwright tests run 100% offline against local loopback stubs and the in-memory mock transport.
  - **Updates keep fields the screen does not edit:** `PUT /pet` replaces the whole record, so `update_pet` reads the stored pet first (`GET /pet/{petId}`) and changes only `name` and `status`; `category`, `photoUrls`, `tags`, and any other field are sent back as received (a missing or non-array `photoUrls`, which the schema requires, becomes `[]`). An update is therefore two requests, and a change made by another client between them can be overwritten.
  - **Proxies:** `reqwest` follows `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` (and `NO_PROXY`). A loopback base URL is always contacted directly.
  - **Local API server (Docker):** `bun run petstore:up` builds and starts the Petstore server from `compose.yaml` (`docker/petstore/Dockerfile`) on `127.0.0.1:18080` (`bun run petstore:down` stops it). Only the `/pets` screen needs it; without it the screen shows an error banner with **Retry** and the rest of the app is unaffected. Both base images are pinned by digest and the container runs natively on `linux/amd64` and `linux/arm64` (including Apple Silicon) as a non-root user; data is in memory and resets on restart. Change the host port with `DESKTOP_LOCAL_PETSTORE_PORT` together with `DESKTOP_LOCAL_PETSTORE_API_URL`.
  - **Public sandbox (opt-in):** set `DESKTOP_LOCAL_PETSTORE_API_URL=https://petstore3.swagger.io/api/v3` to exercise a real HTTPS endpoint. The sandbox is shared with other users (their data appears in the list, and writes affect theirs) and is not always available, so it is not the default.
- **Headless Agent & Browser Testability:** `src/lib/ipc/client.ts` is the only module permitted to import `@tauri-apps/api/core` (enforced by Biome's `noRestrictedImports` rule) and automatically falls back to an in-memory mock transport during `bun run dev:web`, Vitest, and Playwright E2E runs.

## Local Development

```bash
cd apps/desktop-local
bun install

# Launch the full Tauri desktop app (Vite + native WebView, default port 5174):
bun run dev

# Optional: start the local API server used by the `/pets` sample (needs Docker):
bun run petstore:up

# Or exercise the UI in a plain browser with the in-memory mock IPC transport:
bun run dev:web
```

### Parallel Checkouts / Worktrees

Copy `.env.example` to `.env` (read automatically by `bun run dev`, `bun run dev:web`, `bun run test:e2e`, and `bun run test:mock`; shell environment variables always take precedence) or pass environment variables inline to avoid colliding with `apps/web` (port `5173`) or another `apps/desktop-local` checkout:

```bash
DESKTOP_LOCAL_DEV_PORT=5175 DESKTOP_LOCAL_DATA_DIR=./.local-dev-data bun run dev
```

- `DESKTOP_LOCAL_DEV_PORT` is forwarded to **both** Vite (`strictPort: true`) and Tauri's `devUrl`.
- `DESKTOP_LOCAL_E2E_PORT` (default `4175`) and `DESKTOP_LOCAL_E2E_MOCK_PORT` (default `4176`) move the dev servers that `bun run test:e2e` and `bun run test:mock` start; both fail fast when the port is already in use instead of silently reusing another server (opt in explicitly with `E2E_REUSE_SERVER=true` outside CI/coverage).
- Setting `DESKTOP_LOCAL_DATA_DIR` in a debug build isolates `app.db` and skips `tauri-plugin-single-instance` so multiple worktrees can run concurrently (both overrides are compiled out of release builds).

## Adding an IPC Command

A command reaches the WebView only when it is listed in all of the following. `cargo test`
fails when the command names in steps 1–4 disagree (`ipc_command_lists_stay_in_sync` for
`generate_handler!`, `APP_COMMANDS` and `client.ts`; the capability test for `default.json`).
The types and the mock in step 4 are not covered by those tests.

1. `src-tauri/src/commands.rs` — the `#[tauri::command]` function, and its entry in `generate_handler!` in `src-tauri/src/lib.rs`.
2. `src-tauri/src/ipc_commands.rs` — the name in `APP_COMMANDS`. `build.rs` generates the `allow-<command>` permission from it (`src-tauri/permissions/autogenerated/`, not tracked).
3. `src-tauri/capabilities/default.json` — the `allow-<command>` permission for the `main` window.
4. `src/lib/ipc/client.ts` (plus `types.ts` and `mock-store.ts`) — the typed client method; it is the only place that calls `invoke`.

A command that is registered but missing from step 2 or 3 passes the mock-based browser tests and is rejected by the ACL only in the native app.

## Mock Screens (Screen-State Previews)

Behind the development-only flag `ENABLE_MOCK_SCREENS=true`, every screen can be opened in each of its UI states (empty, filled, validation error, …) from fixture data, listed on one index page, and captured as screenshots at the main window's default and minimum size. The same page later serves real data without being rewritten. The flag takes effect only in a plain browser running against the Vite dev server (`bun run dev:web`, `bun run test:mock`), next to the in-memory mock IPC transport; the native Tauri shell (`bun run dev`) and production builds never serve mock screens (see "Production guard" below).

| Where                                  | What                                                                                                                                                                 |
| :------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/lib/mock.ts`                      | `mockState(states, event)`: the fixture state named by `?state=<id>` (the first state when absent, not found for an unknown id), or `undefined` when the flag is off |
| `src/lib/ipc/load.ts`                  | `withAuthRedirect(loader)`: runs a `+page.ts` IPC loader and turns `UNAUTHORIZED` into `redirect(307, '/login')`                                                     |
| `src/lib/mock/screens.json`            | The screens and their states (hand-written, or generated by a tool). The template ships none                                                                         |
| `src/lib/mock/<screen>.ts` (suggested) | A screen's fixtures: `export const states: Record<string, Data> = { … }`, in the same order as in `screens.json`. Plain data, without side effects                   |
| `src/routes/(app)/mock/`               | Index page `/mock`: links to every screen × state (not in the sidebar)                                                                                               |
| `e2e/mock-screens.spec.ts`             | `bun run test:mock` captures every screen × state; `bun run test:e2e` checks that mock screens are off                                                               |
| `src/lib/nav.ts`                       | Sidebar items. Add a screen with one line in `buildNav()`                                                                                                            |

A page load is written once, in a universal `+page.ts`, and keeps working after the backend exists:

```ts
// src/routes/(app)/orders/+page.ts
import { ipcClient } from '#lib/ipc/client.js';
import { withAuthRedirect } from '#lib/ipc/load.js';
import { states } from '#lib/mock/orders.js';
import { mockState } from '#lib/mock.js';
import type { PageLoad } from './$types';

async function loadOrders() {
	return { orders: await ipcClient.listOrders() };
}

export const load: PageLoad = async (event) =>
	(__MOCK_SCREENS__ ? mockState(states, event) : undefined) ??
	(await withAuthRedirect(() => loadOrders()));
```

`__MOCK_SCREENS__` is a compile-time constant (`vite.config.ts`). Keep the guard exactly at the call: `vite build` compiles it to `false`, and only then can the bundler drop `mockState` and the fixture import from the production bundle. A bare `mockState(states, event) ?? …` behaves the same in the dev server but ships the fixtures, and `bun run check:web-bundle` fails.

A `+page.ts` load runs before `(app)/+layout.svelte` has checked the session, so on a signed-out start (the first route the app opens, or a page reload in `bun run dev:web`) an authenticated IPC command rejects with `UNAUTHORIZED`. `withAuthRedirect` turns that into `redirect(307, '/login')` (refreshing `authStore` first if it still holds a stale authenticated state) instead of rendering `+error.svelte`. Wrap only the real loader so the `__MOCK_SCREENS__` guard stays at the call site. For detail routes with a `missing` URL in `screens.json`, convert IPC `NOT_FOUND` errors with `isAppError(err, 'NOT_FOUND')` from `#lib/ipc/types.js` into `error(404, err.message)` so SvelteKit renders a 404 page instead of 500.

The sample screens (`/todos`, `/pets`) load in `onMount` instead and do not use `mockState`; list such a screen with `scaffolded: false` to capture it as it is.

`screens.json` lists each screen with `id`, `name`, `path` (the URL to open, with route parameters filled in; it may carry a query such as `/login?mockSetup=1`) and `states` (`id`, `title`; optional `group` shown before the title on the index page, `items` = `data-testid`s that must be visible, `texts` = texts that must be visible). Optional screen fields: `auth` (default `true`: open it signed in; `false`: open it signed out), `scaffolded` (default `true`: the load uses `mockState`; `false` only takes screenshots), `overlay_of` (id of the underlying screen for a dialog or sheet that shares its `path`: per-state checks and screenshots run as usual, while path-level default-state and unknown-state checks run only for the underlying screen; `bun run test:mock` fails unless the id names a screen at the same path that is not an overlay itself and, for a scaffolded overlay, is scaffolded), `items` (`id`, `name`, `kind`, `required`: a required field must carry `required` or `aria-required="true"`, and a required `<select>` needs an empty first option) and `missing` (for screens with route parameters: a URL whose ID does not exist, which must end in the 404 error page with the flag off). Unknown fields are ignored. A state is something the page renders (a load that ends in `error(404)` is not a state; use `missing` for that). State ids end up in URLs and file names, so stick to letters, digits, `-` and `_`.

**Sign-in.** The mocked session lives in memory, so every full page load starts a new one. With the flag on, the in-memory IPC mock therefore starts signed in as the seeded demo user, and a screen opens directly by URL (`/orders?state=empty`). A screen with `auth: false` is opened with `?mockSignedOut=1`, which starts the session signed out; the index page and `bun run test:mock` add it. `?mockSetup=1` (no account yet, First-Time Setup) works as before. With the flag off, the mock starts signed out, as it always did.

```bash
# Browse: start the dev server with the flag and open http://localhost:5174/mock.
# The flag can also be set in .env (ENABLE_MOCK_SCREENS=true); the shell value wins.
ENABLE_MOCK_SCREENS=true bun run dev:web

# Screenshots: test-reports/mock/<state>--<screen>-<width>.png at widths 900 and 1280
bun run test:mock
```

`bun run test:mock` starts its own dev server with the flag on (port `DESKTOP_LOCAL_E2E_MOCK_PORT`, default `4176`, so it can run next to `bun run test:e2e`), clears `test-reports/mock/`, and for every screen × state checks the served state (the `data-mock-state` attribute that the root layout sets on `<html>`; there is no server and so no response header), the state's `items` and `texts`, and required fields before taking the screenshots. The two viewports are the main window's minimum and default inner size (`900×600` and `1280×820`), read from `app.windows[0]` in `src-tauri/tauri.conf.json` or, as in this template, from the window builder in `src-tauri/src/lib.rs`. Screenshots are full-page, so a screen taller than the window gives a taller image. The JSON report goes to `test-reports/mock.json`. With no `screens.json` it only checks that the index page shows its empty message. `bun run test:e2e` runs with the flag off, as in every build: `/mock` ends in the 404 error page, `?state=` is ignored, and each `missing` URL ends in the 404 error page.

**Production guard.** `vite build` (`bun run build:web`, `bun run build`) always compiles `__MOCK_SCREENS__` to `false`, whatever the shell or `.env` says (it prints a warning when the flag is set). At runtime, `mockEnabled()` also checks `!isTauriRuntime()`, so mock screens stay off in the native Tauri dev shell (`bun run dev`) even if `.env` still has `ENABLE_MOCK_SCREENS=true` — the flag only takes effect in a plain browser running against the dev server (`bun run dev:web`, `bun run test:mock`). Behind the constant, `mockState`, the fixtures, the manifest, the `/mock` index, the `data-mock-state` attribute and the signed-in mock session are removed from the bundle; what remains of `/mock` is a load that answers 404. `bun run check:web-bundle` fails when a build contains mock-screen code, which is how a page that calls `mockState` without the guard is caught. It cannot recognize fixture data that a page imports and uses in some other way, so use fixtures only through the guarded call.

## Release Identity Checklist

Before running `bun run build`, replace the template placeholder `identifier` (`com.example.agent-ready-app-local`) in [`src-tauri/tauri.conf.json`](./src-tauri/tauri.conf.json) with a reverse-DNS identifier under a domain you own (for example `com.yourcompany.yourapp-local`). Release builds fail fast at both compile time (`src-tauri/build.rs`) and runtime startup (`src-tauri/src/lib.rs`) while `com.example.*` is configured.

## Verification

Before running `bun run test:e2e` or `bun run test:mock` on a new machine, install the Playwright Chromium browser once inside `apps/desktop-local/` (add `--with-deps` on Linux if OS libraries are missing):

```bash
cd apps/desktop-local
bunx playwright install chromium
```

```bash
cd apps/desktop-local
bun run lint
bun run --bun check
bun run test:unit
bun run --bun build:web
bun run check:web-bundle
bun run test:e2e
bun run test:mock
bun run check:rust
bun run licenses:check
bun run check:release-seed
```

`--bun` runs the `svelte-kit`, `svelte-check`, and `vite` shims under Bun instead of Node.js (matching CI).

Test runs also write machine-readable reports under `test-reports/` (git-ignored): `test:unit` writes the Vitest JSON report to `test-reports/unit.json`, `test:e2e` writes the Playwright JSON report to `test-reports/e2e.json`, and `test:mock` writes `test-reports/mock.json` plus the screenshots under `test-reports/mock/`. For opt-in frontend unit coverage of `src/**/*.{ts,js}` (no thresholds; `test:unit` stays without coverage), run `bun run test:coverage` to write `test-reports/coverage/coverage-summary.json` (including per-file line, statement, function, and branch coverage), `coverage-final.json`, and `test-reports/coverage/lcov.info` alongside `test-reports/unit.json`; the `lcov` reporter also writes a browsable HTML report to `test-reports/coverage/lcov-report/`.

For opt-in `.svelte` screen branch coverage (also without thresholds, written to the same `test-reports/coverage/` directory and format), run `bun run test:coverage:screens`. It runs the Playwright E2E and mock-screen suites against the Vite dev server with Chromium V8 coverage enabled, remaps executed and unvisited `src/**/*.svelte` files (excluding `src/lib/components/ui/**` and generated files) via `ast-v8-to-istanbul`, and leaves production `vite build` output untouched (`bun run check:web-bundle` stays green). Pass `-- --suite=e2e` or `-- --suite=mock` to run only one suite, or run `bun run test:coverage && bun run test:coverage:screens -- --merge` to combine unit and `.svelte` screen coverage in one `test-reports/coverage/` report. E2E specs added to derived projects collect screen coverage automatically when they import `{ expect, test }` from `./fixtures`.

For an opt-in machine-readable Rust JUnit XML report (`test-reports/rust.xml`, git-ignored, configured in [`src-tauri/.config/nextest.toml`](./src-tauri/.config/nextest.toml) with `report-skipped = "ignored"` so `#[ignore]` tests are recorded as `<skipped>`), run `bun run test:rust:report` (requires optional [`cargo-nextest`](https://nexte.st/); `bun run check:rust` and `cargo test` continue working without it). The wrapper clears any previous report before running `cargo nextest run --profile ci` inside `src-tauri/` (so a build failure cannot leave a stale `test-reports/rust.xml` behind) and forwards extra arguments (for example `bun run test:rust:report -- --lib`). `cargo-nextest` does not run doctests; run `cargo test --manifest-path src-tauri/Cargo.toml --doc` separately when doctest verification is needed.

For opt-in Rust coverage of `src-tauri/` (`src-tauri/target/llvm-cov/coverage-summary.json`, git-ignored under `src-tauri/target/`), install optional [`cargo-llvm-cov`](https://github.com/taiki-e/cargo-llvm-cov) and the `llvm-tools` rustup component for the pinned toolchain, then run it inside `src-tauri/` (rustup selects the pinned toolchain from the current directory, not from `--manifest-path`):

```bash
cd apps/desktop-local/src-tauri
mkdir -p target/llvm-cov
cargo llvm-cov --all-targets --json --summary-only --output-path target/llvm-cov/coverage-summary.json
```

For line-level LCOV output next to the summary, follow up with `cargo llvm-cov report --lcov --output-path target/llvm-cov/lcov.info`, which reuses the previous run without rerunning the tests (`--output-path` cannot be passed twice to one command). The pinned stable toolchain (`src-tauri/rust-toolchain.toml`) reports line, region, and function coverage; branch coverage (`--branch` / `-Z coverage-options=branch`) requires a nightly Rust toolchain.

For opt-in **branch coverage** inside `apps/desktop-local/src-tauri/` without changing `src-tauri/rust-toolchain.toml` or `src-tauri/Cargo.lock`, install the tested dated nightly toolchain once (~650 MB) and run `cargo-llvm-cov` with a separate `CARGO_LLVM_COV_TARGET_DIR` (~1.3 GB under git-ignored `target/`) so switching between stable and nightly does not rebuild dependencies:

```bash
# One-time setup
rustup toolchain install nightly-2026-12-01 --profile minimal --component llvm-tools

# Run branch coverage and write non-clobbering JSON + LCOV next to the stable reports
cd apps/desktop-local/src-tauri
mkdir -p target/llvm-cov
CARGO_LLVM_COV_TARGET_DIR=target/llvm-cov-nightly \
  cargo +nightly-2026-12-01 llvm-cov --branch --all-targets --json --summary-only \
    --output-path target/llvm-cov/branch-summary.json
CARGO_LLVM_COV_TARGET_DIR=target/llvm-cov-nightly \
  cargo +nightly-2026-12-01 llvm-cov report --lcov \
    --output-path target/llvm-cov/lcov-branch.info
```

In Windows PowerShell, set `$env:CARGO_LLVM_COV_TARGET_DIR = "target/llvm-cov-nightly"` before running the `cargo` commands and clear it afterwards with `Remove-Item Env:CARGO_LLVM_COV_TARGET_DIR`, so later stable runs keep using their own target directory. `branch-summary.json` populates `branches` and `lcov-branch.info` adds `BRDA:` records while keeping line, function, and region totals identical to the stable run. `cargo-llvm-cov` prints `warning: --branch option is unstable` on each run, `--mcdc` is not supported on this nightly, and LLVM branch coverage counts `if`/`else`, `let ... else`, `while`, `&&`/`||` operands, and `match` guards (`match` arms and `?` early returns are reported as regions rather than branches).

> **Toolchain bumps:** When upgrading [`src-tauri/rust-toolchain.toml`](./src-tauri/rust-toolchain.toml), update it together with `apps/api/rust-toolchain.toml`, `apps/native/src-tauri/rust-toolchain.toml`, `apps/api/Dockerfile`, and the `dtolnay/rust-toolchain` `toolchain:` inputs in `.github/workflows/{desktop-local-ci,native-desktop-ci,rust-api-ci,web-app-ci}.yml`, and re-verify (updating together if needed) the tested opt-in nightly branch-coverage date (`nightly-2026-12-01`) across `apps/api/README.md`, `apps/native/README.md`, and `apps/desktop-local/README.md`.
