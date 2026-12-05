// Starts Tauri dev while forwarding the same resolved `DESKTOP_LOCAL_DEV_PORT` (default 5174)
// to both Vite (`strictPort: true`) and Tauri's `build.devUrl`, so parallel worktrees never
// collide with each other or with `apps/web` (port 5173).
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pickUnsetEnvFileValues, resolvePort } from '../e2e/env-file.js';

const appDir = resolve(import.meta.dir, '..');

const FORWARDED_DOTENV_KEYS = [
	'DESKTOP_LOCAL_DATA_DIR',
	'DESKTOP_LOCAL_DEV_EMAIL',
	'DESKTOP_LOCAL_DEV_PASSWORD',
	'DESKTOP_LOCAL_PETSTORE_API_URL',
	'DESKTOP_LOCAL_PETSTORE_PORT'
] as const;

const port = resolvePort('DESKTOP_LOCAL_DEV_PORT', 5174);
const forwardedDotenv = pickUnsetEnvFileValues(FORWARDED_DOTENV_KEYS);
const tauriConfigOverride = JSON.stringify({
	build: {
		devUrl: `http://localhost:${port}`,
		beforeDevCommand: 'bun run dev:web'
	}
});

const extraArgs = process.argv.slice(2);
const result = spawnSync('bunx', ['tauri', 'dev', '--config', tauriConfigOverride, ...extraArgs], {
	cwd: appDir,
	stdio: 'inherit',
	env: {
		...forwardedDotenv,
		...process.env,
		DESKTOP_LOCAL_DEV_PORT: String(port)
	}
});

if (result.error) {
	console.error(`Failed to launch tauri dev: ${result.error.message}`);
	process.exit(1);
}

process.exit(result.status ?? 0);
