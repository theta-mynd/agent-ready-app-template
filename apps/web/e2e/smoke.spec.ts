import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { envFileValue } from './env-file';
import { expect, test } from './fixtures';
import { AppShellPage } from './pages/app-shell-page';
import { LoginPage } from './pages/login-page';
import { E2E_TEST_EMAIL, E2E_TEST_PASSWORD } from './test-account';

// Same fixed test-only credentials as the E2E server in playwright.config.ts.
const E2E_EMAIL = E2E_TEST_EMAIL;
const E2E_PASSWORD = E2E_TEST_PASSWORD;

type Architecture = 'light' | 'standard';

/**
 * The architecture the E2E server serves. `bun run init` (and the scaffold) removes the unused BFF
 * adapter directory and locks `backend.ts` to the kept one, so a project with only one of them always
 * serves it. The multi-variant template repository keeps both and picks one the way the server does:
 * `ARCHITECTURE_VARIANT` from the shell, then from `apps/web/.env`, otherwise Light.
 */
function expectedArchitecture(): Architecture {
	const hasAdapter = (variant: Architecture) =>
		existsSync(fileURLToPath(new URL(`../src/lib/server/${variant}`, import.meta.url)));
	const hasLight = hasAdapter('light');
	if (hasLight !== hasAdapter('standard')) {
		return hasLight ? 'light' : 'standard';
	}
	const raw =
		process.env.ARCHITECTURE_VARIANT?.trim() || envFileValue('ARCHITECTURE_VARIANT') || '';
	return raw.trim().toLowerCase() === 'standard' ? 'standard' : 'light';
}

const ARCHITECTURE = expectedArchitecture();
const ARCHITECTURE_TITLE = ARCHITECTURE === 'standard' ? 'Standard' : 'Light';

test.describe(`${ARCHITECTURE_TITLE} architecture smoke tests`, () => {
	test(`GET /api/health returns 200 with ${ARCHITECTURE} architecture status`, async ({
		request
	}) => {
		const response = await request.get('/api/health');
		expect(response.status()).toBe(200);
		expect(response.headers()['x-content-type-options']).toBe('nosniff');
		expect(response.headers()['x-frame-options']).toBe('DENY');
		expect(response.headers()['cache-control']).toBe('no-store');

		const body = (await response.json()) as Record<string, unknown>;
		expect(body.status).toBe('ok');
		expect(body.architecture).toBe(ARCHITECTURE);
		// Each architecture reports its own fields (`BackendHealthResponse` in src/lib/server/types.ts).
		if (ARCHITECTURE === 'light') {
			expect(Object.keys(body).sort()).toEqual(['architecture', 'firestore', 'status']);
			expect(['emulator', 'cloud', 'unconfigured']).toContain(body.firestore);
		} else {
			expect(Object.keys(body).sort()).toEqual(['api', 'architecture', 'authDb', 'status']);
			expect(['configured', 'unconfigured']).toContain(body.api);
			expect(['configured', 'unconfigured']).toContain(body.authDb);
		}
	});

	test('unauthenticated / redirects to /login', async ({ page }) => {
		const loginPage = new LoginPage(page);

		const response = await page.goto('/');
		expect(response?.headers()['x-content-type-options']).toBe('nosniff');
		expect(response?.headers()['x-frame-options']).toBe('DENY');
		expect(response?.headers()['referrer-policy']).toBe('strict-origin-when-cross-origin');
		expect(response?.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
		await expect(page).toHaveURL(/\/login$/);
		await expect(loginPage.heading).toBeVisible();
		await expect(loginPage.emailSignInButton).toBeVisible();
		await expect(loginPage.googleSignInButton).toBeHidden();
		await expect(loginPage.cognitoSignInButton).toBeHidden();
	});

	test('login page explains a refused OAuth callback without echoing the error code', async ({
		page
	}) => {
		const loginPage = new LoginPage(page);

		await loginPage.goto();
		await expect(loginPage.heading).toBeVisible();
		await expect(loginPage.errorAlert).toBeHidden();

		await page.goto('/login?error=account_not_linked');
		await expect(loginPage.errorAlert).toContainText(
			'This sign-in method could not be used for this email address.'
		);

		// Any other code gets the generic message; the raw value is not rendered.
		await page.goto('/login?error=unexpected_code_123&error_description=some-description');
		await expect(loginPage.errorAlert).toContainText('Sign-in failed.');
		await expect(page.locator('body')).not.toContainText('unexpected_code_123');
		await expect(page.locator('body')).not.toContainText('some-description');
		await expect(loginPage.emailSignInButton).toBeVisible();
	});

	test('login, theme switching, navigation, and sign out work end-to-end', async ({ page }) => {
		const loginPage = new LoginPage(page);
		const appShell = new AppShellPage(page);

		await loginPage.goto();

		await loginPage.selectTheme('Dark');
		await expect(loginPage.html).toHaveClass(/\bdark\b/);

		await loginPage.selectTheme('Light');
		await expect(loginPage.html).not.toHaveClass(/\bdark\b/);

		await loginPage.selectTheme('System');
		await expect(loginPage.themeMenuItem('System')).toBeHidden();

		await loginPage.signInWithEmail(E2E_EMAIL, E2E_PASSWORD);

		await expect(page).toHaveURL(/\/$/);
		await expect(appShell.breadcrumbItem('Overview')).toBeVisible();
		await expect(appShell.userMenuTrigger()).toBeVisible();

		await appShell.navigateToLicenses();
		await expect(page).toHaveURL(/\/licenses$/);
		await expect(appShell.breadcrumbItem('Licenses')).toBeVisible();

		// Changing only the URL query must keep the mounted page and its input state intact.
		const licenseSearch = page.locator('input[type="search"]');
		await licenseSearch.fill('svelte');
		await page.evaluate(() => {
			const link = document.createElement('a');
			link.href = '/licenses?page=2';
			link.textContent = 'Query navigation check';
			document.querySelector('main')?.append(link);
		});
		await page.getByRole('link', { name: 'Query navigation check' }).click();
		await expect(page).toHaveURL(/\/licenses\?page=2$/);
		await expect(licenseSearch).toHaveValue('svelte');

		await appShell.selectTheme('Dark');
		await expect(appShell.html).toHaveClass(/\bdark\b/);

		await appShell.signOut();
		await expect(page).toHaveURL(/\/login$/);

		await page.goto('/');
		await expect(page).toHaveURL(/\/login$/);
	});

	test('language switching persists via cookie across login and app shell', async ({ page }) => {
		const loginPage = new LoginPage(page);
		const appShell = new AppShellPage(page);

		await loginPage.goto();
		await expect(loginPage.html).toHaveAttribute('lang', 'en');
		await expect(loginPage.heading).toBeVisible();

		await loginPage.selectLanguage('日本語');
		await expect(loginPage.html).toHaveAttribute('lang', 'ja');
		await expect(page.getByText('E2E テストアカウントでサインインしてください')).toBeVisible();

		await page.reload();
		await expect(loginPage.html).toHaveAttribute('lang', 'ja');
		await expect(page.getByText('E2E テストアカウントでサインインしてください')).toBeVisible();

		await loginPage.signInWithEmail(E2E_EMAIL, E2E_PASSWORD);
		await expect(page).toHaveURL(/\/$/);
		await expect(appShell.html).toHaveAttribute('lang', 'ja');
		await expect(appShell.breadcrumbItem('概要')).toBeVisible();

		await appShell.selectLanguage('English');
		await expect(appShell.html).toHaveAttribute('lang', 'en');
		await expect(appShell.breadcrumbItem('Overview')).toBeVisible();
	});

	test('detects Japanese locale from Accept-Language header on first SSR load', async ({
		browser
	}) => {
		const context = await browser.newContext({ locale: 'ja-JP' });
		const page = await context.newPage();
		try {
			await page.goto('/login');
			await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
			await expect(page.getByText('E2E テストアカウントでサインインしてください')).toBeVisible();
		} finally {
			await context.close();
		}
	});
});
