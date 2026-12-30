import * as env from '$app/env/private';

const privateEnv = env as Record<string, string | undefined>;

/**
 * Parses and validates `FILES_BUCKET_ORIGIN` for CSP `img-src` and `connect-src`.
 * Only `https:` origins and loopback `http:` origins (for local `versitygw`) are accepted.
 */
export function parseFilesBucketOrigin(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	try {
		const url = new URL(trimmed);
		const isHttps = url.protocol === 'https:';
		const isLoopbackHttp =
			url.protocol === 'http:' &&
			(url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1');
		if (!isHttps && !isLoopbackHttp) {
			return undefined;
		}
		return url.origin;
	} catch {
		return undefined;
	}
}

export function getFilesBucketOrigin(): string | undefined {
	const fromKit = Object.hasOwn(privateEnv, 'FILES_BUCKET_ORIGIN')
		? privateEnv.FILES_BUCKET_ORIGIN?.trim()
		: undefined;
	return parseFilesBucketOrigin(fromKit || process.env.FILES_BUCKET_ORIGIN);
}
