# apps/web

Frontend and BFF application supporting both **Light** and **Standard** architectures:

- **Framework:** Svelte 5 + SvelteKit 3 (`@sveltejs/adapter-bun`)
- **UI & Theme:** `shadcn-svelte` (`sidebar-07` Home layout, `login-03` Login layout) with `mode-watcher` (`light` / `dark` / `system`), plus local agent skills in `.agents/skills/` (`shadcn-svelte`, `svelte-code-writer`, `svelte-core-bestpractices`)
- **i18n:** Paraglide JS (`@inlang/paraglide-js`, `en` / `ja`) with cookie-first strategy (`['cookie', 'preferredLanguage', 'baseLocale']`), SSR-safe `paraglideMiddleware` in `src/hooks.server.ts`, message catalogs in `messages/{en,ja}.json`, and language switchers on `/login`, `/unauthorized`, and the user menu
- **Data Loading & Mutations:** Prefer SvelteKit `load()` and form `actions` in `+page.server.ts`; reserve `+server.ts` API routes for health checks (`/api/health`), auth handlers (`/api/auth/*`), async jobs, or external webhooks
- **Auth:** `better-auth` + Google OAuth 2.0 (Stateless encrypted JWE Cookie in Light GCP mode; PostgreSQL `auth` schema DB sessions in Standard mode; env-gated `bun:sqlite :memory:` email/password mode for local/E2E testing, switched to the PostgreSQL `auth` schema only by the opt-in Standard full-stack E2E run)
- **Access Control:** `AUTH_ACCESS_MODE` (`allowlist` | `open`), `ALLOWED_EMAILS`, `ALLOWED_DOMAINS`. In Standard mode, `allowlist` also lets in users with a verified email who are invited to or are members of an organization tenant, so to lock such a user out, remove the membership or invitation as well
- **Container:** Multi-stage `Dockerfile` targeting `oven/bun:1.5.0-distroless` (`USER nonroot`, `PORT=8080`)

## BFF Server Layout (`src/lib/server/`)

Variant-specific server code is cleanly isolated behind `src/lib/server/backend.ts` so routes never import datastore or RPC modules directly, and `bun run init` can remove the unused variant without leaving dead code:

```text
src/lib/server/
├── allowlist.ts           # Core: email/domain allowlist authorization
├── auth.ts                # Core: Better Auth setup (delegates session store to backend.ts)
├── backend.ts             # Core: SINGLE variant entry point (locked to one adapter by bun run init)
├── native-auth.ts         # Core: stateless OS-browser -> native deep-link OAuth callback bridge
├── env.ts                 # Core: typed environment config & production guardrails
├── security-headers.ts    # Core: CSP & HTTP security headers
├── todos-repo.ts          # Core: thin domain facade delegating to backend.ts
├── types.ts               # Core: shared BackendAdapter & domain types
├── tenant-clients.ts      # Standard only: API clients of the tenant a new screen shows (removed with standard/)
├── light/                 # Removed by `bun run init --variant=standard`
│   ├── index.ts           # Light BackendAdapter (cloud-pluggable; GCP today, future AWS Aurora DSQL)
│   └── gcp/
│       └── firestore.ts   # Direct BFF -> Cloud Firestore CRUD
└── standard/              # Removed by `bun run init --variant=light` (along with src/lib/gen/)
    ├── index.ts           # Standard BackendAdapter (cloud-agnostic BFF -> Rust API)
    ├── auth-db.ts         # Dedicated PostgreSQL `auth` schema pool for Better Auth only
    ├── api-client.ts      # Connect RPC client (TenantService, TodoService)
    ├── internal-jwt.ts    # Short-lived HS256 `x-app-user-token` signer/verifier
    └── gcp-id-token.ts    # GCP Cloud Run OIDC ID token helper (cloud-specific IAM plug-in)
```

## Pinned Toolchains

- **Bun:** Pinned in root [`.bun-version`](../../.bun-version) (used by `oven-sh/setup-bun` in CI via `bun-version-file`) and in [`Dockerfile`](./Dockerfile) (`oven/bun:<ver>` and `oven/bun:<ver>-distroless`). Dependabot monitors `Dockerfile` under the `docker` ecosystem, but does not update `.bun-version`; when bumping Bun (or merging a Dependabot Docker PR), update `.bun-version` and all `FROM oven/bun:...` stages in [`Dockerfile`](./Dockerfile) together.
- **Azure Bicep CLI:** Pinned via `az bicep install --version v0.49.2` in `.github/workflows/azure-bicep-ci.yml`, `.github/workflows/deploy-azure-light.yml`, and `.github/workflows/deploy-azure-standard.yml`. Update all three workflows together when upgrading Bicep.

## Local Development

### Light Mode (Default)

```bash
# 1. Start the local Firestore Emulator from repo root
docker compose up -d

# 2. Configure environment variables
cp .env.example .env

# 3. Install dependencies and run the dev server
bun install
bun run --bun dev
```

Stop the container from the repo root with `docker compose down` (keeps any named volume; add `-v` to wipe local data).

#### AWS Light (Local PostgreSQL 18)

When using the AWS Light datastore (`LIGHT_DATASTORE=dsql` with `DATABASE_AUTH=local`), apply the built-in schema migrations (`public.todos`, its index, and `public.__schema_migrations`) to the local PostgreSQL container before starting the dev server or running DB-backed E2E tests:

```bash
# 1. Start local PostgreSQL 18 (local Aurora DSQL substitute) from repo root
docker compose --profile aws-light up -d postgres-dsql

# 2. Configure environment variables (set LIGHT_DATASTORE=dsql, DATABASE_AUTH=local,
#    and DATABASE_URL pointing at the local PostgreSQL container)
cp .env.example .env

# 3. Install dependencies and apply the AWS Light schema migrations
bun install
bun run db:migrate:local

# 4. Run the dev server (or DB-backed E2E tests)
bun run --bun dev
```

Stop the container from the repo root with `docker compose --profile aws-light down` (keeps the named volume; add `-v` to wipe local data).

### Standard Mode

```bash
# 1. Start local PostgreSQL 18 (from repo root)
docker compose --profile standard up -d postgres

# 2. Run migrations & start the Rust API in apps/api/
# (See apps/api/README.md)

# 3. Set ARCHITECTURE_VARIANT=standard, AUTH_DATABASE_URL, API_BASE_URL, and
#    INTERNAL_API_JWT_SECRET in apps/web/.env, then run:
bun install
bun run --bun dev
```

Stop PostgreSQL from the repo root with `docker compose --profile standard down` (keeps the named volume; add `-v` to wipe data and re-run `docker/postgres/initdb.d/*.sql`).

### Running Several Checkouts Side by Side

The default ports collide when two checkouts (for example two Git worktrees) run at the same time. Every port can be changed without editing tracked files:

| What                                         | Default         | How to change                                                                                                                                                     |
| :------------------------------------------- | :-------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Firestore Emulator (host port)               | `8080`          | `FIRESTORE_EMULATOR_PORT` for `docker compose`, and `FIRESTORE_EMULATOR_HOST` in `apps/web/.env`                                                                  |
| Cosmos DB Emulator (Gateway / Explorer)      | `8081` / `1234` | `COSMOS_EMULATOR_PORT` / `COSMOS_EXPLORER_PORT` for `docker compose`, and `AZURE_COSMOS_EMULATOR_ENDPOINT` in `apps/web/.env`                                     |
| PostgreSQL (host port)                       | `5432`          | `POSTGRES_PORT` for `docker compose` and for `cargo test` in `apps/api`, and the port in `AUTH_DATABASE_URL` (`apps/web/.env`) / `DATABASE_URL` (`apps/api/.env`) |
| Rust API                                     | `8080`          | `PORT` in `apps/api/.env`, and `API_BASE_URL` in `apps/web/.env`                                                                                                  |
| Dev server                                   | `5173`          | `bun run --bun dev -- --port <port>`, and `PUBLIC_APP_URL` / `BETTER_AUTH_URL` in `apps/web/.env`                                                                 |
| E2E server (`bun run test:e2e`)              | `4173`          | `E2E_PORT` (shell, or `apps/web/.env`)                                                                                                                            |
| Mock-screen E2E server (`bun run test:mock`) | `4174`          | `E2E_MOCK_PORT` (shell, or `apps/web/.env`)                                                                                                                       |

`docker compose` binds all local service ports to loopback (`127.0.0.1`) by default (set `COMPOSE_HOST_IP`, e.g. `COMPOSE_HOST_IP=0.0.0.0`, only when another container or host needs to reach them). It reads `COMPOSE_HOST_IP` and the host-port variables from the shell or from a root `.env` file, and names the project after the repository directory, so each checkout gets its own containers and volumes (set `COMPOSE_PROJECT_NAME` when two checkouts share a directory name). Set `E2E_PORT` (and `E2E_MOCK_PORT`) whenever another checkout may be running the E2E suite: `test:e2e` and `test:mock` fail fast when a server is already listening on the port instead of silently reusing it (opt in explicitly with `E2E_REUSE_SERVER=true` outside CI/coverage; a reused server keeps whatever build it was started with), and automatically rebuild `./build` when it is missing or older than source inputs, including after a source file is deleted or renamed (skip with `--no-build` or `E2E_SKIP_BUILD=true`).

For quick local UI preview without setting up Google OAuth credentials, set `ENABLE_E2E_PASSWORD_AUTH=true`, `E2E_TEST_EMAIL`, and `E2E_TEST_PASSWORD` in `.env` (keep `ENABLE_E2E_PASSWORD_AUTH=false` in production).

## Account Linking & ID-Token Sign-In

`src/lib/server/auth.ts` tightens two Better Auth defaults. The E2E configuration (`ENABLE_E2E_PASSWORD_AUTH=true`) uses the same options, so the tests run against what production runs.

- **No implicit account linking** (`account.accountLinking.disableImplicitLinking: true`, exported as `ACCOUNT_OPTIONS`). By default Better Auth adds a new provider to an existing user when both report the same verified email, which makes an account only as strong as the weakest enabled provider (for example a provider without MFA next to a Cognito user pool that requires it). With the template default, a sign-in with a provider account that is not yet linked to the existing user of that email is refused: the callback redirects to `/login?error=account_not_linked` and the login page shows a short message.
- **No ID-token sign-in** (`disableIdTokenSignIn: true` on `google`, `cognito` and `microsoft`). `/api/auth/sign-in/social` answers `404 ID_TOKEN_NOT_SUPPORTED` to a provider ID token sent in the request body (and `/api/auth/link-social` is blocked over HTTP by default and enforces the same refusal if re-enabled). The login page uses the redirect (authorization code) flow, which is unaffected.

**Failed callbacks.** The login form passes `errorCallbackURL: '/login'`, so a failed OAuth callback returns to the login page instead of Better Auth's own error page (which still answers a callback whose sign-in state is missing or invalid). The page shows the message above for `account_not_linked` and the generic "Sign-in failed." for any other code, and never renders the raw value. The code itself stays in the URL (`/login?error=<code>`, plus `error_description` when Better Auth sends one), which is the place to look when a sign-in has to be diagnosed.

**Existing deployments.** Provider accounts that are already linked in the database keep working. What is refused is a provider account that is not linked to the existing user of its email yet. That happens in two cases:

- _A second provider._ With more than one provider enabled, a user who has signed in with one provider so far can no longer start using another one with the same email. They land on `/login` with the message and continue with the provider they used before.
- _The same provider with a new account ID._ Better Auth identifies a provider account by provider and account ID (`sub` for Google and Cognito, `oid` for Microsoft Entra ID), not by email. A single enabled provider is therefore affected too when it reports a new ID for an email that already has a user, for example after the person was deleted and re-created at the provider, or after the Cognito user pool or the Entra tenant was replaced. Before this default, such a sign-in was linked as an additional account.

To let such a person back in on Standard, first confirm it is the same person, then repair the `auth` schema by hand:

1. Get the new ID from the provider (the refused sign-in does not log it): for Cognito the user's `sub` attribute in the user pool, for Microsoft Entra ID the user's Object ID, for Google the `sub` claim of an ID token issued to that user.
2. Look at the stored rows of that provider (`google`, `cognito` or `microsoft`) for the person's email (stored in lower case) and for the new ID:

   ```sql
   SELECT a."id", a."userId", a."accountId", u."email"
   FROM auth."account" a JOIN auth."user" u ON u."id" = a."userId"
   WHERE a."providerId" = '<provider>' AND (u."email" = '<email>' OR a."accountId" = '<new ID>');
   ```

3. If a row already has the new ID, change nothing and investigate, in particular when it belongs to another user. The table has no unique constraint on provider and account ID, and Better Auth fails every sign-in with an ID that matches two rows (`internal_server_error`).
4. Otherwise point exactly one of the person's rows at the new ID, selected by its `"id"`: `UPDATE auth."account" SET "accountId" = '<new ID>' WHERE "id" = '<row id>';`. If the person has further rows of that provider whose IDs the provider no longer issues, delete them the same way: `DELETE FROM auth."account" WHERE "id" = '<row id>';`.

Deleting the person's rows without updating one does not help, because the `auth."user"` row of that email remains. Deleting the `auth."user"` row (its accounts and sessions cascade) lets the next sign-in create a new user, but with a new user ID that existing application data is not tied to.

Light keeps no auth database (Better Auth holds users in process memory), so there both cases apply only within the lifetime of a server instance. Clients that sent provider ID tokens (for example a native sign-in SDK) must switch to the redirect flow or opt back in.

**Opting back in** is a project decision, made in `auth.ts`:

- Restore Better Auth's default linking with `disableImplicitLinking: false` in `ACCOUNT_OPTIONS`. Linking on sign-in then requires a verified email both from the provider and on the existing user.
- Or keep implicit linking off and let signed-in users link a provider explicitly with Better Auth's `authClient.linkSocial({ provider, callbackURL })`. The template ships no UI for it, and `/api/auth/link-social` is closed over HTTP by default, so opting in requires adding `/link-social` to the allowlist and removing it from `disabledPaths` in `auth.ts`. Explicit linking requires the provider to report the same email as the signed-in user, and to report it as verified.
- `accountLinking.trustedProviders` (for example `['cognito']`) does not restrict linking, it loosens it: a listed provider may link without reporting the email as verified. While `disableImplicitLinking` is `true` it changes nothing for sign-in, but it still drops that verified-email check for explicit linking.
- Re-enable ID-token sign-in for one provider by removing `disableIdTokenSignIn` from it in `buildSocialProviders`.

## Auth Endpoints & Stored Provider Tokens

Better Auth registers a wide surface of default HTTP endpoints under `/api/auth/*` (including token retrieval, session listing/revocation, account linking, and user mutation endpoints). `src/hooks.server.ts` and `src/lib/server/auth.ts` restrict this surface to an explicit allowlist and harden stored provider tokens:

- **Allowed `/api/auth/*` HTTP endpoints** (checked in `src/hooks.server.ts` via `isAllowedAuthHttpPath` before calling `svelteKitHandler`):
  - `POST /api/auth/sign-in/social`: starts the OAuth authorization code redirect flow from `/login`.
  - `GET`/`POST /api/auth/callback/<provider>`: OAuth callback constrained to single-segment names of currently configured providers (`google`, `cognito`, `microsoft`).
  - `GET /api/auth/error`: Better Auth's fallback error page when a callback arrives without valid sign-in state.
  - `POST /api/auth/sign-in/email`: exposed **only** when `ENABLE_E2E_PASSWORD_AUTH=true`.
- **Blocked by default (`404` JSON `{ "error": "Not Found" }` + security headers):** every other path under `/api/auth` and `/api/auth/*` — including `/get-session` (its response carries the session token, which would expose the value of the HttpOnly session cookie to page scripts; the app reads the session on the server only, so a project that adds `useSession()` must open it deliberately in `ALWAYS_ALLOWED_AUTH_PATHS`), `/get-access-token`, `/refresh-token`, `/account-info`, `/list-sessions`, `/link-social`, `/unlink-account`, `/update-user`, `/revoke-*`, `/delete-user*`, `/sign-out`, `/sign-up/email`, `/list-accounts`, `/ok`, parameterized routes like `/reset-password/:token`, and any new routes added by future Better Auth upgrades. Static non-allowlisted endpoints are also listed in Better Auth's `disabledPaths` as defense-in-depth, which does not affect server-side `auth.api.getSession`, `auth.api.signOut` (used by `POST /logout`), `auth.api.listUserAccounts`, or `auth.api.signUpEmail` (used for E2E seeding).
- **Encrypted OAuth tokens (`account.encryptOAuthTokens: true`):** encrypts stored provider `accessToken` and `refreshToken` values at rest using `BETTER_AUTH_SECRET`. This applies to rows written from now on; a row written before this setting keeps its plain-text tokens until that user signs in again.
- **No provider tokens in the stateless account cookie (Light):** without a database, Better Auth keeps the account in the encrypted `account_data` cookie, which the browser sends with every request. The stateless configuration (`STATELESS_ACCOUNT_OPTIONS` / `STATELESS_AUTH_DATABASE_HOOKS` in `src/lib/server/auth.ts`) removes `accessToken`, `refreshToken` and `idToken` from it, so the cookie carries only the account binding. A project that needs a provider token on Light must change that configuration deliberately and check the resulting request header size.
- **Stripped provider `idToken` (`databaseHooks.account.{create,update}.before`):** Better Auth does not encrypt `idToken` under `encryptOAuthTokens`, and none of the template's flows require the raw ID token after callback verification, so `idToken` is set to `null` before persisting any `account` row. Projects that later need an OIDC `id_token_hint` for RP-Initiated Logout can exclude only that `providerId` in `AUTH_DATABASE_HOOKS` (`src/lib/server/auth.ts`).

## Cognito Self-Service Passkey Management (`/account/passkey`)

When deployed with Amazon Cognito (`COGNITO_PASSKEY_MANAGEMENT_ENABLED=true`, set automatically by the AWS Light and Standard CDK constructs once the Cognito App Client permits `aws.cognito.signin.user.admin` and registers `/account/passkey` and `/account/passkey/callback`), signed-in Cognito users get a **Passkeys** entry in the user menu.

- **Normal sign-in stays least-privilege:** Better Auth continues to request only `openid profile email`, and Light's `STATELESS_AUTH_DATABASE_HOOKS` still keeps provider tokens out of `account_data`.
- **Dedicated on-demand step-up (`src/lib/server/cognito-passkey.ts`):** Visiting `/account/passkey` never redirects externally on `GET`. Clicking **Continue to Cognito** (`POST ?/authorize`) starts a PKCE (`S256`) + `state` OAuth flow for `aws.cognito.signin.user.admin` returning to `GET /account/passkey/callback`. The server exchanges the code over TLS, validates the decoded `access_token` claims (`sub` matching the fail-closed `resolveSignedInCognitoSubject` lookup, `client_id`, `iss`, `token_use=access`, `scope`, `exp`), discards any refresh/ID tokens, and stores only the encrypted `access_token` in a `Path=/account/passkey` `HttpOnly` cookie (`__Secure-` on HTTPS, `Max-Age <= 600s`).
- **Actual token vs. cookie lifetimes:** The `<= 10 min` limit caps how long the browser holds the encrypted cookie; at Cognito, both AWS CDK App Clients configure `accessTokenValidity = 1 hour` and `refreshTokenValidity = 30 days` per client (discarded refresh tokens are not revoked via `RevokeToken`, which would also invalidate the issued access token). `POST /logout` clears all `Path=/account/passkey` cookies, and a `sub` mismatch on callback clears the passkey token cookie alongside consuming the one-time OAuth state cookie.
- **Enrollment boundary & verification:** `POST ?/enroll` requires a valid passkey token cookie (proving the browser's Cognito session matches the signed-in user before redirecting to Managed Login `/passkeys/add`) and sets a short-lived pending cookie so spoofed `?result=success` URLs are ignored. Note that Cognito itself authorizes `/passkeys/add` by its Managed Login browser session cookie rather than by this app.
- **Fixed operations, re-list before delete, and rate limits:** Only `ListWebAuthnCredentials` and `DeleteWebAuthnCredential` are callable (hardcoded `X-Amz-Target`, plain `fetch`, no raw Cognito error messages logged or rendered). `POST ?/delete` re-lists credentials with the same token before deleting. A process-local per-user sliding-window rate limiter guards every outbound Cognito call (enforced per instance across Lambda/ECS tasks).
- **Native shell handoff:** Because Cognito Managed Login and WebAuthn rely on OS-browser cookies, `apps/native/src-tauri/src/navigation.rs` classifies `/account/passkey` and its subpaths as `NavigationDecision::External` so selecting **Passkeys** opens the page directly in the OS browser.

## Typecheck, Unit Tests & Production Build

```bash
bun run --bun check
bun run test:unit
bun run --bun build
```

`--bun` runs the `svelte-kit`, `svelte-check`, and `vite` shims under Bun instead of Node.js (matching CI). `check` covers `src/`, `tests/`, the Playwright specs in `e2e/`, and the config files, so a mistake in a spec shows up without running it. Before running `bun run test:e2e` or `bun run test:mock` on a new machine, install the Playwright Chromium browser once inside `apps/web/` (add `--with-deps` on Linux if OS libraries are missing):

```bash
bunx playwright install chromium
```

Test runs also write machine-readable reports under `test-reports/` (git-ignored), so coding agents and CI can read results without parsing console output: `test:unit` writes the Vitest JSON report to `test-reports/unit.json`, `test:e2e` writes the Playwright JSON report to `test-reports/e2e.json`, and `test:mock` writes `test-reports/mock.json` plus the screenshots under `test-reports/mock/`. For opt-in unit coverage of `src/**/*.{ts,js}` (no thresholds; `test:unit` stays without coverage), run `bun run test:coverage` to write `test-reports/coverage/coverage-summary.json` (including per-file line, statement, function, and branch coverage), `coverage-final.json`, and `test-reports/coverage/lcov.info` alongside `test-reports/unit.json`; the `lcov` reporter also writes a browsable HTML report to `test-reports/coverage/lcov-report/`.

For opt-in `.svelte` screen branch coverage (also without thresholds, written to the same `test-reports/coverage/` directory and format), run `bun run test:coverage:screens`. It builds an isolated unminified sourcemap bundle under `.svelte-kit/coverage-build` (never touching `./build`), runs the Playwright E2E and mock-screen suites with Chromium V8 coverage enabled, remaps executed and unvisited `src/**/*.svelte` files (excluding `src/lib/components/ui/**` and generated files) via `ast-v8-to-istanbul`, and cleans up `.svelte-kit/coverage-build` afterward. Coverage is collected in Chromium (hydration and client interactions), so SSR-only branches inside `.svelte` files (such as the server side of a `browser` check) appear uncovered. Pass `-- --suite=e2e` or `-- --suite=mock` to run only one suite, or run `bun run test:coverage && bun run test:coverage:screens -- --merge` to combine unit and `.svelte` screen coverage in one `test-reports/coverage/` report. E2E specs added to derived projects collect screen coverage automatically when they import `{ expect, test }` from `./fixtures`.

### Standard Full-Stack E2E Tests (BFF + Rust API + PostgreSQL)

By default, `bun run test:e2e` (and `bun run test:mock`) back E2E password auth with an in-memory SQLite database (no external services required) and skip `e2e/standard.spec.ts`, whatever `apps/web/.env` says: a Standard project whose `.env` sets `ARCHITECTURE_VARIANT=standard`, `AUTH_DATABASE_URL` and `API_BASE_URL` still runs the default suite without PostgreSQL or the Rust API. Only a run started with `STANDARD_E2E_REQUIRED=true` switches to the Standard stack.

To run the full Standard suite locally in one command — starting local PostgreSQL 18 (`--wait`), building and migrating the Rust API, starting it with a synchronized random `INTERNAL_API_JWT_SECRET`, building `apps/web`, running Playwright (exercising browser sign-in against the PostgreSQL `auth` schema, internal HS256 JWT forwarding, Rust Connect RPC TODO CRUD, and cross-tenant PostgreSQL RLS isolation), verifying `e2e/standard.spec.ts` actually executed, and cleaning up on exit:

```bash
# Run from apps/web/
bun run test:e2e:standard

# Common flags (extra args or args after `--` are forwarded to Playwright):
bun run test:e2e:standard -- --parallel 2
bun run test:e2e:standard -- --no-build --keep-db
bun run test:e2e:standard -- e2e/standard.spec.ts
bun run test:e2e:standard -- --no-db --no-migrate --no-build  # CI / externally managed DB
```

- **Flags:** `--no-build` skips `bun run --bun build`; `--keep-db` leaves PostgreSQL running if this script started it (an already-running PostgreSQL container is never stopped; temporary per-group shard databases created by `--parallel` are always dropped); `--no-db` skips Docker Compose start/stop; `--no-migrate` skips `cargo build` + `--migrate-only` (building only if the debug binary is absent); `--parallel <n>` runs `<n>` isolated groups in parallel (default `1`, serial); `--split <glob>` (repeatable, or comma-separated `E2E_SPLIT_SPECS`) opts matching spec files (e.g. `orders-*.spec.ts` or `e2e/orders-*.spec.ts`) into test-level splitting when `--parallel` is used.
- **Opt-in parallel mode (`--parallel <n>`):** Builds the web app and Rust API binary once, lists tests with `playwright test --list --reporter=json`, balances spec files across up to `<n>` non-empty groups by recorded test durations in `test-reports/e2e-times.json` (falling back to test count before the first run or in uncached CI, scoring unmeasured tests as the average of known ones, and counting tests that `--list` already reports as skipped as zero), and passes each group its files via Playwright's `--test-list=<file>` (`fullyParallel: false` keeps every spec file serial inside one group). By default a spec file is never split, so no run is shorter than its longest spec file. Pass `--split <glob>` (or set `E2E_SPLIT_SPECS`) only for spec files whose tests are independent (every test must create or clear everything it counts, since grouping and execution order change across runs); any matching file whose title paths could make a `--test-list` line ambiguous (`›`, leading/trailing whitespace, empty/duplicate titles, or prefix collisions) stays whole. The script gives each group its own temporary PostgreSQL database (initialized with the same `auth`/`app` schemas, least-privilege grants, and per-database `search_path` as `docker/postgres/initdb.d/01-init.sql`), its own Rust API process and port, its own web server port, and its own Playwright `outputDir`/blob report directory, then merges the blob reports into `test-reports/e2e.json`, verifies every expected test appeared exactly once (deleting `e2e.json` and exiting non-zero if a group crashes or any test is missing, duplicated, or unexecuted), and saves the durations of the tests that did not fail to `test-reports/e2e-times.json`. Traces and error contexts stay under `.svelte-kit/test-results/` (`shard-<i>/`, plus `merged/`, which `e2e.json` refers to). The extra API and web server ports are the next free ones above `API_PORT` and `E2E_PORT`. The temporary databases are always migrated, also with `--no-migrate`; with `--no-db`, the `MIGRATOR_DATABASE_URL` role must be allowed to create databases and to run `ALTER ROLE ... IN DATABASE` for the two runtime roles. Playwright's `--shard`, `--reporter`, `--output`, `--last-failed`, and `--test-list` cannot be combined with `--parallel` (exit code `2`). Start with `2–4` groups locally (each group starts one API process, one web server, and one browser).
- **Port & env overrides (process env beats `.env`):** `POSTGRES_PORT` (default root `.env` or `5432`), `API_PORT` / `PORT` (default `apps/api/.env` `PORT` or `8080`, never leaked to Playwright), `E2E_PORT` (default `apps/web/.env` or `4173`), `INTERNAL_API_JWT_SECRET` (>= 32 bytes; defaults to a fresh 32-byte hex secret per run), plus optional `AUTH_DATABASE_URL`, `MIGRATOR_DATABASE_URL`, and `APP_DATABASE_URL`. The secret and the database URLs are taken from the shell only: the script runs with `bun --no-env-file`, so the values `apps/web/.env` holds for `bun run dev` never replace the per-run secret or point Better Auth at a database other than the `POSTGRES_PORT` one. A `POSTGRES_PORT` already in use by something other than this checkout's container fails with exit code `2`.
- **Shared Standard E2E fixtures (`e2e/standard-fixtures.ts`):** Specs that import `test` from `./standard-fixtures` run only in a Standard run and are skipped in every other one, without a `test.skip` of their own. (Only a file with a `beforeAll` hook that uses `sql` needs `test.skip(process.env.STANDARD_E2E_REQUIRED !== 'true')` at its top, because that hook runs before a test can be skipped.) They receive a signed-in `page` (User A) and a second signed-in `other` page (User B in another tenant), both with the `PARAGLIDE_LOCALE` cookie set to the `uiLocale` option (`'en'` by default). To test the screens in Japanese, set `use: { uiLocale: 'ja' }` in `playwright.config.ts`, or `test.use({ uiLocale: 'ja' })` in one spec; a spec that looks for English text sets `uiLocale: 'en'` itself, as `e2e/standard.spec.ts` does. Each account signs in once per run (once per group with `--parallel`), and again only after a test has signed it out; `test.use({ storageState: { cookies: [], origins: [] } })` gives a signed-out `page`. `signIn()` signs `page` in again as User A after the test has ended its session (for example with `page.context().clearCookies()`), without navigating, like a sign-in in another tab. They also receive `api.stop()` / `api.start()` to simulate an outage of that group's Rust API process (always restarted on teardown), and `sql(text, values)` connected as `migrator` to that group's database, which runs a statement again when PostgreSQL ends it because of a deadlock (a `TRUNCATE` can meet a request that the page of the previous test left running). `playwright.config.ts` sets `actionTimeout` and `navigationTimeout` to `15s` so stuck steps fail directly.
- **Exit codes:** `0` (passed and `e2e/standard.spec.ts` executed), `1` (Playwright or runtime failure), `2` (prerequisite check failed: missing scaffold/tools, invalid config, or occupied port), `3` (Playwright exited `0` but no test in `e2e/standard.spec.ts` actually ran).

<details>
<summary>Manual multi-terminal fallback</summary>

```bash
# 1. Start local PostgreSQL 18 (from repo root)
docker compose --profile standard up -d --wait postgres

# 2. Run migrations & start the Rust API in another terminal (from apps/api/)
DATABASE_URL=postgres://migrator:local-dev-migrator-password@127.0.0.1:5432/app \
  cargo run -- --migrate-only
DATABASE_URL=postgres://app_user:local-dev-app-password@127.0.0.1:5432/app \
  INTERNAL_API_JWT_SECRET=CHANGE_ME_LOCAL_DEV_INTERNAL_API_JWT_SECRET_32_BYTES_MIN \
  PORT=8080 \
  cargo run

# 3. Build and run the full Playwright E2E suite against the Standard stack (from apps/web/)
bun run --bun build
ARCHITECTURE_VARIANT=standard \
  AUTH_DATABASE_URL=postgres://auth_user:local-dev-auth-password@127.0.0.1:5432/app \
  API_BASE_URL=http://127.0.0.1:8080 \
  INTERNAL_API_JWT_SECRET=CHANGE_ME_LOCAL_DEV_INTERNAL_API_JWT_SECRET_32_BYTES_MIN \
  STANDARD_E2E_REQUIRED=true \
  bun run test:e2e
```

</details>

With `STANDARD_E2E_REQUIRED=true`, `playwright.config.ts` passes `ARCHITECTURE_VARIANT=standard` and `E2E_AUTH_STORE=postgres` (plus the second E2E account) to the server it starts. Only with `E2E_AUTH_STORE=postgres`, `ENABLE_E2E_PASSWORD_AUTH=true`, `ARCHITECTURE_VARIANT=standard` and `AUTH_DATABASE_URL` together does `src/lib/server/auth.ts` connect Better Auth to the PostgreSQL `auth` schema (instead of `:memory:` SQLite), run Better Auth schema migrations there, and seed both fixed E2E test accounts (`e2e@example.com` and `e2e-2@example.com`, with the public passwords in `e2e/test-account.ts` and `playwright.config.ts`) so `e2e/standard.spec.ts` can verify tenant isolation across two distinct users. `E2E_AUTH_STORE=postgres` without `ARCHITECTURE_VARIANT=standard` and `AUTH_DATABASE_URL` stops the server with an error instead of falling back to SQLite.

Point `AUTH_DATABASE_URL` for this run at a disposable local database (such as the `docker compose` one above), never at a shared or deployed one: the run changes its `auth` schema and leaves the fixed E2E accounts in it. Do not set `E2E_AUTH_STORE` in a deployed environment; it is meant to be passed only by the Playwright Standard run. Without it, `ENABLE_E2E_PASSWORD_AUTH=true` (for example on a dev Standard deployment) keeps the in-memory SQLite store and never touches the auth database.

## Mock Screens (Screen-State Previews)

Behind the development-only flag `ENABLE_MOCK_SCREENS=true`, every screen can be opened in each of its UI states (empty, filled, validation error, …) from fixture data, listed on one index page, and captured as screenshots. The same page later serves real data without being rewritten.

| Where                                  | What                                                                                                                                                           |
| :------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/lib/server/mock.ts`               | `mockState(states, event)`: the fixture state named by `?state=<id>` (the first state when absent, 404 for an unknown id), or `undefined` when the flag is off |
| `src/lib/mock/screens.json`            | The screens and their states (hand-written, or generated by a tool). The template ships none                                                                   |
| `src/lib/mock/<screen>.ts` (suggested) | A screen's fixtures: `export const states: Record<string, Data> = { … }`, in the same order as in `screens.json`                                               |
| `src/routes/(app)/mock/`               | Index page `/mock`: links to every screen × state                                                                                                              |
| `e2e/mock-screens.spec.ts`             | `bun run test:mock` captures every screen × state; `bun run test:e2e` checks that mock screens are off                                                         |
| `src/lib/nav.ts`                       | Sidebar items. Add a screen with one line in `workspaceItems`                                                                                                  |

A page load is written once and keeps working after the backend exists:

```ts
// src/routes/(app)/orders/+page.server.ts
import { states } from '#lib/mock/orders.js';
import { mockState } from '#lib/server/mock.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) =>
	mockState(states, event) ?? (await loadOrders(event));
```

`screens.json` lists each screen with `id`, `name`, `path` (the URL to open, with route parameters filled in) and `states` (`id`, `title`; optional `group` shown before the title on the index page, `items` = `data-testid`s that must be visible, `texts` = texts that must be visible). Optional screen fields: `auth` (default `true`: open it signed in), `scaffolded` (default `true`: the load uses `mockState`; `false` only takes screenshots), `overlay_of` (id of the underlying screen for a dialog or sheet that shares its `path`: per-state checks and screenshots run as usual, while path-level default-state and unknown-state checks run only for the underlying screen; `bun run test:mock` fails unless the id names a screen at the same path that is not an overlay itself and, for a scaffolded overlay, is scaffolded), `items` (`id`, `name`, `kind`, `required`: a required field must carry `required` or `aria-required="true"`, and a required `<select>` needs an empty first option) and `missing` (for screens with route parameters: a URL whose ID does not exist, which must return 404 with the flag off). Unknown fields are ignored. A state is something the page renders with status 200 (a page that ends in `error(404)` is not a state; use `missing` for that). State ids end up in URLs and file names, so stick to letters, digits, `-` and `_`. The UI components that form and list screens typically need are included: `checkbox`, `native-select`, `table`, `textarea`.

```bash
# Browse: set ENABLE_MOCK_SCREENS=true and APP_STAGE=local in .env (sign in, e.g. with
# ENABLE_E2E_PASSWORD_AUTH=true), run the dev server, and open http://localhost:5173/mock.
# Both are read at startup, not at build time.
bun run --bun dev

# Screenshots: test-reports/mock/<state>--<screen>-<width>.png at widths 375 and 1280
bun run --bun build
bun run test:mock
```

`bun run test:mock` starts its own server with the flag on (port `E2E_MOCK_PORT`, default `4174`), signs in once with the E2E test account, clears `test-reports/mock/`, and for every screen × state checks the `x-mock-state` response header, the state's `items` and `texts`, and required fields before taking the screenshots. With no `screens.json` it only checks that the index page shows its empty message. `bun run test:e2e` runs with the flag off, as in production: `/mock` is 404, `?state=` is ignored, and each `missing` URL is 404.

**Production guard.** With the flag off (the default, and in every deployment), `?state=` is ignored and `/mock` is 404, so fixtures are unreachable from the real-data path. The flag cannot be turned on in production: at startup (`init` in `src/hooks.server.ts`; the dev server answers 500 instead), the app refuses to start when `ENABLE_MOCK_SCREENS=true` and `APP_STAGE` is not exactly `local`, `dev` or `test` (an unset or empty `APP_STAGE` included). So a local development server that turns the flag on also sets `APP_STAGE=local` (the `.env.example` line is commented out; `dev` and `test` also pass the check), and production deployments leave the flag off. `bun run test:mock` passes `APP_STAGE=test` to its server; `bun run test:e2e` does not set it. `NODE_ENV` is not used, because the E2E server also runs with `NODE_ENV=production`. `APP_STAGE` also decides the database TLS rule of the AWS Light variant (`DATABASE_AUTH` other than `dsql`): `dev` and other stages refuse plaintext connections, even to localhost, so a plaintext local database needs `local`. This loosens the rule: with `APP_STAGE=local` (and `test`, which the `test:mock` server uses), plaintext is allowed whatever the host, while without `APP_STAGE` only loopback hosts are. When `DATABASE_URL` points at a database that is not on your machine, add `?sslmode=verify-full`. On the infra side, the CDK `PasswordLoginGuard` aspects (AWS Light and Standard) fail synthesis when the flag is set outside a `dev` stack with a matching `APP_STAGE`, and the Terraform (GCP) and Bicep (Azure) variants set it to `"false"`.
