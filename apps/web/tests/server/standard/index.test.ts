import { Code, ConnectError } from '@connectrpc/connect';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '#lib/server/env.js';

const apiClientMocks = vi.hoisted(() => ({
	resolveActiveTenantContext: vi.fn(),
	listTenants: vi.fn(),
	listApiMembers: vi.fn(),
	inviteApiMember: vi.fn(),
	revokeApiInvitation: vi.fn(),
	updateApiMemberRole: vi.fn(),
	removeApiMember: vi.fn(),
	listApiTodos: vi.fn(),
	createApiTodo: vi.fn(),
	toggleApiTodo: vi.fn(),
	updateApiTodo: vi.fn(),
	deleteApiTodo: vi.fn(),
	getActiveTenant: vi.fn()
}));

vi.mock('#lib/server/standard/api-client.js', async () => {
	const actual = await vi.importActual<typeof import('#lib/server/standard/api-client.js')>(
		'#lib/server/standard/api-client.js'
	);
	return {
		...actual,
		resolveActiveTenantContext: apiClientMocks.resolveActiveTenantContext,
		listTenants: apiClientMocks.listTenants,
		listApiMembers: apiClientMocks.listApiMembers,
		inviteApiMember: apiClientMocks.inviteApiMember,
		revokeApiInvitation: apiClientMocks.revokeApiInvitation,
		updateApiMemberRole: apiClientMocks.updateApiMemberRole,
		removeApiMember: apiClientMocks.removeApiMember,
		listApiTodos: apiClientMocks.listApiTodos,
		createApiTodo: apiClientMocks.createApiTodo,
		toggleApiTodo: apiClientMocks.toggleApiTodo,
		updateApiTodo: apiClientMocks.updateApiTodo,
		deleteApiTodo: apiClientMocks.deleteApiTodo,
		getActiveTenant: apiClientMocks.getActiveTenant
	};
});

import {
	API_TIMEOUT_ERROR_MESSAGE,
	ApiUnavailableError,
	DEFAULT_API_REQUEST_BUDGET_MS
} from '#lib/server/standard/api-client.js';
import { standardBackend } from '#lib/server/standard/index.js';

function makeStandardConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
	return {
		architectureVariant: 'standard',
		appUrl: 'https://app.example.com',
		betterAuthUrl: 'https://app.example.com',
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
		apiBaseUrl: 'https://internal-api.example.internal',
		apiConfigured: true,
		apiAudience: 'https://internal-api.example.internal',
		internalApiJwtSecret: 'b'.repeat(32),
		internalApiJwtSecretConfigured: true,
		...overrides
	};
}

const user = { id: 'user-1', email: 'dev@example.com', name: 'Dev User' };
const tenant = {
	id: 'tenant-1',
	name: 'Personal',
	slug: 'personal',
	role: 'owner' as const,
	isPersonal: true,
	createdAt: '2026-01-01T00:00:00.000Z'
};

describe('standardBackend deadlines and error mapping', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('returns unresolved shell context from resolveTenantShellContext when API times out', async () => {
		apiClientMocks.resolveActiveTenantContext.mockRejectedValueOnce(
			new ApiUnavailableError(API_TIMEOUT_ERROR_MESSAGE, {
				cause: new ConnectError('the operation timed out', Code.DeadlineExceeded)
			})
		);

		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

		const result = await standardBackend.resolveTenantShellContext(
			user,
			'tenant-1',
			makeStandardConfig()
		);

		expect(result).toEqual({
			activeTenant: null,
			tenants: [],
			resolved: false,
			error: API_TIMEOUT_ERROR_MESSAGE
		});
		// The shell renders without a tenant and shows no error, so the log is the only trace.
		expect(errorSpy).toHaveBeenCalledWith(
			'[api] active tenant unavailable:',
			expect.objectContaining({
				name: 'ApiUnavailableError',
				cause: expect.objectContaining({ code: Code.DeadlineExceeded })
			})
		);
		errorSpy.mockRestore();
		expect(apiClientMocks.resolveActiveTenantContext).toHaveBeenCalledWith(
			user,
			'tenant-1',
			expect.any(Object),
			expect.objectContaining({ deadlineMs: expect.any(Number) })
		);
	});

	it('checks invited user access only for verified emails via listTenants', async () => {
		const config = makeStandardConfig();
		const unverified = await standardBackend.checkInvitedUserAccess(
			{ ...user, emailVerified: false },
			config
		);
		expect(unverified).toEqual({ allowed: false, tenants: [] });
		expect(apiClientMocks.listTenants).not.toHaveBeenCalled();

		const organization = { ...tenant, id: 'org-1', isPersonal: false };
		apiClientMocks.listTenants.mockResolvedValueOnce([tenant, organization]);
		const verified = await standardBackend.checkInvitedUserAccess(
			{ ...user, emailVerified: true },
			config
		);
		expect(verified).toEqual({ allowed: true, tenants: [tenant, organization] });

		// A user who was taken off the allowlist still has the personal tenant of the first sign-in.
		apiClientMocks.listTenants.mockResolvedValueOnce([tenant]);
		const personalOnly = await standardBackend.checkInvitedUserAccess(
			{ ...user, emailVerified: true },
			config
		);
		expect(personalOnly).toEqual({ allowed: false, tenants: [tenant] });

		apiClientMocks.listTenants.mockResolvedValueOnce([]);
		const none = await standardBackend.checkInvitedUserAccess(
			{ ...user, emailVerified: true },
			config
		);
		expect(none).toEqual({ allowed: false, tenants: [] });
	});

	it('gates loadTenantMembers by role and returns members for owner/admin', async () => {
		const config = makeStandardConfig();
		apiClientMocks.resolveActiveTenantContext.mockResolvedValueOnce({
			activeTenant: { ...tenant, role: 'member' },
			tenants: [{ ...tenant, role: 'member' }]
		});
		const denied = await standardBackend.loadTenantMembers(user, tenant.id, config);
		expect(denied.forbidden).toBe(true);
		expect(apiClientMocks.listApiMembers).not.toHaveBeenCalled();

		apiClientMocks.resolveActiveTenantContext.mockResolvedValueOnce({
			activeTenant: { ...tenant, isPersonal: false, role: 'admin' },
			tenants: [{ ...tenant, isPersonal: false, role: 'admin' }]
		});
		apiClientMocks.listApiMembers.mockResolvedValueOnce({
			members: [
				{
					userId: user.id,
					email: user.email,
					displayName: 'Dev User',
					role: 'admin',
					createdAt: ''
				}
			],
			invitations: []
		});
		const allowed = await standardBackend.loadTenantMembers(user, tenant.id, config);
		expect(allowed.forbidden).toBe(false);
		expect(allowed.members).toHaveLength(1);
	});

	it('shares a single request deadline across resolveActiveTenantContext and listApiTodos in loadTodos', async () => {
		apiClientMocks.resolveActiveTenantContext.mockResolvedValueOnce({
			activeTenant: tenant,
			tenants: [tenant]
		});
		apiClientMocks.listApiTodos.mockResolvedValueOnce([]);

		const before = Date.now();
		const res = await standardBackend.loadTodos(user, 'tenant-1', makeStandardConfig());
		const after = Date.now();

		expect(res.connectionError).toBeNull();
		const ctxOpts = apiClientMocks.resolveActiveTenantContext.mock.calls[0]?.[3];
		const listOpts = apiClientMocks.listApiTodos.mock.calls[0]?.[4];
		expect(ctxOpts.deadlineMs).toBe(listOpts.deadlineMs);
		expect(ctxOpts.deadlineMs).toBeGreaterThanOrEqual(before + DEFAULT_API_REQUEST_BUDGET_MS);
		expect(ctxOpts.deadlineMs).toBeLessThanOrEqual(after + DEFAULT_API_REQUEST_BUDGET_MS);
	});

	it('returns connectionError with safe timeout message when loadTodos times out', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const cause = new ConnectError('the operation timed out', Code.DeadlineExceeded);
		apiClientMocks.resolveActiveTenantContext.mockRejectedValueOnce(
			new ApiUnavailableError(API_TIMEOUT_ERROR_MESSAGE, { cause })
		);

		const res = await standardBackend.loadTodos(user, 'tenant-1', makeStandardConfig());

		expect(res).toMatchObject({
			activeTenant: null,
			tenants: [],
			todos: [],
			connectionError: API_TIMEOUT_ERROR_MESSAGE
		});
		expect(errorSpy).toHaveBeenCalledWith('[api] unavailable:', cause);
		errorSpy.mockRestore();
	});

	it('shares a single request deadline between tenant resolution and mutations', async () => {
		apiClientMocks.resolveActiveTenantContext.mockResolvedValue({
			activeTenant: tenant,
			tenants: [tenant]
		});
		apiClientMocks.createApiTodo.mockResolvedValueOnce({
			id: 'todo-1',
			tenantId: tenant.id,
			createdByUserId: user.id,
			title: 'Task',
			completed: false,
			createdAt: '',
			updatedAt: ''
		});
		apiClientMocks.toggleApiTodo.mockResolvedValueOnce(undefined);
		apiClientMocks.updateApiTodo.mockResolvedValueOnce(undefined);
		apiClientMocks.deleteApiTodo.mockResolvedValueOnce(undefined);

		const config = makeStandardConfig();
		await standardBackend.createTodo(user, 'Task', 'tenant-1', 'tenant-1', config);
		await standardBackend.toggleTodo(user, 'todo-1', true, 'tenant-1', 'tenant-1', config);
		await standardBackend.updateTodoTitle(
			user,
			'todo-1',
			'Updated',
			'tenant-1',
			'tenant-1',
			config
		);
		await standardBackend.deleteTodo(user, 'todo-1', 'tenant-1', 'tenant-1', config);

		const ctxCalls = apiClientMocks.resolveActiveTenantContext.mock.calls;
		expect(ctxCalls[0]?.[3]?.deadlineMs).toBe(
			apiClientMocks.createApiTodo.mock.calls[0]?.[4]?.deadlineMs
		);
		expect(ctxCalls[1]?.[3]?.deadlineMs).toBe(
			apiClientMocks.toggleApiTodo.mock.calls[0]?.[5]?.deadlineMs
		);
		expect(ctxCalls[2]?.[3]?.deadlineMs).toBe(
			apiClientMocks.updateApiTodo.mock.calls[0]?.[5]?.deadlineMs
		);
		expect(ctxCalls[3]?.[3]?.deadlineMs).toBe(
			apiClientMocks.deleteApiTodo.mock.calls[0]?.[4]?.deadlineMs
		);
	});

	it('refuses changes when another tenant is active than the one on the screen', async () => {
		const config = makeStandardConfig();
		const organization = { ...tenant, id: 'org-1', isPersonal: false };
		apiClientMocks.resolveActiveTenantContext.mockResolvedValue({
			activeTenant: organization,
			tenants: [tenant, organization]
		});

		const changes: Array<{
			run: (shownTenantId: string) => Promise<unknown>;
			call: ReturnType<typeof vi.fn>;
		}> = [
			{
				run: (shown) =>
					standardBackend.inviteTenantMember(
						user,
						'org-1',
						shown,
						'bob@example.com',
						'member',
						config
					),
				call: apiClientMocks.inviteApiMember
			},
			{
				run: (shown) =>
					standardBackend.revokeTenantInvitation(user, 'org-1', shown, 'inv-1', config),
				call: apiClientMocks.revokeApiInvitation
			},
			{
				run: (shown) =>
					standardBackend.updateTenantMemberRole(user, 'org-1', shown, 'user-2', 'admin', config),
				call: apiClientMocks.updateApiMemberRole
			},
			{
				run: (shown) => standardBackend.removeTenantMember(user, 'org-1', shown, 'user-2', config),
				call: apiClientMocks.removeApiMember
			},
			{
				run: (shown) => standardBackend.createTodo(user, 'Task', 'org-1', shown, config),
				call: apiClientMocks.createApiTodo
			},
			{
				run: (shown) => standardBackend.toggleTodo(user, 'todo-1', true, 'org-1', shown, config),
				call: apiClientMocks.toggleApiTodo
			},
			{
				run: (shown) =>
					standardBackend.updateTodoTitle(user, 'todo-1', 'Updated', 'org-1', shown, config),
				call: apiClientMocks.updateApiTodo
			},
			{
				run: (shown) => standardBackend.deleteTodo(user, 'todo-1', 'org-1', shown, config),
				call: apiClientMocks.deleteApiTodo
			}
		];

		for (const { run, call } of changes) {
			for (const shown of ['org-2', '']) {
				const error = await run(shown).catch((err: unknown) => err);
				expect(standardBackend.findErrorReason(error)).toBe('active_tenant_changed');
			}
			expect(call).not.toHaveBeenCalled();

			await run('org-1');
			expect(call).toHaveBeenCalledTimes(1);
			expect(call.mock.calls[0]?.[1]).toBe('org-1');
		}

		// The last membership was removed while the screen was open.
		apiClientMocks.resolveActiveTenantContext.mockResolvedValue({
			activeTenant: null,
			tenants: []
		});
		const error = await standardBackend
			.createTodo(user, 'Task', 'org-1', 'org-1', config)
			.catch((err: unknown) => err);
		expect(standardBackend.findErrorReason(error)).toBe('active_tenant_changed');
		apiClientMocks.resolveActiveTenantContext.mockReset();
	});

	it('reports a missing member, invitation, or task as not_found', () => {
		expect(
			standardBackend.findErrorReason(new ConnectError('Invitation not found', Code.NotFound))
		).toBe('not_found');
		expect(
			standardBackend.findErrorReason(new ConnectError('internal', Code.Internal))
		).toBeUndefined();
	});

	it('formats both ApiUnavailableError timeout and raw ConnectError DeadlineExceeded safely', () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const config = makeStandardConfig();

		const wrapped = new ApiUnavailableError(API_TIMEOUT_ERROR_MESSAGE, {
			cause: new ConnectError('internal timeout detail', Code.DeadlineExceeded)
		});
		expect(standardBackend.formatError(wrapped, config)).toBe(API_TIMEOUT_ERROR_MESSAGE);
		expect(standardBackend.formatError(wrapped, config)).not.toContain('internal-api.example');

		const raw = new ConnectError('upstream deadline exceeded', Code.DeadlineExceeded);
		expect(standardBackend.formatError(raw, config)).toBe(API_TIMEOUT_ERROR_MESSAGE);
		expect(errorSpy).toHaveBeenCalledWith('[api] request timed out:', raw);

		errorSpy.mockClear();
		const unconfigured = new ApiUnavailableError('Standard Connect RPC API is not configured.');
		expect(standardBackend.formatError(unconfigured, config)).toBe(
			'Standard Connect RPC API is not configured.'
		);
		expect(errorSpy).not.toHaveBeenCalled();

		errorSpy.mockRestore();
	});
});
