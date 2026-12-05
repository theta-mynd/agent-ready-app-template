import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	assertPortAvailable,
	checkBuildFreshness,
	isPortListening,
	parseRunnerArgs,
	resolveTargetPort,
	runE2e,
	shouldReuseExistingServer,
	shouldSkipBuild
} from '../scripts/run-e2e';

const tempDirs: string[] = [];
const activeServers: Server[] = [];

function createTempAppDir(): string {
	const dir = mkdtempSync(join(tmpdir(), 'web-run-e2e-'));
	tempDirs.push(dir);
	return dir;
}

function writeFileWithMtime(appDir: string, relPath: string, mtimeMs: number): void {
	const fullPath = join(appDir, relPath);
	mkdirSync(dirname(fullPath), { recursive: true });
	writeFileSync(fullPath, `// ${relPath}\n`);
	const mtime = new Date(mtimeMs);
	utimesSync(fullPath, mtime, mtime);
}

async function startEphemeralServer(host = '127.0.0.1'): Promise<{ server: Server; port: number }> {
	const server = createServer();
	activeServers.push(server);
	await new Promise<void>((resolveListen, rejectListen) => {
		server.once('error', rejectListen);
		server.listen(0, host, () => resolveListen());
	});
	const address = server.address() as AddressInfo;
	return { server, port: address.port };
}

async function closeServer(server: Server): Promise<void> {
	if (!server.listening) return;
	await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
}

afterEach(async () => {
	while (activeServers.length > 0) {
		const server = activeServers.pop();
		if (server) await closeServer(server);
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe('apps/web scripts/run-e2e.ts', () => {
	describe('parseRunnerArgs', () => {
		it('strips --no-build and forwards remaining Playwright args', () => {
			expect(parseRunnerArgs(['--no-build', 'e2e/smoke.spec.ts', '--headed'])).toEqual({
				skipBuild: true,
				playwrightArgs: ['e2e/smoke.spec.ts', '--headed']
			});
			expect(parseRunnerArgs(['e2e/smoke.spec.ts', '--no-build', '--grep', 'login'])).toEqual({
				skipBuild: true,
				playwrightArgs: ['e2e/smoke.spec.ts', '--grep', 'login']
			});
		});

		it('handles optional -- separator without leaking it to Playwright', () => {
			expect(parseRunnerArgs(['--', '--no-build', 'e2e/smoke.spec.ts'])).toEqual({
				skipBuild: true,
				playwrightArgs: ['e2e/smoke.spec.ts']
			});
			expect(parseRunnerArgs(['--', 'e2e/smoke.spec.ts', '--headed'])).toEqual({
				skipBuild: false,
				playwrightArgs: ['e2e/smoke.spec.ts', '--headed']
			});
		});
	});

	describe('shouldReuseExistingServer & shouldSkipBuild', () => {
		it('enables reuse only when E2E_REUSE_SERVER=true outside CI and coverage', () => {
			expect(shouldReuseExistingServer({})).toBe(false);
			expect(shouldReuseExistingServer({ E2E_REUSE_SERVER: 'true' })).toBe(true);
			expect(shouldReuseExistingServer({ E2E_REUSE_SERVER: 'true', CI: 'true' })).toBe(false);
			expect(shouldReuseExistingServer({ E2E_REUSE_SERVER: 'true', E2E_COVERAGE: 'true' })).toBe(
				false
			);
		});

		it('skips build on --no-build, E2E_SKIP_BUILD=true, E2E_COVERAGE=true, or opt-in reuse', () => {
			expect(shouldSkipBuild({ noBuildFlag: false, env: {} })).toBe(false);
			expect(shouldSkipBuild({ noBuildFlag: true, env: {} })).toBe(true);
			expect(shouldSkipBuild({ noBuildFlag: false, env: { E2E_SKIP_BUILD: 'true' } })).toBe(true);
			expect(shouldSkipBuild({ noBuildFlag: false, env: { E2E_COVERAGE: 'true' } })).toBe(true);
			expect(shouldSkipBuild({ noBuildFlag: false, env: { E2E_REUSE_SERVER: 'true' } })).toBe(true);
			expect(
				shouldSkipBuild({ noBuildFlag: false, env: { E2E_REUSE_SERVER: 'true', CI: 'true' } })
			).toBe(false);
		});
	});

	describe('resolveTargetPort', () => {
		it('resolves default and overridden ports for test:e2e and test:mock', () => {
			expect(resolveTargetPort({}, () => undefined)).toEqual({
				port: 4173,
				envVar: 'E2E_PORT',
				scriptName: 'test:e2e'
			});
			expect(resolveTargetPort({ E2E_MOCK_SCREENS: 'true' }, () => undefined)).toEqual({
				port: 4174,
				envVar: 'E2E_MOCK_PORT',
				scriptName: 'test:mock'
			});
			expect(
				resolveTargetPort({ E2E_PORT: '14294' }, (name) =>
					name === 'E2E_PORT' ? '4999' : undefined
				)
			).toEqual({
				port: 14294,
				envVar: 'E2E_PORT',
				scriptName: 'test:e2e'
			});
			expect(resolveTargetPort({}, (name) => (name === 'E2E_PORT' ? '4999' : undefined))).toEqual({
				port: 4999,
				envVar: 'E2E_PORT',
				scriptName: 'test:e2e'
			});
		});

		it('rejects non-port values', () => {
			expect(() => resolveTargetPort({ E2E_PORT: 'abc' }, () => undefined)).toThrow(
				/must be a TCP port/
			);
			expect(() => resolveTargetPort({ E2E_PORT: '70000' }, () => undefined)).toThrow(
				/must be a TCP port/
			);
		});
	});

	describe('checkBuildFreshness', () => {
		const baseTime = 1_700_000_000_000;

		it('reports missing when build/index.js does not exist', () => {
			const appDir = createTempAppDir();
			writeFileWithMtime(appDir, 'src/routes/+page.svelte', baseTime);

			expect(checkBuildFreshness(appDir)).toEqual({
				status: 'missing',
				buildEntryPath: 'build/index.js'
			});
		});

		it('reports fresh when build/index.js is newer than all tracked inputs', () => {
			const appDir = createTempAppDir();
			writeFileWithMtime(appDir, 'src/routes/+page.svelte', baseTime);
			writeFileWithMtime(appDir, 'messages/en.json', baseTime + 1_000);
			writeFileWithMtime(appDir, 'static/favicon.svg', baseTime + 2_000);
			writeFileWithMtime(appDir, 'package.json', baseTime + 3_000);
			writeFileWithMtime(appDir, 'build/index.js', baseTime + 10_000);

			const result = checkBuildFreshness(appDir);
			expect(result.status).toBe('fresh');
		});

		it('reports stale when a file under src/ or messages/ is newer than build/index.js', () => {
			const appDir = createTempAppDir();
			writeFileWithMtime(appDir, 'src/routes/+page.svelte', baseTime);
			writeFileWithMtime(appDir, 'build/index.js', baseTime + 5_000);
			writeFileWithMtime(appDir, 'messages/ja.json', baseTime + 10_000);

			const messageResult = checkBuildFreshness(appDir);
			expect(messageResult.status).toBe('stale');
			if (messageResult.status === 'stale') {
				expect(messageResult.newestInput.path).toBe('messages/ja.json');
			}

			writeFileWithMtime(appDir, 'src/lib/server/auth.ts', baseTime + 20_000);
			const srcResult = checkBuildFreshness(appDir);
			expect(srcResult.status).toBe('stale');
			if (srcResult.status === 'stale') {
				expect(srcResult.newestInput.path).toBe('src/lib/server/auth.ts');
			}
		});

		it('ignores generated directories src/lib/paraglide, src/lib/generated, and node_modules', () => {
			const appDir = createTempAppDir();
			writeFileWithMtime(appDir, 'src/routes/+page.svelte', baseTime);
			writeFileWithMtime(appDir, 'build/index.js', baseTime + 5_000);
			writeFileWithMtime(appDir, 'src/lib/paraglide/messages.js', baseTime + 50_000);
			writeFileWithMtime(appDir, 'src/lib/generated/licenses.json', baseTime + 60_000);
			writeFileWithMtime(appDir, 'src/node_modules/pkg/index.js', baseTime + 70_000);

			const result = checkBuildFreshness(appDir);
			expect(result.status).toBe('fresh');
		});
	});

	describe('port-in-use detection', () => {
		it('detects a real listener, fails with actionable message, and succeeds once free', async () => {
			const { server, port } = await startEphemeralServer();
			expect(await isPortListening(port)).toBe(true);

			const target = { port, envVar: 'E2E_PORT' as const, scriptName: 'test:e2e' as const };
			await expect(assertPortAvailable({ target, env: {} })).rejects.toThrow(
				new RegExp(`${port}.*E2E_PORT.*E2E_REUSE_SERVER=true`, 's')
			);

			// Explicitly opting in outside CI skips the port-in-use error.
			await expect(
				assertPortAvailable({ target, env: { E2E_REUSE_SERVER: 'true' } })
			).resolves.toBeUndefined();

			// CI and E2E_COVERAGE still refuse reuse even when E2E_REUSE_SERVER=true.
			await expect(
				assertPortAvailable({ target, env: { E2E_REUSE_SERVER: 'true', CI: 'true' } })
			).rejects.toThrow(new RegExp(`Port ${port} is already in use`));
			await expect(
				assertPortAvailable({ target, env: { E2E_REUSE_SERVER: 'true', E2E_COVERAGE: 'true' } })
			).rejects.toThrow(new RegExp(`Port ${port} is already in use`));

			await closeServer(server);
			expect(await isPortListening(port)).toBe(false);
			await expect(assertPortAvailable({ target, env: {} })).resolves.toBeUndefined();
		});
	});

	describe('runE2e orchestration', () => {
		const baseTime = 1_700_000_000_000;

		it('fails fast without building or launching Playwright when the port is occupied', async () => {
			const appDir = createTempAppDir();
			const { port } = await startEphemeralServer();
			const commands: Array<{ command: string; args: string[] }> = [];
			const logs: string[] = [];

			const exitCode = await runE2e({
				appDir,
				argv: ['e2e/smoke.spec.ts'],
				env: { E2E_PORT: String(port) },
				readEnvFile: () => undefined,
				runCommand: (command, args) => {
					commands.push({ command, args });
					return { status: 0 };
				},
				log: (msg) => logs.push(msg)
			});

			expect(exitCode).toBe(1);
			expect(commands).toEqual([]);
			expect(logs.join('\n')).toContain(String(port));
			expect(logs.join('\n')).toContain('E2E_REUSE_SERVER=true');
		});

		it('rebuilds stale builds, forwards Playwright args, and preserves Playwright exit code', async () => {
			const appDir = createTempAppDir();
			writeFileWithMtime(appDir, 'build/index.js', baseTime);
			writeFileWithMtime(appDir, 'src/routes/+page.svelte', baseTime + 5_000);

			const commands: Array<{ command: string; args: string[] }> = [];
			const logs: string[] = [];

			const exitCode = await runE2e({
				appDir,
				argv: ['e2e/smoke.spec.ts', '--headed'],
				env: { E2E_PORT: '14294' },
				readEnvFile: () => undefined,
				probePort: async () => false,
				runCommand: (command, args) => {
					commands.push({ command, args });
					return { status: args[0] === 'run' ? 0 : 2 };
				},
				log: (msg) => logs.push(msg)
			});

			expect(exitCode).toBe(2);
			expect(commands).toHaveLength(2);
			expect(commands[0].args).toEqual(['run', '--bun', 'build']);
			expect(commands[1].args).toEqual(['test', 'e2e/smoke.spec.ts', '--headed']);
			expect(logs.join('\n')).toContain('src/routes/+page.svelte');
			expect(logs.join('\n')).toContain('--no-build');
			expect(logs.join('\n')).toContain('E2E_SKIP_BUILD=true');
		});

		it('skips build when fresh, when --no-build is passed, or when E2E_SKIP_BUILD=true', async () => {
			const appDir = createTempAppDir();
			writeFileWithMtime(appDir, 'src/routes/+page.svelte', baseTime);
			writeFileWithMtime(appDir, 'build/index.js', baseTime + 5_000);

			const freshCalls: string[][] = [];
			expect(
				await runE2e({
					appDir,
					argv: ['e2e/smoke.spec.ts'],
					env: { E2E_PORT: '14294' },
					readEnvFile: () => undefined,
					probePort: async () => false,
					runCommand: (_command, args) => {
						freshCalls.push(args);
						return { status: 0 };
					},
					log: () => {}
				})
			).toBe(0);
			expect(freshCalls).toEqual([['test', 'e2e/smoke.spec.ts']]);

			// Make build stale, then bypass via --no-build and E2E_SKIP_BUILD=true.
			writeFileWithMtime(appDir, 'src/routes/+page.svelte', baseTime + 15_000);

			const noBuildCalls: string[][] = [];
			expect(
				await runE2e({
					appDir,
					argv: ['--no-build', 'e2e/smoke.spec.ts'],
					env: { E2E_PORT: '14294' },
					readEnvFile: () => undefined,
					probePort: async () => false,
					runCommand: (_command, args) => {
						noBuildCalls.push(args);
						return { status: 0 };
					},
					log: () => {}
				})
			).toBe(0);
			expect(noBuildCalls).toEqual([['test', 'e2e/smoke.spec.ts']]);

			const skipEnvCalls: string[][] = [];
			expect(
				await runE2e({
					appDir,
					argv: ['e2e/smoke.spec.ts'],
					env: { E2E_PORT: '14294', E2E_SKIP_BUILD: 'true' },
					readEnvFile: () => undefined,
					probePort: async () => false,
					runCommand: (_command, args) => {
						skipEnvCalls.push(args);
						return { status: 0 };
					},
					log: () => {}
				})
			).toBe(0);
			expect(skipEnvCalls).toEqual([['test', 'e2e/smoke.spec.ts']]);
		});
	});
});
