import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { test as baseTest, expect } from './fixtures';
import { AppShellPage } from './pages/app-shell-page';
import { LoginPage } from './pages/login-page';
import { test } from './standard-fixtures';
import { E2E_TEST_EMAIL, E2E_TEST_EMAIL_2, E2E_TEST_PASSWORD } from './test-account';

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
	// These tests look for English text, also in a project whose playwright.config.ts sets another `uiLocale`.
	test.use({ uiLocale: 'en' });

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

	test('signs page in again after its session ended', async ({ page, signIn }) => {
		await page.goto('/todos');
		await expect(page.getByText('connect-rpc / postgres-rls')).toBeVisible();

		await page.context().clearCookies();
		await page.reload();
		await expect(page).toHaveURL(/\/login/);

		await signIn();
		await page.goto('/todos');
		await expect(page.getByText('connect-rpc / postgres-rls')).toBeVisible();
	});

	test('runs sql() again after a deadlock', async ({ sql }) => {
		// Each text is one transaction that takes both locks, in opposite order.
		const lockBoth = (first: number, second: number) =>
			sql(
				`SELECT pg_advisory_xact_lock(${first}); SELECT pg_sleep(0.3); SELECT pg_advisory_xact_lock(${second})`
			);
		await Promise.all([lockBoth(1, 2), lockBoth(2, 1)]);
	});

	test('manages organization tenant switching, invitations, roles, and personal tenant guard', async ({
		page,
		other,
		sql
	}) => {
		const runId = randomUUID().slice(0, 8);
		const orgName = `Acme Org ${runId}`;
		const otherOrgName = `Other Org ${runId}`;
		const orgSlug = `acme-org-${runId}`;
		const orgTodoTitle = `Shared org task ${runId}`;

		const created = await sql<{ id: string }>(
			'INSERT INTO app.tenants (name, slug, is_personal) VALUES ($1, $2, false) RETURNING id',
			[orgName, orgSlug]
		);
		const orgId = created.rows[0]?.id;
		expect(orgId).toBeTruthy();
		const createdOther = await sql<{ id: string }>(
			'INSERT INTO app.tenants (name, slug, is_personal) VALUES ($1, $2, false) RETURNING id',
			[otherOrgName, `other-org-${runId}`]
		);
		const otherOrgId = createdOther.rows[0]?.id;
		expect(otherOrgId).toBeTruthy();

		try {
			await sql(
				`INSERT INTO app.tenant_invitations (tenant_id, email, role, invited_by_user_id)
				 VALUES ($1, $3, 'owner', NULL), ($2, $3, 'owner', NULL)`,
				[orgId, otherOrgId, E2E_TEST_EMAIL.toLowerCase()]
			);

			// User A accepts the owner invitation on reload, switches to the org tenant via the app shell,
			// and invites User B as a member.
			await page.goto('/');
			const switcherA = page.getByRole('button', { name: 'Switch workspace' });
			await expect(switcherA).toBeVisible();
			await switcherA.click();
			await page.getByRole('menuitem', { name: new RegExp(orgName) }).click();
			await expect(switcherA).toContainText(orgName);
			await expect(page.getByRole('menu')).toBeHidden();

			await page.goto('/settings/members');
			await expect(page.getByText('Workspace Members', { exact: true })).toBeVisible();
			await page.locator('#invite-email').fill(E2E_TEST_EMAIL_2);
			await page.locator('#invite-role').selectOption('member');
			await page.getByRole('button', { name: 'Send invitation' }).click();
			await expect(page.getByText(`Invited ${E2E_TEST_EMAIL_2.toLowerCase()}.`)).toBeVisible();
			await expect(page.locator('tr', { hasText: E2E_TEST_EMAIL_2.toLowerCase() })).toBeVisible();

			// A second tab switches away and back while this tab keeps showing the org tenant. An
			// invitation from the outdated screen must not reach the tenant of the other tab.
			const secondTab = await page.context().newPage();
			await secondTab.goto('/');
			const switcherSecondTab = secondTab.getByRole('button', { name: 'Switch workspace' });
			await switcherSecondTab.click();
			await secondTab.getByRole('menuitem', { name: new RegExp(otherOrgName) }).click();
			await expect(switcherSecondTab).toContainText(otherOrgName);

			const staleEmail = `stale-${runId}@example.com`;
			await page.locator('#invite-email').fill(staleEmail);
			await page.getByRole('button', { name: 'Send invitation' }).click();
			await expect(
				page.getByText(/no longer the active one, so nothing was changed/)
			).toBeVisible();
			await expect(switcherA).toContainText(otherOrgName);
			const stale = await sql('SELECT 1 FROM app.tenant_invitations WHERE email = $1', [
				staleEmail
			]);
			expect(stale.rows).toHaveLength(0);

			await page.goto('/todos');
			await expect(page.getByText(`${otherOrgName} (@`)).toBeVisible();
			await switcherSecondTab.click();
			await secondTab.getByRole('menuitem', { name: new RegExp(orgName) }).click();
			await expect(switcherSecondTab).toContainText(orgName);
			await secondTab.close();

			const staleTodoTitle = `Stale task ${runId}`;
			await page.locator('form[action="?/create"] input[name="title"]').fill(staleTodoTitle);
			await page.locator('form[action="?/create"] button[type="submit"]').click();
			await expect(
				page.getByText(/no longer the active one, so nothing was changed/)
			).toBeVisible();
			await expect(page.getByText(`${orgName} (@`)).toBeVisible();
			const staleTodo = await sql('SELECT 1 FROM app.todos WHERE title = $1', [staleTodoTitle]);
			expect(staleTodo.rows).toHaveLength(0);
			await page.goto('/settings/members');

			// User B accepts the invitation on reload, switches to the org tenant, is denied on
			// /settings/members, and creates a TODO visible to User A inside the org tenant.
			await other.goto('/');
			const switcherB = other.getByRole('button', { name: 'Switch workspace' });
			await expect(switcherB).toBeVisible();
			await switcherB.click();
			await other.getByRole('menuitem', { name: new RegExp(orgName) }).click();
			await expect(switcherB).toContainText(orgName);

			await other.goto('/settings/members');
			await expect(other.getByText('Administrator access required')).toBeVisible();

			await other.goto('/todos');
			await other.locator('form[action="?/create"] input[name="title"]').fill(orgTodoTitle);
			await other.locator('form[action="?/create"] button[type="submit"]').click();
			await expect(other.locator('li', { hasText: orgTodoTitle })).toBeVisible();

			await page.goto('/todos');
			await expect(page.locator('li', { hasText: orgTodoTitle })).toBeVisible();

			// User A promotes User B to admin, removes User B, and cannot remove themselves as last owner.
			await page.goto('/settings/members');
			const userBRow = page.locator('tr', { hasText: E2E_TEST_EMAIL_2.toLowerCase() });
			await expect(userBRow).toBeVisible();
			await userBRow.locator('select[name="role"]').selectOption('admin');
			await userBRow.getByRole('button', { name: 'Save' }).click();
			await expect(page.getByText('Member role updated.')).toBeVisible();

			await userBRow.getByRole('button', { name: /Remove/ }).click();
			await expect(page.getByText('Member removed.')).toBeVisible();
			await expect(page.locator('tr', { hasText: E2E_TEST_EMAIL_2.toLowerCase() })).toHaveCount(0);

			const userARow = page.locator('tr', { hasText: E2E_TEST_EMAIL.toLowerCase() });
			await expect(userARow.getByRole('button', { name: /Remove/ })).toBeDisabled();

			// Personal workspace stays on /settings/members and hides the invite form.
			await switcherA.click();
			await page.getByRole('menuitem', { name: /Personal/ }).click();
			await expect(switcherA).not.toContainText(orgName);
			await expect(page).toHaveURL(/\/settings\/members$/);
			await expect(page.getByText('Personal workspace', { exact: true })).toBeVisible();
			await expect(page.locator('#invite-email')).toHaveCount(0);
		} finally {
			await sql('DELETE FROM app.tenants WHERE id = $1 OR id = $2', [orgId, otherOrgId]);
		}
	});

	test('shows the tenant of the opened page in the app shell after another tab switched it', async ({
		page,
		sql
	}) => {
		const runId = randomUUID().slice(0, 8);
		const [first, second] = [`First Org ${runId}`, `Second Org ${runId}`];
		const switcherOf = (tab: Page) => tab.getByRole('button', { name: 'Switch workspace' });
		const switchTo = async (tab: Page, name: string) => {
			await switcherOf(tab).click();
			await tab.getByRole('menuitem', { name: new RegExp(name) }).click();
			await expect(switcherOf(tab)).toContainText(name);
		};

		try {
			await sql(
				`WITH created AS (
					INSERT INTO app.tenants (name, slug, is_personal)
					VALUES ($1, $2, false), ($3, $4, false) RETURNING id
				)
				INSERT INTO app.tenant_invitations (tenant_id, email, role, invited_by_user_id)
				SELECT id, $5, 'owner', NULL FROM created`,
				[first, `first-org-${runId}`, second, `second-org-${runId}`, E2E_TEST_EMAIL.toLowerCase()]
			);
			await page.goto('/');
			await switchTo(page, first);
			const otherTab = await page.context().newPage();
			await otherTab.goto('/');
			await switchTo(otherTab, second);

			// Follow links inside the app: a full page load would always show the active tenant.
			await page.getByRole('link', { name: 'TODO Sample' }).click();
			await expect(page.getByText(`${second} (@`)).toBeVisible();
			await expect(switcherOf(page)).toContainText(second);

			// A link that changes only the query must update the shell and the page together, too.
			const title = page.locator('form[action="?/create"] input[name="title"]');
			await title.fill(`Typed for ${second}`);
			await switchTo(otherTab, first);
			await page.evaluate(() => {
				const link = document.createElement('a');
				link.href = '/todos?view=all';
				link.textContent = 'Query link';
				document.querySelector('main')?.prepend(link);
			});
			await page.getByRole('link', { name: 'Query link' }).click();
			await expect(switcherOf(page)).toContainText(first);
			await expect(page.getByText(`${first} (@`)).toBeVisible();
			await expect(title).toHaveValue(''); // what was typed for the other tenant must not be sent to this one
		} finally {
			await sql('DELETE FROM app.tenants WHERE name IN ($1, $2)', [first, second]);
		}
	});
});

test.describe('Standard fixtures UI locale option', () => {
	test.use({ uiLocale: 'ja' });

	test('applies uiLocale to both page and other contexts', async ({ page, other }) => {
		await page.goto('/');
		await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
		await other.goto('/');
		await expect(other.locator('html')).toHaveAttribute('lang', 'ja');
	});
});
