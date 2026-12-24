// Verifies that the committed third-party license notice
// (`src-tauri/resources/licenses.html`) matches what cargo-about generates from
// `Cargo.lock`. Runs without a POSIX shell so `bun run licenses:check` also works on
// Windows, where a default Git checkout may convert the committed file to CRLF line endings.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CARGO_ABOUT_VERSION = '0.9.2';
const INSTALL_HINT = `cargo install --locked --features cli cargo-about@${CARGO_ABOUT_VERSION}`;
const MAX_REPORTED_LINES = 10;

const nativeDir = resolve(import.meta.dir, '..');
const committedPath = join(nativeDir, 'src-tauri', 'resources', 'licenses.html');

function normalizeLineEndings(text: string): string {
	return text.replace(/\r\n/g, '\n');
}

function cargoAboutVersion(): string | null {
	const result = spawnSync('cargo', ['about', '--version'], { encoding: 'utf8' });
	if (result.error || result.status !== 0) return null;
	return result.stdout.trim().split(/\s+/).pop() ?? '';
}

function reportDifferences(committed: string, generated: string): void {
	const committedLines = committed.split('\n');
	const generatedLines = generated.split('\n');
	const total = Math.max(committedLines.length, generatedLines.length);
	let reported = 0;
	let differing = 0;

	for (let i = 0; i < total; i++) {
		if (committedLines[i] === generatedLines[i]) continue;
		differing++;
		if (reported >= MAX_REPORTED_LINES) continue;
		reported++;
		console.error(`line ${i + 1}:`);
		console.error(`  - committed: ${committedLines[i] ?? '<missing>'}`);
		console.error(`  + generated: ${generatedLines[i] ?? '<missing>'}`);
	}

	if (differing > reported) {
		console.error(`... and ${differing - reported} more differing line(s).`);
	}
}

function main(): number {
	const version = cargoAboutVersion();
	if (version === null) {
		console.error('cargo-about is not installed (or `cargo about` failed to run).');
		console.error(`Install the version CI uses: ${INSTALL_HINT}`);
		return 1;
	}
	if (version !== CARGO_ABOUT_VERSION) {
		console.warn(
			`warning: cargo-about ${version} is installed, but CI uses ${CARGO_ABOUT_VERSION}; ` +
				`other versions can generate different output. Install it with: ${INSTALL_HINT}`
		);
	}

	if (!existsSync(committedPath)) {
		console.error(`Missing ${committedPath}.`);
		console.error('Run `bun run licenses:generate` in apps/native and commit the result.');
		return 1;
	}

	const workDir = mkdtempSync(join(tmpdir(), 'native-licenses-'));
	try {
		const generatedPath = join(workDir, 'licenses.html');
		const result = spawnSync(
			'cargo',
			[
				'about',
				'generate',
				'--manifest-path',
				'src-tauri/Cargo.toml',
				'--config',
				'src-tauri/about.toml',
				'--locked',
				'--fail',
				'-o',
				generatedPath,
				'src-tauri/about.hbs'
			],
			{ cwd: nativeDir, stdio: 'inherit' }
		);
		if (result.error) {
			console.error(`Failed to run cargo-about: ${result.error.message}`);
			return 1;
		}
		if (result.status !== 0) {
			console.error('cargo-about failed (see the output above).');
			return 1;
		}

		const committed = normalizeLineEndings(readFileSync(committedPath, 'utf8'));
		const generated = normalizeLineEndings(readFileSync(generatedPath, 'utf8'));
		if (committed === generated) {
			console.log('src-tauri/resources/licenses.html is up to date.');
			return 0;
		}

		console.error('src-tauri/resources/licenses.html is out of date with Cargo.lock:');
		reportDifferences(committed, generated);
		console.error(
			'Run `bun run licenses:generate` in apps/native and commit src-tauri/resources/licenses.html.'
		);
		return 1;
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
}

process.exit(main());
