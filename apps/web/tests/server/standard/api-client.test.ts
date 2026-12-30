import { createServer, type Socket } from 'node:net';
import { create, toBinary } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorReasonSchema } from '#lib/gen/common/v1/error_pb.js';
import type { ServerConfig } from '#lib/server/env.js';
import { verifyInternalUserToken } from '#lib/server/standard/internal-jwt.js';

const getGcpIdTokenMock = vi.hoisted(() =>
	vi.fn<(audience: string, options?: { signal?: AbortSignal }) => Promise<string | null>>()
);

vi.mock('#lib/server/standard/gcp-id-token.js', () => ({
	getGcpIdToken: getGcpIdTokenMock
}));

import {
	API_TIMEOUT_ERROR_MESSAGE,
	API_UNAVAILABLE_ERROR_MESSAGE,
	ApiUnavailableError,
	createApiAuthInterceptor,
	createApiClients,
	createApiTodo,
	createRequestDeadline,
	DEFAULT_API_CALL_TIMEOUT_MS,
	DEFAULT_API_REQUEST_BUDGET_MS,
	deleteApiTodo,
	findApiErrorReason,
	getActiveTenant,
	inviteApiMember,
	listApiMembers,
	listApiTodos,
	removeApiMember,
	resolveActiveTenantContext,
	resolveRemainingTimeoutMs,
	revokeApiInvitation,
	toggleApiTodo,
	updateApiMemberRole,
	updateApiTodo
} from '#lib/server/standard/api-client.js';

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
		authDatabaseUrl: 'postgres://auth_user:pass@localhost:5432/app',
		authDatabaseConfigured: true,
		apiBaseUrl: 'https://api.example.run.app',
		apiConfigured: true,
		apiAudience: 'https://api.example.run.app',
		internalApiJwtSecret: 'b'.repeat(32),
		internalApiJwtSecretConfigured: true,
		...overrides
	};
}

describe('createApiAuthInterceptor', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('attaches x-app-user-token HS256 JWT and GCP OIDC Authorization header', async () => {
		getGcpIdTokenMock.mockResolvedValueOnce('gcp-oidc-token-xyz');
		const config = makeStandardConfig();
		const interceptor = createApiAuthInterceptor(
			{ id: 'user-7', email: 'dev@example.com', name: 'Dev User', emailVerified: true },
			'tenant-42',
			config
		);

		const headers = new Headers();
		const next = vi.fn(async (req: unknown) => req);
		const runner = interceptor(next as never);
		await runner({ header: headers } as never);

		expect(next).toHaveBeenCalledTimes(1);
		expect(headers.get('Authorization')).toBe('Bearer gcp-oidc-token-xyz');

		const userToken = headers.get('x-app-user-token');
		expect(userToken).toBeTruthy();
		if (!userToken) throw new Error('Expected x-app-user-token header');
		const claims = verifyInternalUserToken(userToken, config.internalApiJwtSecret);
		expect(claims.sub).toBe('user-7');
		expect(claims.email).toBe('dev@example.com');
		expect(claims.email_verified).toBe(true);
		expect(claims.name).toBe('Dev User');
		expect(claims.tid).toBe('tenant-42');
	});

	it('omits Authorization header in local dev when getGcpIdToken returns null', async () => {
		getGcpIdTokenMock.mockResolvedValueOnce(null);
		const config = makeStandardConfig({
			apiBaseUrl: 'http://localhost:8081',
			apiAudience: ''
		});
		const interceptor = createApiAuthInterceptor(
			{ id: 'user-7', email: 'dev@example.com' },
			null,
			config
		);

		const headers = new Headers();
		const next = vi.fn(async (req: unknown) => req);
		await interceptor(next as never)({ header: headers } as never);

		expect(headers.get('Authorization')).toBeNull();
		expect(headers.get('x-app-user-token')).toBeTruthy();
	});

	it('forwards req.signal to getGcpIdToken when present', async () => {
		getGcpIdTokenMock.mockResolvedValueOnce('gcp-oidc-token-signal');
		const controller = new AbortController();
		const config = makeStandardConfig();
		const interceptor = createApiAuthInterceptor(
			{ id: 'user-7', email: 'dev@example.com' },
			null,
			config
		);

		const headers = new Headers();
		const next = vi.fn(async (req: unknown) => req);
		await interceptor(next as never)({ header: headers, signal: controller.signal } as never);

		expect(getGcpIdTokenMock).toHaveBeenCalledWith(config.apiAudience, {
			signal: controller.signal
		});
	});
});

function makeJsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' }
	});
}

function makeTenantJson(id: string, name: string) {
	return {
		id,
		name,
		slug: id,
		role: 'TENANT_ROLE_OWNER',
		isPersonal: true,
		createdAt: '2026-01-01T00:00:00.000Z'
	};
}

function asFetch(
	fn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
): typeof fetch {
	return fn as typeof fetch;
}

function makeHangingFetch(): typeof fetch {
	return asFetch(
		(_input, init) =>
			new Promise<Response>((_resolve, reject) => {
				const signal = init?.signal;
				if (signal?.aborted) {
					reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
					return;
				}
				signal?.addEventListener(
					'abort',
					() => {
						reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
					},
					{ once: true }
				);
			})
	);
}

async function withHangingTcpServer(run: (baseUrl: string) => Promise<void>): Promise<void> {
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
		await run(`http://127.0.0.1:${address.port}`);
	} finally {
		for (const socket of sockets) {
			socket.destroy();
		}
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

describe('API deadlines and request budgets', () => {
	const caller = { id: 'user-7', email: 'dev@example.com', name: 'Dev User' };

	beforeEach(() => {
		vi.clearAllMocks();
		getGcpIdTokenMock.mockResolvedValue(null);
	});

	it('caps timeoutMs to per-call default and remaining request deadline', () => {
		expect(resolveRemainingTimeoutMs()).toBe(DEFAULT_API_CALL_TIMEOUT_MS);
		expect(resolveRemainingTimeoutMs({ timeoutMs: 2_500 })).toBe(2_500);
		expect(
			resolveRemainingTimeoutMs({
				timeoutMs: 10_000,
				deadlineMs: 13_000,
				nowMs: () => 10_000
			})
		).toBe(3_000);
		expect(
			resolveRemainingTimeoutMs({
				timeoutMs: 2_000,
				deadlineMs: 13_000,
				nowMs: () => 10_000
			})
		).toBe(2_000);
		expect(createRequestDeadline(5_000, () => 1_000)).toBe(6_000);
	});

	it('throws ApiUnavailableError immediately when timeoutMs or remaining budget is exhausted', () => {
		for (const opts of [
			{ timeoutMs: 0 },
			{ timeoutMs: -100 },
			{ timeoutMs: Number.NaN },
			{ deadlineMs: 1_000, nowMs: () => 1_000 },
			{ deadlineMs: 900, nowMs: () => 1_000 }
		]) {
			expect(() => resolveRemainingTimeoutMs(opts)).toThrowError(ApiUnavailableError);
			expect(() => resolveRemainingTimeoutMs(opts)).toThrowError(API_TIMEOUT_ERROR_MESSAGE);
		}
	});

	it('carries a cause when no RPC is started, so formatError can log the reason', () => {
		const causeOf = (opts: Parameters<typeof resolveRemainingTimeoutMs>[0]) => {
			try {
				resolveRemainingTimeoutMs(opts);
			} catch (err) {
				return (err as ApiUnavailableError).cause;
			}
			return undefined;
		};

		expect(causeOf({ deadlineMs: 900, nowMs: () => 1_000 })).toMatchObject({
			message: expect.stringContaining('budget')
		});
		expect(causeOf({ timeoutMs: 0 })).toMatchObject({
			message: expect.stringContaining('timeoutMs')
		});
	});

	it('sets defaultTimeoutMs in createApiClients so stalled calls fail with DeadlineExceeded', async () => {
		const config = makeStandardConfig({
			apiBaseUrl: 'http://localhost:8081',
			apiAudience: ''
		});
		const { tenant } = createApiClients(caller, null, config, {
			timeoutMs: 40,
			fetch: makeHangingFetch()
		});

		const started = Date.now();
		await expect(tenant.getActiveTenant({ tenantId: '' })).rejects.toMatchObject({
			name: 'ConnectError',
			code: Code.DeadlineExceeded
		});
		expect(Date.now() - started).toBeLessThan(1_000);
	});

	it('aborts getActiveTenant and resolveActiveTenantContext against a hanging TCP server', async () => {
		await withHangingTcpServer(async (baseUrl) => {
			const config = makeStandardConfig({
				apiBaseUrl: baseUrl,
				apiAudience: ''
			});

			const singleStart = Date.now();
			let singleErr: unknown;
			try {
				await getActiveTenant(caller, 'tenant-1', config, { timeoutMs: 120 });
			} catch (err) {
				singleErr = err;
			}
			expect(singleErr).toBeInstanceOf(ApiUnavailableError);
			expect((singleErr as ApiUnavailableError).message).toBe(API_TIMEOUT_ERROR_MESSAGE);
			expect((singleErr as ApiUnavailableError).cause).toBeInstanceOf(ConnectError);
			expect(((singleErr as ApiUnavailableError).cause as ConnectError).code).toBe(
				Code.DeadlineExceeded
			);
			expect(Date.now() - singleStart).toBeLessThan(1_500);

			const ctxStart = Date.now();
			await expect(
				resolveActiveTenantContext(caller, 'tenant-1', config, {
					timeoutMs: 120,
					deadlineMs: createRequestDeadline(200)
				})
			).rejects.toMatchObject({
				name: 'ApiUnavailableError',
				message: API_TIMEOUT_ERROR_MESSAGE
			});
			expect(Date.now() - ctxStart).toBeLessThan(1_500);
		});
	});

	it('propagates shrinking Connect-Timeout-Ms across listTenants-first resolution', async () => {
		let now = 100_000;
		const seen: Array<{ url: string; timeoutHeader: string | null }> = [];
		const fetchMock = asFetch(async (input, init) => {
			const url = String(input);
			const headers = new Headers(init?.headers);
			seen.push({ url, timeoutHeader: headers.get('Connect-Timeout-Ms') });

			if (url.endsWith('/ListTenants')) {
				now += 6_000;
				return makeJsonResponse({ tenants: [] });
			}
			if (url.endsWith('/EnsurePersonalTenant')) {
				now += 4_000;
				return makeJsonResponse({
					tenant: makeTenantJson('t-personal', 'Personal'),
					created: true
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		});

		const config = makeStandardConfig({
			apiBaseUrl: 'http://localhost:8081',
			apiAudience: ''
		});
		const context = await resolveActiveTenantContext(caller, 'missing-tenant', config, {
			nowMs: () => now,
			fetch: fetchMock
		});

		expect(context.activeTenant?.id).toBe('t-personal');
		expect(seen).toHaveLength(2);
		expect(DEFAULT_API_REQUEST_BUDGET_MS).toBe(15_000);
		// Call 1: min(10s per-call cap, 15s budget) = 10000
		// Call 2: min(10s per-call cap, 15s - 6s = 9s remaining) = 9000
		expect(seen.map((s) => Number(s.timeoutHeader))).toEqual([10_000, 9_000]);
	});

	it('returns empty tenant context when EnsurePersonalTenant fails with personal_tenant_disabled', async () => {
		const encodedReason = Buffer.from(
			toBinary(ErrorReasonSchema, create(ErrorReasonSchema, { reason: 'personal_tenant_disabled' }))
		)
			.toString('base64')
			.replace(/=+$/, '');
		const fetchMock = asFetch(async (input) => {
			const url = String(input);
			if (url.endsWith('/ListTenants')) {
				return makeJsonResponse({ tenants: [] });
			}
			if (url.endsWith('/EnsurePersonalTenant')) {
				return makeJsonResponse(
					{
						code: 'permission_denied',
						message: 'automatic personal tenant creation is disabled',
						details: [{ type: 'common.v1.ErrorReason', value: encodedReason }]
					},
					403
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		});

		const config = makeStandardConfig({
			apiBaseUrl: 'http://localhost:8081',
			apiAudience: ''
		});
		const context = await resolveActiveTenantContext(caller, null, config, { fetch: fetchMock });
		expect(context).toEqual({ activeTenant: null, tenants: [] });
	});

	it('uses prefetchedTenants without calling ListTenants again and selects preferred tenant', async () => {
		const fetchMock = asFetch(async () => {
			throw new Error('should not call fetch when prefetchedTenants are non-empty');
		});
		const config = makeStandardConfig({
			apiBaseUrl: 'http://localhost:8081',
			apiAudience: ''
		});
		const t1 = {
			id: 't-1',
			name: 'Personal',
			slug: 'personal-1',
			role: 'owner' as const,
			isPersonal: true,
			createdAt: '2026-01-01T00:00:00.000Z'
		};
		const t2 = {
			id: 't-2',
			name: 'Acme Corp',
			slug: 'acme-corp',
			role: 'admin' as const,
			isPersonal: false,
			createdAt: '2026-01-02T00:00:00.000Z'
		};

		const context = await resolveActiveTenantContext(caller, 't-2', config, {
			prefetchedTenants: [t1, t2],
			fetch: fetchMock
		});
		expect(context.activeTenant).toEqual(t2);
		expect(context.tenants).toEqual([t1, t2]);
	});

	it('calls member management RPC wrappers cleanly', async () => {
		const config = makeStandardConfig({
			apiBaseUrl: 'http://localhost:8081',
			apiAudience: ''
		});
		const fetchMock = asFetch(async (input, init) => {
			const url = String(input);
			const rawBody = init?.body ? await new Response(init.body).text() : '';
			const body = rawBody ? JSON.parse(rawBody) : {};
			if (url.endsWith('/ListMembers')) {
				return makeJsonResponse({
					members: [
						{
							userId: 'u-1',
							email: 'owner@example.com',
							displayName: 'Owner',
							role: 'TENANT_ROLE_OWNER',
							createdAt: '2026-01-01T00:00:00.000Z'
						}
					],
					invitations: [
						{
							id: 'inv-1',
							tenantId: body.tenantId,
							email: 'new@example.com',
							role: 'TENANT_ROLE_MEMBER',
							invitedByUserId: 'u-1',
							createdAt: '2026-01-02T00:00:00.000Z'
						}
					]
				});
			}
			if (url.endsWith('/InviteMember')) {
				expect(body).toEqual({
					tenantId: 't-1',
					email: 'new@example.com',
					role: 'TENANT_ROLE_ADMIN'
				});
				return makeJsonResponse({
					invitation: {
						id: 'inv-2',
						tenantId: 't-1',
						email: 'new@example.com',
						role: 'TENANT_ROLE_ADMIN',
						invitedByUserId: 'u-1',
						createdAt: '2026-01-02T00:00:00.000Z'
					}
				});
			}
			if (url.endsWith('/RevokeInvitation')) {
				expect(body).toEqual({ tenantId: 't-1', invitationId: 'inv-2' });
				return makeJsonResponse({});
			}
			if (url.endsWith('/UpdateMemberRole')) {
				expect(body).toEqual({
					tenantId: 't-1',
					userId: 'u-2',
					role: 'TENANT_ROLE_OWNER'
				});
				return makeJsonResponse({
					member: {
						userId: 'u-2',
						email: 'b@example.com',
						displayName: 'Bob',
						role: 'TENANT_ROLE_OWNER',
						createdAt: '2026-01-02T00:00:00.000Z'
					}
				});
			}
			if (url.endsWith('/RemoveMember')) {
				expect(body).toEqual({ tenantId: 't-1', userId: 'u-2' });
				return makeJsonResponse({});
			}
			throw new Error(`Unexpected URL: ${url}`);
		});

		const listed = await listApiMembers(caller, 't-1', config, { fetch: fetchMock });
		expect(listed.members[0]?.role).toBe('owner');
		expect(listed.invitations[0]?.role).toBe('member');

		const invited = await inviteApiMember(caller, 't-1', 'new@example.com', 'admin', config, {
			fetch: fetchMock
		});
		expect(invited.id).toBe('inv-2');
		expect(invited.role).toBe('admin');

		await revokeApiInvitation(caller, 't-1', 'inv-2', config, { fetch: fetchMock });

		const updated = await updateApiMemberRole(caller, 't-1', 'u-2', 'owner', config, {
			fetch: fetchMock
		});
		expect(updated.role).toBe('owner');

		await removeApiMember(caller, 't-1', 'u-2', config, { fetch: fetchMock });
	});

	it('skips subsequent RPCs when the shared request budget is exhausted', async () => {
		let now = 50_000;
		const calledUrls: string[] = [];
		const fetchMock = asFetch(async (input) => {
			const url = String(input);
			calledUrls.push(url);
			if (url.endsWith('/ListTenants')) {
				now += 15_000;
				return makeJsonResponse({ tenants: [] });
			}
			throw new Error(`Unexpected call after budget exhaustion: ${url}`);
		});

		const config = makeStandardConfig({
			apiBaseUrl: 'http://localhost:8081',
			apiAudience: ''
		});

		await expect(
			resolveActiveTenantContext(caller, 'missing-tenant', config, {
				nowMs: () => now,
				fetch: fetchMock
			})
		).rejects.toMatchObject({
			name: 'ApiUnavailableError',
			message: API_TIMEOUT_ERROR_MESSAGE
		});

		expect(calledUrls).toHaveLength(1);
		expect(calledUrls[0]).toMatch(/\/ListTenants$/);
	});

	it('does not fall back to ensurePersonalTenant when listTenants times out', async () => {
		const calledUrls: string[] = [];
		const fetchMock = asFetch(async (input) => {
			calledUrls.push(String(input));
			return makeJsonResponse({ code: 'deadline_exceeded', message: 'timed out' }, 408);
		});

		const config = makeStandardConfig({
			apiBaseUrl: 'http://localhost:8081',
			apiAudience: ''
		});

		await expect(
			resolveActiveTenantContext(caller, 'tenant-1', config, { fetch: fetchMock })
		).rejects.toMatchObject({
			name: 'ApiUnavailableError',
			message: API_TIMEOUT_ERROR_MESSAGE
		});

		expect(calledUrls).toHaveLength(1);
		expect(calledUrls[0]).toMatch(/\/ListTenants$/);
	});

	it('maps Code.DeadlineExceeded to ApiUnavailableError across all Todo RPC wrappers', async () => {
		const config = makeStandardConfig({
			apiBaseUrl: 'http://localhost:8081',
			apiAudience: ''
		});
		const timeoutFetch = asFetch(async () =>
			makeJsonResponse({ code: 'deadline_exceeded', message: 'timed out' }, 408)
		);

		const calls = [
			() => listApiTodos(caller, 't-1', 50, config, { fetch: timeoutFetch }),
			() => createApiTodo(caller, 't-1', 'Title', config, { fetch: timeoutFetch }),
			() => updateApiTodo(caller, 't-1', 'todo-1', 'Updated', config, { fetch: timeoutFetch }),
			() => toggleApiTodo(caller, 't-1', 'todo-1', true, config, { fetch: timeoutFetch }),
			() => deleteApiTodo(caller, 't-1', 'todo-1', config, { fetch: timeoutFetch })
		];

		for (const call of calls) {
			let caught: unknown;
			try {
				await call();
			} catch (err) {
				caught = err;
			}
			expect(caught).toBeInstanceOf(ApiUnavailableError);
			expect((caught as ApiUnavailableError).message).toBe(API_TIMEOUT_ERROR_MESSAGE);
			expect((caught as ApiUnavailableError).cause).toBeInstanceOf(ConnectError);
			expect(((caught as ApiUnavailableError).cause as ConnectError).code).toBe(
				Code.DeadlineExceeded
			);
		}
	});

	it('maps Code.Unavailable to ApiUnavailableError', async () => {
		const config = makeStandardConfig({
			apiBaseUrl: 'http://localhost:8081',
			apiAudience: ''
		});
		const unavailableFetch = asFetch(async () =>
			makeJsonResponse({ code: 'unavailable', message: 'service temporarily unavailable' }, 503)
		);

		let caught: unknown;
		try {
			await listApiTodos(caller, 't-1', 50, config, { fetch: unavailableFetch });
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(ApiUnavailableError);
		expect((caught as ApiUnavailableError).message).toBe(API_UNAVAILABLE_ERROR_MESSAGE);
		expect((caught as ApiUnavailableError).cause).toBeInstanceOf(ConnectError);
		expect(((caught as ApiUnavailableError).cause as ConnectError).code).toBe(Code.Unavailable);
	});

	it('decodes common.v1.ErrorReason details via findApiErrorReason', async () => {
		const encodedReason = Buffer.from(
			toBinary(ErrorReasonSchema, create(ErrorReasonSchema, { reason: 'period_closed' }))
		)
			.toString('base64')
			.replace(/=+$/, '');
		const config = makeStandardConfig({
			apiBaseUrl: 'http://localhost:8081',
			apiAudience: ''
		});
		const abortedFetch = asFetch(async () =>
			makeJsonResponse(
				{
					code: 'aborted',
					message: 'the period is closed',
					details: [{ type: 'common.v1.ErrorReason', value: encodedReason }]
				},
				409
			)
		);

		let caught: unknown;
		try {
			await createApiTodo(caller, 't-1', 'Title', config, { fetch: abortedFetch });
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(ConnectError);
		expect((caught as ConnectError).code).toBe(Code.Aborted);
		expect(findApiErrorReason(caught)).toBe('period_closed');

		expect(findApiErrorReason(new Error('plain error'))).toBeUndefined();
		expect(findApiErrorReason(new ConnectError('no detail', Code.Aborted))).toBeUndefined();
		expect(
			findApiErrorReason(
				new ConnectError('blank', Code.Aborted, undefined, [
					{ desc: ErrorReasonSchema, value: { reason: '   ' } }
				])
			)
		).toBeUndefined();
	});
});
