import { error, fail } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import {
	findBackendErrorReason,
	formatBackendError,
	inviteTenantMember,
	loadTenantMembers,
	removeTenantMember,
	revokeTenantInvitation,
	updateTenantMemberRole
} from '#lib/server/backend.js';
import { getServerConfig, type ServerConfig } from '#lib/server/env.js';
import { ACTIVE_TENANT_COOKIE } from '#lib/server/todos-repo.js';
import { isValidEntityId, type TenantRoleName } from '#lib/server/types.js';
import type { Actions, PageServerLoad } from './$types';

function isValidRole(value: string): value is TenantRoleName {
	return value === 'owner' || value === 'admin' || value === 'member';
}

function isValidEmail(value: string): boolean {
	if (value.length < 3 || value.length > 254) return false;
	const parts = value.split('@');
	if (parts.length !== 2) return false;
	const [local, domain] = parts;
	return Boolean(local && domain?.includes('.'));
}

function mapMemberActionError(
	err: unknown,
	config: ServerConfig
): { status: 403 | 404 | 409 | 503; error: string } {
	const reason = findBackendErrorReason(err, config);
	switch (reason) {
		case 'personal_tenant':
			return { status: 403, error: m.members_err_personal_tenant() };
		case 'owner_role_requires_owner':
			return { status: 403, error: m.members_err_owner_role_requires_owner() };
		case 'already_member':
			return { status: 409, error: m.members_err_already_member() };
		case 'already_invited':
			return { status: 409, error: m.members_err_already_invited() };
		case 'last_owner':
			return { status: 409, error: m.members_err_last_owner() };
		case 'active_tenant_changed':
			return { status: 409, error: m.tenant_err_active_changed() };
		case 'not_found':
			return { status: 404, error: m.members_err_not_found() };
		default:
			return { status: 503, error: formatBackendError(err, config) };
	}
}

export const load: PageServerLoad = async ({ locals, cookies, parent }) => {
	const config = getServerConfig();
	if (config.architectureVariant !== 'standard') {
		error(404, 'Not Found');
	}
	if (!locals.user) {
		error(401, 'Unauthorized');
	}

	// Run again whenever the app shell does, so that both always show the same tenant.
	await parent();
	const preferredTenantId = cookies?.get(ACTIVE_TENANT_COOKIE) ?? null;
	const result = await loadTenantMembers(locals.user, preferredTenantId, config);
	return {
		...result,
		currentUserId: locals.user.id
	};
};

export const actions: Actions = {
	invite: async ({ request, locals, cookies }) => {
		if (!locals.user) {
			return fail(401, { action: 'invite', error: m.todos_err_unauthorized() });
		}
		const config = getServerConfig();
		if (config.architectureVariant !== 'standard') {
			return fail(404, { action: 'invite', error: m.members_err_standard_only() });
		}

		const data = await request.formData();
		const email = String(data.get('email') ?? '')
			.trim()
			.toLowerCase();
		const role = String(data.get('role') ?? '').trim();
		if (!isValidEmail(email)) {
			return fail(400, { action: 'invite', error: m.members_err_invalid_email() });
		}
		if (!isValidRole(role)) {
			return fail(400, { action: 'invite', error: m.members_err_invalid_role() });
		}

		const preferredTenantId = cookies?.get(ACTIVE_TENANT_COOKIE) ?? null;
		const shownTenantId = String(data.get('tenantId') ?? '').trim();
		try {
			await inviteTenantMember(locals.user, preferredTenantId, shownTenantId, email, role, config);
			return { action: 'invite', ok: true, message: m.members_invite_success({ email }) };
		} catch (err) {
			const mapped = mapMemberActionError(err, config);
			return fail(mapped.status, { action: 'invite', error: mapped.error });
		}
	},

	revokeInvitation: async ({ request, locals, cookies }) => {
		if (!locals.user) {
			return fail(401, { action: 'revokeInvitation', error: m.todos_err_unauthorized() });
		}
		const config = getServerConfig();
		if (config.architectureVariant !== 'standard') {
			return fail(404, { action: 'revokeInvitation', error: m.members_err_standard_only() });
		}

		const data = await request.formData();
		const invitationId = String(data.get('invitationId') ?? '').trim();
		if (!isValidEntityId(invitationId)) {
			return fail(400, { action: 'revokeInvitation', error: m.members_err_invalid_invitation() });
		}

		const preferredTenantId = cookies?.get(ACTIVE_TENANT_COOKIE) ?? null;
		const shownTenantId = String(data.get('tenantId') ?? '').trim();
		try {
			await revokeTenantInvitation(
				locals.user,
				preferredTenantId,
				shownTenantId,
				invitationId,
				config
			);
			return { action: 'revokeInvitation', ok: true, message: m.members_revoke_success() };
		} catch (err) {
			const mapped = mapMemberActionError(err, config);
			return fail(mapped.status, { action: 'revokeInvitation', error: mapped.error });
		}
	},

	updateRole: async ({ request, locals, cookies }) => {
		if (!locals.user) {
			return fail(401, { action: 'updateRole', error: m.todos_err_unauthorized() });
		}
		const config = getServerConfig();
		if (config.architectureVariant !== 'standard') {
			return fail(404, { action: 'updateRole', error: m.members_err_standard_only() });
		}

		const data = await request.formData();
		const userId = String(data.get('userId') ?? '').trim();
		const role = String(data.get('role') ?? '').trim();
		if (!userId) {
			return fail(400, { action: 'updateRole', error: m.members_err_invalid_member() });
		}
		if (!isValidRole(role)) {
			return fail(400, { action: 'updateRole', error: m.members_err_invalid_role() });
		}

		const preferredTenantId = cookies?.get(ACTIVE_TENANT_COOKIE) ?? null;
		const shownTenantId = String(data.get('tenantId') ?? '').trim();
		try {
			await updateTenantMemberRole(
				locals.user,
				preferredTenantId,
				shownTenantId,
				userId,
				role,
				config
			);
			return { action: 'updateRole', ok: true, message: m.members_role_updated() };
		} catch (err) {
			const mapped = mapMemberActionError(err, config);
			return fail(mapped.status, { action: 'updateRole', error: mapped.error });
		}
	},

	remove: async ({ request, locals, cookies }) => {
		if (!locals.user) {
			return fail(401, { action: 'remove', error: m.todos_err_unauthorized() });
		}
		const config = getServerConfig();
		if (config.architectureVariant !== 'standard') {
			return fail(404, { action: 'remove', error: m.members_err_standard_only() });
		}

		const data = await request.formData();
		const userId = String(data.get('userId') ?? '').trim();
		if (!userId) {
			return fail(400, { action: 'remove', error: m.members_err_invalid_member() });
		}

		const preferredTenantId = cookies?.get(ACTIVE_TENANT_COOKIE) ?? null;
		const shownTenantId = String(data.get('tenantId') ?? '').trim();
		try {
			await removeTenantMember(locals.user, preferredTenantId, shownTenantId, userId, config);
			return { action: 'remove', ok: true, message: m.members_remove_success() };
		} catch (err) {
			const mapped = mapMemberActionError(err, config);
			return fail(mapped.status, { action: 'remove', error: mapped.error });
		}
	}
};
