import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/env/private', () => ({}));

import { buildContentSecurityPolicy } from '#lib/server/security-headers.js';
import { parseFilesBucketOrigin } from '#lib/server/standard/files-origin.js';

describe('files module CSP origin', () => {
	const original = process.env.FILES_BUCKET_ORIGIN;

	afterEach(() => {
		if (original === undefined) {
			delete process.env.FILES_BUCKET_ORIGIN;
		} else {
			process.env.FILES_BUCKET_ORIGIN = original;
		}
	});

	it('accepts https and loopback http origins and rejects insecure remote origins', () => {
		expect(parseFilesBucketOrigin('https://my-bucket.s3.ap-northeast-1.amazonaws.com/path')).toBe(
			'https://my-bucket.s3.ap-northeast-1.amazonaws.com'
		);
		expect(parseFilesBucketOrigin('http://127.0.0.1:7070')).toBe('http://127.0.0.1:7070');
		expect(parseFilesBucketOrigin('http://localhost:7070')).toBe('http://localhost:7070');
		expect(parseFilesBucketOrigin('http://example.com')).toBeUndefined();
		expect(parseFilesBucketOrigin('not-a-url')).toBeUndefined();
		expect(parseFilesBucketOrigin('')).toBeUndefined();
	});

	it('adds FILES_BUCKET_ORIGIN to both img-src and connect-src', () => {
		process.env.FILES_BUCKET_ORIGIN = 'https://my-bucket.s3.ap-northeast-1.amazonaws.com';
		const csp = buildContentSecurityPolicy(false);
		expect(csp).toContain(
			"img-src 'self' data: https://*.googleusercontent.com https://my-bucket.s3.ap-northeast-1.amazonaws.com"
		);
		expect(csp).toContain("connect-src 'self' https://my-bucket.s3.ap-northeast-1.amazonaws.com");
	});
});
