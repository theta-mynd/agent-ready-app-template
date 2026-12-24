import type { ServerConfig } from '../env.js';
import type { AuthSessionStore } from '../types.js';

export const DEFAULT_AUTH_DB_CONNECTION_TIMEOUT_MS = 10_000;
export const DEFAULT_AUTH_DB_STATEMENT_TIMEOUT_MS = 5_000;
export const DEFAULT_AUTH_DB_QUERY_TIMEOUT_MS = 8_000;

export interface AuthDbPoolOptions {
	connectionTimeoutMillis?: number;
	statementTimeoutMs?: number;
	queryTimeoutMs?: number;
}

function resolvePositiveTimeoutMs(
	name: string,
	value: number | undefined,
	fallback: number
): number {
	const raw = value ?? fallback;
	const normalized = Math.floor(raw);
	if (!Number.isFinite(raw) || normalized <= 0) {
		throw new RangeError(`${name} must be a finite positive integer in milliseconds (got ${raw}).`);
	}
	return normalized;
}

/**
 * Creates the Better Auth PostgreSQL connection pool (`auth` schema) used in
 * Standard architecture across clouds (Cloud SQL / Aurora / Azure PostgreSQL).
 *
 * Business-domain CRUD never uses this pool — it goes exclusively through the
 * internal Rust Connect RPC API (`api-client.ts`).
 */
export async function createStandardAuthSessionStore(
	config: ServerConfig,
	options: AuthDbPoolOptions = {}
): Promise<AuthSessionStore> {
	if (!config.authDatabaseConfigured) {
		throw new Error('AUTH_DATABASE_URL must be configured when ARCHITECTURE_VARIANT=standard.');
	}

	const connectionTimeoutMillis = resolvePositiveTimeoutMs(
		'connectionTimeoutMillis',
		options.connectionTimeoutMillis,
		DEFAULT_AUTH_DB_CONNECTION_TIMEOUT_MS
	);
	const statementTimeoutMs = resolvePositiveTimeoutMs(
		'statementTimeoutMs',
		options.statementTimeoutMs,
		DEFAULT_AUTH_DB_STATEMENT_TIMEOUT_MS
	);
	const queryTimeoutMs = resolvePositiveTimeoutMs(
		'queryTimeoutMs',
		options.queryTimeoutMs,
		DEFAULT_AUTH_DB_QUERY_TIMEOUT_MS
	);

	const { Pool: PgPool } = await import('pg');
	const pool = new PgPool({
		connectionString: config.authDatabaseUrl,
		max: 5,
		options: '-c search_path=auth',
		connectionTimeoutMillis,
		statement_timeout: statementTimeoutMs,
		query_timeout: queryTimeoutMs
	});
	pool.on('error', (err: Error & { code?: string }) => {
		const code = typeof err.code === 'string' && err.code ? ` (${err.code})` : '';
		console.error(`[auth] idle PostgreSQL pool client error${code}: ${err.message}`);
	});

	return {
		authMode: 'postgres-db',
		database: pool,
		cookieCacheEnabled: false,
		close: async () => {
			await pool.end().catch(() => {});
		}
	};
}
