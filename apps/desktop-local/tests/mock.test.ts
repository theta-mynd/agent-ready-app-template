import { isHttpError } from '@sveltejs/kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	MOCK_SIGNED_OUT_PARAM,
	type MockScreen,
	mockEnabled,
	mockIndex,
	mockServedState,
	mockState,
	mockStateUrl
} from '../src/lib/mock.js';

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
		overlayScreen,
		{
			id: 'setup',
			name: 'First-time setup',
			path: '/login?mockSetup=1',
			auth: false,
			states: [{ id: 'blank form', title: 'Blank' }]
		}
	]
};

// Each test uses its own path: `mockState` remembers the state it served per URL.
let eventCount = 0;
function makeEvent(search: string) {
	eventCount += 1;
	return { url: new URL(`http://localhost/orders-${eventCount}${search}`) };
}

function expect404(fn: () => unknown, label: string): void {
	try {
		fn();
		expect.unreachable(label);
	} catch (e) {
		expect(isHttpError(e, 404), label).toBe(true);
	}
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('mockEnabled', () => {
	it('is off under Vitest, whatever ENABLE_MOCK_SCREENS says', () => {
		expect(mockEnabled()).toBe(false);
	});

	it('follows the compile-time flag', () => {
		vi.stubGlobal('__MOCK_SCREENS__', true);
		expect(mockEnabled()).toBe(true);
		vi.stubGlobal('__MOCK_SCREENS__', false);
		expect(mockEnabled()).toBe(false);
	});

	it('stays off inside the native Tauri runtime even when __MOCK_SCREENS__ is true', () => {
		vi.stubGlobal('__MOCK_SCREENS__', true);
		vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
		expect(mockEnabled()).toBe(false);
		expect(mockState(states, makeEvent('?state=empty'))).toBeUndefined();
		expect404(() => mockIndex(manifest), 'tauri runtime');
	});
});

describe('mockState', () => {
	it('returns the state named by ?state= and remembers it for the URL', () => {
		const event = makeEvent('?state=empty');
		expect(mockState(states, event, true)).toEqual({ message: '' });
		expect(mockServedState(event.url)).toBe('empty');
		// Only for that URL: another query of the same path was not served.
		expect(mockServedState(new URL(`${event.url.origin}${event.url.pathname}`))).toBeUndefined();
	});

	it('returns the first state without ?state=', () => {
		const event = makeEvent('');
		expect(mockState(states, event, true)).toEqual({ message: 'Saved' });
		expect(mockServedState(event.url)).toBe('filled');
	});

	it('returns undefined and ignores ?state= while mock screens are off', () => {
		for (const search of ['?state=filled', '?state=missing', '']) {
			const event = makeEvent(search);
			expect(mockState(states, event), search).toBeUndefined();
			expect(mockServedState(event.url), search).toBeUndefined();
		}
	});

	it('uses the compile-time flag when `enabled` is not passed', () => {
		vi.stubGlobal('__MOCK_SCREENS__', true);
		expect(mockState(states, makeEvent('?state=empty'))).toEqual({ message: '' });
	});

	it('encodes a non-ASCII state id', () => {
		const event = makeEvent(`?state=${encodeURIComponent('空の一覧')}`);
		expect(mockState({ 空の一覧: { message: '' } }, event, true)).toEqual({ message: '' });
		expect(mockServedState(event.url)).toBe(encodeURIComponent('空の一覧'));
	});

	it('returns 404 for unknown states, prototype keys, and empty fixtures', () => {
		for (const name of ['missing', 'toString', '__proto__', 'constructor']) {
			const event = makeEvent(`?state=${name}`);
			expect404(() => mockState(states, event, true), name);
			expect(mockServedState(event.url), name).toBeUndefined();
		}
		expect404(() => mockState({}, makeEvent(''), true), 'empty fixture');
	});
});

describe('page load pattern', () => {
	// The line a `+page.ts` uses (see "Mock Screens" in README.md).
	const loadFromBackend = vi.fn(async () => ({ message: 'From the backend' }));
	const load = async (event: { url: URL }) =>
		(__MOCK_SCREENS__ ? mockState(states, event) : undefined) ?? (await loadFromBackend());

	afterEach(() => {
		loadFromBackend.mockClear();
	});

	it('serves fixtures and never calls the backend while mock screens are on', async () => {
		vi.stubGlobal('__MOCK_SCREENS__', true);
		expect(await load(makeEvent('?state=empty'))).toEqual({ message: '' });
		expect(await load(makeEvent(''))).toEqual({ message: 'Saved' });
		await expect(load(makeEvent('?state=missing'))).rejects.toSatisfy((e) => isHttpError(e, 404));
		expect(loadFromBackend).not.toHaveBeenCalled();
	});

	it('loads from the backend and ignores ?state= while mock screens are off', async () => {
		for (const search of ['', '?state=empty', '?state=missing']) {
			const event = makeEvent(search);
			expect(await load(event), search).toEqual({ message: 'From the backend' });
			expect(mockServedState(event.url), search).toBeUndefined();
		}
		expect(loadFromBackend).toHaveBeenCalledTimes(3);
	});
});

describe('mockStateUrl', () => {
	it('adds ?state= to a path, and to a path that already has a query', () => {
		expect(mockStateUrl('/orders', 'empty')).toBe('/orders?state=empty');
		expect(mockStateUrl('/login?mockSetup=1', 'blank form')).toBe(
			'/login?mockSetup=1&state=blank%20form'
		);
	});

	it('opens a screen with `auth: false` signed out', () => {
		expect(MOCK_SIGNED_OUT_PARAM).toBe('mockSignedOut');
		expect(mockStateUrl('/login', 'error', false)).toBe('/login?state=error&mockSignedOut=1');
	});
});

describe('mockIndex', () => {
	it('returns 404 while mock screens are off, even with a manifest', () => {
		expect404(() => mockIndex(manifest), 'off');
	});

	it('lists screens × states with link labels and URLs, and nothing without a manifest', () => {
		expect(mockIndex(manifest, true)).toEqual([
			{
				id: 'orders',
				name: 'Orders',
				states: [
					{ id: 'filled', label: 'Filled', href: '/orders?state=filled' },
					{ id: 'empty', label: 'First visit Empty', href: '/orders?state=empty' }
				]
			},
			{
				id: 'order-dialog',
				name: 'Order Dialog',
				states: [
					{
						id: 'confirm-delete',
						label: 'Confirm delete',
						href: '/orders?state=confirm-delete'
					}
				]
			},
			{
				id: 'setup',
				name: 'First-time setup',
				states: [
					{
						id: 'blank form',
						label: 'Blank',
						href: '/login?mockSetup=1&state=blank%20form&mockSignedOut=1'
					}
				]
			}
		]);
		expect(mockIndex(undefined, true)).toEqual([]);
	});
});
