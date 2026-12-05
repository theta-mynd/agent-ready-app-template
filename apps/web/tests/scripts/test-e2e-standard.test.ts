import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	assertPortAvailable,
	assertStandardScaffoldExists,
	buildApiEnv,
	buildPlaywrightEnv,
	countExecutedStandardTests,
	DEFAULT_API_PORT,
	DEFAULT_E2E_PORT,
	DEFAULT_POSTGRES_PORT,
	EXIT_OK,
	EXIT_PREREQUISITE,
	isPortAvailable,
	PrerequisiteError,
	parseCargoBinaryPath,
	parsePort,
	parseStandardE2eArgs,
	readEnvFileValue,
	resolveComposeBaseArgs,
	resolveStandardE2eConfig,
	runStandardE2e,
	verifyStandardSuiteReport,
	waitForApiHealth
} from '../../scripts/test-e2e-standard.js';

const tempDirs: string[] = [];

function createTempDir(prefix = 'standard-e2e-test-'): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe('parseStandardE2eArgs', () => {
	it('returns default options when called with no arguments', () => {
		expect(parseStandardE2eArgs([])).toEqual({
			noBuild: false,
			keepDb: false,
			noDb: false,
			noMigrate: false,
			help: false,
			playwrightArgs: []
		});
	});

	it('parses all supported runner flags', () => {
		expect(
			parseStandardE2eArgs(['--no-build', '--keep-db', '--no-db', '--no-migrate', '-h'])
		).toEqual({
			noBuild: true,
			keepDb: true,
			noDb: true,
			noMigrate: true,
			help: true,
			playwrightArgs: []
		});

		expect(parseStandardE2eArgs(['--help'])).toMatchObject({ help: true });
	});

	it('forwards unknown arguments and everything after `--` to Playwright', () => {
		expect(parseStandardE2eArgs(['e2e/standard.spec.ts', '--grep', 'RLS'])).toEqual({
			noBuild: false,
			keepDb: false,
			noDb: false,
			noMigrate: false,
			help: false,
			playwrightArgs: ['e2e/standard.spec.ts', '--grep', 'RLS']
		});

		expect(
			parseStandardE2eArgs(['--no-build', '--', 'e2e/standard.spec.ts', '--help', '--no-db'])
		).toEqual({
			noBuild: true,
			keepDb: false,
			noDb: false,
			noMigrate: false,
			help: false,
			playwrightArgs: ['e2e/standard.spec.ts', '--help', '--no-db']
		});
	});
});

describe('readEnvFileValue & parsePort', () => {
	it('reads plain, exported, quoted, and commented env file values', () => {
		const dir = createTempDir();
		const envPath = join(dir, '.env');
		writeFileSync(
			envPath,
			[
				'# comment line',
				'POSTGRES_PORT=55432 # inline comment',
				'export PORT="18080"',
				"E2E_PORT='14173' # trailing comment",
				'EMPTY_VAR='
			].join('\n'),
			'utf8'
		);

		expect(readEnvFileValue(envPath, 'POSTGRES_PORT')).toBe('55432');
		expect(readEnvFileValue(envPath, 'PORT')).toBe('18080');
		expect(readEnvFileValue(envPath, 'E2E_PORT')).toBe('14173');
		expect(readEnvFileValue(envPath, 'EMPTY_VAR')).toBeUndefined();
		expect(readEnvFileValue(envPath, 'MISSING_VAR')).toBeUndefined();
		expect(readEnvFileValue(join(dir, 'nonexistent.env'), 'PORT')).toBeUndefined();
	});

	it('validates TCP ports and throws PrerequisiteError for invalid values', () => {
		expect(parsePort(undefined, 'PORT')).toBeUndefined();
		expect(parsePort('   ', 'PORT')).toBeUndefined();
		expect(parsePort('1', 'PORT')).toBe(1);
		expect(parsePort('5432', 'POSTGRES_PORT')).toBe(5432);
		expect(parsePort('65535', 'E2E_PORT')).toBe(65535);

		for (const invalid of ['0', '65536', '-1', 'abc', '80.5']) {
			let caught: unknown;
			try {
				parsePort(invalid, 'PORT');
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(PrerequisiteError);
			expect((caught as PrerequisiteError).exitCode).toBe(EXIT_PREREQUISITE);
		}
	});
});

describe('resolveStandardE2eConfig', () => {
	it('uses defaults and generates a random >=32-byte secret when env and .env files are absent', () => {
		const repoRoot = createTempDir();
		const config = resolveStandardE2eConfig({ repoRoot, env: {} });

		expect(config.postgresPort).toBe(DEFAULT_POSTGRES_PORT);
		expect(config.apiPort).toBe(DEFAULT_API_PORT);
		expect(config.e2ePort).toBe(DEFAULT_E2E_PORT);
		expect(config.apiBaseUrl).toBe(`http://127.0.0.1:${DEFAULT_API_PORT}`);
		expect(config.internalApiJwtSecret).toMatch(/^[0-9a-f]{64}$/);
		expect(config.authDatabaseUrl).toBe(
			`postgres://auth_user:local-dev-auth-password@127.0.0.1:${DEFAULT_POSTGRES_PORT}/app`
		);
		expect(config.migratorDatabaseUrl).toBe(
			`postgres://migrator:local-dev-migrator-password@127.0.0.1:${DEFAULT_POSTGRES_PORT}/app`
		);
		expect(config.appDatabaseUrl).toBe(
			`postgres://app_user:local-dev-app-password@127.0.0.1:${DEFAULT_POSTGRES_PORT}/app`
		);
	});

	it('reads fallback ports from .env files and lets process env take precedence', () => {
		const repoRoot = createTempDir();
		mkdirSync(join(repoRoot, 'apps/api'), { recursive: true });
		mkdirSync(join(repoRoot, 'apps/web'), { recursive: true });
		writeFileSync(join(repoRoot, '.env'), 'POSTGRES_PORT=55100\n', 'utf8');
		writeFileSync(join(repoRoot, 'apps/api/.env'), 'PORT=18100\n', 'utf8');
		writeFileSync(join(repoRoot, 'apps/web/.env'), 'E2E_PORT=14100\n', 'utf8');

		const fromEnvFiles = resolveStandardE2eConfig({
			repoRoot,
			env: {},
			generateSecret: () => 'a'.repeat(64)
		});
		expect(fromEnvFiles.postgresPort).toBe(55100);
		expect(fromEnvFiles.apiPort).toBe(18100);
		expect(fromEnvFiles.e2ePort).toBe(14100);
		expect(fromEnvFiles.authDatabaseUrl).toBe(
			'postgres://auth_user:local-dev-auth-password@127.0.0.1:55100/app'
		);

		const fromProcessEnv = resolveStandardE2eConfig({
			repoRoot,
			env: {
				POSTGRES_PORT: '55200',
				PORT: '18200',
				API_PORT: '18300',
				E2E_PORT: '14200',
				INTERNAL_API_JWT_SECRET: 'custom-secret-that-is-at-least-32-bytes-long',
				AUTH_DATABASE_URL: 'postgres://custom-auth@127.0.0.1:55200/app',
				MIGRATOR_DATABASE_URL: 'postgres://custom-mig@127.0.0.1:55200/app',
				APP_DATABASE_URL: 'postgres://custom-app@127.0.0.1:55200/app'
			}
		});
		expect(fromProcessEnv.postgresPort).toBe(55200);
		expect(fromProcessEnv.apiPort).toBe(18300);
		expect(fromProcessEnv.e2ePort).toBe(14200);
		expect(fromProcessEnv.apiBaseUrl).toBe('http://127.0.0.1:18300');
		expect(fromProcessEnv.internalApiJwtSecret).toBe(
			'custom-secret-that-is-at-least-32-bytes-long'
		);
		expect(fromProcessEnv.authDatabaseUrl).toBe('postgres://custom-auth@127.0.0.1:55200/app');
		expect(fromProcessEnv.migratorDatabaseUrl).toBe('postgres://custom-mig@127.0.0.1:55200/app');
		expect(fromProcessEnv.appDatabaseUrl).toBe('postgres://custom-app@127.0.0.1:55200/app');

		// PORT beats apps/api/.env when API_PORT is unset
		const fromPortEnv = resolveStandardE2eConfig({
			repoRoot,
			env: { PORT: '18250' },
			generateSecret: () => 'b'.repeat(64)
		});
		expect(fromPortEnv.apiPort).toBe(18250);
	});

	it('rejects a short INTERNAL_API_JWT_SECRET and colliding API/E2E ports', () => {
		const repoRoot = createTempDir();
		expect(() =>
			resolveStandardE2eConfig({
				repoRoot,
				env: { INTERNAL_API_JWT_SECRET: 'too-short' }
			})
		).toThrow(PrerequisiteError);

		expect(() =>
			resolveStandardE2eConfig({
				repoRoot,
				env: { API_PORT: '14173', E2E_PORT: '14173' }
			})
		).toThrow(PrerequisiteError);
	});
});

describe('package.json test:e2e:standard script', () => {
	it('starts the runner with --no-env-file so apps/web/.env values never pass for shell overrides', () => {
		const pkg = JSON.parse(
			readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
		) as { scripts: Record<string, string> };
		expect(pkg.scripts['test:e2e:standard']).toBe('bun --no-env-file scripts/test-e2e-standard.ts');
	});
});

describe('buildApiEnv & buildPlaywrightEnv', () => {
	it('synchronizes INTERNAL_API_JWT_SECRET and prevents PORT from leaking to Playwright', () => {
		const repoRoot = createTempDir();
		const config = resolveStandardE2eConfig({
			repoRoot,
			env: { POSTGRES_PORT: '55293', PORT: '18293', E2E_PORT: '14293' },
			generateSecret: () => 'c'.repeat(64)
		});

		const baseEnv = {
			PATH: '/usr/bin',
			PORT: '18293',
			E2E_MOCK_SCREENS: 'true'
		};

		const apiEnv = buildApiEnv(baseEnv, config);
		const pwEnv = buildPlaywrightEnv(baseEnv, config);

		expect(apiEnv.PORT).toBe('18293');
		expect(apiEnv.DATABASE_URL).toBe(
			'postgres://app_user:local-dev-app-password@127.0.0.1:55293/app'
		);
		expect(apiEnv.INTERNAL_API_JWT_SECRET).toBe('c'.repeat(64));
		expect(apiEnv.RUST_LOG).toBe('info');

		expect(pwEnv.PORT).toBeUndefined();
		expect(pwEnv.E2E_MOCK_SCREENS).toBeUndefined();
		expect(pwEnv.ARCHITECTURE_VARIANT).toBe('standard');
		expect(pwEnv.STANDARD_E2E_REQUIRED).toBe('true');
		expect(pwEnv.API_BASE_URL).toBe('http://127.0.0.1:18293');
		expect(pwEnv.E2E_PORT).toBe('14293');
		expect(pwEnv.AUTH_DATABASE_URL).toBe(
			'postgres://auth_user:local-dev-auth-password@127.0.0.1:55293/app'
		);
		expect(pwEnv.INTERNAL_API_JWT_SECRET).toBe(apiEnv.INTERNAL_API_JWT_SECRET);
	});
});

describe('resolveComposeBaseArgs', () => {
	it('includes --profile standard when compose.yaml declares the standard profile', () => {
		const repoRoot = createTempDir();
		writeFileSync(
			join(repoRoot, 'compose.yaml'),
			'services:\n  postgres:\n    profiles:\n      - standard\n',
			'utf8'
		);
		expect(resolveComposeBaseArgs(repoRoot)).toEqual([
			'docker',
			'compose',
			'--profile',
			'standard'
		]);
	});

	it('omits --profile standard for a profile-less initialized Standard compose.yaml', () => {
		const repoRoot = createTempDir();
		writeFileSync(
			join(repoRoot, 'compose.yaml'),
			'services:\n  postgres:\n    image: postgres:18-alpine\n',
			'utf8'
		);
		expect(resolveComposeBaseArgs(repoRoot)).toEqual(['docker', 'compose']);
	});
});

describe('parseCargoBinaryPath', () => {
	it('resolves binary name and target directory across platforms', () => {
		const metadata = JSON.stringify({
			target_directory: '/repo/apps/api/target',
			packages: [
				{
					name: 'demo-api',
					targets: [
						{ name: 'demo_api', kind: ['lib'] },
						{ name: 'demo-api', kind: ['bin'] }
					]
				}
			]
		});
		expect(parseCargoBinaryPath(metadata, '/fallback', 'linux')).toBe(
			join('/repo/apps/api/target', 'debug', 'demo-api')
		);
		expect(parseCargoBinaryPath(metadata, '/fallback', 'win32')).toBe(
			join('/repo/apps/api/target', 'debug', 'demo-api.exe')
		);
	});

	it('throws on invalid JSON or empty package list', () => {
		expect(() => parseCargoBinaryPath('not-json', '/fallback')).toThrow(
			'Failed to parse cargo metadata JSON'
		);
		expect(() => parseCargoBinaryPath(JSON.stringify({ packages: [] }), '/fallback')).toThrow(
			'no packages'
		);
	});
});

describe('assertStandardScaffoldExists', () => {
	it('passes when apps/api/Cargo.toml and apps/web/src/lib/server/standard exist', () => {
		const repoRoot = createTempDir();
		mkdirSync(join(repoRoot, 'apps/api'), { recursive: true });
		mkdirSync(join(repoRoot, 'apps/web/src/lib/server/standard'), { recursive: true });
		writeFileSync(join(repoRoot, 'apps/api/Cargo.toml'), '[package]\nname = "api"\n', 'utf8');
		expect(() => assertStandardScaffoldExists(repoRoot)).not.toThrow();
	});

	it('throws PrerequisiteError when scaffold files are missing', () => {
		const repoRoot = createTempDir();
		expect(() => assertStandardScaffoldExists(repoRoot)).toThrow(PrerequisiteError);
	});
});

describe('isPortAvailable & assertPortAvailable', () => {
	it('detects occupied ports and accepts free ports', async () => {
		const server = createServer();
		await new Promise<void>((resolvePromise) => {
			server.listen(0, '127.0.0.1', () => resolvePromise());
		});
		const port = (server.address() as AddressInfo).port;
		try {
			expect(await isPortAvailable(port)).toBe(false);
			await expect(
				assertPortAvailable(port, 'the Rust API', 'API_PORT=<port>')
			).rejects.toMatchObject({
				name: 'PrerequisiteError',
				exitCode: EXIT_PREREQUISITE
			});
		} finally {
			await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
		}
		expect(await isPortAvailable(port)).toBe(true);
	});
});

describe('countExecutedStandardTests & verifyStandardSuiteReport', () => {
	it('counts executed tests in e2e/standard.spec.ts and accepts reports where they ran', () => {
		const report = {
			suites: [
				{
					title: 'smoke.spec.ts',
					file: 'smoke.spec.ts',
					specs: [
						{
							file: 'smoke.spec.ts',
							tests: [{ status: 'expected', results: [{ status: 'passed' }] }]
						}
					]
				},
				{
					title: 'standard.spec.ts',
					file: 'e2e\\standard.spec.ts',
					suites: [
						{
							title: 'Standard architecture full-stack E2E',
							specs: [
								{
									tests: [{ status: 'expected', results: [{ status: 'passed' }] }]
								},
								{
									tests: [{ status: 'expected', results: [{ status: 'passed' }] }]
								}
							]
						}
					]
				}
			]
		};

		expect(countExecutedStandardTests(report)).toEqual({
			total: 2,
			executed: 2,
			skipped: 0
		});

		const dir = createTempDir();
		const reportPath = join(dir, 'e2e.json');
		writeFileSync(reportPath, JSON.stringify(report), 'utf8');
		expect(verifyStandardSuiteReport(reportPath)).toEqual({
			ok: true,
			counts: { total: 2, executed: 2, skipped: 0 }
		});
	});

	it('fails verification when all standard.spec.ts tests are skipped or absent', () => {
		const dir = createTempDir();

		const skippedPath = join(dir, 'skipped.json');
		writeFileSync(
			skippedPath,
			JSON.stringify({
				suites: [
					{
						file: 'standard.spec.ts',
						specs: [
							{
								tests: [{ status: 'skipped', results: [{ status: 'skipped' }] }]
							}
						]
					}
				]
			}),
			'utf8'
		);
		const skippedResult = verifyStandardSuiteReport(skippedPath);
		expect(skippedResult.ok).toBe(false);
		if (!skippedResult.ok) {
			expect(skippedResult.reason).toContain('skipped');
		}

		const missingStandardPath = join(dir, 'smoke-only.json');
		writeFileSync(
			missingStandardPath,
			JSON.stringify({
				suites: [
					{
						file: 'smoke.spec.ts',
						specs: [{ tests: [{ status: 'expected', results: [{ status: 'passed' }] }] }]
					}
				]
			}),
			'utf8'
		);
		const missingStandardResult = verifyStandardSuiteReport(missingStandardPath);
		expect(missingStandardResult.ok).toBe(false);
		if (!missingStandardResult.ok) {
			expect(missingStandardResult.reason).toContain('No tests from e2e/standard.spec.ts');
		}

		const missingFileResult = verifyStandardSuiteReport(join(dir, 'does-not-exist.json'));
		expect(missingFileResult.ok).toBe(false);
	});
});

describe('waitForApiHealth', () => {
	it('polls until /healthz responds 200', async () => {
		let attempts = 0;
		const fetchImpl = vi.fn(async () => {
			attempts += 1;
			if (attempts < 3) {
				throw new Error('ECONNREFUSED');
			}
			return new Response('{"status":"ok"}', { status: 200 });
		}) as unknown as typeof fetch;

		await waitForApiHealth({
			url: 'http://127.0.0.1:18293/healthz',
			timeoutMs: 2_000,
			intervalMs: 10,
			fetchImpl,
			getExitStatus: () => null
		});
		expect(attempts).toBe(3);
	});

	it('aborts early if the Rust API process exits before becoming healthy', async () => {
		const fetchImpl = vi.fn(async () => {
			throw new Error('ECONNREFUSED');
		}) as unknown as typeof fetch;

		await expect(
			waitForApiHealth({
				url: 'http://127.0.0.1:18293/healthz',
				timeoutMs: 5_000,
				intervalMs: 10,
				fetchImpl,
				getExitStatus: () => 'code 1'
			})
		).rejects.toThrow('Rust API exited before becoming healthy (code 1)');
	});

	it('times out cleanly when /healthz never responds 2xx', async () => {
		const fetchImpl = vi.fn(
			async () => new Response('nope', { status: 503 })
		) as unknown as typeof fetch;

		await expect(
			waitForApiHealth({
				url: 'http://127.0.0.1:18293/healthz',
				timeoutMs: 40,
				intervalMs: 10,
				fetchImpl,
				getExitStatus: () => null
			})
		).rejects.toThrow('Timed out');
	});
});

describe('runStandardE2e', () => {
	it('returns EXIT_OK for --help without running prerequisite checks', async () => {
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		try {
			const code = await runStandardE2e(parseStandardE2eArgs(['--help']), {
				repoRoot: createTempDir()
			});
			expect(code).toBe(EXIT_OK);
			expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('bun run test:e2e:standard'));
		} finally {
			logSpy.mockRestore();
		}
	});

	it('throws PrerequisiteError when Standard scaffold files are absent', async () => {
		await expect(
			runStandardE2e(parseStandardE2eArgs(['--no-db']), { repoRoot: createTempDir() })
		).rejects.toMatchObject({
			name: 'PrerequisiteError',
			exitCode: EXIT_PREREQUISITE
		});
	});
});
