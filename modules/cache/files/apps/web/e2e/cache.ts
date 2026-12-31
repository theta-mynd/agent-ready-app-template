// The cache, for the specs of pages that show a cached value.
// See "Testing with the Cache" in `docs/modules/cache.md`.
import { existsSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const API_ENV_FILE = fileURLToPath(new URL('../../api/.env', import.meta.url));

/** A setting of `apps/api`: from the shell (as in CI), or from `apps/api/.env`. An empty one in the shell counts. */
function apiSetting(name: string): string | undefined {
	const file = existsSync(API_ENV_FILE) ? readFileSync(API_ENV_FILE, 'utf8') : '';
	return (process.env[name] ?? parseEnv(file)[name])?.trim();
}

/**
 * Empties the local Valkey. Rows changed with `sql` do not pass through the API, so nothing calls `forget` for
 * them, and a page would show the value that an earlier test left.
 */
export async function clearCache(): Promise<void> {
	const host = apiSetting('CACHE_ENDPOINT');
	if (!host) {
		return; // The API runs without the cache.
	}
	if (/^(true|1)$/i.test(apiSetting('CACHE_TLS') ?? '')) {
		throw new Error(
			'clearCache empties only the local Valkey, which has no TLS. Set CACHE_TLS=false.'
		);
	}
	const port = Number(apiSetting('CACHE_PORT') || 6379);
	await new Promise<void>((resolve, reject) => {
		const socket = connect(port, host, () => socket.write('FLUSHALL\r\n'));
		socket.setTimeout(5_000, () =>
			socket.destroy(new Error('Valkey did not answer within 5 seconds'))
		);
		socket.once('data', (reply) => {
			if (reply.toString().startsWith('+OK')) {
				resolve();
			} else {
				reject(new Error(`Valkey did not empty the cache: ${reply.toString().trim()}`));
			}
			socket.destroy();
		});
		socket.once('error', reject);
		socket.once('close', () => reject(new Error('Valkey closed the connection')));
	});
}
