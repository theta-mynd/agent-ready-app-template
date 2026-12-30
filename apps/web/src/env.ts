import { defineEnvVars } from '@sveltejs/kit/env';

const optionalString = (value: string | undefined): string => value?.trim() ?? '';

export const variables = defineEnvVars({
	PUBLIC_APP_URL: { schema: optionalString },
	ORIGIN: { schema: optionalString },
	BETTER_AUTH_URL: { schema: optionalString },
	BETTER_AUTH_SECRET: { schema: optionalString },
	GOOGLE_CLIENT_ID: { schema: optionalString },
	GOOGLE_CLIENT_SECRET: { schema: optionalString },
	COGNITO_CLIENT_ID: { schema: optionalString },
	COGNITO_CLIENT_SECRET: { schema: optionalString },
	COGNITO_DOMAIN: { schema: optionalString },
	COGNITO_REGION: { schema: optionalString },
	COGNITO_USER_POOL_ID: { schema: optionalString },
	COGNITO_PASSKEY_MANAGEMENT_ENABLED: { schema: optionalString },
	MICROSOFT_CLIENT_ID: { schema: optionalString },
	MICROSOFT_CLIENT_SECRET: { schema: optionalString },
	MICROSOFT_TENANT_ID: { schema: optionalString },
	MICROSOFT_AUTHORITY: { schema: optionalString },
	ADDRESS_HEADER: { schema: optionalString },
	NATIVE_DEEP_LINK_SCHEME: { schema: optionalString },
	AUTH_ACCESS_MODE: { schema: optionalString },
	ALLOWED_EMAILS: { schema: optionalString },
	ALLOWED_DOMAINS: { schema: optionalString },
	ENABLE_E2E_PASSWORD_AUTH: { schema: optionalString },
	E2E_TEST_EMAIL: { schema: optionalString },
	E2E_TEST_PASSWORD: { schema: optionalString },
	E2E_TEST_EMAIL_2: { schema: optionalString },
	E2E_TEST_PASSWORD_2: { schema: optionalString },
	E2E_AUTH_STORE: { schema: optionalString },
	ENABLE_MOCK_SCREENS: { schema: optionalString },
	APP_STAGE: { schema: optionalString },
	GOOGLE_CLOUD_PROJECT: { schema: optionalString },
	FIRESTORE_EMULATOR_HOST: { schema: optionalString },
	ARCHITECTURE_VARIANT: { schema: optionalString },
	AUTH_DATABASE_URL: { schema: optionalString },
	API_BASE_URL: { schema: optionalString },
	API_AUDIENCE: { schema: optionalString },
	INTERNAL_API_JWT_SECRET: { schema: optionalString }
	// arat:module:web-env-vars
});
