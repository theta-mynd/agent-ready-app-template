// Mock screens: the screens × states listed in src/lib/mock/screens.json (see "Mock Screens" in README.md).
// - `bun run test:mock` (ENABLE_MOCK_SCREENS=true server): opens every state at two widths, checks that the
//   state took effect (`x-mock-state` header), that the state's `items` (data-testid) and `texts` are visible
//   and that required fields are marked required, and writes test-reports/mock/<state>--<screen>-<width>.png.
// - `bun run test:e2e` (flag off, as in production): `/mock` is 404, `?state=` is ignored, and a screen's
//   `missing` URL (an ID that does not exist) is 404.
import path from 'node:path';
import { type BrowserContext, expect, test } from './fixtures';
import { overlayErrors } from './mock-screens.overlay';
import {
	MOCK_SESSION_FILE,
	MOCK_SHOTS_DIR,
	MOCK_STATE_HEADER,
	manifest,
	signIn
} from './mock-screens.shared';

const MOCK_ON = process.env.E2E_MOCK_SCREENS === 'true';
const WIDTHS = [375, 1280];
const INDEX_PATH = manifest?.index ?? '/mock';
const screens = manifest?.screens ?? [];
const stateUrl = (screenPath: string, stateId: string) =>
	`${screenPath}?state=${encodeURIComponent(stateId)}`;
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

	test.describe('index', () => {
		test.use({ storageState: MOCK_SESSION_FILE });

		test('lists every screen × state', async ({ page }) => {
			const response = await page.goto(INDEX_PATH);
			expect(response?.status()).toBe(200);
			expect(response?.headers()['cache-control']).toBe('no-store');
			if (screens.length === 0) {
				await expect(page.getByTestId('mock-empty')).toBeVisible();
				return;
			}
			for (const screen of screens) {
				for (const state of screen.states) {
					const label = state.group ? `${state.group} ${state.title}` : state.title;
					await expect(page.locator(`a[href="${stateUrl(screen.path, state.id)}"]`)).toHaveText(
						label
					);
				}
			}
		});
	});

	for (const screen of screens) {
		const scaffolded = screen.scaffolded ?? true;
		const required = new Set((screen.items ?? []).filter((i) => i.required).map((i) => i.id));

		test.describe(`${screen.id} ${screen.name}`, () => {
			if (screen.auth ?? true) test.use({ storageState: MOCK_SESSION_FILE });

			// A screen overlaid on another (`overlay_of`) shares its path, so the first state there is the other screen's.
			if (scaffolded && !screen.overlay_of) {
				test('serves the first state without ?state=', async ({ page }) => {
					const response = await page.goto(screen.path);
					expect(response?.status()).toBe(200);
					expect(response?.headers()[MOCK_STATE_HEADER]).toBe(
						encodeURIComponent(screen.states[0]?.id ?? '')
					);
				});

				test('returns 404 for an unknown ?state=', async ({ page }) => {
					const response = await page.goto(stateUrl(screen.path, 'no-such-state'));
					expect(response?.status()).toBe(404);
				});
			}

			for (const state of screen.states) {
				test(`${state.id} ${state.title}`, async ({ page }) => {
					const url = stateUrl(screen.path, state.id);
					for (const width of WIDTHS) {
						await page.setViewportSize({ width, height: 800 });
						const response = await page.goto(url);
						expect(response?.status(), url).toBe(200);
						// A redirect (for example away from /login when signed in) would capture another screen.
						expect(pathnameOf(page.url()), `${url} redirected`).toBe(pathnameOf(screen.path));
						// Screens that do not switch on ?state= (scaffolded: false) only get screenshots.
						if (scaffolded) {
							expect(response?.headers()[MOCK_STATE_HEADER], url).toBe(
								encodeURIComponent(state.id)
							);
							for (const item of state.items ?? []) {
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
							for (const text of state.texts ?? []) {
								await expect(page.getByText(text).first(), text).toBeVisible();
							}
						}
						await page.screenshot({
							path: screenshotPath(state.id, screen.id, width),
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

	// Sign in once for the group: Better Auth rate-limits sign-in (3 per 10 seconds by default), and the
	// smoke tests sign in as well (signIn retries once on 429).
	let session: BrowserContext;

	test.beforeAll(async ({ browser }) => {
		session = await browser.newContext();
		const page = await session.newPage();
		await signIn(page);
		await page.close();
	});

	test.afterAll(async () => {
		await session?.close();
	});

	test(`${INDEX_PATH} is 404`, async () => {
		const page = await session.newPage();
		try {
			expect((await page.goto(INDEX_PATH))?.status()).toBe(404);
		} finally {
			await page.close();
		}
	});

	for (const screen of screens.filter((s) => s.scaffolded ?? true)) {
		const needsAuth = screen.auth ?? true;
		test(`${screen.id} ignores ?state=`, async ({ browser }) => {
			const anonymousContext = needsAuth ? undefined : await browser.newContext();
			const page = await (anonymousContext ?? session).newPage();
			try {
				const stateId = screen.states[0]?.id ?? 'any';
				const response = await page.goto(stateUrl(screen.path, stateId));
				expect(response?.headers()[MOCK_STATE_HEADER], screen.path).toBeUndefined();
			} finally {
				await page.close();
				await anonymousContext?.close();
			}
		});
	}

	for (const screen of screens.filter((s) => s.missing)) {
		const needsAuth = screen.auth ?? true;
		test(`${screen.id} returns 404 for an ID that does not exist`, async ({ browser }) => {
			const anonymousContext = needsAuth ? undefined : await browser.newContext();
			const page = await (anonymousContext ?? session).newPage();
			try {
				const url = screen.missing ?? '';
				const response = await page.goto(url);
				expect(response?.request().redirectedFrom()?.url(), url).toBeUndefined();
				expect(response?.status(), url).toBe(404);
			} finally {
				await page.close();
				await anonymousContext?.close();
			}
		});
	}
});
