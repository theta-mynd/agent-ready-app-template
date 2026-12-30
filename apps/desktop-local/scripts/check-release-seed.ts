// Verifies three release-build security invariants for apps/desktop-local without ever
// modifying tracked files in the working tree:
// 1. Building in release mode with the template's `com.example.*` identifier fails fast in build.rs.
// 2. Positive control: the compiled debug binary DOES contain the dev seed constants parsed from
//    `src-tauri/src/dev_seed.rs` (proving the binary scan is effective).
// 3. Release binary compiled from a temporary copy with a non-placeholder identifier contains
//    NONE of those dev seed constants.
import { spawnSync } from 'node:child_process';
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tauriDir = join(appDir, 'src-tauri');
const confPath = join(tauriDir, 'tauri.conf.json');
const devSeedPath = join(tauriDir, 'src', 'dev_seed.rs');

interface CargoMetadata {
	packages: Array<{
		name: string;
		default_run?: string | null;
		targets: Array<{ name: string; kind: string[] }>;
	}>;
}

function readDevSeedConstants(): { email: string; password: string } {
	const source = readFileSync(devSeedPath, 'utf8');
	const emailMatch = source.match(/pub const DEFAULT_DEV_EMAIL:\s*&str\s*=\s*"([^"]+)";/);
	const passwordMatch = source.match(/pub const DEFAULT_DEV_PASSWORD:\s*&str\s*=\s*"([^"]+)";/);
	if (!emailMatch?.[1] || !passwordMatch?.[1]) {
		throw new Error(`Failed to parse DEFAULT_DEV_EMAIL / DEFAULT_DEV_PASSWORD from ${devSeedPath}`);
	}
	return { email: emailMatch[1], password: passwordMatch[1] };
}

/**
 * Parses `cargo metadata --no-deps --format-version 1` output and resolves the main binary target
 * name, preferring `default_run`, then a binary matching `pkg.name`, then the first `bin` target.
 */
export function parseCargoBinaryName(metadataJson: string): string {
	let metadata: CargoMetadata;
	try {
		metadata = JSON.parse(metadataJson) as CargoMetadata;
	} catch (error) {
		throw new Error(
			`Failed to parse cargo metadata JSON: ${error instanceof Error ? error.message : String(error)}`
		);
	}
	const pkg = metadata.packages?.[0];
	if (!pkg) {
		throw new Error('cargo metadata returned no packages for apps/desktop-local/src-tauri.');
	}
	const bins = pkg.targets?.filter((t) => Array.isArray(t.kind) && t.kind.includes('bin')) ?? [];
	const binTarget =
		(pkg.default_run ? bins.find((t) => t.name === pkg.default_run) : undefined) ??
		bins.find((t) => t.name === pkg.name) ??
		bins[0];
	if (!binTarget?.name) {
		throw new Error('Could not resolve binary target name from cargo metadata.');
	}
	return binTarget.name;
}

function resolveBinaryName(): string {
	const res = spawnSync('cargo', ['metadata', '--no-deps', '--format-version', '1'], {
		cwd: tauriDir,
		encoding: 'utf8'
	});
	if (res.error || res.status !== 0) {
		throw new Error(`cargo metadata failed: ${res.stderr || res.error?.message}`);
	}
	return parseCargoBinaryName(res.stdout);
}

function binaryPath(targetDir: string, profile: 'debug' | 'release', binName: string): string {
	const ext = process.platform === 'win32' ? '.exe' : '';
	const candidate = join(targetDir, profile, `${binName}${ext}`);
	if (!existsSync(candidate)) {
		throw new Error(`Expected ${profile} binary at ${candidate}`);
	}
	return candidate;
}

function main(): number {
	const { email, password } = readDevSeedConstants();
	const forbiddenStrings = [email, password];
	const binName = resolveBinaryName();
	const targetDir = process.env.CARGO_TARGET_DIR
		? resolve(process.env.CARGO_TARGET_DIR)
		: join(tauriDir, 'target');

	const originalConf = readFileSync(confPath, 'utf8');
	const parsed = JSON.parse(originalConf) as { identifier?: string };

	// Invariant 1: if the template placeholder is present, release check must fail fast.
	if (parsed.identifier?.toLowerCase().startsWith('com.example.')) {
		console.log(
			'1/3 Checking that release profile rejects placeholder com.example.* identifier...'
		);
		const rejectRun = spawnSync('cargo', ['check', '--release', '--locked'], {
			cwd: tauriDir,
			encoding: 'utf8'
		});
		if (rejectRun.status === 0) {
			console.error('ERROR: release build unexpectedly succeeded with placeholder identifier!');
			return 1;
		}
		const output = `${rejectRun.stdout}\n${rejectRun.stderr}`;
		if (!output.includes('com.example.')) {
			console.error('ERROR: release check failed for an unexpected reason:\n', output);
			return 1;
		}
		console.log('Verified: placeholder identifier rejected in release profile.');
	}

	// Invariant 2 (positive control): debug binary MUST contain the dev seed strings so we know
	// the byte-level scan actually detects them when `dev_seed` is compiled in.
	console.log(`2/3 Positive control: building debug binary (${binName})...`);
	const debugBuild = spawnSync('cargo', ['build', '--locked'], {
		cwd: tauriDir,
		stdio: 'inherit'
	});
	if (debugBuild.error || debugBuild.status !== 0) {
		console.error('ERROR: cargo build (debug) failed.');
		return 1;
	}
	const debugBin = binaryPath(targetDir, 'debug', binName);
	const debugBytes = readFileSync(debugBin);
	for (const needle of forbiddenStrings) {
		if (!debugBytes.includes(Buffer.from(needle, 'utf8'))) {
			console.error(
				`ERROR: positive control failed — debug binary ${debugBin} did not contain expected dev seed literal ${JSON.stringify(needle)}`
			);
			return 1;
		}
	}
	console.log(`Verified positive control: debug binary contains dev seed literals.`);

	// Invariant 3: build release binary from a temporary copy (never editing tracked files).
	const stagingRoot = mkdtempSync(join(tmpdir(), 'desktop-local-release-check-'));
	const cleanup = () => {
		rmSync(stagingRoot, { recursive: true, force: true });
	};
	const onSignal = (signal: NodeJS.Signals) => {
		cleanup();
		process.exit(signal === 'SIGINT' ? 130 : 143);
	};
	process.on('SIGINT', onSignal);
	process.on('SIGTERM', onSignal);

	try {
		const stagedTauriDir = join(stagingRoot, 'src-tauri');
		mkdirSync(stagedTauriDir, { recursive: true });

		// Copy built frontend assets and contract fixtures referenced by relative paths.
		cpSync(join(appDir, 'build'), join(stagingRoot, 'build'), { recursive: true });
		cpSync(join(appDir, 'tests', 'contracts'), join(stagingRoot, 'tests', 'contracts'), {
			recursive: true
		});
		cpSync(tauriDir, stagedTauriDir, {
			recursive: true,
			filter: (src) => {
				const rel = src.slice(tauriDir.length).replace(/\\/g, '/');
				return (
					rel !== '/target' &&
					!rel.startsWith('/target/') &&
					rel !== '/gen' &&
					!rel.startsWith('/gen/')
				);
			}
		});

		const stagedConfPath = join(stagedTauriDir, 'tauri.conf.json');
		const tempConf = JSON.stringify(
			{ ...parsed, identifier: 'org.ci-verify.agent-ready-app-local' },
			null,
			2
		);
		writeFileSync(stagedConfPath, `${tempConf}\n`, 'utf8');

		console.log(`3/3 Building release binary (${binName}) from temporary copy...`);
		const releaseBuild = spawnSync('cargo', ['build', '--release', '--locked'], {
			cwd: stagedTauriDir,
			stdio: 'inherit',
			env: {
				...process.env,
				CARGO_TARGET_DIR: targetDir
			}
		});
		if (releaseBuild.error || releaseBuild.status !== 0) {
			console.error('ERROR: cargo build --release failed.');
			return 1;
		}

		const releaseBin = binaryPath(targetDir, 'release', binName);
		const releaseBytes = readFileSync(releaseBin);
		for (const needle of forbiddenStrings) {
			if (releaseBytes.includes(Buffer.from(needle, 'utf8'))) {
				console.error(
					`ERROR: release binary ${releaseBin} contains forbidden dev seed string: ${needle}`
				);
				return 1;
			}
		}

		console.log(
			`Verified: release binary (${releaseBin}) contains zero dev seed credential literals.`
		);
		return 0;
	} finally {
		process.off('SIGINT', onSignal);
		process.off('SIGTERM', onSignal);
		cleanup();
	}
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
	process.exit(main());
}
