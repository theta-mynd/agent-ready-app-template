import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ENV_FILE_PATH = fileURLToPath(new URL('../.env', import.meta.url));

/**
 * The value of `name` in `apps/web/.env`, or in the `.env` file at `path`. Package scripts do not
 * inherit `.env`, so the Playwright config and the tests read it.
 */
export function envFileValue(name: string, path = ENV_FILE_PATH): string | undefined {
	if (!existsSync(path)) {
		return undefined;
	}
	const line = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=(.*)$`, 'm');
	const value = readFileSync(path, 'utf8').match(line)?.[1];
	return value
		?.replace(/\s*#.*$/, '')
		.trim()
		.replace(/^(["'])(.*)\1$/, '$2');
}
