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
import {
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { type AddressInfo, createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, matchesGlob, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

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
  --no-build       Skip \`bun run --bun build\` in apps/web
  --keep-db        Keep the PostgreSQL container running after exit if this script started it
                   (an already-running PostgreSQL container is never stopped; temporary
                   per-group shard databases created by --parallel are always dropped)
  --no-db          Skip Docker Compose PostgreSQL start/stop (for CI or externally managed DB)
  --no-migrate     Skip \`cargo build\` + \`--migrate-only\` (builds the API binary only if missing)
  --parallel <n>   Opt-in parallel run across <n> isolated groups (default: 1, serial).
                   Balances spec files across groups by recorded duration from
                   test-reports/e2e-times.json (falling back to test count before the
                   first run), passing each group a Playwright --test-list file. Each
                   group uses its own PostgreSQL database, its own Rust API process/port,
                   its own web server port, and its own outputDir/blob report, then
                   merges and verifies test-reports/e2e.json.
                   The temporary databases are always migrated, also with --no-migrate.
                   Cannot be combined with Playwright's --shard, --reporter, --output,
                   --last-failed, or --test-list.
  --split <glob>   With --parallel: also distributes the tests inside matching spec files
                   (e.g. 'orders-*.spec.ts' or 'e2e/orders-*.spec.ts'), so one long spec file
                   no longer sets the total time. Only for specs whose tests do not depend on
                   each other. Repeatable; E2E_SPLIT_SPECS (comma-separated) applies when
                   this flag is not passed.
  -h, --help       Show this help message and exit 0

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
  bun run test:e2e:standard -- --parallel 2
  bun run test:e2e:standard -- --no-build --keep-db
  bun run test:e2e:standard -- e2e/standard.spec.ts
  bun run test:e2e:standard -- --no-db --no-migrate --no-build
`;

export interface StandardE2eCliOptions {
	noBuild: boolean;
	keepDb: boolean;
	noDb: boolean;
	noMigrate: boolean;
	parallel: number;
	split: string[];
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
 * Parses `--parallel <n>` as a positive safe integer (>= 1), throwing `PrerequisiteError` on
 * invalid values.
 */
export function parseParallel(raw: string | undefined, source = '--parallel'): number {
	const trimmed = raw?.trim();
	if (!trimmed) {
		throw new PrerequisiteError(`${source} requires a positive integer (>= 1).`);
	}
	if (!/^\d+$/.test(trimmed)) {
		throw new PrerequisiteError(
			`${source} must be a positive integer (>= 1), got ${JSON.stringify(trimmed)}.`
		);
	}
	const value = Number(trimmed);
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new PrerequisiteError(
			`${source} must be a positive integer (>= 1), got ${JSON.stringify(trimmed)}.`
		);
	}
	return value;
}

/** Reads comma-separated globs from `E2E_SPLIT_SPECS`. */
function splitFromEnv(raw: string | undefined): string[] {
	return (raw ?? '')
		.split(',')
		.map((glob) => glob.trim())
		.filter(Boolean);
}

/**
 * Playwright options the parallel runner sets itself for every group. A forwarded copy would override
 * them (no blob report, one shared output directory) or select different tests than `--list` reported.
 */
const PARALLEL_RESERVED_PLAYWRIGHT_OPTIONS = [
	'--shard',
	'--reporter',
	'--output',
	'--last-failed',
	'--test-list'
];

/**
 * Returns the forwarded Playwright options that cannot be combined with `--parallel`.
 */
export function findParallelConflictArgs(args: readonly string[]): string[] {
	return PARALLEL_RESERVED_PLAYWRIGHT_OPTIONS.filter((option) =>
		args.some((arg) => arg === option || arg.startsWith(`${option}=`))
	);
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
		parallel: 1,
		split: [],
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
		} else if (arg === '--parallel') {
			const next = argv[i + 1];
			if (!next || next === '--' || next.startsWith('-')) {
				throw new PrerequisiteError('--parallel requires a positive integer (>= 1).');
			}
			options.parallel = parseParallel(next, '--parallel');
			i += 1;
		} else if (arg.startsWith('--parallel=')) {
			options.parallel = parseParallel(arg.slice('--parallel='.length), '--parallel');
		} else if (arg === '--split' || arg.startsWith('--split=')) {
			const glob = arg === '--split' ? argv[i + 1] : arg.slice('--split='.length);
			if (!glob || glob === '--' || glob.startsWith('-')) {
				throw new PrerequisiteError('--split requires a glob of spec files.');
			}
			options.split.push(glob);
			if (arg === '--split') i += 1;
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
	config: StandardE2eConfig,
	options: {
		outputDir?: string;
		blobReportDir?: string;
		apiControlUrl?: string;
		apiControlToken?: string;
	} = {}
): Record<string, string> {
	const out = toStringEnv(baseEnv);
	delete out.PORT;
	delete out.E2E_MOCK_SCREENS;
	delete out.E2E_OUTPUT_DIR;
	delete out.E2E_BLOB_REPORT_DIR;
	delete out.E2E_API_CONTROL_URL;
	delete out.E2E_API_CONTROL_TOKEN;
	out.ARCHITECTURE_VARIANT = 'standard';
	out.AUTH_DATABASE_URL = config.authDatabaseUrl;
	out.MIGRATOR_DATABASE_URL = config.migratorDatabaseUrl;
	out.API_BASE_URL = config.apiBaseUrl;
	out.INTERNAL_API_JWT_SECRET = config.internalApiJwtSecret;
	out.STANDARD_E2E_REQUIRED = 'true';
	out.E2E_PORT = String(config.e2ePort);
	if (options.outputDir) {
		out.E2E_OUTPUT_DIR = options.outputDir;
	}
	if (options.blobReportDir) {
		out.E2E_BLOB_REPORT_DIR = options.blobReportDir;
	}
	if (options.apiControlUrl) {
		out.E2E_API_CONTROL_URL = options.apiControlUrl;
	}
	if (options.apiControlToken) {
		out.E2E_API_CONTROL_TOKEN = options.apiControlToken;
	}
	return out;
}

export interface ApiControlServer {
	url: string;
	close: () => Promise<void>;
}

/**
 * Starts a loopback-only HTTP control server allowing Playwright E2E fixtures (`api.stop()` /
 * `api.start()`) to stop and restart a single group's Rust API process without affecting sibling
 * parallel groups.
 */
export async function createApiControlServer(options: {
	token: string;
	onStop: () => Promise<void>;
	onStart: () => Promise<void>;
}): Promise<ApiControlServer> {
	let queue: Promise<void> = Promise.resolve();
	const runExclusive = (task: () => Promise<void>): Promise<void> => {
		const next = queue.then(task, task);
		queue = next.catch(() => {});
		return next;
	};

	const server: HttpServer = createHttpServer((req, res) => {
		const sendJson = (status: number, body: Record<string, string>) => {
			const payload = JSON.stringify(body);
			res.writeHead(status, {
				'Content-Type': 'application/json',
				'Content-Length': Buffer.byteLength(payload)
			});
			res.end(payload);
		};

		if (req.headers.authorization !== `Bearer ${options.token}`) {
			sendJson(401, { error: 'unauthorized' });
			return;
		}
		const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
		if (req.method !== 'POST' || (pathname !== '/stop' && pathname !== '/start')) {
			sendJson(404, { error: 'not_found' });
			return;
		}

		const action = pathname === '/stop' ? options.onStop : options.onStart;
		runExclusive(action)
			.then(() => {
				sendJson(200, { status: pathname === '/stop' ? 'stopped' : 'running' });
			})
			.catch((error: unknown) => {
				sendJson(500, { error: error instanceof Error ? error.message : String(error) });
			});
	});

	await new Promise<void>((resolvePromise, rejectPromise) => {
		server.once('error', rejectPromise);
		server.listen(0, '127.0.0.1', () => {
			server.off('error', rejectPromise);
			resolvePromise();
		});
	});

	const address = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${address.port}`,
		close: () =>
			new Promise<void>((resolvePromise) => {
				server.close(() => resolvePromise());
			})
	};
}

const PG_IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/i;
const PG_MAX_IDENTIFIER_LENGTH = 63;

function assertPgIdentifier(value: string, label: string): string {
	if (!PG_IDENTIFIER_RE.test(value) || value.length > PG_MAX_IDENTIFIER_LENGTH) {
		throw new PrerequisiteError(
			`Invalid PostgreSQL identifier for ${label}: ${JSON.stringify(value)}.`
		);
	}
	return value;
}

function quotePgIdentifier(value: string, label: string): string {
	return `"${assertPgIdentifier(value, label)}"`;
}

/**
 * Replaces the database name in a PostgreSQL connection URL while preserving credentials, host,
 * port, and query parameters.
 */
export function withDatabaseName(databaseUrl: string, dbName: string): string {
	const parsed = new URL(databaseUrl);
	parsed.pathname = `/${encodeURIComponent(dbName)}`;
	return parsed.toString();
}

/**
 * Reads the database name from a PostgreSQL connection URL (defaults to `app` if empty).
 */
export function parseDatabaseName(databaseUrl: string): string {
	const parsed = new URL(databaseUrl);
	const raw = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
	return raw || 'app';
}

/**
 * Reads the role/username from a PostgreSQL connection URL (defaults to `fallback` if empty).
 */
export function parseDatabaseRole(databaseUrl: string, fallback: string): string {
	const parsed = new URL(databaseUrl);
	const raw = decodeURIComponent(parsed.username);
	return raw || fallback;
}

/**
 * Builds a deterministic, collision-resistant PostgreSQL shard database name guaranteed to fit
 * within PostgreSQL's 63-byte identifier limit.
 */
export function makeShardDatabaseName(
	baseDbName: string,
	runToken: string,
	shardIndex: number
): string {
	if (!Number.isSafeInteger(shardIndex) || shardIndex < 1) {
		throw new PrerequisiteError(`Shard index must be >= 1, got ${shardIndex}.`);
	}
	const sanitizedBase =
		baseDbName
			.toLowerCase()
			.replace(/[^a-z0-9_]+/g, '_')
			.replace(/^_+|_+$/g, '') || 'app';
	const safeBase = /^[a-z_]/.test(sanitizedBase) ? sanitizedBase : `db_${sanitizedBase}`;
	const sanitizedToken = runToken.toLowerCase().replace(/[^a-z0-9_]+/g, '');
	if (!sanitizedToken) {
		throw new PrerequisiteError(`Shard run token must contain alphanumeric characters.`);
	}
	const suffix = `_e2e_${sanitizedToken}_${shardIndex}`;
	const maxBaseLen = PG_MAX_IDENTIFIER_LENGTH - suffix.length;
	if (maxBaseLen < 1) {
		throw new PrerequisiteError(
			`Shard database suffix "${suffix}" exceeds PostgreSQL's ${PG_MAX_IDENTIFIER_LENGTH}-character identifier limit.`
		);
	}
	return `${safeBase.slice(0, maxBaseLen)}${suffix}`;
}

/**
 * Emits the schema-isolation, least-privilege grants, default privileges, and per-database
 * `search_path` statements matching `docker/postgres/initdb.d/01-init.sql` for an isolated shard
 * database. Assumes `migratorRole`, `authRole`, and `appRole` already exist in the cluster.
 */
export function buildShardDatabaseInitStatements(params: {
	dbName: string;
	migratorRole: string;
	authRole: string;
	appRole: string;
}): string[] {
	const db = quotePgIdentifier(params.dbName, 'database name');
	const migrator = quotePgIdentifier(params.migratorRole, 'migrator role');
	const auth = quotePgIdentifier(params.authRole, 'auth role');
	const app = quotePgIdentifier(params.appRole, 'app role');
	return [
		'REVOKE CREATE ON SCHEMA public FROM PUBLIC',
		`CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION ${migrator}`,
		`CREATE SCHEMA IF NOT EXISTS app AUTHORIZATION ${migrator}`,
		'REVOKE ALL ON SCHEMA auth FROM PUBLIC',
		'REVOKE ALL ON SCHEMA app FROM PUBLIC',
		`GRANT CONNECT ON DATABASE ${db} TO ${auth}, ${app}`,
		`ALTER ROLE ${auth} IN DATABASE ${db} SET search_path = auth`,
		`ALTER ROLE ${app} IN DATABASE ${db} SET search_path = app`,
		`GRANT USAGE, CREATE ON SCHEMA auth TO ${auth}`,
		`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth TO ${auth}`,
		`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA auth TO ${auth}`,
		`ALTER DEFAULT PRIVILEGES FOR ROLE ${migrator} IN SCHEMA auth GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${auth}`,
		`ALTER DEFAULT PRIVILEGES FOR ROLE ${migrator} IN SCHEMA auth GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ${auth}`,
		`GRANT USAGE ON SCHEMA app TO ${app}`,
		`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA app TO ${app}`,
		`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA app TO ${app}`,
		`ALTER DEFAULT PRIVILEGES FOR ROLE ${migrator} IN SCHEMA app GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${app}`,
		`ALTER DEFAULT PRIVILEGES FOR ROLE ${migrator} IN SCHEMA app GRANT USAGE, SELECT ON SEQUENCES TO ${app}`
	];
}

async function provisionShardDatabase(params: {
	migratorDatabaseUrl: string;
	dbName: string;
	migratorRole: string;
	authRole: string;
	appRole: string;
	onCreated: () => void;
}): Promise<void> {
	const dbIdent = quotePgIdentifier(params.dbName, 'shard database name');
	const migratorIdent = quotePgIdentifier(params.migratorRole, 'migrator role');
	const adminClient = new Client({ connectionString: params.migratorDatabaseUrl });
	await adminClient.connect();
	try {
		await adminClient.query(`CREATE DATABASE ${dbIdent} OWNER ${migratorIdent}`);
		params.onCreated();
	} finally {
		await adminClient.end().catch(() => {});
	}

	const shardClient = new Client({
		connectionString: withDatabaseName(params.migratorDatabaseUrl, params.dbName)
	});
	await shardClient.connect();
	try {
		for (const statement of buildShardDatabaseInitStatements({
			dbName: params.dbName,
			migratorRole: params.migratorRole,
			authRole: params.authRole,
			appRole: params.appRole
		})) {
			await shardClient.query(statement);
		}
	} finally {
		await shardClient.end().catch(() => {});
	}
}

async function dropShardDatabases(
	migratorDatabaseUrl: string,
	dbNames: readonly string[]
): Promise<void> {
	if (dbNames.length === 0) return;
	const adminClient = new Client({ connectionString: migratorDatabaseUrl });
	try {
		await adminClient.connect();
		for (const dbName of dbNames) {
			try {
				const dbIdent = quotePgIdentifier(dbName, 'shard database name');
				await adminClient.query(`DROP DATABASE IF EXISTS ${dbIdent} WITH (FORCE)`);
			} catch (error) {
				console.error(
					`[test:e2e:standard] Warning: failed to drop temporary shard database ${dbName}: ${
						error instanceof Error ? error.message : String(error)
					}`
				);
			}
		}
	} catch (error) {
		console.error(
			`[test:e2e:standard] Warning: failed to connect to PostgreSQL to drop temporary shard databases: ${
				error instanceof Error ? error.message : String(error)
			}`
		);
	} finally {
		await adminClient.end().catch(() => {});
	}
}

/**
 * Allocates `count` distinct free API ports and `count` distinct free E2E web server ports,
 * avoiding any `reservedPorts` (such as `postgresPort`). Checks `baseApiPort` and `baseE2ePort`
 * first so occupied default/override ports still fail fast with exit code 2.
 */
export async function allocateParallelPorts(options: {
	count: number;
	baseApiPort: number;
	baseE2ePort: number;
	reservedPorts?: Iterable<number>;
	checkPort?: (port: number, opts?: { checkIpv6Loopback?: boolean }) => Promise<boolean>;
}): Promise<{ apiPorts: number[]; e2ePorts: number[] }> {
	const checkPort = options.checkPort ?? isPortAvailable;
	const used = new Set<number>(options.reservedPorts ?? []);

	if (options.baseApiPort === options.baseE2ePort) {
		throw new PrerequisiteError(
			`Rust API port (${options.baseApiPort}) and Playwright E2E port (${options.baseE2ePort}) must differ.`
		);
	}
	if (!(await checkPort(options.baseApiPort))) {
		throw new PrerequisiteError(
			`Port ${options.baseApiPort} is already in use (needed for the Rust API (127.0.0.1)). ` +
				`Stop the process listening on port ${options.baseApiPort} or override it with API_PORT=<port> (or PORT=<port>).`
		);
	}
	if (!(await checkPort(options.baseE2ePort, { checkIpv6Loopback: true }))) {
		throw new PrerequisiteError(
			`Port ${options.baseE2ePort} is already in use (needed for the Playwright web server (localhost)). ` +
				`Stop the process listening on port ${options.baseE2ePort} or override it with E2E_PORT=<port>.`
		);
	}

	const apiPorts: number[] = [options.baseApiPort];
	const e2ePorts: number[] = [options.baseE2ePort];
	used.add(options.baseApiPort);
	used.add(options.baseE2ePort);

	const allocateExtra = async (
		target: number[],
		startAfter: number,
		label: string,
		checkOpts?: { checkIpv6Loopback?: boolean }
	) => {
		let candidate = startAfter + 1;
		while (target.length < options.count) {
			if (candidate > 65535) {
				throw new PrerequisiteError(
					`Could not allocate ${options.count} free TCP ports for ${label} starting at ${startAfter}.`
				);
			}
			if (!used.has(candidate) && (await checkPort(candidate, checkOpts))) {
				used.add(candidate);
				target.push(candidate);
			}
			candidate += 1;
		}
	};

	await allocateExtra(apiPorts, options.baseApiPort, 'the Rust API (127.0.0.1)');
	await allocateExtra(e2ePorts, options.baseE2ePort, 'the Playwright web server (localhost)', {
		checkIpv6Loopback: true
	});

	return { apiPorts, e2ePorts };
}

/**
 * Uses the installed Playwright binary directly, so signals reach Playwright itself. Windows keeps
 * `bunx`, which runs Playwright on Node.js; starting `cli.js` with this script's own executable would
 * run it on Bun.
 */
export function resolvePlaywrightCommand(
	webDir: string,
	platform: NodeJS.Platform = process.platform
): string[] {
	const localBin = join(webDir, 'node_modules/.bin/playwright');
	if (platform !== 'win32' && existsSync(localBin)) {
		return [localBin];
	}
	return ['bunx', 'playwright'];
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

/**
 * Returns the Compose service names to manage for `repoRoot`.
 * - Template repository (`profiles: [standard]`): manages only `['postgres']` so `firestore-emulator`
 *   is never started alongside the Standard E2E suite.
 * - Derived Standard project (no `standard` profile): returns `[]`, meaning every service defined
 *   in `compose.yaml` (PostgreSQL plus any installed optional module local substitutes).
 */
export function resolveComposeTargetServices(repoRoot: string): string[] {
	return resolveComposeBaseArgs(repoRoot).includes('standard') ? ['postgres'] : [];
}

interface CargoMetadata {
	target_directory?: string;
	packages?: Array<{
		name?: string;
		default_run?: string | null;
		targets?: Array<{
			name?: string;
			kind?: string[];
		}>;
	}>;
}

/**
 * Parses `cargo metadata --no-deps --format-version 1` output and returns the path to the debug
 * binary of the Rust API. The output lists every package of the workspace, also those without one.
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
	const packages = metadata.packages ?? [];
	const binsOf = (pkg: (typeof packages)[number]) =>
		pkg.targets?.filter((t) => Array.isArray(t.kind) && t.kind.includes('bin')) ?? [];
	const pkg =
		packages.find((p) => p.default_run) ??
		packages.find((p) => binsOf(p).length > 0) ??
		packages[0];
	if (!pkg) {
		throw new Error('cargo metadata returned no packages for apps/api.');
	}
	const bins = binsOf(pkg);
	const binTarget =
		(pkg.default_run ? bins.find((t) => t.name === pkg.default_run) : undefined) ??
		bins.find((t) => t.name === pkg.name) ??
		bins[0];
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

export const DEFAULT_E2E_TIMES_RELATIVE_PATH = 'test-reports/e2e-times.json';

interface PlaywrightJsonResult {
	status?: string;
	duration?: number;
}

interface PlaywrightJsonTest {
	projectName?: string;
	/** `skipped` when `test.skip(condition)` or `test.fixme()` already applied while loading the file. */
	expectedStatus?: string;
	status?: string;
	results?: PlaywrightJsonResult[];
}

interface PlaywrightJsonSpec {
	title?: string;
	file?: string;
	tests?: PlaywrightJsonTest[];
}

interface PlaywrightJsonSuite {
	title?: string;
	file?: string;
	suites?: PlaywrightJsonSuite[];
	specs?: PlaywrightJsonSpec[];
}

interface PlaywrightJsonReport {
	suites?: PlaywrightJsonSuite[];
	errors?: Array<{ message?: string }>;
}

export interface PlaywrightTestInventory {
	testCounts: Map<string, number>;
	specFiles: Set<string>;
	total: number;
	unexecuted: string[];
}

export type VerifyParallelMergedReportResult =
	| { ok: true; total: number }
	| {
			ok: false;
			reason: string;
			missing?: string[];
			duplicates?: string[];
			unexpected?: string[];
			unexecuted?: string[];
	  };

function normalizeSpecFilePath(file: string | undefined): string {
	return (file ?? '').replace(/\\/g, '/');
}

function isValidDuration(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export interface ParallelSpecGroup {
	/** Spec files that run completely in this group. */
	specFiles: string[];
	/** `--test-list` lines for individual tests from split spec files. */
	tests: string[];
	estimatedWeight: number;
}

/**
 * Calls `visit` for every test in a Playwright JSON report (`playwright test --list --reporter=json`
 * or merged `test-reports/e2e.json`) with a key that is the same in both kinds of report.
 */
function forEachPlaywrightTest(
	report: unknown,
	visit: (entry: { key: string; specFile: string; test: PlaywrightJsonTest }) => void
): void {
	if (!report || typeof report !== 'object') {
		return;
	}

	const walkSuites = (
		suites: PlaywrightJsonSuite[] | undefined,
		inheritedFile: string,
		titlePath: string[]
	) => {
		if (!Array.isArray(suites)) return;
		for (const suite of suites) {
			const suiteFile = normalizeSpecFilePath(suite.file) || inheritedFile;
			const rawTitle = suite.title ?? '';
			const normalizedTitle = normalizeSpecFilePath(rawTitle);
			const nextTitlePath =
				rawTitle && rawTitle !== suite.file && normalizedTitle !== suiteFile
					? [...titlePath, rawTitle]
					: titlePath;

			if (Array.isArray(suite.specs)) {
				for (const spec of suite.specs) {
					const specFile = normalizeSpecFilePath(spec.file) || suiteFile;
					const specTitle = spec.title ?? '';
					const tests = Array.isArray(spec.tests) ? spec.tests : [];
					for (const test of tests) {
						const projectName = test.projectName ?? '';
						const key = JSON.stringify([specFile, projectName, ...nextTitlePath, specTitle]);
						visit({ key, specFile, test });
					}
				}
			}

			walkSuites(suite.suites, suiteFile, nextTitlePath);
		}
	};

	walkSuites((report as PlaywrightJsonReport).suites, '', []);
}

/**
 * Extracts per-test execution durations (ms) keyed by the same canonical key used by
 * `extractPlaywrightTestInventory`. Skipped results are ignored; non-skipped results are summed.
 * Failed tests are left out: a crash (0 ms) or a timeout does not tell how long the test takes.
 */
export function extractPlaywrightTestDurations(report: unknown): Record<string, number> {
	const durations: Record<string, number> = {};
	forEachPlaywrightTest(report, ({ key, test }) => {
		if (test.status === 'unexpected') return;
		const measured = (Array.isArray(test.results) ? test.results : [])
			.filter((result) => result.status !== 'skipped')
			.map((result) => result.duration)
			.filter(isValidDuration);
		if (measured.length > 0) {
			durations[key] = measured.reduce((sum, duration) => sum + duration, 0);
		}
	});
	return durations;
}

/**
 * Reads recorded E2E test durations from `timesPath`, returning `{}` when missing or invalid.
 */
export function readE2eTestTimes(timesPath: string): Record<string, number> {
	if (!existsSync(timesPath)) {
		return {};
	}
	try {
		const parsed = JSON.parse(readFileSync(timesPath, 'utf8')) as unknown;
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return {};
		}
		const times: Record<string, number> = {};
		for (const [key, value] of Object.entries(parsed)) {
			if (isValidDuration(value)) {
				times[key] = value;
			}
		}
		return times;
	} catch {
		return {};
	}
}

/**
 * Merges durations extracted from `report` onto existing timings at `timesPath` and writes a
 * sorted-key JSON file.
 */
export function writeE2eTestTimes(timesPath: string, report: unknown): void {
	const extracted = extractPlaywrightTestDurations(report);
	if (Object.keys(extracted).length === 0) {
		return;
	}
	const merged: Record<string, number> = {
		...readE2eTestTimes(timesPath),
		...extracted
	};
	const sorted: Record<string, number> = {};
	for (const key of Object.keys(merged).sort()) {
		sorted[key] = merged[key];
	}
	mkdirSync(dirname(timesPath), { recursive: true });
	writeFileSync(timesPath, `${JSON.stringify(sorted, null, 2)}\n`, 'utf8');
}

/**
 * Formats spec file paths (relative to Playwright `testDir`) and single tests for
 * `--test-list=<file>`.
 */
export function formatPlaywrightTestList(
	specFiles: readonly string[],
	tests: readonly string[] = []
): string {
	const lines = [...specFiles.map((file) => normalizeSpecFilePath(file)).filter(Boolean), ...tests];
	return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

/**
 * Whether a `--split` glob selects a spec file. Globs are relative to `e2e/`, and also match with the
 * `e2e/` prefix that the spec file arguments of Playwright have.
 */
export function matchesSplitGlob(specFile: string, glob: string): boolean {
	return matchesGlob(specFile, glob) || matchesGlob(`e2e/${specFile}`, glob);
}

/**
 * Returns one `--test-list` line per test in a spec file, or `undefined` when any line could
 * select another test: Playwright splits lines at `›`, trims parts, and matches title paths by
 * prefix.
 */
function formatSingleTests(keys: readonly string[]): string[] | undefined {
	const paths = keys.map((key) => JSON.parse(key) as string[]);
	const isExact = paths.every(([, , ...titles]) =>
		titles.every((title) => title !== '' && title === title.trim() && !/[›\r\n]/.test(title))
	);
	const seen = new Set(keys);
	const hasPrefix = paths.some((path) =>
		path.some((_, end) => end > 2 && seen.has(JSON.stringify(path.slice(0, end))))
	);
	if (!isExact || hasPrefix || seen.size !== keys.length) {
		return undefined;
	}
	return paths.map(([file, project, ...titles]) =>
		[...(project ? [`[${project}]`] : []), file, ...titles].join(' › ')
	);
}

/**
 * Distributes spec files across up to `groupCount` groups using longest-processing-time-first
 * (LPT) greedy balancing. Uses recorded durations when any test in `expectedReport` has a saved
 * time (scoring unmeasured tests as the average of known ones); otherwise balances by test count.
 * Tests that `--list` already reports as skipped weigh nothing. Spec files stay whole unless they
 * match one of the `split` globs and have unambiguous `--test-list` lines. Every returned group
 * is non-empty.
 */
export function planParallelSpecGroups(options: {
	expectedReport: unknown;
	groupCount: number;
	recordedTimes?: Readonly<Record<string, number>>;
	split?: readonly string[];
}): ParallelSpecGroup[] {
	const { expectedReport, groupCount, recordedTimes = {}, split = [] } = options;
	const testsByFile = new Map<string, Array<{ key: string; skipped: boolean }>>();
	forEachPlaywrightTest(expectedReport, ({ key, specFile, test }) => {
		if (!specFile) return;
		const tests = testsByFile.get(specFile) ?? [];
		tests.push({ key, skipped: test.expectedStatus === 'skipped' });
		testsByFile.set(specFile, tests);
	});

	if (testsByFile.size === 0 || groupCount <= 0) {
		return [];
	}

	const knownTimes = [...testsByFile.values()]
		.flat()
		.filter((t) => !t.skipped)
		.map((t) => recordedTimes[t.key])
		.filter(isValidDuration);
	// Without any recorded time every runnable test weighs 1, balancing groups by test count.
	const defaultWeight =
		knownTimes.length > 0
			? Math.max(knownTimes.reduce((sum, time) => sum + time, 0) / knownTimes.length, 1)
			: 1;
	const weightOf = (entry: { key: string; skipped: boolean }): number => {
		if (entry.skipped) return 0;
		const time = recordedTimes[entry.key];
		return isValidDuration(time) ? time : defaultWeight;
	};

	const units: Array<{ specFile?: string; test?: string; label: string; weight: number }> = [];
	for (const [specFile, tests] of testsByFile) {
		const shouldSplit = tests.length > 1 && split.some((glob) => matchesSplitGlob(specFile, glob));
		const lines = shouldSplit ? formatSingleTests(tests.map((t) => t.key)) : undefined;
		if (lines) {
			for (let i = 0; i < tests.length; i += 1) {
				units.push({ test: lines[i], label: lines[i], weight: weightOf(tests[i]) });
			}
		} else {
			units.push({
				specFile,
				label: specFile,
				weight: tests.reduce((sum, t) => sum + weightOf(t), 0)
			});
		}
	}

	units.sort((a, b) => b.weight - a.weight || a.label.localeCompare(b.label));

	const effectiveGroups = Math.min(groupCount, units.length);
	const groups: ParallelSpecGroup[] = Array.from({ length: effectiveGroups }, () => ({
		specFiles: [],
		tests: [],
		estimatedWeight: 0
	}));

	for (const unit of units) {
		// Equal weights go to the group with fewer items so weight-0 units still fill empty groups.
		const target = groups.reduce((best, group) => {
			const groupSize = group.specFiles.length + group.tests.length;
			const bestSize = best.specFiles.length + best.tests.length;
			return group.estimatedWeight < best.estimatedWeight ||
				(group.estimatedWeight === best.estimatedWeight && groupSize < bestSize)
				? group
				: best;
		});
		if (unit.specFile !== undefined) {
			target.specFiles.push(unit.specFile);
		} else if (unit.test !== undefined) {
			target.tests.push(unit.test);
		}
		target.estimatedWeight += unit.weight;
	}

	return groups;
}

/**
 * Extracts a canonical test inventory from a Playwright JSON report (compatible with both
 * `playwright test --list --reporter=json` and merged `test-reports/e2e.json`).
 */
export function extractPlaywrightTestInventory(report: unknown): PlaywrightTestInventory {
	const testCounts = new Map<string, number>();
	const specFiles = new Set<string>();
	const unexecuted: string[] = [];
	let total = 0;

	forEachPlaywrightTest(report, ({ key, specFile, test }) => {
		if (specFile) {
			specFiles.add(specFile);
		}
		total += 1;
		testCounts.set(key, (testCounts.get(key) ?? 0) + 1);
		if (!Array.isArray(test.results) || test.results.length === 0) {
			unexecuted.push(key);
		}
	});
	return { testCounts, specFiles, total, unexecuted };
}

function formatKeySample(keys: readonly string[], limit = 5): string {
	const sample = keys.slice(0, limit).join(', ');
	return keys.length > limit ? `${sample} (+${keys.length - limit} more)` : sample;
}

/**
 * Compares a merged Playwright JSON report against the expected `playwright test --list`
 * inventory to guarantee every expected test ran exactly once (no drops, duplicates, unexpected
 * entries, or unexecuted entries).
 */
export function verifyParallelMergedReport(options: {
	expectedReport: unknown;
	mergedReportPath: string;
}): VerifyParallelMergedReportResult {
	const { expectedReport, mergedReportPath } = options;
	if (!existsSync(mergedReportPath)) {
		return {
			ok: false,
			reason: `Merged Playwright JSON report was not written at ${mergedReportPath}.`
		};
	}
	let parsedActual: unknown;
	try {
		parsedActual = JSON.parse(readFileSync(mergedReportPath, 'utf8'));
	} catch (error) {
		return {
			ok: false,
			reason:
				`Failed to parse merged Playwright JSON report at ${mergedReportPath}: ` +
				(error instanceof Error ? error.message : String(error))
		};
	}

	const expected = extractPlaywrightTestInventory(expectedReport);
	if (expected.total === 0) {
		return {
			ok: false,
			reason: 'Expected Playwright test inventory is empty; cannot verify merged report.'
		};
	}
	const actual = extractPlaywrightTestInventory(parsedActual);
	const missing: string[] = [];
	const duplicates: string[] = [];
	const unexpected: string[] = [];

	for (const [key, expectedCount] of expected.testCounts.entries()) {
		const actualCount = actual.testCounts.get(key) ?? 0;
		if (actualCount < expectedCount) {
			missing.push(key);
		} else if (actualCount > expectedCount) {
			duplicates.push(key);
		}
	}
	for (const key of actual.testCounts.keys()) {
		if (!expected.testCounts.has(key)) {
			unexpected.push(key);
		}
	}

	if (
		missing.length > 0 ||
		duplicates.length > 0 ||
		unexpected.length > 0 ||
		actual.unexecuted.length > 0
	) {
		const problems: string[] = [];
		if (missing.length > 0) {
			problems.push(`missing ${missing.length} test(s): ${formatKeySample(missing)}`);
		}
		if (duplicates.length > 0) {
			problems.push(`duplicate ${duplicates.length} test(s): ${formatKeySample(duplicates)}`);
		}
		if (unexpected.length > 0) {
			problems.push(`unexpected ${unexpected.length} test(s): ${formatKeySample(unexpected)}`);
		}
		if (actual.unexecuted.length > 0) {
			problems.push(
				`unexecuted ${actual.unexecuted.length} test(s): ${formatKeySample(actual.unexecuted)}`
			);
		}
		return {
			ok: false,
			reason: `Parallel report verification failed (${problems.join('; ')}).`,
			missing,
			duplicates,
			unexpected,
			unexecuted: actual.unexecuted
		};
	}

	return { ok: true, total: actual.total };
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

async function stopChildProcess(
	child: ChildProcess,
	timeoutMs: number,
	signal: NodeJS.Signals = 'SIGTERM'
): Promise<void> {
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
			child.kill(signal);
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

function dumpApiLogFile(logPath: string, label?: string): void {
	if (!existsSync(logPath)) return;
	const content = readFileSync(logPath, 'utf8').trim();
	if (!content) return;
	const title = label ? `Rust API logs (${label})` : 'Rust API logs';
	const inGithubActions = process.env.GITHUB_ACTIONS === 'true';
	if (inGithubActions) {
		console.error(`::group::${title}`);
		console.error(content);
		console.error('::endgroup::');
	} else {
		console.error(`\n--- ${title} ---`);
		console.error(content);
		console.error(`--- End ${title} ---\n`);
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
	const e2eTimesPath = join(webDir, DEFAULT_E2E_TIMES_RELATIVE_PATH);
	const baseEnv = overrides.env ?? process.env;

	// 1. Prerequisites & configuration
	assertStandardScaffoldExists(repoRoot);
	const config = resolveStandardE2eConfig({ repoRoot, env: baseEnv });
	const conflictArgs = options.parallel > 1 ? findParallelConflictArgs(options.playwrightArgs) : [];
	if (conflictArgs.length > 0) {
		throw new PrerequisiteError(
			`--parallel cannot be combined with ${conflictArgs.join(', ')}; ` +
				'remove it from the forwarded Playwright arguments or run without --parallel.'
		);
	}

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
	const playwrightCmd = resolvePlaywrightCommand(webDir);

	let activeForegroundChild: ChildProcess | null = null;
	// Playwright processes (serial run or shards), tracked apart from other steps for `onSignal`.
	const activePlaywrightProcs = new Set<ChildProcess>();
	const apiProcs = new Set<ChildProcess>();
	const apiControlServers: ApiControlServer[] = [];
	const apiLogEntries: Array<{ label?: string; path: string }> = [];
	const createdShardDbs: string[] = [];
	let parallelTmpDir: string | null = null;
	let startedDb = false;
	const startedServices: string[] = [];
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

	const runCaptured = (
		cmd: string[],
		cwd: string,
		env: Record<string, string>
	): Promise<{
		code: number | null;
		signal: NodeJS.Signals | null;
		stdout: string;
		stderr: string;
	}> =>
		new Promise((resolvePromise, rejectPromise) => {
			const stdoutChunks: Buffer[] = [];
			const stderrChunks: Buffer[] = [];
			const child = spawn(cmd[0], cmd.slice(1), {
				cwd,
				env,
				stdio: ['ignore', 'pipe', 'pipe']
			});
			activeForegroundChild = child;
			child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
			child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
			child.once('error', (error) => {
				if (activeForegroundChild === child) activeForegroundChild = null;
				rejectPromise(error);
			});
			// `close`, not `exit`: the pipes can still hold output when the process exits.
			child.once('close', (code, signal) => {
				if (activeForegroundChild === child) activeForegroundChild = null;
				resolvePromise({
					code,
					signal,
					stdout: Buffer.concat(stdoutChunks).toString('utf8'),
					stderr: Buffer.concat(stderrChunks).toString('utf8')
				});
			});
		});

	const runPlaywright = (
		args: string[],
		env: Record<string, string>
	): Promise<{ code: number | null; signal: NodeJS.Signals | null }> =>
		new Promise((resolvePromise, rejectPromise) => {
			const child = spawn(playwrightCmd[0], [...playwrightCmd.slice(1), ...args], {
				cwd: webDir,
				env,
				stdio: 'inherit'
			});
			activePlaywrightProcs.add(child);
			child.once('error', (error) => {
				activePlaywrightProcs.delete(child);
				rejectPromise(error);
			});
			child.once('exit', (code, signal) => {
				activePlaywrightProcs.delete(child);
				resolvePromise({ code, signal });
			});
		});

	const createApiController = (
		apiBinPath: string,
		shardConfig: StandardE2eConfig,
		logPath: string,
		label?: string
	) => {
		let currentProc: ChildProcess | null = null;
		let logRegistered = false;

		const stop = async () => {
			if (!currentProc) return;
			const proc = currentProc;
			currentProc = null;
			apiProcs.delete(proc);
			await stopChildProcess(proc, API_SHUTDOWN_TIMEOUT_MS);
		};

		const start = async () => {
			if (currentProc && currentProc.exitCode === null) {
				return;
			}
			const logFd = openSync(logPath, logRegistered ? 'a' : 'w');
			let apiExitStatus: string | null = null;
			let proc: ChildProcess;
			console.log(
				`[test:e2e:standard] Starting Rust API${label ? ` (${label})` : ''} on ${shardConfig.apiBaseUrl}...`
			);
			try {
				proc = spawn(apiBinPath, [], {
					cwd: apiDir,
					env: buildApiEnv(baseEnv, shardConfig),
					stdio: ['ignore', logFd, logFd]
				});
			} finally {
				closeSync(logFd);
			}
			if (!logRegistered) {
				apiLogEntries.push({ label, path: logPath });
				logRegistered = true;
			}
			currentProc = proc;
			apiProcs.add(proc);
			proc.once('error', (error) => {
				apiExitStatus = `spawn error: ${error.message}`;
				if (currentProc === proc) currentProc = null;
				apiProcs.delete(proc);
			});
			proc.once('exit', (code, signal) => {
				apiExitStatus = signal ? `signal ${signal}` : `code ${code}`;
				if (currentProc === proc) currentProc = null;
				apiProcs.delete(proc);
			});

			await waitForApiHealth({
				url: `${shardConfig.apiBaseUrl}/healthz`,
				getExitStatus: () => apiExitStatus,
				isAborted: () => receivedSignal !== null
			});
			console.log(
				`[test:e2e:standard] Rust API${label ? ` (${label})` : ''} healthy at ${shardConfig.apiBaseUrl}/healthz.`
			);
		};

		return { start, stop };
	};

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
		// Playwright stops the web server it started on SIGINT only; SIGTERM would leave `bun ./build`
		// running on the E2E port.
		for (const child of activePlaywrightProcs) {
			if (child.exitCode === null) {
				try {
					child.kill('SIGINT');
				} catch {
					// Already exited
				}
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
		await Promise.all(
			[...activePlaywrightProcs].map((child) => stopChildProcess(child, 5_000, 'SIGINT'))
		);
		activePlaywrightProcs.clear();
		await Promise.all(apiControlServers.map((server) => server.close()));
		apiControlServers.length = 0;
		await Promise.all([...apiProcs].map((proc) => stopChildProcess(proc, API_SHUTDOWN_TIMEOUT_MS)));
		apiProcs.clear();

		if (runFailed) {
			for (const entry of apiLogEntries) {
				dumpApiLogFile(entry.path, entry.label);
			}
		}
		for (const entry of apiLogEntries) {
			rmSync(entry.path, { force: true });
		}
		apiLogEntries.length = 0;

		if (createdShardDbs.length > 0) {
			console.log(
				`[test:e2e:standard] Dropping ${createdShardDbs.length} temporary shard database(s)...`
			);
			await dropShardDatabases(config.migratorDatabaseUrl, createdShardDbs);
			createdShardDbs.length = 0;
		}
		if (parallelTmpDir) {
			rmSync(parallelTmpDir, { recursive: true, force: true });
			parallelTmpDir = null;
		}
		if (startedDb && !options.keepDb) {
			const toStop = startedServices.length > 0 ? startedServices : ['postgres'];
			console.log(
				`[test:e2e:standard] Stopping Docker Compose service(s): ${toStop.join(', ')}...`
			);
			spawnSync(composeBaseArgs[0], [...composeBaseArgs.slice(1), 'stop', ...toStop], {
				cwd: repoRoot,
				env: composeEnv,
				stdio: 'inherit'
			});
		}
	};

	const runSerialExecution = async (apiBinPath: string): Promise<number> => {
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

		const apiLogPath = join(tmpdir(), `standard-e2e-api-${process.pid}-${Date.now()}.log`);
		const apiController = createApiController(apiBinPath, config, apiLogPath);
		await apiController.start();
		const controlToken = randomBytes(16).toString('hex');
		const controlServer = await createApiControlServer({
			token: controlToken,
			onStop: apiController.stop,
			onStart: apiController.start
		});
		apiControlServers.push(controlServer);

		// Delete stale E2E JSON report before running Playwright
		rmSync(e2eReportPath, { force: true });

		console.log(
			`[test:e2e:standard] Running Playwright E2E suite (web http://localhost:${config.e2ePort}, api ${config.apiBaseUrl})...`
		);
		const pwRes = await runPlaywright(
			['test', ...options.playwrightArgs],
			buildPlaywrightEnv(baseEnv, config, {
				apiControlUrl: controlServer.url,
				apiControlToken: controlToken
			})
		);

		if (receivedSignal) {
			runFailed = true;
			return receivedSignal === 'SIGINT' ? 130 : 143;
		}
		if (pwRes.code !== 0) {
			runFailed = true;
			return pwRes.code ?? 1;
		}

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
	};

	try {
		// 2. Start PostgreSQL (and module substitute services in derived projects) via Docker Compose unless --no-db
		if (!options.noDb) {
			const configuredTargets = resolveComposeTargetServices(repoRoot);
			let targetServices = configuredTargets;
			if (targetServices.length === 0) {
				const cfgResult = spawnSync(
					composeBaseArgs[0],
					[...composeBaseArgs.slice(1), 'config', '--services'],
					{
						cwd: repoRoot,
						env: composeEnv,
						encoding: 'utf8',
						stdio: ['ignore', 'pipe', 'pipe']
					}
				);
				targetServices =
					cfgResult.status === 0
						? cfgResult.stdout
								.split(/\r?\n/)
								.map((line) => line.trim())
								.filter(Boolean)
						: ['postgres'];
				if (targetServices.length === 0) {
					targetServices = ['postgres'];
				}
			}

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
			const servicesToStart = targetServices.filter((svc) => !runningServices.includes(svc));
			if (!servicesToStart.includes('postgres')) {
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
			}
			if (servicesToStart.length > 0) {
				startedDb = true;
				startedServices.push(...servicesToStart);
			}
			const upRes = await runStep(
				[...composeBaseArgs, 'up', '-d', '--wait', ...targetServices],
				repoRoot,
				composeEnv
			);
			if (upRes.code !== 0) {
				runFailed = true;
				throw new Error(
					`Failed to start Compose services with "${[...composeBaseArgs, 'up', '-d', '--wait', ...targetServices].join(' ')}" (exit ${upRes.code ?? upRes.signal}).`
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

		// 4. Build Rust API once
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

		// 5. Build the SvelteKit web app once unless --no-build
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

		if (options.parallel === 1) {
			if (options.split.length > 0) {
				console.warn('[test:e2e:standard] Warning: --split has no effect without --parallel <n>.');
			}
			return await runSerialExecution(apiBinPath);
		}

		// 6. Parallel mode: delete the stale E2E JSON report first, so no failure below can leave one that
		// looks complete, then discover the expected tests via `playwright test --list --reporter=json`.
		// The list goes to a file because spec and config modules may print to stdout while loading.
		rmSync(e2eReportPath, { force: true });
		parallelTmpDir = mkdtempSync(join(tmpdir(), 'standard-e2e-parallel-'));
		const listReportPath = join(parallelTmpDir, 'list.json');
		console.log('[test:e2e:standard] Listing Playwright tests for parallel verification...');
		const listRes = await runCaptured(
			[...playwrightCmd, 'test', '--list', '--reporter=json', ...options.playwrightArgs],
			webDir,
			{ ...buildPlaywrightEnv(baseEnv, config), PLAYWRIGHT_JSON_OUTPUT_NAME: listReportPath }
		);
		if (receivedSignal) {
			runFailed = true;
			return receivedSignal === 'SIGINT' ? 130 : 143;
		}
		let expectedReport: PlaywrightJsonReport | undefined;
		try {
			expectedReport = JSON.parse(readFileSync(listReportPath, 'utf8')) as PlaywrightJsonReport;
		} catch {
			// Playwright failed before writing the list; its output is printed below.
		}
		const listErrors = (expectedReport?.errors ?? []).map(
			(entry) => entry.message ?? 'unknown error'
		);
		if (listRes.code !== 0 || !expectedReport || listErrors.length > 0) {
			runFailed = true;
			const details = listErrors.length > 0 ? listErrors : [listRes.stdout, listRes.stderr];
			for (const detail of details) {
				if (detail.trim()) console.error(detail.trim());
			}
			throw new Error(
				`Playwright --list failed (exit ${listRes.code ?? listRes.signal}); cannot plan parallel shards.`
			);
		}
		const expectedInventory = extractPlaywrightTestInventory(expectedReport);
		if (expectedInventory.total === 0 || expectedInventory.specFiles.size === 0) {
			runFailed = true;
			throw new Error('Playwright --list found 0 tests; check any forwarded filter arguments.');
		}

		const recordedTimes = readE2eTestTimes(e2eTimesPath);
		const split = options.split.length > 0 ? options.split : splitFromEnv(baseEnv.E2E_SPLIT_SPECS);
		const plannedGroups = planParallelSpecGroups({
			expectedReport,
			groupCount: options.parallel,
			recordedTimes,
			split
		});
		for (const glob of options.split) {
			if (![...expectedInventory.specFiles].some((file) => matchesSplitGlob(file, glob))) {
				console.warn(
					`[test:e2e:standard] Warning: --split ${glob} matches no spec file of this run.`
				);
			}
		}
		const effectiveParallel = plannedGroups.length;
		if (effectiveParallel < options.parallel) {
			// Every group has exactly one entry here, so the number of groups is the number of entries.
			console.log(
				`[test:e2e:standard] Capping parallel groups from ${options.parallel} to ${effectiveParallel} (${effectiveParallel} spec file(s) or split test(s) to distribute).`
			);
		}
		if (effectiveParallel <= 1) {
			console.log(
				'[test:e2e:standard] Only 1 spec file (or test) matched; running serially in a single group.'
			);
			return await runSerialExecution(apiBinPath);
		}

		// 7. Allocate distinct ports & temporary workspace for every group
		const { apiPorts, e2ePorts } = await allocateParallelPorts({
			count: effectiveParallel,
			baseApiPort: config.apiPort,
			baseE2ePort: config.e2ePort,
			reservedPorts: [config.postgresPort]
		});

		const blobsRoot = join(parallelTmpDir, 'blobs');
		const logsRoot = join(parallelTmpDir, 'logs');
		const testListsRoot = join(parallelTmpDir, 'test-lists');
		// Traces and error contexts stay in the serial run's output directory after exit. Merging extracts
		// attachments into `mergedBlobDir`, and the merged e2e.json refers to them by path.
		const resultsRoot = join(webDir, '.svelte-kit/test-results');
		const mergedBlobDir = join(resultsRoot, 'merged');
		rmSync(resultsRoot, { recursive: true, force: true });
		mkdirSync(mergedBlobDir, { recursive: true });
		mkdirSync(logsRoot, { recursive: true });
		mkdirSync(testListsRoot, { recursive: true });

		const baseDbName = parseDatabaseName(config.migratorDatabaseUrl);
		const migratorRole = parseDatabaseRole(config.migratorDatabaseUrl, 'migrator');
		const authRole = parseDatabaseRole(config.authDatabaseUrl, 'auth_user');
		const appRole = parseDatabaseRole(config.appDatabaseUrl, 'app_user');
		const runToken = `${process.pid}_${Date.now().toString(36)}`;

		interface ShardPlan {
			index: number;
			label: string;
			dbName: string;
			config: StandardE2eConfig;
			outputDir: string;
			blobDir: string;
			testListPath: string;
			logPath: string;
		}

		const shards: ShardPlan[] = [];
		for (let i = 1; i <= effectiveParallel; i += 1) {
			const group = plannedGroups[i - 1];
			const dbName = makeShardDatabaseName(baseDbName, runToken, i);
			const outputDir = join(resultsRoot, `shard-${i}`);
			const blobDir = join(blobsRoot, `shard-${i}`);
			const testListPath = join(testListsRoot, `group-${i}.txt`);
			mkdirSync(outputDir, { recursive: true });
			mkdirSync(blobDir, { recursive: true });
			writeFileSync(testListPath, formatPlaywrightTestList(group.specFiles, group.tests), 'utf8');
			shards.push({
				index: i,
				label: `group ${i}/${effectiveParallel}`,
				dbName,
				config: {
					...config,
					apiPort: apiPorts[i - 1],
					e2ePort: e2ePorts[i - 1],
					apiBaseUrl: `http://127.0.0.1:${apiPorts[i - 1]}`,
					authDatabaseUrl: withDatabaseName(config.authDatabaseUrl, dbName),
					migratorDatabaseUrl: withDatabaseName(config.migratorDatabaseUrl, dbName),
					appDatabaseUrl: withDatabaseName(config.appDatabaseUrl, dbName)
				},
				outputDir,
				blobDir,
				testListPath,
				logPath: join(logsRoot, `api-shard-${i}.log`)
			});
		}

		// 8. Provision and migrate isolated databases for every shard
		console.log(
			`[test:e2e:standard] Provisioning ${effectiveParallel} isolated PostgreSQL shard database(s)...`
		);
		for (const shard of shards) {
			await provisionShardDatabase({
				migratorDatabaseUrl: config.migratorDatabaseUrl,
				dbName: shard.dbName,
				migratorRole,
				authRole,
				appRole,
				onCreated: () => {
					createdShardDbs.push(shard.dbName);
				}
			});
		}

		console.log(
			`[test:e2e:standard] Running Rust API migrations on ${effectiveParallel} shard database(s)...`
		);
		const migrateResults = await Promise.all(
			shards.map((shard) =>
				runCaptured([apiBinPath, '--migrate-only'], apiDir, {
					...toStringEnv(baseEnv),
					DATABASE_URL: shard.config.migratorDatabaseUrl
				})
			)
		);
		const failedMigrationIdx = migrateResults.findIndex((res) => res.code !== 0);
		if (failedMigrationIdx >= 0) {
			runFailed = true;
			const failedRes = migrateResults[failedMigrationIdx];
			// The API logs the reason to stdout; a panic goes to stderr.
			for (const output of [failedRes.stdout, failedRes.stderr]) {
				if (output.trim()) console.error(output.trim());
			}
			throw new Error(
				`Rust API migrations failed for ${shards[failedMigrationIdx].label} (exit ${
					failedRes.code ?? failedRes.signal
				}).`
			);
		}

		// 9. Start isolated Rust API processes and control servers for all groups
		const shardControls = await Promise.all(
			shards.map(async (shard) => {
				const controller = createApiController(
					apiBinPath,
					shard.config,
					shard.logPath,
					shard.label
				);
				await controller.start();
				const token = randomBytes(16).toString('hex');
				const server = await createApiControlServer({
					token,
					onStop: controller.stop,
					onStart: controller.start
				});
				apiControlServers.push(server);
				return { shard, server, token };
			})
		);

		// 10. Run every group in parallel
		const hasRecordedTimes = [...expectedInventory.testCounts.keys()].some((key) =>
			Object.hasOwn(recordedTimes, key)
		);
		console.log(
			`[test:e2e:standard] Running ${effectiveParallel} parallel Playwright group(s) (${
				hasRecordedTimes ? 'time-balanced from e2e-times.json' : 'balanced by test count'
			}) for ${expectedInventory.total} test(s)...`
		);
		const shardResults = await Promise.all(
			shardControls.map(async ({ shard, server, token }) => ({
				shard,
				...(await runPlaywright(
					['test', `--test-list=${shard.testListPath}`, ...options.playwrightArgs],
					buildPlaywrightEnv(baseEnv, shard.config, {
						outputDir: shard.outputDir,
						blobReportDir: shard.blobDir,
						apiControlUrl: server.url,
						apiControlToken: token
					})
				))
			}))
		);

		if (receivedSignal) {
			runFailed = true;
			rmSync(e2eReportPath, { force: true });
			return receivedSignal === 'SIGINT' ? 130 : 143;
		}

		// 11. Ensure every shard produced a blob report and none crashed via signal
		for (const res of shardResults) {
			if (res.signal) {
				runFailed = true;
				rmSync(e2eReportPath, { force: true });
				console.error(
					`[test:e2e:standard] Error: ${res.shard.label} terminated by signal ${res.signal}.`
				);
				return 1;
			}
			const blobFiles = readdirSync(res.shard.blobDir).filter((file) => file.endsWith('.zip'));
			if (blobFiles.length === 0) {
				runFailed = true;
				rmSync(e2eReportPath, { force: true });
				console.error(
					`[test:e2e:standard] Error: ${res.shard.label} did not produce a blob report (exit ${res.code}).`
				);
				return res.code && res.code !== 0 ? res.code : 1;
			}
			for (const file of blobFiles) {
				copyFileSync(
					join(res.shard.blobDir, file),
					join(mergedBlobDir, `shard-${res.shard.index}-${file}`)
				);
			}
		}

		// 12. Merge blob reports into test-reports/e2e.json without invoking playwright.config.ts webServer
		console.log('[test:e2e:standard] Merging Playwright blob reports...');
		const mergeEnv = buildPlaywrightEnv(baseEnv, config);
		mergeEnv.PLAYWRIGHT_JSON_OUTPUT_NAME = e2eReportPath;
		const mergeReporter = mergeEnv.CI ? 'github,list,json' : 'list,json';
		const mergeRes = await runStep(
			[...playwrightCmd, 'merge-reports', `--reporter=${mergeReporter}`, mergedBlobDir],
			webDir,
			mergeEnv
		);
		for (const file of readdirSync(mergedBlobDir)) {
			if (file.endsWith('.zip')) rmSync(join(mergedBlobDir, file), { force: true });
		}
		if (mergeRes.code !== 0 || receivedSignal) {
			runFailed = true;
			rmSync(e2eReportPath, { force: true });
			throw new Error(
				`playwright merge-reports failed (exit ${mergeRes.code ?? mergeRes.signal}).`
			);
		}

		// 13. Verify no test was dropped, duplicated, unexpected, or unexecuted
		const parallelVerification = verifyParallelMergedReport({
			expectedReport,
			mergedReportPath: e2eReportPath
		});
		if (!parallelVerification.ok) {
			runFailed = true;
			rmSync(e2eReportPath, { force: true });
			console.error(`[test:e2e:standard] Error: ${parallelVerification.reason}`);
			return 1;
		}

		try {
			const mergedReport = JSON.parse(readFileSync(e2eReportPath, 'utf8')) as unknown;
			writeE2eTestTimes(e2eTimesPath, mergedReport);
		} catch (error) {
			console.warn(
				`[test:e2e:standard] Warning: failed to update ${DEFAULT_E2E_TIMES_RELATIVE_PATH}: ${
					error instanceof Error ? error.message : String(error)
				}`
			);
		}

		const failedShard = shardResults.find((res) => res.code !== 0);
		if (failedShard) {
			runFailed = true;
			console.error(
				`[test:e2e:standard] One or more parallel shards failed (first: ${failedShard.shard.label}, exit ${failedShard.code}).`
			);
			return failedShard.code ?? 1;
		}

		// 14. Verify e2e/standard.spec.ts actually executed at least one test
		const verification = verifyStandardSuiteReport(e2eReportPath);
		if (!verification.ok) {
			runFailed = true;
			console.error(`[test:e2e:standard] Error: ${verification.reason}`);
			return EXIT_STANDARD_SUITE_NOT_RUN;
		}
		console.log(
			`[test:e2e:standard] Verified all ${parallelVerification.total} test(s) across ${effectiveParallel} parallel group(s); e2e/standard.spec.ts executed ${verification.counts.executed} test(s).`
		);
		return EXIT_OK;
	} catch (error) {
		runFailed = true;
		if (receivedSignal) {
			rmSync(e2eReportPath, { force: true });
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
