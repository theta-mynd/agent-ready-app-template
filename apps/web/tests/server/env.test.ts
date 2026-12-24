import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { variables as declaredEnvVariables } from '../../src/env.js';

const envMock = vi.hoisted(() => ({
	ARCHITECTURE_VARIANT: undefined as string | undefined,
	PUBLIC_APP_URL: undefined as string | undefined,
	ORIGIN: undefined as string | undefined,
	BETTER_AUTH_URL: undefined as string | undefined,
	BETTER_AUTH_SECRET: undefined as string | undefined,
	GOOGLE_CLIENT_ID: undefined as string | undefined,
	GOOGLE_CLIENT_SECRET: undefined as string | undefined,
	COGNITO_CLIENT_ID: undefined as string | undefined,
	COGNITO_CLIENT_SECRET: undefined as string | undefined,
	COGNITO_DOMAIN: undefined as string | undefined,
	COGNITO_REGION: undefined as string | undefined,
	COGNITO_USER_POOL_ID: undefined as string | undefined,
	COGNITO_PASSKEY_MANAGEMENT_ENABLED: undefined as string | undefined,
	MICROSOFT_CLIENT_ID: undefined as string | undefined,
	MICROSOFT_CLIENT_SECRET: undefined as string | undefined,
	MICROSOFT_TENANT_ID: undefined as string | undefined,
	MICROSOFT_AUTHORITY: undefined as string | undefined,
	ADDRESS_HEADER: undefined as string | undefined,
	NATIVE_DEEP_LINK_SCHEME: undefined as string | undefined,
	AUTH_ACCESS_MODE: undefined as string | undefined,
	ALLOWED_EMAILS: undefined as string | undefined,
	ALLOWED_DOMAINS: undefined as string | undefined,
	ENABLE_E2E_PASSWORD_AUTH: undefined as string | undefined,
	E2E_TEST_EMAIL: undefined as string | undefined,
	E2E_TEST_PASSWORD: undefined as string | undefined,
	E2E_TEST_EMAIL_2: undefined as string | undefined,
	E2E_TEST_PASSWORD_2: undefined as string | undefined,
	E2E_AUTH_STORE: undefined as string | undefined,
	ENABLE_MOCK_SCREENS: undefined as string | undefined,
	APP_STAGE: undefined as string | undefined,
	GOOGLE_CLOUD_PROJECT: undefined as string | undefined,
	FIRESTORE_EMULATOR_HOST: undefined as string | undefined,
	AUTH_DATABASE_URL: undefined as string | undefined,
	API_BASE_URL: undefined as string | undefined,
	API_AUDIENCE: undefined as string | undefined,
	INTERNAL_API_JWT_SECRET: undefined as string | undefined
}));

vi.mock('$app/env/private', () => envMock);

import {
	assertProductionAuthSecret,
	DEFAULT_ARCHITECTURE_VARIANT,
	getServerConfig
} from '#lib/server/env.js';
import { DEFAULT_DEV_NATIVE_DEEP_LINK_SCHEME } from '#lib/server/native-auth.js';

function resetEnv(overrides: Partial<typeof envMock> = {}): void {
	for (const key of Object.keys(envMock) as Array<keyof typeof envMock>) {
		envMock[key] = undefined;
	}
	Object.assign(envMock, overrides);
}

describe('getServerConfig', () => {
	// `readEnv` falls back to `process.env` when the mocked value is empty, and a local `apps/web/.env`
	// reaches it. Blank the same keys for every test, so a `.env` copied from `.env.example` cannot
	// change the results.
	beforeEach(() => {
		resetEnv();
		for (const key of Object.keys(envMock)) {
			vi.stubEnv(key, '');
		}
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it('returns safe defaults when env vars are unset', () => {
		const config = getServerConfig();
		expect(config.architectureVariant).toBe(DEFAULT_ARCHITECTURE_VARIANT);
		expect(config.appUrl).toBe('http://localhost:5173');
		expect(config.betterAuthUrl).toBe('http://localhost:5173');
		expect(config.authAccessMode).toBe('allowlist');
		expect(config.googleOAuthConfigured).toBe(false);
		expect(config.cognitoConfigured).toBe(false);
		expect(config.cognitoPasskeyManagementEnabled).toBe(false);
		expect(config.microsoftConfigured).toBe(false);
		expect(config.microsoftAuthority).toBe('https://login.microsoftonline.com');
		expect(config.ipAddressHeaders).toEqual(['x-forwarded-for', 'x-client-ip']);
		expect(config.allowedEmails).toEqual([]);
		expect(config.allowedDomains).toEqual([]);
		expect(config.enableE2ePasswordAuth).toBe(false);
		expect(config.e2eTestEmail).toBe('e2e@example.com');
		expect(config.e2eTestEmail2).toBe('');
		expect(config.e2eTestPassword2).toBe('');
		expect(config.e2eAuthStore).toBe('memory');
		expect(config.enableMockScreens).toBe(false);
		expect(config.appStage).toBe('');
		expect(config.authDatabaseConfigured).toBe(false);
		expect(config.apiConfigured).toBe(false);
		expect(config.apiAudience).toBe('');
		expect(config.internalApiJwtSecretConfigured).toBe(false);
	});

	it('falls back to process.env when $app/env/private has no value', () => {
		vi.stubEnv('ORIGIN', ' https://fallback.example.com/ ');
		expect(getServerConfig().appUrl).toBe('https://fallback.example.com');
	});

	it('treats .env.example Google OAuth placeholders as unconfigured', () => {
		resetEnv({
			GOOGLE_CLIENT_ID: 'your-google-client-id.apps.googleusercontent.com',
			GOOGLE_CLIENT_SECRET: 'CHANGE_ME_GOOGLE_CLIENT_SECRET'
		});
		expect(getServerConfig().googleOAuthConfigured).toBe(false);

		resetEnv({
			GOOGLE_CLIENT_ID: 'real-client-id.apps.googleusercontent.com',
			GOOGLE_CLIENT_SECRET: 'real-client-secret-value'
		});
		expect(getServerConfig().googleOAuthConfigured).toBe(true);
	});

	it('treats .env.example Cognito placeholders as unconfigured and normalizes domain when valid', () => {
		resetEnv({
			COGNITO_CLIENT_ID: 'your-cognito-client-id',
			COGNITO_CLIENT_SECRET: 'CHANGE_ME_COGNITO_CLIENT_SECRET',
			COGNITO_DOMAIN: 'your-cognito-domain.auth.ap-northeast-1.amazoncognito.com',
			COGNITO_REGION: 'ap-northeast-1',
			COGNITO_USER_POOL_ID: 'ap-northeast-1_CHANGE_ME'
		});
		expect(getServerConfig().cognitoConfigured).toBe(false);

		const validCognito = {
			COGNITO_CLIENT_ID: '1234567890abcdef',
			COGNITO_CLIENT_SECRET: 'real-cognito-secret',
			COGNITO_DOMAIN: 'https://my-app.auth.ap-northeast-1.amazoncognito.com/',
			COGNITO_REGION: 'ap-northeast-1',
			COGNITO_USER_POOL_ID: 'ap-northeast-1_AbCdEf123'
		};

		resetEnv(validCognito);
		const configured = getServerConfig();
		expect(configured.cognitoConfigured).toBe(true);
		expect(configured.cognitoDomain).toBe('my-app.auth.ap-northeast-1.amazoncognito.com');

		// Missing any one of the 5 variables disables Cognito
		for (const key of Object.keys(validCognito) as Array<keyof typeof validCognito>) {
			resetEnv({ ...validCognito, [key]: '' });
			expect(getServerConfig().cognitoConfigured).toBe(false);
		}

		// COGNITO_PASSKEY_MANAGEMENT_ENABLED defaults to false and accepts case-insensitive 'true' only
		resetEnv({ ...validCognito, COGNITO_PASSKEY_MANAGEMENT_ENABLED: 'true' });
		expect(getServerConfig().cognitoPasskeyManagementEnabled).toBe(true);
		resetEnv({ ...validCognito, COGNITO_PASSKEY_MANAGEMENT_ENABLED: 'TRUE' });
		expect(getServerConfig().cognitoPasskeyManagementEnabled).toBe(true);
		resetEnv({ ...validCognito, COGNITO_PASSKEY_MANAGEMENT_ENABLED: '1' });
		expect(getServerConfig().cognitoPasskeyManagementEnabled).toBe(false);
		resetEnv({ ...validCognito, COGNITO_PASSKEY_MANAGEMENT_ENABLED: 'false' });
		expect(getServerConfig().cognitoPasskeyManagementEnabled).toBe(false);
	});

	it('treats .env.example Microsoft Entra ID placeholders as unconfigured and supports optional MICROSOFT_AUTHORITY', () => {
		resetEnv({
			MICROSOFT_CLIENT_ID: 'your-microsoft-client-id',
			MICROSOFT_CLIENT_SECRET: 'CHANGE_ME_MICROSOFT_CLIENT_SECRET',
			MICROSOFT_TENANT_ID: 'your-tenant-id'
		});
		const placeholderConfig = getServerConfig();
		expect(placeholderConfig.microsoftConfigured).toBe(false);
		expect(placeholderConfig.microsoftAuthority).toBe('https://login.microsoftonline.com');

		resetEnv({
			MICROSOFT_CLIENT_ID: 'your-entra-client-id',
			MICROSOFT_CLIENT_SECRET: 'real-microsoft-secret',
			MICROSOFT_TENANT_ID: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
		});
		expect(getServerConfig().microsoftConfigured).toBe(false);

		const validMicrosoft = {
			MICROSOFT_CLIENT_ID: '11111111-2222-3333-4444-555555555555',
			MICROSOFT_CLIENT_SECRET: 'real-microsoft-secret',
			MICROSOFT_TENANT_ID: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
		};

		resetEnv(validMicrosoft);
		const configured = getServerConfig();
		expect(configured.microsoftConfigured).toBe(true);
		expect(configured.microsoftAuthority).toBe('https://login.microsoftonline.com');

		// Custom MICROSOFT_AUTHORITY trims trailing slashes; placeholder values fall back to default
		resetEnv({
			...validMicrosoft,
			MICROSOFT_AUTHORITY: 'https://contoso.ciamlogin.com///'
		});
		expect(getServerConfig().microsoftAuthority).toBe('https://contoso.ciamlogin.com');

		resetEnv({
			...validMicrosoft,
			MICROSOFT_AUTHORITY: 'https://your-tenant.ciamlogin.com'
		});
		expect(getServerConfig().microsoftAuthority).toBe('https://login.microsoftonline.com');

		// Missing any required variable disables Microsoft Entra ID
		for (const key of Object.keys(validMicrosoft) as Array<keyof typeof validMicrosoft>) {
			resetEnv({ ...validMicrosoft, [key]: '' });
			expect(getServerConfig().microsoftConfigured).toBe(false);
		}
	});

	it('respects ORIGIN fallback and ADDRESS_HEADER for CloudFront deployments', () => {
		resetEnv({
			ORIGIN: 'https://d111111abcdef8.cloudfront.net/',
			ADDRESS_HEADER: 'X-Client-IP'
		});
		const cfConfig = getServerConfig();
		expect(cfConfig.appUrl).toBe('https://d111111abcdef8.cloudfront.net');
		expect(cfConfig.betterAuthUrl).toBe('https://d111111abcdef8.cloudfront.net');
		expect(cfConfig.addressHeader).toBe('x-client-ip');
		expect(cfConfig.ipAddressHeaders).toEqual(['x-client-ip', 'x-forwarded-for']);

		// PUBLIC_APP_URL and BETTER_AUTH_URL take precedence over ORIGIN when explicitly set
		resetEnv({
			ORIGIN: 'https://d111111abcdef8.cloudfront.net',
			PUBLIC_APP_URL: 'https://app.example.com/',
			BETTER_AUTH_URL: 'https://auth-origin.example.com/'
		});
		const overrideConfig = getServerConfig();
		expect(overrideConfig.appUrl).toBe('https://app.example.com');
		expect(overrideConfig.betterAuthUrl).toBe('https://auth-origin.example.com');
	});

	it('parses CSV allowlists, normalizes casing, and handles AUTH_ACCESS_MODE', () => {
		resetEnv({
			PUBLIC_APP_URL: 'https://app.example.com',
			AUTH_ACCESS_MODE: 'OPEN',
			ALLOWED_EMAILS: ' Alice@Example.com , , bob@example.com ',
			ALLOWED_DOMAINS: ' Example.COM, corp.test ',
			ENABLE_E2E_PASSWORD_AUTH: 'TRUE',
			E2E_TEST_EMAIL: ' Test@Example.com ',
			E2E_TEST_EMAIL_2: ' Second@Example.com ',
			E2E_TEST_PASSWORD_2: 'second-pass'
		});
		const config = getServerConfig();
		expect(config.betterAuthUrl).toBe('https://app.example.com');
		expect(config.authAccessMode).toBe('open');
		expect(config.allowedEmails).toEqual(['alice@example.com', 'bob@example.com']);
		expect(config.allowedDomains).toEqual(['example.com', 'corp.test']);
		expect(config.enableE2ePasswordAuth).toBe(true);
		expect(config.e2eTestEmail).toBe('test@example.com');
		expect(config.e2eTestEmail2).toBe('second@example.com');
		expect(config.e2eTestPassword2).toBe('second-pass');

		resetEnv({ AUTH_ACCESS_MODE: 'unknown-mode' });
		expect(getServerConfig().authAccessMode).toBe('allowlist');
	});

	it('selects the postgres E2E auth store only for E2E_AUTH_STORE=postgres (any case, trimmed)', () => {
		for (const value of ['postgres', 'POSTGRES', ' Postgres ']) {
			resetEnv({ E2E_AUTH_STORE: value });
			expect(getServerConfig().e2eAuthStore).toBe('postgres');
		}
		for (const value of [undefined, '', 'memory', 'sqlite', 'pg', 'postgresql', 'true']) {
			resetEnv({ E2E_AUTH_STORE: value });
			expect(getServerConfig().e2eAuthStore).toBe('memory');
		}
	});

	it('parses Standard architecture config and defaults API_AUDIENCE for https:// API_BASE_URL', () => {
		resetEnv({
			ARCHITECTURE_VARIANT: 'STANDARD',
			AUTH_DATABASE_URL: 'postgres://auth_user:dev-pw@localhost:5432/app',
			API_BASE_URL: 'https://api-xyz.a.run.app/',
			INTERNAL_API_JWT_SECRET: 's'.repeat(32)
		});
		const config = getServerConfig();
		expect(config.architectureVariant).toBe('standard');
		expect(config.authDatabaseConfigured).toBe(true);
		expect(config.apiBaseUrl).toBe('https://api-xyz.a.run.app');
		expect(config.apiConfigured).toBe(true);
		expect(config.apiAudience).toBe('https://api-xyz.a.run.app');
		expect(config.internalApiJwtSecretConfigured).toBe(true);

		resetEnv({
			ARCHITECTURE_VARIANT: 'standard',
			API_BASE_URL: 'http://localhost:8081/'
		});
		const localStandard = getServerConfig();
		expect(localStandard.apiBaseUrl).toBe('http://localhost:8081');
		expect(localStandard.apiAudience).toBe('');

		resetEnv({ ARCHITECTURE_VARIANT: 'invalid-variant' });
		expect(getServerConfig().architectureVariant).toBe(DEFAULT_ARCHITECTURE_VARIANT);
	});

	it('enforces BETTER_AUTH_SECRET in production unless E2E auth is enabled', () => {
		resetEnv({ BETTER_AUTH_SECRET: 'CHANGE_ME_GENERATE_32_BYTE_RANDOM_SECRET' });
		const placeholderConfig = getServerConfig();
		expect(placeholderConfig.betterAuthSecretConfigured).toBe(false);
		expect(() => assertProductionAuthSecret(placeholderConfig, 'production')).toThrow();
		expect(() => assertProductionAuthSecret(placeholderConfig, 'development')).not.toThrow();

		resetEnv({ BETTER_AUTH_SECRET: 'short-secret' });
		expect(getServerConfig().betterAuthSecretConfigured).toBe(false);
		expect(() => assertProductionAuthSecret(getServerConfig(), 'production')).toThrow();

		resetEnv({ ENABLE_E2E_PASSWORD_AUTH: 'true' });
		expect(() => assertProductionAuthSecret(getServerConfig(), 'production')).not.toThrow();

		resetEnv({ ARCHITECTURE_VARIANT: 'light', BETTER_AUTH_SECRET: 'a'.repeat(32) });
		const validConfig = getServerConfig();
		expect(validConfig.betterAuthSecretConfigured).toBe(true);
		expect(() => assertProductionAuthSecret(validConfig, 'production')).not.toThrow();
	});

	it('enforces Standard mode production secrets and endpoints', () => {
		const validBase = {
			ARCHITECTURE_VARIANT: 'standard',
			BETTER_AUTH_SECRET: 'a'.repeat(32),
			AUTH_DATABASE_URL: 'postgres://auth_user:secret@10.0.0.5:5432/app',
			API_BASE_URL: 'https://api-xyz.a.run.app',
			INTERNAL_API_JWT_SECRET: 'b'.repeat(32)
		};

		resetEnv(validBase);
		expect(() => assertProductionAuthSecret(getServerConfig(), 'production')).not.toThrow();

		resetEnv({ ...validBase, AUTH_DATABASE_URL: '' });
		expect(() => assertProductionAuthSecret(getServerConfig(), 'production')).toThrow(
			'AUTH_DATABASE_URL'
		);

		resetEnv({ ...validBase, API_BASE_URL: '' });
		expect(() => assertProductionAuthSecret(getServerConfig(), 'production')).toThrow(
			'API_BASE_URL'
		);

		resetEnv({ ...validBase, INTERNAL_API_JWT_SECRET: 'CHANGE_ME_GENERATE_32_BYTE_SECRET' });
		expect(() => assertProductionAuthSecret(getServerConfig(), 'production')).toThrow(
			'INTERNAL_API_JWT_SECRET'
		);

		resetEnv({ ...validBase, INTERNAL_API_JWT_SECRET: 'too-short' });
		expect(() => assertProductionAuthSecret(getServerConfig(), 'production')).toThrow(
			'INTERNAL_API_JWT_SECRET'
		);

		// Allowed in development or when E2E auth is enabled
		expect(() => assertProductionAuthSecret(getServerConfig(), 'development')).not.toThrow();
		resetEnv({ ...validBase, INTERNAL_API_JWT_SECRET: '', ENABLE_E2E_PASSWORD_AUTH: 'true' });
		expect(() => assertProductionAuthSecret(getServerConfig(), 'production')).not.toThrow();
	});

	it('declares every readEnv() key from server/env.ts in src/env.ts so local vite dev loads .env', () => {
		const serverEnvSource = readFileSync(
			resolve(import.meta.dirname, '../../src/lib/server/env.ts'),
			'utf8'
		);
		const readEnvKeys = Array.from(
			new Set(Array.from(serverEnvSource.matchAll(/readEnv\('([A-Z0-9_]+)'\)/g), (m) => m[1]))
		).sort();
		const declaredKeys = Object.keys(declaredEnvVariables).sort();

		expect(readEnvKeys.length).toBeGreaterThan(0);
		for (const key of readEnvKeys) {
			expect(declaredKeys, `src/env.ts must declare ${key}`).toContain(key);
		}
	});

	it('resolves NATIVE_DEEP_LINK_SCHEME with dev default and prod opt-in', () => {
		// The development default is the template placeholder until `init --name` rewrites it.
		expect(getServerConfig('development').nativeDeepLinkScheme).toBe(
			DEFAULT_DEV_NATIVE_DEEP_LINK_SCHEME
		);
		expect(getServerConfig('development').nativeDeepLinkSchemeWarning).toBeNull();
		expect(getServerConfig('production').nativeDeepLinkScheme).toBeNull();

		resetEnv({ NATIVE_DEEP_LINK_SCHEME: 'MyCustomApp' });
		expect(getServerConfig('production').nativeDeepLinkScheme).toBe('mycustomapp');

		expect(getServerConfig('production').nativeDeepLinkSchemeWarning).toBeNull();

		// A placeholder or unusable value disables the bridge in every mode and is reported.
		resetEnv({ NATIVE_DEEP_LINK_SCHEME: 'your-app-scheme' });
		for (const mode of ['production', 'development'] as const) {
			expect(getServerConfig(mode).nativeDeepLinkScheme).toBeNull();
			expect(getServerConfig(mode).nativeDeepLinkSchemeWarning).toContain(
				'NATIVE_DEEP_LINK_SCHEME'
			);
		}
	});
});
