import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
	type ExcludedGroup,
	listTreeEntries,
	packScaffoldSource,
	parsePackArgs,
	SCAFFOLD_SOURCE_EXCLUSIONS,
	selectExcludedEntries
} from './pack-scaffold-source.ts';
import { runScaffold, type ScaffoldOptions } from './scaffold.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');

interface ScaffoldCase {
	label: string;
	target: ScaffoldOptions['target'];
	variant?: ScaffoldOptions['variant'];
	cloud?: ScaffoldOptions['cloud'];
	platforms?: ScaffoldOptions['platforms'];
}

// Every target, and both web variants on every cloud.
const SCAFFOLD_CASES: readonly ScaffoldCase[] = [
	{ label: 'web light gcp', target: 'web', variant: 'light', cloud: 'gcp' },
	{ label: 'web light aws', target: 'web', variant: 'light', cloud: 'aws' },
	{ label: 'web light azure', target: 'web', variant: 'light', cloud: 'azure' },
	{ label: 'web standard gcp', target: 'web', variant: 'standard', cloud: 'gcp' },
	{ label: 'web standard aws', target: 'web', variant: 'standard', cloud: 'aws' },
	{ label: 'web standard azure', target: 'web', variant: 'standard', cloud: 'azure' },
	{ label: 'native', target: 'native' },
	{ label: 'native desktop', target: 'native', platforms: 'desktop' },
	{ label: 'native mobile', target: 'native', platforms: 'mobile' },
	{ label: 'both light gcp', target: 'both', variant: 'light', cloud: 'gcp' },
	{ label: 'both light gcp desktop', target: 'both', variant: 'light', cloud: 'gcp', platforms: 'desktop' },
	{ label: 'both standard azure', target: 'both', variant: 'standard', cloud: 'azure' },
	{ label: 'desktop-local', target: 'desktop-local' }
];

function run(cmd: string[], cwd: string): { exitCode: number; stdout: string; stderr: string } {
	const proc = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' });
	return {
		exitCode: proc.exitCode,
		stdout: new TextDecoder().decode(proc.stdout),
		stderr: new TextDecoder().decode(proc.stderr)
	};
}

function runOk(cmd: string[], cwd: string): string {
	const res = run(cmd, cwd);
	if (res.exitCode !== 0) {
		throw new Error(
			`${cmd.join(' ')} failed (exit ${res.exitCode}):\n${res.stdout}\n${res.stderr}`
		);
	}
	return res.stdout;
}

function sha256(data: Uint8Array): string {
	return new Bun.CryptoHasher('sha256').update(data).digest('hex');
}

/** Maps every path under `root` to its kind plus content hash, executable bit, or link target. */
function snapshotTree(root: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (rel: string) => {
		for (const name of readdirSync(rel ? join(root, rel) : root).sort()) {
			const childRel = rel ? `${rel}/${name}` : name;
			const childPath = join(root, childRel);
			const st = lstatSync(childPath);
			if (st.isSymbolicLink()) {
				out[childRel] = `symlink -> ${readlinkSync(childPath)}`;
			} else if (st.isDirectory()) {
				out[`${childRel}/`] = 'dir';
				walk(childRel);
			} else {
				const exec = st.mode & 0o111 ? 'x' : '-';
				out[childRel] = `file ${exec} ${sha256(readFileSync(childPath))}`;
			}
		}
	};
	walk('');
	return out;
}

function withoutPaths(
	snapshot: Record<string, string>,
	paths: Iterable<string>
): Record<string, string> {
	const copy = { ...snapshot };
	for (const path of paths) delete copy[path];
	return copy;
}

describe('scripts/pack-scaffold-source slim Release archive', () => {
	let workDir = '';
	let packStdout = '';
	let archiveName = '';
	let archivePath = '';
	let checksumPath = '';
	/** Extracted slim archive (the offline scaffold source). */
	let slimRoot = '';
	/**
	 * Full `git archive` of the same commit: a clean checkout of HEAD. The developer's working tree
	 * is not used as the reference because uncommitted or ignored files there would differ from any
	 * archive of the committed tree; in CI the two are the same.
	 */
	let fullRoot = '';
	let excluded: ExcludedGroup[] = [];
	let excludedPaths: string[] = [];

	beforeAll(() => {
		workDir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-ready-app-scaffold-source-')));
		const outDir = join(workDir, 'out');
		packStdout = runOk(
			['bun', 'scripts/pack-scaffold-source.ts', `--out-dir=${outDir}`],
			REPO_ROOT
		);

		const produced = readdirSync(outDir).sort();
		expect(produced).toHaveLength(2);
		archiveName = produced.find((name) => name.endsWith('-scaffold-source.tar.gz')) ?? '';
		expect(archiveName).toMatch(
			/^agent-ready-app-template-v\d+\.\d+\.\d+.*-scaffold-source\.tar\.gz$/
		);
		archivePath = join(outDir, archiveName);
		checksumPath = `${archivePath}.sha256`;
		expect(produced).toContain(`${archiveName}.sha256`);

		const slimParent = join(workDir, 'slim');
		mkdirSync(slimParent);
		runOk(['tar', '-xzf', archivePath, '-C', slimParent], workDir);
		expect(readdirSync(slimParent)).toEqual([archiveName.replace(/\.tar\.gz$/, '')]);
		slimRoot = join(slimParent, archiveName.replace(/\.tar\.gz$/, ''));

		const fullTar = join(workDir, 'full.tar');
		runOk(['git', 'archive', '--format=tar', '--prefix=full/', '-o', fullTar, 'HEAD'], REPO_ROOT);
		runOk(['tar', '-xf', fullTar, '-C', workDir], workDir);
		fullRoot = join(workDir, 'full');

		excluded = selectExcludedEntries(listTreeEntries(REPO_ROOT, 'HEAD'));
		excludedPaths = excluded.flatMap((group) => group.entries.map((entry) => entry.path));
	}, 120_000);

	afterAll(() => {
		if (workDir) rmSync(workDir, { recursive: true, force: true });
	});

	it('writes a sha256sum-format checksum that matches the archive', () => {
		const checksum = readFileSync(checksumPath, 'utf8');
		expect(checksum).toBe(`${sha256(readFileSync(archivePath))}  ${archiveName}\n`);
		if (Bun.which('sha256sum')) {
			expect(run(['sha256sum', '-c', `${archiveName}.sha256`], join(workDir, 'out')).exitCode).toBe(
				0
			);
		}
	});

	it('prints every exclusion pattern and every excluded path', () => {
		expect(excludedPaths.length).toBeGreaterThan(0);
		for (const exclusion of SCAFFOLD_SOURCE_EXCLUSIONS) {
			expect(packStdout).toContain(exclusion.pattern);
		}
		for (const path of excludedPaths) {
			expect(packStdout).toContain(path);
		}
	});

	it('holds exactly the committed tree minus the excluded paths', () => {
		for (const path of excludedPaths) {
			expect(lstatSync(join(fullRoot, path)).isFile()).toBe(true);
		}
		expect(snapshotTree(slimRoot)).toEqual(withoutPaths(snapshotTree(fullRoot), excludedPaths));

		const drawioSources = listTreeEntries(REPO_ROOT, 'HEAD').filter((entry) =>
			new Bun.Glob('docs/architecture/**/*.drawio').match(entry.path)
		);
		expect(drawioSources.length).toBeGreaterThan(0);
		for (const entry of drawioSources) {
			expect(lstatSync(join(slimRoot, entry.path)).isFile()).toBe(true);
		}
		expect(lstatSync(join(slimRoot, 'LICENSE')).isFile()).toBe(true);
		expect(lstatSync(join(slimRoot, 'scripts/scaffold.ts')).isFile()).toBe(true);
		expect(lstatSync(join(slimRoot, 'scripts/init.ts')).isFile()).toBe(true);
	});

	function scaffoldInto(
		templateRoot: string,
		scaffoldCase: ScaffoldCase,
		extra: Partial<ScaffoldOptions> = {}
	): Record<string, string> {
		const destDir = realpathSync(mkdtempSync(join(workDir, 'dest-')));
		try {
			runScaffold({
				target: scaffoldCase.target,
				variant: scaffoldCase.variant,
				cloud: scaffoldCase.cloud,
				platforms: scaffoldCase.platforms,
				name: 'my-app',
				keepApi: false,
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot,
				// Keep the comparison offline: the lockfile refresh is the same command on both sides.
				lockfileRunner: () => ({ exitCode: 0 }),
				...extra
			});
			return snapshotTree(destDir);
		} finally {
			rmSync(destDir, { recursive: true, force: true });
		}
	}

	for (const scaffoldCase of SCAFFOLD_CASES) {
		it(`scaffolds the same tree as a checkout (${scaffoldCase.label}, --with-ci)`, () => {
			const fromCheckout = scaffoldInto(fullRoot, scaffoldCase);
			expect(Object.keys(fromCheckout).length).toBeGreaterThan(0);
			expect(scaffoldInto(slimRoot, scaffoldCase)).toEqual(fromCheckout);
		}, 60_000);
	}

	it('copies docs/ minus only the excluded files under --with-docs', () => {
		const scaffoldCase: ScaffoldCase = { label: 'desktop-local', target: 'desktop-local' };
		const fromCheckout = scaffoldInto(fullRoot, scaffoldCase, { withDocs: true });
		const docsExcluded = excludedPaths.filter((path) => path.startsWith('docs/'));
		expect(docsExcluded.length).toBeGreaterThan(0);
		for (const path of docsExcluded) {
			expect(fromCheckout[path]).toBeDefined();
		}
		expect(scaffoldInto(slimRoot, scaffoldCase, { withDocs: true })).toEqual(
			withoutPaths(fromCheckout, docsExcluded)
		);
	}, 60_000);

	it('runs the extracted scripts/scaffold.ts as a CLI', () => {
		const destDir = realpathSync(mkdtempSync(join(workDir, 'cli-dest-')));
		try {
			runOk(
				[
					'bun',
					join(slimRoot, 'scripts/scaffold.ts'),
					'--target=desktop-local',
					'--name=my-app',
					'--with-ci',
					'--yes'
				],
				destDir
			);
			expect(snapshotTree(destDir)).toEqual(
				scaffoldInto(fullRoot, { label: 'desktop-local', target: 'desktop-local' })
			);
		} finally {
			rmSync(destDir, { recursive: true, force: true });
		}
	}, 60_000);
});

describe('scripts/pack-scaffold-source guardrails', () => {
	it('parses CLI options and rejects missing values or unknown flags', () => {
		expect(parsePackArgs([])).toEqual({ help: false });
		expect(parsePackArgs(['--tag=v0.10.0', '--out-dir', 'dist/out'])).toEqual({
			help: false,
			tag: 'v0.10.0',
			outDir: 'dist/out'
		});
		expect(parsePackArgs(['--tag', 'v0.10.0-rc.1', '--out-dir=out', '--help'])).toEqual({
			help: true,
			tag: 'v0.10.0-rc.1',
			outDir: 'out'
		});

		for (const badArgs of [
			['--tag'],
			['--tag='],
			['--tag', '--out-dir=out'],
			['--out-dir'],
			['--out-dir='],
			['--out-dir', '--tag=v0.10.0'],
			['--unknown']
		]) {
			expect(() => parsePackArgs(badArgs), badArgs.join(' ')).toThrow();
		}
	});

	it('throws when an exclusion pattern matches no committed file', () => {
		const entries = [{ mode: '100644', path: 'README.md', size: 10 }];
		expect(() =>
			selectExcludedEntries(entries, [{ pattern: 'docs/missing/**/*.svg', reason: 'stale test' }])
		).toThrow(/matches no committed file/);
	});

	it('rejects invalid tags, missing tags, and tag/package.json version mismatches', () => {
		const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'agent-ready-app-pack-guard-')));
		try {
			const repo = join(tmp, 'repo');
			const outDir = join(tmp, 'out');
			mkdirSync(join(repo, 'docs/architecture'), { recursive: true });
			writeFileSync(join(repo, 'package.json'), JSON.stringify({ version: '0.10.0' }), 'utf8');
			writeFileSync(join(repo, 'docs/architecture/sample.svg'), '<svg/>', 'utf8');
			runOk(['git', 'init'], repo);
			runOk(['git', 'config', 'user.email', 'test@example.com'], repo);
			runOk(['git', 'config', 'user.name', 'Test User'], repo);
			runOk(['git', 'add', '.'], repo);
			runOk(['git', 'commit', '-m', 'init'], repo);
			runOk(['git', 'tag', 'v0.9.9'], repo);

			expect(() => packScaffoldSource({ repoRoot: repo, outDir, tag: '0.10.0' })).toThrow(
				/Invalid --tag/
			);
			expect(() => packScaffoldSource({ repoRoot: repo, outDir, tag: 'v9.9.9' })).toThrow(
				/Tag v9\.9\.9 not found/
			);
			expect(() => packScaffoldSource({ repoRoot: repo, outDir, tag: 'v0.9.9' })).toThrow(
				/does not match package\.json version "0\.10\.0"/
			);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});
});
