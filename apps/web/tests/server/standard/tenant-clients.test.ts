import { Code, ConnectError } from '@connectrpc/connect';
import { isHttpError, isRedirect } from '@sveltejs/kit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_TENANT_COOKIE } from '#lib/server/todos-repo.js';

const apiClientMocks = vi.hoisted(() => ({
	resolveActiveTenantContext: vi.fn()
}));

vi.mock('#lib/server/standard/api-client.js', async () => {
	const actual = await vi.importActual<typeof import('#lib/server/standard/api-client.js')>(
		'#lib/server/standard/api-client.js'
	);
	return {
		...actual,
		resolveActiveTenantContext: apiClientMocks.resolveActiveTenantContext
	};
});

import { tenantClients } from '#lib/server/tenant-clients.js';

const user = {
	id: 'user-1',
	email: 'alice@example.com',
	name: 'Alice',
	emailVerified: true
};

const org1 = {
	id: 'org-1',
	name: 'Org One',
	slug: 'org-1',
	role: 'owner' as const,
	isPersonal: false,
	createdAt: '2026-01-01T00:00:00.000Z'
};

const org2 = {
	id: 'org-2',
	name: 'Org Two',
	slug: 'org-2',
	role: 'owner' as const,
	isPersonal: false,
	createdAt: '2026-01-01T00:00:00.000Z'
};

function makeCookies(preferred?: string) {
	return {
		get: vi.fn((name: string) => (name === ACTIVE_TENANT_COOKIE ? preferred : undefined))
	} as unknown as Parameters<typeof tenantClients>[0]['cookies'];
}

function makeLocals(currentUser: typeof user | null = user) {
	return { user: currentUser } as unknown as Parameters<typeof tenantClients>[0]['locals'];
}

describe('tenantClients', () => {
	const originalEnv = {
		API_BASE_URL: process.env.API_BASE_URL,
		API_AUDIENCE: process.env.API_AUDIENCE,
		INTERNAL_API_JWT_SECRET: process.env.INTERNAL_API_JWT_SECRET,
		K_SERVICE: process.env.K_SERVICE
	};
	const originalFetch = globalThis.fetch;

	beforeEach(() => {
		vi.clearAllMocks();
		process.env.API_BASE_URL = 'http://127.0.0.1:8080';
		process.env.API_AUDIENCE = '';
		process.env.INTERNAL_API_JWT_SECRET = 'b'.repeat(32);
		delete process.env.K_SERVICE;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		for (const [key, value] of Object.entries(originalEnv)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		vi.restoreAllMocks();
	});

	it('uses parent activeTenant in load without a second resolveActiveTenantContext call', async () => {
		const parent = vi.fn(async () => ({ activeTenant: { id: org1.id } }));
		const api = await tenantClients({
			locals: makeLocals(),
			cookies: makeCookies(org1.id),
			parent
		});

		expect(parent).toHaveBeenCalledTimes(1);
		expect(apiClientMocks.resolveActiveTenantContext).not.toHaveBeenCalled();
		expect(api.tenantId).toBe(org1.id);
		expect(api.tenant).toBeDefined();
		expect(api.todo).toBeDefined();
	});

	it('returns failing clients in load when activeTenant is null without touching global fetch', async () => {
		delete process.env.API_BASE_URL;
		process.env.API_AUDIENCE = 'https://api.example.internal';
		process.env.K_SERVICE = 'web';
		const fetchSpy = vi.fn();
		globalThis.fetch = fetchSpy as unknown as typeof fetch;

		const api = await tenantClients({
			locals: makeLocals(),
			cookies: makeCookies(),
			parent: async () => ({ activeTenant: null })
		});

		expect(api.tenantId).toBeUndefined();
		const err = await api.todo.listTodos({}).catch((caught: unknown) => caught);
		expect(err).toBeInstanceOf(ConnectError);
		expect((err as ConnectError).code).toBe(Code.Unavailable);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('redirects load with 302 when locals.user is missing', async () => {
		const caught = await tenantClients({
			locals: makeLocals(null),
			cookies: makeCookies(),
			parent: async () => ({ activeTenant: { id: org1.id } })
		}).catch((err: unknown) => err);

		expect(isRedirect(caught)).toBe(true);
		if (isRedirect(caught)) {
			expect(caught.status).toBe(302);
			expect(caught.location).toBe('/login');
		}
	});

	it('redirects action with 303 when locals.user is missing', async () => {
		const caught = await tenantClients(
			{ locals: makeLocals(null), cookies: makeCookies() },
			org1.id
		).catch((err: unknown) => err);

		expect(isRedirect(caught)).toBe(true);
		if (isRedirect(caught)) {
			expect(caught.status).toBe(303);
			expect(caught.location).toBe('/login');
		}
	});

	it('throws 400 in action when shown tenantId is missing or a File', async () => {
		for (const bad of [null, new File(['x'], 'tenant.txt')]) {
			const caught = await tenantClients(
				{ locals: makeLocals(), cookies: makeCookies() },
				bad
			).catch((err: unknown) => err);

			expect(isHttpError(caught)).toBe(true);
			if (isHttpError(caught)) {
				expect(caught.status).toBe(400);
				expect(caught.body.message).toBe('The form has no field tenantId.');
			}
		}
		expect(apiClientMocks.resolveActiveTenantContext).not.toHaveBeenCalled();
	});

	it('returns tenant-scoped clients in action when shown tenantId matches the active tenant', async () => {
		apiClientMocks.resolveActiveTenantContext.mockResolvedValueOnce({
			activeTenant: org1,
			tenants: [org1, org2]
		});
		const cookies = makeCookies(org1.id);

		const api = await tenantClients({ locals: makeLocals(), cookies }, org1.id);

		expect(api).not.toBeNull();
		expect(api?.tenantId).toBe(org1.id);
		expect(apiClientMocks.resolveActiveTenantContext).toHaveBeenCalledWith(
			user,
			org1.id,
			undefined,
			expect.objectContaining({ deadlineMs: expect.any(Number) })
		);
	});

	it('returns null in action when another tab switched tenants, membership vanished, or shown is empty', async () => {
		apiClientMocks.resolveActiveTenantContext.mockResolvedValueOnce({
			activeTenant: org2,
			tenants: [org1, org2]
		});
		expect(
			await tenantClients({ locals: makeLocals(), cookies: makeCookies(org2.id) }, org1.id)
		).toBeNull();

		apiClientMocks.resolveActiveTenantContext.mockResolvedValueOnce({
			activeTenant: null,
			tenants: []
		});
		expect(
			await tenantClients({ locals: makeLocals(), cookies: makeCookies(org1.id) }, org1.id)
		).toBeNull();

		apiClientMocks.resolveActiveTenantContext.mockResolvedValueOnce({
			activeTenant: org1,
			tenants: [org1]
		});
		expect(
			await tenantClients({ locals: makeLocals(), cookies: makeCookies(org1.id) }, '')
		).toBeNull();
	});

	it('logs and returns failing clients in action when resolveActiveTenantContext throws', async () => {
		const boom = new Error('API unreachable');
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		apiClientMocks.resolveActiveTenantContext.mockRejectedValueOnce(boom);
		const fetchSpy = vi.fn();
		globalThis.fetch = fetchSpy as unknown as typeof fetch;

		const api = await tenantClients(
			{ locals: makeLocals(), cookies: makeCookies(org1.id) },
			org1.id
		);

		expect(errorSpy).toHaveBeenCalledWith('[api] active tenant unavailable:', boom);
		expect(api).not.toBeNull();
		expect(api?.tenantId).toBeUndefined();
		const err = await api?.todo.listTodos({}).catch((caught: unknown) => caught);
		expect(err).toBeInstanceOf(ConnectError);
		expect((err as ConnectError).code).toBe(Code.Unavailable);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('supports +server.ts handlers passing a tenant header string or null', async () => {
		apiClientMocks.resolveActiveTenantContext.mockResolvedValueOnce({
			activeTenant: org1,
			tenants: [org1]
		});
		const fromHeader = await tenantClients(
			{ locals: makeLocals(), cookies: makeCookies(org1.id) },
			org1.id
		);
		expect(fromHeader?.tenantId).toBe(org1.id);

		const missingHeader = await tenantClients(
			{ locals: makeLocals(), cookies: makeCookies(org1.id) },
			null
		).catch((err: unknown) => err);
		expect(isHttpError(missingHeader)).toBe(true);
		if (isHttpError(missingHeader)) {
			expect(missingHeader.status).toBe(400);
		}
	});
});
