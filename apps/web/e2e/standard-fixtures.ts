import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type Browser, type BrowserContext, type Page, request } from '@playwright/test';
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

export interface StandardApiControl {
	stop(): Promise<void>;
	start(): Promise<void>;
}

export type SqlQueryFn = <T extends QueryResultRow = Record<string, unknown>>(
	text: string,
	values?: readonly unknown[]
) => Promise<QueryResult<T>>;

export interface StandardTestOptions {
	uiLocale: string;
}

interface StandardTestFixtures extends StandardTestOptions {
	other: Page;
	signIn: () => Promise<void>;
	api: StandardApiControl;
	_standardRunOnly: undefined;
}

interface StandardWorkerFixtures {
	sql: SqlQueryFn;
}

interface Account {
	email: string;
	password: string;
}

const USER_A: Account = { email: E2E_TEST_EMAIL, password: E2E_TEST_PASSWORD };
const USER_B: Account = { email: E2E_TEST_EMAIL_2, password: E2E_TEST_PASSWORD_2 };

const DEFAULT_LOCALE = 'en';

// `LoginPage.signInWithEmail` waits up to 15 seconds when Better Auth's sign-in limit is reached.
const SIGN_IN_TIMEOUT_MS = 60_000;

/** SQLSTATE of a statement that PostgreSQL ended to resolve a deadlock. */
const DEADLOCK_DETECTED = '40P01';
const DEADLOCK_ATTEMPTS = 3;

async function setLocaleCookie(
	context: BrowserContext,
	baseURL: string | undefined,
	locale = DEFAULT_LOCALE
): Promise<void> {
	if (!baseURL) {
		throw new Error('playwright.config.ts must set `baseURL` for the Standard fixtures.');
	}
	await context.addCookies([{ name: 'PARAGLIDE_LOCALE', value: locale, url: baseURL }]);
}

/** `/` redirects to `/login` without a session. (The app does not expose Better Auth's `get-session`.) */
async function hasSession(baseURL: string | undefined, storageState: string): Promise<boolean> {
	const app = await request.newContext({ baseURL, storageState });
	try {
		const response = await app.get('/', { maxRedirects: 0 });
		return response.status() === 200;
	} finally {
		await app.dispose();
	}
}

/**
 * Returns the file with the saved session of `account`. It signs in through the login form only when
 * this run has no session yet or a test has signed the account out, because Better Auth allows three
 * sign-ins per 10 seconds. The file is in the project's `outputDir`, which Playwright empties before
 * every run and which each `--parallel` group has for itself.
 */
async function signedInState(
	browser: Browser,
	baseURL: string | undefined,
	account: Account
): Promise<string> {
	const path = join(test.info().project.outputDir, '.auth', `${account.email}.json`);
	if (existsSync(path) && (await hasSession(baseURL, path))) {
		return path;
	}
	// `storageState: undefined` keeps an existing session out of the new one.
	const context = await browser.newContext({ baseURL, storageState: undefined });
	try {
		await setLocaleCookie(context, baseURL);
		const page = await context.newPage();
		const loginPage = new LoginPage(page);
		await loginPage.goto();
		await loginPage.signInWithEmail(account.email, account.password);
		await expect(page).toHaveURL(/\/$/);
		await context.storageState({ path });
		// Otherwise every test would silently sign in again and wait for the sign-in limit.
		expect(await hasSession(baseURL, path), 'the saved session can be reused').toBe(true);
		return path;
	} finally {
		await context.close();
	}
}

/** Runs `query` again after a deadlock. PostgreSQL has rolled its transaction back, so nothing is applied twice. */
async function retryDeadlock<T>(query: () => Promise<T>): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await query();
		} catch (error) {
			const deadlock = (error as { code?: unknown }).code === DEADLOCK_DETECTED;
			if (!deadlock || attempt === DEADLOCK_ATTEMPTS) {
				throw error;
			}
		}
	}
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
 * Shared Playwright fixtures for Standard full-stack E2E specs (`bun run test:e2e:standard`). In every
 * other run the tests that use them are skipped, so a spec needs no `test.skip` of its own:
 * - `uiLocale` sets the `PARAGLIDE_LOCALE` cookie for `page` and `other` (`'en'` by default).
 *   Override it in `playwright.config.ts` (`use: { uiLocale: 'ja' }`) or in a spec (`test.use({ uiLocale: 'ja' })`).
 * - `page` is already signed in as User A (`E2E_TEST_EMAIL`) with `PARAGLIDE_LOCALE` set to `uiLocale`.
 *   `test.use({ storageState: { cookies: [], origins: [] } })` gives a signed-out page instead.
 * - `other` is a second signed-in page for User B (`E2E_TEST_EMAIL_2`, another tenant) with the same `uiLocale`.
 * - `signIn()` signs `page` in again as User A after the test has ended the session, for example with
 *   `page.context().clearCookies()`. It does not navigate, like a sign-in in another tab.
 * - `api.stop()` / `api.start()` stop and restart this group's Rust API (always restarted on teardown).
 * - `sql(text, values)` queries PostgreSQL as the schema owner (`migrator`) for arrange/assert steps. It runs
 *   again after a deadlock: a `TRUNCATE` can meet a request that the page of the previous test left running.
 */
export const test = base.extend<StandardTestFixtures, StandardWorkerFixtures>({
	uiLocale: [DEFAULT_LOCALE, { option: true }],

	_standardRunOnly: [
		// biome-ignore lint/correctness/noEmptyPattern: Playwright requires destructuring the first fixture parameter.
		async ({}, use, testInfo) => {
			testInfo.skip(
				process.env.STANDARD_E2E_REQUIRED !== 'true',
				'Runs only in a Standard run (bun run test:e2e:standard, or STANDARD_E2E_REQUIRED=true)'
			);
			await use(undefined);
		},
		{ auto: true }
	],

	storageState: [
		// Playwright's own automatic fixtures come first and need this one, so it waits for `_standardRunOnly`
		// itself: a test that is skipped must not sign in.
		async ({ browser, baseURL, _standardRunOnly }, use) => {
			await use(await signedInState(browser, baseURL, USER_A));
		},
		{ scope: 'test', timeout: SIGN_IN_TIMEOUT_MS }
	],

	context: async ({ context, baseURL, uiLocale }, use) => {
		await setLocaleCookie(context, baseURL, uiLocale);
		await use(context);
	},

	other: [
		async ({ browser, baseURL, uiLocale }, use) => {
			const storageState = await signedInState(browser, baseURL, USER_B);
			const context = await browser.newContext({ baseURL, storageState });
			try {
				await setLocaleCookie(context, baseURL, uiLocale);
				await use(await context.newPage());
			} finally {
				await context.close();
			}
		},
		{ scope: 'test', timeout: SIGN_IN_TIMEOUT_MS }
	],

	signIn: async ({ browser, page, baseURL, uiLocale }, use) => {
		await use(async () => {
			const saved = await readFile(await signedInState(browser, baseURL, USER_A), 'utf8');
			await page.context().addCookies(JSON.parse(saved).cookies);
			await setLocaleCookie(page.context(), baseURL, uiLocale);
		});
	},

	sql: [
		// biome-ignore lint/correctness/noEmptyPattern: Playwright requires destructuring the first fixture parameter.
		async ({}, use) => {
			const connectionString = process.env.MIGRATOR_DATABASE_URL?.trim();
			if (!connectionString) {
				throw new Error(
					'sql() requires MIGRATOR_DATABASE_URL (run via bun run test:e2e:standard).'
				);
			}
			// Lazy import so Light projects that prune `pg` can still load Playwright config/specs cleanly.
			const { Pool } = await import('pg');
			const pool = new Pool({ connectionString, max: 2 });
			try {
				await use(
					<T extends QueryResultRow = Record<string, unknown>>(
						text: string,
						values?: readonly unknown[]
					) => retryDeadlock(() => pool.query<T>(text, values ? [...values] : undefined))
				);
			} finally {
				await pool.end();
			}
		},
		{ scope: 'worker' }
	],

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
