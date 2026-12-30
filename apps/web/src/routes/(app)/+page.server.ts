import { fail } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { getLightDatastoreStatus } from '#lib/server/backend.js';
import { getServerConfig } from '#lib/server/env.js';
import {
	formatTodosBackendError,
	isValidTodoId,
	setActiveTenantCookie,
	verifyUserTenantSwitch
} from '#lib/server/todos-repo.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
	const config = getServerConfig();
	return {
		architectureVariant: config.architectureVariant ?? 'light',
		authMode: locals.authMode,
		accessMode: config.authAccessMode,
		firestore: getLightDatastoreStatus(config),
		standardStatus: {
			apiConfigured: config.apiConfigured,
			authDbConfigured: config.authDatabaseConfigured
		}
	};
};

export const actions: Actions = {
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
