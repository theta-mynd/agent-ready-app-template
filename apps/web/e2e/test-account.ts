// Fixed test-only values for the E2E server (playwright.config.ts) and the tests that sign in.
// Never read them from the shell or `.env`: the JSON report records `webServer.env`, so a real secret
// or password would end up in test-reports/.
export const E2E_TEST_EMAIL = 'e2e@example.com';
export const E2E_TEST_PASSWORD = 'e2e-local-password-1234';
export const E2E_TEST_EMAIL_2 = 'e2e-2@example.com';
export const E2E_TEST_PASSWORD_2 = 'e2e-local-password-5678';
export const E2E_BETTER_AUTH_SECRET = 'e2e-test-only-better-auth-secret-0000';
