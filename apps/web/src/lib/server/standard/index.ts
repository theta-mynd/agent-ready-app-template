import { Code, ConnectError } from '@connectrpc/connect';
import type { ServerConfig } from '../env.js';
import {
	type ApiCaller,
	type BackendAdapter,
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
	getActiveTenant,
	listApiTodos,
	resolveActiveTenantContext,
	toggleApiTodo,
	updateApiTodo
} from './api-client.js';
import { createStandardAuthSessionStore } from './auth-db.js';

function isLocalApiUrl(url: string): boolean {
	return url.startsWith('http://localhost') || url.startsWith('http://127.0.0.1');
}

async function resolveMutationTenantId(
	user: ApiCaller,
	preferredTenantId: string | null | undefined,
	config: ServerConfig,
	options?: ApiCallOptions
): Promise<string> {
	const { activeTenant } = await resolveActiveTenantContext(
		user,
		preferredTenantId,
		config,
		options
	);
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

	async resolveOptionalActiveTenant(
		user: ApiCaller,
		preferredTenantId: string | null | undefined,
		config: ServerConfig
	): Promise<TenantSummary | null> {
		if (!config.apiConfigured) {
			return null;
		}
		try {
			const callOptions: ApiCallOptions = { deadlineMs: createRequestDeadline() };
			const context = await resolveActiveTenantContext(
				user,
				preferredTenantId,
				config,
				callOptions
			);
			return context.activeTenant;
		} catch (err) {
			// Allow shell layout to render even if the backend API is temporarily unavailable. Pages
			// that load no other API data show no error, so this log is the only trace of a stall.
			console.error('[api] active tenant unavailable:', err);
			return null;
		}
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
		config: ServerConfig
	): Promise<TodoItem> {
		const callOptions: ApiCallOptions = { deadlineMs: createRequestDeadline() };
		const tenantId = await resolveMutationTenantId(user, preferredTenantId, config, callOptions);
		return createApiTodo(user, tenantId, title, config, callOptions);
	},

	async toggleTodo(
		user: ApiCaller,
		id: string,
		completed: boolean,
		preferredTenantId: string | null | undefined,
		config: ServerConfig
	): Promise<void> {
		const callOptions: ApiCallOptions = { deadlineMs: createRequestDeadline() };
		const tenantId = await resolveMutationTenantId(user, preferredTenantId, config, callOptions);
		await toggleApiTodo(user, tenantId, id, completed, config, callOptions);
	},

	async updateTodoTitle(
		user: ApiCaller,
		id: string,
		title: string,
		preferredTenantId: string | null | undefined,
		config: ServerConfig
	): Promise<void> {
		const callOptions: ApiCallOptions = { deadlineMs: createRequestDeadline() };
		const tenantId = await resolveMutationTenantId(user, preferredTenantId, config, callOptions);
		await updateApiTodo(user, tenantId, id, title, config, callOptions);
	},

	async deleteTodo(
		user: ApiCaller,
		id: string,
		preferredTenantId: string | null | undefined,
		config: ServerConfig
	): Promise<void> {
		const callOptions: ApiCallOptions = { deadlineMs: createRequestDeadline() };
		const tenantId = await resolveMutationTenantId(user, preferredTenantId, config, callOptions);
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
