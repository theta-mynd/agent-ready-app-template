import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	type BrowserContext,
	test as base,
	type CDPSession,
	expect,
	type Page
} from '@playwright/test';

const COVERAGE_ENABLED = process.env.E2E_COVERAGE === 'true';
const COVERAGE_DIR = process.env.E2E_COVERAGE_DIR;

type RawScriptCoverage = {
	scriptId: string;
	url: string;
	functions: Awaited<ReturnType<Page['coverage']['stopJSCoverage']>>[number]['functions'];
};

function isImmutableAssetUrl(rawUrl: string): boolean {
	try {
		return new URL(rawUrl).pathname.startsWith('/_app/immutable/');
	} catch {
		return false;
	}
}

function writeCoverageEntries(entries: RawScriptCoverage[]): void {
	if (!COVERAGE_DIR || entries.length === 0) return;
	mkdirSync(COVERAGE_DIR, { recursive: true });
	writeFileSync(
		join(COVERAGE_DIR, `v8-${process.pid}-${randomUUID()}.json`),
		JSON.stringify({ result: entries }),
		'utf8'
	);
}

/**
 * Shared Playwright test entrypoint.
 *
 * When `E2E_COVERAGE=true` (set by `bun run test:coverage:screens`), a worker-scoped auto fixture
 * collects Chromium V8 JS coverage via CDP (`allowTriggeredUpdates: true` so coverage deltas are
 * preserved across full-page navigations and reloads) across every page opened in the worker —
 * including pages from `browser.newContext()` / `context.newPage()` and popup tabs — and writes
 * raw entries to `E2E_COVERAGE_DIR`. Regular `bun run test:e2e` and `bun run test:mock` runs are
 * a no-op.
 */
export const test = base.extend<object, { _screenCoverage: undefined }>({
	_screenCoverage: [
		async ({ browser, browserName }, use) => {
			if (!COVERAGE_ENABLED || !COVERAGE_DIR || browserName !== 'chromium') {
				await use(undefined);
				return;
			}

			interface PageSession {
				cdp: CDPSession;
				entries: RawScriptCoverage[];
			}

			const trackedPages = new Set<Page>();
			const pendingSessions = new WeakMap<Page, Promise<PageSession | null>>();
			const flushing = new WeakSet<Page>();

			const collectFiltered = (target: RawScriptCoverage[], result: RawScriptCoverage[]): void => {
				for (const entry of result) {
					if (!entry.url || !isImmutableAssetUrl(entry.url)) continue;
					target.push({
						scriptId: entry.scriptId,
						url: entry.url,
						functions: entry.functions
					});
				}
			};

			const flushPage = async (page: Page): Promise<void> => {
				if (!trackedPages.has(page) || flushing.has(page)) return;
				flushing.add(page);
				try {
					const session = await pendingSessions.get(page);
					if (!session) return;
					if (!page.isClosed()) {
						try {
							const final = await session.cdp.send('Profiler.takePreciseCoverage');
							collectFiltered(session.entries, final.result as RawScriptCoverage[]);
							await session.cdp.send('Profiler.stopPreciseCoverage').catch(() => {});
							await session.cdp.send('Profiler.disable').catch(() => {});
						} catch {
							// Keep any delta updates already collected if the page target closed early.
						}
					}
					writeCoverageEntries(session.entries);
					await session.cdp.detach().catch(() => {});
				} finally {
					trackedPages.delete(page);
				}
			};

			const trackPage = (context: BrowserContext, page: Page): Promise<PageSession | null> => {
				const existing = pendingSessions.get(page);
				if (existing) return existing;
				trackedPages.add(page);
				const origClose = page.close.bind(page);
				page.close = (async (...args: Parameters<Page['close']>) => {
					await flushPage(page);
					return origClose(...args);
				}) as Page['close'];

				const startPromise = (async (): Promise<PageSession | null> => {
					try {
						const cdp = await context.newCDPSession(page);
						const entries: RawScriptCoverage[] = [];
						cdp.on('Profiler.preciseCoverageDeltaUpdate', (event) => {
							collectFiltered(entries, event.result as RawScriptCoverage[]);
						});
						await cdp.send('Profiler.enable');
						await cdp.send('Profiler.startPreciseCoverage', {
							callCount: true,
							detailed: true,
							allowTriggeredUpdates: true
						});
						return { cdp, entries };
					} catch {
						trackedPages.delete(page);
						return null;
					}
				})();
				pendingSessions.set(page, startPromise);
				return startPromise;
			};

			const instrumentContext = (context: BrowserContext): BrowserContext => {
				context.on('page', (page) => {
					void trackPage(context, page);
				});

				const origNewPage = context.newPage.bind(context);
				context.newPage = (async (...args: Parameters<BrowserContext['newPage']>) => {
					const page = await origNewPage(...args);
					await trackPage(context, page);
					return page;
				}) as BrowserContext['newPage'];

				const origContextClose = context.close.bind(context);
				context.close = (async (...args: Parameters<BrowserContext['close']>) => {
					for (const page of context.pages()) {
						await flushPage(page);
					}
					return origContextClose(...args);
				}) as BrowserContext['close'];

				return context;
			};

			const origNewContext = browser.newContext.bind(browser);
			browser.newContext = (async (...args: Parameters<typeof browser.newContext>) => {
				const context = await origNewContext(...args);
				return instrumentContext(context);
			}) as typeof browser.newContext;

			try {
				await use(undefined);
			} finally {
				browser.newContext = origNewContext;
				for (const page of [...trackedPages]) {
					await flushPage(page);
				}
			}
		},
		{ scope: 'worker', auto: true }
	]
});

/** Options of `test` in `standard-fixtures.ts`. `playwright.config.ts` sets them, also in projects without that file. */
export interface StandardTestOptions {
	uiLocale: string;
}

export type { BrowserContext, Page };
export { expect };
