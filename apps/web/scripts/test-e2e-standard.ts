#!/usr/bin/env bun
/**
 * Runs the Standard full-stack Playwright E2E suite (`e2e/standard.spec.ts` + standard smoke tests)
 * locally or in CI with a single command:
 *
 * 1. Validates Standard scaffold files, tool prerequisites (`docker`, `cargo`), and free ports.
 * 2. Starts local PostgreSQL 18 via Docker Compose (`--wait`) unless `--no-db` is passed.
 * 3. Builds the Rust API binary (`apps/api`) and runs `--migrate-only` unless `--no-migrate` is passed.
 * 4. Starts the Rust API with a synchronized `INTERNAL_API_JWT_SECRET` and polls `/healthz`.
 * 5. Builds `apps/web` (`bun run --bun build`) unless `--no-build` is passed.
 * 6. Runs Playwright with `STANDARD_E2E_REQUIRED=true` and verifies `e2e/standard.spec.ts` actually executed.
 * 7. Always cleans up the Rust API process it started (and stops PostgreSQL if this script started it and
 *    `--keep-db` was not passed), even on failure or SIGINT/SIGTERM.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXIT_OK = 0;
export const EXIT_PREREQUISITE = 2;
export const EXIT_STANDARD_SUITE_NOT_RUN = 3;

export const DEFAULT_POSTGRES_PORT = 5432;
export const DEFAULT_API_PORT = 8080;
export const DEFAULT_E2E_PORT = 4173;
export const MIN_INTERNAL_API_JWT_SECRET_BYTES = 32;

const API_HEALTH_TIMEOUT_MS = 60_000;
const API_HEALTH_POLL_INTERVAL_MS = 250;
const API_HEALTH_REQUEST_TIMEOUT_MS = 2_000;
const API_SHUTDOWN_TIMEOUT_MS = 5_000;
const PORT_PROBE_TIMEOUT_MS = 250;

export const HELP_TEXT = `Usage: bun run test:e2e:standard [-- [options] [-- playwright-args...]]

Runs the Standard full-stack Playwright E2E suite (PostgreSQL 18, Rust Connect RPC API,
SvelteKit BFF build, and Playwright) with automatic startup, secret synchronization,
health checks, report verification, and cleanup.

Options:
  --no-build     Skip \`bun run --bun build\` in apps/web
  --keep-db      Keep the PostgreSQL container running after exit if this script started it
                 (an already-running PostgreSQL container is never stopped)
  --no-db        Skip Docker Compose PostgreSQL start/stop (for CI or externally managed DB)
  --no-migrate   Skip \`cargo build\` + \`--migrate-only\` (builds the API binary only if missing)
  -h, --help     Show this help message and exit 0

Any other arguments (or everything after \`--\`) are forwarded to \`playwright test\`.

Environment overrides (shell env takes precedence over .env files; the secret and the
database URLs are taken from the shell only, never from apps/web/.env):
  POSTGRES_PORT             Host PostgreSQL port (default: root .env or 5432)
  API_PORT / PORT           Rust API port (default: apps/api/.env PORT or 8080)
  E2E_PORT                  Playwright web server port (default: apps/web/.env or 4173)
  INTERNAL_API_JWT_SECRET   Shared HS256 secret >=32 bytes (default: fresh random 32-byte hex)
  AUTH_DATABASE_URL         PostgreSQL URL for Better Auth \`auth\` schema
  MIGRATOR_DATABASE_URL     PostgreSQL URL for \`--migrate-only\`
  APP_DATABASE_URL          PostgreSQL URL for the Rust API runtime (\`app_user\`)

Exit codes:
  0  All Playwright tests passed and e2e/standard.spec.ts executed
  1  Playwright test failure or runtime step error
  2  Prerequisite check failed (missing scaffold/tools, invalid config, or port in use)
  3  Playwright exited 0, but no test from e2e/standard.spec.ts actually executed

Examples:
  bun run test:e2e:standard
  bun run test:e2e:standard -- --no-build --keep-db
  bun run test:e2e:standard -- e2e/standard.spec.ts
  bun run test:e2e:standard -- --no-db --no-migrate --no-build
`;

export interface StandardE2eCliOptions {
	noBuild: boolean;
	keepDb: boolean;
	noDb: boolean;
	noMigrate: boolean;
	help: boolean;
	playwrightArgs: string[];
}

export interface StandardE2eConfig {
	postgresPort: number;
	apiPort: number;
	e2ePort: number;
	apiBaseUrl: string;
	internalApiJwtSecret: string;
	authDatabaseUrl: string;
	migratorDatabaseUrl: string;
	appDatabaseUrl: string;
}

export interface StandardSuiteCounts {
	total: number;
	executed: number;
	skipped: number;
}

export type VerifyStandardSuiteResult =
	| { ok: true; counts: StandardSuiteCounts }
	| { ok: false; reason: string; counts?: StandardSuiteCounts };

export class PrerequisiteError extends Error {
	readonly exitCode = EXIT_PREREQUISITE;

	constructor(message: string) {
		super(message);
		this.name = 'PrerequisiteError';
	}
}

/**
 * Parses CLI arguments for `test-e2e-standard.ts`.
 * Unknown flags/positional args and everything after `--` are forwarded to Playwright.
 */
export function parseStandardE2eArgs(argv: readonly string[]): StandardE2eCliOptions {
	const options: StandardE2eCliOptions = {
		noBuild: false,
		keepDb: false,
		noDb: false,
		noMigrate: false,
		help: false,
		playwrightArgs: []
	};

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--') {
			options.playwrightArgs.push(...argv.slice(i + 1));
			break;
		}
		if (arg === '-h' || arg === '--help') {
			options.help = true;
		} else if (arg === '--no-build') {
			options.noBuild = true;
		} else if (arg === '--keep-db') {
			options.keepDb = true;
		} else if (arg === '--no-db') {
			options.noDb = true;
		} else if (arg === '--no-migrate') {
			options.noMigrate = true;
		} else {
			options.playwrightArgs.push(arg);
		}
	}

	return options;
}

/**
 * Reads a single variable from a `.env`-style file without loading it into `process.env`.
 */
export function readEnvFileValue(filePath: string, name: string): string | undefined {
	if (!existsSync(filePath)) {
		return undefined;
	}
	const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const line = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${escapedName}[ \\t]*=(.*)$`, 'm');
	const raw = readFileSync(filePath, 'utf8').match(line)?.[1];
	if (raw === undefined) {
		return undefined;
	}
	const trimmed = raw.trim();
	if (!trimmed) {
		return undefined;
	}
	const quoted = trimmed.match(/^(["'])(.*)\1(?:\s+#.*)?$/);
	if (quoted) {
		return quoted[2];
	}
	return trimmed.replace(/\s*#.*$/, '').trim() || undefined;
}

/**
 * Parses a TCP port (1-65535), returning `undefined` when unset/empty and throwing
 * `PrerequisiteError` on invalid values.
 */
export function parsePort(raw: string | undefined, source: string): number | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) {
		return undefined;
	}
	const port = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
	if (!(port >= 1 && port <= 65535)) {
		throw new PrerequisiteError(
			`${source} must be a TCP port (1-65535), got ${JSON.stringify(trimmed)}.`
		);
	}
	return port;
}

/**
 * Resolves ports, database URLs, and the shared internal JWT secret for a Standard E2E run.
 * Process environment variables always take precedence over `.env` files.
 *
 * `env` must hold shell values only: `package.json` starts this script with `bun --no-env-file`,
 * because Bun would otherwise merge `apps/web/.env` into `process.env`, and its
 * `INTERNAL_API_JWT_SECRET`, `AUTH_DATABASE_URL`, or `PORT` would then pass for explicit overrides
 * (a fixed secret on every run, or Better Auth on a database other than the `POSTGRES_PORT` one).
 */
export function resolveStandardE2eConfig(options: {
	repoRoot: string;
	env?: Record<string, string | undefined>;
	generateSecret?: () => string;
}): StandardE2eConfig {
	const env = options.env ?? process.env;
	const generateSecret = options.generateSecret ?? (() => randomBytes(32).toString('hex'));

	const postgresPort =
		parsePort(env.POSTGRES_PORT, 'POSTGRES_PORT') ??
		parsePort(
			readEnvFileValue(join(options.repoRoot, '.env'), 'POSTGRES_PORT'),
			'POSTGRES_PORT in .env'
		) ??
		DEFAULT_POSTGRES_PORT;

	const apiPort =
		parsePort(env.API_PORT, 'API_PORT') ??
		parsePort(env.PORT, 'PORT') ??
		parsePort(
			readEnvFileValue(join(options.repoRoot, 'apps/api/.env'), 'PORT'),
			'PORT in apps/api/.env'
		) ??
		DEFAULT_API_PORT;

	const e2ePort =
		parsePort(env.E2E_PORT, 'E2E_PORT') ??
		parsePort(
			readEnvFileValue(join(options.repoRoot, 'apps/web/.env'), 'E2E_PORT'),
			'E2E_PORT in apps/web/.env'
		) ??
		DEFAULT_E2E_PORT;

	if (apiPort === e2ePort) {
		throw new PrerequisiteError(
			`Rust API port (${apiPort}) and Playwright E2E port (${e2ePort}) must differ. ` +
				'Override one with API_PORT=<port> (or PORT=<port>) or E2E_PORT=<port>.'
		);
	}

	const providedSecret = env.INTERNAL_API_JWT_SECRET?.trim();
	let internalApiJwtSecret: string;
	if (providedSecret) {
		const secretBytes = Buffer.byteLength(providedSecret, 'utf8');
		if (secretBytes < MIN_INTERNAL_API_JWT_SECRET_BYTES) {
			throw new PrerequisiteError(
				`INTERNAL_API_JWT_SECRET must be at least ${MIN_INTERNAL_API_JWT_SECRET_BYTES} bytes, ` +
					`got ${secretBytes} bytes.`
			);
		}
		internalApiJwtSecret = providedSecret;
	} else {
		internalApiJwtSecret = generateSecret();
	}

	const authDatabaseUrl =
		env.AUTH_DATABASE_URL?.trim() ||
		`postgres://auth_user:local-dev-auth-password@127.0.0.1:${postgresPort}/app`;
	const migratorDatabaseUrl =
		env.MIGRATOR_DATABASE_URL?.trim() ||
		`postgres://migrator:local-dev-migrator-password@127.0.0.1:${postgresPort}/app`;
	const appDatabaseUrl =
		env.APP_DATABASE_URL?.trim() ||
		`postgres://app_user:local-dev-app-password@127.0.0.1:${postgresPort}/app`;

	return {
		postgresPort,
		apiPort,
		e2ePort,
		apiBaseUrl: `http://127.0.0.1:${apiPort}`,
		internalApiJwtSecret,
		authDatabaseUrl,
		migratorDatabaseUrl,
		appDatabaseUrl
	};
}

function toStringEnv(env: Record<string, string | undefined>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined) {
			out[key] = value;
		}
	}
	return out;
}

/**
 * Builds the environment passed to the Rust API runtime process.
 */
export function buildApiEnv(
	baseEnv: Record<string, string | undefined>,
	config: StandardE2eConfig
): Record<string, string> {
	const out = toStringEnv(baseEnv);
	out.DATABASE_URL = config.appDatabaseUrl;
	out.INTERNAL_API_JWT_SECRET = config.internalApiJwtSecret;
	out.PORT = String(config.apiPort);
	if (!out.RUST_LOG) {
		out.RUST_LOG = 'info';
	}
	return out;
}

/**
 * Builds the environment passed to Playwright. Deliberately removes `PORT` (which may have been set
 * for the Rust API) and `E2E_MOCK_SCREENS` so `playwright.config.ts` controls the web server port
 * via `E2E_PORT` and always runs the Standard suite.
 */
export function buildPlaywrightEnv(
	baseEnv: Record<string, string | undefined>,
	config: StandardE2eConfig
): Record<string, string> {
	const out = toStringEnv(baseEnv);
	delete out.PORT;
	delete out.E2E_MOCK_SCREENS;
	out.ARCHITECTURE_VARIANT = 'standard';
	out.AUTH_DATABASE_URL = config.authDatabaseUrl;
	out.API_BASE_URL = config.apiBaseUrl;
	out.INTERNAL_API_JWT_SECRET = config.internalApiJwtSecret;
	out.STANDARD_E2E_REQUIRED = 'true';
	out.E2E_PORT = String(config.e2ePort);
	return out;
}

/**
 * Returns the Docker Compose base arguments for `repoRoot`.
 * The template repository gates PostgreSQL behind `--profile standard`, whereas an initialized
 * Standard project (`bun run init --variant=standard`) writes a profile-less `compose.yaml`.
 */
export function resolveComposeBaseArgs(repoRoot: string): string[] {
	const composePath = join(repoRoot, 'compose.yaml');
	if (existsSync(composePath)) {
		const content = readFileSync(composePath, 'utf8');
		if (/^\s+profiles:\s*(?:\r?\n\s+-\s+standard\b|\[[^\]]*\bstandard\b[^\]]*\])/m.test(content)) {
			return ['docker', 'compose', '--profile', 'standard'];
		}
	}
	return ['docker', 'compose'];
}

interface CargoMetadata {
	target_directory?: string;
	packages?: Array<{
		name?: string;
		targets?: Array<{
			name?: string;
			kind?: string[];
		}>;
	}>;
}

/**
 * Parses `cargo metadata --no-deps --format-version 1` output and returns the path to the debug
 * binary for the Rust API package.
 */
export function parseCargoBinaryPath(
	metadataJson: string,
	fallbackTargetDir: string,
	platform: NodeJS.Platform = process.platform
): string {
	let metadata: CargoMetadata;
	try {
		metadata = JSON.parse(metadataJson) as CargoMetadata;
	} catch (error) {
		throw new Error(
			`Failed to parse cargo metadata JSON: ${error instanceof Error ? error.message : String(error)}`
		);
	}
	const pkg = metadata.packages?.[0];
	if (!pkg) {
		throw new Error('cargo metadata returned no packages for apps/api.');
	}
	const binTarget = pkg.targets?.find((t) => Array.isArray(t.kind) && t.kind.includes('bin'));
	const binName = binTarget?.name ?? pkg.name;
	if (!binName) {
		throw new Error('Could not determine Rust API binary name from cargo metadata.');
	}
	const targetDir = metadata.target_directory || fallbackTargetDir;
	const suffix = platform === 'win32' ? '.exe' : '';
	return join(targetDir, 'debug', `${binName}${suffix}`);
}

function canConnectTcp(host: string, port: number): Promise<boolean> {
	return new Promise((resolvePromise) => {
		const socket = createConnection({ host, port });
		let settled = false;
		const finish = (connected: boolean) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			resolvePromise(connected);
		};
		socket.setTimeout(PORT_PROBE_TIMEOUT_MS);
		socket.once('connect', () => finish(true));
		socket.once('timeout', () => finish(false));
		socket.once('error', () => finish(false));
	});
}

function canBindTcp(host: string, port: number): Promise<boolean> {
	return new Promise((resolvePromise) => {
		const server = createServer();
		server.unref();
		server.once('error', (error: NodeJS.ErrnoException) => {
			if (error.code === 'EADDRNOTAVAIL' || error.code === 'EAFNOSUPPORT') {
				resolvePromise(true);
				return;
			}
			resolvePromise(false);
		});
		server.once('listening', () => {
			server.close(() => resolvePromise(true));
		});
		server.listen({ host, port, exclusive: true });
	});
}

/**
 * Checks whether a TCP port is currently free on loopback (both bind check and active connect check,
 * so wildcard `0.0.0.0` or IPv6 `::1` listeners are also detected reliably).
 */
export async function isPortAvailable(
	port: number,
	options: { checkIpv6Loopback?: boolean } = {}
): Promise<boolean> {
	if (await canConnectTcp('127.0.0.1', port)) {
		return false;
	}
	if (!(await canBindTcp('127.0.0.1', port))) {
		return false;
	}
	if (options.checkIpv6Loopback && (await canConnectTcp('::1', port))) {
		return false;
	}
	return true;
}

/**
 * Asserts a TCP port is not already in use, throwing `PrerequisiteError` (exit code 2) with
 * instructions on how to override it.
 */
export async function assertPortAvailable(
	port: number,
	label: string,
	overrideHint: string,
	options: { checkIpv6Loopback?: boolean } = {}
): Promise<void> {
	const available = await isPortAvailable(port, options);
	if (!available) {
		throw new PrerequisiteError(
			`Port ${port} is already in use (needed for ${label}). ` +
				`Stop the process listening on port ${port} or override it with ${overrideHint}.`
		);
	}
}

interface PlaywrightJsonResult {
	status?: string;
}

interface PlaywrightJsonTest {
	status?: string;
	results?: PlaywrightJsonResult[];
}

interface PlaywrightJsonSpec {
	file?: string;
	tests?: PlaywrightJsonTest[];
}

interface PlaywrightJsonSuite {
	file?: string;
	suites?: PlaywrightJsonSuite[];
	specs?: PlaywrightJsonSpec[];
}

interface PlaywrightJsonReport {
	suites?: PlaywrightJsonSuite[];
}

function isStandardSpecFile(file: string | undefined): boolean {
	if (!file) return false;
	const normalized = file.replace(/\\/g, '/');
	return normalized === 'standard.spec.ts' || normalized.endsWith('/standard.spec.ts');
}

/**
 * Counts how many tests in `e2e/standard.spec.ts` actually executed (as opposed to being skipped
 * or omitted) in a Playwright JSON report.
 */
export function countExecutedStandardTests(report: unknown): StandardSuiteCounts {
	const counts: StandardSuiteCounts = { total: 0, executed: 0, skipped: 0 };
	if (!report || typeof report !== 'object') {
		return counts;
	}
	const walkSuites = (suites: PlaywrightJsonSuite[] | undefined, inheritedFile?: string) => {
		if (!Array.isArray(suites)) return;
		for (const suite of suites) {
			const suiteFile = suite.file || inheritedFile;
			if (Array.isArray(suite.specs)) {
				for (const spec of suite.specs) {
					const specFile = spec.file || suiteFile;
					if (!isStandardSpecFile(specFile) || !Array.isArray(spec.tests)) {
						continue;
					}
					for (const testEntry of spec.tests) {
						counts.total += 1;
						const results = Array.isArray(testEntry.results) ? testEntry.results : [];
						const ranNonSkipped =
							results.length > 0
								? results.some((r) => r.status !== undefined && r.status !== 'skipped')
								: testEntry.status !== undefined && testEntry.status !== 'skipped';
						if (ranNonSkipped) {
							counts.executed += 1;
						} else {
							counts.skipped += 1;
						}
					}
				}
			}
			walkSuites(suite.suites, suiteFile);
		}
	};
	walkSuites((report as PlaywrightJsonReport).suites);
	return counts;
}

/**
 * Reads `test-reports/e2e.json` and verifies that at least one test from `e2e/standard.spec.ts`
 * actually executed (not skipped).
 */
export function verifyStandardSuiteReport(reportPath: string): VerifyStandardSuiteResult {
	if (!existsSync(reportPath)) {
		return {
			ok: false,
			reason:
				`Playwright JSON report was not written at ${reportPath}; ` +
				'cannot confirm that e2e/standard.spec.ts executed.'
		};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(reportPath, 'utf8'));
	} catch (error) {
		return {
			ok: false,
			reason:
				`Failed to parse Playwright JSON report at ${reportPath}: ` +
				(error instanceof Error ? error.message : String(error))
		};
	}
	const counts = countExecutedStandardTests(parsed);
	if (counts.executed === 0) {
		if (counts.total > 0) {
			return {
				ok: false,
				counts,
				reason:
					`e2e/standard.spec.ts did not execute any tests (${counts.skipped} skipped, 0 executed). ` +
					'Ensure STANDARD_E2E_REQUIRED=true is honored and tests are not skipped.'
			};
		}
		return {
			ok: false,
			counts,
			reason:
				'No tests from e2e/standard.spec.ts were present in test-reports/e2e.json. ' +
				'Check any Playwright filter arguments passed to test:e2e:standard.'
		};
	}
	return { ok: true, counts };
}

/**
 * Polls the Rust API `/healthz` endpoint until it responds 2xx, the API process exits, the run is
 * aborted, or the timeout elapses.
 */
export async function waitForApiHealth(options: {
	url: string;
	timeoutMs?: number;
	intervalMs?: number;
	fetchImpl?: typeof fetch;
	getExitStatus: () => string | null;
	isAborted?: () => boolean;
}): Promise<void> {
	const timeoutMs = options.timeoutMs ?? API_HEALTH_TIMEOUT_MS;
	const intervalMs = options.intervalMs ?? API_HEALTH_POLL_INTERVAL_MS;
	const fetchImpl = options.fetchImpl ?? fetch;
	const deadline = Date.now() + timeoutMs;

	while (true) {
		if (options.isAborted?.()) {
			throw new Error('Aborted while waiting for Rust API /healthz.');
		}
		const exitStatus = options.getExitStatus();
		if (exitStatus !== null) {
			throw new Error(`Rust API exited before becoming healthy (${exitStatus}).`);
		}
		try {
			const response = await fetchImpl(options.url, {
				signal: AbortSignal.timeout(API_HEALTH_REQUEST_TIMEOUT_MS)
			});
			if (response.ok) {
				return;
			}
		} catch {
			// API not listening yet; retry until deadline.
		}
		const exitAfterFetch = options.getExitStatus();
		if (exitAfterFetch !== null) {
			throw new Error(`Rust API exited before becoming healthy (${exitAfterFetch}).`);
		}
		if (Date.now() >= deadline) {
			throw new Error(
				`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${options.url}.`
			);
		}
		await new Promise((resolvePromise) => setTimeout(resolvePromise, intervalMs));
	}
}

/**
 * Checks required Standard scaffold files exist in `repoRoot`.
 */
export function assertStandardScaffoldExists(repoRoot: string): void {
	const apiCargoToml = join(repoRoot, 'apps/api/Cargo.toml');
	const standardWebDir = join(repoRoot, 'apps/web/src/lib/server/standard');
	const missing: string[] = [];
	if (!existsSync(apiCargoToml)) missing.push('apps/api/Cargo.toml');
	if (!existsSync(standardWebDir)) missing.push('apps/web/src/lib/server/standard');
	if (missing.length > 0) {
		throw new PrerequisiteError(
			`Standard stack scaffold is missing (${missing.join(', ')}). ` +
				'test:e2e:standard requires both apps/api and the Standard web BFF adapter.'
		);
	}
}

function checkCommandAvailable(
	cmd: string,
	args: string[],
	notFoundMessage: string,
	failedMessage: (stderr: string) => string
): void {
	const result = spawnSync(cmd, args, {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: 15_000
	});
	if (result.error) {
		const err = result.error as NodeJS.ErrnoException;
		if (err.code === 'ENOENT') {
			throw new PrerequisiteError(notFoundMessage);
		}
		throw new PrerequisiteError(failedMessage(err.message));
	}
	if (result.status !== 0) {
		throw new PrerequisiteError(failedMessage((result.stderr || result.stdout || '').trim()));
	}
}

async function stopChildProcess(child: ChildProcess, timeoutMs: number): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return;
	}
	await new Promise<void>((resolvePromise) => {
		let finished = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const done = () => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			resolvePromise();
		};
		child.once('exit', done);
		try {
			child.kill('SIGTERM');
		} catch {
			done();
			return;
		}
		timer = setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) {
				try {
					child.kill('SIGKILL');
				} catch {
					// Already exited
				}
			}
			setTimeout(done, 500);
		}, timeoutMs);
	});
}

function dumpApiLogFile(logPath: string): void {
	if (!existsSync(logPath)) return;
	const content = readFileSync(logPath, 'utf8').trim();
	if (!content) return;
	const inGithubActions = process.env.GITHUB_ACTIONS === 'true';
	if (inGithubActions) {
		console.error('::group::Rust API logs');
		console.error(content);
		console.error('::endgroup::');
	} else {
		console.error('\n--- Rust API logs ---');
		console.error(content);
		console.error('--- End Rust API logs ---\n');
	}
}

export async function runStandardE2e(
	options: StandardE2eCliOptions,
	overrides: { repoRoot?: string; env?: Record<string, string | undefined> } = {}
): Promise<number> {
	if (options.help) {
		console.log(HELP_TEXT.trimEnd());
		return EXIT_OK;
	}

	const scriptDir = dirname(fileURLToPath(import.meta.url));
	const repoRoot = overrides.repoRoot ?? resolve(scriptDir, '../../..');
	const webDir = join(repoRoot, 'apps/web');
	const apiDir = join(repoRoot, 'apps/api');
	const e2eReportPath = join(webDir, 'test-reports/e2e.json');
	const baseEnv = overrides.env ?? process.env;

	// 1. Prerequisites & configuration
	assertStandardScaffoldExists(repoRoot);
	const config = resolveStandardE2eConfig({ repoRoot, env: baseEnv });

	if (!options.noDb) {
		checkCommandAvailable(
			'docker',
			['info'],
			'Docker CLI (`docker`) was not found in PATH. Install Docker or pass --no-db to use an externally managed PostgreSQL database.',
			(detail) =>
				'Docker daemon is not reachable. Start Docker (or pass --no-db to use an externally managed PostgreSQL database).' +
				(detail ? `\n${detail}` : '')
		);
	}

	checkCommandAvailable(
		'cargo',
		['--version'],
		'Rust toolchain (`cargo`) was not found in PATH. Install Rust (rustup) to build and run apps/api.',
		(detail) => `Failed to invoke \`cargo --version\`.${detail ? `\n${detail}` : ''}`
	);

	await assertPortAvailable(
		config.apiPort,
		'the Rust API (127.0.0.1)',
		'API_PORT=<port> (or PORT=<port>)'
	);
	await assertPortAvailable(
		config.e2ePort,
		'the Playwright web server (localhost)',
		'E2E_PORT=<port>',
		{
			checkIpv6Loopback: true
		}
	);

	const composeBaseArgs = resolveComposeBaseArgs(repoRoot);
	const composeEnv = toStringEnv({
		...baseEnv,
		POSTGRES_PORT: String(config.postgresPort)
	});

	let activeForegroundChild: ChildProcess | null = null;
	let apiProc: ChildProcess | null = null;
	let apiLogPath: string | null = null;
	let startedDb = false;
	let receivedSignal: NodeJS.Signals | null = null;
	let runFailed = false;
	let cleanedUp = false;

	const runStep = (
		cmd: string[],
		cwd: string,
		env: Record<string, string>
	): Promise<{ code: number | null; signal: NodeJS.Signals | null }> =>
		new Promise((resolvePromise, rejectPromise) => {
			const child = spawn(cmd[0], cmd.slice(1), {
				cwd,
				env,
				stdio: 'inherit'
			});
			activeForegroundChild = child;
			child.once('error', (error) => {
				if (activeForegroundChild === child) activeForegroundChild = null;
				rejectPromise(error);
			});
			child.once('exit', (code, signal) => {
				if (activeForegroundChild === child) activeForegroundChild = null;
				resolvePromise({ code, signal });
			});
		});

	const onSignal = (signal: NodeJS.Signals) => {
		if (receivedSignal) return;
		receivedSignal = signal;
		runFailed = true;
		console.error(`\n[test:e2e:standard] Received ${signal}, cleaning up...`);
		if (activeForegroundChild && activeForegroundChild.exitCode === null) {
			try {
				activeForegroundChild.kill(signal);
			} catch {
				// Already exited
			}
		}
	};

	const sigintHandler = () => onSignal('SIGINT');
	const sigtermHandler = () => onSignal('SIGTERM');
	process.on('SIGINT', sigintHandler);
	process.on('SIGTERM', sigtermHandler);

	const cleanup = async () => {
		if (cleanedUp) return;
		cleanedUp = true;

		if (activeForegroundChild && activeForegroundChild.exitCode === null) {
			await stopChildProcess(activeForegroundChild, 2_000);
		}
		if (apiProc) {
			await stopChildProcess(apiProc, API_SHUTDOWN_TIMEOUT_MS);
			apiProc = null;
		}
		if (runFailed && apiLogPath) {
			dumpApiLogFile(apiLogPath);
		}
		if (apiLogPath) {
			rmSync(apiLogPath, { force: true });
			apiLogPath = null;
		}
		if (startedDb && !options.keepDb) {
			console.log('[test:e2e:standard] Stopping PostgreSQL container...');
			spawnSync(composeBaseArgs[0], [...composeBaseArgs.slice(1), 'stop', 'postgres'], {
				cwd: repoRoot,
				env: composeEnv,
				stdio: 'inherit'
			});
		}
	};

	try {
		// 2. Start PostgreSQL via Docker Compose unless --no-db
		if (!options.noDb) {
			const psResult = spawnSync(
				composeBaseArgs[0],
				[...composeBaseArgs.slice(1), 'ps', '--status', 'running', '--services'],
				{
					cwd: repoRoot,
					env: composeEnv,
					encoding: 'utf8',
					stdio: ['ignore', 'pipe', 'pipe']
				}
			);
			const runningServices =
				psResult.status === 0
					? psResult.stdout
							.split(/\r?\n/)
							.map((line) => line.trim())
							.filter(Boolean)
					: [];
			const dbAlreadyRunning = runningServices.includes('postgres');
			if (dbAlreadyRunning) {
				console.log(
					`[test:e2e:standard] PostgreSQL container already running (port ${config.postgresPort}); will leave it running after exit.`
				);
			} else {
				// Another checkout's container or a host PostgreSQL on this port would otherwise surface
				// as a `docker compose up` failure with the same exit code as a test failure.
				await assertPortAvailable(
					config.postgresPort,
					'the PostgreSQL container (127.0.0.1)',
					'POSTGRES_PORT=<port>'
				);
				console.log(
					`[test:e2e:standard] Starting PostgreSQL container (port ${config.postgresPort})...`
				);
				startedDb = true;
			}
			const upRes = await runStep(
				[...composeBaseArgs, 'up', '-d', '--wait', 'postgres'],
				repoRoot,
				composeEnv
			);
			if (upRes.code !== 0) {
				runFailed = true;
				throw new Error(
					`Failed to start PostgreSQL with "${[...composeBaseArgs, 'up', '-d', '--wait', 'postgres'].join(' ')}" (exit ${upRes.code ?? upRes.signal}).`
				);
			}
		}

		// 3. Resolve Rust API binary path via `cargo metadata`
		const metadataResult = spawnSync('cargo', ['metadata', '--no-deps', '--format-version', '1'], {
			cwd: apiDir,
			env: toStringEnv(baseEnv),
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe']
		});
		if (metadataResult.status !== 0) {
			runFailed = true;
			throw new Error(
				`cargo metadata failed in apps/api: ${(metadataResult.stderr || metadataResult.stdout || '').trim()}`
			);
		}
		const apiBinPath = parseCargoBinaryPath(metadataResult.stdout, join(apiDir, 'target'));

		// 4. Build Rust API and apply SQL migrations
		const shouldBuildApi = !options.noMigrate || !existsSync(apiBinPath);
		if (shouldBuildApi) {
			console.log('[test:e2e:standard] Building Rust API (`cargo build`)...');
			const buildApiRes = await runStep(['cargo', 'build'], apiDir, toStringEnv(baseEnv));
			if (buildApiRes.code !== 0) {
				runFailed = true;
				throw new Error(`cargo build failed (exit ${buildApiRes.code ?? buildApiRes.signal}).`);
			}
		}
		if (!existsSync(apiBinPath)) {
			runFailed = true;
			throw new Error(`Expected Rust API binary was not found at ${apiBinPath}.`);
		}

		if (!options.noMigrate) {
			console.log('[test:e2e:standard] Running Rust API database migrations (`--migrate-only`)...');
			const migrateEnv = toStringEnv({
				...baseEnv,
				DATABASE_URL: config.migratorDatabaseUrl
			});
			const migrateRes = await runStep([apiBinPath, '--migrate-only'], apiDir, migrateEnv);
			if (migrateRes.code !== 0) {
				runFailed = true;
				throw new Error(
					`Rust API migrations failed (exit ${migrateRes.code ?? migrateRes.signal}).`
				);
			}
		}

		// 5. Start the Rust API binary and wait for /healthz
		apiLogPath = join(tmpdir(), `standard-e2e-api-${process.pid}-${Date.now()}.log`);
		const logFd = openSync(apiLogPath, 'w');
		let apiExitStatus: string | null = null;
		console.log(`[test:e2e:standard] Starting Rust API on ${config.apiBaseUrl}...`);
		try {
			apiProc = spawn(apiBinPath, [], {
				cwd: apiDir,
				env: buildApiEnv(baseEnv, config),
				stdio: ['ignore', logFd, logFd]
			});
		} finally {
			closeSync(logFd);
		}
		apiProc.once('error', (error) => {
			apiExitStatus = `spawn error: ${error.message}`;
		});
		apiProc.once('exit', (code, signal) => {
			apiExitStatus = signal ? `signal ${signal}` : `code ${code}`;
		});

		await waitForApiHealth({
			url: `${config.apiBaseUrl}/healthz`,
			getExitStatus: () => apiExitStatus,
			isAborted: () => receivedSignal !== null
		});
		console.log(`[test:e2e:standard] Rust API healthy at ${config.apiBaseUrl}/healthz.`);

		// 6. Build the SvelteKit web app unless --no-build
		if (!options.noBuild) {
			console.log('[test:e2e:standard] Building web app (`bun run --bun build`)...');
			const buildWebRes = await runStep(
				['bun', 'run', '--bun', 'build'],
				webDir,
				toStringEnv(baseEnv)
			);
			if (buildWebRes.code !== 0) {
				runFailed = true;
				throw new Error(`Web app build failed (exit ${buildWebRes.code ?? buildWebRes.signal}).`);
			}
		}

		// 7. Delete stale E2E JSON report before running Playwright
		rmSync(e2eReportPath, { force: true });

		// 8. Run Playwright against the Standard stack
		console.log(
			`[test:e2e:standard] Running Playwright E2E suite (web http://localhost:${config.e2ePort}, api ${config.apiBaseUrl})...`
		);
		const pwRes = await runStep(
			['bunx', 'playwright', 'test', ...options.playwrightArgs],
			webDir,
			buildPlaywrightEnv(baseEnv, config)
		);

		if (receivedSignal) {
			runFailed = true;
			return receivedSignal === 'SIGINT' ? 130 : 143;
		}
		if (pwRes.code !== 0) {
			runFailed = true;
			return pwRes.code ?? 1;
		}

		// 9. Verify e2e/standard.spec.ts actually executed at least one test
		const verification = verifyStandardSuiteReport(e2eReportPath);
		if (!verification.ok) {
			runFailed = true;
			console.error(`[test:e2e:standard] Error: ${verification.reason}`);
			return EXIT_STANDARD_SUITE_NOT_RUN;
		}
		console.log(
			`[test:e2e:standard] Verified e2e/standard.spec.ts executed ${verification.counts.executed} test(s).`
		);
		return EXIT_OK;
	} catch (error) {
		runFailed = true;
		if (receivedSignal) {
			return receivedSignal === 'SIGINT' ? 130 : 143;
		}
		throw error;
	} finally {
		process.off('SIGINT', sigintHandler);
		process.off('SIGTERM', sigtermHandler);
		await cleanup();
	}
}

function isDirectExecution(): boolean {
	if (!process.argv[1]) return false;
	try {
		return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
	}
}

if (isDirectExecution()) {
	const options = parseStandardE2eArgs(process.argv.slice(2));
	runStandardE2e(options)
		.then((exitCode) => {
			process.exit(exitCode);
		})
		.catch((error: unknown) => {
			if (error instanceof PrerequisiteError) {
				console.error(`[test:e2e:standard] Prerequisite check failed: ${error.message}`);
				process.exit(error.exitCode);
			}
			console.error(
				`[test:e2e:standard] Error: ${error instanceof Error ? error.message : String(error)}`
			);
			process.exit(1);
		});
}
