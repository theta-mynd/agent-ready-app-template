import { beforeEach, describe, expect, it, vi } from 'vitest';

const getServerConfigMock = vi.hoisted(() =>
	vi.fn(() => ({
		architectureVariant: 'light' as 'light' | 'standard',
		apiConfigured: false,
		enableE2ePasswordAuth: true,
		googleOAuthConfigured: false,
		cognitoConfigured: false,
		cognitoPasskeyManagementEnabled: false,
		cognitoClientId: '',
		cognitoClientSecret: '',
		cognitoDomain: '',
		cognitoRegion: '',
		cognitoUserPoolId: '',
		microsoftConfigured: false
	}))
);

const getAuthMock = vi.hoisted(() => vi.fn());
const resolveSignedInCognitoSubjectMock = vi.hoisted(() => vi.fn<() => Promise<string | null>>());

const resolveTenantShellContextMock = vi.hoisted(() => vi.fn());
const getLightDatastoreStatusMock = vi.hoisted(() =>
	vi.fn(() => ({
		provider: 'firestore' as 'firestore' | 'dsql',
		mode: 'emulator' as const,
		projectId: 'agent-ready-app-local',
		emulatorHost: 'localhost:8080'
	}))
);

vi.mock('#lib/server/env.js', () => ({
	getServerConfig: getServerConfigMock
}));

vi.mock('#lib/server/auth.js', () => ({
	getAuth: getAuthMock,
	resolveSignedInCognitoSubject: resolveSignedInCognitoSubjectMock
}));

vi.mock('#lib/server/backend.js', () => ({
	getLightDatastoreStatus: getLightDatastoreStatusMock,
	resolveTenantShellContext: resolveTenantShellContextMock
}));

import { load as layoutLoad } from '../../src/routes/(app)/+layout.server.js';
import { load as loginLoad } from '../../src/routes/login/+page.server.js';
import { load as unauthorizedLoad } from '../../src/routes/unauthorized/+page.server.js';

function loginEvent(search = ''): Parameters<typeof loginLoad>[0] {
	return { url: new URL(`http://localhost/login${search}`) } as Parameters<typeof loginLoad>[0];
}

describe('route server load guards', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		getServerConfigMock.mockReturnValue({
			architectureVariant: 'light',
			apiConfigured: false,
			enableE2ePasswordAuth: true,
			googleOAuthConfigured: false,
			cognitoConfigured: false,
			cognitoPasskeyManagementEnabled: false,
			cognitoClientId: '',
			cognitoClientSecret: '',
			cognitoDomain: '',
			cognitoRegion: '',
			cognitoUserPoolId: '',
			microsoftConfigured: false
		});
		getAuthMock.mockResolvedValue({ api: {} });
		resolveSignedInCognitoSubjectMock.mockResolvedValue(null);
		resolveTenantShellContextMock.mockResolvedValue({
			activeTenant: null,
			tenants: [],
			resolved: false
		});
		getLightDatastoreStatusMock.mockReturnValue({
			provider: 'firestore',
			mode: 'emulator',
			projectId: 'agent-ready-app-local',
			emulatorHost: 'localhost:8080'
		});
	});

	it('login load exposes E2E, Google OAuth, Cognito, and Microsoft flags', () => {
		expect(loginLoad(loginEvent())).toEqual({
			callbackError: null,
			enableE2ePasswordAuth: true,
			googleOAuthConfigured: false,
			cognitoConfigured: false,
			microsoftConfigured: false
		});

		getServerConfigMock.mockReturnValue({
			architectureVariant: 'light',
			apiConfigured: false,
			enableE2ePasswordAuth: false,
			googleOAuthConfigured: true,
			cognitoConfigured: true,
			cognitoPasskeyManagementEnabled: false,
			cognitoClientId: '',
			cognitoClientSecret: '',
			cognitoDomain: '',
			cognitoRegion: '',
			cognitoUserPoolId: '',
			microsoftConfigured: true
		});
		expect(loginLoad(loginEvent())).toEqual({
			callbackError: null,
			enableE2ePasswordAuth: false,
			googleOAuthConfigured: true,
			cognitoConfigured: true,
			microsoftConfigured: true
		});
	});

	it('login load reduces the callback error query parameter to a known code', () => {
		expect(loginLoad(loginEvent('?error=account_not_linked'))).toMatchObject({
			callbackError: 'account_not_linked'
		});
		// Any other value becomes `unknown`; the raw value never reaches the page data.
		for (const query of [
			'?error=unable_to_link_account',
			'?error=%3Cscript%3Ealert(1)%3C%2Fscript%3E',
			'?error=other',
			'?error=ACCOUNT_NOT_LINKED'
		]) {
			expect(loginLoad(loginEvent(query))).toMatchObject({ callbackError: 'unknown' });
		}
		expect(loginLoad(loginEvent('?error='))).toMatchObject({ callbackError: null });
		expect(loginLoad(loginEvent('?error_description=account_not_linked'))).toMatchObject({
			callbackError: null
		});
	});

	it('(app) layout load redirects unauthenticated requests and passes user in Light mode', async () => {
		await expect(
			layoutLoad({ locals: { user: null } } as unknown as Parameters<typeof layoutLoad>[0])
		).rejects.toMatchObject({ status: 302, location: '/login' });

		const user = { id: 'u1', email: 'dev@example.com', name: 'Dev' };
		await expect(
			layoutLoad({ locals: { user } } as unknown as Parameters<typeof layoutLoad>[0])
		).resolves.toEqual({
			user,
			architectureVariant: 'light',
			lightDatastoreProvider: 'firestore',
			activeTenant: null,
			tenants: [],
			hasNoTenant: false,
			canManagePasskeys: false
		});
	});

	it('(app) layout load resolves active tenant in Standard mode via backend facade', async () => {
		getServerConfigMock.mockReturnValue({
			architectureVariant: 'standard',
			apiConfigured: true,
			enableE2ePasswordAuth: false,
			googleOAuthConfigured: true,
			cognitoConfigured: false,
			cognitoPasskeyManagementEnabled: false,
			cognitoClientId: '',
			cognitoClientSecret: '',
			cognitoDomain: '',
			cognitoRegion: '',
			cognitoUserPoolId: '',
			microsoftConfigured: false
		});
		const tenant = {
			id: 't-1',
			name: 'Personal',
			slug: 'personal-u1',
			role: 'owner' as const,
			isPersonal: true,
			createdAt: '2026-01-01T00:00:00.000Z'
		};
		resolveTenantShellContextMock.mockResolvedValueOnce({
			activeTenant: tenant,
			tenants: [tenant],
			resolved: true
		});

		const user = { id: 'u1', email: 'dev@example.com', name: 'Dev' };
		const cookies = { get: vi.fn(() => 't-1') };
		await expect(
			layoutLoad({
				locals: { user },
				cookies,
				url: new URL('http://localhost/')
			} as unknown as Parameters<typeof layoutLoad>[0])
		).resolves.toEqual({
			user,
			architectureVariant: 'standard',
			lightDatastoreProvider: 'firestore',
			activeTenant: tenant,
			tenants: [tenant],
			hasNoTenant: false,
			canManagePasskeys: false
		});
	});

	it('(app) layout load redirects to /no-tenant when resolved Standard user has no tenants', async () => {
		getServerConfigMock.mockReturnValue({
			architectureVariant: 'standard',
			apiConfigured: true,
			enableE2ePasswordAuth: false,
			googleOAuthConfigured: true,
			cognitoConfigured: false,
			cognitoPasskeyManagementEnabled: false,
			cognitoClientId: '',
			cognitoClientSecret: '',
			cognitoDomain: '',
			cognitoRegion: '',
			cognitoUserPoolId: '',
			microsoftConfigured: false
		});
		resolveTenantShellContextMock.mockResolvedValue({
			activeTenant: null,
			tenants: [],
			resolved: true
		});
		const user = { id: 'u1', email: 'dev@example.com', name: 'Dev' };

		await expect(
			layoutLoad({
				locals: { user },
				url: new URL('http://localhost/todos')
			} as unknown as Parameters<typeof layoutLoad>[0])
		).rejects.toMatchObject({ status: 302, location: '/no-tenant' });

		for (const allowedPath of ['/no-tenant', '/licenses', '/account/passkey']) {
			await expect(
				layoutLoad({
					locals: { user },
					url: new URL(`http://localhost${allowedPath}`)
				} as unknown as Parameters<typeof layoutLoad>[0])
			).resolves.toMatchObject({ hasNoTenant: true, tenants: [], activeTenant: null });
		}
	});

	it('(app) layout load enables canManagePasskeys only when gated on and Cognito sub resolves', async () => {
		getServerConfigMock.mockReturnValue({
			architectureVariant: 'light',
			apiConfigured: false,
			enableE2ePasswordAuth: false,
			googleOAuthConfigured: false,
			cognitoConfigured: true,
			cognitoPasskeyManagementEnabled: true,
			cognitoClientId: 'cid',
			cognitoClientSecret: 'csec',
			cognitoDomain: 'auth.example.com',
			cognitoRegion: 'ap-northeast-1',
			cognitoUserPoolId: 'ap-northeast-1_Pool123',
			microsoftConfigured: false
		});
		const user = { id: 'u1', email: 'dev@example.com', name: 'Dev' };
		const request = new Request('https://app.example.com/');

		resolveSignedInCognitoSubjectMock.mockResolvedValueOnce('cognito-sub-1');
		await expect(
			layoutLoad({ locals: { user }, request } as unknown as Parameters<typeof layoutLoad>[0])
		).resolves.toMatchObject({ canManagePasskeys: true });

		resolveSignedInCognitoSubjectMock.mockResolvedValueOnce(null);
		await expect(
			layoutLoad({ locals: { user }, request } as unknown as Parameters<typeof layoutLoad>[0])
		).resolves.toMatchObject({ canManagePasskeys: false });

		// When the env gate is off, layout load keeps canManagePasskeys=false without touching auth,
		// even if Cognito is configured and the subject helper would resolve a sub.
		getAuthMock.mockClear();
		resolveSignedInCognitoSubjectMock.mockClear();
		resolveSignedInCognitoSubjectMock.mockResolvedValue('cognito-sub-1');
		getServerConfigMock.mockReturnValue({
			architectureVariant: 'light',
			apiConfigured: false,
			enableE2ePasswordAuth: false,
			googleOAuthConfigured: false,
			cognitoConfigured: true,
			cognitoPasskeyManagementEnabled: false,
			cognitoClientId: 'cid',
			cognitoClientSecret: 'csec',
			cognitoDomain: 'auth.example.com',
			cognitoRegion: 'ap-northeast-1',
			cognitoUserPoolId: 'ap-northeast-1_Pool123',
			microsoftConfigured: false
		});
		await expect(
			layoutLoad({ locals: { user }, request } as unknown as Parameters<typeof layoutLoad>[0])
		).resolves.toMatchObject({ canManagePasskeys: false });
		expect(getAuthMock).not.toHaveBeenCalled();
		expect(resolveSignedInCognitoSubjectMock).not.toHaveBeenCalled();
	});

	it('unauthorized load returns email or null', () => {
		expect(
			unauthorizedLoad({ locals: { user: null } } as unknown as Parameters<
				typeof unauthorizedLoad
			>[0])
		).toEqual({ email: null });

		expect(
			unauthorizedLoad({
				locals: { user: { email: 'blocked@example.com' } }
			} as unknown as Parameters<typeof unauthorizedLoad>[0])
		).toEqual({ email: 'blocked@example.com' });
	});
});
