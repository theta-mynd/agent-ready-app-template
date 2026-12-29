import type { Locator, Page } from '@playwright/test';

const SIGN_IN_PATH = '/api/auth/sign-in/email';

export type ThemeOption = 'Light' | 'Dark' | 'System';
export type LanguageOption = 'English' | '日本語';

export class LoginPage {
	readonly page: Page;
	readonly html: Locator;
	readonly heading: Locator;
	readonly googleSignInButton: Locator;
	readonly cognitoSignInButton: Locator;
	readonly localLoginSeparator: Locator;
	readonly themeToggleButton: Locator;
	readonly languageToggleButton: Locator;
	readonly emailInput: Locator;
	readonly passwordInput: Locator;
	readonly emailSignInButton: Locator;
	readonly errorAlert: Locator;

	constructor(page: Page) {
		this.page = page;
		this.html = page.locator('html');
		this.heading = page.getByText('Welcome back');
		this.googleSignInButton = page.getByRole('button', { name: 'Sign in with Google' });
		this.cognitoSignInButton = page.getByRole('button', { name: 'Sign in with Cognito' });
		this.localLoginSeparator = page.getByText('Local / E2E Test Login');
		this.themeToggleButton = page.getByRole('button', {
			name: /^(Toggle theme|テーマを切り替え)$/
		});
		this.languageToggleButton = page.getByRole('button', {
			name: /^(Change language|言語を切り替え)$/
		});
		this.emailInput = page.getByLabel(/^(Email|メールアドレス)$/);
		this.passwordInput = page.getByLabel(/^(Password|パスワード)$/);
		this.emailSignInButton = page.getByRole('button', {
			name: /^(Sign in with Email|メールアドレスでサインイン)$/
		});
		this.errorAlert = page.getByRole('alert').filter({
			hasText: /Authentication error|認証エラー/
		});
	}

	async goto(): Promise<void> {
		// Wait for SvelteKit's dynamic client chunks to finish loading so the login form is hydrated
		// before Playwright fills and submits it on a cold browser.
		await this.page.goto('/login', { waitUntil: 'networkidle' });
	}

	themeMenuItem(option: ThemeOption): Locator {
		return this.page.getByRole('menuitem', { name: option });
	}

	languageMenuItem(option: LanguageOption): Locator {
		return this.page.getByRole('menuitem', { name: option });
	}

	async selectTheme(option: ThemeOption): Promise<void> {
		await this.themeToggleButton.click();
		await this.themeMenuItem(option).click();
	}

	async selectLanguage(option: LanguageOption): Promise<void> {
		await this.languageToggleButton.click();
		await this.languageMenuItem(option).click();
	}

	async signInWithEmail(email: string, password: string): Promise<void> {
		// Better Auth rate-limits `/api/auth/sign-in/email` to 3 requests per 10 seconds by default,
		// so consecutive E2E specs or retries can hit 429: wait as long as the response asks and retry once.
		for (let attempt = 1; ; attempt++) {
			await this.emailInput.fill(email);
			await this.passwordInput.fill(password);
			const response = this.page.waitForResponse((r) => new URL(r.url()).pathname === SIGN_IN_PATH);
			const loaded = this.page.waitForEvent('load');
			// A refused or rate-limited sign-in starts no page load.
			loaded.catch(() => undefined);
			await this.emailSignInButton.click();
			const result = await response;
			if (result.ok()) {
				await loaded;
				return;
			}
			if (result.status() !== 429 || attempt === 2) {
				return;
			}
			const retryAfter = Number(result.headers()['x-retry-after']) || 10;
			await this.page.waitForTimeout(Math.min(retryAfter + 1, 15) * 1000);
		}
	}
}
