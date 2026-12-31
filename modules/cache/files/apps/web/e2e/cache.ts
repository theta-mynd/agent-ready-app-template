// The cache, for the specs of pages that show a cached value.
// See "Testing with the Cache" in `docs/modules/cache.md`.
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';
import { envFileValue } from './env-file';

const API_ENV_FILE = fileURLToPath(new URL('../../api/.env', import.meta.url));

/** A setting of `apps/api`: from the shell (as in CI), or from `apps/api/.env`. An empty one in the shell counts. */
const apiSetting = (name: string) =>
	(process.env[name] ?? envFileValue(name, API_ENV_FILE))?.trim();

/**
 * Empties the local Valkey. Rows changed with `sql` do not pass through the API, so nothing calls `forget` for
 * them, and a page would show the value that an earlier test left.
 */
export async function clearCache(): Promise<void> {
	const host = apiSetting('CACHE_ENDPOINT');
	if (!host) {
		return; // The API runs without the cache.
	}
	const port = Number(apiSetting('CACHE_PORT') || 6379);
	await new Promise<void>((resolve, reject) => {
		const socket = connect(port, host, () => socket.write('FLUSHALL\r\n'));
		socket.once('data', (reply) => {
			if (reply.toString().startsWith('+OK')) {
				resolve();
			} else {
				reject(new Error(`Valkey did not empty the cache: ${reply}`));
			}
			socket.end();
		});
		socket.once('error', reject);
		socket.once('close', () => reject(new Error('Valkey closed the connection')));
	});
}
