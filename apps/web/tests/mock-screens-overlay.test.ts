import { describe, expect, it } from 'vitest';
import { overlayErrors } from '../e2e/mock-screens.overlay';
import type { MockScreen } from '../src/lib/server/mock';

const screen = (fields: Partial<MockScreen> & { id: string }): MockScreen => ({
	name: fields.id,
	path: '/orders',
	states: [{ id: 'filled', title: 'Filled' }],
	...fields
});

const orders = screen({ id: 'orders' });

describe('overlayErrors', () => {
	it('accepts a manifest without overlays', () => {
		expect(overlayErrors([])).toEqual([]);
		expect(overlayErrors([orders, screen({ id: 'settings', path: '/settings' })])).toEqual([]);
	});

	it('accepts an overlay on a screen at the same path', () => {
		expect(overlayErrors([orders, screen({ id: 'order-dialog', overlay_of: 'orders' })])).toEqual(
			[]
		);
	});

	it('ignores the query when comparing paths', () => {
		expect(
			overlayErrors([
				orders,
				screen({ id: 'order-dialog', path: '/orders?dialog=new', overlay_of: 'orders' })
			])
		).toEqual([]);
	});

	it('reports an id that no screen has', () => {
		expect(overlayErrors([orders, screen({ id: 'order-dialog', overlay_of: 'order' })])).toEqual([
			'order-dialog: overlay_of "order" is not the id of a screen'
		]);
	});

	it('reports a screen at another path', () => {
		expect(
			overlayErrors([orders, screen({ id: 'item-dialog', path: '/items', overlay_of: 'orders' })])
		).toEqual([
			'item-dialog: overlay_of "orders" names a screen at another path (/orders, not /items)'
		]);
	});

	it('reports an overlay on an overlay, including itself', () => {
		expect(
			overlayErrors([
				orders,
				screen({ id: 'order-dialog', overlay_of: 'orders' }),
				screen({ id: 'confirm', overlay_of: 'order-dialog' }),
				screen({ id: 'loop', overlay_of: 'loop' })
			])
		).toEqual([
			'confirm: overlay_of "order-dialog" names a screen that is an overlay itself',
			'loop: overlay_of "loop" names a screen that is an overlay itself'
		]);
	});

	it('reports a screenshot-only screen under a scaffolded overlay', () => {
		const shots = screen({ id: 'orders', scaffolded: false });
		expect(overlayErrors([shots, screen({ id: 'order-dialog', overlay_of: 'orders' })])).toEqual([
			'order-dialog: overlay_of "orders" names a screen with scaffolded: false, which runs no path-level checks'
		]);
		expect(
			overlayErrors([
				shots,
				screen({ id: 'order-dialog', overlay_of: 'orders', scaffolded: false })
			])
		).toEqual([]);
	});
});
