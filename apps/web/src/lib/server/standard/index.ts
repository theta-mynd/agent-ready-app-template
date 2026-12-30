import { Code, ConnectError } from '@connectrpc/connect';
import type { ServerConfig } from '../env.js';
import {
	type ActiveTenantResolution,
	type ApiCaller,
	type BackendAdapter,
	type InvitedAccessCheckResult,
	type TenantInvitation,
	type TenantMember,
	type TenantMembersLoadResult,
	type TenantRoleName,
	type TenantSummary,
	type TodoItem,
	type TodosLoadResult,
	UNCONFIGURED_LIGHT_DATASTORE
} from '../types.js';
import {
	API_TIMEOUT_ERROR_MESSAGE,
	type ApiCallOptions,
	ApiUnavailableError,
	createApiTodo,
	createRequestDeadline,
	deleteApiTodo,
	findApiErrorReason,
	getActiveTenant,
	inviteApiMember,
	listApiMembers,
	listApiTodos,
	listTenants,
	removeApiMember,
	resolveActiveTenantContext,
	revokeApiInvitation,
	toggleApiTodo,
	updateApiMemberRole,
	updateApiTodo
} from './api-client.js';
import { createStandardAuthSessionStore } from './auth-db.js';

function isLocalApiUrl(url: string): boolean {
	return url.startsWith('http://localhost') || url.startsWith('http://127.0.0.1');
}

class ActiveTenantChangedError extends Error {}

/**
 * Resolves the tenant that a change applies to, as the app shell resolves the active tenant.
 *
 * All tabs of a browser share the active-tenant cookie, so a screen can still show one tenant after
 * another tab has switched to a second one. `shownTenantId` is the tenant on the screen: when it is not
 * the active one, the change is refused instead of being applied to a tenant that the user was not
 * looking at. The submitted ID can only refuse a change; it never selects the tenant.
 */
async function resolveMutationTenantId(
	user: ApiCaller,
	preferredTenantId: string | null | undefined,
	shownTenantId: string,
	config: ServerConfig,
	options?: ApiCallOptions
): Promise<string> {
	const { activeTenant } = await resolveActiveTenantContext(
		user,
		preferredTenantId,
		config,
		options
	);
	if (!activeTenant || activeTenant.id !== shownTenantId) {
		throw new ActiveTenantChangedError('Another tenant is active than the one on the screen.');
	}
	return activeTenant.id;
}

/**
 * Standard architecture backend adapter (cloud-agnostic BFF -> Rust Connect RPC API -> PostgreSQL).
 *
 * Better Auth uses the dedicated `auth` schema pool (`auth-db.ts`). All business-domain
 * operations go exclusively through the internal Rust API (`api-client.ts`) — the BFF never
 * reads or writes business tables directly.
 *
 * This entire `standard/` directory (plus `src/lib/gen/`) is removed when initializing a Light
 * project via `bun run init --variant=light`.
 */
export const standardBackend: BackendAdapter = {
	variant: 'standard',
	authMode: 'postgres-db',

	createAuthSessionStore(config: ServerConfig) {
		return createStandardAuthSessionStore(config);
	},

	getHealth(config: ServerConfig) {
		return {
			status: 'ok',
			architecture: 'standard',
			api: config.apiConfigured ? 'configured' : 'unconfigured',
			authDb: config.authDatabaseConfigured ? 'configured' : 'unconfigured'
		};
	},

	getLightDatastoreStatus() {
		return UNCONFIGURED_LIGHT_DATASTORE;
	},

	async resolveTenantShellContext(
		user: ApiCaller,
		preferredTenantId: string | null | undefined,
		config: ServerConfig,
		prefetchedTenants?: TenantSummary[]
	): Promise<ActiveTenantResolution> {
		if (!config.apiConfigured) {
			return { activeTenant: null, tenants: [], resolved: false };
		}
		try {
			const callOptions: ApiCallOptions = {
				deadlineMs: createRequestDeadline(),
				...(prefetchedTenants ? { prefetchedTenants } : {})
			};
			const context = await resolveActiveTenantContext(
				user,
				preferredTenantId,
				config,
				callOptions
			);
			return {
				activeTenant: context.activeTenant,
				tenants: context.tenants,
				resolved: true
			};
		} catch (err) {
			// Allow shell layout to render even if the backend API is temporarily unavailable. Pages
			// that load no other API data show no error, so this log is the only trace of a stall.
			console.error('[api] active tenant unavailable:', err);
			return {
				activeTenant: null,
				tenants: [],
				resolved: false,
				error: standardBackend.formatError(err, config)
			};
		}
	},

	async checkInvitedUserAccess(
		user: ApiCaller,
		config: ServerConfig
	): Promise<InvitedAccessCheckResult> {
		if (!config.apiConfigured || user.emailVerified !== true) {
			return { allowed: false, tenants: [] };
		}
		const tenants = await listTenants(user, config, { deadlineMs: createRequestDeadline() });
		// Only an organization can invite. A personal tenant is left over from the time when the user was
		// on the allowlist, and must not keep the app open after the user was taken off it.
		return { allowed: tenants.some((tenant) => !tenant.isPersonal), tenants };
	},

	async loadTenantMembers(
		user: ApiCaller,
		preferredTenantId: string | null | undefined,
		config: ServerConfig
	): Promise<TenantMembersLoadResult> {
		if (!config.apiConfigured) {
			return {
				activeTenant: null,
				members: [],
				invitations: [],
				forbidden: false,
				connectionError: null
			};
		}

		try {
			const callOptions: ApiCallOptions = { deadlineMs: createRequestDeadline() };
			const { activeTenant } = await resolveActiveTenantContext(
				user,
				preferredTenantId,
				config,
				callOptions
			);
			if (!activeTenant) {
				return {
					activeTenant: null,
					members: [],
					invitations: [],
					forbidden: false,
					connectionError: null
				};
			}
			if (activeTenant.role !== 'owner' && activeTenant.role !== 'admin') {
				return {
					activeTenant,
					members: [],
					invitations: [],
					forbidden: true,
					connectionError: null
				};
			}
			const { members, invitations } = await listApiMembers(
				user,
				activeTenant.id,
				config,
				callOptions
			);
			return {
				activeTenant,
				members,
				invitations,
				forbidden: false,
				connectionError: null
			};
		} catch (err) {
			if (err instanceof ConnectError && err.code === Code.PermissionDenied) {
				return {
					activeTenant: null,
					members: [],
					invitations: [],
					forbidden: true,
					connectionError: null
				};
			}
			return {
				activeTenant: null,
				members: [],
				invitations: [],
				forbidden: false,
				connectionError: standardBackend.formatError(err, config)
			};
		}
	},

	async inviteTenantMember(
		user: ApiCaller,
		preferredTenantId: string | null | undefined,
		shownTenantId: string,
		email: string,
		role: TenantRoleName,
		config: ServerConfig
	): Promise<TenantInvitation> {
		const callOptions: ApiCallOptions = { deadlineMs: createRequestDeadline() };
		const tenantId = await resolveMutationTenantId(
			user,
			preferredTenantId,
			shownTenantId,
			config,
			callOptions
		);
		return inviteApiMember(user, tenantId, email, role, config, callOptions);
	},

	async revokeTenantInvitation(
		user: ApiCaller,
		preferredTenantId: string | null | undefined,
		shownTenantId: string,
		invitationId: string,
		config: ServerConfig
	): Promise<void> {
		const callOptions: ApiCallOptions = { deadlineMs: createRequestDeadline() };
		const tenantId = await resolveMutationTenantId(
			user,
			preferredTenantId,
			shownTenantId,
			config,
			callOptions
		);
		await revokeApiInvitation(user, tenantId, invitationId, config, callOptions);
	},

	async updateTenantMemberRole(
		user: ApiCaller,
		preferredTenantId: string | null | undefined,
		shownTenantId: string,
		targetUserId: string,
		role: TenantRoleName,
		config: ServerConfig
	): Promise<TenantMember> {
		const callOptions: ApiCallOptions = { deadlineMs: createRequestDeadline() };
		const tenantId = await resolveMutationTenantId(
			user,
			preferredTenantId,
			shownTenantId,
			config,
			callOptions
		);
		return updateApiMemberRole(user, tenantId, targetUserId, role, config, callOptions);
	},

	async removeTenantMember(
		user: ApiCaller,
		preferredTenantId: string | null | undefined,
		shownTenantId: string,
		targetUserId: string,
		config: ServerConfig
	): Promise<void> {
		const callOptions: ApiCallOptions = { deadlineMs: createRequestDeadline() };
		const tenantId = await resolveMutationTenantId(
			user,
			preferredTenantId,
			shownTenantId,
			config,
			callOptions
		);
		await removeApiMember(user, tenantId, targetUserId, config, callOptions);
	},

	findErrorReason(err: unknown): string | undefined {
		if (err instanceof ActiveTenantChangedError) {
			return 'active_tenant_changed';
		}
		const reason = findApiErrorReason(err);
		if (reason) {
			return reason;
		}
		return err instanceof ConnectError && err.code === Code.NotFound ? 'not_found' : undefined;
	},

	async loadTodos(
		user: ApiCaller | null,
		preferredTenantId: string | null | undefined,
		config: ServerConfig
	): Promise<TodosLoadResult> {
		if (!config.apiConfigured || !user) {
			return {
				architecture: 'standard',
				firestore: UNCONFIGURED_LIGHT_DATASTORE,
				apiConfigured: config.apiConfigured,
				activeTenant: null,
				tenants: [],
				todos: [],
				connectionError: null
			};
		}

		try {
			const callOptions: ApiCallOptions = { deadlineMs: createRequestDeadline() };
			const { activeTenant, tenants } = await resolveActiveTenantContext(
				user,
				preferredTenantId,
				config,
				callOptions
			);
			if (!activeTenant) {
				return {
					architecture: 'standard',
					firestore: UNCONFIGURED_LIGHT_DATASTORE,
					apiConfigured: true,
					activeTenant: null,
					tenants: [],
					todos: [],
					connectionError: null
				};
			}
			const todos = await listApiTodos(user, activeTenant.id, 50, config, callOptions);
			return {
				architecture: 'standard',
				firestore: UNCONFIGURED_LIGHT_DATASTORE,
				apiConfigured: true,
				activeTenant,
				tenants,
				todos,
				connectionError: null
			};
		} catch (err) {
			return {
				architecture: 'standard',
				firestore: UNCONFIGURED_LIGHT_DATASTORE,
				apiConfigured: config.apiConfigured,
				activeTenant: null,
				tenants: [],
				todos: [],
				connectionError: standardBackend.formatError(err, config)
			};
		}
	},

	async createTodo(
		user: ApiCaller,
		title: string,
		preferredTenantId: string | null | undefined,
		shownTenantId: string,
		config: ServerConfig
	): Promise<TodoItem> {
		const callOptions: ApiCallOptions = { deadlineMs: createRequestDeadline() };
		const tenantId = await resolveMutationTenantId(
			user,
			preferredTenantId,
			shownTenantId,
			config,
			callOptions
		);
		return createApiTodo(user, tenantId, title, config, callOptions);
	},

	async toggleTodo(
		user: ApiCaller,
		id: string,
		completed: boolean,
		preferredTenantId: string | null | undefined,
		shownTenantId: string,
		config: ServerConfig
	): Promise<void> {
		const callOptions: ApiCallOptions = { deadlineMs: createRequestDeadline() };
		const tenantId = await resolveMutationTenantId(
			user,
			preferredTenantId,
			shownTenantId,
			config,
			callOptions
		);
		await toggleApiTodo(user, tenantId, id, completed, config, callOptions);
	},

	async updateTodoTitle(
		user: ApiCaller,
		id: string,
		title: string,
		preferredTenantId: string | null | undefined,
		shownTenantId: string,
		config: ServerConfig
	): Promise<void> {
		const callOptions: ApiCallOptions = { deadlineMs: createRequestDeadline() };
		const tenantId = await resolveMutationTenantId(
			user,
			preferredTenantId,
			shownTenantId,
			config,
			callOptions
		);
		await updateApiTodo(user, tenantId, id, title, config, callOptions);
	},

	async deleteTodo(
		user: ApiCaller,
		id: string,
		preferredTenantId: string | null | undefined,
		shownTenantId: string,
		config: ServerConfig
	): Promise<void> {
		const callOptions: ApiCallOptions = { deadlineMs: createRequestDeadline() };
		const tenantId = await resolveMutationTenantId(
			user,
			preferredTenantId,
			shownTenantId,
			config,
			callOptions
		);
		await deleteApiTodo(user, tenantId, id, config, callOptions);
	},

	async verifyTenantSwitch(
		user: ApiCaller,
		tenantId: string,
		config: ServerConfig
	): Promise<TenantSummary> {
		const callOptions: ApiCallOptions = { deadlineMs: createRequestDeadline() };
		return getActiveTenant(user, tenantId, config, callOptions);
	},

	formatError(err: unknown, config: ServerConfig): string {
		if (err instanceof ApiUnavailableError) {
			if (err.cause !== undefined) {
				console.error('[api] unavailable:', err.cause);
			}
			return err.message;
		}
		if (err instanceof ConnectError && err.code === Code.DeadlineExceeded) {
			console.error('[api] request timed out:', err);
			return API_TIMEOUT_ERROR_MESSAGE;
		}
		if (err instanceof ConnectError && err.code === Code.PermissionDenied) {
			return 'You do not have permission to access the selected tenant.';
		}
		const detail = err instanceof Error ? err.message : String(err);
		if (isLocalApiUrl(config.apiBaseUrl)) {
			return `Could not reach the Standard Connect RPC API at ${config.apiBaseUrl}. Start PostgreSQL with "docker compose --profile standard up -d postgres" and run the Rust API server. (${detail})`;
		}
		console.error('[api] request failed:', err);
		return 'API request failed. Please try again later.';
	}
};
