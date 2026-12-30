// arat:module:web-csp-imports
export interface SecurityHeaderOptions {
	isDev?: boolean;
	isApi?: boolean;
	formActionOrigins?: string[];
	contentSecurityPolicy?: string;
	referrerPolicy?: string;
}

export function buildContentSecurityPolicy(
	isDev: boolean,
	formActionOrigins: string[] = []
): string {
	const imgSrc = ["'self'", 'data:', 'https://*.googleusercontent.com'];
	const connectSrc = isDev ? ["'self'", 'ws:', 'wss:'] : ["'self'"];
	// arat:module:web-csp-origins
	const formAction = Array.from(
		new Set(["'self'", 'https://accounts.google.com', ...formActionOrigins])
	).join(' ');
	return [
		"default-src 'self'",
		"script-src 'self' 'unsafe-inline'",
		"style-src 'self' 'unsafe-inline'",
		`img-src ${imgSrc.join(' ')}`,
		"font-src 'self' data:",
		`connect-src ${connectSrc.join(' ')}`,
		"object-src 'none'",
		"base-uri 'self'",
		`form-action ${formAction}`,
		"frame-ancestors 'none'"
	].join('; ');
}

export function applySecurityHeaders(
	response: Response,
	requestUrl: URL,
	options: SecurityHeaderOptions = {}
): Response {
	const isDev = options.isDev ?? false;
	const isApi = options.isApi ?? false;
	const formActionOrigins = options.formActionOrigins ?? [];
	const headers = new Headers(response.headers);

	headers.set('X-Content-Type-Options', 'nosniff');
	headers.set('X-Frame-Options', 'DENY');
	headers.set('Referrer-Policy', options.referrerPolicy ?? 'strict-origin-when-cross-origin');
	headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
	headers.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
	headers.set(
		'Content-Security-Policy',
		options.contentSecurityPolicy ?? buildContentSecurityPolicy(isDev, formActionOrigins)
	);

	if (requestUrl.protocol === 'https:') {
		headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
	}

	if (isApi && !headers.has('cache-control')) {
		headers.set('Cache-Control', 'no-store');
	}

	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers
	});
}
