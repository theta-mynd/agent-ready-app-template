import type { Handle } from '@sveltejs/kit/hooks';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '#lib/server/env.js';

const {
	assertMockScreensAllowedMock,
	checkInvitedUserAccessMock,
	getAuthMock,
	getServerConfigMock,
	getSessionMock,
	svelteKitHandlerMock
} = vi.hoisted(() => ({
	assertMockScreensAllowedMock: vi.fn(),
	checkInvitedUserAccessMock: vi.fn(),
	getAuthMock: vi.fn(),
	getServerConfigMock: vi.fn<() => ServerConfig>(),
	getSessionMock: vi.fn(),
	svelteKitHandlerMock: vi.fn()
}));

vi.mock('$app/env', () => ({ building: false }));
vi.mock('#lib/server/env.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/server/env.js')>();
	return {
		...actual,
		assertMockScreensAllowed: assertMockScreensAllowedMock,
		getServerConfig: getServerConfigMock
	};
});
vi.mock('#lib/server/backend.js', () => ({
	getBackendAuthMode: (config: ServerConfig) =>
		config.architectureVariant === 'standard' ? 'postgres-db' : 'stateless',
	checkInvitedUserAccess: checkInvitedUserAccessMock
}));
vi.mock('#lib/server/auth.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/server/auth.js')>();
	return {
		...actual,
		getAuth: getAuthMock
	};
});
vi.mock('better-auth/svelte-kit', () => ({
	svelteKitHandler: svelteKitHandlerMock
}));

import { handle, init } from '../src/hooks.server.js';

function makeConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
	return {
		architectureVariant: 'light',
		appUrl: 'http://localhost:5173',
		betterAuthUrl: 'http://localhost:5173',
		betterAuthSecret: 'unit-test-only-secret-0000000000',
		betterAuthSecretConfigured: true,
		googleClientId: '',
		googleClientSecret: '',
		googleOAuthConfigured: false,
		authAccessMode: 'allowlist',
		allowedEmails: ['allowed@example.com'],
		allowedDomains: [],
		enableE2ePasswordAuth: false,
		e2eTestEmail: 'e2e@example.com',
		e2eTestPassword: '',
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

function makeEvent(pathname: string, headers?: HeadersInit) {
	const locals: App.Locals = {
		user: null,
		session: null,
		authMode: 'stateless',
		isAuthorized: false
	};
	return {
		url: new URL(`http://localhost:5173${pathname}`),
		request: new Request(`http://localhost:5173${pathname}`, { headers }),
		locals
	};
}

describe('hooks.server handle', () => {
	const resolve = vi.fn(async () => new Response('ok', { status: 200 }));

	beforeEach(() => {
		vi.clearAllMocks();
		getServerConfigMock.mockReturnValue(makeConfig());
		getAuthMock.mockResolvedValue({
			api: {
				getSession: getSessionMock
			}
		});
		getSessionMock.mockResolvedValue(null);
		svelteKitHandlerMock.mockResolvedValue(new Response('auth-handled', { status: 200 }));
	});

	it('delegates allowlisted /api/auth/* routes directly to svelteKitHandler', async () => {
		getServerConfigMock.mockReturnValue(
			makeConfig({
				googleClientId: 'google-id',
				googleClientSecret: 'google-secret',
				googleOAuthConfigured: true
			})
		);

		for (const path of [
			'/api/auth/sign-in/social',
			'/api/auth/callback/google',
			'/api/auth/error'
		]) {
			const response = await handle({
				event: makeEvent(path) as unknown as Parameters<Handle>[0]['event'],
				resolve
			});
			expect(response.status).toBe(200);
			expect(response.headers.get('x-content-type-options')).toBe('nosniff');
			expect(response.headers.get('cache-control')).toBe('no-store');
		}
		expect(svelteKitHandlerMock).toHaveBeenCalledTimes(3);
		expect(getSessionMock).not.toHaveBeenCalled();

		// `/api/auth/sign-in/email` is allowed only when E2E password auth is enabled.
		getServerConfigMock.mockReturnValue(makeConfig({ enableE2ePasswordAuth: true }));
		const e2eSignIn = await handle({
			event: makeEvent('/api/auth/sign-in/email') as unknown as Parameters<Handle>[0]['event'],
			resolve
		});
		expect(e2eSignIn.status).toBe(200);
		expect(svelteKitHandlerMock).toHaveBeenCalledTimes(4);
	});

	it('bridges native-tagged OAuth callbacks to the configured custom deep-link scheme before Better Auth', async () => {
		getServerConfigMock.mockReturnValue(
			makeConfig({
				microsoftClientId: '11111111-2222-3333-4444-555555555555',
				microsoftClientSecret: 'ms-secret',
				microsoftTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
				microsoftConfigured: true,
				nativeDeepLinkScheme: 'myapp'
			})
		);

		const bridged = await handle({
			event: makeEvent(
				'/api/auth/callback/microsoft?code=auth-code&state=arat-native.rawState123&session_state=ignored'
			) as unknown as Parameters<Handle>[0]['event'],
			resolve
		});
		expect(bridged.status).toBe(200);
		expect(bridged.headers.get('content-type')).toBe('text/html; charset=utf-8');
		expect(bridged.headers.get('cache-control')).toBe('no-store');
		expect(bridged.headers.get('referrer-policy')).toBe('no-referrer');
		expect(bridged.headers.get('content-security-policy')).toContain("default-src 'none'");
		const html = await bridged.text();
		expect(html).toContain('myapp://auth/callback/microsoft?state=rawState123&amp;code=auth-code');
		expect(html).not.toContain('session_state');
		expect(html).not.toContain('<script');
		expect(html).not.toMatch(/<meta[^>]+refresh/i);
		expect(svelteKitHandlerMock).not.toHaveBeenCalled();
		expect(getAuthMock).not.toHaveBeenCalled();

		// The bridge sits behind the auth path allowlist: a tagged callback for a provider that is not
		// configured is still 404, not a handoff page.
		const unconfigured = await handle({
			event: makeEvent(
				'/api/auth/callback/google?code=auth-code&state=arat-native.rawState123'
			) as unknown as Parameters<Handle>[0]['event'],
			resolve
		});
		expect(unconfigured.status).toBe(404);
		expect(await unconfigured.text()).not.toContain('myapp://');
		expect(svelteKitHandlerMock).not.toHaveBeenCalled();

		// Only GET callbacks are bridged.
		const postPath = '/api/auth/callback/microsoft?code=auth-code&state=arat-native.rawState123';
		const posted = await handle({
			event: {
				...makeEvent(postPath),
				request: new Request(`http://localhost:5173${postPath}`, { method: 'POST' })
			} as unknown as Parameters<Handle>[0]['event'],
			resolve
		});
		expect(posted.headers.get('content-type') ?? '').not.toContain('text/html');
		expect(posted.headers.get('content-security-policy') ?? '').not.toContain("default-src 'none'");
		expect(svelteKitHandlerMock).toHaveBeenCalledTimes(1);
		svelteKitHandlerMock.mockClear();

		// Unprefixed regular browser callback still delegates to Better Auth.
		const regular = await handle({
			event: makeEvent(
				'/api/auth/callback/microsoft?code=auth-code&state=rawState123'
			) as unknown as Parameters<Handle>[0]['event'],
			resolve
		});
		expect(regular.status).toBe(200);
		expect(svelteKitHandlerMock).toHaveBeenCalledTimes(1);

		// When nativeDeepLinkScheme is disabled (null), even prefixed state goes to Better Auth.
		getServerConfigMock.mockReturnValue(
			makeConfig({
				microsoftClientId: '11111111-2222-3333-4444-555555555555',
				microsoftClientSecret: 'ms-secret',
				microsoftTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
				microsoftConfigured: true,
				nativeDeepLinkScheme: null
			})
		);
		const disabled = await handle({
			event: makeEvent(
				'/api/auth/callback/microsoft?code=auth-code&state=arat-native.rawState123'
			) as unknown as Parameters<Handle>[0]['event'],
			resolve
		});
		expect(disabled.status).toBe(200);
		expect(svelteKitHandlerMock).toHaveBeenCalledTimes(2);
	});

	it('returns 404 JSON with security headers for disallowed /api/auth* paths before svelteKitHandler', async () => {
		const blockedPaths = [
			'/api/auth',
			'/api/auth/',
			'/api/auth/sign-in/email',
			'/api/auth/callback/google',
			'/api/auth/callback/unknown',
			'/api/auth/callback/google/extra',
			'/api/auth/get-access-token',
			'/api/auth/get-session',
			// The allowlist matches the exact pathname: no slash collapsing, trailing slash or decoding
			'/api/auth//sign-in/social',
			'/api/auth/sign-in/social/',
			'/api/auth/sign%2Din/social',
			'/api/auth/refresh-token',
			'/api/auth/account-info',
			'/api/auth/list-sessions',
			'/api/auth/link-social',
			'/api/auth/unlink-account',
			'/api/auth/update-user',
			'/api/auth/revoke-session',
			'/api/auth/revoke-sessions',
			'/api/auth/revoke-other-sessions',
			'/api/auth/delete-user',
			'/api/auth/delete-user/callback',
			'/api/auth/reset-password/some-token',
			'/api/auth/oauth2/callback/google',
			'/api/auth/sign-out',
			'/api/auth/sign-up/email',
			'/api/auth/list-accounts',
			'/api/auth/ok'
		];

		for (const path of blockedPaths) {
			const response = await handle({
				event: makeEvent(path) as unknown as Parameters<Handle>[0]['event'],
				resolve
			});
			expect(response.status, path).toBe(404);
			expect(await response.json()).toEqual({ error: 'Not Found' });
			expect(response.headers.get('x-content-type-options')).toBe('nosniff');
			expect(response.headers.get('x-frame-options')).toBe('DENY');
			expect(response.headers.get('cache-control')).toBe('no-store');
		}
		expect(svelteKitHandlerMock).not.toHaveBeenCalled();
		expect(getAuthMock).not.toHaveBeenCalled();
		expect(getSessionMock).not.toHaveBeenCalled();
	});

	it('allows public paths without session', async () => {
		for (const path of ['/api/health', '/unauthorized', '/login', '/logout']) {
			const event = makeEvent(path);
			const response = await handle({
				event: event as unknown as Parameters<Handle>[0]['event'],
				resolve
			});
			expect(response.status).toBe(200);
		}
		expect(resolve).toHaveBeenCalledTimes(4);
	});

	it('allows unauthorized users to reach /logout and includes Cognito domain in CSP form-action', async () => {
		getServerConfigMock.mockReturnValue(
			makeConfig({
				cognitoConfigured: true,
				cognitoDomain: 'my-app.auth.ap-northeast-1.amazoncognito.com'
			})
		);
		getSessionMock.mockResolvedValue({
			user: { id: 'u1', email: 'blocked@example.com', emailVerified: true, name: 'Blocked' },
			session: { id: 's1' }
		});

		const event = makeEvent('/logout');
		const response = await handle({
			event: event as unknown as Parameters<Handle>[0]['event'],
			resolve
		});
		expect(response.status).toBe(200);
		expect(response.headers.get('content-security-policy')).toContain(
			"form-action 'self' https://accounts.google.com https://my-app.auth.ap-northeast-1.amazoncognito.com"
		);
	});

	it('redirects unauthenticated pages to /login and returns 401 JSON for /api/*', async () => {
		await expect(
			handle({
				event: makeEvent('/') as unknown as Parameters<Handle>[0]['event'],
				resolve
			})
		).rejects.toMatchObject({ status: 302, location: '/login' });

		const apiResponse = await handle({
			event: makeEvent('/api/private') as unknown as Parameters<Handle>[0]['event'],
			resolve
		});
		expect(apiResponse.status).toBe(401);
		expect(await apiResponse.json()).toEqual({ error: 'Unauthorized' });
	});

	it('redirects unauthorized users to /unauthorized and returns 403 JSON for /api/*', async () => {
		getSessionMock.mockResolvedValue({
			user: { id: 'u1', email: 'blocked@example.com', emailVerified: true, name: 'Blocked' },
			session: { id: 's1' }
		});

		await expect(
			handle({
				event: makeEvent('/') as unknown as Parameters<Handle>[0]['event'],
				resolve
			})
		).rejects.toMatchObject({ status: 302, location: '/unauthorized' });

		await expect(
			handle({
				event: makeEvent('/login') as unknown as Parameters<Handle>[0]['event'],
				resolve
			})
		).rejects.toMatchObject({ status: 302, location: '/unauthorized' });

		const apiResponse = await handle({
			event: makeEvent('/api/private') as unknown as Parameters<Handle>[0]['event'],
			resolve
		});
		expect(apiResponse.status).toBe(403);
		expect(await apiResponse.json()).toEqual({ error: 'Forbidden' });
	});

	it('populates locals and redirects /login -> / for authorized users', async () => {
		const user = { id: 'u2', email: 'allowed@example.com', emailVerified: true, name: 'Allowed' };
		const session = { id: 's2' };
		getSessionMock.mockResolvedValue({ user, session });

		await expect(
			handle({
				event: makeEvent('/login') as unknown as Parameters<Handle>[0]['event'],
				resolve
			})
		).rejects.toMatchObject({ status: 302, location: '/' });

		const homeEvent = makeEvent('/');
		const response = await handle({
			event: homeEvent as unknown as Parameters<Handle>[0]['event'],
			resolve
		});
		expect(response.status).toBe(200);
		expect(homeEvent.locals.user).toEqual(user);
		expect(homeEvent.locals.session).toEqual(session);
		expect(homeEvent.locals.isAuthorized).toBe(true);
		expect(homeEvent.locals.authMode).toBe('stateless');
		expect(response.headers.get('x-content-type-options')).toBe('nosniff');
		expect(response.headers.get('x-frame-options')).toBe('DENY');
		expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
	});

	it('sets authMode to postgres-db in Standard mode and e2e-memory-sqlite when E2E auth is enabled', async () => {
		const user = { id: 'u2', email: 'allowed@example.com', emailVerified: true, name: 'Allowed' };
		getSessionMock.mockResolvedValue({ user, session: { id: 's2' } });

		getServerConfigMock.mockReturnValue(makeConfig({ architectureVariant: 'standard' }));
		const standardEvent = makeEvent('/');
		await handle({
			event: standardEvent as unknown as Parameters<Handle>[0]['event'],
			resolve
		});
		expect(standardEvent.locals.authMode).toBe('postgres-db');

		getServerConfigMock.mockReturnValue(
			makeConfig({ architectureVariant: 'standard', enableE2ePasswordAuth: true })
		);
		const e2eEvent = makeEvent('/');
		await handle({
			event: e2eEvent as unknown as Parameters<Handle>[0]['event'],
			resolve
		});
		expect(e2eEvent.locals.authMode).toBe('e2e-memory-sqlite');

		// Standard + AUTH_DATABASE_URL + E2E auth still reports the in-memory store without the opt-in.
		const standardDb = {
			architectureVariant: 'standard' as const,
			enableE2ePasswordAuth: true,
			authDatabaseConfigured: true,
			authDatabaseUrl: 'postgres://auth_user:pw@127.0.0.1:5432/app'
		};
		getServerConfigMock.mockReturnValue(makeConfig(standardDb));
		const e2eWithoutOptInEvent = makeEvent('/');
		await handle({
			event: e2eWithoutOptInEvent as unknown as Parameters<Handle>[0]['event'],
			resolve
		});
		expect(e2eWithoutOptInEvent.locals.authMode).toBe('e2e-memory-sqlite');

		getServerConfigMock.mockReturnValue(makeConfig({ ...standardDb, e2eAuthStore: 'postgres' }));
		const e2ePostgresEvent = makeEvent('/');
		await handle({
			event: e2ePostgresEvent as unknown as Parameters<Handle>[0]['event'],
			resolve
		});
		expect(e2ePostgresEvent.locals.authMode).toBe('postgres-db');
	});

	it('applies security headers and no-store cache control on /api/* responses', async () => {
		const apiResponse = await handle({
			event: makeEvent('/api/health') as unknown as Parameters<Handle>[0]['event'],
			resolve
		});
		expect(apiResponse.status).toBe(200);
		expect(apiResponse.headers.get('x-content-type-options')).toBe('nosniff');
		expect(apiResponse.headers.get('cache-control')).toBe('no-store');
	});

	it('enforces verified email uniformly for allowlist and open modes', async () => {
		getServerConfigMock.mockReturnValue(
			makeConfig({ authAccessMode: 'open', allowedEmails: ['allowed@example.com'] })
		);
		getSessionMock.mockResolvedValue({
			user: {
				id: 'u3',
				email: 'allowed@example.com',
				emailVerified: undefined,
				name: 'Unverified'
			},
			session: { id: 's3' }
		});

		await expect(
			handle({
				event: makeEvent('/') as unknown as Parameters<Handle>[0]['event'],
				resolve
			})
		).rejects.toMatchObject({ status: 302, location: '/unauthorized' });
	});

	it('resolves locale from cookie and Accept-Language and injects html lang attribute', async () => {
		const htmlResolve = vi.fn(
			async (
				_event: unknown,
				opts?: { transformPageChunk?: (input: { html: string; done: boolean }) => string }
			) => {
				const raw = '<html lang="%paraglide.lang%"><body>ok</body></html>';
				const transformed = opts?.transformPageChunk
					? opts.transformPageChunk({ html: raw, done: true })
					: raw;
				return new Response(transformed, {
					status: 200,
					headers: { 'content-type': 'text/html' }
				});
			}
		);

		const defaultRes = await handle({
			event: makeEvent('/login') as unknown as Parameters<Handle>[0]['event'],
			resolve: htmlResolve as unknown as Parameters<Handle>[0]['resolve']
		});
		expect(await defaultRes.text()).toContain('<html lang="en">');

		const acceptLangRes = await handle({
			event: makeEvent('/login', {
				'accept-language': 'ja-JP,ja;q=0.9,en;q=0.8'
			}) as unknown as Parameters<Handle>[0]['event'],
			resolve: htmlResolve as unknown as Parameters<Handle>[0]['resolve']
		});
		expect(await acceptLangRes.text()).toContain('<html lang="ja">');

		const cookiePrecedenceRes = await handle({
			event: makeEvent('/login', {
				cookie: 'PARAGLIDE_LOCALE=en',
				'accept-language': 'ja-JP,ja;q=0.9'
			}) as unknown as Parameters<Handle>[0]['event'],
			resolve: htmlResolve as unknown as Parameters<Handle>[0]['resolve']
		});
		expect(await cookiePrecedenceRes.text()).toContain('<html lang="en">');

		const cookieJaRes = await handle({
			event: makeEvent('/login', {
				cookie: 'PARAGLIDE_LOCALE=ja'
			}) as unknown as Parameters<Handle>[0]['event'],
			resolve: htmlResolve as unknown as Parameters<Handle>[0]['resolve']
		});
		expect(await cookieJaRes.text()).toContain('<html lang="ja">');
	});

	it('checks at startup that mock screens are allowed, and stops when the check throws', async () => {
		const config = makeConfig({ enableMockScreens: true, appStage: 'prod' });
		getServerConfigMock.mockReturnValue(config);
		await init();
		expect(assertMockScreensAllowedMock).toHaveBeenCalledWith(config);

		assertMockScreensAllowedMock.mockImplementationOnce(() => {
			throw new Error(
				'ENABLE_MOCK_SCREENS=true is allowed only when APP_STAGE is one of local, dev, test'
			);
		});
		expect(() => init()).toThrow(/ENABLE_MOCK_SCREENS/);
	});

	it('checks invited user access in Standard mode and fails closed on API outage', async () => {
		const standardConfig = makeConfig({
			architectureVariant: 'standard',
			apiConfigured: true,
			apiBaseUrl: 'http://localhost:8080'
		});
		getServerConfigMock.mockReturnValue(standardConfig);

		// Verified + invited -> allowed and prefetchedTenants populated.
		const invitedTenant = {
			id: 't-org',
			name: 'Acme',
			slug: 'acme',
			role: 'member' as const,
			isPersonal: false,
			createdAt: '2026-01-01T00:00:00.000Z'
		};
		getSessionMock.mockResolvedValueOnce({
			user: { id: 'u-inv', email: 'invited@example.com', emailVerified: true, name: 'Invited' },
			session: { id: 's-inv' }
		});
		checkInvitedUserAccessMock.mockResolvedValueOnce({ allowed: true, tenants: [invitedTenant] });
		const allowedEvent = makeEvent('/');
		const allowedRes = await handle({
			event: allowedEvent as unknown as Parameters<Handle>[0]['event'],
			resolve
		});
		expect(allowedRes.status).toBe(200);
		expect(allowedEvent.locals.isAuthorized).toBe(true);
		expect(allowedEvent.locals.prefetchedTenants).toEqual([invitedTenant]);

		// Verified + not invited -> redirects to /unauthorized.
		getSessionMock.mockResolvedValueOnce({
			user: { id: 'u-no', email: 'stranger@example.com', emailVerified: true, name: 'Stranger' },
			session: { id: 's-no' }
		});
		checkInvitedUserAccessMock.mockResolvedValueOnce({ allowed: false, tenants: [] });
		await expect(
			handle({
				event: makeEvent('/') as unknown as Parameters<Handle>[0]['event'],
				resolve
			})
		).rejects.toMatchObject({ status: 302, location: '/unauthorized' });

		// Unverified -> skips API check and redirects to /unauthorized.
		checkInvitedUserAccessMock.mockClear();
		getSessionMock.mockResolvedValueOnce({
			user: { id: 'u-unv', email: 'invited@example.com', emailVerified: false, name: 'Unverified' },
			session: { id: 's-unv' }
		});
		await expect(
			handle({
				event: makeEvent('/') as unknown as Parameters<Handle>[0]['event'],
				resolve
			})
		).rejects.toMatchObject({ status: 302, location: '/unauthorized' });
		expect(checkInvitedUserAccessMock).not.toHaveBeenCalled();

		// API outage -> fails closed with 503 (never grants access or falsely shows /unauthorized).
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		getSessionMock.mockResolvedValueOnce({
			user: { id: 'u-out', email: 'invited@example.com', emailVerified: true, name: 'Invited' },
			session: { id: 's-out' }
		});
		checkInvitedUserAccessMock.mockRejectedValueOnce(new Error('API down'));
		const outageRes = await handle({
			event: makeEvent('/') as unknown as Parameters<Handle>[0]['event'],
			resolve
		});
		expect(outageRes.status).toBe(503);
		errSpy.mockRestore();

		// Allowlisted user -> skips invited check API call entirely.
		checkInvitedUserAccessMock.mockClear();
		getSessionMock.mockResolvedValueOnce({
			user: { id: 'u-alw', email: 'allowed@example.com', emailVerified: true, name: 'Allowed' },
			session: { id: 's-alw' }
		});
		const allowlistedRes = await handle({
			event: makeEvent('/') as unknown as Parameters<Handle>[0]['event'],
			resolve
		});
		expect(allowlistedRes.status).toBe(200);
		expect(checkInvitedUserAccessMock).not.toHaveBeenCalled();
	});

	it('logs an ignored NATIVE_DEEP_LINK_SCHEME once at startup without stopping the server', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			getServerConfigMock.mockReturnValue(makeConfig());
			await init();
			expect(warn).not.toHaveBeenCalled();

			getServerConfigMock.mockReturnValue(
				makeConfig({ nativeDeepLinkSchemeWarning: 'NATIVE_DEEP_LINK_SCHEME is ignored.' })
			);
			await init();
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn).toHaveBeenCalledWith('[auth] NATIVE_DEEP_LINK_SCHEME is ignored.');
		} finally {
			warn.mockRestore();
		}
	});
});
