import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	allocateParallelPorts,
	assertPortAvailable,
	assertStandardScaffoldExists,
	buildApiEnv,
	buildPlaywrightEnv,
	buildShardDatabaseInitStatements,
	countExecutedStandardTests,
	createApiControlServer,
	DEFAULT_API_PORT,
	DEFAULT_E2E_PORT,
	DEFAULT_POSTGRES_PORT,
	EXIT_OK,
	EXIT_PREREQUISITE,
	extractPlaywrightTestDurations,
	extractPlaywrightTestInventory,
	findParallelConflictArgs,
	formatPlaywrightTestList,
	isPortAvailable,
	makeShardDatabaseName,
	matchesSplitGlob,
	PrerequisiteError,
	parseCargoBinaryPath,
	parseDatabaseName,
	parseDatabaseRole,
	parseParallel,
	parsePort,
	parseStandardE2eArgs,
	planParallelSpecGroups,
	readE2eTestTimes,
	readEnvFileValue,
	resolveComposeBaseArgs,
	resolveComposeTargetServices,
	resolvePlaywrightCommand,
	resolveStandardE2eConfig,
	runStandardE2e,
	verifyParallelMergedReport,
	verifyStandardSuiteReport,
	waitForApiHealth,
	withDatabaseName,
	writeE2eTestTimes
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
			parallel: 1,
			split: [],
			help: false,
			playwrightArgs: []
		});
	});

	it('parses all supported runner flags', () => {
		expect(
			parseStandardE2eArgs([
				'--no-build',
				'--keep-db',
				'--no-db',
				'--no-migrate',
				'--parallel',
				'3',
				'-h'
			])
		).toEqual({
			noBuild: true,
			keepDb: true,
			noDb: true,
			noMigrate: true,
			parallel: 3,
			split: [],
			help: true,
			playwrightArgs: []
		});

		expect(parseStandardE2eArgs(['--parallel=4'])).toMatchObject({ parallel: 4 });
		expect(parseStandardE2eArgs(['--split', 'a-*.spec.ts', '--split=b.spec.ts'])).toMatchObject({
			split: ['a-*.spec.ts', 'b.spec.ts'],
			playwrightArgs: []
		});
		expect(() => parseStandardE2eArgs(['--split'])).toThrow(PrerequisiteError);
		expect(() => parseStandardE2eArgs(['--split', '--no-build'])).toThrow(PrerequisiteError);
		expect(() => parseStandardE2eArgs(['--split', '--'])).toThrow(PrerequisiteError);
		expect(() => parseStandardE2eArgs(['--split='])).toThrow(PrerequisiteError);
		expect(parseStandardE2eArgs(['--help'])).toMatchObject({ help: true });
	});

	it('rejects invalid or missing --parallel values with PrerequisiteError', () => {
		for (const args of [
			['--parallel'],
			['--parallel', '--no-build'],
			['--parallel', '--'],
			['--parallel', '0'],
			['--parallel', '-2'],
			['--parallel', '1.5'],
			['--parallel', 'abc'],
			['--parallel=0'],
			['--parallel='],
			['--parallel=nope']
		]) {
			expect(() => parseStandardE2eArgs(args)).toThrow(PrerequisiteError);
		}
		expect(() => parseParallel('0')).toThrow(PrerequisiteError);
		expect(parseParallel('2')).toBe(2);
	});

	it('detects forwarded Playwright options that --parallel sets itself', () => {
		expect(findParallelConflictArgs(['--shard=1/2'])).toEqual(['--shard']);
		expect(findParallelConflictArgs(['e2e/standard.spec.ts', '--shard', '2/3'])).toEqual([
			'--shard'
		]);
		expect(findParallelConflictArgs(['--output=out', '--reporter', 'line'])).toEqual([
			'--reporter',
			'--output'
		]);
		expect(findParallelConflictArgs(['--last-failed'])).toEqual(['--last-failed']);
		expect(findParallelConflictArgs(['--test-list=list.txt'])).toEqual(['--test-list']);
		expect(findParallelConflictArgs(['--test-list', 'list.txt'])).toEqual(['--test-list']);
		expect(findParallelConflictArgs(['e2e/standard.spec.ts', '--grep', 'shard'])).toEqual([]);
	});

	it('forwards unknown arguments and everything after `--` to Playwright', () => {
		expect(parseStandardE2eArgs(['e2e/standard.spec.ts', '--grep', 'RLS'])).toEqual({
			noBuild: false,
			keepDb: false,
			noDb: false,
			noMigrate: false,
			parallel: 1,
			split: [],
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
			parallel: 1,
			split: [],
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
		expect(pwEnv.E2E_OUTPUT_DIR).toBeUndefined();
		expect(pwEnv.E2E_BLOB_REPORT_DIR).toBeUndefined();

		const shardPwEnv = buildPlaywrightEnv(
			{ ...baseEnv, E2E_OUTPUT_DIR: '/stale', E2E_BLOB_REPORT_DIR: '/stale-blob' },
			config,
			{ outputDir: '/tmp/out-1', blobReportDir: '/tmp/blob-1' }
		);
		expect(shardPwEnv.E2E_OUTPUT_DIR).toBe('/tmp/out-1');
		expect(shardPwEnv.E2E_BLOB_REPORT_DIR).toBe('/tmp/blob-1');

		const clearedPwEnv = buildPlaywrightEnv(
			{ ...baseEnv, E2E_OUTPUT_DIR: '/stale', E2E_BLOB_REPORT_DIR: '/stale-blob' },
			config
		);
		expect(clearedPwEnv.E2E_OUTPUT_DIR).toBeUndefined();
		expect(clearedPwEnv.E2E_BLOB_REPORT_DIR).toBeUndefined();
	});
});

describe('parallel shard database helpers', () => {
	it('rewrites database name and extracts role/db while preserving URL options', () => {
		const url = 'postgres://migrator:secret@127.0.0.1:55432/app?sslmode=disable';
		expect(parseDatabaseName(url)).toBe('app');
		expect(parseDatabaseRole(url, 'fallback')).toBe('migrator');
		expect(withDatabaseName(url, 'app_e2e_1')).toBe(
			'postgres://migrator:secret@127.0.0.1:55432/app_e2e_1?sslmode=disable'
		);
	});

	it('generates valid <=63-char PostgreSQL shard database names', () => {
		const shortName = makeShardDatabaseName('app', '1234_abc', 2);
		expect(shortName).toBe('app_e2e_1234_abc_2');
		expect(shortName).toMatch(/^[a-z_][a-z0-9_]*$/);

		const longBase = `very_long_${'x'.repeat(80)}`;
		const truncated = makeShardDatabaseName(longBase, '9999_xyz', 4);
		expect(truncated.length).toBeLessThanOrEqual(63);
		expect(truncated).toMatch(/_e2e_9999_xyz_4$/);
		expect(truncated).toMatch(/^[a-z_][a-z0-9_]*$/);
	});

	it('builds least-privilege shard schema init SQL and rejects unsafe identifiers', () => {
		const stmts = buildShardDatabaseInitStatements({
			dbName: 'app_e2e_run_1',
			migratorRole: 'migrator',
			authRole: 'auth_user',
			appRole: 'app_user'
		});
		expect(stmts).toContain('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
		expect(stmts).toContain('GRANT CONNECT ON DATABASE "app_e2e_run_1" TO "auth_user", "app_user"');
		expect(stmts).toContain(
			'ALTER ROLE "auth_user" IN DATABASE "app_e2e_run_1" SET search_path = auth'
		);
		expect(stmts).toContain(
			'ALTER ROLE "app_user" IN DATABASE "app_e2e_run_1" SET search_path = app'
		);
		expect(
			stmts.some((stmt) =>
				stmt.includes('ALTER DEFAULT PRIVILEGES FOR ROLE "migrator" IN SCHEMA auth')
			)
		).toBe(true);
		expect(
			stmts.some((stmt) =>
				stmt.includes('ALTER DEFAULT PRIVILEGES FOR ROLE "migrator" IN SCHEMA app')
			)
		).toBe(true);

		expect(() =>
			buildShardDatabaseInitStatements({
				dbName: 'app"; DROP DATABASE postgres;--',
				migratorRole: 'migrator',
				authRole: 'auth_user',
				appRole: 'app_user'
			})
		).toThrow(PrerequisiteError);
	});
});

describe('resolvePlaywrightCommand', () => {
	it('runs the installed binary, and keeps bunx on Windows or when it is missing', () => {
		const webDir = createTempDir();
		expect(resolvePlaywrightCommand(webDir, 'linux')).toEqual(['bunx', 'playwright']);
		const localBin = join(webDir, 'node_modules/.bin/playwright');
		mkdirSync(join(webDir, 'node_modules/.bin'), { recursive: true });
		writeFileSync(localBin, '', 'utf8');
		expect(resolvePlaywrightCommand(webDir, 'linux')).toEqual([localBin]);
		expect(resolvePlaywrightCommand(webDir, 'win32')).toEqual(['bunx', 'playwright']);
	});
});

describe('allocateParallelPorts', () => {
	it('allocates distinct free API and E2E ports skipping reserved and occupied ports', async () => {
		const occupied = new Set([5432, 8081, 4174]);
		const result = await allocateParallelPorts({
			count: 3,
			baseApiPort: 8080,
			baseE2ePort: 4173,
			reservedPorts: [5432],
			checkPort: async (port) => !occupied.has(port)
		});
		expect(result.apiPorts).toEqual([8080, 8082, 8083]);
		expect(result.e2ePorts).toEqual([4173, 4175, 4176]);
	});

	it('fails fast when a base port is occupied or the port range is exhausted', async () => {
		await expect(
			allocateParallelPorts({
				count: 2,
				baseApiPort: 8080,
				baseE2ePort: 4173,
				checkPort: async (port) => port !== 8080
			})
		).rejects.toThrow(PrerequisiteError);

		await expect(
			allocateParallelPorts({
				count: 2,
				baseApiPort: 65535,
				baseE2ePort: 4173,
				checkPort: async () => true
			})
		).rejects.toThrow(PrerequisiteError);
	});
});

describe('extractPlaywrightTestInventory & verifyParallelMergedReport', () => {
	const expectedListReport = {
		suites: [
			{
				title: 'smoke.spec.ts',
				file: 'smoke.spec.ts',
				suites: [
					{
						title: 'smoke suite',
						file: 'smoke.spec.ts',
						specs: [
							{
								title: 'health check',
								file: 'smoke.spec.ts',
								tests: [{ projectName: 'chromium', status: 'skipped', results: [] }]
							},
							{
								title: 'login redirect',
								file: 'smoke.spec.ts',
								tests: [{ projectName: 'chromium', status: 'skipped', results: [] }]
							}
						]
					}
				]
			},
			{
				title: 'standard.spec.ts',
				file: 'standard.spec.ts',
				suites: [
					{
						title: 'standard suite',
						file: 'standard.spec.ts',
						specs: [
							{
								title: 'tenant RLS',
								file: 'standard.spec.ts',
								tests: [{ projectName: 'chromium', status: 'skipped', results: [] }]
							}
						]
					}
				]
			}
		]
	};

	it('accepts a merged report where every expected test appears exactly once with results', () => {
		const inventory = extractPlaywrightTestInventory(expectedListReport);
		expect(inventory.total).toBe(3);
		expect([...inventory.specFiles].sort()).toEqual(['smoke.spec.ts', 'standard.spec.ts']);

		const dir = createTempDir();
		const mergedPath = join(dir, 'e2e.json');
		writeFileSync(
			mergedPath,
			JSON.stringify({
				suites: [
					{
						title: 'smoke.spec.ts',
						file: 'smoke.spec.ts',
						suites: [
							{
								title: 'smoke suite',
								file: 'smoke.spec.ts',
								specs: [
									{
										title: 'health check',
										file: 'smoke.spec.ts',
										tests: [{ projectName: 'chromium', results: [{ status: 'passed' }] }]
									},
									{
										title: 'login redirect',
										file: 'smoke.spec.ts',
										tests: [{ projectName: 'chromium', results: [{ status: 'skipped' }] }]
									}
								]
							}
						]
					},
					{
						title: 'standard.spec.ts',
						file: 'standard.spec.ts',
						suites: [
							{
								title: 'standard suite',
								file: 'standard.spec.ts',
								specs: [
									{
										title: 'tenant RLS',
										file: 'standard.spec.ts',
										tests: [{ projectName: 'chromium', results: [{ status: 'passed' }] }]
									}
								]
							}
						]
					}
				]
			}),
			'utf8'
		);

		expect(
			verifyParallelMergedReport({
				expectedReport: expectedListReport,
				mergedReportPath: mergedPath
			})
		).toEqual({
			ok: true,
			total: 3
		});
	});

	it('rejects missing, duplicate, unexpected, unexecuted, and corrupt merged reports', () => {
		const dir = createTempDir();

		const missingPath = join(dir, 'missing-test.json');
		writeFileSync(
			missingPath,
			JSON.stringify({
				suites: [expectedListReport.suites[0]].map((suite) => ({
					...suite,
					suites: suite.suites.map((sub) => ({
						...sub,
						specs: sub.specs.map((spec) => ({
							...spec,
							tests: [{ projectName: 'chromium', results: [{ status: 'passed' }] }]
						}))
					}))
				}))
			}),
			'utf8'
		);
		const missingRes = verifyParallelMergedReport({
			expectedReport: expectedListReport,
			mergedReportPath: missingPath
		});
		expect(missingRes.ok).toBe(false);
		if (!missingRes.ok) {
			expect(missingRes.missing?.length).toBe(1);
		}

		const duplicatePath = join(dir, 'dup-test.json');
		writeFileSync(
			duplicatePath,
			JSON.stringify({
				suites: [
					...expectedListReport.suites.map((suite) => ({
						...suite,
						suites: suite.suites.map((sub) => ({
							...sub,
							specs: sub.specs.map((spec) => ({
								...spec,
								tests: [{ projectName: 'chromium', results: [{ status: 'passed' }] }]
							}))
						}))
					})),
					{
						title: 'standard.spec.ts',
						file: 'standard.spec.ts',
						suites: [
							{
								title: 'standard suite',
								file: 'standard.spec.ts',
								specs: [
									{
										title: 'tenant RLS',
										file: 'standard.spec.ts',
										tests: [{ projectName: 'chromium', results: [{ status: 'passed' }] }]
									}
								]
							}
						]
					}
				]
			}),
			'utf8'
		);
		const dupRes = verifyParallelMergedReport({
			expectedReport: expectedListReport,
			mergedReportPath: duplicatePath
		});
		expect(dupRes.ok).toBe(false);
		if (!dupRes.ok) {
			expect(dupRes.duplicates?.length).toBe(1);
		}

		const unexecPath = join(dir, 'unexec.json');
		writeFileSync(unexecPath, JSON.stringify(expectedListReport), 'utf8');
		const unexecRes = verifyParallelMergedReport({
			expectedReport: expectedListReport,
			mergedReportPath: unexecPath
		});
		expect(unexecRes.ok).toBe(false);
		if (!unexecRes.ok) {
			expect(unexecRes.unexecuted?.length).toBe(3);
		}

		const corruptPath = join(dir, 'corrupt.json');
		writeFileSync(corruptPath, '{not json', 'utf8');
		expect(
			verifyParallelMergedReport({
				expectedReport: expectedListReport,
				mergedReportPath: corruptPath
			}).ok
		).toBe(false);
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

	it('prefers default_run, then package name, then first bin target', () => {
		const multiBin = JSON.stringify({
			target_directory: '/repo/apps/api/target',
			packages: [
				{
					name: 'demo-api',
					targets: [
						{ name: 'batch', kind: ['bin'] },
						{ name: 'demo-api', kind: ['bin'] }
					]
				}
			]
		});
		expect(parseCargoBinaryPath(multiBin, '/fallback', 'linux')).toBe(
			join('/repo/apps/api/target', 'debug', 'demo-api')
		);

		const withDefaultRun = JSON.stringify({
			target_directory: '/repo/apps/api/target',
			packages: [
				{
					name: 'demo-api',
					default_run: 'server',
					targets: [
						{ name: 'batch', kind: ['bin'] },
						{ name: 'demo-api', kind: ['bin'] },
						{ name: 'server', kind: ['bin'] }
					]
				}
			]
		});
		expect(parseCargoBinaryPath(withDefaultRun, '/fallback', 'linux')).toBe(
			join('/repo/apps/api/target', 'debug', 'server')
		);

		const fallbackFirst = JSON.stringify({
			target_directory: '/repo/apps/api/target',
			packages: [
				{
					name: 'demo-api',
					targets: [
						{ name: 'custom-server', kind: ['bin'] },
						{ name: 'worker', kind: ['bin'] }
					]
				}
			]
		});
		expect(parseCargoBinaryPath(fallbackFirst, '/fallback', 'linux')).toBe(
			join('/repo/apps/api/target', 'debug', 'custom-server')
		);
	});

	it('picks the workspace package that has the binary, in any order', () => {
		const library = { name: 'demo-api', targets: [{ name: 'demo_api', kind: ['lib'] }] };
		const server = { name: 'api-server', targets: [{ name: 'demo-api', kind: ['bin'] }] };
		const worker = { name: 'worker', targets: [{ name: 'worker', kind: ['bin'] }] };
		for (const packages of [
			[library, server],
			[server, library],
			[library, worker, { ...server, default_run: 'demo-api' }]
		]) {
			const metadata = JSON.stringify({ target_directory: '/repo/apps/api/target', packages });
			expect(parseCargoBinaryPath(metadata, '/fallback', 'linux')).toBe(
				join('/repo/apps/api/target', 'debug', 'demo-api')
			);
		}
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

	it.each([
		'--shard=1/2',
		'--reporter=line',
		'--output=out',
		'--last-failed',
		'--test-list=list.txt'
	])('throws PrerequisiteError when --parallel > 1 is combined with %s', async (arg) => {
		const repoRoot = createTempDir();
		mkdirSync(join(repoRoot, 'apps/api'), { recursive: true });
		mkdirSync(join(repoRoot, 'apps/web/src/lib/server/standard'), { recursive: true });
		writeFileSync(join(repoRoot, 'apps/api/Cargo.toml'), '[package]\nname = "api"\n', 'utf8');

		await expect(
			runStandardE2e(parseStandardE2eArgs(['--no-db', '--parallel', '2', arg]), { repoRoot })
		).rejects.toMatchObject({
			name: 'PrerequisiteError',
			exitCode: EXIT_PREREQUISITE,
			message: expect.stringContaining('--parallel cannot be combined with')
		});
	});
});

describe('time-balanced parallel grouping', () => {
	function makeReport(
		files: Array<{
			file: string;
			specs: Array<{
				title: string;
				expectedStatus?: string;
				status?: string;
				results?: Array<{ status: string; duration?: number }>;
			}>;
		}>
	) {
		return {
			suites: files.map((entry) => ({
				title: entry.file,
				file: entry.file,
				specs: entry.specs.map((spec) => ({
					title: spec.title,
					file: entry.file,
					tests: [
						{
							projectName: 'chromium',
							expectedStatus: spec.expectedStatus ?? 'passed',
							status: spec.status,
							results: spec.results ?? []
						}
					]
				}))
			}))
		};
	}

	it('extracts per-test durations, ignores skipped results, and merges across runs', () => {
		const dir = createTempDir();
		const timesPath = join(dir, 'test-reports/e2e-times.json');

		expect(readE2eTestTimes(timesPath)).toEqual({});
		mkdirSync(join(dir, 'test-reports'), { recursive: true });
		writeFileSync(timesPath, '{not json', 'utf8');
		expect(readE2eTestTimes(timesPath)).toEqual({});

		const run1 = makeReport([
			{
				file: 'a.spec.ts',
				specs: [
					{
						title: 'fast',
						results: [
							{ status: 'failed', duration: 500 },
							{ status: 'passed', duration: 700 }
						]
					},
					{ title: 'skipped', results: [{ status: 'skipped', duration: 9999 }] }
				]
			}
		]);
		const durations1 = extractPlaywrightTestDurations(run1);
		expect(durations1).toEqual({
			[JSON.stringify(['a.spec.ts', 'chromium', 'fast'])]: 1200
		});
		writeE2eTestTimes(timesPath, run1);

		const run2 = makeReport([
			{
				file: 'b.spec.ts',
				specs: [{ title: 'slow', results: [{ status: 'passed', duration: 8000 }] }]
			}
		]);
		writeE2eTestTimes(timesPath, run2);

		expect(readE2eTestTimes(timesPath)).toEqual({
			[JSON.stringify(['a.spec.ts', 'chromium', 'fast'])]: 1200,
			[JSON.stringify(['b.spec.ts', 'chromium', 'slow'])]: 8000
		});
	});

	it('keeps the previous duration of a test that failed', () => {
		const timesPath = join(createTempDir(), 'test-reports/e2e-times.json');
		const reportWith = (status: string, result: { status: string; duration: number }) =>
			makeReport([{ file: 'a.spec.ts', specs: [{ title: 'flow', status, results: [result] }] }]);

		// A crash before the test starts (e.g. a missing browser) reports 0 ms.
		writeE2eTestTimes(timesPath, reportWith('unexpected', { status: 'failed', duration: 0 }));
		expect(readE2eTestTimes(timesPath)).toEqual({});

		writeE2eTestTimes(timesPath, reportWith('expected', { status: 'passed', duration: 700 }));
		writeE2eTestTimes(
			timesPath,
			reportWith('unexpected', { status: 'timedOut', duration: 30_000 })
		);
		expect(readE2eTestTimes(timesPath)).toEqual({
			[JSON.stringify(['a.spec.ts', 'chromium', 'flow'])]: 700
		});
	});

	it('gives no weight to tests that are skipped while listing', () => {
		const report = makeReport([
			{
				file: 'mock.spec.ts',
				specs: [
					{ title: 'off', expectedStatus: 'skipped' },
					{ title: 'off too', expectedStatus: 'skipped' },
					{ title: 'off as well', expectedStatus: 'skipped' }
				]
			},
			{ file: 'a.spec.ts', specs: [{ title: 'a1' }, { title: 'a2' }] },
			{ file: 'b.spec.ts', specs: [{ title: 'b1' }] },
			{ file: 'c.spec.ts', specs: [{ title: 'c1' }] }
		]);
		const recordedTimes = { [JSON.stringify(['a.spec.ts', 'chromium', 'a1'])]: 900 };

		for (const times of [undefined, recordedTimes]) {
			const groups = planParallelSpecGroups({
				expectedReport: report,
				groupCount: 2,
				recordedTimes: times
			});
			expect(groups.map((g) => g.specFiles)).toEqual([
				['a.spec.ts', 'mock.spec.ts'],
				['b.spec.ts', 'c.spec.ts']
			]);
			expect(groups[0].estimatedWeight).toBe(groups[1].estimatedWeight);
		}
	});

	it('never returns an empty group, even when spec files weigh nothing', () => {
		const files = ['a.spec.ts', 'b.spec.ts', 'c.spec.ts', 'd.spec.ts'];
		const groups = planParallelSpecGroups({
			expectedReport: makeReport(files.map((file) => ({ file, specs: [{ title: 't' }] }))),
			groupCount: 4,
			recordedTimes: Object.fromEntries(
				files.map((file) => [JSON.stringify([file, 'chromium', 't']), 0])
			)
		});
		expect(groups.map((g) => g.specFiles)).toEqual(files.map((file) => [file]));
	});

	it('falls back to test count before the first run and balances by duration afterwards', () => {
		const report = makeReport([
			{
				file: 'long.spec.ts',
				specs: [{ title: 'one-slow-flow' }]
			},
			{
				file: 'short-a.spec.ts',
				specs: [{ title: 'a1' }, { title: 'a2' }, { title: 'a3' }]
			},
			{
				file: 'short-b.spec.ts',
				specs: [{ title: 'b1' }, { title: 'b2' }]
			},
			{
				file: 'new.spec.ts',
				specs: [{ title: 'unmeasured' }]
			}
		]);

		// Without recorded times: balanced by test count (3 + 1 vs 2 + 1)
		const byCount = planParallelSpecGroups({ expectedReport: report, groupCount: 2 });
		expect(byCount).toHaveLength(2);
		expect(byCount.flatMap((g) => g.specFiles).sort()).toEqual([
			'long.spec.ts',
			'new.spec.ts',
			'short-a.spec.ts',
			'short-b.spec.ts'
		]);
		expect(byCount[0].estimatedWeight).toBe(4);
		expect(byCount[1].estimatedWeight).toBe(3);

		// With recorded times: long.spec.ts (10000ms) gets its own group; unmeasured uses average (2000ms).
		const recordedTimes = {
			[JSON.stringify(['long.spec.ts', 'chromium', 'one-slow-flow'])]: 10_000,
			[JSON.stringify(['short-a.spec.ts', 'chromium', 'a1'])]: 400,
			[JSON.stringify(['short-a.spec.ts', 'chromium', 'a2'])]: 400,
			[JSON.stringify(['short-a.spec.ts', 'chromium', 'a3'])]: 400,
			[JSON.stringify(['short-b.spec.ts', 'chromium', 'b1'])]: 400,
			[JSON.stringify(['short-b.spec.ts', 'chromium', 'b2'])]: 400
		};
		const byTime = planParallelSpecGroups({
			expectedReport: report,
			groupCount: 2,
			recordedTimes
		});
		expect(byTime[0].specFiles).toEqual(['long.spec.ts']);
		expect(byTime[0].estimatedWeight).toBe(10_000);
		expect(byTime[1].specFiles.sort()).toEqual([
			'new.spec.ts',
			'short-a.spec.ts',
			'short-b.spec.ts'
		]);
		expect(byTime[1].estimatedWeight).toBe(4_000);

		// Capping to spec file count produces no empty groups.
		const capped = planParallelSpecGroups({ expectedReport: report, groupCount: 10 });
		expect(capped).toHaveLength(4);
		expect(capped.every((g) => g.specFiles.length === 1)).toBe(true);
	});

	it('distributes the tests inside a spec file only when it matches a split glob', () => {
		const report = makeReport([
			{
				file: 'orders-1.spec.ts',
				specs: [{ title: 'a' }, { title: 'b' }, { title: 'c' }, { title: 'd' }]
			},
			{ file: 'flow.spec.ts', specs: [{ title: 'step 1' }, { title: 'step 2' }] }
		]);
		const recordedTimes = Object.fromEntries(
			[
				['orders-1.spec.ts', 'a', 40],
				['orders-1.spec.ts', 'b', 30],
				['orders-1.spec.ts', 'c', 20],
				['orders-1.spec.ts', 'd', 10],
				['flow.spec.ts', 'step 1', 5],
				['flow.spec.ts', 'step 2', 5]
			].map(([file, title, ms]) => [JSON.stringify([file, 'chromium', title]), ms as number])
		);
		const plan = (split?: string[]) =>
			planParallelSpecGroups({ expectedReport: report, groupCount: 3, recordedTimes, split });

		expect(plan().map((g) => [g.specFiles, g.tests])).toEqual([
			[['orders-1.spec.ts'], []],
			[['flow.spec.ts'], []]
		]);

		const groups = plan(['orders-*.spec.ts']);
		expect(groups.map((g) => g.estimatedWeight)).toEqual([40, 40, 30]);
		expect(groups.flatMap((g) => g.specFiles)).toEqual(['flow.spec.ts']);
		expect(groups.flatMap((g) => g.tests).sort()).toEqual(
			['a', 'b', 'c', 'd'].map((title) => `[chromium] › orders-1.spec.ts › ${title}`)
		);
	});

	it('matches split globs with and without the e2e/ prefix of the spec file arguments', () => {
		for (const glob of ['orders-*.spec.ts', 'e2e/orders-1.spec.ts', '**/orders-*.spec.ts']) {
			expect(matchesSplitGlob('orders-1.spec.ts', glob)).toBe(true);
		}
		expect(matchesSplitGlob('admin/orders-1.spec.ts', 'e2e/admin/*.spec.ts')).toBe(true);
		expect(matchesSplitGlob('admin/orders-1.spec.ts', 'orders-*.spec.ts')).toBe(false);
	});

	it('keeps a split spec file whole when a test-list line could select another test', () => {
		for (const titles of [
			['a › b', 'c'],
			[' a', 'c'],
			['a ', 'c'],
			['a\nb', 'c'],
			['', 'c'],
			['same', 'same']
		]) {
			const groups = planParallelSpecGroups({
				expectedReport: makeReport([
					{ file: 'orders-1.spec.ts', specs: titles.map((title) => ({ title })) }
				]),
				groupCount: 2,
				split: ['orders-*.spec.ts']
			});
			expect(groups.map((g) => [g.specFiles, g.tests])).toEqual([[['orders-1.spec.ts'], []]]);
		}

		// Title-path prefix collision: ["orders-1.spec.ts", "chromium", "group"] vs [..., "group", "sub"].
		const prefixReport = {
			suites: [
				{
					file: 'orders-1.spec.ts',
					title: 'orders-1.spec.ts',
					specs: [
						{
							title: 'group',
							file: 'orders-1.spec.ts',
							tests: [{ projectName: 'chromium', expectedStatus: 'expected', results: [] }]
						}
					],
					suites: [
						{
							title: 'group',
							file: 'orders-1.spec.ts',
							specs: [
								{
									title: 'sub',
									file: 'orders-1.spec.ts',
									tests: [{ projectName: 'chromium', expectedStatus: 'expected', results: [] }]
								}
							]
						}
					]
				}
			]
		};
		const groups = planParallelSpecGroups({
			expectedReport: prefixReport,
			groupCount: 2,
			split: ['orders-*.spec.ts']
		});
		expect(groups.map((g) => [g.specFiles, g.tests])).toEqual([[['orders-1.spec.ts'], []]]);
	});

	it('keeps skipped tests in a split spec file with weight 0 so none are dropped', () => {
		const report = makeReport([
			{
				file: 'orders-1.spec.ts',
				specs: [
					{ title: 'live-1' },
					{ title: 'live-2' },
					{ title: 'skip-me', expectedStatus: 'skipped' }
				]
			}
		]);
		const groups = planParallelSpecGroups({
			expectedReport: report,
			groupCount: 2,
			split: ['orders-*.spec.ts']
		});
		expect(groups.flatMap((g) => g.tests).sort()).toEqual([
			'[chromium] › orders-1.spec.ts › live-1',
			'[chromium] › orders-1.spec.ts › live-2',
			'[chromium] › orders-1.spec.ts › skip-me'
		]);
	});

	it('formats Playwright --test-list files relative to testDir with forward slashes', () => {
		expect(formatPlaywrightTestList(['smoke.spec.ts', 'nested\\a.spec.ts'])).toBe(
			'smoke.spec.ts\nnested/a.spec.ts\n'
		);
		expect(formatPlaywrightTestList([])).toBe('');
		expect(formatPlaywrightTestList(['a.spec.ts'], ['[chromium] › b.spec.ts › t'])).toBe(
			'a.spec.ts\n[chromium] › b.spec.ts › t\n'
		);
	});
});

describe('createApiControlServer and buildPlaywrightEnv control wiring', () => {
	it('passes MIGRATOR_DATABASE_URL and API control env vars and clears stale values', () => {
		const config = {
			postgresPort: 5432,
			apiPort: 8080,
			e2ePort: 4173,
			apiBaseUrl: 'http://127.0.0.1:8080',
			internalApiJwtSecret: 's'.repeat(32),
			authDatabaseUrl: 'postgres://auth_user:p@127.0.0.1:5432/shard_1',
			migratorDatabaseUrl: 'postgres://migrator:p@127.0.0.1:5432/shard_1',
			appDatabaseUrl: 'postgres://app_user:p@127.0.0.1:5432/shard_1'
		};

		const withControl = buildPlaywrightEnv(
			{ E2E_API_CONTROL_URL: 'http://127.0.0.1:1', E2E_API_CONTROL_TOKEN: 'old' },
			config,
			{ apiControlUrl: 'http://127.0.0.1:9999', apiControlToken: 'tok-123' }
		);
		expect(withControl.MIGRATOR_DATABASE_URL).toBe(config.migratorDatabaseUrl);
		expect(withControl.E2E_API_CONTROL_URL).toBe('http://127.0.0.1:9999');
		expect(withControl.E2E_API_CONTROL_TOKEN).toBe('tok-123');

		const withoutControl = buildPlaywrightEnv(
			{ E2E_API_CONTROL_URL: 'http://127.0.0.1:1', E2E_API_CONTROL_TOKEN: 'old' },
			config
		);
		expect(withoutControl.MIGRATOR_DATABASE_URL).toBe(config.migratorDatabaseUrl);
		expect(withoutControl.E2E_API_CONTROL_URL).toBeUndefined();
		expect(withoutControl.E2E_API_CONTROL_TOKEN).toBeUndefined();
	});

	it('requires bearer auth, rejects unknown routes, and serializes /stop and /start', async () => {
		const events: string[] = [];
		const server = await createApiControlServer({
			token: 'secret-token',
			onStop: async () => {
				events.push('stop:begin');
				await new Promise((r) => setTimeout(r, 20));
				events.push('stop:end');
			},
			onStart: async () => {
				events.push('start:begin');
				await new Promise((r) => setTimeout(r, 10));
				events.push('start:end');
			}
		});

		try {
			const unauth = await fetch(`${server.url}/stop`, { method: 'POST' });
			expect(unauth.status).toBe(401);

			const wrongToken = await fetch(`${server.url}/stop`, {
				method: 'POST',
				headers: { Authorization: 'Bearer wrong' }
			});
			expect(wrongToken.status).toBe(401);

			const notFound = await fetch(`${server.url}/other`, {
				method: 'POST',
				headers: { Authorization: 'Bearer secret-token' }
			});
			expect(notFound.status).toBe(404);

			const [stopRes, startRes] = await Promise.all([
				fetch(`${server.url}/stop`, {
					method: 'POST',
					headers: { Authorization: 'Bearer secret-token' }
				}),
				fetch(`${server.url}/start`, {
					method: 'POST',
					headers: { Authorization: 'Bearer secret-token' }
				})
			]);
			expect(stopRes.status).toBe(200);
			expect(await stopRes.json()).toEqual({ status: 'stopped' });
			expect(startRes.status).toBe(200);
			expect(await startRes.json()).toEqual({ status: 'running' });
			expect(events).toEqual(['stop:begin', 'stop:end', 'start:begin', 'start:end']);
		} finally {
			await server.close();
		}
	});
});

describe('resolveComposeTargetServices', () => {
	it('returns only postgres for the profile-gated template compose.yaml and all services for derived Standard projects', () => {
		const templateDir = createTempDir('compose-template-');
		writeFileSync(
			join(templateDir, 'compose.yaml'),
			'services:\n  firestore-emulator:\n    image: foo\n  postgres:\n    profiles:\n      - standard\n',
			'utf8'
		);
		expect(resolveComposeTargetServices(templateDir)).toEqual(['postgres']);

		const derivedDir = createTempDir('compose-derived-');
		writeFileSync(
			join(derivedDir, 'compose.yaml'),
			'services:\n  postgres:\n    image: postgres:18-alpine\n  s3:\n    image: versity/versitygw\n',
			'utf8'
		);
		expect(resolveComposeTargetServices(derivedDir)).toEqual([]);
	});
});
