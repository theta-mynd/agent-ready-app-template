import type { ServerConfig } from '../env.js';
import type { AuthSessionStore } from '../types.js';

export const DEFAULT_AUTH_DB_CONNECTION_TIMEOUT_MS = 10_000;
export const DEFAULT_AUTH_DB_STATEMENT_TIMEOUT_MS = 5_000;
export const DEFAULT_AUTH_DB_QUERY_TIMEOUT_MS = 8_000;

/** pg sets no error code when `query_timeout` expires, so the message is the only way to recognize it. */
const PG_QUERY_TIMEOUT_MESSAGE = 'Query read timeout';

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

	const { Client: PgClient, Pool: PgPool } = await import('pg');

	// When `query_timeout` expires, pg rejects the query but leaves it running on the connection. Kysely
	// (Better Auth's driver) then releases that client without an error, so the pool would keep handing
	// out the stalled connection and every later query would time out too. Closing the client makes the
	// pool drop it and open a new connection.
	class AuthDbClient extends PgClient {
		// biome-ignore lint/suspicious/noExplicitAny: forwards every pg `query` overload unchanged.
		override query(...args: any[]): any {
			const result = Reflect.apply(super.query, this, args);
			if (!(result instanceof Promise)) return result;
			return result.catch((err: unknown) => {
				if (err instanceof Error && err.message === PG_QUERY_TIMEOUT_MESSAGE) {
					void this.end();
				}
				throw err;
			});
		}
	}

	const pool = new PgPool({
		Client: AuthDbClient,
		connectionString: config.authDatabaseUrl,
		max: 5,
		options: '-c search_path=auth',
		connectionTimeoutMillis,
		statement_timeout: statementTimeoutMs,
		query_timeout: queryTimeoutMs
	});
	const formatErrorCode = (err: Error & { code?: string }): string =>
		typeof err.code === 'string' && err.code ? ` (${err.code})` : '';

	pool.on('error', (err: Error & { code?: string }) => {
		console.error(
			`[auth] idle PostgreSQL pool client error${formatErrorCode(err)}: ${err.message}`
		);
	});
	// pg-pool detaches its idle `error` listener while a client is checked out. Kysely (Better Auth's
	// driver) checks clients out with `pool.connect()`, so an abrupt socket drop during a query would
	// emit an unhandled `'error'` event on the client and terminate the process.
	const onBusyClientError = (err: Error & { code?: string }) => {
		console.error(
			`[auth] busy PostgreSQL pool client error${formatErrorCode(err)}: ${err.message}`
		);
	};
	pool.on('acquire', (client) => {
		client.on('error', onBusyClientError);
	});
	pool.on('release', (_err, client) => {
		client.removeListener('error', onBusyClientError);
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
