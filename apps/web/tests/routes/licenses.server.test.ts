import { beforeEach, describe, expect, it, vi } from 'vitest';

const getServerConfigMock = vi.hoisted(() =>
	vi.fn(() => ({
		nativeDeepLinkScheme: null as string | null
	}))
);

vi.mock('#lib/server/env.js', () => ({
	getServerConfig: getServerConfigMock
}));

import { load } from '../../src/routes/(app)/licenses/+page.server.js';

describe('/licenses page server load', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('exposes nativeLicensesUrl when NATIVE_DEEP_LINK_SCHEME is configured', () => {
		getServerConfigMock.mockReturnValueOnce({ nativeDeepLinkScheme: 'myapp' });
		const result = load({} as Parameters<typeof load>[0]) as { nativeLicensesUrl: string | null };
		expect(result.nativeLicensesUrl).toBe('myapp://licenses');
	});

	it('sets nativeLicensesUrl to null when NATIVE_DEEP_LINK_SCHEME is disabled', () => {
		getServerConfigMock.mockReturnValueOnce({ nativeDeepLinkScheme: null });
		const result = load({} as Parameters<typeof load>[0]) as { nativeLicensesUrl: string | null };
		expect(result.nativeLicensesUrl).toBeNull();
	});
});
