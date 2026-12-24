import { EventEmitter } from 'node:events';
import { createServer, type Socket } from 'node:net';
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

async function withHangingTcpServer(run: (port: number) => Promise<void>): Promise<void> {
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.on('close', () => sockets.delete(socket));
		// Accept TCP connection and intentionally never respond.
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => resolve());
	});
	const address = server.address();
	if (!address || typeof address === 'string') {
		server.close();
		throw new Error('Failed to resolve hanging TCP server port');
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

vi.mock('$app/env/private', () => mockEnv);
vi.mock('better-auth', () => ({
	betterAuth: vi.fn((options: unknown) => ({ options, api: {} }))
}));

describe('Standard Better Auth pg.Pool configuration and error handling', () => {
	beforeEach(() => {
		vi.resetModules();
		vi.doMock('pg', () => ({ Pool: MockPgPool }));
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
			connectionString: mockEnv.AUTH_DATABASE_URL,
			max: 5,
			options: '-c search_path=auth',
			connectionTimeoutMillis: DEFAULT_AUTH_DB_CONNECTION_TIMEOUT_MS,
			statement_timeout: DEFAULT_AUTH_DB_STATEMENT_TIMEOUT_MS,
			query_timeout: DEFAULT_AUTH_DB_QUERY_TIMEOUT_MS
		});
		expect(pool.listenerCount('error')).toBe(1);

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
});

describe('Standard Better Auth real pg.Pool timeout behavior', () => {
	beforeEach(() => {
		vi.resetModules();
		vi.doUnmock('pg');
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('aborts promptly against a hanging TCP server when connectionTimeoutMillis expires', async () => {
		const { createStandardAuthSessionStore } = await import('#lib/server/standard/auth-db.js');

		await withHangingTcpServer(async (port) => {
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
});
