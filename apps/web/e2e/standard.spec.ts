import { randomUUID } from 'node:crypto';
import { test as baseTest, expect } from './fixtures';
import { AppShellPage } from './pages/app-shell-page';
import { LoginPage } from './pages/login-page';
import { test } from './standard-fixtures';
import { E2E_TEST_EMAIL, E2E_TEST_PASSWORD } from './test-account';

// Same switch as playwright.config.ts: only an explicit STANDARD_E2E_REQUIRED=true run starts the server
// against the PostgreSQL `auth` schema and the Rust API, so `.env` alone never enables this suite.
const STANDARD_E2E_REQUIRED = process.env.STANDARD_E2E_REQUIRED === 'true';

baseTest.describe('Standard architecture full-stack E2E (BFF + Rust API + PostgreSQL)', () => {
	baseTest.skip(
		!STANDARD_E2E_REQUIRED,
		'Runs only with STANDARD_E2E_REQUIRED=true (Standard stack: AUTH_DATABASE_URL, API_BASE_URL and INTERNAL_API_JWT_SECRET set, PostgreSQL and the Rust API running)'
	);

	baseTest(
		'GET /api/health reports Standard architecture with configured API and Auth DB',
		async ({ request }) => {
			const response = await request.get('/api/health');
			expect(response.status()).toBe(200);
			expect(response.headers()['x-content-type-options']).toBe('nosniff');
			expect(response.headers()['x-frame-options']).toBe('DENY');
			expect(response.headers()['cache-control']).toBe('no-store');

			const body = (await response.json()) as Record<string, unknown>;
			expect(body).toEqual({
				status: 'ok',
				architecture: 'standard',
				api: 'configured',
				authDb: 'configured'
			});
		}
	);

	baseTest('signs in through the login form and reaches the app shell', async ({ page }) => {
		const loginPage = new LoginPage(page);
		const appShell = new AppShellPage(page);

		await loginPage.goto();
		await loginPage.signInWithEmail(E2E_TEST_EMAIL, E2E_TEST_PASSWORD);
		await expect(page).toHaveURL(/\/$/);
		await expect(appShell.breadcrumbItem('Overview')).toBeVisible();
	});
});

test.describe('Standard architecture authenticated fixtures (RLS, SQL & API outage)', () => {
	test.skip(
		!STANDARD_E2E_REQUIRED,
		'Runs only with STANDARD_E2E_REQUIRED=true (Standard stack: AUTH_DATABASE_URL, API_BASE_URL and INTERNAL_API_JWT_SECRET set, PostgreSQL and the Rust API running)'
	);

	test('persists TODO CRUD across reloads and isolates tenants via PostgreSQL RLS', async ({
		page,
		other,
		sql
	}) => {
		const runId = randomUUID().slice(0, 8);
		const userATodoTitle = `Standard E2E User A task ${runId}`;
		const userBTodoTitle = `Standard E2E User B task ${runId}`;

		const userAInput = page.locator('form[action="?/create"] input[name="title"]');
		const userASubmit = page.locator('form[action="?/create"] button[type="submit"]');
		const userBInput = other.locator('form[action="?/create"] input[name="title"]');
		const userBSubmit = other.locator('form[action="?/create"] button[type="submit"]');

		// 1. User A (`page`) creates a todo and verifies it persists across reload and in PostgreSQL.
		await page.goto('/todos');
		await expect(page.getByText('connect-rpc / postgres-rls')).toBeVisible();
		await expect(page.getByText('Connect RPC API connection issue')).toBeHidden();

		await userAInput.fill(userATodoTitle);
		await userASubmit.click();
		await expect(page.locator('li', { hasText: userATodoTitle })).toBeVisible();

		await page.reload();
		await expect(page.locator('li', { hasText: userATodoTitle })).toBeVisible();

		const inserted = await sql<{ title: string }>('SELECT title FROM app.todos WHERE title = $1', [
			userATodoTitle
		]);
		expect(inserted.rows).toHaveLength(1);

		// 2. User B (`other`, separate tenant) cannot see User A's todo, creates and deletes their own.
		await other.goto('/todos');
		await expect(other.getByText('connect-rpc / postgres-rls')).toBeVisible();
		await expect(other.getByText('Connect RPC API connection issue')).toBeHidden();
		await expect(other.locator('li', { hasText: userATodoTitle })).toHaveCount(0);

		await userBInput.fill(userBTodoTitle);
		await userBSubmit.click();
		await expect(other.locator('li', { hasText: userBTodoTitle })).toBeVisible();

		await other.reload();
		await expect(other.locator('li', { hasText: userBTodoTitle })).toBeVisible();
		await expect(other.locator('li', { hasText: userATodoTitle })).toHaveCount(0);

		await other
			.locator('li', { hasText: userBTodoTitle })
			.getByRole('button', { name: 'Delete task' })
			.click();
		await expect(other.locator('li', { hasText: userBTodoTitle })).toHaveCount(0);

		await other.reload();
		await expect(other.locator('li', { hasText: userBTodoTitle })).toHaveCount(0);

		// 3. User A's todo survived untouched; delete it and verify deletion persists in UI and DB.
		await page.reload();
		await expect(page.locator('li', { hasText: userATodoTitle })).toBeVisible();
		await expect(page.locator('li', { hasText: userBTodoTitle })).toHaveCount(0);

		await page
			.locator('li', { hasText: userATodoTitle })
			.getByRole('button', { name: 'Delete task' })
			.click();
		await expect(page.locator('li', { hasText: userATodoTitle })).toHaveCount(0);

		const remaining = await sql<{ count: string }>(
			'SELECT count(*)::text AS count FROM app.todos WHERE title IN ($1, $2)',
			[userATodoTitle, userBTodoTitle]
		);
		expect(remaining.rows[0]?.count).toBe('0');
	});

	test('shows a connection issue while the API is stopped and recovers once restarted', async ({
		page,
		api
	}) => {
		await page.goto('/todos');
		await expect(page.getByText('connect-rpc / postgres-rls')).toBeVisible();

		await api.stop();
		await page.reload();
		await expect(page.getByText('Connect RPC API connection issue')).toBeVisible();

		await api.start();
		await page.reload();
		await expect(page.getByText('connect-rpc / postgres-rls')).toBeVisible();
		await expect(page.getByText('Connect RPC API connection issue')).toBeHidden();
	});
});
