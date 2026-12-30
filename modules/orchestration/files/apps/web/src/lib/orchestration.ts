/**
 * Generates an idempotency key for an orchestration request when a form is first rendered.
 *
 * Reusing the same `requestId` across double-clicks, network retries, and page reloads ensures
 * the backend executes each domain step at most once and returns the stored outcome on replay.
 */
export function createOrchestrationRequestId(): string {
	return crypto.randomUUID();
}
