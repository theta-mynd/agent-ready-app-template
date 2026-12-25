import { defineConfig, devices } from '@playwright/test';
import { envFileValue } from './e2e/env-file';
import { E2E_BETTER_AUTH_SECRET, E2E_TEST_EMAIL, E2E_TEST_PASSWORD } from './e2e/test-account';

// Fixed test-only credentials for the optional second E2E user used by Standard multi-tenant RLS tests.
const E2E_TEST_EMAIL_2 = 'e2e-2@example.com';
const E2E_TEST_PASSWORD_2 = 'e2e-local-password-5678';

/**
 * A TCP port (1-65535) from `raw`, or undefined when it is unset or empty. Any other value throws:
 * falling back to the default port could run this checkout's tests against another checkout's server.
 */
function parsePort(raw: string | undefined, source: string): number | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) {
		return undefined;
	}
	const port = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
	if (!(port >= 1 && port <= 65535)) {
		throw new Error(`${source} must be a TCP port (1-65535), got ${JSON.stringify(trimmed)}`);
	}
	return port;
}

// `bun run test:mock` sets E2E_MOCK_SCREENS=true: it starts a separate server with ENABLE_MOCK_SCREENS=true
// and runs only e2e/mock-screens.spec.ts. The regular run keeps the flag off, whatever `.env` says.
const MOCK_SCREENS = process.env.E2E_MOCK_SCREENS === 'true';
// `bun run test:coverage:screens` sets E2E_COVERAGE=true: it serves the isolated sourcemap build
// under `.svelte-kit/coverage-build` (never touches `./build`) and never reuses an existing server.
const E2E_COVERAGE = process.env.E2E_COVERAGE === 'true';
// `STANDARD_E2E_REQUIRED=true` (set by CI's standard-e2e job, or by hand) is the only way into the
// Standard full-stack run: the server then uses the PostgreSQL `auth` schema (`E2E_AUTH_STORE=postgres`),
// runs Better Auth migrations there, and seeds the fixed E2E accounts. Neither `.env` nor the adapter
// directories switch it on, so a plain run never touches the database `.env` points at.
const STANDARD_E2E = !MOCK_SCREENS && process.env.STANDARD_E2E_REQUIRED === 'true';

// Set E2E_PORT (or E2E_MOCK_PORT for `test:mock`), in the shell or in apps/web/.env, when the default
// port is taken, e.g. by another checkout or worktree running the E2E suite. The shell value wins.
// A value that is not a port fails the run.
const PORT = MOCK_SCREENS
	? (parsePort(process.env.E2E_MOCK_PORT, 'E2E_MOCK_PORT') ??
		parsePort(envFileValue('E2E_MOCK_PORT'), 'E2E_MOCK_PORT in apps/web/.env') ??
		4174)
	: (parsePort(process.env.E2E_PORT, 'E2E_PORT') ??
		parsePort(envFileValue('E2E_PORT'), 'E2E_PORT in apps/web/.env') ??
		4173);
const BASE_URL = `http://localhost:${PORT}`;
// Separate report files so the two runs do not overwrite each other.
const REPORT = `test-reports/${MOCK_SCREENS ? 'mock' : 'e2e'}.json`;

// Optional overrides used by `test-e2e-standard.ts --parallel <n>` so each isolated shard writes its
// traces/artifacts and blob report into separate directories instead of racing on shared paths.
const OUTPUT_DIR =
	process.env.E2E_OUTPUT_DIR?.trim() ||
	(MOCK_SCREENS ? '.svelte-kit/test-results-mock' : '.svelte-kit/test-results');
const BLOB_REPORT_DIR = process.env.E2E_BLOB_REPORT_DIR?.trim() || '';

export default defineConfig({
	testDir: './e2e',
	// Separate output dirs, so a run started next to the other one does not wipe its traces.
	outputDir: OUTPUT_DIR,
	// The mock run signs in once in its global setup and reuses the session for screens that need one.
	...(MOCK_SCREENS
		? { testMatch: '**/mock-screens.spec.ts', globalSetup: './e2e/mock-screens.setup.ts' }
		: {}),
	fullyParallel: false,
	forbidOnly: Boolean(process.env.CI),
	retries: process.env.CI ? 1 : 0,
	workers: 1,
	// The JSON report goes to test-reports/ because outputDir is wiped on every run. When
	// `E2E_BLOB_REPORT_DIR` is set by the parallel runner, each shard emits a blob report instead.
	reporter: BLOB_REPORT_DIR
		? [['blob', { outputDir: BLOB_REPORT_DIR }]]
		: process.env.CI
			? [['github'], ['list'], ['json', { outputFile: REPORT }]]
			: [['list'], ['json', { outputFile: REPORT }]],
	use: {
		baseURL: BASE_URL,
		trace: 'on-first-retry'
	},
	projects: [
		{
			name: 'chromium',
			use: { ...devices['Desktop Chrome'] }
		}
	],
	webServer: {
		command: E2E_COVERAGE ? 'bun ./.svelte-kit/coverage-build' : 'bun ./build',
		url: `${BASE_URL}/api/health`,
		// Opt-in only (`E2E_REUSE_SERVER=true`) so another checkout's or leftover server is never reused silently.
		reuseExistingServer:
			process.env.E2E_REUSE_SERVER === 'true' && !process.env.CI && !E2E_COVERAGE,
		timeout: 30_000,
		env: {
			NODE_ENV: 'production',
			PORT: String(PORT),
			SHUTDOWN_TIMEOUT: '2',
			ORIGIN: BASE_URL,
			PUBLIC_APP_URL: BASE_URL,
			BETTER_AUTH_URL: BASE_URL,
			// Fixed test-only values (e2e/test-account.ts). Nothing sensitive is copied from the shell or
			// `.env` into `webServer.env`, because the JSON report records `webServer.env` and must never
			// contain a real secret or password. Standard backend vars (AUTH_DATABASE_URL, API_BASE_URL,
			// INTERNAL_API_JWT_SECRET) are inherited directly by the spawned process from process.env / .env.
			BETTER_AUTH_SECRET: E2E_BETTER_AUTH_SECRET,
			AUTH_ACCESS_MODE: 'allowlist',
			ENABLE_E2E_PASSWORD_AUTH: 'true',
			E2E_TEST_EMAIL,
			E2E_TEST_PASSWORD,
			...(STANDARD_E2E
				? {
						ARCHITECTURE_VARIANT: 'standard',
						E2E_AUTH_STORE: 'postgres',
						E2E_TEST_EMAIL_2,
						E2E_TEST_PASSWORD_2,
						ALLOWED_EMAILS: E2E_TEST_EMAIL_2
					}
				: {}),
			ENABLE_MOCK_SCREENS: MOCK_SCREENS ? 'true' : 'false',
			// The app refuses to start with the flag on unless APP_STAGE is local, dev or test.
			...(MOCK_SCREENS ? { APP_STAGE: 'test' } : {})
		}
	}
});
