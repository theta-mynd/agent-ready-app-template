import { fail } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { findBackendErrorReason } from '#lib/server/backend.js';
import { getServerConfig, type ServerConfig } from '#lib/server/env.js';
import {
	ACTIVE_TENANT_COOKIE,
	createUserTodo,
	deleteUserTodo,
	formatTodosBackendError,
	isValidTodoId,
	loadUserTodos,
	setActiveTenantCookie,
	toggleUserTodo,
	updateUserTodoTitle,
	verifyUserTenantSwitch
} from '#lib/server/todos-repo.js';
import type { Actions, PageServerLoad } from './$types';

const MAX_TITLE_LENGTH = 200;

function mapTodoActionError(
	err: unknown,
	config: ServerConfig
): { status: 404 | 409 | 503; error: string } {
	switch (findBackendErrorReason(err, config)) {
		case 'active_tenant_changed':
			return { status: 409, error: m.tenant_err_active_changed() };
		case 'not_found':
			return { status: 404, error: m.todos_err_not_found() };
		default:
			return { status: 503, error: formatTodosBackendError(err, config) };
	}
}

export const load: PageServerLoad = async ({ locals, cookies, parent }) => {
	// Run again whenever the app shell does, so that both always show the same tenant.
	await parent();
	const preferredTenantId = cookies?.get(ACTIVE_TENANT_COOKIE) ?? null;
	return loadUserTodos(locals.user, preferredTenantId);
};

export const actions: Actions = {
	create: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { action: 'create', error: m.todos_err_unauthorized() });

		const data = await request.formData();
		const title = String(data.get('title') ?? '').trim();
		if (!title) {
			return fail(400, { action: 'create', error: m.todos_err_enter_title() });
		}
		if (title.length > MAX_TITLE_LENGTH) {
			return fail(400, {
				action: 'create',
				error: m.todos_err_title_too_long({ max: String(MAX_TITLE_LENGTH) })
			});
		}

		const config = getServerConfig();
		const preferredTenantId = cookies?.get(ACTIVE_TENANT_COOKIE) ?? null;
		const shownTenantId = String(data.get('tenantId') ?? '').trim();
		try {
			await createUserTodo(locals.user, title, preferredTenantId, shownTenantId, config);
			return { action: 'create', ok: true };
		} catch (err) {
			const { status, error } = mapTodoActionError(err, config);
			return fail(status, { action: 'create', error });
		}
	},

	toggle: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { action: 'toggle', error: m.todos_err_unauthorized() });

		const data = await request.formData();
		const id = String(data.get('id') ?? '').trim();
		const nextCompleted = String(data.get('completed') ?? '') === 'true';
		if (!isValidTodoId(id)) {
			return fail(400, { action: 'toggle', error: m.todos_err_invalid_id() });
		}

		const config = getServerConfig();
		const preferredTenantId = cookies?.get(ACTIVE_TENANT_COOKIE) ?? null;
		const shownTenantId = String(data.get('tenantId') ?? '').trim();
		try {
			await toggleUserTodo(
				locals.user,
				id,
				nextCompleted,
				preferredTenantId,
				shownTenantId,
				config
			);
			return { action: 'toggle', ok: true };
		} catch (err) {
			const { status, error } = mapTodoActionError(err, config);
			return fail(status, { action: 'toggle', error });
		}
	},

	update: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { action: 'update', error: m.todos_err_unauthorized() });

		const data = await request.formData();
		const id = String(data.get('id') ?? '').trim();
		const title = String(data.get('title') ?? '').trim();
		if (!isValidTodoId(id)) {
			return fail(400, { action: 'update', error: m.todos_err_invalid_id() });
		}
		if (!title) {
			return fail(400, { action: 'update', error: m.todos_err_id_and_title_required() });
		}
		if (title.length > MAX_TITLE_LENGTH) {
			return fail(400, {
				action: 'update',
				error: m.todos_err_title_too_long({ max: String(MAX_TITLE_LENGTH) })
			});
		}

		const config = getServerConfig();
		const preferredTenantId = cookies?.get(ACTIVE_TENANT_COOKIE) ?? null;
		const shownTenantId = String(data.get('tenantId') ?? '').trim();
		try {
			await updateUserTodoTitle(locals.user, id, title, preferredTenantId, shownTenantId, config);
			return { action: 'update', ok: true };
		} catch (err) {
			const { status, error } = mapTodoActionError(err, config);
			return fail(status, { action: 'update', error });
		}
	},

	delete: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { action: 'delete', error: m.todos_err_unauthorized() });

		const data = await request.formData();
		const id = String(data.get('id') ?? '').trim();
		if (!isValidTodoId(id)) {
			return fail(400, { action: 'delete', error: m.todos_err_invalid_id() });
		}

		const config = getServerConfig();
		const preferredTenantId = cookies?.get(ACTIVE_TENANT_COOKIE) ?? null;
		const shownTenantId = String(data.get('tenantId') ?? '').trim();
		try {
			await deleteUserTodo(locals.user, id, preferredTenantId, shownTenantId, config);
			return { action: 'delete', ok: true };
		} catch (err) {
			const { status, error } = mapTodoActionError(err, config);
			return fail(status, { action: 'delete', error });
		}
	},

	switchTenant: async ({ request, locals, cookies }) => {
		if (!locals.user) {
			return fail(401, { action: 'switchTenant', error: m.todos_err_unauthorized() });
		}

		const config = getServerConfig();
		if (config.architectureVariant !== 'standard') {
			return fail(400, {
				action: 'switchTenant',
				error: m.todos_err_tenant_switch_standard_only()
			});
		}

		const data = await request.formData();
		const tenantId = String(data.get('tenantId') ?? '').trim();
		if (!isValidTodoId(tenantId)) {
			return fail(400, { action: 'switchTenant', error: m.todos_err_invalid_tenant_id() });
		}

		try {
			const verified = await verifyUserTenantSwitch(locals.user, tenantId, config);
			setActiveTenantCookie(cookies, verified.id, config);
			return { action: 'switchTenant', ok: true, tenantId: verified.id };
		} catch (err) {
			return fail(503, {
				action: 'switchTenant',
				error: formatTodosBackendError(err, config)
			});
		}
	}
};
