import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	hasHelpFlag,
	resolveJunitSourcePath,
	resolveNextestProfile,
	runRustTestReport,
	type SpawnCommand
} from '../scripts/test-rust-report.js';

const tempDirs: string[] = [];

function makeTempWorkspace(): {
	rootDir: string;
	cargoCwd: string;
	reportPath: string;
	sourceJunitPath: string;
} {
	const rootDir = mkdtempSync(join(tmpdir(), 'desktop-local-rust-report-'));
	tempDirs.push(rootDir);
	const cargoCwd = join(rootDir, 'src-tauri');
	mkdirSync(cargoCwd, { recursive: true });
	const reportPath = join(rootDir, 'test-reports', 'rust.xml');
	const sourceJunitPath = join(cargoCwd, 'target', 'nextest', 'ci', 'junit.xml');
	return { rootDir, cargoCwd, reportPath, sourceJunitPath };
}

function seedStaleReports(reportPath: string, sourceJunitPath: string): void {
	mkdirSync(join(reportPath, '..'), { recursive: true });
	mkdirSync(join(sourceJunitPath, '..'), { recursive: true });
	writeFileSync(reportPath, '<testsuites name="stale-report"/>', 'utf8');
	writeFileSync(sourceJunitPath, '<testsuites name="stale-source"/>', 'utf8');
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe('test-rust-report helpers', () => {
	it('detects --help/-h only before the -- separator', () => {
		expect(hasHelpFlag(['--help'])).toBe(true);
		expect(hasHelpFlag(['--lib', '-h'])).toBe(true);
		expect(hasHelpFlag(['--lib', '--', '--help'])).toBe(false);
		expect(hasHelpFlag(['--lib'])).toBe(false);
	});

	it('resolves default and explicit nextest profiles', () => {
		expect(resolveNextestProfile([])).toEqual({ profile: 'ci', explicit: false });
		expect(resolveNextestProfile(['--lib'])).toEqual({ profile: 'ci', explicit: false });
		expect(resolveNextestProfile(['--profile', 'custom'])).toEqual({
			profile: 'custom',
			explicit: true
		});
		expect(resolveNextestProfile(['-P=fast'])).toEqual({ profile: 'fast', explicit: true });
		expect(resolveNextestProfile(['-Pfast'])).toEqual({ profile: 'fast', explicit: true });
		expect(resolveNextestProfile(['-P', 'fast'])).toEqual({ profile: 'fast', explicit: true });
		expect(resolveNextestProfile(['--', '--profile', 'ignored'])).toEqual({
			profile: 'ci',
			explicit: false
		});
	});

	it('resolves the JUnit source under the nextest store dir of the crate', () => {
		const cargoCwd = join('repo', 'src-tauri');
		expect(resolveJunitSourcePath(cargoCwd, 'ci')).toBe(
			join(cargoCwd, 'target', 'nextest', 'ci', 'junit.xml')
		);
		expect(resolveJunitSourcePath(cargoCwd, 'custom')).toBe(
			join(cargoCwd, 'target', 'nextest', 'custom', 'junit.xml')
		);
	});
});

describe('runRustTestReport', () => {
	it('copies the generated JUnit XML on success and forwards extra arguments', () => {
		const { cargoCwd, reportPath, sourceJunitPath } = makeTempWorkspace();
		seedStaleReports(reportPath, sourceJunitPath);

		const freshXml = '<?xml version="1.0"?><testsuites name="fresh" tests="1" skipped="0"/>';
		const calls: Array<{ cmd: string; args: readonly string[]; cwd: unknown }> = [];

		const spawn: SpawnCommand = (cmd, args, opts) => {
			calls.push({ cmd, args, cwd: opts.cwd });
			if (args[1] === '--version') {
				return { status: 0, signal: null, error: undefined };
			}
			// Stale reports must already be gone before nextest runs.
			expect(existsSync(reportPath)).toBe(false);
			expect(existsSync(sourceJunitPath)).toBe(false);
			mkdirSync(join(sourceJunitPath, '..'), { recursive: true });
			writeFileSync(sourceJunitPath, freshXml, 'utf8');
			return { status: 0, signal: null, error: undefined };
		};

		const exitCode = runRustTestReport({
			cargoCwd,
			reportPath,
			extraArgs: ['--lib'],
			env: {},
			spawn,
			log: { info: () => {}, error: () => {} }
		});

		expect(exitCode).toBe(0);
		expect(readFileSync(reportPath, 'utf8')).toBe(freshXml);
		expect(calls).toEqual([
			{ cmd: 'cargo', args: ['nextest', '--version'], cwd: cargoCwd },
			{ cmd: 'cargo', args: ['nextest', 'run', '--profile', 'ci', '--lib'], cwd: cargoCwd }
		]);
	});

	it('removes stale reports and leaves reportPath absent when the Rust build fails', () => {
		const { cargoCwd, reportPath, sourceJunitPath } = makeTempWorkspace();
		seedStaleReports(reportPath, sourceJunitPath);

		const spawn: SpawnCommand = (_cmd, args) => {
			if (args[1] === '--version') {
				return { status: 0, signal: null, error: undefined };
			}
			// Simulate compile failure: nextest exits 101 without writing junit.xml.
			return { status: 101, signal: null, error: undefined };
		};

		const exitCode = runRustTestReport({
			cargoCwd,
			reportPath,
			extraArgs: [],
			env: {},
			spawn,
			log: { info: () => {}, error: () => {} }
		});

		expect(exitCode).toBe(101);
		expect(existsSync(reportPath)).toBe(false);
		expect(existsSync(sourceJunitPath)).toBe(false);
	});

	it('copies the JUnit failure report and propagates nextest exit code when tests fail', () => {
		const { cargoCwd, reportPath, sourceJunitPath } = makeTempWorkspace();
		const failureXml = '<?xml version="1.0"?><testsuites name="failed" tests="2" failures="1"/>';

		const spawn: SpawnCommand = (_cmd, args) => {
			if (args[1] === '--version') {
				return { status: 0, signal: null, error: undefined };
			}
			mkdirSync(join(sourceJunitPath, '..'), { recursive: true });
			writeFileSync(sourceJunitPath, failureXml, 'utf8');
			return { status: 100, signal: null, error: undefined };
		};

		const exitCode = runRustTestReport({
			cargoCwd,
			reportPath,
			extraArgs: [],
			env: {},
			spawn,
			log: { info: () => {}, error: () => {} }
		});

		expect(exitCode).toBe(100);
		expect(readFileSync(reportPath, 'utf8')).toBe(failureXml);
	});

	it('prints an install hint, removes stale reports, and returns 1 when cargo-nextest is missing', () => {
		const { cargoCwd, reportPath, sourceJunitPath } = makeTempWorkspace();
		seedStaleReports(reportPath, sourceJunitPath);

		const errors: string[] = [];
		const calls: Array<readonly string[]> = [];
		const spawn: SpawnCommand = (_cmd, args) => {
			calls.push(args);
			return { status: 101, signal: null, error: undefined };
		};

		const exitCode = runRustTestReport({
			cargoCwd,
			reportPath,
			extraArgs: [],
			env: {},
			spawn,
			log: { info: () => {}, error: (msg) => errors.push(msg) }
		});

		expect(exitCode).toBe(1);
		expect(calls).toEqual([['nextest', '--version']]);
		expect(existsSync(reportPath)).toBe(false);
		expect(existsSync(sourceJunitPath)).toBe(false);
		expect(errors.join('\n')).toContain('cargo-nextest is not installed');
		expect(errors.join('\n')).toContain('cargo install --locked cargo-nextest');
	});

	it('copies the report from the crate store dir when CARGO_TARGET_DIR or --target-dir moves the build output', () => {
		const { rootDir, cargoCwd, reportPath, sourceJunitPath } = makeTempWorkspace();
		const freshXml = '<?xml version="1.0"?><testsuites name="fresh" tests="1" skipped="0"/>';

		const spawn: SpawnCommand = (_cmd, args) => {
			if (args[1] === '--version') {
				return { status: 0, signal: null, error: undefined };
			}
			// nextest keeps its store dir under the workspace root whatever the target dir is.
			mkdirSync(join(sourceJunitPath, '..'), { recursive: true });
			writeFileSync(sourceJunitPath, freshXml, 'utf8');
			return { status: 0, signal: null, error: undefined };
		};

		for (const [env, extraArgs] of [
			[{ CARGO_TARGET_DIR: join(rootDir, 'shared-target') }, []],
			[{}, ['--target-dir', join(rootDir, 'alt-target')]]
		] as const) {
			rmSync(reportPath, { force: true });
			const exitCode = runRustTestReport({
				cargoCwd,
				reportPath,
				extraArgs,
				env,
				spawn,
				log: { info: () => {}, error: () => {} }
			});

			expect(exitCode).toBe(0);
			expect(readFileSync(reportPath, 'utf8')).toBe(freshXml);
		}
	});

	it('returns 1 with an explanation when nextest succeeds without writing a JUnit report', () => {
		const { cargoCwd, reportPath } = makeTempWorkspace();

		const errors: string[] = [];
		const spawn: SpawnCommand = () => ({ status: 0, signal: null, error: undefined });

		const exitCode = runRustTestReport({
			cargoCwd,
			reportPath,
			extraArgs: ['--profile', 'default'],
			env: {},
			spawn,
			log: { info: () => {}, error: (msg) => errors.push(msg) }
		});

		expect(exitCode).toBe(1);
		expect(existsSync(reportPath)).toBe(false);
		expect(errors.join('\n')).toContain('wrote no JUnit report');
		expect(errors.join('\n')).toContain('[profile.default.junit]');
	});

	it('prints help and exits 0 without touching existing reports or spawning cargo', () => {
		const { cargoCwd, reportPath, sourceJunitPath } = makeTempWorkspace();
		seedStaleReports(reportPath, sourceJunitPath);

		const infoMessages: string[] = [];
		let spawnCalled = false;
		const spawn: SpawnCommand = () => {
			spawnCalled = true;
			return { status: 0, signal: null, error: undefined };
		};

		const exitCode = runRustTestReport({
			cargoCwd,
			reportPath,
			extraArgs: ['--help'],
			env: {},
			spawn,
			log: { info: (msg) => infoMessages.push(msg), error: () => {} }
		});

		expect(exitCode).toBe(0);
		expect(spawnCalled).toBe(false);
		expect(existsSync(reportPath)).toBe(true);
		expect(infoMessages.join('\n')).toContain('test-reports/rust.xml');
		expect(infoMessages.join('\n')).toContain('--doc');
	});
});
