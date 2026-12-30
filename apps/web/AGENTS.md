# apps/web — Agent & Contributor Guidelines

This file defines app-scoped UI/UX, SvelteKit, security, and verification rules for `apps/web/`. It is copied verbatim into downstream repositories by `bun run scaffold` so coding agents retain these conventions without needing the template repository's root docs.

---

## 1. UI, UX & Loading-State Conventions

### Async & Mutating Action Buttons (Required)

- **Show a spinner on every in-page async action:** Every button that runs an async action without leaving the page — a `use:enhance` form or a client-side call (create, save/update, toggle, delete, tenant switch, sign-in, passkey delete) — MUST show a spinner while pending and disable duplicate submissions. Use `shadcn-svelte`'s `<Spinner />` (`#lib/components/ui/spinner/index.js`) in new code; the sign-in form (`src/routes/login/login-form.svelte`) predates it and renders the equivalent `LoaderCircleIcon` with `animate-spin`. Plain `method="POST"` forms that navigate away (sign-out, the passkey enroll/authorize redirects) need no spinner.
- **Prevent button width jitter (`stableSubmitLabel`):** For labeled buttons whose text switches while pending (e.g., `Add task` -> `Adding…`, `Save` -> `Saving…`), overlay the idle and pending labels inside the same CSS grid cell (`inline-grid place-items-center` with `col-start-1 row-start-1` and `invisible` toggling — see `stableSubmitLabel` in `src/routes/(app)/todos/+page.svelte`) so buttons never resize when clicked.
- **Per-row pending tracking on lists:** Track row actions in a map (`pendingActions = $state<Record<string, 'toggle' | 'update' | 'delete'>>({})`) so only the active row's button spins while conflicting actions on that row stay disabled.
- **Reliable cleanup with `use:enhance`:** Use SvelteKit progressive enhancement (`use:enhance` with `SubmitFunction`) and clear pending flags inside `try { ... } finally { ... }` so failed or cancelled submissions never leave a button stuck spinning. In a screen that keeps something in the query of its URL, such as a page number or a filter, call `update({ navigate: false })`. Otherwise `update` moves to the URL of the action, and the query is gone.
- **Forms that edit stored values:** Call `update({ navigate: false, reset: false })`. Without `reset: false`, a success resets the fields that the user did not change (to empty, off, or the first option, when the screen was opened by a link in the app), and the next save stores those values. After a refusal, do not refresh such a form (no `refreshAll: true`): a hidden version would become the new one, and the next click would overwrite what someone else has saved. If `load` no longer finds the row, its error page would replace the message and the input. Show the message with a link that opens the screen again (`data-sveltekit-reload`). `/todos` and `/settings/members` do refresh after a refusal, because their forms send no version.
- **Destructive & icon-only buttons:** Style destructive row/icon actions with `text-destructive hover:text-destructive` and provide localized `aria-label` attributes on every icon-only button.

### Components, Accessibility, i18n & Theming

- **Use `shadcn-svelte` primitives and semantic HTML:** Prefer existing components under `src/lib/components/ui/` (`Button`, `Input`, `NativeSelect`, `Alert`, `Card`, `Badge`, `Spinner`, etc.) and semantic HTML elements (`<fieldset>`, `<form>`, `aria-pressed`, `aria-label` — Biome's `useSemanticElements` rule is enforced).
- **Follow bundled Svelte skills:** Consult the local skills under `.agents/skills/` (`shadcn-svelte`, `svelte-code-writer`, `svelte-core-bestpractices`; mirrored for Claude Code under `.claude/skills/`) before building non-trivial Svelte 5 runes or UI patterns.
- **Paraglide i18n (EN & JA):** Never hardcode user-visible strings in `.svelte` files. Add matching keys to both `messages/en.json` and `messages/ja.json` and render them via `m.<key>()` from `#lib/paraglide/messages.js`.
- **Light / Dark / System theming:** Use Tailwind semantic color tokens (`bg-background`, `text-muted-foreground`, `border-border`, `text-destructive`, etc.) so all views work cleanly under `mode-watcher`.

---

## 2. SvelteKit Routing & Server Boundaries

- **Prefer `load()` and form `actions`:** Use `+page.server.ts` / `+layout.server.ts` `load()` functions and form `actions` as the default for data loading and mutations. Do NOT add custom `+server.ts` API endpoints except for health checks (`/api/health`), auth handlers (`/api/auth/*`), webhooks, or asynchronous/background jobs.
- **Single backend boundary (`src/lib/server/backend.ts`):** Keep template-shared datastore and internal RPC implementations behind `src/lib/server/backend.ts` (and domain facades like `src/lib/server/todos-repo.ts`). New Standard-only features may live in their own repository file (`src/lib/server/<feature>-repo.ts`) using `tenantClients(event)` (`src/lib/server/tenant-clients.ts`) instead of expanding `BackendAdapter`. Routes must not import provider-specific clients directly.
- **Server-side authorization:** Always derive the acting user and active tenant from server-side session state (`locals`) — never trust client-submitted user or tenant IDs.
- **Active tenant in new screens (Standard architecture):** Use `tenantClients(event)` from `src/lib/server/tenant-clients.ts` to obtain tenant-scoped Connect RPC clients for a new Standard screen:
  - In `load`: call `const api = await tenantClients(event);` (outside `try`, since it can redirect). It reads `event.parent()`, so the screen and the app shell stay on the same tenant after another tab switches it without issuing a second `ListTenants` RPC.
  - In form `actions` (and `+server.ts` routes): call `const api = await tenantClients(event, form.get('tenantId'));` (or pass the tenant ID from the query/header in `+server.ts`). Give every form that changes tenant data `<input type="hidden" name="tenantId" value={data.activeTenant?.id ?? ''} />`. The server uses it only to refuse a change from an outdated tab, never to select the tenant. When `tenantClients` returns `null`, change nothing, preserve the user's input, and return `fail(409, { ..., message: m.tenant_err_active_changed() })`.
  - Include `api.tenantId` with the operation name when logging a failed RPC call. Do not pass the active-tenant cookie or `null` to `createApiClients`: the cookie can name a tenant that the user has left, and with `null` the API picks a tenant by itself.
  - Template-shared operations that must support both Light and Standard variants (`/todos`, tenant shell, members) stay in `standardBackend` (`src/lib/server/standard/index.ts`), which uses `resolveActiveTenantContext` for a read and `resolveMutationTenantId` for a change. Call `await parent()` in the `load` of such a screen, as `/todos` does: it then runs again whenever the app shell does, and both show the same tenant after another tab has switched it.

---

## 3. Security Guardrails

- **Production auth/mock flags:** Keep `ENABLE_E2E_PASSWORD_AUTH="false"` and `ENABLE_MOCK_SCREENS="false"` in production (`ENABLE_MOCK_SCREENS=true` is rejected at startup unless `APP_STAGE` is `local`, `dev`, or `test`).
- **Hardened Better Auth defaults:** Keep implicit account linking disabled (`disableImplicitLinking: true`) and provider ID-token sign-in disabled (`disableIdTokenSignIn: true`).
- **No committed secrets:** Never commit `.env` (other than `.env.example`), private keys, or cloud credential files.

---

## 4. Verification Commands

Run these inside `apps/web/` before opening or updating a PR (on a new machine, install Playwright Chromium once with `bunx playwright install chromium`, adding `--with-deps` on Linux if OS libraries are missing):

```bash
bun run lint        # Biome lint & format check (use `bun run format` to autofix)
bun run --bun check # Paraglide compile + client licenses + svelte-kit sync + svelte-check
bun run test:unit   # Vitest unit tests
bun run --bun build # Production build (test:e2e and test:mock also rebuild ./build automatically when missing or stale; skip with --no-build or E2E_SKIP_BUILD=true)
bun run test:e2e    # Playwright E2E (override E2E_PORT for parallel checkouts; fails fast if the port is in use unless E2E_REUSE_SERVER=true)
bun run test:e2e:standard # Full-stack Standard E2E (PostgreSQL + Rust API + BFF; Standard variant only)
bun run test:mock   # Mock-screen E2E (override E2E_MOCK_PORT for parallel checkouts; fails fast if the port is in use unless E2E_REUSE_SERVER=true)
```

Optional coverage (no thresholds): `bun run test:coverage` runs the Vitest suite with `@vitest/coverage-v8` for `src/**/*.{ts,js}` (plus `lambda/**` when present) and writes `test-reports/coverage/coverage-summary.json` (including per-file branch coverage), `coverage-final.json`, and `test-reports/coverage/lcov.info` alongside `test-reports/unit.json`. For `.svelte` screen branch coverage in the same `test-reports/coverage/` directory and format, run `bun run test:coverage:screens` (pass `-- --suite=e2e` or `-- --suite=mock` for a single suite, or `bun run test:coverage && bun run test:coverage:screens -- --merge` to combine unit and screen coverage; override `E2E_PORT` / `E2E_MOCK_PORT` for parallel checkouts). Import `{ expect, test }` from `./fixtures` in new `e2e/*.spec.ts` files so screen coverage collects them automatically.
