import { redirect } from '@sveltejs/kit';
import { getAuth, resolveSignedInCognitoSubject } from '#lib/server/auth.js';
import { getLightDatastoreStatus, resolveTenantShellContext } from '#lib/server/backend.js';
import { isPasskeyManagementEnabled } from '#lib/server/cognito-passkey.js';
import { type ArchitectureVariant, getServerConfig } from '#lib/server/env.js';
import { ACTIVE_TENANT_COOKIE } from '#lib/server/todos-repo.js';
import type { LightDatastoreProvider } from '#lib/server/types.js';
import type { LayoutServerLoad } from './$types';

const NO_TENANT_ALLOWED_PATHS = ['/no-tenant', '/licenses', '/account/passkey'];

function isNoTenantAllowedPath(pathname: string): boolean {
	return NO_TENANT_ALLOWED_PATHS.some(
		(allowed) => pathname === allowed || pathname.startsWith(`${allowed}/`)
	);
}

export const load: LayoutServerLoad = async ({ locals, cookies, request, url }) => {
	if (!locals.user) {
		redirect(302, '/login');
	}

	const config = getServerConfig();
	const architectureVariant: ArchitectureVariant = config.architectureVariant ?? 'light';
	const lightDatastoreProvider: LightDatastoreProvider =
		getLightDatastoreStatus(config).provider ?? 'firestore';
	const preferredTenantId = cookies?.get(ACTIVE_TENANT_COOKIE) ?? null;
	const tenantShell = await resolveTenantShellContext(
		locals.user,
		preferredTenantId,
		config,
		locals.prefetchedTenants
	);
	const hasNoTenant =
		architectureVariant === 'standard' &&
		config.apiConfigured &&
		tenantShell.resolved &&
		tenantShell.tenants.length === 0;

	// Read the path in every case: SvelteKit runs this load again on a navigation only when it has read the
	// URL. Another tab may have switched the tenant since, and the opened page reads the active one.
	const pathname = url?.pathname;
	if (hasNoTenant && pathname && !isNoTenantAllowedPath(pathname)) {
		redirect(302, '/no-tenant');
	}

	let canManagePasskeys = false;
	if (isPasskeyManagementEnabled(config) && request?.headers) {
		const auth = await getAuth();
		const cognitoSub = await resolveSignedInCognitoSubject(auth, request.headers, locals.user.id);
		canManagePasskeys = cognitoSub !== null;
	}

	return {
		user: locals.user,
		architectureVariant,
		lightDatastoreProvider,
		activeTenant: tenantShell.activeTenant,
		tenants: tenantShell.tenants,
		hasNoTenant,
		canManagePasskeys
	};
};
