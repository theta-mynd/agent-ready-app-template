import type { BrowserContext, BrowserContextOptions, Page } from '@playwright/test';
import type { QueryResult, QueryResultRow } from 'pg';
import { test as base, expect } from './fixtures';
import { LoginPage } from './pages/login-page';
import {
	E2E_TEST_EMAIL,
	E2E_TEST_EMAIL_2,
	E2E_TEST_PASSWORD,
	E2E_TEST_PASSWORD_2
} from './test-account';

export { expect };

type StorageState = NonNullable<BrowserContextOptions['storageState']>;

export interface StandardApiControl {
	stop(): Promise<void>;
	start(): Promise<void>;
}

export type SqlQueryFn = <T extends QueryResultRow = Record<string, unknown>>(
	text: string,
	values?: readonly unknown[]
) => Promise<QueryResult<T>>;

interface StandardAuthStates {
	primary: StorageState;
	secondary: StorageState;
}

interface StandardTestFixtures {
	other: Page;
	api: StandardApiControl;
}

interface StandardWorkerFixtures {
	standardAuthStates: StandardAuthStates;
	sql: SqlQueryFn;
}

const DEFAULT_LOCALE = 'en';

function resolveMigratorDatabaseUrl(): string {
	const fromEnv = process.env.MIGRATOR_DATABASE_URL?.trim();
	if (fromEnv) {
		return fromEnv;
	}
	const port = process.env.POSTGRES_PORT?.trim() || '5432';
	return `postgres://migrator:local-dev-migrator-password@127.0.0.1:${port}/app`;
}

async function setLocaleCookie(
	context: BrowserContext,
	baseURL: string,
	locale = DEFAULT_LOCALE
): Promise<void> {
	const origin = new URL(baseURL);
	await context.addCookies([
		{
			name: 'PARAGLIDE_LOCALE',
			value: locale,
			domain: origin.hostname,
			path: '/'
		}
	]);
}

async function callApiControl(action: 'start' | 'stop'): Promise<void> {
	const controlUrl = process.env.E2E_API_CONTROL_URL?.trim();
	const controlToken = process.env.E2E_API_CONTROL_TOKEN?.trim();
	if (!controlUrl || !controlToken) {
		throw new Error(
			`api.${action}() requires E2E_API_CONTROL_URL and E2E_API_CONTROL_TOKEN (run via bun run test:e2e:standard).`
		);
	}
	const response = await fetch(`${controlUrl}/${action}`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${controlToken}`
		}
	});
	if (!response.ok) {
		const body = await response.text().catch(() => '');
		throw new Error(
			`api.${action}() failed with HTTP ${response.status}: ${body || response.statusText}`
		);
	}
}

/**
 * Shared Playwright fixtures for Standard full-stack E2E specs (`bun run test:e2e:standard`):
 * - `page` is already signed in as User A (`E2E_TEST_EMAIL`) with `PARAGLIDE_LOCALE=en`.
 * - `other` is a second signed-in page for User B (`E2E_TEST_EMAIL_2`, another tenant).
 * - `api.stop()` / `api.start()` stop and restart this group's Rust API (always restarted on teardown).
 * - `sql(text, values)` queries PostgreSQL as the schema owner (`migrator`) for arrange/assert steps.
 */
export const test = base.extend<StandardTestFixtures, StandardWorkerFixtures>({
	standardAuthStates: [
		async ({ browser }, use, workerInfo) => {
			const baseURL = workerInfo.project.use.baseURL;
			if (!baseURL) {
				throw new Error('Playwright baseURL must be configured for standardAuthStates fixture.');
			}

			const signInOnce = async (email: string, password: string): Promise<StorageState> => {
				const context = await browser.newContext({ baseURL });
				try {
					await setLocaleCookie(context, baseURL);
					const page = await context.newPage();
					const loginPage = new LoginPage(page);
					await loginPage.goto();
					await loginPage.signInWithEmail(email, password);
					await expect(page).toHaveURL(/\/$/);
					return await context.storageState();
				} finally {
					await context.close();
				}
			};

			const primary = await signInOnce(E2E_TEST_EMAIL, E2E_TEST_PASSWORD);
			const secondary = await signInOnce(E2E_TEST_EMAIL_2, E2E_TEST_PASSWORD_2);
			await use({ primary, secondary });
		},
		{ scope: 'worker' }
	],

	sql: [
		// biome-ignore lint/correctness/noEmptyPattern: Playwright requires destructuring the first fixture parameter.
		async ({}, use) => {
			// Lazy import so Light projects that prune `pg` can still load Playwright config/specs cleanly.
			const { Pool } = await import('pg');
			const pool = new Pool({
				connectionString: resolveMigratorDatabaseUrl(),
				max: 2
			});
			try {
				await use(
					<T extends QueryResultRow = Record<string, unknown>>(
						text: string,
						values?: readonly unknown[]
					) => pool.query<T>(text, values ? [...values] : undefined)
				);
			} finally {
				await pool.end();
			}
		},
		{ scope: 'worker' }
	],

	context: async ({ browser, baseURL, standardAuthStates }, use) => {
		const context = await browser.newContext({
			baseURL,
			storageState: standardAuthStates.primary
		});
		if (baseURL) {
			await setLocaleCookie(context, baseURL);
		}
		try {
			await use(context);
		} finally {
			await context.close();
		}
	},

	other: async ({ browser, baseURL, standardAuthStates }, use) => {
		const context = await browser.newContext({
			baseURL,
			storageState: standardAuthStates.secondary
		});
		if (baseURL) {
			await setLocaleCookie(context, baseURL);
		}
		try {
			const page = await context.newPage();
			await use(page);
		} finally {
			await context.close();
		}
	},

	// biome-ignore lint/correctness/noEmptyPattern: Playwright requires destructuring the first fixture parameter.
	api: async ({}, use) => {
		let stopped = false;
		const control: StandardApiControl = {
			async stop() {
				stopped = true;
				await callApiControl('stop');
			},
			async start() {
				await callApiControl('start');
				stopped = false;
			}
		};
		try {
			await use(control);
		} finally {
			if (stopped) {
				await callApiControl('start');
			}
		}
	}
});
