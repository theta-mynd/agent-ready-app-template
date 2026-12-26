import { EventEmitter } from 'node:events';
import { createServer, type Socket } from 'node:net';
import type { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '#lib/server/env.js';

const mockEnv: Record<string, string> = {
	PUBLIC_APP_URL: 'http://localhost:5173',
	BETTER_AUTH_URL: 'http://localhost:5173',
	BETTER_AUTH_SECRET: 'a'.repeat(32),
	GOOGLE_CLIENT_ID: '',
	GOOGLE_CLIENT_SECRET: '',
	AUTH_ACCESS_MODE: 'allowlist',
	ALLOWED_EMAILS: '',
	ALLOWED_DOMAINS: '',
	ENABLE_E2E_PASSWORD_AUTH: 'false',
	E2E_TEST_EMAIL: '',
	E2E_TEST_PASSWORD: '',
	GOOGLE_CLOUD_PROJECT: '',
	FIRESTORE_EMULATOR_HOST: '',
	ARCHITECTURE_VARIANT: 'standard',
	AUTH_DATABASE_URL: 'postgres://auth_user:local-dev-auth-password@127.0.0.1:5432/app',
	API_BASE_URL: 'http://127.0.0.1:8081',
	API_AUDIENCE: '',
	INTERNAL_API_JWT_SECRET: 'b'.repeat(32)
};
const createdPools: MockPgPool[] = [];

class MockPgPool extends EventEmitter {
	config: Record<string, unknown>;
	ended = false;

	constructor(config: Record<string, unknown>) {
		super();
		this.config = config;
		createdPools.push(this);
	}

	async end(): Promise<void> {
		this.ended = true;
	}
}

function makeStandardConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
	return {
		architectureVariant: 'standard',
		appUrl: 'http://localhost:5173',
		betterAuthUrl: 'http://localhost:5173',
		betterAuthSecret: 'a'.repeat(32),
		betterAuthSecretConfigured: true,
		googleClientId: '',
		googleClientSecret: '',
		googleOAuthConfigured: false,
		authAccessMode: 'allowlist',
		allowedEmails: [],
		allowedDomains: [],
		enableE2ePasswordAuth: false,
		e2eTestEmail: 'e2e@example.com',
		e2eTestPassword: '',
		googleCloudProject: '',
		firestoreEmulatorHost: '',
		authDatabaseUrl: mockEnv.AUTH_DATABASE_URL,
		authDatabaseConfigured: true,
		apiBaseUrl: 'http://127.0.0.1:8081',
		apiConfigured: true,
		apiAudience: '',
		internalApiJwtSecret: 'b'.repeat(32),
		internalApiJwtSecretConfigured: true,
		...overrides
	};
}

/** Runs a local TCP server; without `onConnection` it accepts connections and never responds. */
async function withTcpServer(
	run: (port: number) => Promise<void>,
	onConnection?: (socket: Socket) => void
): Promise<void> {
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.on('close', () => sockets.delete(socket));
		onConnection?.(socket);
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => resolve());
	});
	const address = server.address();
	if (!address || typeof address === 'string') {
		server.close();
		throw new Error('Failed to resolve TCP server port');
	}
	try {
		await run(address.port);
	} finally {
		for (const socket of sockets) {
			socket.destroy();
		}
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

/** Encodes one PostgreSQL backend message (type byte, length, body). */
function pgMessage(type: string, body: Buffer = Buffer.alloc(0)): Buffer {
	const header = Buffer.alloc(5);
	header.write(type, 0, 'latin1');
	header.writeInt32BE(body.length + 4, 1);
	return Buffer.concat([header, body]);
}

vi.mock('$app/env/private', () => mockEnv);
vi.mock('better-auth', () => ({
	betterAuth: vi.fn((options: unknown) => ({ options, api: {} }))
}));

describe('Standard Better Auth pg.Pool configuration and error handling', () => {
	beforeEach(() => {
		vi.resetModules();
		vi.doMock('pg', () => ({ Client: class {}, Pool: MockPgPool }));
		createdPools.length = 0;
	});

	afterEach(() => {
		vi.doUnmock('pg');
		vi.restoreAllMocks();
	});

	it('attaches an error listener to pg.Pool, applies default timeouts, and logs idle disconnects without crashing', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const {
			DEFAULT_AUTH_DB_CONNECTION_TIMEOUT_MS,
			DEFAULT_AUTH_DB_QUERY_TIMEOUT_MS,
			DEFAULT_AUTH_DB_STATEMENT_TIMEOUT_MS
		} = await import('#lib/server/standard/auth-db.js');
		const { getAuth } = await import('#lib/server/auth.js');

		await getAuth();

		expect(createdPools).toHaveLength(1);
		const pool = createdPools[0];
		expect(pool.config).toEqual({
			Client: expect.any(Function),
			connectionString: mockEnv.AUTH_DATABASE_URL,
			max: 5,
			options: '-c search_path=auth',
			connectionTimeoutMillis: DEFAULT_AUTH_DB_CONNECTION_TIMEOUT_MS,
			statement_timeout: DEFAULT_AUTH_DB_STATEMENT_TIMEOUT_MS,
			query_timeout: DEFAULT_AUTH_DB_QUERY_TIMEOUT_MS
		});
		expect(pool.listenerCount('error')).toBe(1);
		expect(pool.listenerCount('acquire')).toBe(1);
		expect(pool.listenerCount('release')).toBe(1);

		const disconnectErr = Object.assign(
			new Error('terminating connection due to administrator command'),
			{ code: '57P01' }
		);

		expect(() => pool.emit('error', disconnectErr)).not.toThrow();
		expect(errorSpy).toHaveBeenCalledTimes(1);
		expect(errorSpy).toHaveBeenCalledWith(
			'[auth] idle PostgreSQL pool client error (57P01): terminating connection due to administrator command'
		);
		expect(String(errorSpy.mock.calls[0]?.[0])).not.toContain('local-dev-auth-password');
	});

	it('forwards valid custom timeout overrides (floored to integers) and rejects invalid values', async () => {
		const { createStandardAuthSessionStore } = await import('#lib/server/standard/auth-db.js');
		const config = makeStandardConfig();

		await createStandardAuthSessionStore(config, {
			connectionTimeoutMillis: 4_500.9,
			statementTimeoutMs: 2_000.4,
			queryTimeoutMs: 3_500.8
		});

		expect(createdPools).toHaveLength(1);
		expect(createdPools[0].config).toMatchObject({
			connectionTimeoutMillis: 4_500,
			statement_timeout: 2_000,
			query_timeout: 3_500
		});

		for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			await expect(
				createStandardAuthSessionStore(config, { connectionTimeoutMillis: bad })
			).rejects.toThrow(RangeError);
			await expect(
				createStandardAuthSessionStore(config, { statementTimeoutMs: bad })
			).rejects.toThrow(RangeError);
			await expect(createStandardAuthSessionStore(config, { queryTimeoutMs: bad })).rejects.toThrow(
				RangeError
			);
		}
	});

	it('attaches a busy error listener on acquire, logs errors without crashing, and removes it on release', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { createStandardAuthSessionStore } = await import('#lib/server/standard/auth-db.js');

		await createStandardAuthSessionStore(makeStandardConfig());

		expect(createdPools).toHaveLength(1);
		const pool = createdPools[0];
		const mockClient = new EventEmitter();

		pool.emit('acquire', mockClient);
		expect(mockClient.listenerCount('error')).toBe(1);

		const resetErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
		const terminatedErr = new Error('Connection terminated unexpectedly');

		expect(() => mockClient.emit('error', resetErr)).not.toThrow();
		expect(() => mockClient.emit('error', terminatedErr)).not.toThrow();
		expect(errorSpy).toHaveBeenCalledTimes(2);
		expect(errorSpy).toHaveBeenNthCalledWith(
			1,
			'[auth] busy PostgreSQL pool client error (ECONNRESET): read ECONNRESET'
		);
		expect(errorSpy).toHaveBeenNthCalledWith(
			2,
			'[auth] busy PostgreSQL pool client error: Connection terminated unexpectedly'
		);
		for (const call of errorSpy.mock.calls) {
			expect(String(call[0])).not.toContain('local-dev-auth-password');
		}

		pool.emit('release', undefined, mockClient);
		expect(mockClient.listenerCount('error')).toBe(0);
	});
});

describe('Standard Better Auth real pg.Pool timeout and disconnect behavior', () => {
	beforeEach(() => {
		vi.resetModules();
		vi.doUnmock('pg');
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('aborts promptly against a hanging TCP server when connectionTimeoutMillis expires', async () => {
		const { createStandardAuthSessionStore } = await import('#lib/server/standard/auth-db.js');

		await withTcpServer(async (port) => {
			const store = await createStandardAuthSessionStore(
				makeStandardConfig({
					authDatabaseUrl: `postgres://auth_user:pass@127.0.0.1:${port}/app`
				}),
				{
					connectionTimeoutMillis: 120,
					statementTimeoutMs: 100,
					queryTimeoutMs: 120
				}
			);
			try {
				const started = Date.now();
				const db = store.database as unknown as { query: (sql: string) => Promise<unknown> };
				await expect(db.query('SELECT 1')).rejects.toThrow(/timeout|terminated/i);
				expect(Date.now() - started).toBeLessThan(1_500);
			} finally {
				await store.close?.();
			}
		});
	});

	it('drops a connection whose query timed out so the next query opens a new one', async () => {
		const { createStandardAuthSessionStore } = await import('#lib/server/standard/auth-db.js');
		const authenticationOk = pgMessage('R', Buffer.alloc(4));
		const readyForQuery = pgMessage('Z', Buffer.from('I'));
		const commandComplete = pgMessage('C', Buffer.from('SELECT 0\0'));
		let connections = 0;

		await withTcpServer(
			async (port) => {
				const store = await createStandardAuthSessionStore(
					makeStandardConfig({
						authDatabaseUrl: `postgres://auth_user:pass@127.0.0.1:${port}/app`
					}),
					{ connectionTimeoutMillis: 2_000, statementTimeoutMs: 100, queryTimeoutMs: 200 }
				);
				const pool = store.database as unknown as Pool;
				try {
					// Same sequence as Kysely's PostgresDriver: the client is released without an error.
					const stalled = await pool.connect();
					await expect(stalled.query('SELECT 1')).rejects.toThrow('Query read timeout');
					stalled.release();
					expect(pool.totalCount).toBe(0);

					const healthy = await pool.connect();
					await expect(healthy.query('SELECT 1')).resolves.toMatchObject({ command: 'SELECT' });
					healthy.release();
					expect(connections).toBe(2);
					// A connection that answered in time stays in the pool.
					expect(pool.idleCount).toBe(1);
				} finally {
					await store.close?.();
				}
			},
			(socket) => {
				const isFirstConnection = ++connections === 1;
				let started = false;
				socket.on('data', (data) => {
					if (data.toString('latin1', 0, 1) === 'X') {
						// Terminate message: close the session like PostgreSQL does.
						socket.end();
					} else if (!started) {
						started = true;
						socket.write(Buffer.concat([authenticationOk, readyForQuery]));
					} else if (!isFirstConnection) {
						socket.write(Buffer.concat([commandComplete, readyForQuery]));
					}
					// The first connection accepts the session, then never answers a query.
				});
			}
		);
	});

	it('survives an abrupt connection drop during a checked-out query and succeeds on the next query', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { createStandardAuthSessionStore } = await import('#lib/server/standard/auth-db.js');
		const authenticationOk = pgMessage('R', Buffer.alloc(4));
		const readyForQuery = pgMessage('Z', Buffer.from('I'));
		const commandComplete = pgMessage('C', Buffer.from('SELECT 0\0'));
		let connections = 0;

		await withTcpServer(
			async (port) => {
				const store = await createStandardAuthSessionStore(
					makeStandardConfig({
						authDatabaseUrl: `postgres://auth_user:local-dev-auth-password@127.0.0.1:${port}/app`
					}),
					{ connectionTimeoutMillis: 2_000, statementTimeoutMs: 1_000, queryTimeoutMs: 2_000 }
				);
				const pool = store.database as unknown as Pool;
				try {
					// Same sequence as Kysely's PostgresDriver: the client is released without an error.
					const dropped = await pool.connect();
					await expect(dropped.query('SELECT 1')).rejects.toThrow(
						/Connection terminated unexpectedly|ECONNRESET/i
					);
					dropped.release();
					expect(pool.totalCount).toBe(0);
					expect(
						errorSpy.mock.calls.some((call) =>
							/^\[auth\] busy PostgreSQL pool client error/.test(String(call[0]))
						)
					).toBe(true);
					for (const call of errorSpy.mock.calls) {
						expect(String(call[0])).not.toContain('local-dev-auth-password');
					}

					const healthy = await pool.connect();
					await expect(healthy.query('SELECT 1')).resolves.toMatchObject({ command: 'SELECT' });
					healthy.release();
					expect(connections).toBe(2);
					expect(pool.idleCount).toBe(1);

					// Reusing the healthy client must not leak extra error listeners.
					const reused = await pool.connect();
					await expect(reused.query('SELECT 1')).resolves.toMatchObject({ command: 'SELECT' });
					reused.release();
					expect(connections).toBe(2);
					expect(pool.idleCount).toBe(1);
					expect(reused.listenerCount('error')).toBe(1);
				} finally {
					await store.close?.();
				}
			},
			(socket) => {
				const isFirstConnection = ++connections === 1;
				let started = false;
				socket.on('data', (data) => {
					if (data.toString('latin1', 0, 1) === 'X') {
						socket.end();
					} else if (!started) {
						started = true;
						socket.write(Buffer.concat([authenticationOk, readyForQuery]));
					} else if (isFirstConnection) {
						// Drop the socket abruptly with no PostgreSQL ErrorResponse.
						socket.destroy();
					} else {
						socket.write(Buffer.concat([commandComplete, readyForQuery]));
					}
				});
			}
		);
	});
});
