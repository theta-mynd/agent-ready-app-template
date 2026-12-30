import { getServerConfig, type ServerConfig } from './env.js';
import { lightBackend } from './light/index.js';
import { standardBackend } from './standard/index.js';
import type {
	ActiveTenantResolution,
	ApiCaller,
	AuthSessionStore,
	BackendAdapter,
	BackendAuthMode,
	BackendHealthResponse,
	InvitedAccessCheckResult,
	LightDatastoreStatus,
	TenantInvitation,
	TenantMember,
	TenantMembersLoadResult,
	TenantRoleName,
	TenantSummary
} from './types.js';

/**
 * Single variant dispatch entry point for the BFF.
 *
 * - In the multi-variant template repository, this file routes between
 *   `lightBackend` (`./light/`) and `standardBackend` (`./standard/`) based on
 *   `ARCHITECTURE_VARIANT`.
 * - When `bun run init --variant=light|standard` is executed, this file is
 *   rewritten to import ONLY the selected backend adapter and the unused
 *   variant directory is removed.
 */
export function getBackendAdapter(config: ServerConfig = getServerConfig()): BackendAdapter {
	return config.architectureVariant === 'standard' ? standardBackend : lightBackend;
}

export function getBackendAuthMode(config: ServerConfig = getServerConfig()): BackendAuthMode {
	return getBackendAdapter(config).authMode;
}

export function createAuthSessionStore(
	config: ServerConfig = getServerConfig()
): Promise<AuthSessionStore> {
	return getBackendAdapter(config).createAuthSessionStore(config);
}

export function getBackendHealth(config: ServerConfig = getServerConfig()): BackendHealthResponse {
	return getBackendAdapter(config).getHealth(config);
}

export function getLightDatastoreStatus(
	config: ServerConfig = getServerConfig()
): LightDatastoreStatus {
	return getBackendAdapter(config).getLightDatastoreStatus(config);
}

export function resolveTenantShellContext(
	user: ApiCaller,
	preferredTenantId?: string | null,
	config: ServerConfig = getServerConfig(),
	prefetchedTenants?: TenantSummary[]
): Promise<ActiveTenantResolution> {
	return getBackendAdapter(config).resolveTenantShellContext(
		user,
		preferredTenantId,
		config,
		prefetchedTenants
	);
}

export function checkInvitedUserAccess(
	user: ApiCaller,
	config: ServerConfig = getServerConfig()
): Promise<InvitedAccessCheckResult> {
	return getBackendAdapter(config).checkInvitedUserAccess(user, config);
}

export function loadTenantMembers(
	user: ApiCaller,
	preferredTenantId?: string | null,
	config: ServerConfig = getServerConfig()
): Promise<TenantMembersLoadResult> {
	return getBackendAdapter(config).loadTenantMembers(user, preferredTenantId, config);
}

export function inviteTenantMember(
	user: ApiCaller,
	preferredTenantId: string | null | undefined,
	shownTenantId: string,
	email: string,
	role: TenantRoleName,
	config: ServerConfig = getServerConfig()
): Promise<TenantInvitation> {
	return getBackendAdapter(config).inviteTenantMember(
		user,
		preferredTenantId,
		shownTenantId,
		email,
		role,
		config
	);
}

export function revokeTenantInvitation(
	user: ApiCaller,
	preferredTenantId: string | null | undefined,
	shownTenantId: string,
	invitationId: string,
	config: ServerConfig = getServerConfig()
): Promise<void> {
	return getBackendAdapter(config).revokeTenantInvitation(
		user,
		preferredTenantId,
		shownTenantId,
		invitationId,
		config
	);
}

export function updateTenantMemberRole(
	user: ApiCaller,
	preferredTenantId: string | null | undefined,
	shownTenantId: string,
	targetUserId: string,
	role: TenantRoleName,
	config: ServerConfig = getServerConfig()
): Promise<TenantMember> {
	return getBackendAdapter(config).updateTenantMemberRole(
		user,
		preferredTenantId,
		shownTenantId,
		targetUserId,
		role,
		config
	);
}

export function removeTenantMember(
	user: ApiCaller,
	preferredTenantId: string | null | undefined,
	shownTenantId: string,
	targetUserId: string,
	config: ServerConfig = getServerConfig()
): Promise<void> {
	return getBackendAdapter(config).removeTenantMember(
		user,
		preferredTenantId,
		shownTenantId,
		targetUserId,
		config
	);
}

export function findBackendErrorReason(
	err: unknown,
	config: ServerConfig = getServerConfig()
): string | undefined {
	return getBackendAdapter(config).findErrorReason(err);
}

export function formatBackendError(err: unknown, config: ServerConfig = getServerConfig()): string {
	return getBackendAdapter(config).formatError(err, config);
}
