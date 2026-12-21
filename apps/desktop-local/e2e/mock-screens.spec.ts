// Mock screens: the screens × states listed in src/lib/mock/screens.json (see "Mock Screens" in README.md).
// - `bun run test:mock` (dev server with ENABLE_MOCK_SCREENS=true): opens every state at the main window's
//   minimum and default size, checks that the state took effect (`data-mock-state` on <html>), that the
//   state's `items` (data-testid) and `texts` are visible and that required fields are marked required,
//   and writes test-reports/mock/<state>--<screen>-<width>.png.
// - `bun run test:e2e` (flag off, as in every build): `/mock` is not found, `?state=` is ignored, and a
//   screen's `missing` URL (an ID that does not exist) is not found.
import path from 'node:path';
import type { MockScreen } from '../src/lib/mock';
import { expect, type Page, test } from './fixtures';
import { overlayErrors } from './mock-screens.overlay';
import {
	MOCK_SHOTS_DIR,
	MOCK_SIGNED_OUT_PARAM,
	MOCK_STATE_ATTRIBUTE,
	MOCK_VIEWPORTS,
	manifest
} from './mock-screens.shared';

const MOCK_ON = process.env.E2E_MOCK_SCREENS === 'true';
const INDEX_PATH = manifest?.index ?? '/mock';
const screens = manifest?.screens ?? [];
const needsAuth = (screen: MockScreen) => screen.auth ?? true;
const withQuery = (url: string, query: string) => `${url}${url.includes('?') ? '&' : '?'}${query}`;
// With the flag on, the in-memory IPC mock starts signed in; a screen with `auth: false` is opened
// signed out. With the flag off the parameter does nothing.
const signedOut = (screen: MockScreen, url: string) =>
	needsAuth(screen) ? url : withQuery(url, `${MOCK_SIGNED_OUT_PARAM}=1`);
/** The same URL as the link on the index page (`mockStateUrl` in src/lib/mock.ts). */
const stateUrl = (screen: MockScreen, stateId: string) =>
	signedOut(screen, withQuery(screen.path, `state=${encodeURIComponent(stateId)}`));
const pathnameOf = (url: string) => new URL(url, 'http://localhost').pathname;

/** Reject manifest ids that could escape `MOCK_SHOTS_DIR` or create subdirectories. */
function screenshotPath(stateId: string, screenId: string, width: number): string {
	for (const [label, value] of [
		['state.id', stateId],
		['screen.id', screenId]
	] as const) {
		if (
			!value ||
			value === '.' ||
			value === '..' ||
			value.includes('..') ||
			/[/\\\0]/.test(value)
		) {
			throw new Error(`Invalid ${label} for screenshot filename: ${JSON.stringify(value)}`);
		}
	}
	const shotsRoot = path.resolve(MOCK_SHOTS_DIR);
	const resolved = path.resolve(shotsRoot, `${stateId}--${screenId}-${width}.png`);
	if (path.dirname(resolved) !== shotsRoot) {
		throw new Error(`Screenshot path escapes ${MOCK_SHOTS_DIR}: ${resolved}`);
	}
	return resolved;
}

test.describe('mock screens (test:mock)', () => {
	test.skip(!MOCK_ON, 'Runs with `bun run test:mock`');
	test.use({ colorScheme: 'light' });

	// A wrong `overlay_of` would drop the path-level checks below without a failure.
	test('every overlay_of names the underlying screen at the same path', () => {
		expect(overlayErrors(screens)).toEqual([]);
	});

	test('index lists every screen × state', async ({ page }) => {
		await page.goto(INDEX_PATH);
		if (screens.length === 0) {
			await expect(page.getByTestId('mock-empty')).toBeVisible();
			return;
		}
		for (const screen of screens) {
			for (const state of screen.states) {
				const label = state.group ? `${state.group} ${state.title}` : state.title;
				await expect(page.locator(`a[href="${stateUrl(screen, state.id)}"]`)).toHaveText(label);
			}
		}
	});

	for (const screen of screens) {
		const scaffolded = screen.scaffolded ?? true;
		const required = new Set((screen.items ?? []).filter((i) => i.required).map((i) => i.id));

		test.describe(`${screen.id} ${screen.name}`, () => {
			// A screen overlaid on another (`overlay_of`) shares its path, so the first state there is the other screen's.
			if (scaffolded && !screen.overlay_of) {
				test('serves the first state without ?state=', async ({ page }) => {
					await page.goto(signedOut(screen, screen.path));
					await expect(page.locator('html')).toHaveAttribute(
						MOCK_STATE_ATTRIBUTE,
						encodeURIComponent(screen.states[0]?.id ?? '')
					);
				});

				test('is not found for an unknown ?state=', async ({ page }) => {
					await page.goto(stateUrl(screen, 'no-such-state'));
					await expect(page.getByText('Unknown mock state: no-such-state')).toBeVisible();
					await expect(page.locator('html')).not.toHaveAttribute(MOCK_STATE_ATTRIBUTE);
				});
			}

			for (const state of screen.states) {
				test(`${state.id} ${state.title}`, async ({ page }) => {
					const url = stateUrl(screen, state.id);
					const items = scaffolded ? (state.items ?? []) : [];
					const texts = scaffolded ? (state.texts ?? []) : [];
					for (const viewport of MOCK_VIEWPORTS) {
						await page.setViewportSize(viewport);
						await page.goto(url);
						// Screens that do not switch on ?state= (scaffolded: false) only get screenshots.
						if (scaffolded) {
							await expect(page.locator('html'), url).toHaveAttribute(
								MOCK_STATE_ATTRIBUTE,
								encodeURIComponent(state.id)
							);
						}
						for (const item of items) {
							const element = page.getByTestId(item).first();
							await expect(element, item).toBeVisible();
							if (!required.has(item)) continue;
							// The element or a control inside it (a radio group) is required.
							const isRequired = await element.evaluate((el) => {
								const selector = ':required, [aria-required="true"]';
								return el.matches(selector) || el.querySelector(selector) !== null;
							});
							expect(isRequired, `${item} is required but not marked required`).toBe(true);
							// A required <select> blocks submission only with an empty first option.
							const hasPlaceholder = await element.evaluate((el) => {
								const select = el instanceof HTMLSelectElement ? el : el.querySelector('select');
								return select ? select.options[0]?.value === '' : null;
							});
							expect(
								hasPlaceholder,
								`${item} is a required select without an empty first option`
							).not.toBe(false);
						}
						for (const text of texts) {
							await expect(page.getByText(text).first(), text).toBeVisible();
						}
						// Nothing above waited for the screen to render: let its requests settle instead.
						if (items.length === 0 && texts.length === 0) {
							await page.waitForLoadState('networkidle');
						}
						// A redirect (for example to /login without a session) would capture another screen.
						expect(pathnameOf(page.url()), `${url} redirected`).toBe(pathnameOf(screen.path));
						await page.screenshot({
							path: screenshotPath(state.id, screen.id, viewport.width),
							fullPage: true,
							animations: 'disabled'
						});
					}
				});
			}
		});
	}
});

test.describe('mock screens are off (test:e2e)', () => {
	test.skip(MOCK_ON, 'The test:mock server serves mock screens');

	/**
	 * Opens `url` the way a user of the running app reaches it. A screen that needs a session is reached
	 * by signing in and following a link: the mocked session lives in memory, so a full page load of the
	 * URL would start signed out and end on /login.
	 */
	async function open(page: Page, screen: MockScreen, url: string): Promise<void> {
		if (!needsAuth(screen)) {
			await page.goto(url);
		} else {
			await page.goto('/login');
			await page.getByRole('button', { name: 'Fill test credentials' }).click();
			await page.getByRole('button', { name: 'Sign in' }).click();
			await expect(page).toHaveURL(/\/$/);
			await page.evaluate((href) => {
				const link = document.createElement('a');
				link.href = href;
				document.body.append(link);
				link.click();
				link.remove();
			}, url);
		}
		await expect(page).toHaveURL(url);
		await page.waitForLoadState('networkidle');
	}

	test(`${INDEX_PATH} is not found`, async ({ page }) => {
		await page.goto(INDEX_PATH);
		await expect(page.getByText('404', { exact: true })).toBeVisible();
		await expect(page.getByTestId('mock-empty')).toHaveCount(0);
		await expect(page.getByTestId('mock-screen')).toHaveCount(0);
	});

	for (const screen of screens.filter((s) => s.scaffolded ?? true)) {
		test(`${screen.id} ignores ?state=`, async ({ page }) => {
			// A state id that no fixture has: a load that still looked at ?state= would end in an error page.
			await open(page, screen, stateUrl(screen, 'no-such-state'));
			await expect(page.locator('html')).not.toHaveAttribute(MOCK_STATE_ATTRIBUTE);
			await expect(page.getByText('Unknown mock state: no-such-state')).toHaveCount(0);
		});
	}

	for (const screen of screens.filter((s) => s.missing)) {
		test(`${screen.id} is not found for an ID that does not exist`, async ({ page }) => {
			await open(page, screen, signedOut(screen, screen.missing ?? ''));
			await expect(page.getByText('404', { exact: true })).toBeVisible();
		});
	}
});
