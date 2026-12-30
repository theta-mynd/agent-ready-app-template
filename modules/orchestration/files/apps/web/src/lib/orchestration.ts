/**
 * Creates the idempotency key of an orchestration request. Call it in `load()` and send it in a
 * hidden field: a component runs on the server and in the browser, and would create two keys.
 *
 * With the same key, the API runs each step at most once and answers a repeated request with the
 * stored outcome. Keep the key while the outcome is unknown (`ApiUnavailableError`), and create a
 * new one after a success or a rejection. See `docs/modules/orchestration.md`.
 */
export function createOrchestrationRequestId(): string {
	return crypto.randomUUID();
}
