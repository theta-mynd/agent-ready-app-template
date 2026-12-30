import { type Timestamp, timestampDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, createClient, type Interceptor } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-web';
import { ErrorReasonSchema } from '#lib/gen/common/v1/error_pb.js';
import {
	type TenantInvitation as ProtoTenantInvitation,
	type TenantMember as ProtoTenantMember,
	type Tenant,
	TenantRole,
	TenantService
} from '#lib/gen/tenant/v1/tenant_pb.js';
import { type Todo, TodoService } from '#lib/gen/todo/v1/todo_pb.js';
// arat:module:web-api-client-imports
import { getServerConfig, type ServerConfig } from '../env.js';
import type {
	ActiveTenantContext,
	ApiCaller,
	TenantInvitation,
	TenantMember,
	TenantRoleName,
	TenantSummary
} from '../types.js';
import { getGcpIdToken } from './gcp-id-token.js';
import { signInternalUserToken } from './internal-jwt.js';

export type { ActiveTenantContext, ApiCaller, TenantSummary } from '../types.js';

export interface StandardTodoItem {
	id: string;
	tenantId: string;
	createdByUserId: string;
	title: string;
	completed: boolean;
	createdAt: string;
	updatedAt: string;
}

/**
 * Longer than the API waits for a database connection (`ACQUIRE_TIMEOUT` in `apps/api/src/db.rs`,
 * 8 s), so that a database outage arrives as `Code.Unavailable` instead of a timeout.
 */
export const DEFAULT_API_CALL_TIMEOUT_MS = 10_000;
export const DEFAULT_API_REQUEST_BUDGET_MS = 15_000;
export const API_TIMEOUT_ERROR_MESSAGE = 'The API request timed out. Please try again later.';
export const API_UNAVAILABLE_ERROR_MESSAGE =
	'The API is temporarily unavailable. Please try again later.';

export interface ApiCallOptions {
	timeoutMs?: number;
	deadlineMs?: number;
	signal?: AbortSignal;
	nowMs?: () => number;
	fetch?: typeof fetch;
	prefetchedTenants?: TenantSummary[];
}

export class ApiUnavailableError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = 'ApiUnavailableError';
	}
}

export function createRequestDeadline(
	budgetMs = DEFAULT_API_REQUEST_BUDGET_MS,
	nowMs: () => number = Date.now
): number {
	return nowMs() + budgetMs;
}

export function resolveRemainingTimeoutMs(options?: ApiCallOptions): number {
	const rawPerCall = options?.timeoutMs ?? DEFAULT_API_CALL_TIMEOUT_MS;
	const perCall = Math.floor(rawPerCall);
	if (!Number.isFinite(perCall) || perCall <= 0) {
		throw new ApiUnavailableError(API_TIMEOUT_ERROR_MESSAGE, {
			cause: new Error(`RPC not started: invalid timeoutMs (${rawPerCall}).`)
		});
	}

	if (options?.deadlineMs === undefined) {
		return perCall;
	}

	const nowMs = (options.nowMs ?? Date.now)();
	const remaining = Math.floor(options.deadlineMs - nowMs);
	if (!Number.isFinite(remaining) || remaining <= 0) {
		throw new ApiUnavailableError(API_TIMEOUT_ERROR_MESSAGE, {
			cause: new Error(`RPC not started: request budget exhausted (${remaining} ms remaining).`)
		});
	}

	return Math.min(perCall, remaining);
}

/**
 * Extracts the first non-empty `common.v1.ErrorReason.reason` attached to a `ConnectError`,
 * allowing callers to branch or localize errors without parsing English messages.
 */
export function findApiErrorReason(err: unknown): string | undefined {
	if (!(err instanceof ConnectError)) {
		return undefined;
	}
	for (const detail of err.findDetails(ErrorReasonSchema)) {
		const reason = detail.reason.trim();
		if (reason) {
			return reason;
		}
	}
	return undefined;
}

async function runApiCall<T>(call: () => Promise<T>): Promise<T> {
	try {
		return await call();
	} catch (err) {
		if (err instanceof ConnectError) {
			if (err.code === Code.DeadlineExceeded) {
				throw new ApiUnavailableError(API_TIMEOUT_ERROR_MESSAGE, { cause: err });
			}
			if (err.code === Code.Unavailable) {
				throw new ApiUnavailableError(API_UNAVAILABLE_ERROR_MESSAGE, { cause: err });
			}
		}
		throw err;
	}
}

function buildCallOptions(timeoutMs: number, options?: ApiCallOptions) {
	return {
		timeoutMs,
		...(options?.signal ? { signal: options.signal } : {})
	};
}

function formatTimestamp(ts: Timestamp | undefined): string {
	if (!ts) return '';
	return timestampDate(ts).toISOString();
}

function formatTenantRole(role: TenantRole): TenantSummary['role'] {
	switch (role) {
		case TenantRole.OWNER:
			return 'owner';
		case TenantRole.ADMIN:
			return 'admin';
		case TenantRole.MEMBER:
			return 'member';
		default:
			return 'unspecified';
	}
}

function toProtoTenantRole(role: TenantRoleName): TenantRole {
	switch (role) {
		case 'owner':
			return TenantRole.OWNER;
		case 'admin':
			return TenantRole.ADMIN;
		case 'member':
			return TenantRole.MEMBER;
	}
}

function mapTenant(tenant: Tenant): TenantSummary {
	return {
		id: tenant.id,
		name: tenant.name,
		slug: tenant.slug,
		role: formatTenantRole(tenant.role),
		isPersonal: tenant.isPersonal,
		createdAt: formatTimestamp(tenant.createdAt)
	};
}

function mapTenantMember(member: ProtoTenantMember): TenantMember {
	return {
		userId: member.userId,
		email: member.email,
		displayName: member.displayName,
		role: formatTenantRole(member.role),
		createdAt: formatTimestamp(member.createdAt)
	};
}

function mapTenantInvitation(invitation: ProtoTenantInvitation): TenantInvitation {
	return {
		id: invitation.id,
		tenantId: invitation.tenantId,
		email: invitation.email,
		role: formatTenantRole(invitation.role),
		invitedByUserId: invitation.invitedByUserId,
		createdAt: formatTimestamp(invitation.createdAt)
	};
}

function mapTodo(todo: Todo): StandardTodoItem {
	return {
		id: todo.id,
		tenantId: todo.tenantId,
		createdByUserId: todo.createdByUserId,
		title: todo.title,
		completed: todo.completed,
		createdAt: formatTimestamp(todo.createdAt),
		updatedAt: formatTimestamp(todo.updatedAt)
	};
}

function requireApiConfig(config: ServerConfig): ServerConfig {
	if (!config.apiConfigured) {
		throw new ApiUnavailableError(
			'Standard Connect RPC API is not configured. Set API_BASE_URL (e.g. http://localhost:8080) in .env.'
		);
	}
	return config;
}

export function createApiAuthInterceptor(
	caller: ApiCaller,
	tenantId: string | null | undefined,
	config: ServerConfig
): Interceptor {
	return (next) => async (req) => {
		const userToken = signInternalUserToken({
			user: caller,
			tenantId: tenantId ?? undefined,
			secret: config.internalApiJwtSecret
		});
		req.header.set('x-app-user-token', userToken);

		const audience =
			config.apiAudience || (config.apiBaseUrl.startsWith('https://') ? config.apiBaseUrl : '');
		const idToken = await getGcpIdToken(audience, req.signal ? { signal: req.signal } : undefined);
		if (idToken) {
			req.header.set('Authorization', `Bearer ${idToken}`);
		}

		return next(req);
	};
}

/**
 * `tenantId` must be the `id` of a tenant from `resolveActiveTenantContext`. With `null` the API picks a
 * tenant by itself, so pass it only to calls that do not read or change the data of a tenant.
 */
export function createApiClients(
	caller: ApiCaller,
	tenantId: string | null,
	config: ServerConfig = getServerConfig(),
	options: Pick<ApiCallOptions, 'timeoutMs' | 'fetch'> = {}
) {
	const validated = requireApiConfig(config);
	const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_API_CALL_TIMEOUT_MS;
	const transport = createConnectTransport({
		baseUrl: validated.apiBaseUrl,
		useBinaryFormat: false,
		defaultTimeoutMs,
		interceptors: [createApiAuthInterceptor(caller, tenantId, validated)],
		...(options.fetch ? { fetch: options.fetch } : {})
	});

	return {
		tenant: createClient(TenantService, transport),
		todo: createClient(TodoService, transport)
		// arat:module:web-api-clients
	};
}

export async function ensurePersonalTenant(
	caller: ApiCaller,
	displayName?: string,
	config: ServerConfig = getServerConfig(),
	options?: ApiCallOptions
): Promise<{ tenant: TenantSummary; created: boolean }> {
	const timeoutMs = resolveRemainingTimeoutMs(options);
	const { tenant } = createApiClients(caller, null, config, {
		timeoutMs,
		fetch: options?.fetch
	});
	const response = await runApiCall(() =>
		tenant.ensurePersonalTenant(
			{
				displayName: displayName?.trim() || caller.name?.trim() || ''
			},
			buildCallOptions(timeoutMs, options)
		)
	);
	if (!response.tenant) {
		throw new ApiUnavailableError('API did not return a personal tenant.');
	}
	return {
		tenant: mapTenant(response.tenant),
		created: response.created
	};
}

export async function listTenants(
	caller: ApiCaller,
	config: ServerConfig = getServerConfig(),
	options?: ApiCallOptions
): Promise<TenantSummary[]> {
	const timeoutMs = resolveRemainingTimeoutMs(options);
	const { tenant } = createApiClients(caller, null, config, {
		timeoutMs,
		fetch: options?.fetch
	});
	const response = await runApiCall(() =>
		tenant.listTenants({}, buildCallOptions(timeoutMs, options))
	);
	return response.tenants.map(mapTenant);
}

export async function getActiveTenant(
	caller: ApiCaller,
	preferredTenantId?: string | null,
	config: ServerConfig = getServerConfig(),
	options?: ApiCallOptions
): Promise<TenantSummary> {
	const timeoutMs = resolveRemainingTimeoutMs(options);
	const tenantId = preferredTenantId?.trim() || '';
	const { tenant } = createApiClients(caller, tenantId || null, config, {
		timeoutMs,
		fetch: options?.fetch
	});
	const response = await runApiCall(() =>
		tenant.getActiveTenant({ tenantId }, buildCallOptions(timeoutMs, options))
	);
	if (!response.tenant) {
		throw new ApiUnavailableError('API did not return an active tenant.');
	}
	return mapTenant(response.tenant);
}

export async function resolveActiveTenantContext(
	caller: ApiCaller,
	preferredTenantId?: string | null,
	config: ServerConfig = getServerConfig(),
	options?: ApiCallOptions
): Promise<ActiveTenantContext> {
	const deadlineMs =
		options?.deadlineMs ?? createRequestDeadline(DEFAULT_API_REQUEST_BUDGET_MS, options?.nowMs);
	const sharedOptions: ApiCallOptions = { ...options, deadlineMs };
	const trimmedPreferred = preferredTenantId?.trim() || '';

	const tenants = options?.prefetchedTenants ?? (await listTenants(caller, config, sharedOptions));
	if (tenants.length > 0) {
		const activeTenant =
			(trimmedPreferred ? tenants.find((t) => t.id === trimmedPreferred) : undefined) ?? tenants[0];
		return { activeTenant, tenants };
	}

	try {
		const ensured = await ensurePersonalTenant(
			caller,
			caller.name ?? undefined,
			config,
			sharedOptions
		);
		return {
			activeTenant: ensured.tenant,
			tenants: [ensured.tenant]
		};
	} catch (err) {
		if (err instanceof ConnectError && findApiErrorReason(err) === 'personal_tenant_disabled') {
			return {
				activeTenant: null,
				tenants: []
			};
		}
		throw err;
	}
}

export async function listApiMembers(
	caller: ApiCaller,
	tenantId: string,
	config: ServerConfig = getServerConfig(),
	options?: ApiCallOptions
): Promise<{ members: TenantMember[]; invitations: TenantInvitation[] }> {
	const timeoutMs = resolveRemainingTimeoutMs(options);
	const { tenant } = createApiClients(caller, tenantId, config, {
		timeoutMs,
		fetch: options?.fetch
	});
	const response = await runApiCall(() =>
		tenant.listMembers({ tenantId }, buildCallOptions(timeoutMs, options))
	);
	return {
		members: response.members.map(mapTenantMember),
		invitations: response.invitations.map(mapTenantInvitation)
	};
}

export async function inviteApiMember(
	caller: ApiCaller,
	tenantId: string,
	email: string,
	role: TenantRoleName,
	config: ServerConfig = getServerConfig(),
	options?: ApiCallOptions
): Promise<TenantInvitation> {
	const timeoutMs = resolveRemainingTimeoutMs(options);
	const { tenant } = createApiClients(caller, tenantId, config, {
		timeoutMs,
		fetch: options?.fetch
	});
	const response = await runApiCall(() =>
		tenant.inviteMember(
			{ tenantId, email, role: toProtoTenantRole(role) },
			buildCallOptions(timeoutMs, options)
		)
	);
	if (!response.invitation) {
		throw new ApiUnavailableError('API did not return the created invitation.');
	}
	return mapTenantInvitation(response.invitation);
}

export async function revokeApiInvitation(
	caller: ApiCaller,
	tenantId: string,
	invitationId: string,
	config: ServerConfig = getServerConfig(),
	options?: ApiCallOptions
): Promise<void> {
	const timeoutMs = resolveRemainingTimeoutMs(options);
	const { tenant } = createApiClients(caller, tenantId, config, {
		timeoutMs,
		fetch: options?.fetch
	});
	await runApiCall(() =>
		tenant.revokeInvitation({ tenantId, invitationId }, buildCallOptions(timeoutMs, options))
	);
}

export async function updateApiMemberRole(
	caller: ApiCaller,
	tenantId: string,
	userId: string,
	role: TenantRoleName,
	config: ServerConfig = getServerConfig(),
	options?: ApiCallOptions
): Promise<TenantMember> {
	const timeoutMs = resolveRemainingTimeoutMs(options);
	const { tenant } = createApiClients(caller, tenantId, config, {
		timeoutMs,
		fetch: options?.fetch
	});
	const response = await runApiCall(() =>
		tenant.updateMemberRole(
			{ tenantId, userId, role: toProtoTenantRole(role) },
			buildCallOptions(timeoutMs, options)
		)
	);
	if (!response.member) {
		throw new ApiUnavailableError('API did not return the updated member.');
	}
	return mapTenantMember(response.member);
}

export async function removeApiMember(
	caller: ApiCaller,
	tenantId: string,
	userId: string,
	config: ServerConfig = getServerConfig(),
	options?: ApiCallOptions
): Promise<void> {
	const timeoutMs = resolveRemainingTimeoutMs(options);
	const { tenant } = createApiClients(caller, tenantId, config, {
		timeoutMs,
		fetch: options?.fetch
	});
	await runApiCall(() =>
		tenant.removeMember({ tenantId, userId }, buildCallOptions(timeoutMs, options))
	);
}

export async function listApiTodos(
	caller: ApiCaller,
	tenantId: string,
	pageSize = 50,
	config: ServerConfig = getServerConfig(),
	options?: ApiCallOptions
): Promise<StandardTodoItem[]> {
	const timeoutMs = resolveRemainingTimeoutMs(options);
	const { todo } = createApiClients(caller, tenantId, config, {
		timeoutMs,
		fetch: options?.fetch
	});
	const response = await runApiCall(() =>
		todo.listTodos({ tenantId, pageSize }, buildCallOptions(timeoutMs, options))
	);
	return response.todos.map(mapTodo);
}

export async function createApiTodo(
	caller: ApiCaller,
	tenantId: string,
	title: string,
	config: ServerConfig = getServerConfig(),
	options?: ApiCallOptions
): Promise<StandardTodoItem> {
	const timeoutMs = resolveRemainingTimeoutMs(options);
	const { todo } = createApiClients(caller, tenantId, config, {
		timeoutMs,
		fetch: options?.fetch
	});
	const response = await runApiCall(() =>
		todo.createTodo({ tenantId, title }, buildCallOptions(timeoutMs, options))
	);
	if (!response.todo) {
		throw new ApiUnavailableError('API did not return the created task.');
	}
	return mapTodo(response.todo);
}

export async function updateApiTodo(
	caller: ApiCaller,
	tenantId: string,
	id: string,
	title: string,
	config: ServerConfig = getServerConfig(),
	options?: ApiCallOptions
): Promise<StandardTodoItem> {
	const timeoutMs = resolveRemainingTimeoutMs(options);
	const { todo } = createApiClients(caller, tenantId, config, {
		timeoutMs,
		fetch: options?.fetch
	});
	const response = await runApiCall(() =>
		todo.updateTodo({ tenantId, id, title }, buildCallOptions(timeoutMs, options))
	);
	if (!response.todo) {
		throw new ApiUnavailableError('API did not return the updated task.');
	}
	return mapTodo(response.todo);
}

export async function toggleApiTodo(
	caller: ApiCaller,
	tenantId: string,
	id: string,
	completed: boolean,
	config: ServerConfig = getServerConfig(),
	options?: ApiCallOptions
): Promise<StandardTodoItem> {
	const timeoutMs = resolveRemainingTimeoutMs(options);
	const { todo } = createApiClients(caller, tenantId, config, {
		timeoutMs,
		fetch: options?.fetch
	});
	const response = await runApiCall(() =>
		todo.toggleTodo({ tenantId, id, completed }, buildCallOptions(timeoutMs, options))
	);
	if (!response.todo) {
		throw new ApiUnavailableError('API did not return the updated task.');
	}
	return mapTodo(response.todo);
}

export async function deleteApiTodo(
	caller: ApiCaller,
	tenantId: string,
	id: string,
	config: ServerConfig = getServerConfig(),
	options?: ApiCallOptions
): Promise<void> {
	const timeoutMs = resolveRemainingTimeoutMs(options);
	const { todo } = createApiClients(caller, tenantId, config, {
		timeoutMs,
		fetch: options?.fetch
	});
	await runApiCall(() => todo.deleteTodo({ tenantId, id }, buildCallOptions(timeoutMs, options)));
}
