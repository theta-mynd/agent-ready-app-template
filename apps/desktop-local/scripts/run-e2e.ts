#!/usr/bin/env bun
/**
 * Runner for `bun run test:e2e` and `bun run test:mock` in `apps/desktop-local`.
 *
 * `apps/desktop-local` serves Vite dev directly (no `./build` staleness check needed), so this
 * runner focuses on:
 * 1. Failing fast when another process is already listening on the target E2E port unless the
 *    caller explicitly opts in via `E2E_REUSE_SERVER=true` (ignored in CI and coverage runs).
 * 2. Forwarding all CLI arguments to `playwright test` and exiting with its exact status code.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface TargetPortInfo {
	port: number;
	envVar: 'DESKTOP_LOCAL_E2E_PORT' | 'DESKTOP_LOCAL_E2E_MOCK_PORT';
	scriptName: 'test:e2e' | 'test:mock';
}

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

export function readEnvFileValue(appDir: string, name: string): string | undefined {
	const envPath = join(appDir, '.env');
	if (!existsSync(envPath)) {
		return undefined;
	}
	const line = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=(.*)$`, 'm');
	const value = readFileSync(envPath, 'utf8').match(line)?.[1];
	return value
		?.replace(/\s*#.*$/, '')
		.trim()
		.replace(/^(["'])(.*)\1$/, '$2');
}

export function parseRunnerArgs(argv: string[]): string[] {
	if (argv[0] === '--') {
		return argv.slice(1);
	}
	return [...argv];
}

export function shouldReuseExistingServer(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.E2E_REUSE_SERVER === 'true' && !env.CI && env.E2E_COVERAGE !== 'true';
}

export function resolveTargetPort(
	env: NodeJS.ProcessEnv = process.env,
	readEnvFile?: (name: string) => string | undefined
): TargetPortInfo {
	const mockScreens = env.E2E_MOCK_SCREENS === 'true';
	if (mockScreens) {
		const port =
			parsePort(env.DESKTOP_LOCAL_E2E_MOCK_PORT, 'DESKTOP_LOCAL_E2E_MOCK_PORT') ??
			parsePort(
				readEnvFile?.('DESKTOP_LOCAL_E2E_MOCK_PORT'),
				'DESKTOP_LOCAL_E2E_MOCK_PORT in apps/desktop-local/.env'
			) ??
			4176;
		return { port, envVar: 'DESKTOP_LOCAL_E2E_MOCK_PORT', scriptName: 'test:mock' };
	}

	const port =
		parsePort(env.DESKTOP_LOCAL_E2E_PORT, 'DESKTOP_LOCAL_E2E_PORT') ??
		parsePort(
			readEnvFile?.('DESKTOP_LOCAL_E2E_PORT'),
			'DESKTOP_LOCAL_E2E_PORT in apps/desktop-local/.env'
		) ??
		4175;
	return { port, envVar: 'DESKTOP_LOCAL_E2E_PORT', scriptName: 'test:e2e' };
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
	const readEnvFile = options.readEnvFile ?? ((name: string) => readEnvFileValue(appDir, name));

	const playwrightArgs = parseRunnerArgs(argv);
	const scriptName: TargetPortInfo['scriptName'] =
		env.E2E_MOCK_SCREENS === 'true' ? 'test:mock' : 'test:e2e';
	let playwrightEnv = env;

	if (!isPlaywrightInfoRequest(playwrightArgs)) {
		let target: TargetPortInfo;
		try {
			target = resolveTargetPort(env, readEnvFile);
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
		if (portInUse && reuseRequested) {
			log(
				`[${target.scriptName}] E2E_REUSE_SERVER=true: reusing the server already listening on port ${target.port}.`
			);
		}
		// This script starts with `--no-env-file`, and `playwright.config.ts` takes the port from the
		// process environment. Hand over the port resolved here (shell, then `.env`), so the port that
		// was checked is the port Playwright serves on.
		playwrightEnv = { ...env, [target.envVar]: String(target.port) };
	}

	const bunBin = 'bun' in process.versions ? process.execPath : 'bun';
	const playwrightResult =
		process.platform === 'win32'
			? runCommand(bunBin, ['x', 'playwright', 'test', ...playwrightArgs], {
					cwd: appDir,
					env: playwrightEnv
				})
			: runCommand(
					join(appDir, 'node_modules', '.bin', 'playwright'),
					['test', ...playwrightArgs],
					{ cwd: appDir, env: playwrightEnv }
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
