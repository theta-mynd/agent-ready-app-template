// Manifest check for `overlay_of`, used by e2e/mock-screens.spec.ts (kept free of Playwright imports so
// tests/mock-screens-overlay.test.ts can run it under Vitest).
import type { MockScreen } from '../src/lib/server/mock';

const pathnameOf = (url: string) => new URL(url, 'http://localhost').pathname;

/**
 * Problems with `overlay_of` in the manifest; empty when there are none. A screen with `overlay_of` skips
 * the path-level checks (first state without `?state=`, unknown `?state=`), so the field must name a
 * screen that runs them for the same route: an existing screen that is not an overlay itself, at the same
 * path (a query is ignored), and scaffolded when the overlay is.
 */
export function overlayErrors(screens: MockScreen[]): string[] {
	const errors: string[] = [];
	for (const screen of screens) {
		if (!screen.overlay_of) continue;
		const label = `${screen.id}: overlay_of ${JSON.stringify(screen.overlay_of)}`;
		const target = screens.find((candidate) => candidate.id === screen.overlay_of);
		if (!target) {
			errors.push(`${label} is not the id of a screen`);
		} else if (target.overlay_of) {
			errors.push(`${label} names a screen that is an overlay itself`);
		} else if (pathnameOf(target.path) !== pathnameOf(screen.path)) {
			errors.push(`${label} names a screen at another path (${target.path}, not ${screen.path})`);
		} else if ((screen.scaffolded ?? true) && !(target.scaffolded ?? true)) {
			errors.push(
				`${label} names a screen with scaffolded: false, which runs no path-level checks`
			);
		}
	}
	return errors;
}
