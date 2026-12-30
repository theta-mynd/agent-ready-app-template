import { isActionFailure } from '@sveltejs/kit';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '#lib/server/env.js';
import type { BackendAdapter } from '#lib/server/types.js';

const { getServerConfigMock, adapterMock, getBackendAdapterMock } = vi.hoisted(() => {
	const adapter: BackendAdapter = {
		variant: 'standard',
		authMode: 'postgres-db',
		createAuthSessionStore: vi.fn(),
		getHealth: vi.fn(),
		getLightDatastoreStatus: vi.fn(),
		resolveTenantShellContext: vi.fn(),
		checkInvitedUserAccess: vi.fn(),
		loadTenantMembers: vi.fn(),
		inviteTenantMember: vi.fn(),
		revokeTenantInvitation: vi.fn(),
		updateTenantMemberRole: vi.fn(),
		removeTenantMember: vi.fn(),
		findErrorReason: vi.fn(),
		loadTodos: vi.fn(),
		createTodo: vi.fn(),
		toggleTodo: vi.fn(),
		updateTodoTitle: vi.fn(),
		deleteTodo: vi.fn(),
		verifyTenantSwitch: vi.fn(),
		formatError: vi.fn((err: unknown) => (err instanceof Error ? err.message : String(err)))
	};
	return {
		getServerConfigMock: vi.fn<() => ServerConfig>(),
		adapterMock: adapter,
		getBackendAdapterMock: vi.fn(() => adapter)
	};
});

vi.mock('#lib/server/env.js', () => ({
	getServerConfig: getServerConfigMock
}));

vi.mock('#lib/server/backend.js', () => ({
	getBackendAdapter: getBackendAdapterMock,
	findBackendErrorReason: (err: unknown) => adapterMock.findErrorReason(err),
	formatBackendError: (err: unknown, config: ServerConfig) => adapterMock.formatError(err, config),
	loadTenantMembers: (...args: Parameters<BackendAdapter['loadTenantMembers']>) =>
		adapterMock.loadTenantMembers(...args),
	inviteTenantMember: (...args: Parameters<BackendAdapter['inviteTenantMember']>) =>
		adapterMock.inviteTenantMember(...args),
	revokeTenantInvitation: (...args: Parameters<BackendAdapter['revokeTenantInvitation']>) =>
		adapterMock.revokeTenantInvitation(...args),
	updateTenantMemberRole: (...args: Parameters<BackendAdapter['updateTenantMemberRole']>) =>
		adapterMock.updateTenantMemberRole(...args),
	removeTenantMember: (...args: Parameters<BackendAdapter['removeTenantMember']>) =>
		adapterMock.removeTenantMember(...args),
	getLightDatastoreStatus: () => adapterMock.getLightDatastoreStatus({} as ServerConfig)
}));

import { actions as homeActions } from '../../src/routes/(app)/+page.server.js';
import { load as noTenantLoad } from '../../src/routes/(app)/no-tenant/+page.server.js';
import { actions, load } from '../../src/routes/(app)/settings/members/+page.server.js';

function makeConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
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
		authDatabaseUrl: 'postgres://auth_user:pw@localhost:5432/app',
		authDatabaseConfigured: true,
		apiBaseUrl: 'http://localhost:8080',
		apiConfigured: true,
		apiAudience: '',
		internalApiJwtSecret: 'b'.repeat(32),
		internalApiJwtSecretConfigured: true,
		...overrides
	};
}

function makeActionEvent(formEntries: Record<string, string>, userId: string | null = 'user-1') {
	const formData = new FormData();
	for (const [k, v] of Object.entries(formEntries)) {
		formData.set(k, v);
	}
	const setMock = vi.fn();
	return {
		request: { formData: async () => formData },
		cookies: { get: () => 'tenant-1', set: setMock },
		locals: {
			user: userId ? { id: userId, email: 'owner@example.com', name: 'Owner' } : null,
			session: null,
			authMode: 'postgres-db' as const,
			isAuthorized: Boolean(userId)
		},
		setMock
	};
}

describe('settings/members, no-tenant, and home switchTenant', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		getServerConfigMock.mockReturnValue(makeConfig());
	});

	it('returns 404 on settings/members load in Light mode and loads members in Standard mode', async () => {
		getServerConfigMock.mockReturnValue(makeConfig({ architectureVariant: 'light' }));
		await expect(
			load({
				locals: { user: { id: 'u1', email: 'a@example.com' } },
				cookies: { get: () => undefined }
			} as unknown as Parameters<typeof load>[0])
		).rejects.toMatchObject({ status: 404 });

		getServerConfigMock.mockReturnValue(makeConfig({ architectureVariant: 'standard' }));
		vi.mocked(adapterMock.loadTenantMembers).mockResolvedValueOnce({
			activeTenant: {
				id: 't-1',
				name: 'Acme',
				slug: 'acme',
				role: 'owner',
				isPersonal: false,
				createdAt: '2026-01-01T00:00:00.000Z'
			},
			members: [],
			invitations: [],
			forbidden: false,
			connectionError: null
		});
		const res = await load({
			locals: { user: { id: 'u1', email: 'a@example.com' } },
			cookies: { get: () => 't-1' },
			parent: async () => ({})
		} as unknown as Parameters<typeof load>[0]);
		expect(res).toBeTruthy();
		if (!res) throw new Error('expected load result');
		expect(res.currentUserId).toBe('u1');
		expect(res.activeTenant?.name).toBe('Acme');
	});

	it('maps ErrorReason values to localized HTTP statuses across member actions', async () => {
		const reasonCases: Array<[string, number, 'invite' | 'remove', () => Promise<unknown>]> = [
			[
				'personal_tenant',
				403,
				'invite',
				async () =>
					actions.invite(
						makeActionEvent({ email: 'bob@example.com', role: 'member' }) as unknown as Parameters<
							typeof actions.invite
						>[0]
					)
			],
			[
				'owner_role_requires_owner',
				403,
				'invite',
				async () =>
					actions.invite(
						makeActionEvent({ email: 'bob@example.com', role: 'owner' }) as unknown as Parameters<
							typeof actions.invite
						>[0]
					)
			],
			[
				'already_member',
				409,
				'invite',
				async () =>
					actions.invite(
						makeActionEvent({ email: 'bob@example.com', role: 'member' }) as unknown as Parameters<
							typeof actions.invite
						>[0]
					)
			],
			[
				'already_invited',
				409,
				'invite',
				async () =>
					actions.invite(
						makeActionEvent({ email: 'bob@example.com', role: 'member' }) as unknown as Parameters<
							typeof actions.invite
						>[0]
					)
			],
			[
				'last_owner',
				409,
				'remove',
				async () =>
					actions.remove(
						makeActionEvent({ userId: 'u-owner' }) as unknown as Parameters<
							typeof actions.remove
						>[0]
					)
			],
			[
				'active_tenant_changed',
				409,
				'invite',
				async () =>
					actions.invite(
						makeActionEvent({ email: 'bob@example.com', role: 'member' }) as unknown as Parameters<
							typeof actions.invite
						>[0]
					)
			],
			[
				'not_found',
				404,
				'remove',
				async () =>
					actions.remove(
						makeActionEvent({ userId: 'u-gone' }) as unknown as Parameters<typeof actions.remove>[0]
					)
			]
		];

		for (const [reason, expectedStatus, target, run] of reasonCases) {
			if (target === 'invite') {
				vi.mocked(adapterMock.inviteTenantMember).mockRejectedValueOnce(new Error(reason));
			} else {
				vi.mocked(adapterMock.removeTenantMember).mockRejectedValueOnce(new Error(reason));
			}
			vi.mocked(adapterMock.findErrorReason).mockReturnValueOnce(reason);

			const result = await run();
			expect(isActionFailure(result) && result.status, reason).toBe(expectedStatus);
		}
	});

	it('handles valid invite, revokeInvitation, updateRole, and remove actions', async () => {
		vi.mocked(adapterMock.inviteTenantMember).mockResolvedValueOnce({
			id: 'inv-1',
			tenantId: 'tenant-1',
			email: 'bob@example.com',
			role: 'admin',
			invitedByUserId: 'user-1',
			createdAt: '2026-01-01T00:00:00.000Z'
		});
		const invited = await actions.invite(
			makeActionEvent({
				tenantId: 'tenant-shown',
				email: 'Bob@Example.com',
				role: 'admin'
			}) as unknown as Parameters<typeof actions.invite>[0]
		);
		expect(invited).toMatchObject({ action: 'invite', ok: true });
		expect(adapterMock.inviteTenantMember).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'user-1' }),
			'tenant-1',
			'tenant-shown',
			'bob@example.com',
			'admin',
			expect.anything()
		);

		vi.mocked(adapterMock.revokeTenantInvitation).mockResolvedValueOnce(undefined);
		const revoked = await actions.revokeInvitation(
			makeActionEvent({ tenantId: 'tenant-shown', invitationId: 'inv-1' }) as unknown as Parameters<
				typeof actions.revokeInvitation
			>[0]
		);
		expect(revoked).toMatchObject({ action: 'revokeInvitation', ok: true });
		expect(adapterMock.revokeTenantInvitation).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'user-1' }),
			'tenant-1',
			'tenant-shown',
			'inv-1',
			expect.anything()
		);

		vi.mocked(adapterMock.updateTenantMemberRole).mockResolvedValueOnce({
			userId: 'u-2',
			email: 'bob@example.com',
			displayName: 'Bob',
			role: 'member',
			createdAt: '2026-01-01T00:00:00.000Z'
		});
		const updated = await actions.updateRole(
			makeActionEvent({
				tenantId: 'tenant-shown',
				userId: 'u-2',
				role: 'member'
			}) as unknown as Parameters<typeof actions.updateRole>[0]
		);
		expect(updated).toMatchObject({ action: 'updateRole', ok: true });
		expect(adapterMock.updateTenantMemberRole).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'user-1' }),
			'tenant-1',
			'tenant-shown',
			'u-2',
			'member',
			expect.anything()
		);

		vi.mocked(adapterMock.removeTenantMember).mockResolvedValueOnce(undefined);
		const removed = await actions.remove(
			makeActionEvent({ tenantId: 'tenant-shown', userId: 'u-2' }) as unknown as Parameters<
				typeof actions.remove
			>[0]
		);
		expect(removed).toMatchObject({ action: 'remove', ok: true });
		expect(adapterMock.removeTenantMember).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'user-1' }),
			'tenant-1',
			'tenant-shown',
			'u-2',
			expect.anything()
		);
	});

	it('redirects /no-tenant to / when user already belongs to a tenant', async () => {
		await expect(
			noTenantLoad({
				parent: async () => ({ hasNoTenant: false, user: { email: 'a@example.com' } })
			} as unknown as Parameters<typeof noTenantLoad>[0])
		).rejects.toMatchObject({ status: 302, location: '/' });

		await expect(
			noTenantLoad({
				parent: async () => ({ hasNoTenant: true, user: { email: 'a@example.com' } })
			} as unknown as Parameters<typeof noTenantLoad>[0])
		).resolves.toEqual({ email: 'a@example.com' });
	});

	it('supports switchTenant action on root app route', async () => {
		vi.mocked(adapterMock.verifyTenantSwitch).mockResolvedValueOnce({
			id: '22222222-2222-4222-8222-222222222222',
			name: 'Acme',
			slug: 'acme',
			role: 'owner',
			isPersonal: false,
			createdAt: '2026-01-01T00:00:00.000Z'
		});
		const evt = makeActionEvent({ tenantId: '22222222-2222-4222-8222-222222222222' });
		const res = await homeActions.switchTenant(
			evt as unknown as Parameters<typeof homeActions.switchTenant>[0]
		);
		expect(res).toEqual({
			action: 'switchTenant',
			ok: true,
			tenantId: '22222222-2222-4222-8222-222222222222'
		});
		expect(evt.setMock).toHaveBeenCalledWith(
			'active_tenant_id',
			'22222222-2222-4222-8222-222222222222',
			expect.objectContaining({ httpOnly: true, sameSite: 'lax', path: '/' })
		);
	});
});
