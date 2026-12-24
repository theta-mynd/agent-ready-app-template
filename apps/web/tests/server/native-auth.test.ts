import { betterAuth } from 'better-auth';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	buildSharedAuthOptions,
	STATELESS_ACCOUNT_OPTIONS,
	STATELESS_AUTH_DATABASE_HOOKS
} from '#lib/server/auth.js';
import type { ResolvedServerConfig } from '#lib/server/env.js';
import {
	buildNativeCallbackDeepLink,
	DEFAULT_DEV_NATIVE_DEEP_LINK_SCHEME,
	describeIgnoredNativeDeepLinkScheme,
	extractAuthCallbackProvider,
	NATIVE_BRIDGE_CSP,
	NATIVE_OAUTH_STATE_PREFIX,
	parseNativeDeepLinkScheme,
	renderNativeCallbackBridgeResponse
} from '#lib/server/native-auth.js';
import { applySecurityHeaders } from '#lib/server/security-headers.js';

const APP_ORIGIN = 'https://app.example.com';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

function makeConfig(overrides: Partial<ResolvedServerConfig> = {}): ResolvedServerConfig {
	return {
		architectureVariant: 'light',
		appUrl: APP_ORIGIN,
		betterAuthUrl: APP_ORIGIN,
		betterAuthSecret: 'unit-test-only-secret-000000000000',
		betterAuthSecretConfigured: true,
		googleClientId: 'google-client-id.apps.googleusercontent.com',
		googleClientSecret: 'google-client-secret',
		googleOAuthConfigured: true,
		cognitoClientId: '',
		cognitoClientSecret: '',
		cognitoDomain: '',
		cognitoRegion: '',
		cognitoUserPoolId: '',
		cognitoConfigured: false,
		cognitoPasskeyManagementEnabled: false,
		microsoftClientId: '',
		microsoftClientSecret: '',
		microsoftTenantId: '',
		microsoftAuthority: 'https://login.microsoftonline.com',
		microsoftConfigured: false,
		addressHeader: '',
		ipAddressHeaders: ['x-forwarded-for', 'x-client-ip'],
		nativeDeepLinkScheme: 'myapp',
		authAccessMode: 'allowlist',
		allowedEmails: ['desktop@example.com'],
		allowedDomains: [],
		enableE2ePasswordAuth: false,
		e2eTestEmail: 'e2e@example.com',
		e2eTestPassword: 'e2e-test-password-1234',
		enableMockScreens: false,
		appStage: '',
		googleCloudProject: '',
		firestoreEmulatorHost: '',
		authDatabaseUrl: '',
		authDatabaseConfigured: false,
		apiBaseUrl: '',
		apiConfigured: false,
		apiAudience: '',
		internalApiJwtSecret: 'unit-test-only-internal-jwt-secret-32b',
		internalApiJwtSecretConfigured: true,
		...overrides
	};
}

function base64Url(value: unknown): string {
	return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function fakeIdToken(claims: Record<string, unknown>): string {
	return `${base64Url({ alg: 'RS256', typ: 'JWT' })}.${base64Url(claims)}.signature`;
}

function cookieHeader(response: Response): string {
	return response.headers
		.getSetCookie()
		.map((cookie) => cookie.split(';')[0])
		.join('; ');
}

describe('parseNativeDeepLinkScheme', () => {
	it('defaults to the template scheme in development and disables the bridge in production when unset', () => {
		expect(parseNativeDeepLinkScheme('', false)).toBe(DEFAULT_DEV_NATIVE_DEEP_LINK_SCHEME);
		expect(parseNativeDeepLinkScheme(undefined, false)).toBe(DEFAULT_DEV_NATIVE_DEEP_LINK_SCHEME);
		expect(parseNativeDeepLinkScheme('', true)).toBeNull();
		expect(parseNativeDeepLinkScheme(undefined, true)).toBeNull();
	});

	it('normalizes valid custom schemes and rejects web, dangerous, or placeholder schemes', () => {
		expect(parseNativeDeepLinkScheme('  My-App.Native+1  ', true)).toBe('my-app.native+1');
		expect(parseNativeDeepLinkScheme('myapp', false)).toBe('myapp');

		for (const rejected of [
			'http',
			'https',
			'javascript',
			'data',
			'vbscript',
			'file',
			'blob',
			'about',
			'mailto',
			'tel',
			'your-app-scheme',
			'CHANGE_ME_SCHEME',
			'a',
			'1invalid',
			'bad_scheme',
			'bad://scheme'
		]) {
			expect(parseNativeDeepLinkScheme(rejected, true), rejected).toBeNull();
			expect(parseNativeDeepLinkScheme(rejected, false), rejected).toBeNull();
		}
	});
});

describe('extractAuthCallbackProvider', () => {
	it('extracts a single provider segment under /api/auth/callback/', () => {
		expect(extractAuthCallbackProvider('/api/auth/callback/google')).toBe('google');
		expect(extractAuthCallbackProvider('/api/auth/callback/cognito')).toBe('cognito');
		expect(extractAuthCallbackProvider('/api/auth/callback/microsoft')).toBe('microsoft');

		expect(extractAuthCallbackProvider('/api/auth/callback/')).toBeNull();
		expect(extractAuthCallbackProvider('/api/auth/callback/google/extra')).toBeNull();
		expect(extractAuthCallbackProvider('/api/auth/callback/google%2fextra')).toBeNull();
		expect(extractAuthCallbackProvider('/api/auth/sign-in/social')).toBeNull();
	});
});

describe('buildNativeCallbackDeepLink', () => {
	it('unwraps prefixed state and forwards only allowlisted OAuth parameters', () => {
		for (const provider of ['google', 'cognito', 'microsoft']) {
			const url = new URL(
				`${APP_ORIGIN}/api/auth/callback/${provider}?code=auth-code-1&state=${NATIVE_OAUTH_STATE_PREFIX}rawState123&session_state=ignored&extra=dropped`
			);
			const deepLink = buildNativeCallbackDeepLink(url, provider, 'myapp');
			expect(deepLink).toBe(`myapp://auth/callback/${provider}?state=rawState123&code=auth-code-1`);
		}
	});

	it('forwards the RFC 9207 issuer together with the code', () => {
		const url = new URL(
			`${APP_ORIGIN}/api/auth/callback/google?state=${NATIVE_OAUTH_STATE_PREFIX}rawState123&code=c1&iss=${encodeURIComponent('https://accounts.google.com')}`
		);
		expect(buildNativeCallbackDeepLink(url, 'google', 'myapp')).toBe(
			'myapp://auth/callback/google?state=rawState123&code=c1&iss=https%3A%2F%2Faccounts.google.com'
		);
	});

	it('forwards IdP error callbacks back to the desktop window when state is tagged', () => {
		const url = new URL(
			`${APP_ORIGIN}/api/auth/callback/microsoft?error=access_denied&error_description=User+cancelled&state=${NATIVE_OAUTH_STATE_PREFIX}rawState999`
		);
		const deepLink = buildNativeCallbackDeepLink(url, 'microsoft', 'myapp');
		expect(deepLink).toBe(
			'myapp://auth/callback/microsoft?state=rawState999&error=access_denied&error_description=User+cancelled'
		);
	});

	it('returns null for regular web callbacks and malformed or unsupported inputs', () => {
		// Regular browser callback (no desktop prefix)
		expect(
			buildNativeCallbackDeepLink(
				new URL(`${APP_ORIGIN}/api/auth/callback/google?code=c1&state=regularState`),
				'google',
				'myapp'
			)
		).toBeNull();

		// Missing or empty unwrapped state
		expect(
			buildNativeCallbackDeepLink(
				new URL(`${APP_ORIGIN}/api/auth/callback/google?code=c1`),
				'google',
				'myapp'
			)
		).toBeNull();
		expect(
			buildNativeCallbackDeepLink(
				new URL(
					`${APP_ORIGIN}/api/auth/callback/google?code=c1&state=${NATIVE_OAUTH_STATE_PREFIX}`
				),
				'google',
				'myapp'
			)
		).toBeNull();

		// Duplicate state parameters (HTTP parameter pollution)
		expect(
			buildNativeCallbackDeepLink(
				new URL(
					`${APP_ORIGIN}/api/auth/callback/google?code=c1&state=${NATIVE_OAUTH_STATE_PREFIX}a&state=${NATIVE_OAUTH_STATE_PREFIX}b`
				),
				'google',
				'myapp'
			)
		).toBeNull();

		// State with whitespace or control characters
		expect(
			buildNativeCallbackDeepLink(
				new URL(
					`${APP_ORIGIN}/api/auth/callback/google?code=c1&state=${encodeURIComponent(`${NATIVE_OAUTH_STATE_PREFIX}bad state`)}`
				),
				'google',
				'myapp'
			)
		).toBeNull();

		// Unsupported provider or invalid scheme
		expect(
			buildNativeCallbackDeepLink(
				new URL(
					`${APP_ORIGIN}/api/auth/callback/github?code=c1&state=${NATIVE_OAUTH_STATE_PREFIX}ok`
				),
				'github',
				'myapp'
			)
		).toBeNull();
		expect(
			buildNativeCallbackDeepLink(
				new URL(
					`${APP_ORIGIN}/api/auth/callback/google?code=c1&state=${NATIVE_OAUTH_STATE_PREFIX}ok`
				),
				'google',
				'javascript'
			)
		).toBeNull();
	});
});

describe('renderNativeCallbackBridgeResponse', () => {
	it('renders a script-free, no-store handoff page with HTML-escaped deep link', async () => {
		const deepLink = 'myapp://auth/callback/microsoft?state=abc&code=123';
		const rawResponse = renderNativeCallbackBridgeResponse(deepLink);
		const secured = applySecurityHeaders(
			rawResponse,
			new URL(`${APP_ORIGIN}/api/auth/callback/microsoft`),
			{
				isDev: false,
				isApi: true,
				contentSecurityPolicy: NATIVE_BRIDGE_CSP,
				referrerPolicy: 'no-referrer'
			}
		);

		expect(secured.status).toBe(200);
		expect(secured.headers.get('content-type')).toBe('text/html; charset=utf-8');
		expect(secured.headers.get('cache-control')).toBe('no-store');
		expect(secured.headers.get('referrer-policy')).toBe('no-referrer');
		expect(secured.headers.get('content-security-policy')).toBe(NATIVE_BRIDGE_CSP);
		expect(secured.headers.get('x-frame-options')).toBe('DENY');

		const html = await secured.text();
		expect(html).not.toContain('<script');
		expect(html).toContain('href="myapp://auth/callback/microsoft?state=abc&amp;code=123"');
	});

	it('leaves the browser only on an explicit click, never by itself', async () => {
		const deepLink = 'myapp://auth/callback/google?state=abc&code=123';
		const html = await renderNativeCallbackBridgeResponse(deepLink).text();

		// No automatic forward: the person confirms that they started this sign-in.
		expect(html.toLowerCase()).not.toContain('http-equiv="refresh"');
		expect(html).not.toMatch(/<meta[^>]+refresh/i);
		expect(html).not.toMatch(/<(script|iframe|form|object|embed)\b/i);
		expect(html).not.toMatch(/\son[a-z]+\s*=/i);
		// The deep link appears exactly once, as the target of the confirmation button.
		expect(html.split('myapp://').length - 1).toBe(1);
		expect(html).toContain(
			'<a class="btn" href="myapp://auth/callback/google?state=abc&amp;code=123">'
		);
		expect(html).toContain('Open App');
		expect(html).toContain(
			'Continue only if you started this sign-in from the installed app on this device, not from a web browser.'
		);
	});
});

describe('describeIgnoredNativeDeepLinkScheme', () => {
	it('is silent for an unset or usable scheme and explains an ignored value', () => {
		for (const fine of [undefined, '', '   ', 'myapp', ' My-App ']) {
			expect(describeIgnoredNativeDeepLinkScheme(fine)).toBeNull();
		}
		for (const ignored of [
			'your-app-scheme',
			'CHANGE_ME',
			'https',
			'javascript',
			'a',
			'my_app',
			'1app'
		]) {
			const warning = describeIgnoredNativeDeepLinkScheme(ignored);
			expect(warning, ignored).toContain('NATIVE_DEEP_LINK_SCHEME');
			expect(warning, ignored).toContain('disabled');
		}
	});
});

describe('desktop OAuth end-to-end stateless handoff', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('completes a stateless Better Auth session in the WebView after OS browser deep-link handoff', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: string | URL | Request) => {
				const url = input instanceof Request ? input.url : String(input);
				if (url !== GOOGLE_TOKEN_ENDPOINT) {
					throw new Error(`Unexpected outbound fetch: ${url}`);
				}
				return Response.json({
					access_token: 'mock-access-token',
					token_type: 'Bearer',
					expires_in: 3600,
					id_token: fakeIdToken({
						sub: 'google-sub-desktop',
						email: 'desktop@example.com',
						email_verified: true,
						name: 'Desktop User'
					})
				});
			})
		);

		const config = makeConfig();
		const auth = betterAuth({
			...buildSharedAuthOptions(config),
			account: STATELESS_ACCOUNT_OPTIONS,
			databaseHooks: STATELESS_AUTH_DATABASE_HOOKS,
			session: {
				expiresIn: 60 * 60 * 24 * 7,
				cookieCache: {
					enabled: true,
					maxAge: 60 * 60 * 24 * 7,
					strategy: 'jwe' as const
				}
			}
		});

		// 1. Desktop WebView initiates social sign-in; Better Auth binds oauth_state cookie to WebView.
		const startRes = await auth.handler(
			new Request(`${APP_ORIGIN}/api/auth/sign-in/social`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', origin: APP_ORIGIN },
				body: JSON.stringify({ provider: 'google', callbackURL: '/', errorCallbackURL: '/login' })
			})
		);
		expect(startRes.status).toBe(200);
		const webViewCookies = cookieHeader(startRes);
		expect(webViewCookies).toContain('oauth_state=');

		const { url: idpAuthUrlRaw } = (await startRes.json()) as { url: string };
		const idpAuthUrl = new URL(idpAuthUrlRaw);
		const rawState = idpAuthUrl.searchParams.get('state');
		expect(rawState).toBeTruthy();

		// 2. Desktop shell prefixes `state` before opening the IdP URL in the OS browser.
		const osBrowserTaggedState = `${NATIVE_OAUTH_STATE_PREFIX}${rawState}`;

		// 3. IdP redirects the OS browser (which has NO WebView cookies) to /api/auth/callback/google.
		const osBrowserCallbackUrl = new URL(
			`${APP_ORIGIN}/api/auth/callback/google?code=mock-auth-code&state=${encodeURIComponent(osBrowserTaggedState)}`
		);
		const deepLink = buildNativeCallbackDeepLink(osBrowserCallbackUrl, 'google', 'myapp');
		expect(deepLink).toBe(`myapp://auth/callback/google?state=${rawState}&code=mock-auth-code`);

		// 4. Desktop shell maps `myapp://auth/callback/google?...` back to the app origin and navigates
		//    the WebView (which carries the original WebView oauth_state cookie).
		const parsedDeepLink = new URL(deepLink as string);
		const webViewCallbackUrl = `${APP_ORIGIN}/api/auth/callback/google${parsedDeepLink.search}`;

		// The handed-off response is worthless to a client that did not start this flow: without the
		// WebView's state cookie, and with the state cookie of another sign-in, the callback fails
		// before the code is exchanged and no session is issued.
		const otherStartRes = await auth.handler(
			new Request(`${APP_ORIGIN}/api/auth/sign-in/social`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', origin: APP_ORIGIN },
				body: JSON.stringify({ provider: 'google', callbackURL: '/', errorCallbackURL: '/login' })
			})
		);
		for (const foreignCookies of ['', cookieHeader(otherStartRes)]) {
			const rejected = await auth.handler(
				new Request(webViewCallbackUrl, {
					headers: foreignCookies ? { cookie: foreignCookies } : {}
				})
			);
			expect(rejected.status).toBe(302);
			expect(rejected.headers.get('location')).toContain('error=');
			expect(rejected.headers.get('location')).not.toBe('/');
			expect(rejected.headers.getSetCookie().join(';')).not.toContain('session_token=');
		}
		expect(fetch).not.toHaveBeenCalled();
		const finishRes = await auth.handler(
			new Request(webViewCallbackUrl, {
				headers: { cookie: webViewCookies }
			})
		);
		expect(finishRes.status).toBe(302);
		expect(finishRes.headers.get('location')).toBe('/');

		// 5. WebView now holds a valid authenticated session cookie.
		const sessionCookies = cookieHeader(finishRes);
		const session = await auth.api.getSession({
			headers: new Headers({ cookie: sessionCookies })
		});
		expect(session?.user.email).toBe('desktop@example.com');
	});
});
