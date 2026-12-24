/**
 * Stateless deep-link handoff bridge for the Tauri native shell (`apps/native/`).
 *
 * When the native WebView initiates social OAuth sign-in, Better Auth binds the OAuth `state`
 * cookie (and PKCE verifier) to the WebView. Tauri intercepts navigation to the identity provider,
 * prefixes the `state` query parameter with `NATIVE_OAUTH_STATE_PREFIX`, and opens the URL in the
 * OS default browser. When the IdP redirects the OS browser back to `/api/auth/callback/<provider>`,
 * this module detects the prefix, strips it, and renders a script-free HTML handoff page whose
 * button targets `<scheme>://auth/callback/<provider>?...`. Tauri receives the deep link and
 * navigates the WebView to `/api/auth/callback/<provider>?...` (with the unwrapped `state`), where
 * Better Auth verifies the WebView's own state cookie, exchanges the code, and sets the session
 * cookie on the WebView.
 *
 * Trust model: the prefix is not a secret, so any authorization response can be made to reach this
 * bridge, and the bridge cannot tell which client started the flow. A custom URL scheme is also not
 * owned by one application: the operating system hands the deep link to whichever application
 * registered the scheme. The authorization code is only redeemable together with the state cookie of
 * the client that started the flow, which protects a sign-in the native shell started. It does not
 * protect a person who is led to this page by a flow they did not start. The page therefore never
 * forwards by itself: it asks the person to confirm that they started the sign-in from the installed
 * app, and only an explicit click leaves the browser. Keep the bridge disabled (unset
 * `NATIVE_DEEP_LINK_SCHEME` in production) on deployments that do not ship the native app.
 */

export const NATIVE_OAUTH_STATE_PREFIX = 'arat-native.';
export const DEFAULT_DEV_NATIVE_DEEP_LINK_SCHEME = 'agentreadyapp';

const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]{1,62}$/;
const SAFE_STATE_PATTERN = /^[\x21-\x7e]{1,512}$/;
const CALLBACK_PATH_PREFIX = '/api/auth/callback/';

const DISALLOWED_SCHEMES = new Set([
	'http',
	'https',
	'javascript',
	'data',
	'vbscript',
	'file',
	'blob',
	'about',
	'ws',
	'wss',
	'ftp',
	'mailto',
	'tel',
	'sms'
]);

const SUPPORTED_NATIVE_PROVIDERS = new Set(['google', 'cognito', 'microsoft']);

// `iss` (RFC 9207) travels with the code so the WebView callback receives the same query as a direct
// web callback. Better Auth compares it only for providers that declare a top-level `issuer`.
const FORWARDED_CALLBACK_PARAMS = ['code', 'error', 'error_description', 'iss'] as const;

export const NATIVE_BRIDGE_CSP =
	"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * Validates `NATIVE_DEEP_LINK_SCHEME`.
 *
 * - In development (`isProduction === false`), an unset value defaults to
 *   `DEFAULT_DEV_NATIVE_DEEP_LINK_SCHEME`, the scheme `apps/native` registers (`init --name`
 *   rewrites both), so local native shell testing works out of the box.
 * - In production (`isProduction === true`), an unset value disables the bridge (`null`) so
 *   web-only deployments expose no custom-scheme handoff surface and never target the template's
 *   placeholder scheme by accident.
 */
export function parseNativeDeepLinkScheme(
	raw: string | undefined,
	isProduction: boolean
): string | null {
	const trimmed = raw?.trim().toLowerCase() ?? '';
	if (trimmed.length === 0) {
		return isProduction ? null : DEFAULT_DEV_NATIVE_DEEP_LINK_SCHEME;
	}

	if (trimmed.includes('change_me') || trimmed.startsWith('your-')) {
		return null;
	}

	if (DISALLOWED_SCHEMES.has(trimmed) || !SCHEME_PATTERN.test(trimmed)) {
		return null;
	}

	return trimmed;
}

/**
 * Returns a warning when `NATIVE_DEEP_LINK_SCHEME` is set to a value that `parseNativeDeepLinkScheme`
 * rejects (a placeholder, a web or dangerous scheme, or an invalid URI scheme). Such a value disables
 * the bridge even in development, and the only visible symptom is a `state_mismatch` sign-in error in
 * the OS browser (the native app never receives the deep link), so the server logs this once at
 * startup. Returns `null` when unset or valid.
 */
export function describeIgnoredNativeDeepLinkScheme(raw: string | undefined): string | null {
	const trimmed = raw?.trim() ?? '';
	if (trimmed.length === 0 || parseNativeDeepLinkScheme(trimmed, true) !== null) {
		return null;
	}
	return 'NATIVE_DEEP_LINK_SCHEME is set to a value that is not a usable custom URL scheme, so the native sign-in handoff is disabled. Use the scheme registered by the native app (lowercase letters, digits, "+", "." or "-", starting with a letter).';
}

/**
 * Extracts the OAuth provider segment from `/api/auth/callback/<provider>`, or returns `null` for
 * any other path.
 */
export function extractAuthCallbackProvider(pathname: string): string | null {
	if (!pathname.startsWith(CALLBACK_PATH_PREFIX)) {
		return null;
	}
	const provider = pathname.slice(CALLBACK_PATH_PREFIX.length);
	if (!provider || provider.includes('/') || provider.includes('%')) {
		return null;
	}
	return provider;
}

/**
 * Builds `<scheme>://auth/callback/<provider>?...` when the incoming OAuth callback carries a
 * single `state` parameter tagged with `NATIVE_OAUTH_STATE_PREFIX`, or returns `null` for regular
 * web browser callbacks (or malformed/unsupported inputs).
 */
export function buildNativeCallbackDeepLink(
	requestUrl: URL,
	provider: string,
	scheme: string
): string | null {
	if (!SUPPORTED_NATIVE_PROVIDERS.has(provider)) {
		return null;
	}

	const normalizedScheme = parseNativeDeepLinkScheme(scheme, true);
	if (!normalizedScheme) {
		return null;
	}

	const states = requestUrl.searchParams.getAll('state');
	if (states.length !== 1) {
		return null;
	}

	const rawState = states[0];
	if (!rawState.startsWith(NATIVE_OAUTH_STATE_PREFIX)) {
		return null;
	}

	const unwrappedState = rawState.slice(NATIVE_OAUTH_STATE_PREFIX.length);
	if (!SAFE_STATE_PATTERN.test(unwrappedState)) {
		return null;
	}

	const params = new URLSearchParams();
	params.set('state', unwrappedState);

	for (const key of FORWARDED_CALLBACK_PARAMS) {
		const values = requestUrl.searchParams.getAll(key);
		if (values.length === 1 && values[0].length > 0) {
			params.set(key, values[0]);
		}
	}

	return `${normalizedScheme}://auth/callback/${provider}?${params.toString()}`;
}

function escapeHtml(value: string): string {
	return value
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&#39;');
}

/**
 * Renders a minimal, script-free HTML handoff page that hands the OAuth callback back to the
 * native shell when the person selects the button. There is deliberately no automatic redirect
 * (`<meta http-equiv="refresh">` or script): see the trust model at the top of this module.
 */
export function renderNativeCallbackBridgeResponse(deepLinkUrl: string): Response {
	const escapedUrl = escapeHtml(deepLinkUrl);
	const html = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<meta name="referrer" content="no-referrer" />
	<title>Finish signing in to the app</title>
	<style>
		:root { color-scheme: light dark; }
		body {
			margin: 0;
			min-height: 100vh;
			display: grid;
			place-items: center;
			padding: 1.5rem;
			font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
			background: Canvas;
			color: CanvasText;
		}
		main {
			max-width: 26rem;
			width: 100%;
			padding: 2rem;
			border-radius: 0.75rem;
			border: 1px solid color-mix(in srgb, CanvasText 15%, transparent);
			text-align: center;
		}
		h1 { margin: 0 0 0.75rem; font-size: 1.25rem; }
		p { margin: 0 0 1.25rem; line-height: 1.5; opacity: 0.85; font-size: 0.95rem; }
		p.secondary { margin: 1rem 0 0; }
		.btn {
			display: inline-block;
			padding: 0.65rem 1.25rem;
			border-radius: 0.5rem;
			background: CanvasText;
			color: Canvas;
			text-decoration: none;
			font-weight: 600;
		}
		.secondary {
			display: block;
			margin-top: 1rem;
			font-size: 0.85rem;
			color: inherit;
			opacity: 0.75;
		}
	</style>
</head>
<body>
	<main>
		<h1>Finish signing in to the app</h1>
		<p>Continue only if you started this sign-in from the installed app on this device, not from a web browser. You can close this tab once the app opens.</p>
		<a class="btn" href="${escapedUrl}">Open App</a>
		<p class="secondary">If you did not start it, close this tab.</p>
		<a class="secondary" href="/login">Return to web sign-in</a>
	</main>
</body>
</html>`;

	return new Response(html, {
		status: 200,
		headers: {
			'content-type': 'text/html; charset=utf-8',
			'cache-control': 'no-store',
			pragma: 'no-cache',
			'referrer-policy': 'no-referrer'
		}
	});
}
