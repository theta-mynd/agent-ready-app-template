import { isHttpError } from '@sveltejs/kit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const envMock = vi.hoisted(() => ({
	PUBLIC_APP_URL: undefined as string | undefined,
	ORIGIN: undefined as string | undefined,
	BETTER_AUTH_URL: undefined as string | undefined,
	ENABLE_MOCK_SCREENS: undefined as string | undefined,
	APP_STAGE: undefined as string | undefined
}));

vi.mock('$app/env/private', () => envMock);

// `readEnv` falls back to `process.env` when the mocked value is empty, and a local `apps/web/.env`
// reaches it. Blank the same keys for every test, so a `.env` with e.g. `APP_STAGE=local` and
// `ENABLE_MOCK_SCREENS=true` cannot change the results.
beforeEach(() => {
	for (const key of Object.keys(envMock)) {
		vi.stubEnv(key, '');
	}
});
afterEach(() => {
	vi.unstubAllEnvs();
});

import { assertMockScreensAllowed, getServerConfig } from '#lib/server/env.js';
import {
	MOCK_STATE_HEADER,
	type MockScreen,
	mockEnabled,
	mockIndex,
	mockNoStore,
	mockState
} from '#lib/server/mock.js';

const states = { filled: { message: 'Saved' }, empty: { message: '' } };

const overlayScreen: MockScreen = {
	id: 'order-dialog',
	name: 'Order Dialog',
	path: '/orders',
	overlay_of: 'orders',
	states: [{ id: 'confirm-delete', title: 'Confirm delete' }]
};

const manifest = {
	version: 1,
	index: '/mock',
	screens: [
		{
			id: 'orders',
			name: 'Orders',
			path: '/orders',
			states: [
				{ id: 'filled', title: 'Filled', items: ['order-list'], texts: [] },
				{ id: 'empty', title: 'Empty', group: 'First visit' }
			],
			unknownField: 'ignored'
		},
		overlayScreen
	]
};

function makeEvent(search: string) {
	const headers: Record<string, string> = {};
	return {
		url: new URL(`http://localhost/orders${search}`),
		setHeaders: (values: Record<string, string>) => Object.assign(headers, values),
		headers
	};
}

function expect404(fn: () => unknown, label: string): void {
	try {
		fn();
		expect.unreachable(label);
	} catch (e) {
		expect(isHttpError(e, 404), label).toBe(true);
	}
}

function resetEnv(overrides: Partial<typeof envMock> = {}): void {
	for (const key of Object.keys(envMock) as Array<keyof typeof envMock>) {
		envMock[key] = undefined;
	}
	Object.assign(envMock, { PUBLIC_APP_URL: 'http://localhost:4174' }, overrides);
}

describe('assertMockScreensAllowed', () => {
	const allowed = (overrides: Partial<typeof envMock>) => {
		resetEnv(overrides);
		assertMockScreensAllowed(getServerConfig());
	};

	beforeEach(() => resetEnv());

	it('ignores APP_STAGE while the flag is off', () => {
		for (const stage of [undefined, '', 'prod', 'staging', 'local']) {
			expect(
				() => allowed({ APP_STAGE: stage, PUBLIC_APP_URL: 'https://app.example.com' }),
				String(stage)
			).not.toThrow();
		}
		expect(() => allowed({ ENABLE_MOCK_SCREENS: '1' })).not.toThrow();
		expect(getServerConfig().enableMockScreens).toBe(false);
	});

	it('accepts the flag only in the local, dev, and test stages', () => {
		for (const stage of ['local', 'dev', 'test']) {
			expect(() => allowed({ ENABLE_MOCK_SCREENS: 'true', APP_STAGE: stage }), stage).not.toThrow();
		}
		expect(() => allowed({ ENABLE_MOCK_SCREENS: 'TRUE', APP_STAGE: 'local' })).not.toThrow();
		for (const stage of ['prod', 'production', 'staging', 'Dev', 'LOCAL', 'prod-tokyo']) {
			// A production stage fails even with a localhost URL.
			expect(() => allowed({ ENABLE_MOCK_SCREENS: 'true', APP_STAGE: stage }), stage).toThrow(
				new RegExp(`APP_STAGE is one of local, dev, test \\(got "${stage}"\\)`)
			);
		}
	});

	it('refuses the flag without APP_STAGE, even when every URL is on localhost', () => {
		for (const stage of [undefined, '', '   ']) {
			expect(
				() =>
					allowed({
						ENABLE_MOCK_SCREENS: 'true',
						APP_STAGE: stage,
						PUBLIC_APP_URL: 'http://localhost:5173',
						ORIGIN: 'http://localhost:5173',
						BETTER_AUTH_URL: 'http://localhost:5173'
					}),
				JSON.stringify(stage)
			).toThrow(/APP_STAGE is not set\)\. Set APP_STAGE=local for a local development server/);
		}
	});
});

describe('mockEnabled', () => {
	beforeEach(() => resetEnv());

	it('is true only with ENABLE_MOCK_SCREENS=true', () => {
		expect(mockEnabled()).toBe(false);
		resetEnv({ ENABLE_MOCK_SCREENS: 'false' });
		expect(mockEnabled()).toBe(false);
		resetEnv({ ENABLE_MOCK_SCREENS: 'true', APP_STAGE: 'local' });
		expect(mockEnabled()).toBe(true);
	});

	it('throws where the flag is not allowed', () => {
		resetEnv({ ENABLE_MOCK_SCREENS: 'true', APP_STAGE: 'prod' });
		expect(() => mockEnabled()).toThrow(/ENABLE_MOCK_SCREENS/);
		resetEnv({ ENABLE_MOCK_SCREENS: 'true' });
		expect(() => mockEnabled()).toThrow(/APP_STAGE is not set/);
	});
});

describe('mockState', () => {
	it('returns the state named by ?state= and names it in a header', () => {
		const event = makeEvent('?state=empty');
		expect(mockState(states, event, true)).toEqual({ message: '' });
		expect(event.headers[MOCK_STATE_HEADER]).toBe('empty');
		expect(event.headers['cache-control']).toBe('no-store');
	});

	it('returns the first state without ?state=', () => {
		const event = makeEvent('');
		expect(mockState(states, event, true)).toEqual({ message: 'Saved' });
		expect(event.headers[MOCK_STATE_HEADER]).toBe('filled');
	});

	it('returns undefined and ignores ?state= while mock screens are off', () => {
		resetEnv();
		const event = makeEvent('?state=filled');
		expect(mockState(states, event)).toBeUndefined();
		expect(event.headers).toEqual({});
	});

	it('sets the headers once when a layout and a page of the same request both call it', () => {
		// SvelteKit's setHeaders throws for a header that is already set.
		const headers: Record<string, string> = {};
		const setHeaders = (values: Record<string, string>) => {
			for (const [key, value] of Object.entries(values)) {
				if (key in headers) throw new Error(`"${key}" header is already set`);
				headers[key] = value;
			}
		};
		const url = new URL('http://localhost/orders?state=empty');
		expect(mockState(states, { url, setHeaders }, true)).toEqual({ message: '' });
		expect(mockState(states, { url, setHeaders }, true)).toEqual({ message: '' });
		expect(headers[MOCK_STATE_HEADER]).toBe('empty');
	});

	it('shares no-store with mockNoStore in either order (the /mock index under a layout that calls mockState)', () => {
		// SvelteKit's setHeaders throws for a header that is already set.
		const strictSetHeaders = () => {
			const headers: Record<string, string> = {};
			const setHeaders = (values: Record<string, string>) => {
				for (const [key, value] of Object.entries(values)) {
					if (key in headers) throw new Error(`"${key}" header is already set`);
					headers[key] = value;
				}
			};
			return { headers, setHeaders };
		};
		const url = new URL('http://localhost/mock');

		const layoutFirst = strictSetHeaders();
		mockState(states, { url, setHeaders: layoutFirst.setHeaders }, true);
		mockNoStore(layoutFirst.setHeaders);
		mockNoStore(layoutFirst.setHeaders);
		expect(layoutFirst.headers).toEqual({
			[MOCK_STATE_HEADER]: 'filled',
			'cache-control': 'no-store'
		});

		const pageFirst = strictSetHeaders();
		mockNoStore(pageFirst.setHeaders);
		mockState(states, { url, setHeaders: pageFirst.setHeaders }, true);
		expect(pageFirst.headers).toEqual({
			[MOCK_STATE_HEADER]: 'filled',
			'cache-control': 'no-store'
		});
	});

	it('encodes a non-ASCII state id in the header', () => {
		const event = makeEvent(`?state=${encodeURIComponent('空の一覧')}`);
		expect(mockState({ 空の一覧: { message: '' } }, event, true)).toEqual({ message: '' });
		expect(event.headers[MOCK_STATE_HEADER]).toBe(encodeURIComponent('空の一覧'));
	});

	it('returns 404 for unknown states, prototype keys, and empty fixtures', () => {
		for (const name of ['missing', 'toString', '__proto__', 'constructor']) {
			expect404(() => mockState(states, makeEvent(`?state=${name}`), true), name);
		}
		expect404(() => mockState({}, makeEvent(''), true), 'empty fixture');
	});
});

describe('mockIndex', () => {
	it('returns 404 while mock screens are off, even with a manifest', () => {
		resetEnv();
		expect404(() => mockIndex(manifest), 'off');
	});

	it('lists screens × states with link labels, and nothing without a manifest', () => {
		expect(mockIndex(manifest, true)).toEqual([
			{
				id: 'orders',
				name: 'Orders',
				path: '/orders',
				states: [
					{ id: 'filled', label: 'Filled' },
					{ id: 'empty', label: 'First visit Empty' }
				]
			},
			{
				id: 'order-dialog',
				name: 'Order Dialog',
				path: '/orders',
				states: [{ id: 'confirm-delete', label: 'Confirm delete' }]
			}
		]);
		expect(mockIndex(undefined, true)).toEqual([]);
	});
});
