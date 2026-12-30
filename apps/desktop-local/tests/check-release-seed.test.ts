import { describe, expect, it } from 'vitest';
import { parseCargoBinaryName } from '../scripts/check-release-seed.js';

describe('parseCargoBinaryName', () => {
	it('resolves a single binary matching the package name', () => {
		const metadata = JSON.stringify({
			packages: [
				{
					name: 'my-local-app',
					targets: [
						{ name: 'my_local_app_lib', kind: ['lib', 'cdylib', 'staticlib'] },
						{ name: 'my-local-app', kind: ['bin'] }
					]
				}
			]
		});
		expect(parseCargoBinaryName(metadata)).toBe('my-local-app');
	});

	it('prefers default_run, then package name, then first bin target', () => {
		const multiBin = JSON.stringify({
			packages: [
				{
					name: 'my-local-app',
					targets: [
						{ name: 'batch', kind: ['bin'] },
						{ name: 'my-local-app', kind: ['bin'] }
					]
				}
			]
		});
		expect(parseCargoBinaryName(multiBin)).toBe('my-local-app');

		const withDefaultRun = JSON.stringify({
			packages: [
				{
					name: 'my-local-app',
					default_run: 'desktop-main',
					targets: [
						{ name: 'batch', kind: ['bin'] },
						{ name: 'desktop-main', kind: ['bin'] },
						{ name: 'my-local-app', kind: ['bin'] }
					]
				}
			]
		});
		expect(parseCargoBinaryName(withDefaultRun)).toBe('desktop-main');

		const fallbackFirst = JSON.stringify({
			packages: [
				{
					name: 'my-local-app',
					targets: [
						{ name: 'custom-app', kind: ['bin'] },
						{ name: 'worker', kind: ['bin'] }
					]
				}
			]
		});
		expect(parseCargoBinaryName(fallbackFirst)).toBe('custom-app');
	});

	it('throws descriptive errors for invalid JSON, empty packages, or missing bin targets', () => {
		expect(() => parseCargoBinaryName('not-json')).toThrow('Failed to parse cargo metadata JSON');
		expect(() => parseCargoBinaryName(JSON.stringify({ packages: [] }))).toThrow('no packages');
		expect(() =>
			parseCargoBinaryName(
				JSON.stringify({
					packages: [
						{
							name: 'lib-only',
							targets: [{ name: 'lib_only', kind: ['lib'] }]
						}
					]
				})
			)
		).toThrow('Could not resolve binary target name');
	});
});
