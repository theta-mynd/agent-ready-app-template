// The API clients of a screen. They read and change the tenant that the screen shows.
import { Code, ConnectError } from '@connectrpc/connect';
import { error, type RequestEvent, redirect } from '@sveltejs/kit';
import { getServerConfig, type ServerConfig } from './env.js';
import {
	createApiClients,
	createRequestDeadline,
	resolveActiveTenantContext
} from './standard/api-client.js';
import { ACTIVE_TENANT_COOKIE } from './todos-repo.js';
import type { ApiCaller } from './types.js';

export type ApiClients = ReturnType<typeof createApiClients> & { tenantId?: string };

type ActionEvent = Pick<RequestEvent, 'locals' | 'cookies'>;
type LoadEvent = ActionEvent & {
	parent: () => Promise<{ activeTenant: { id: string } | null }>;
};

/**
 * - In `load`: `const api = await tenantClients(event);`
 * - In an action: `const api = await tenantClients(event, form.get('tenantId'));`. Its form has
 *   `<input type="hidden" name="tenantId" value={data.activeTenant?.id ?? ''} />`. All tabs share
 *   the active tenant. When another tab has switched it since, the result is `null`: the user was
 *   not looking at that tenant. Then change nothing, keep the input, and return `fail(409, ...)`
 *   with `m.tenant_err_active_changed()` as the message.
 * - In a `+server.ts`: as in an action, with the ID from the query or a header.
 *
 * `api.tenantId` is the tenant that this server has confirmed. Write it, with the name of the
 * operation, in the log of a call that failed.
 *
 * If the API does not tell the active tenant, every call of the clients fails as if it did not
 * answer. Call this outside of `try`: it can redirect.
 */
export async function tenantClients(event: LoadEvent): Promise<ApiClients>;
export async function tenantClients(
	event: ActionEvent,
	shown: FormDataEntryValue | null
): Promise<ApiClients | null>;
export async function tenantClients(
	event: LoadEvent | ActionEvent,
	shown?: FormDataEntryValue | null
): Promise<ApiClients | null> {
	const { locals, cookies } = event;
	if ('parent' in event) {
		const { activeTenant } = await event.parent();
		if (!locals.user) redirect(302, '/login');
		return activeTenant ? clientsOf(locals.user, activeTenant.id) : failing(locals.user);
	}
	if (!locals.user) redirect(303, '/login');
	if (typeof shown !== 'string') error(400, 'The form has no field tenantId.');
	try {
		const preferred = cookies.get(ACTIVE_TENANT_COOKIE);
		const { activeTenant } = await resolveActiveTenantContext(locals.user, preferred, undefined, {
			deadlineMs: createRequestDeadline()
		});
		return activeTenant?.id === shown ? clientsOf(locals.user, shown) : null;
	} catch (cause) {
		console.error('[api] active tenant unavailable:', cause);
		return failing(locals.user);
	}
}

const clientsOf = (user: ApiCaller, tenantId: string): ApiClients => ({
	...createApiClients(user, tenantId),
	tenantId
});

/** Without a tenant, the API would pick one by itself. So these clients do not call it. */
function failing(user: ApiCaller): ApiClients {
	const refuse = async () => {
		throw new ConnectError('The API did not tell the active tenant.', Code.Unavailable);
	};
	// Use an offline dummy HTTP config so `createApiClients` never throws on unset `API_BASE_URL`
	// and its auth interceptor never contacts the GCP metadata server before `refuse` runs.
	const offlineConfig: ServerConfig = {
		...getServerConfig(),
		apiConfigured: true,
		apiBaseUrl: 'http://unavailable.invalid',
		apiAudience: '',
		internalApiJwtSecret: '0'.repeat(32)
	};
	return createApiClients(user, null, offlineConfig, {
		fetch: refuse as unknown as typeof fetch
	});
}
