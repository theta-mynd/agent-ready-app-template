import type { BetterAuthOptions } from 'better-auth';
import type { ArchitectureVariant, ServerConfig } from './env.js';

export type BackendAuthMode = 'stateless' | 'postgres-db';

export interface AuthSessionStore {
	authMode: BackendAuthMode;
	database?: BetterAuthOptions['database'];
	cookieCacheEnabled: boolean;
	close?: () => Promise<void>;
}

export type LightDatastoreProvider = 'firestore' | 'dsql' | 'cosmos';

export interface LightDatastoreStatus {
	provider?: LightDatastoreProvider;
	mode: 'emulator' | 'cloud' | 'unconfigured';
	projectId: string;
	emulatorHost: string | null;
}

export const UNCONFIGURED_LIGHT_DATASTORE: LightDatastoreStatus = {
	mode: 'unconfigured',
	projectId: 'not-set',
	emulatorHost: null
};

export interface ApiCaller {
	id: string;
	email: string;
	name?: string | null;
	emailVerified?: boolean | null;
}

export type TenantRoleName = 'owner' | 'admin' | 'member';

export interface TenantSummary {
	id: string;
	name: string;
	slug: string;
	role: TenantRoleName | 'unspecified';
	isPersonal: boolean;
	createdAt: string;
}

export interface TenantMember {
	userId: string;
	email: string;
	displayName: string;
	role: TenantRoleName | 'unspecified';
	createdAt: string;
}

export interface TenantInvitation {
	id: string;
	tenantId: string;
	email: string;
	role: TenantRoleName | 'unspecified';
	invitedByUserId: string;
	createdAt: string;
}

export interface TenantMembersLoadResult {
	activeTenant: TenantSummary | null;
	members: TenantMember[];
	invitations: TenantInvitation[];
	forbidden: boolean;
	connectionError: string | null;
}

export interface ActiveTenantResolution {
	activeTenant: TenantSummary | null;
	tenants: TenantSummary[];
	resolved: boolean;
	error?: string | null;
}

export interface InvitedAccessCheckResult {
	allowed: boolean;
	tenants: TenantSummary[];
}

export interface ActiveTenantContext {
	activeTenant: TenantSummary | null;
	tenants: TenantSummary[];
}

export interface TodoItem {
	id: string;
	title: string;
	completed: boolean;
	createdAt: string;
	updatedAt: string;
	tenantId?: string;
	createdByUserId?: string;
}

export interface TodosLoadResult {
	architecture: ArchitectureVariant;
	firestore: LightDatastoreStatus;
	apiConfigured: boolean;
	activeTenant: TenantSummary | null;
	tenants: TenantSummary[];
	todos: TodoItem[];
	connectionError: string | null;
}

export type BackendHealthResponse =
	| {
			status: 'ok';
			architecture: 'light';
			firestore: LightDatastoreStatus['mode'];
	  }
	| {
			status: 'ok';
			architecture: 'standard';
			api: 'configured' | 'unconfigured';
			authDb: 'configured' | 'unconfigured';
	  };

/**
 * In the changes below, `shownTenantId` is the tenant of the screen that the change was made on (empty in
 * Light mode, which has no tenants). Standard mode refuses the change with the reason
 * `active_tenant_changed` when another tenant is active by now.
 */
export interface BackendAdapter {
	readonly variant: ArchitectureVariant;
	readonly authMode: BackendAuthMode;
	createAuthSessionStore(config: ServerConfig): Promise<AuthSessionStore>;
	getHealth(config: ServerConfig): BackendHealthResponse;
	getLightDatastoreStatus(config: ServerConfig): LightDatastoreStatus;
	resolveTenantShellContext(
		user: ApiCaller,
		preferredTenantId: string | null | undefined,
		config: ServerConfig,
		prefetchedTenants?: TenantSummary[]
	): Promise<ActiveTenantResolution>;
	checkInvitedUserAccess(user: ApiCaller, config: ServerConfig): Promise<InvitedAccessCheckResult>;
	loadTenantMembers(
		user: ApiCaller,
		preferredTenantId: string | null | undefined,
		config: ServerConfig
	): Promise<TenantMembersLoadResult>;
	inviteTenantMember(
		user: ApiCaller,
		preferredTenantId: string | null | undefined,
		shownTenantId: string,
		email: string,
		role: TenantRoleName,
		config: ServerConfig
	): Promise<TenantInvitation>;
	revokeTenantInvitation(
		user: ApiCaller,
		preferredTenantId: string | null | undefined,
		shownTenantId: string,
		invitationId: string,
		config: ServerConfig
	): Promise<void>;
	updateTenantMemberRole(
		user: ApiCaller,
		preferredTenantId: string | null | undefined,
		shownTenantId: string,
		targetUserId: string,
		role: TenantRoleName,
		config: ServerConfig
	): Promise<TenantMember>;
	removeTenantMember(
		user: ApiCaller,
		preferredTenantId: string | null | undefined,
		shownTenantId: string,
		targetUserId: string,
		config: ServerConfig
	): Promise<void>;
	findErrorReason(err: unknown): string | undefined;
	loadTodos(
		user: ApiCaller | null,
		preferredTenantId: string | null | undefined,
		config: ServerConfig
	): Promise<TodosLoadResult>;
	createTodo(
		user: ApiCaller,
		title: string,
		preferredTenantId: string | null | undefined,
		shownTenantId: string,
		config: ServerConfig
	): Promise<TodoItem>;
	toggleTodo(
		user: ApiCaller,
		id: string,
		completed: boolean,
		preferredTenantId: string | null | undefined,
		shownTenantId: string,
		config: ServerConfig
	): Promise<void>;
	updateTodoTitle(
		user: ApiCaller,
		id: string,
		title: string,
		preferredTenantId: string | null | undefined,
		shownTenantId: string,
		config: ServerConfig
	): Promise<void>;
	deleteTodo(
		user: ApiCaller,
		id: string,
		preferredTenantId: string | null | undefined,
		shownTenantId: string,
		config: ServerConfig
	): Promise<void>;
	verifyTenantSwitch(
		user: ApiCaller,
		tenantId: string,
		config: ServerConfig
	): Promise<TenantSummary>;
	formatError(err: unknown, config: ServerConfig): string;
}

const ENTITY_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function isValidEntityId(id: string): boolean {
	if (!ENTITY_ID_PATTERN.test(id)) {
		return false;
	}
	return !(id.startsWith('__') && id.endsWith('__'));
}
