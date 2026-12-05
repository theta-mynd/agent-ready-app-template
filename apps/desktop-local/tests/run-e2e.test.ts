import { readFileSync } from 'node:fs';
import { type AddressInfo, createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
	assertPortAvailable,
	isPortListening,
	parseRunnerArgs,
	resolveTargetPort,
	runE2e,
	shouldReuseExistingServer
} from '../scripts/run-e2e';

const activeServers: Server[] = [];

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
});

describe('apps/desktop-local scripts/run-e2e.ts', () => {
	describe('parseRunnerArgs', () => {
		it('forwards CLI args and strips an optional leading -- separator', () => {
			expect(parseRunnerArgs(['e2e/smoke.spec.ts', '--headed'])).toEqual([
				'e2e/smoke.spec.ts',
				'--headed'
			]);
			expect(parseRunnerArgs(['--', 'e2e/smoke.spec.ts', '--grep', 'todos'])).toEqual([
				'e2e/smoke.spec.ts',
				'--grep',
				'todos'
			]);
		});
	});

	describe('shouldReuseExistingServer', () => {
		it('enables reuse only when E2E_REUSE_SERVER=true outside CI and coverage', () => {
			expect(shouldReuseExistingServer({})).toBe(false);
			expect(shouldReuseExistingServer({ E2E_REUSE_SERVER: 'true' })).toBe(true);
			expect(shouldReuseExistingServer({ E2E_REUSE_SERVER: 'true', CI: 'true' })).toBe(false);
			expect(shouldReuseExistingServer({ E2E_REUSE_SERVER: 'true', E2E_COVERAGE: 'true' })).toBe(
				false
			);
		});
	});

	describe('resolveTargetPort', () => {
		it('resolves default and overridden ports for test:e2e and test:mock', () => {
			expect(resolveTargetPort({}, () => undefined)).toEqual({
				port: 4175,
				envVar: 'DESKTOP_LOCAL_E2E_PORT',
				scriptName: 'test:e2e'
			});
			expect(resolveTargetPort({ E2E_MOCK_SCREENS: 'true' }, () => undefined)).toEqual({
				port: 4176,
				envVar: 'DESKTOP_LOCAL_E2E_MOCK_PORT',
				scriptName: 'test:mock'
			});
			expect(
				resolveTargetPort({ DESKTOP_LOCAL_E2E_PORT: '14494' }, (name) =>
					name === 'DESKTOP_LOCAL_E2E_PORT' ? '4995' : undefined
				)
			).toEqual({
				port: 14494,
				envVar: 'DESKTOP_LOCAL_E2E_PORT',
				scriptName: 'test:e2e'
			});
			expect(
				resolveTargetPort({ E2E_MOCK_SCREENS: 'true' }, (name) =>
					name === 'DESKTOP_LOCAL_E2E_MOCK_PORT' ? '4996' : undefined
				)
			).toEqual({
				port: 4996,
				envVar: 'DESKTOP_LOCAL_E2E_MOCK_PORT',
				scriptName: 'test:mock'
			});
		});

		it('rejects non-port values', () => {
			expect(() => resolveTargetPort({ DESKTOP_LOCAL_E2E_PORT: 'nope' }, () => undefined)).toThrow(
				/must be a TCP port/
			);
		});
	});

	describe('port-in-use detection', () => {
		it('fails with actionable error when port is occupied and passes when free or opted in', async () => {
			const { server, port } = await startEphemeralServer();
			expect(await isPortListening(port)).toBe(true);

			const target = {
				port,
				envVar: 'DESKTOP_LOCAL_E2E_PORT' as const,
				scriptName: 'test:e2e' as const
			};
			await expect(assertPortAvailable({ target, env: {} })).rejects.toThrow(
				new RegExp(`${port}.*DESKTOP_LOCAL_E2E_PORT.*E2E_REUSE_SERVER=true`, 's')
			);

			await expect(
				assertPortAvailable({ target, env: { E2E_REUSE_SERVER: 'true' } })
			).resolves.toBeUndefined();

			await expect(
				assertPortAvailable({ target, env: { E2E_REUSE_SERVER: 'true', CI: 'true' } })
			).rejects.toThrow(new RegExp(`Port ${port} is already in use`));

			await closeServer(server);
			expect(await isPortListening(port)).toBe(false);
			await expect(assertPortAvailable({ target, env: {} })).resolves.toBeUndefined();
		});
	});

	describe('runE2e orchestration', () => {
		it('fails fast without launching Playwright when the port is occupied', async () => {
			const { port } = await startEphemeralServer();
			const commands: string[][] = [];
			const logs: string[] = [];

			const exitCode = await runE2e({
				argv: ['e2e/smoke.spec.ts'],
				env: { DESKTOP_LOCAL_E2E_PORT: String(port) },
				readEnvFile: () => undefined,
				runCommand: (_command, args) => {
					commands.push(args);
					return { status: 0 };
				},
				log: (msg) => logs.push(msg)
			});

			expect(exitCode).toBe(1);
			expect(commands).toEqual([]);
			expect(logs.join('\n')).toContain(String(port));
			expect(logs.join('\n')).toContain('DESKTOP_LOCAL_E2E_PORT');
			expect(logs.join('\n')).toContain('E2E_REUSE_SERVER=true');
		});

		it('forwards CLI args and preserves Playwright exit code when port is free or reused', async () => {
			const { port } = await startEphemeralServer();
			const commands: string[][] = [];

			const exitCode = await runE2e({
				argv: ['e2e/smoke.spec.ts', '--headed'],
				env: { DESKTOP_LOCAL_E2E_PORT: String(port), E2E_REUSE_SERVER: 'true' },
				readEnvFile: () => undefined,
				runCommand: (_command, args) => {
					commands.push(args);
					return { status: 3 };
				},
				log: () => {}
			});

			expect(exitCode).toBe(3);
			expect(commands).toEqual([['test', 'e2e/smoke.spec.ts', '--headed']]);
		});

		it('skips port probe for Playwright info flags (--list / --help)', async () => {
			const commands: string[][] = [];
			let probed = false;

			const exitCode = await runE2e({
				argv: ['--list'],
				env: { DESKTOP_LOCAL_E2E_PORT: '14494' },
				readEnvFile: () => undefined,
				probePort: async () => {
					probed = true;
					return true;
				},
				runCommand: (_command, args) => {
					commands.push(args);
					return { status: 0 };
				},
				log: () => {}
			});

			expect(exitCode).toBe(0);
			expect(probed).toBe(false);
			expect(commands).toEqual([['test', '--list']]);
		});

		it('hands the port resolved from .env to Playwright (the config reads process.env)', async () => {
			const seen: Array<Record<string, string | undefined>> = [];
			const run = (env: NodeJS.ProcessEnv) =>
				runE2e({
					argv: [],
					env,
					readEnvFile: (name) =>
						({ DESKTOP_LOCAL_E2E_PORT: '14501', DESKTOP_LOCAL_E2E_MOCK_PORT: '14502' })[name],
					probePort: async () => false,
					runCommand: (_command, _args, options) => {
						seen.push({
							e2e: options.env.DESKTOP_LOCAL_E2E_PORT,
							mock: options.env.DESKTOP_LOCAL_E2E_MOCK_PORT
						});
						return { status: 0 };
					},
					log: () => {}
				});

			expect(await run({})).toBe(0);
			expect(await run({ E2E_MOCK_SCREENS: 'true' })).toBe(0);
			// A value from the shell still wins over `.env`.
			expect(await run({ DESKTOP_LOCAL_E2E_PORT: '14503' })).toBe(0);

			expect(seen).toEqual([
				{ e2e: '14501', mock: undefined },
				{ e2e: undefined, mock: '14502' },
				{ e2e: '14503', mock: undefined }
			]);
		});

		it('formats invalid port errors and exits 1 without throwing', async () => {
			const logs: string[] = [];
			const exitCode = await runE2e({
				argv: [],
				env: { DESKTOP_LOCAL_E2E_PORT: '99999' },
				readEnvFile: () => undefined,
				log: (msg) => logs.push(msg)
			});

			expect(exitCode).toBe(1);
			expect(logs.join('\n')).toContain('DESKTOP_LOCAL_E2E_PORT must be a TCP port');
		});
	});

	describe('package.json scripts', () => {
		it('starts run-e2e.ts with --no-env-file so apps/desktop-local/.env does not leak switches into Playwright', () => {
			const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
				scripts: Record<string, string>;
			};
			expect(pkg.scripts['test:e2e']).toBe('bun --no-env-file scripts/run-e2e.ts');
			expect(pkg.scripts['test:mock']).toBe(
				'E2E_MOCK_SCREENS=true bun --no-env-file scripts/run-e2e.ts'
			);
		});
	});
});
