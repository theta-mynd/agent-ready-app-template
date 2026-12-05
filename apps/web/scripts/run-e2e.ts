#!/usr/bin/env bun
/**
 * Runner for `bun run test:e2e` and `bun run test:mock` in `apps/web`.
 *
 * 1. Fails fast when another process is already listening on the target E2E port unless the caller
 *    explicitly opts in via `E2E_REUSE_SERVER=true` (ignored in CI and coverage runs).
 * 2. Checks whether `./build/index.js` is missing or older than tracked build inputs and runs
 *    `bun run --bun build` automatically when stale (bypassable with `--no-build` or
 *    `E2E_SKIP_BUILD=true`, and skipped during coverage or when an opted-in server that is already
 *    listening is reused).
 * 3. Forwards all remaining arguments to `playwright test` and exits with its exact status code.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { envFileValue } from '../e2e/env-file';

export const BUILD_ENTRY_REL_PATH = 'build/index.js';
export const BUILD_INPUT_DIRS = ['src', 'messages', 'static'] as const;
export const BUILD_INPUT_FILES = [
	'package.json',
	'bun.lock',
	'svelte.config.js',
	'svelte.config.ts',
	'vite.config.ts',
	'vite.config.js',
	'tsconfig.json',
	'paraglide.config.ts',
	'paraglide.config.js',
	'project.inlang/settings.json'
] as const;
export const EXCLUDED_INPUT_DIRS = new Set(['src/lib/paraglide', 'src/lib/generated']);

export interface RunnerArgs {
	skipBuild: boolean;
	playwrightArgs: string[];
}

export interface TargetPortInfo {
	port: number;
	envVar: 'E2E_PORT' | 'E2E_MOCK_PORT';
	scriptName: 'test:e2e' | 'test:mock';
}

export interface InputFileInfo {
	path: string;
	mtimeMs: number;
}

export type BuildFreshnessResult =
	| { status: 'missing'; buildEntryPath: string }
	| {
			status: 'stale';
			buildEntryPath: string;
			buildMtimeMs: number;
			newestInput: InputFileInfo;
	  }
	| {
			status: 'fresh';
			buildEntryPath: string;
			buildMtimeMs: number;
			newestInput: InputFileInfo | null;
	  };

export function parsePort(raw: string | undefined, source: string): number | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) {
		return undefined;
	}
	const port = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
	if (!(port >= 1 && port <= 65535)) {
		throw new Error(`${source} must be a TCP port (1-65535), got ${JSON.stringify(trimmed)}`);
	}
	return port;
}

export function parseRunnerArgs(argv: string[]): RunnerArgs {
	let skipBuild = false;
	const playwrightArgs: string[] = [];

	for (const arg of argv) {
		if (arg === '--' && playwrightArgs.length === 0) {
			continue;
		}
		if (arg === '--no-build') {
			skipBuild = true;
			continue;
		}
		playwrightArgs.push(arg);
	}

	return { skipBuild, playwrightArgs };
}

export function shouldReuseExistingServer(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.E2E_REUSE_SERVER === 'true' && !env.CI && env.E2E_COVERAGE !== 'true';
}

export function shouldSkipBuild(options: {
	noBuildFlag: boolean;
	env?: NodeJS.ProcessEnv;
}): boolean {
	const env = options.env ?? process.env;
	return options.noBuildFlag || env.E2E_SKIP_BUILD === 'true' || env.E2E_COVERAGE === 'true';
}

export function resolveTargetPort(
	env: NodeJS.ProcessEnv = process.env,
	readEnvFile: (name: string) => string | undefined = envFileValue
): TargetPortInfo {
	const mockScreens = env.E2E_MOCK_SCREENS === 'true';
	if (mockScreens) {
		const port =
			parsePort(env.E2E_MOCK_PORT, 'E2E_MOCK_PORT') ??
			parsePort(readEnvFile('E2E_MOCK_PORT'), 'E2E_MOCK_PORT in apps/web/.env') ??
			4174;
		return { port, envVar: 'E2E_MOCK_PORT', scriptName: 'test:mock' };
	}

	const port =
		parsePort(env.E2E_PORT, 'E2E_PORT') ??
		parsePort(readEnvFile('E2E_PORT'), 'E2E_PORT in apps/web/.env') ??
		4173;
	return { port, envVar: 'E2E_PORT', scriptName: 'test:e2e' };
}

function normalizeRel(appDir: string, fullPath: string): string {
	return relative(appDir, fullPath).replace(/\\/g, '/');
}

/**
 * A directory that directly holds a generated directory. `compile-i18n` and `generate-licenses`
 * rewrite its entries on every `check`, `test:unit`, and `build`, so its own mtime says nothing.
 */
function holdsGeneratedDir(relDir: string): boolean {
	for (const excluded of EXCLUDED_INPUT_DIRS) {
		if (excluded.slice(0, excluded.lastIndexOf('/')) === relDir) return true;
	}
	return false;
}

function findNewestInputInDir(
	appDir: string,
	dirPath: string,
	currentNewest: InputFileInfo | null
): InputFileInfo | null {
	if (!existsSync(dirPath)) return currentNewest;
	let newest = currentNewest;

	for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
		if (entry.name === 'node_modules') continue;
		const fullPath = join(dirPath, entry.name);
		const relPath = normalizeRel(appDir, fullPath);
		if (EXCLUDED_INPUT_DIRS.has(relPath)) continue;

		if (entry.isDirectory()) {
			newest = findNewestInputInDir(appDir, fullPath, newest);
			continue;
		}
		if (entry.isFile() || entry.isSymbolicLink()) {
			let stat: ReturnType<typeof statSync>;
			try {
				stat = statSync(fullPath);
			} catch {
				continue;
			}
			if (stat.isDirectory()) {
				newest = findNewestInputInDir(appDir, fullPath, newest);
			} else if (stat.isFile() && (!newest || stat.mtimeMs > newest.mtimeMs)) {
				newest = { path: relPath, mtimeMs: stat.mtimeMs };
			}
		}
	}

	// A directory's own mtime moves when an entry is added, removed, or renamed. It is the only trace
	// a deleted or `mv`-ed input leaves (`mv` keeps the file's mtime), so it counts as an input too.
	const relDir = normalizeRel(appDir, dirPath);
	if (!holdsGeneratedDir(relDir)) {
		try {
			const dirStat = statSync(dirPath);
			if (!newest || dirStat.mtimeMs > newest.mtimeMs) {
				newest = { path: `${relDir}/`, mtimeMs: dirStat.mtimeMs };
			}
		} catch {
			// Removed while scanning; the parent directory's mtime covers it.
		}
	}

	return newest;
}

export function checkBuildFreshness(appDir: string): BuildFreshnessResult {
	const buildEntryFullPath = join(appDir, BUILD_ENTRY_REL_PATH);
	let buildMtimeMs: number;
	try {
		const buildStat = statSync(buildEntryFullPath);
		if (!buildStat.isFile()) {
			return { status: 'missing', buildEntryPath: BUILD_ENTRY_REL_PATH };
		}
		buildMtimeMs = buildStat.mtimeMs;
	} catch {
		return { status: 'missing', buildEntryPath: BUILD_ENTRY_REL_PATH };
	}

	let newest: InputFileInfo | null = null;
	for (const relDir of BUILD_INPUT_DIRS) {
		newest = findNewestInputInDir(appDir, join(appDir, relDir), newest);
	}
	for (const relFile of BUILD_INPUT_FILES) {
		const fullPath = join(appDir, relFile);
		if (!existsSync(fullPath)) continue;
		let stat: ReturnType<typeof statSync>;
		try {
			stat = statSync(fullPath);
		} catch {
			continue;
		}
		if (stat.isFile() && (!newest || stat.mtimeMs > newest.mtimeMs)) {
			newest = { path: relFile, mtimeMs: stat.mtimeMs };
		}
	}

	if (newest && newest.mtimeMs > buildMtimeMs) {
		return {
			status: 'stale',
			buildEntryPath: BUILD_ENTRY_REL_PATH,
			buildMtimeMs,
			newestInput: newest
		};
	}

	return {
		status: 'fresh',
		buildEntryPath: BUILD_ENTRY_REL_PATH,
		buildMtimeMs,
		newestInput: newest
	};
}

function probeTcpHost(host: string, port: number, timeoutMs: number): Promise<boolean> {
	return new Promise((resolveProbe) => {
		let settled = false;
		const finish = (listening: boolean) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			resolveProbe(listening);
		};

		const socket = createConnection({ host, port });
		socket.setTimeout(timeoutMs);
		socket.once('connect', () => finish(true));
		socket.once('timeout', () => finish(false));
		socket.once('error', () => finish(false));
	});
}

export async function isPortListening(port: number, timeoutMs = 1000): Promise<boolean> {
	const [ipv4, ipv6] = await Promise.all([
		probeTcpHost('127.0.0.1', port, timeoutMs),
		probeTcpHost('::1', port, timeoutMs)
	]);
	return ipv4 || ipv6;
}

export function formatPortInUseError(target: TargetPortInfo): string {
	const examplePort = target.port < 65525 ? target.port + 10 : target.port - 10;
	return [
		`Error: Port ${target.port} is already in use (something is already listening on localhost:${target.port}).`,
		'Refusing to silently reuse an existing server that this run did not start.',
		'To proceed, either:',
		`  - Stop the process listening on port ${target.port},`,
		`  - Pick another port with ${target.envVar}=<port> (e.g. ${target.envVar}=${examplePort} bun run ${target.scriptName}), or`,
		'  - Explicitly opt in to reusing the running server with E2E_REUSE_SERVER=true.'
	].join('\n');
}

export async function assertPortAvailable(options: {
	target: TargetPortInfo;
	env?: NodeJS.ProcessEnv;
	probe?: (port: number) => Promise<boolean>;
}): Promise<void> {
	const env = options.env ?? process.env;
	if (shouldReuseExistingServer(env)) {
		return;
	}
	const probe = options.probe ?? isPortListening;
	if (await probe(options.target.port)) {
		throw new Error(formatPortInUseError(options.target));
	}
}

export interface RunCommandResult {
	status: number | null;
	error?: Error;
}

export type CommandRunner = (
	command: string,
	args: string[],
	options: { cwd: string; env: NodeJS.ProcessEnv }
) => RunCommandResult;

function defaultCommandRunner(
	command: string,
	args: string[],
	options: { cwd: string; env: NodeJS.ProcessEnv }
): RunCommandResult {
	const result = spawnSync(command, args, {
		cwd: options.cwd,
		env: options.env,
		stdio: 'inherit'
	});
	return { status: result.status, error: result.error };
}

export interface RunE2eOptions {
	appDir?: string;
	argv?: string[];
	env?: NodeJS.ProcessEnv;
	readEnvFile?: (name: string) => string | undefined;
	probePort?: (port: number) => Promise<boolean>;
	runCommand?: CommandRunner;
	log?: (message: string) => void;
}

const PLAYWRIGHT_INFO_FLAGS = new Set(['--help', '-h', '--version', '-v', '--list']);

export function isPlaywrightInfoRequest(args: readonly string[]): boolean {
	for (const arg of args) {
		if (arg === '--') break;
		if (PLAYWRIGHT_INFO_FLAGS.has(arg)) return true;
	}
	return false;
}

export async function runE2e(options: RunE2eOptions = {}): Promise<number> {
	const appDir = options.appDir ?? resolve(dirname(fileURLToPath(import.meta.url)), '..');
	const argv = options.argv ?? process.argv.slice(2);
	const env = options.env ?? process.env;
	const runCommand = options.runCommand ?? defaultCommandRunner;
	const log = options.log ?? ((message: string) => console.error(message));

	const { skipBuild: noBuildFlag, playwrightArgs } = parseRunnerArgs(argv);
	const scriptName: TargetPortInfo['scriptName'] =
		env.E2E_MOCK_SCREENS === 'true' ? 'test:mock' : 'test:e2e';
	const bunBin = 'bun' in process.versions ? process.execPath : 'bun';

	if (!isPlaywrightInfoRequest(playwrightArgs)) {
		let target: TargetPortInfo;
		try {
			target = resolveTargetPort(env, options.readEnvFile);
		} catch (err) {
			log(`[${scriptName}] ${err instanceof Error ? err.message : String(err)}`);
			return 1;
		}

		const portInUse = await (options.probePort ?? isPortListening)(target.port);
		const reuseRequested = shouldReuseExistingServer(env);
		if (portInUse && !reuseRequested) {
			log(formatPortInUseError(target));
			return 1;
		}
		// Only a server that is actually listening gets reused. With nothing on the port Playwright starts
		// `bun ./build` itself, so `E2E_REUSE_SERVER=true` alone must not skip the freshness check.
		const reusingRunningServer = portInUse && reuseRequested;
		if (reusingRunningServer) {
			log(
				`[${target.scriptName}] E2E_REUSE_SERVER=true: reusing the server already listening on port ${target.port}; ./build is not checked.`
			);
		}

		if (!reusingRunningServer && !shouldSkipBuild({ noBuildFlag, env })) {
			let freshness: BuildFreshnessResult;
			try {
				freshness = checkBuildFreshness(appDir);
			} catch (err) {
				log(
					`[${target.scriptName}] Failed to inspect ./build freshness: ${err instanceof Error ? err.message : String(err)}`
				);
				return 1;
			}
			if (freshness.status !== 'fresh') {
				const reason =
					freshness.status === 'missing'
						? `./${freshness.buildEntryPath} is missing`
						: `./${freshness.buildEntryPath} is stale (${freshness.newestInput.path} ${
								freshness.newestInput.path.endsWith('/')
									? 'had an entry added, removed, or renamed'
									: 'is newer'
							})`;
				log(
					`[${target.scriptName}] ${reason}. Running \`bun run --bun build\`... ` +
						'(pass --no-build or E2E_SKIP_BUILD=true to skip)'
				);
				const buildResult = runCommand(bunBin, ['run', '--bun', 'build'], { cwd: appDir, env });
				if (buildResult.error) {
					log(`[${target.scriptName}] Failed to run build: ${buildResult.error.message}`);
					return 1;
				}
				if ((buildResult.status ?? 1) !== 0) {
					return buildResult.status ?? 1;
				}
			}
		}
	}

	const playwrightResult =
		process.platform === 'win32'
			? runCommand(bunBin, ['x', 'playwright', 'test', ...playwrightArgs], { cwd: appDir, env })
			: runCommand(
					join(appDir, 'node_modules', '.bin', 'playwright'),
					['test', ...playwrightArgs],
					{ cwd: appDir, env }
				);

	if (playwrightResult.error) {
		log(`[${scriptName}] Failed to launch Playwright: ${playwrightResult.error.message}`);
		return 1;
	}
	return playwrightResult.status ?? 1;
}

function isMainModule(metaUrl: string): boolean {
	if (!process.argv[1]) return false;
	try {
		return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl));
	} catch {
		return resolve(process.argv[1]) === resolve(fileURLToPath(metaUrl));
	}
}

if (isMainModule(import.meta.url)) {
	const exitCode = await runE2e();
	process.exit(exitCode);
}
