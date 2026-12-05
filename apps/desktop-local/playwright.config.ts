import { defineConfig, devices } from '@playwright/test';
import { envFileValue } from './e2e/env-file';

function parsePort(raw: string | undefined, source: string): number | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	const port = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
	if (!(port >= 1 && port <= 65535)) {
		throw new Error(`${source} must be a TCP port (1-65535), got ${JSON.stringify(trimmed)}`);
	}
	return port;
}

// `bun run test:mock` sets E2E_MOCK_SCREENS=true: it starts a separate dev server with
// ENABLE_MOCK_SCREENS=true and runs only e2e/mock-screens.spec.ts. The regular run keeps the flag off,
// whatever `.env` says.
const MOCK_SCREENS = process.env.E2E_MOCK_SCREENS === 'true';
// `bun run test:coverage:screens` sets E2E_COVERAGE=true: it collects Chromium V8 coverage from the
// Vite dev server and never reuses an existing server.
const E2E_COVERAGE = process.env.E2E_COVERAGE === 'true';

// Separate ports, so the two runs (and a checkout running next to another one) do not share a server.
// Reads shell env first, then `apps/desktop-local/.env`, then the default.
const PORT = MOCK_SCREENS
	? (parsePort(process.env.DESKTOP_LOCAL_E2E_MOCK_PORT, 'DESKTOP_LOCAL_E2E_MOCK_PORT') ??
		parsePort(
			envFileValue('DESKTOP_LOCAL_E2E_MOCK_PORT'),
			'DESKTOP_LOCAL_E2E_MOCK_PORT in apps/desktop-local/.env'
		) ??
		4176)
	: (parsePort(process.env.DESKTOP_LOCAL_E2E_PORT, 'DESKTOP_LOCAL_E2E_PORT') ??
		parsePort(
			envFileValue('DESKTOP_LOCAL_E2E_PORT'),
			'DESKTOP_LOCAL_E2E_PORT in apps/desktop-local/.env'
		) ??
		4175);
const BASE_URL = `http://localhost:${PORT}`;
// Separate report files so the two runs do not overwrite each other.
const REPORT = `test-reports/${MOCK_SCREENS ? 'mock' : 'e2e'}.json`;

export default defineConfig({
	testDir: './e2e',
	// Separate output dirs, so a run started next to the other one does not wipe its traces.
	outputDir: MOCK_SCREENS ? '.svelte-kit/test-results-mock' : '.svelte-kit/test-results',
	// The mock run clears the earlier screenshots in its global setup.
	...(MOCK_SCREENS
		? { testMatch: '**/mock-screens.spec.ts', globalSetup: './e2e/mock-screens.setup.ts' }
		: {}),
	fullyParallel: false,
	forbidOnly: Boolean(process.env.CI),
	retries: process.env.CI ? 1 : 0,
	workers: 1,
	reporter: process.env.CI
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
		command: 'bun run dev:web -- --bypass-lock',
		url: BASE_URL,
		// Opt-in only (`E2E_REUSE_SERVER=true`) so another checkout's or leftover server is never reused silently.
		reuseExistingServer:
			process.env.E2E_REUSE_SERVER === 'true' && !process.env.CI && !E2E_COVERAGE,
		timeout: 30_000,
		env: {
			DESKTOP_LOCAL_DEV_PORT: String(PORT),
			ENABLE_MOCK_SCREENS: MOCK_SCREENS ? 'true' : 'false'
		}
	}
});
