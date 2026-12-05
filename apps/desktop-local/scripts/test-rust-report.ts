// Runs `cargo nextest run --profile ci` inside `apps/desktop-local/src-tauri/`
// (so rustup picks up `src-tauri/rust-toolchain.toml` and nextest picks up
// `src-tauri/.config/nextest.toml`) and writes the JUnit XML report to
// `apps/desktop-local/test-reports/rust.xml`. Removes any stale report before
// running so a compile or startup failure can never leave an old report behind.
import { type SpawnSyncOptions, type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const INSTALL_HINT = 'cargo install --locked cargo-nextest';

const HELP_TEXT = `Usage: bun run test:rust:report [-- [cargo-nextest options...]]

Clears any stale report, runs \`cargo nextest run --profile ci\` inside
src-tauri/, and copies the generated JUnit XML report (including \`#[ignore]\`
tests as \`<skipped>\`) to test-reports/rust.xml.

Extra arguments are forwarded to \`cargo nextest run\` (for example
\`bun run test:rust:report -- --lib\`).

Note: cargo-nextest does not run doctests; run
\`cargo test --manifest-path src-tauri/Cargo.toml --doc\` separately when
doctest verification is needed.
`;

export type SpawnCommand = (
	command: string,
	args: readonly string[],
	options: SpawnSyncOptions
) => Pick<SpawnSyncReturns<string | Buffer>, 'status' | 'signal' | 'error'>;

export interface RunRustTestReportOptions {
	cargoCwd?: string;
	reportPath?: string;
	extraArgs?: readonly string[];
	env?: NodeJS.ProcessEnv;
	spawn?: SpawnCommand;
	log?: {
		info: (message: string) => void;
		error: (message: string) => void;
	};
}

function argsBeforeSeparator(args: readonly string[]): readonly string[] {
	const sepIndex = args.indexOf('--');
	return sepIndex === -1 ? args : args.slice(0, sepIndex);
}

export function hasHelpFlag(args: readonly string[]): boolean {
	return argsBeforeSeparator(args).some((arg) => arg === '-h' || arg === '--help');
}

export function resolveNextestProfile(args: readonly string[]): {
	profile: string;
	explicit: boolean;
} {
	const beforeSep = argsBeforeSeparator(args);
	let explicitProfile: string | undefined;
	for (let i = 0; i < beforeSep.length; i += 1) {
		const arg = beforeSep[i];
		if (arg === '--profile' || arg === '-P') {
			const next = beforeSep[i + 1];
			if (next && !next.startsWith('-')) {
				explicitProfile = next;
				i += 1;
			}
		} else if (arg.startsWith('--profile=')) {
			explicitProfile = arg.slice('--profile='.length);
		} else if (arg.startsWith('-P=')) {
			explicitProfile = arg.slice('-P='.length);
		} else if (arg.startsWith('-P') && arg.length > 2) {
			explicitProfile = arg.slice('-P'.length);
		}
	}
	if (explicitProfile) {
		return { profile: explicitProfile, explicit: true };
	}
	return { profile: 'ci', explicit: false };
}

/**
 * nextest writes the JUnit report under its store directory, `<workspace root>/target/nextest/<profile>/`
 * (`store.dir`), which stays put when `CARGO_TARGET_DIR` or `--target-dir` moves the build output.
 */
export function resolveJunitSourcePath(cargoCwd: string, profile: string): string {
	return join(cargoCwd, 'target', 'nextest', profile, 'junit.xml');
}

export function runRustTestReport(options: RunRustTestReportOptions = {}): number {
	const scriptDir = dirname(fileURLToPath(import.meta.url));
	const appDir = resolve(scriptDir, '..');
	const cargoCwd = options.cargoCwd ?? join(appDir, 'src-tauri');
	const reportPath = options.reportPath ?? join(appDir, 'test-reports', 'rust.xml');
	const extraArgs = options.extraArgs ?? process.argv.slice(2);
	const env = options.env ?? process.env;
	const spawn: SpawnCommand =
		options.spawn ?? ((cmd, args, opts) => spawnSync(cmd, [...args], opts));
	const log = options.log ?? { info: console.log, error: console.error };

	if (hasHelpFlag(extraArgs)) {
		log.info(HELP_TEXT.trimEnd());
		return 0;
	}

	const { profile, explicit: hasExplicitProfile } = resolveNextestProfile(extraArgs);
	const sourceJunitPath = resolveJunitSourcePath(cargoCwd, profile);

	// Always clear previous reports first so build or setup failures never leave stale XML.
	rmSync(reportPath, { force: true });
	rmSync(sourceJunitPath, { force: true });

	const probe = spawn('cargo', ['nextest', '--version'], {
		cwd: cargoCwd,
		env,
		stdio: 'pipe',
		encoding: 'utf8'
	});
	if (probe.error || probe.status !== 0) {
		log.error('cargo-nextest is not installed (or `cargo nextest` failed to run).');
		log.error(`Install it with: ${INSTALL_HINT}`);
		log.error('Optional: `bun run check:rust` and `cargo test` continue to work without it.');
		return 1;
	}

	const nextestArgs = [
		'nextest',
		'run',
		...(hasExplicitProfile ? [] : ['--profile', 'ci']),
		...extraArgs
	];
	const result = spawn('cargo', nextestArgs, {
		cwd: cargoCwd,
		env,
		stdio: 'inherit'
	});
	if (result.error) {
		log.error(`Failed to run cargo nextest: ${result.error.message}`);
		return 1;
	}

	if (existsSync(sourceJunitPath)) {
		mkdirSync(dirname(reportPath), { recursive: true });
		copyFileSync(sourceJunitPath, reportPath);
	} else if (result.status === 0) {
		// Never report success without the report this command exists to produce.
		log.error(`cargo nextest succeeded but wrote no JUnit report to ${sourceJunitPath}.`);
		log.error(
			`Check that profile "${profile}" sets \`[profile.${profile}.junit] path = "junit.xml"\` in .config/nextest.toml.`
		);
		return 1;
	}

	return result.status ?? 1;
}

const isMain =
	process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	process.exit(runRustTestReport());
}
