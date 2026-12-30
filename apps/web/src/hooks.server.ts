import { redirect } from '@sveltejs/kit';
import type { Handle, ServerInit } from '@sveltejs/kit/hooks';
import { svelteKitHandler } from 'better-auth/svelte-kit';
import { paraglideMiddleware } from '#lib/paraglide/server.js';
import { isEmailAllowed } from '#lib/server/allowlist.js';
import {
	AUTH_BASE_PATH,
	getAuth,
	isAllowedAuthHttpPath,
	shouldUseStandardE2eSessionStore
} from '#lib/server/auth.js';
import { checkInvitedUserAccess, getBackendAuthMode } from '#lib/server/backend.js';
import { assertMockScreensAllowed, getServerConfig } from '#lib/server/env.js';
import {
	buildNativeCallbackDeepLink,
	extractAuthCallbackProvider,
	NATIVE_BRIDGE_CSP,
	renderNativeCallbackBridgeResponse
} from '#lib/server/native-auth.js';
import { applySecurityHeaders } from '#lib/server/security-headers.js';
import { building } from '$app/env';

// Refuse to start when ENABLE_MOCK_SCREENS=true reaches a production deployment, so fixtures can never
// replace real data (see assertMockScreensAllowed). The build has no runtime environment, so skip it there.
// An ignored NATIVE_DEEP_LINK_SCHEME value only disables the native sign-in handoff, so it is logged
// instead of stopping the server.
export const init: ServerInit = () => {
	if (building) return;
	const config = getServerConfig();
	assertMockScreensAllowed(config);
	if (config.nativeDeepLinkSchemeWarning) {
		console.warn(`[auth] ${config.nativeDeepLinkSchemeWarning}`);
	}
};

const PUBLIC_PATHS = ['/login', '/logout', '/unauthorized', '/api/health'];

function isPublicPath(pathname: string): boolean {
	return PUBLIC_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

const handleAuth: Handle = async ({ event, resolve }) => {
	const config = getServerConfig();
	const { pathname } = event.url;
	const formActionOrigins =
		config.cognitoConfigured && config.cognitoDomain ? [`https://${config.cognitoDomain}`] : [];
	const securityOptions = {
		isDev: process.env.NODE_ENV !== 'production',
		isApi: pathname.startsWith('/api/'),
		formActionOrigins
	};

	if (pathname === AUTH_BASE_PATH || pathname.startsWith(`${AUTH_BASE_PATH}/`)) {
		if (!isAllowedAuthHttpPath(pathname, config)) {
			return applySecurityHeaders(
				new Response(JSON.stringify({ error: 'Not Found' }), {
					status: 404,
					headers: { 'content-type': 'application/json' }
				}),
				event.url,
				securityOptions
			);
		}
		if (event.request.method === 'GET' && config.nativeDeepLinkScheme) {
			const provider = extractAuthCallbackProvider(pathname);
			if (provider) {
				const deepLinkUrl = buildNativeCallbackDeepLink(
					event.url,
					provider,
					config.nativeDeepLinkScheme
				);
				if (deepLinkUrl) {
					return applySecurityHeaders(renderNativeCallbackBridgeResponse(deepLinkUrl), event.url, {
						...securityOptions,
						contentSecurityPolicy: NATIVE_BRIDGE_CSP,
						referrerPolicy: 'no-referrer'
					});
				}
			}
		}
		const auth = await getAuth();
		const response = await svelteKitHandler({ event, resolve, auth, building });
		return applySecurityHeaders(response, event.url, securityOptions);
	}

	const auth = await getAuth();

	const sessionResult = await auth.api.getSession({
		headers: event.request.headers
	});

	event.locals.user = sessionResult?.user ?? null;
	event.locals.session = sessionResult?.session ?? null;
	event.locals.authMode = shouldUseStandardE2eSessionStore(config)
		? 'postgres-db'
		: config.enableE2ePasswordAuth
			? 'e2e-memory-sqlite'
			: getBackendAuthMode(config);
	event.locals.isAuthorized = sessionResult?.user
		? isEmailAllowed(sessionResult.user.email, sessionResult.user.emailVerified === true, config)
		: false;

	if (
		sessionResult?.user &&
		!event.locals.isAuthorized &&
		sessionResult.user.emailVerified === true &&
		config.architectureVariant === 'standard' &&
		config.apiConfigured &&
		pathname !== '/logout' &&
		pathname !== '/api/health'
	) {
		try {
			const access = await checkInvitedUserAccess(sessionResult.user, config);
			if (access.allowed) {
				event.locals.isAuthorized = true;
				event.locals.prefetchedTenants = access.tenants;
			}
		} catch (err) {
			console.error('[auth] failed to verify invited user access against API:', err);
			if (!isPublicPath(pathname) || pathname === '/login') {
				return applySecurityHeaders(
					new Response(
						pathname.startsWith('/api/')
							? JSON.stringify({ error: 'Service Unavailable' })
							: 'Service Unavailable',
						{
							status: 503,
							headers: {
								'content-type': pathname.startsWith('/api/')
									? 'application/json'
									: 'text/plain; charset=utf-8'
							}
						}
					),
					event.url,
					securityOptions
				);
			}
		}
	}

	if (pathname === '/login') {
		if (event.locals.user && event.locals.isAuthorized) {
			redirect(302, '/');
		}
		if (event.locals.user && !event.locals.isAuthorized) {
			redirect(302, '/unauthorized');
		}
		return applySecurityHeaders(await resolve(event), event.url, securityOptions);
	}

	if (isPublicPath(pathname)) {
		return applySecurityHeaders(await resolve(event), event.url, securityOptions);
	}

	if (!event.locals.user) {
		if (pathname.startsWith('/api/')) {
			return applySecurityHeaders(
				new Response(JSON.stringify({ error: 'Unauthorized' }), {
					status: 401,
					headers: { 'content-type': 'application/json' }
				}),
				event.url,
				securityOptions
			);
		}
		redirect(302, '/login');
	}

	if (!event.locals.isAuthorized) {
		if (pathname.startsWith('/api/')) {
			return applySecurityHeaders(
				new Response(JSON.stringify({ error: 'Forbidden' }), {
					status: 403,
					headers: { 'content-type': 'application/json' }
				}),
				event.url,
				securityOptions
			);
		}
		redirect(302, '/unauthorized');
	}

	return applySecurityHeaders(await resolve(event), event.url, securityOptions);
};

export const handle: Handle = ({ event, resolve }) =>
	paraglideMiddleware(event.request, ({ locale }) => {
		const localizedResolve: Parameters<Handle>[0]['resolve'] = (ev, opts) =>
			resolve(ev, {
				...opts,
				transformPageChunk: ({ html, done }) => {
					if (opts?.transformPageChunk) {
						const result = opts.transformPageChunk({ html, done });
						return typeof result === 'string'
							? result.replace('%paraglide.lang%', locale)
							: Promise.resolve(result).then((chunk) =>
									chunk ? chunk.replace('%paraglide.lang%', locale) : chunk
								);
					}
					return html.replace('%paraglide.lang%', locale);
				}
			});
		return handleAuth({ event, resolve: localizedResolve });
	});
