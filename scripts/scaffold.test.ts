import { describe, expect, it } from 'bun:test';
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import {
	assertValidScaffoldFlagCombination,
	CLAUDE_FEEDBACK_SKILL_PATH,
	CLAUDE_FEEDBACK_SKILL_TARGET,
	createRelativeSymlinkOrCopy,
	filterDependabotConfigForStaging,
	mergeDependabotConfigs,
	parseScaffoldArgs,
	pathExistsOnDisk,
	planDependabotMerge,
	planDesktopLocalClaudeSkillActions,
	planWebClaudeSkillActions,
	runScaffold,
	validatePlatforms,
	validateTarget
} from './scaffold.ts';
import {
	MANAGED_BLOCK_END,
	MANAGED_BLOCK_START,
	UPSTREAM_FEEDBACK_SKILL_NAME,
	UPSTREAM_FEEDBACK_SKILL_PATH,
	upstreamFeedbackSkillContent,
	upsertManagedAgentsSection
} from './upstream-feedback.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');

function createEmptyTargetDir(): string {
	return realpathSync(mkdtempSync(join(tmpdir(), 'agent-ready-app-dest-')));
}

function runCmd(cmd: string[], cwd: string): { exitCode: number; stdout: string; stderr: string } {
	const proc = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' });
	return {
		exitCode: proc.exitCode,
		stdout: new TextDecoder().decode(proc.stdout),
		stderr: new TextDecoder().decode(proc.stderr)
	};
}

function expectSyncedWebLockfile(destDir: string, label: string): void {
	const webDir = join(destDir, 'apps/web');
	expect(existsSync(join(webDir, 'bun.lock'))).toBe(true);
	expect(existsSync(join(webDir, 'node_modules'))).toBe(false);
	const res = runCmd(['bun', 'install', '--frozen-lockfile', '--lockfile-only'], webDir);
	if (res.exitCode !== 0) {
		throw new Error(
			`${label} apps/web/bun.lock is out of sync:\n${res.stdout}\n${res.stderr}`
		);
	}
	expect(existsSync(join(webDir, 'node_modules'))).toBe(false);
}

function collectRustFiles(dir: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir)) {
		if (entry === 'target' || entry === 'node_modules' || entry === '.git') continue;
		const fullPath = join(dir, entry);
		const st = statSync(fullPath);
		if (st.isDirectory()) {
			files.push(...collectRustFiles(fullPath));
		} else if (entry.endsWith('.rs')) {
			files.push(fullPath);
		}
	}
	return files.sort();
}

function readCrateEdition(crateDir: string): string {
	const cargoToml = readFileSync(join(crateDir, 'Cargo.toml'), 'utf8');
	const match = /^edition\s*=\s*"([^"]+)"/m.exec(cargoToml);
	if (!match) {
		throw new Error(`Could not determine Rust edition from ${join(crateDir, 'Cargo.toml')}`);
	}
	return match[1];
}

function expectRustfmtClean(destDir: string, crateRelDirs: string[], label: string): void {
	const rustfmtBin = Bun.which('rustfmt');
	if (!rustfmtBin) {
		if (process.env.CI) {
			throw new Error('rustfmt must be installed on PATH in CI');
		}
		return;
	}

	for (const crateRelDir of crateRelDirs) {
		const crateDir = join(destDir, crateRelDir);
		const rustFiles = collectRustFiles(crateDir);
		expect(rustFiles.length).toBeGreaterThan(0);
		const edition = readCrateEdition(crateDir);
		// Run outside any directory containing rust-toolchain.toml so rustup uses the active
		// runner toolchain instead of downloading a pinned toolchain during script tests.
		const res = runCmd([rustfmtBin, '--edition', edition, '--check', ...rustFiles], tmpdir());
		if (res.exitCode !== 0) {
			throw new Error(
				`${label} (${crateRelDir}) failed rustfmt --check:\n${res.stdout}\n${res.stderr}`
			);
		}
	}
}

describe('scripts/scaffold CLI parsing & validation', () => {
	it('parses target, variant, cloud, flags, and validates target values', () => {
		const parsed = parseScaffoldArgs([
			'--target=web',
			'--variant=light',
			'--cloud=aws',
			'--name=my-app',
			'--dir=./out',
			'--with-ci',
			'--with-docs',
			'--force',
			'--dry-run',
			'--yes'
		]);

		expect(parsed).toMatchObject({
			target: 'web',
			variant: 'light',
			cloud: 'aws',
			name: 'my-app',
			dir: './out',
			withCi: true,
			withDocs: true,
			force: true,
			dryRun: true,
			yes: true
		});

		expect(validateTarget('WEB')).toBe('web');
		expect(validateTarget('native')).toBe('native');
		expect(validateTarget('both')).toBe('both');
		expect(validateTarget('desktop-local')).toBe('desktop-local');
		expect(validateTarget('DESKTOP-LOCAL')).toBe('desktop-local');
		expect(() => validateTarget('web-app')).toThrow();
		expect(() => validateTarget('mobile')).toThrow();

		expect(() =>
			assertValidScaffoldFlagCombination('desktop-local', { cloud: 'gcp' })
		).toThrow('--cloud');
		expect(() =>
			assertValidScaffoldFlagCombination('desktop-local', { variant: 'light' })
		).toThrow('--variant');
		expect(() =>
			assertValidScaffoldFlagCombination('desktop-local', { keepApi: true })
		).toThrow('--keep-api');
		expect(() =>
			assertValidScaffoldFlagCombination('desktop-local', { platforms: 'desktop' })
		).toThrow('--platforms');
		expect(() =>
			assertValidScaffoldFlagCombination('desktop-local', { withModules: 'files' })
		).toThrow('--with cannot be combined with --target=desktop-local');
		expect(() =>
			assertValidScaffoldFlagCombination('native', { withModules: 'files' })
		).toThrow('--with cannot be combined with --target=native');
		expect(() =>
			assertValidScaffoldFlagCombination('web', { variant: 'light', withModules: 'files' })
		).toThrow('--with can only be used with --variant=standard');
		expect(() =>
			assertValidScaffoldFlagCombination('web', { variant: 'standard', withModules: 'files' })
		).not.toThrow();
		const addListRes = runCmd(['bun', 'scripts/scaffold.ts', 'add', '--list'], REPO_ROOT);
		expect(addListRes.exitCode).toBe(0);
		expect(addListRes.stdout).toContain('optional modules');
		expect(() =>
			assertValidScaffoldFlagCombination('web', { platforms: 'desktop' })
		).toThrow('--platforms can only be used with --target=native or --target=both');
		expect(() =>
			assertValidScaffoldFlagCombination('native', { platforms: 'mobile' })
		).not.toThrow();
		expect(() =>
			assertValidScaffoldFlagCombination('both', {
				cloud: 'gcp',
				variant: 'light',
				platforms: 'desktop'
			})
		).not.toThrow();
		expect(() =>
			assertValidScaffoldFlagCombination('web', { cloud: 'gcp', variant: 'light', keepApi: true })
		).not.toThrow();

		expect(parseScaffoldArgs(['--target=native', '--platforms=desktop', '--yes'])).toMatchObject({
			target: 'native',
			platforms: 'desktop',
			yes: true
		});
		expect(parseScaffoldArgs(['--target=both', '--platforms', 'mobile'])).toMatchObject({
			target: 'both',
			platforms: 'mobile'
		});
		expect(validatePlatforms(undefined)).toBe('all');
		expect(validatePlatforms('ALL')).toBe('all');
		expect(validatePlatforms('desktop')).toBe('desktop');
		expect(validatePlatforms('Mobile')).toBe('mobile');
		expect(() => validatePlatforms('ios')).toThrow('Invalid --platforms');
	});

	it('upserts managed AGENTS.md block idempotently without clobbering user content', () => {
		const created = upsertManagedAgentsSection(null);
		expect(created).toContain('# Agent Guidelines');
		expect(created).toContain(MANAGED_BLOCK_START);
		expect(created).toContain(UPSTREAM_FEEDBACK_SKILL_PATH);

		const existing = '# My Repo Rules\n\n- Keep things simple.\n';
		const appended = upsertManagedAgentsSection(existing);
		expect(appended).toContain('# My Repo Rules');
		expect(appended).toContain('- Keep things simple.');
		expect(appended).toContain(MANAGED_BLOCK_START);

		// Re-running produces the exact same output (idempotent)
		expect(upsertManagedAgentsSection(appended)).toBe(appended);

		// Replacing an outdated managed section preserves surrounding text
		const outdated = `# Header\n\n${MANAGED_BLOCK_START}\nold content\n${MANAGED_BLOCK_END}\n\n## Footer\n`;
		const refreshed = upsertManagedAgentsSection(outdated);
		expect(refreshed).toContain('# Header');
		expect(refreshed).toContain('## Footer');
		expect(refreshed).not.toContain('old content');
		expect(refreshed).toContain(UPSTREAM_FEEDBACK_SKILL_PATH);
	});

	it('includes all supported clouds (gcp, aws, azure) in the arat-feedback skill issue template', () => {
		const skillMd = upstreamFeedbackSkillContent();
		expect(skillMd).toContain(`name: ${UPSTREAM_FEEDBACK_SKILL_NAME}`);
		expect(skillMd).toContain('cloud (`gcp` / `aws` / `azure`)');
	});

	it('filters and merges Dependabot update blocks cleanly by selected directory and ecosystem', () => {
		const stagingDir = createEmptyTargetDir();
		try {
			mkdirSync(join(stagingDir, 'apps/web'), { recursive: true });
			writeFileSync(join(stagingDir, 'apps/web/Dockerfile'), 'FROM oven/bun:1.4.4\n', 'utf8');
			mkdirSync(join(stagingDir, 'apps/native'), { recursive: true });

			const raw = [
				'version: 2',
				'updates:',
				'  - package-ecosystem: "github-actions"',
				'    directory: "/"',
				'    schedule:',
				'      interval: "weekly"',
				'',
				'  - package-ecosystem: "npm"',
				'    directory: "/"',
				'    schedule:',
				'      interval: "weekly"',
				'',
				'  - package-ecosystem: "terraform"',
				'    directory: "/infra"',
				'    schedule:',
				'      interval: "weekly"',
				'',
				'  - package-ecosystem: "npm"',
				'    directory: "/apps/web"',
				'    schedule:',
				'      interval: "weekly"',
				'',
				'  - package-ecosystem: "docker"',
				'    directory: "/apps/web"',
				'    schedule:',
				'      interval: "weekly"',
				'',
				'  - package-ecosystem: "docker"',
				'    directory: "/apps/api"',
				'    schedule:',
				'      interval: "weekly"',
				'',
				'  - package-ecosystem: "npm"',
				'    directory: "/apps/native"',
				'    schedule:',
				'      interval: "weekly"',
				''
			].join('\n');

			// Only apps/web is selected; root package.json is absent, apps/native is unselected, and infra/api do not exist
			const filtered = filterDependabotConfigForStaging(raw, stagingDir, new Set(['apps/web']));
			expect(filtered).toContain('package-ecosystem: "github-actions"\n    directory: "/"');
			expect(filtered).not.toContain('package-ecosystem: "npm"\n    directory: "/"');
			expect(filtered).toContain('package-ecosystem: "npm"\n    directory: "/apps/web"');
			expect(filtered).toContain('package-ecosystem: "docker"\n    directory: "/apps/web"');
			expect(filtered).not.toContain('directory: "/apps/api"');
			expect(filtered).not.toContain('directory: "/infra"');
			expect(filtered).not.toContain('directory: "/apps/native"');

			// Merging incoming desktop entries into existing web config appends only missing blocks and stays idempotent
			const existingWithComment = `# Custom Dependabot header\n${filtered}`;
			const desktopIncoming = [
				'version: 2',
				'updates:',
				'  - package-ecosystem: "github-actions"',
				'    directory: "/"',
				'    schedule:',
				'      interval: "weekly"',
				'',
				'  - package-ecosystem: "npm"',
				'    directory: "/apps/native"',
				'    schedule:',
				'      interval: "weekly"',
				''
			].join('\n');

			const merged = mergeDependabotConfigs(existingWithComment, desktopIncoming);
			expect(merged).not.toBeNull();
			expect(merged).toContain('# Custom Dependabot header');
			expect(merged).toContain('directory: "/apps/web"');
			expect(merged).toContain('directory: "/apps/native"');
			expect((merged as string).match(/package-ecosystem: "github-actions"/g)).toHaveLength(1);
			// Re-merging is idempotent
			expect(mergeDependabotConfigs(merged as string, desktopIncoming)).toBe(merged);
			// Non-standard file without updates: returns null so caller safely skips it
			expect(mergeDependabotConfigs('# custom file without updates\n', desktopIncoming)).toBeNull();
		} finally {
			rmSync(stagingDir, { recursive: true, force: true });
		}
	});

	it('keeps a root bun or npm Dependabot entry only when the staging root has a package.json', () => {
		const stagingDir = createEmptyTargetDir();
		try {
			mkdirSync(join(stagingDir, 'apps/web'), { recursive: true });
			const entry = (ecosystem: string, directory: string) =>
				[
					`  - package-ecosystem: "${ecosystem}"`,
					`    directory: "${directory}"`,
					'    schedule:',
					'      interval: "weekly"',
					''
				].join('\n');
			const selected = new Set(['apps/web']);

			for (const ecosystem of ['bun', 'npm']) {
				const raw = [
					'version: 2',
					'updates:',
					entry('github-actions', '/'),
					entry(ecosystem, '/'),
					entry(ecosystem, '/apps/web')
				].join('\n');
				const rootEntry = `package-ecosystem: "${ecosystem}"\n    directory: "/"`;
				const webEntry = `package-ecosystem: "${ecosystem}"\n    directory: "/apps/web"`;

				// No root package.json: the root entry would point at a directory without a manifest
				rmSync(join(stagingDir, 'package.json'), { force: true });
				const withoutManifest = filterDependabotConfigForStaging(raw, stagingDir, selected);
				expect(withoutManifest).not.toContain(rootEntry);
				expect(withoutManifest).toContain(webEntry);
				expect(withoutManifest).toContain('package-ecosystem: "github-actions"\n    directory: "/"');

				// Root package.json present: the root entry is kept
				writeFileSync(join(stagingDir, 'package.json'), '{}\n', 'utf8');
				const withManifest = filterDependabotConfigForStaging(raw, stagingDir, selected);
				expect(withManifest).toContain(rootEntry);
				expect(withManifest).toContain(webEntry);
			}
		} finally {
			rmSync(stagingDir, { recursive: true, force: true });
		}
	});

	describe('merging into a hand-written .github/dependabot.yml', () => {
		const incoming = [
			'version: 2',
			'updates:',
			'  - package-ecosystem: "github-actions"',
			'    directory: "/"',
			'    schedule:',
			'      interval: "weekly"',
			'',
			'  - package-ecosystem: "npm"',
			'    directory: "/apps/native"',
			'    schedule:',
			'      interval: "weekly"',
			''
		].join('\n');

		type DependabotDoc = {
			updates: Array<Record<string, unknown>>;
			[key: string]: unknown;
		};
		const parseYaml = (text: string) => Bun.YAML.parse(text) as DependabotDoc;
		const entries = (doc: DependabotDoc) =>
			doc.updates.map((update) => [
				update['package-ecosystem'],
				update.directory ?? update.directories
			]);

		it('re-indents appended entries to match a list written without indentation', () => {
			const existing = [
				'version: 2',
				'updates:',
				'- package-ecosystem: github-actions',
				'  directory: /',
				'  schedule:',
				'    interval: weekly',
				''
			].join('\n');

			const plan = planDependabotMerge(existing, incoming);
			expect(plan.missing).toEqual(['npm /apps/native']);
			expect(plan.content?.startsWith(existing)).toBe(true);
			expect(plan.content).toContain(
				'\n- package-ecosystem: "npm"\n  directory: "/apps/native"\n'
			);
			expect(entries(parseYaml(plan.content as string))).toEqual([
				['github-actions', '/'],
				['npm', '/apps/native']
			]);
			expect(mergeDependabotConfigs(plan.content as string, incoming)).toBe(plan.content);
		});

		it('inserts entries before top-level keys that follow the updates list', () => {
			const existing = [
				'version: 2',
				'updates:',
				'    - package-ecosystem: "github-actions"',
				'      directory: "/"',
				'      schedule:',
				'        interval: "weekly"',
				'',
				'# private registry used by the npm entries',
				'registries:',
				'  npm-private:',
				'    type: npm-registry',
				'    url: https://npm.example.com',
				''
			].join('\n');

			const merged = mergeDependabotConfigs(existing, incoming) as string;
			const doc = parseYaml(merged);
			expect(Object.keys(doc)).toEqual(['version', 'updates', 'registries']);
			expect(entries(doc)).toEqual([
				['github-actions', '/'],
				['npm', '/apps/native']
			]);
			expect(doc.registries).toEqual(parseYaml(existing).registries);
			expect(merged).toContain(
				'\n    - package-ecosystem: "npm"\n      directory: "/apps/native"\n'
			);
			expect(merged.indexOf('/apps/native')).toBeLessThan(merged.indexOf('# private registry'));
			expect(mergeDependabotConfigs(merged, incoming)).toBe(merged);
		});

		it('treats directories lists, globs, trailing slashes, and ecosystem case as existing entries', () => {
			const shapes = [
				['  - package-ecosystem: "npm"', '    directories:', '      - "/apps/native"'],
				[
					'  - package-ecosystem: npm',
					'    directories:',
					'    - /apps/web',
					'    - /apps/native/'
				],
				['  - package-ecosystem: "npm"', '    directories: ["/apps/web", \'/apps/native\']'],
				['  - package-ecosystem: "npm"', '    directories:', '      - "/apps/*"'],
				['  - package-ecosystem: "NPM"', '    directory: "apps/native/" # desktop shell'],
				['  -', '    directory: "/apps/native"', '    package-ecosystem: "npm"']
			];

			for (const shape of shapes) {
				const existing = [
					'version: 2',
					'updates:',
					'  - package-ecosystem: "github-actions"',
					'    directory: "/"',
					'    schedule:',
					'      interval: "weekly"',
					...shape,
					'    schedule:',
					'      interval: "daily"',
					''
				].join('\n');
				expect(planDependabotMerge(existing, incoming)).toEqual({ content: existing, missing: [] });
			}
		});

		it('still adds an entry when only another ecosystem covers the directory', () => {
			const existing = [
				'version: 2',
				'updates:',
				'  - package-ecosystem: "github-actions"',
				'    directory: "/"',
				'    schedule:',
				'      interval: "weekly"',
				'  - package-ecosystem: "cargo"',
				'    directory: "/apps/native"',
				'    schedule:',
				'      interval: "weekly"',
				''
			].join('\n');

			const merged = mergeDependabotConfigs(existing, incoming) as string;
			expect(entries(parseYaml(merged))).toEqual([
				['github-actions', '/'],
				['cargo', '/apps/native'],
				['npm', '/apps/native']
			]);
		});

		it('keeps CRLF line endings', () => {
			const existing = [
				'version: 2',
				'updates:',
				'  - package-ecosystem: "github-actions"',
				'    directory: "/"',
				'    schedule:',
				'      interval: "weekly"',
				''
			].join('\r\n');

			const merged = mergeDependabotConfigs(existing, incoming) as string;
			expect(merged.startsWith(existing)).toBe(true);
			expect(merged.replace(/\r\n/g, '')).not.toContain('\n');
			expect(entries(parseYaml(merged))).toHaveLength(2);
		});

		it('declines to edit shapes it cannot read and reports the template entries instead', () => {
			const unreadable = [
				'version: 2\nupdates: []\n',
				'version: 2\nupdates:\n  - { package-ecosystem: npm, directory: /apps/web }\n',
				[
					'version: 2',
					'defaults: &defaults',
					'  directory: /',
					'updates:',
					'  - package-ecosystem: github-actions',
					'    <<: *defaults',
					''
				].join('\n'),
				'version: 2\nupdates:\n\t- package-ecosystem: npm\n\t  directory: /\n'
			];

			for (const existing of unreadable) {
				expect(planDependabotMerge(existing, incoming)).toEqual({
					content: null,
					missing: ['github-actions /', 'npm /apps/native']
				});
			}
		});

		it('declines to edit a file that is not valid YAML', () => {
			const existing = [
				'version: [2',
				'updates:',
				'  - package-ecosystem: "github-actions"',
				'    directory: "/"',
				''
			].join('\n');

			expect(planDependabotMerge(existing, incoming)).toEqual({
				content: null,
				missing: ['npm /apps/native']
			});
		});
	});
});

describe('scripts/scaffold end-to-end placement into existing repositories', () => {
	it('scaffolds web only (GCP light) with promoted infra/ root and mandatory feedback skill', () => {
		const destDir = createEmptyTargetDir();
		try {
			writeFileSync(join(destDir, 'README.md'), '# Existing Project\n', 'utf8');

			const result = runScaffold({
				target: 'web',
				variant: 'light',
				cloud: 'gcp',
				name: 'demo-web',
				keepApi: false,
				withCi: false,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});

			expect(result.created).toBeGreaterThan(0);
			expect(result.skipped).toBe(0);

			// Existing project file untouched
			expect(readFileSync(join(destDir, 'README.md'), 'utf8')).toBe('# Existing Project\n');

			// apps/web (GCP Light) + compose.yaml placed; infra promoted directly to infra/
			expect(existsSync(join(destDir, 'apps/web/package.json'))).toBe(true);
			expect(existsSync(join(destDir, 'apps/web/.env.example'))).toBe(true);
			// Web-only scaffolds omit desktop-only env hints.
			expect(readFileSync(join(destDir, 'apps/web/.env.example'), 'utf8')).not.toContain(
				'NATIVE_DEEP_LINK_SCHEME'
			);
			expect(existsSync(join(destDir, 'apps/web/src/lib/server/light/gcp/firestore.ts'))).toBe(
				true
			);
			expect(existsSync(join(destDir, 'apps/web/src/lib/server/light/aws'))).toBe(false);
			expect(existsSync(join(destDir, 'apps/web/lambda'))).toBe(false);
			expect(existsSync(join(destDir, 'apps/web/src/lib/server/standard'))).toBe(false);
			expect(existsSync(join(destDir, 'apps/api'))).toBe(false);
			expect(existsSync(join(destDir, 'infra/firestore.tf'))).toBe(true);
			expect(existsSync(join(destDir, 'infra/gcp'))).toBe(false);
			expect(existsSync(join(destDir, 'infra/aws'))).toBe(false);
			expect(existsSync(join(destDir, 'infra/azure'))).toBe(false);
			expect(existsSync(join(destDir, 'compose.yaml'))).toBe(true);
			expect(existsSync(join(destDir, 'docker'))).toBe(false);

			// Mandatory upstream feedback Agent Skill + AGENTS.md managed section always placed
			expect(existsSync(join(destDir, UPSTREAM_FEEDBACK_SKILL_PATH))).toBe(true);
			const skillMd = readFileSync(join(destDir, UPSTREAM_FEEDBACK_SKILL_PATH), 'utf8');
			expect(skillMd).toContain(`name: ${UPSTREAM_FEEDBACK_SKILL_NAME}`);
			const claudeFeedbackLink = join(destDir, CLAUDE_FEEDBACK_SKILL_PATH);
			expect(pathExistsOnDisk(claudeFeedbackLink)).toBe(true);
			if (process.platform !== 'win32') {
				expect(lstatSync(claudeFeedbackLink).isSymbolicLink()).toBe(true);
				expect(readlinkSync(claudeFeedbackLink)).toBe(CLAUDE_FEEDBACK_SKILL_TARGET);
			}
			expect(readFileSync(join(claudeFeedbackLink, 'SKILL.md'), 'utf8')).toBe(skillMd);

			// Bundled web skills are exposed under apps/web/.claude/skills/ as relative symlinks
			for (const webSkill of [
				'shadcn-svelte',
				'svelte-code-writer',
				'svelte-core-bestpractices'
			]) {
				const webSkillLink = join(destDir, 'apps/web/.claude/skills', webSkill);
				expect(pathExistsOnDisk(webSkillLink)).toBe(true);
				if (process.platform !== 'win32') {
					expect(lstatSync(webSkillLink).isSymbolicLink()).toBe(true);
					expect(readlinkSync(webSkillLink)).toBe(`../../.agents/skills/${webSkill}`);
				}
				const canonicalSkillMd = readFileSync(
					join(destDir, 'apps/web/.agents/skills', webSkill, 'SKILL.md'),
					'utf8'
				);
				expect(readFileSync(join(webSkillLink, 'SKILL.md'), 'utf8')).toBe(canonicalSkillMd);
			}

			const agentsMd = readFileSync(join(destDir, 'AGENTS.md'), 'utf8');
			expect(agentsMd).toContain(MANAGED_BLOCK_START);
			expect(agentsMd).toContain(`\`${UPSTREAM_FEEDBACK_SKILL_NAME}\` skill`);
			expect(agentsMd).toContain(UPSTREAM_FEEDBACK_SKILL_PATH);

			// Per-app .gitignore travels with the scaffolded directories; the root .gitignore is never touched
			const webIgnore = readFileSync(join(destDir, 'apps/web/.gitignore'), 'utf8');
			for (const pattern of [
				'node_modules/',
				'.svelte-kit/',
				'build/',
				'.lambda/',
				'src/lib/generated/',
				'src/lib/paraglide/',
				'test-reports/',
				'.env',
				'!.env.example',
				'*credentials*.json',
				'*-sa-key.json',
				'*service-account*.json',
				'!certs/rds-global-bundle.pem',
				'!certs/azure-pg-root-ca.pem'
			]) {
				expect(webIgnore.split('\n')).toContain(pattern);
			}
			const gcpInfraIgnore = readFileSync(join(destDir, 'infra/.gitignore'), 'utf8').split('\n');
			for (const pattern of [
				'*.tfstate',
				'*credentials*.json',
				'*-sa-key.json',
				'*service-account*.json',
				'.DS_Store'
			]) {
				expect(gcpInfraIgnore).toContain(pattern);
			}
			expect(existsSync(join(destDir, '.gitignore'))).toBe(false);

			// desktop, CI, extra docs NOT placed
			expect(existsSync(join(destDir, 'apps/native'))).toBe(false);
			expect(existsSync(join(destDir, '.github'))).toBe(false);
			expect(existsSync(join(destDir, 'GEMINI.md'))).toBe(false);
			expect(existsSync(join(destDir, 'CLAUDE.md'))).toBe(false);
			expect(existsSync(join(destDir, 'docs'))).toBe(false);

			const appPkg = JSON.parse(
				readFileSync(join(destDir, 'apps/web/package.json'), 'utf8')
			) as { name: string };
			expect(appPkg.name).toBe('demo-web');
			expect(result.warnings).toEqual([]);
			expectSyncedWebLockfile(destDir, 'GCP Light web');
		} finally {
			rmSync(destDir, { recursive: true, force: true });
		}
	});

	it('scaffolds web only (AWS light) with promoted CDK infra/, Lambda files, and AWS CI/deploy workflows', () => {
		const destDir = createEmptyTargetDir();
		try {
			const result = runScaffold({
				target: 'web',
				variant: 'light',
				cloud: 'aws',
				name: 'demo-aws-web',
				keepApi: false,
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});

			expect(result.created).toBeGreaterThan(0);
			expect(existsSync(join(destDir, 'apps/web/src/lib/server/light/aws/dsql.ts'))).toBe(true);
			expect(existsSync(join(destDir, 'apps/web/src/lib/server/light/gcp'))).toBe(false);
			expect(existsSync(join(destDir, 'apps/web/lambda/index.ts'))).toBe(true);
			expect(existsSync(join(destDir, 'apps/web/src/lib/server/standard'))).toBe(false);
			expect(existsSync(join(destDir, 'apps/api'))).toBe(false);
			expect(existsSync(join(destDir, 'infra/bin/app.ts'))).toBe(true);
			expect(existsSync(join(destDir, 'infra/lib/config.ts'))).toBe(true);
			expect(existsSync(join(destDir, 'infra/aws'))).toBe(false);
			expect(existsSync(join(destDir, 'infra/gcp'))).toBe(false);
			expect(readFileSync(join(destDir, 'infra/lib/config.ts'), 'utf8')).toContain(
				"prefix: 'demo-aws-web-dev'"
			);
			expect(existsSync(join(destDir, '.github/workflows/aws-cdk-ci.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/workflows/deploy-aws-light.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/dependabot.yml'))).toBe(true);
			const awsWebDependabot = readFileSync(join(destDir, '.github/dependabot.yml'), 'utf8');
			expect(awsWebDependabot).toContain('package-ecosystem: "github-actions"');
			expect(awsWebDependabot).toContain('package-ecosystem: "bun"\n    directory: "/infra"');
			expect(awsWebDependabot).toContain('package-ecosystem: "bun"\n    directory: "/apps/web"');
			expect(awsWebDependabot).not.toContain('package-ecosystem: "npm"');
			expect(awsWebDependabot).not.toContain('directory: "/apps/native"');
			expect(awsWebDependabot).not.toContain('directory: "/apps/api"');
			expect(existsSync(join(destDir, 'apps/web/.gitignore'))).toBe(true);
			const awsLightInfraIgnore = readFileSync(join(destDir, 'infra/.gitignore'), 'utf8').split('\n');
			for (const pattern of ['cdk.out/', '.env', '!.env.example', '.DS_Store']) {
				expect(awsLightInfraIgnore).toContain(pattern);
			}
			expect(existsSync(join(destDir, '.github/workflows/deploy-aws-standard.yml'))).toBe(false);
			expect(existsSync(join(destDir, '.github/workflows/rust-api-ci.yml'))).toBe(false);
			expect(existsSync(join(destDir, '.github/workflows/proto-stubs-ci.yml'))).toBe(false);
			expect(existsSync(join(destDir, '.github/workflows/terraform-validate.yml'))).toBe(false);
			expect(existsSync(join(destDir, '.github/workflows/deploy-gcp.yml'))).toBe(false);
			expect(readFileSync(join(destDir, '.github/workflows/aws-cdk-ci.yml'), 'utf8')).toContain(
				'working-directory: infra'
			);
			expect(readFileSync(join(destDir, 'compose.yaml'), 'utf8')).toContain('POSTGRES_DB: postgres');
			expect(result.warnings).toEqual([]);
			expectSyncedWebLockfile(destDir, 'AWS Light web');
		} finally {
			rmSync(destDir, { recursive: true, force: true });
		}
	});

	it('scaffolds both (AWS standard) with promoted CDK infra/, Rust API, desktop, and AWS Standard CI/deploy workflows', () => {
		const destDir = createEmptyTargetDir();
		try {
			const result = runScaffold({
				target: 'both',
				variant: 'standard',
				cloud: 'aws',
				name: 'demo-aws-saas',
				keepApi: false,
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});

			expect(result.created).toBeGreaterThan(0);
			expect(existsSync(join(destDir, 'apps/web/src/lib/server/standard'))).toBe(true);
			expect(existsSync(join(destDir, 'apps/web/src/lib/server/light'))).toBe(false);
			expect(existsSync(join(destDir, 'apps/web/lambda'))).toBe(false);
			expect(existsSync(join(destDir, 'apps/api/Cargo.toml'))).toBe(true);
			expect(existsSync(join(destDir, 'docker/postgres/initdb.d/01-init.sql'))).toBe(true);
			expect(existsSync(join(destDir, 'apps/native/src-tauri/Cargo.toml'))).toBe(true);
			expect(readFileSync(join(destDir, 'apps/web/.env.example'), 'utf8')).toContain(
				'# NATIVE_DEEP_LINK_SCHEME=demoawssaas'
			);
			expect(existsSync(join(destDir, 'infra/bin/app.ts'))).toBe(true);
			expect(existsSync(join(destDir, 'infra/scripts/rds-ca-bundle.sh'))).toBe(true);
			expect(existsSync(join(destDir, 'infra/aws'))).toBe(false);
			expect(existsSync(join(destDir, 'infra/gcp'))).toBe(false);
			expect(readFileSync(join(destDir, 'infra/lib/config.ts'), 'utf8')).toContain(
				"prefix: 'demo-aws-saas-dev'"
			);
			expect(existsSync(join(destDir, 'apps/web/.gitignore'))).toBe(true);
			const awsStdInfraIgnore = readFileSync(join(destDir, 'infra/.gitignore'), 'utf8').split('\n');
			for (const pattern of ['cdk.out/', '.env', '!.env.example', '.DS_Store']) {
				expect(awsStdInfraIgnore).toContain(pattern);
			}
			expect(existsSync(join(destDir, '.github/workflows/aws-cdk-ci.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/workflows/deploy-aws-standard.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/dependabot.yml'))).toBe(true);
			const awsStdDependabot = readFileSync(join(destDir, '.github/dependabot.yml'), 'utf8');
			expect(awsStdDependabot).toContain('package-ecosystem: "bun"\n    directory: "/infra"');
			expect(awsStdDependabot).toContain('package-ecosystem: "bun"\n    directory: "/apps/web"');
			expect(awsStdDependabot).toContain('package-ecosystem: "bun"\n    directory: "/apps/native"');
			expect(awsStdDependabot).not.toContain('package-ecosystem: "npm"');
			expect(awsStdDependabot).toContain('directory: "/apps/api"');
			expect(awsStdDependabot).toContain('directory: "/apps/native/src-tauri"');
			expect(existsSync(join(destDir, '.github/workflows/deploy-aws-light.yml'))).toBe(false);
			expect(existsSync(join(destDir, '.github/workflows/rust-api-ci.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/workflows/proto-stubs-ci.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/workflows/native-desktop-ci.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/workflows/native-mobile-ci.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/workflows/terraform-validate.yml'))).toBe(false);
			expect(existsSync(join(destDir, '.github/workflows/deploy-gcp-standard.yml'))).toBe(false);
			expect(result.warnings).toEqual([]);
			expectSyncedWebLockfile(destDir, 'AWS Standard both');
		} finally {
			rmSync(destDir, { recursive: true, force: true });
		}
	});

	it('scaffolds web only (Azure light) with promoted Bicep infra/, Cosmos DB adapter, and Azure CI/deploy workflows', () => {
		const destDir = createEmptyTargetDir();
		try {
			const result = runScaffold({
				target: 'web',
				variant: 'light',
				cloud: 'azure',
				name: 'demo-az-web',
				keepApi: false,
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});

			expect(result.created).toBeGreaterThan(0);
			expect(existsSync(join(destDir, 'apps/web/src/lib/server/light/azure/cosmos.ts'))).toBe(true);
			expect(existsSync(join(destDir, 'apps/web/src/lib/server/light/gcp'))).toBe(false);
			expect(existsSync(join(destDir, 'apps/web/src/lib/server/light/aws'))).toBe(false);
			expect(existsSync(join(destDir, 'apps/web/lambda'))).toBe(false);
			expect(existsSync(join(destDir, 'apps/web/src/lib/server/standard'))).toBe(false);
			expect(existsSync(join(destDir, 'apps/api'))).toBe(false);
			expect(existsSync(join(destDir, 'infra/main.bicep'))).toBe(true);
			expect(existsSync(join(destDir, 'infra/main.dev.bicepparam'))).toBe(true);
			expect(existsSync(join(destDir, 'infra/azure'))).toBe(false);
			expect(existsSync(join(destDir, 'infra/aws'))).toBe(false);
			expect(existsSync(join(destDir, 'infra/gcp'))).toBe(false);
			expect(readFileSync(join(destDir, 'infra/main.dev.bicepparam'), 'utf8')).toContain(
				"param projectName = 'demo-az-web'"
			);
			expect(existsSync(join(destDir, '.github/workflows/azure-bicep-ci.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/workflows/deploy-azure-light.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/dependabot.yml'))).toBe(true);
			const azWebDependabot = readFileSync(join(destDir, '.github/dependabot.yml'), 'utf8');
			expect(azWebDependabot).toContain('package-ecosystem: "github-actions"');
			expect(azWebDependabot).toContain('directory: "/apps/web"');
			expect(azWebDependabot).not.toContain('directory: "/infra"');
			expect(azWebDependabot).not.toContain('directory: "/apps/native"');
			expect(azWebDependabot).not.toContain('directory: "/apps/api"');
			expect(existsSync(join(destDir, '.github/workflows/deploy-azure-standard.yml'))).toBe(false);
			expect(existsSync(join(destDir, '.github/workflows/rust-api-ci.yml'))).toBe(false);
			expect(existsSync(join(destDir, '.github/workflows/proto-stubs-ci.yml'))).toBe(false);
			expect(existsSync(join(destDir, '.github/workflows/aws-cdk-ci.yml'))).toBe(false);
			expect(existsSync(join(destDir, '.github/workflows/terraform-validate.yml'))).toBe(false);
			expect(
				readFileSync(join(destDir, '.github/workflows/azure-bicep-ci.yml'), 'utf8')
			).toContain('main_bicep="infra/main.bicep"');
			expect(readFileSync(join(destDir, 'compose.yaml'), 'utf8')).toContain(
				'azure-cosmos-emulator:vnext-latest'
			);
			expect(result.warnings).toEqual([]);
			expectSyncedWebLockfile(destDir, 'Azure Light web');
		} finally {
			rmSync(destDir, { recursive: true, force: true });
		}
	});

	it('scaffolds both (Azure standard) with promoted Bicep infra/, Rust API, Azure PG CA bundles, desktop, and Azure Standard CI/deploy workflows', () => {
		const destDir = createEmptyTargetDir();
		try {
			const result = runScaffold({
				target: 'both',
				variant: 'standard',
				cloud: 'azure',
				name: 'demo-az-saas',
				keepApi: false,
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});

			expect(result.created).toBeGreaterThan(0);
			expect(existsSync(join(destDir, 'apps/web/src/lib/server/standard'))).toBe(true);
			expect(existsSync(join(destDir, 'apps/web/src/lib/server/light'))).toBe(false);
			expect(existsSync(join(destDir, 'apps/web/lambda'))).toBe(false);
			expect(existsSync(join(destDir, 'apps/api/Cargo.toml'))).toBe(true);
			expect(existsSync(join(destDir, 'apps/web/certs/azure-pg-root-ca.pem'))).toBe(true);
			expect(existsSync(join(destDir, 'apps/api/certs/azure-pg-root-ca.pem'))).toBe(true);
			expect(existsSync(join(destDir, 'apps/web/certs/rds-global-bundle.pem'))).toBe(false);
			expect(existsSync(join(destDir, 'docker/postgres/initdb.d/01-init.sql'))).toBe(true);
			expect(existsSync(join(destDir, 'apps/native/src-tauri/Cargo.toml'))).toBe(true);
			expect(existsSync(join(destDir, 'infra/main.bicep'))).toBe(true);
			expect(existsSync(join(destDir, 'infra/scripts/run-jobs.sh'))).toBe(true);
			expect(existsSync(join(destDir, 'infra/azure'))).toBe(false);
			expect(existsSync(join(destDir, 'infra/aws'))).toBe(false);
			expect(existsSync(join(destDir, 'infra/gcp'))).toBe(false);
			expect(readFileSync(join(destDir, 'infra/main.dev.bicepparam'), 'utf8')).toContain(
				"param appName = 'demo-az-saas'"
			);
			expect(existsSync(join(destDir, '.github/workflows/azure-bicep-ci.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/workflows/deploy-azure-standard.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/dependabot.yml'))).toBe(true);
			const azStdDependabot = readFileSync(join(destDir, '.github/dependabot.yml'), 'utf8');
			expect(azStdDependabot).toContain('directory: "/apps/web"');
			expect(azStdDependabot).toContain('directory: "/apps/native"');
			expect(azStdDependabot).toContain('directory: "/apps/api"');
			expect(azStdDependabot).toContain('directory: "/apps/native/src-tauri"');
			expect(azStdDependabot).not.toContain('directory: "/infra"');
			expect(existsSync(join(destDir, '.github/workflows/deploy-azure-light.yml'))).toBe(false);
			expect(existsSync(join(destDir, '.github/workflows/rust-api-ci.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/workflows/proto-stubs-ci.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/workflows/native-desktop-ci.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/workflows/native-mobile-ci.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/workflows/aws-cdk-ci.yml'))).toBe(false);
			expect(existsSync(join(destDir, '.github/workflows/terraform-validate.yml'))).toBe(false);
			expect(result.warnings).toEqual([]);
			expectSyncedWebLockfile(destDir, 'Azure Standard both');
		} finally {
			rmSync(destDir, { recursive: true, force: true });
		}
	});

	it('scaffolds desktop only, renames Rust files, and appends managed block to existing AGENTS.md', () => {
		const destDir = createEmptyTargetDir();
		try {
			writeFileSync(
				join(destDir, 'AGENTS.md'),
				'# Existing Repo Guidelines\n\nCustom rule.\n',
				'utf8'
			);

			const result = runScaffold({
				target: 'native',
				variant: 'light',
				cloud: 'gcp',
				name: 'my-desk',
				keepApi: false,
				withCi: false,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});

			expect(result.created).toBeGreaterThan(0);
			expect(result.updated).toBe(1);
			expect(existsSync(join(destDir, 'apps/native/package.json'))).toBe(true);
			expect(existsSync(join(destDir, 'apps/native/src-tauri/tauri.conf.json'))).toBe(true);
			expect(existsSync(join(destDir, 'apps/web'))).toBe(false);
			expect(existsSync(join(destDir, 'infra'))).toBe(false);
			expect(existsSync(join(destDir, 'compose.yaml'))).toBe(false);
			expect(existsSync(join(destDir, '.github'))).toBe(false);

			// Existing AGENTS.md preserved + managed feedback section appended
			expect(existsSync(join(destDir, UPSTREAM_FEEDBACK_SKILL_PATH))).toBe(true);
			const desktopClaudeFeedbackLink = join(destDir, CLAUDE_FEEDBACK_SKILL_PATH);
			expect(pathExistsOnDisk(desktopClaudeFeedbackLink)).toBe(true);
			if (process.platform !== 'win32') {
				expect(lstatSync(desktopClaudeFeedbackLink).isSymbolicLink()).toBe(true);
				expect(readlinkSync(desktopClaudeFeedbackLink)).toBe(CLAUDE_FEEDBACK_SKILL_TARGET);
			}
			expect(readFileSync(join(desktopClaudeFeedbackLink, 'SKILL.md'), 'utf8')).toContain(
				`name: ${UPSTREAM_FEEDBACK_SKILL_NAME}`
			);
			const agentsMd = readFileSync(join(destDir, 'AGENTS.md'), 'utf8');
			expect(agentsMd).toContain('# Existing Repo Guidelines');
			expect(agentsMd).toContain('Custom rule.');
			expect(agentsMd).toContain(MANAGED_BLOCK_START);
			expect(agentsMd).toContain(UPSTREAM_FEEDBACK_SKILL_PATH);

			const tauriConf = JSON.parse(
				readFileSync(join(destDir, 'apps/native/src-tauri/tauri.conf.json'), 'utf8')
			) as {
				productName: string;
				identifier: string;
				plugins: {
					'deep-link': { desktop: { schemes: string[] }; mobile: { scheme: string[] }[] };
				};
			};
			expect(tauriConf.productName).toBe('My Desk');
			expect(tauriConf.identifier).toBe('com.example.my-desk');
			expect(tauriConf.plugins['deep-link'].desktop.schemes).toEqual(['mydesk']);
			expect(tauriConf.plugins['deep-link'].mobile.map((entry) => entry.scheme)).toEqual([
				['mydesk']
			]);

			// Every committed Android project file is placed (with renamed package dirs), and nothing else.
			const androidDir = 'apps/native/src-tauri/gen/android';
			const tracked = Bun.spawnSync(['git', 'ls-files', '-z', '--', androidDir], { cwd: REPO_ROOT })
				.stdout.toString()
				.split('\0')
				.filter((file) => file !== '')
				.sort();
			expect(tracked).toContain(`${androidDir}/app/build.gradle.kts`);
			const expectedAndroid = tracked
				.map((file) => file.replaceAll('com/example/agent_ready_app/', 'com/example/my_desk/'))
				.sort();
			const placed = readdirSync(join(destDir, androidDir), { recursive: true, withFileTypes: true })
				.filter((entry) => entry.isFile())
				.map((entry) => relative(destDir, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
				.sort();
			expect(placed).toEqual(expectedAndroid);
			expect(
				readFileSync(join(destDir, androidDir, 'app/build.gradle.kts'), 'utf8')
			).toContain('applicationId = "com.example.my_desk"');
			expect(
				readFileSync(join(destDir, androidDir, 'app/build.gradle.kts'), 'utf8')
			).toContain('namespace = "com.example.my_desk"');
			expect(
				readFileSync(join(destDir, androidDir, 'app/src/main/AndroidManifest.xml'), 'utf8')
			).toContain('android:scheme="mydesk"');
			expect(
				readFileSync(join(destDir, androidDir, 'app/src/main/AndroidManifest.xml'), 'utf8')
			).toContain('android:theme="@style/Theme.my_desk_native"');
			expect(
				readFileSync(
					join(destDir, androidDir, 'app/src/main/java/com/example/my_desk/MainActivity.kt'),
					'utf8'
				)
			).toContain('package com.example.my_desk');
			expect(
				readFileSync(join(destDir, androidDir, 'app/src/main/res/values/strings.xml'), 'utf8')
			).toContain('"My Desk"');
			expect(
				readFileSync(join(destDir, androidDir, 'app/src/main/res/values/themes.xml'), 'utf8')
			).toContain('Theme.my_desk_native');

			// Every committed Apple project file is placed (with renamed Xcode paths), and nothing else.
			const appleDir = 'apps/native/src-tauri/gen/apple';
			const trackedApple = Bun.spawnSync(['git', 'ls-files', '-z', '--', appleDir], {
				cwd: REPO_ROOT
			})
				.stdout.toString()
				.split('\0')
				.filter((file) => file !== '')
				.sort();
			expect(trackedApple).toContain(`${appleDir}/project.yml`);
			const expectedApple = trackedApple
				.map((file) => file.replaceAll('agent-ready-app-native', 'my-desk-native'))
				.sort();
			const placedApple = readdirSync(join(destDir, appleDir), {
				recursive: true,
				withFileTypes: true
			})
				.filter((entry) => entry.isFile())
				.map((entry) => relative(destDir, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
				.sort();
			expect(placedApple).toEqual(expectedApple);
			expect(
				readFileSync(join(destDir, appleDir, 'my-desk-native_iOS/Info.plist'), 'utf8')
			).toContain('<string>mydesk</string>');
			expect(
				readFileSync(join(destDir, appleDir, 'project.yml'), 'utf8')
			).toContain('name: my-desk-native');
			expect(
				readFileSync(join(destDir, appleDir, 'my-desk-native.xcodeproj/project.pbxproj'), 'utf8')
			).toContain('PRODUCT_BUNDLE_IDENTIFIER = com.example.my-desk;');
			expect(
				readFileSync(
					join(
						destDir,
						appleDir,
						'my-desk-native.xcodeproj/xcshareddata/xcschemes/my-desk-native_iOS.xcscheme'
					),
					'utf8'
				)
			).toContain('container:my-desk-native.xcodeproj');
			expect(
				existsSync(join(destDir, appleDir, 'my-desk-native_iOS/my-desk-native_iOS.entitlements'))
			).toBe(true);
			expect(existsSync(join(destDir, appleDir, 'agent-ready-app-native.xcodeproj'))).toBe(false);
			expect(existsSync(join(destDir, appleDir, 'agent-ready-app-native_iOS'))).toBe(false);

			const mainRs = readFileSync(join(destDir, 'apps/native/src-tauri/src/main.rs'), 'utf8');
			expect(mainRs).toContain('my_desk_native_lib::run()');

			const identityRs = readFileSync(
				join(destDir, 'apps/native/src-tauri/src/identity.rs'),
				'utf8'
			);
			expect(identityRs).toContain('pub const DEEP_LINK_SCHEME: &str = "mydesk";');

			const libRs = readFileSync(join(destDir, 'apps/native/src-tauri/src/lib.rs'), 'utf8');
			expect(libRs).toContain('const DEFAULT_WINDOW_TITLE: &str = "My Desk";');
			expect(libRs).not.toContain('Agent Ready App');

			const indexHtml = readFileSync(join(destDir, 'apps/native/public/index.html'), 'utf8');
			expect(indexHtml).toContain('<title>My Desk — Native Setup</title>');
			expect(indexHtml).toContain('<h1>My Desk</h1>');
			expect(indexHtml).not.toContain('Agent Ready App');

			const capRaw = readFileSync(
				join(destDir, 'apps/native/src-tauri/capabilities/default.json'),
				'utf8'
			);
			expect(capRaw).not.toContain('Agent Ready App');
			const cap = JSON.parse(capRaw) as { description: string };
			expect(cap.description).toContain('My Desk');

			const deepLinkRs = readFileSync(
				join(destDir, 'apps/native/src-tauri/src/deep_link.rs'),
				'utf8'
			);
			expect(deepLinkRs).toContain('DEEP_LINK_SCHEME');
			expect(deepLinkRs).not.toContain('agentreadyapp://');
		} finally {
			rmSync(destDir, { recursive: true, force: true });
		}
	});

	it('scaffolds both (GCP standard) with docker/postgres/initdb.d/01-init.sql, promoted infra, --with-ci, and --with-docs', () => {
		const destDir = createEmptyTargetDir();
		try {
			const result = runScaffold({
				target: 'both',
				variant: 'standard',
				cloud: 'gcp',
				name: 'demo-saas',
				keepApi: false,
				withCi: true,
				withDocs: true,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});

			expect(result.created).toBeGreaterThan(0);
			expect(existsSync(join(destDir, 'apps/web/src/lib/server/standard'))).toBe(true);
			expect(existsSync(join(destDir, 'apps/api/Cargo.toml'))).toBe(true);
			expect(existsSync(join(destDir, '.dockerignore'))).toBe(true);
			expect(existsSync(join(destDir, 'infra/cloud_sql.tf'))).toBe(true);
			expect(existsSync(join(destDir, 'infra/gcp'))).toBe(false);
			expect(existsSync(join(destDir, 'infra/aws'))).toBe(false);
			expect(existsSync(join(destDir, 'infra/azure'))).toBe(false);
			expect(existsSync(join(destDir, 'proto/todo/v1/todo.proto'))).toBe(true);
			expect(existsSync(join(destDir, 'docker/postgres/initdb.d/01-init.sql'))).toBe(true);
			expect(existsSync(join(destDir, 'compose'))).toBe(false);
			expect(existsSync(join(destDir, 'apps/native/src-tauri/Cargo.toml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/workflows/deploy-gcp-standard.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/workflows/rust-api-ci.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/workflows/proto-stubs-ci.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/workflows/deploy-gcp.yml'))).toBe(false);
			expect(existsSync(join(destDir, '.github/workflows/aws-cdk-ci.yml'))).toBe(false);
			expect(existsSync(join(destDir, '.github/workflows/native-desktop-ci.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/workflows/native-mobile-ci.yml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/workflows/scripts-ci.yml'))).toBe(false);
			expect(
				readFileSync(join(destDir, '.github/workflows/terraform-validate.yml'), 'utf8')
			).toContain('working-directory: infra');
			expect(existsSync(join(destDir, '.gitleaks.toml'))).toBe(true);
			expect(existsSync(join(destDir, '.github/dependabot.yml'))).toBe(true);
			const gcpStdDependabot = readFileSync(join(destDir, '.github/dependabot.yml'), 'utf8');
			expect(gcpStdDependabot).toContain('package-ecosystem: "github-actions"');
			expect(gcpStdDependabot).toContain('package-ecosystem: "terraform"\n    directory: "/infra"');
			expect(gcpStdDependabot).toContain('directory: "/apps/web"');
			expect(gcpStdDependabot).toContain('directory: "/apps/native"');
			expect(gcpStdDependabot).toContain('directory: "/apps/api"');
			expect(gcpStdDependabot).toContain('directory: "/apps/native/src-tauri"');
			expect(existsSync(join(destDir, UPSTREAM_FEEDBACK_SKILL_PATH))).toBe(true);
			expect(pathExistsOnDisk(join(destDir, CLAUDE_FEEDBACK_SKILL_PATH))).toBe(true);
			expect(readFileSync(join(destDir, CLAUDE_FEEDBACK_SKILL_PATH, 'SKILL.md'), 'utf8')).toContain(
				`name: ${UPSTREAM_FEEDBACK_SKILL_NAME}`
			);
			for (const webSkill of [
				'shadcn-svelte',
				'svelte-code-writer',
				'svelte-core-bestpractices'
			]) {
				const webSkillLink = join(destDir, 'apps/web/.claude/skills', webSkill);
				expect(pathExistsOnDisk(webSkillLink)).toBe(true);
				expect(readFileSync(join(webSkillLink, 'SKILL.md'), 'utf8')).toContain(`name: ${webSkill}`);
			}
			expect(existsSync(join(destDir, 'AGENTS.md'))).toBe(true);
			expect(readFileSync(join(destDir, 'AGENTS.md'), 'utf8')).toContain(MANAGED_BLOCK_START);
			expect(existsSync(join(destDir, 'docs/adr/index.md'))).toBe(true);
			expect(existsSync(join(destDir, 'GEMINI.md'))).toBe(true);
			expect(readFileSync(join(destDir, 'CLAUDE.md'), 'utf8').startsWith('@AGENTS.md\n')).toBe(true);
			const apiIgnore = readFileSync(join(destDir, 'apps/api/.gitignore'), 'utf8').split('\n');
			expect(apiIgnore).toContain('target/');
			expect(apiIgnore).toContain('*-sa-key.json');
			expect(apiIgnore).toContain('!certs/rds-global-bundle.pem');
			expect(apiIgnore).toContain('!certs/azure-pg-root-ca.pem');
			expect(
				readFileSync(join(destDir, 'apps/native/.gitignore'), 'utf8').split('\n')
			).toContain('src-tauri/target/');
			const gcpStdInfraIgnore = readFileSync(join(destDir, 'infra/.gitignore'), 'utf8').split('\n');
			expect(gcpStdInfraIgnore).toContain('*.tfstate');
			expect(gcpStdInfraIgnore).toContain('*-sa-key.json');
			expect(gcpStdInfraIgnore).toContain('.DS_Store');
			expect(result.warnings).toEqual([]);
			expectSyncedWebLockfile(destDir, 'GCP Standard both');
		} finally {
			rmSync(destDir, { recursive: true, force: true });
		}
	}, 30_000);

	it('skips conflicting files by default and overwrites only with --force', () => {
		const destDir = createEmptyTargetDir();
		try {
			writeFileSync(join(destDir, 'compose.yaml'), '# custom compose\n', 'utf8');
			mkdirSync(join(destDir, 'apps/native'), { recursive: true });
			writeFileSync(join(destDir, 'apps/native/README.md'), '# custom desktop readme\n', 'utf8');

			// Dry run leaves destination untouched
			const dryRes = runScaffold({
				target: 'both',
				variant: 'light',
				cloud: 'gcp',
				keepApi: false,
				withCi: false,
				withDocs: false,
				force: false,
				dryRun: true,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});
			expect(dryRes.skipped).toBe(2);
			expect(existsSync(join(destDir, 'apps/web'))).toBe(false);

			// Real run without --force preserves existing files
			const safeRes = runScaffold({
				target: 'both',
				variant: 'light',
				cloud: 'gcp',
				keepApi: false,
				withCi: false,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});
			expect(safeRes.skipped).toBe(2);
			expect(readFileSync(join(destDir, 'compose.yaml'), 'utf8')).toBe('# custom compose\n');
			expect(readFileSync(join(destDir, 'apps/native/README.md'), 'utf8')).toBe(
				'# custom desktop readme\n'
			);

			// Re-run with --force overwrites conflicts
			const forceRes = runScaffold({
				target: 'native',
				variant: 'light',
				cloud: 'gcp',
				keepApi: false,
				withCi: false,
				withDocs: false,
				force: true,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});
			expect(forceRes.overwritten).toBeGreaterThan(0);
			expect(readFileSync(join(destDir, 'apps/native/README.md'), 'utf8')).not.toBe(
				'# custom desktop readme\n'
			);
		} finally {
			rmSync(destDir, { recursive: true, force: true });
		}
	}, 30_000);

	it('refuses to scaffold directly into the template repository itself', () => {
		expect(() =>
			runScaffold({
				target: 'native',
				variant: 'light',
				cloud: 'gcp',
				keepApi: false,
				withCi: false,
				withDocs: false,
				force: false,
				dryRun: true,
				yes: true,
				destDir: REPO_ROOT,
				templateRoot: REPO_ROOT
			})
		).toThrow('template repository itself');
	});

	it('executes via CLI entrypoint without requiring --variant for --target=native', () => {
		const destDir = createEmptyTargetDir();
		try {
			const res = runCmd(
				[
					'bun',
					join(REPO_ROOT, 'scripts/scaffold.ts'),
					'--target=native',
					'--name=cli-test',
					'--yes'
				],
				destDir
			);
			if (res.exitCode !== 0) {
				throw new Error(`CLI failed:\n${res.stdout}\n${res.stderr}`);
			}
			expect(res.stdout).toContain('Scaffold complete!');
			expect(existsSync(join(destDir, 'apps/native/src-tauri/tauri.conf.json'))).toBe(true);
			expect(existsSync(join(destDir, UPSTREAM_FEEDBACK_SKILL_PATH))).toBe(true);
			expect(pathExistsOnDisk(join(destDir, CLAUDE_FEEDBACK_SKILL_PATH))).toBe(true);
			expect(readFileSync(join(destDir, CLAUDE_FEEDBACK_SKILL_PATH, 'SKILL.md'), 'utf8')).toContain(
				`name: ${UPSTREAM_FEEDBACK_SKILL_NAME}`
			);
			expect(existsSync(join(destDir, 'AGENTS.md'))).toBe(true);
			expect(existsSync(join(destDir, 'apps/web'))).toBe(false);
		} finally {
			rmSync(destDir, { recursive: true, force: true });
		}
	});

	it('copies target-matched .github/dependabot.yml for --with-ci across GCP web, keep-api, and desktop targets', () => {
		const gcpWebDir = createEmptyTargetDir();
		const gcpWebKeepApiDir = createEmptyTargetDir();
		const desktopDir = createEmptyTargetDir();
		try {
			runScaffold({
				target: 'web',
				variant: 'light',
				cloud: 'gcp',
				keepApi: false,
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir: gcpWebDir,
				templateRoot: REPO_ROOT
			});
			const gcpWebDependabot = readFileSync(join(gcpWebDir, '.github/dependabot.yml'), 'utf8');
			expect(gcpWebDependabot).toContain('package-ecosystem: "github-actions"');
			expect(gcpWebDependabot).not.toContain('package-ecosystem: "bun"\n    directory: "/"');
			expect(gcpWebDependabot).not.toContain('package-ecosystem: "npm"');
			expect(gcpWebDependabot).toContain('package-ecosystem: "terraform"\n    directory: "/infra"');
			expect(gcpWebDependabot).toContain('package-ecosystem: "bun"\n    directory: "/apps/web"');
			expect(gcpWebDependabot).toContain('package-ecosystem: "docker"\n    directory: "/apps/web"');
			expect(gcpWebDependabot).not.toContain('directory: "/apps/native"');
			expect(gcpWebDependabot).not.toContain('directory: "/apps/native/src-tauri"');
			expect(gcpWebDependabot).not.toContain('directory: "/apps/api"');
			expect(existsSync(join(gcpWebDir, '.bun-version'))).toBe(true);
			expect(existsSync(join(gcpWebDir, '.github/workflows/rust-api-ci.yml'))).toBe(false);
			expect(existsSync(join(gcpWebDir, '.github/workflows/proto-stubs-ci.yml'))).toBe(false);

			runScaffold({
				target: 'web',
				variant: 'light',
				cloud: 'gcp',
				keepApi: true,
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir: gcpWebKeepApiDir,
				templateRoot: REPO_ROOT
			});
			const gcpKeepApiDependabot = readFileSync(
				join(gcpWebKeepApiDir, '.github/dependabot.yml'),
				'utf8'
			);
			expect(gcpKeepApiDependabot).toContain('package-ecosystem: "terraform"\n    directory: "/infra"');
			expect(gcpKeepApiDependabot).toContain('package-ecosystem: "bun"\n    directory: "/apps/web"');
			expect(gcpKeepApiDependabot).toContain('package-ecosystem: "docker"\n    directory: "/apps/web"');
			expect(gcpKeepApiDependabot).toContain('package-ecosystem: "cargo"\n    directory: "/apps/api"');
			expect(gcpKeepApiDependabot).toContain('package-ecosystem: "docker"\n    directory: "/apps/api"');
			expect(gcpKeepApiDependabot).not.toContain('directory: "/apps/native"');
			expect(existsSync(join(gcpWebKeepApiDir, '.bun-version'))).toBe(true);
			expect(existsSync(join(gcpWebKeepApiDir, 'apps/api/rust-toolchain.toml'))).toBe(true);
			expect(existsSync(join(gcpWebKeepApiDir, '.github/workflows/rust-api-ci.yml'))).toBe(true);
			expect(existsSync(join(gcpWebKeepApiDir, '.github/workflows/proto-stubs-ci.yml'))).toBe(false);

			runScaffold({
				target: 'native',
				variant: 'light',
				cloud: 'gcp',
				keepApi: false,
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir: desktopDir,
				templateRoot: REPO_ROOT
			});
			const desktopDependabot = readFileSync(join(desktopDir, '.github/dependabot.yml'), 'utf8');
			expect(desktopDependabot).toContain('package-ecosystem: "github-actions"');
			expect(desktopDependabot).not.toContain('package-ecosystem: "bun"\n    directory: "/"');
			expect(desktopDependabot).not.toContain('package-ecosystem: "npm"');
			expect(desktopDependabot).toContain('package-ecosystem: "bun"\n    directory: "/apps/native"');
			expect(desktopDependabot).toContain('directory: "/apps/native/src-tauri"');
			expect(desktopDependabot).not.toContain('directory: "/infra"');
			expect(desktopDependabot).not.toContain('directory: "/apps/web"');
			expect(desktopDependabot).not.toContain('directory: "/apps/api"');
			expect(desktopDependabot).not.toContain('package-ecosystem: "docker"');
			expect(existsSync(join(desktopDir, '.bun-version'))).toBe(true);
			expect(existsSync(join(desktopDir, 'apps/native/src-tauri/rust-toolchain.toml'))).toBe(true);
			expect(existsSync(join(desktopDir, '.github/workflows/rust-api-ci.yml'))).toBe(false);
			expect(existsSync(join(desktopDir, '.github/workflows/proto-stubs-ci.yml'))).toBe(false);
		} finally {
			rmSync(gcpWebDir, { recursive: true, force: true });
			rmSync(gcpWebKeepApiDir, { recursive: true, force: true });
			rmSync(desktopDir, { recursive: true, force: true });
		}
	}, 30_000);

	it('merges missing .github/dependabot.yml entries cleanly when scaffolding web then desktop with --with-ci', () => {
		const destDir = createEmptyTargetDir();
		try {
			runScaffold({
				target: 'web',
				variant: 'light',
				cloud: 'gcp',
				keepApi: false,
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});

			const secondRes = runScaffold({
				target: 'native',
				variant: 'light',
				cloud: 'gcp',
				keepApi: false,
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});

			expect(
				secondRes.actions.some(
					(action) => action.relPath === '.github/dependabot.yml' && action.kind === 'update'
				)
			).toBe(true);

			const merged = readFileSync(join(destDir, '.github/dependabot.yml'), 'utf8');
			expect(merged.match(/package-ecosystem: "github-actions"/g)).toHaveLength(1);
			expect(merged).toContain('package-ecosystem: "terraform"\n    directory: "/infra"');
			expect(merged).toContain('directory: "/apps/web"');
			expect(merged).toContain('directory: "/apps/native"');
			expect(merged).toContain('directory: "/apps/native/src-tauri"');

			// Running the same desktop scaffold a third time is idempotent for dependabot.yml
			const thirdRes = runScaffold({
				target: 'native',
				variant: 'light',
				cloud: 'gcp',
				keepApi: false,
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});
			expect(
				thirdRes.actions.some((action) => action.relPath === '.github/dependabot.yml')
			).toBe(false);
		} finally {
			rmSync(destDir, { recursive: true, force: true });
		}
	});

	it('leaves an unreadable .github/dependabot.yml untouched and lists the entries to add by hand', () => {
		const destDir = createEmptyTargetDir();
		try {
			const custom =
				'version: 2\nupdates:\n  - { package-ecosystem: github-actions, directory: /, schedule: { interval: weekly } }\n';
			mkdirSync(join(destDir, '.github'), { recursive: true });
			writeFileSync(join(destDir, '.github/dependabot.yml'), custom, 'utf8');

			const res = runScaffold({
				target: 'native',
				variant: 'light',
				cloud: 'gcp',
				keepApi: false,
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});

			const action = res.actions.find((entry) => entry.relPath === '.github/dependabot.yml');
			expect(action?.kind).toBe('skip');
			expect(action?.detail).toContain('could not merge automatically');
			expect(action?.detail).toContain('bun /apps/native');
			expect(action?.detail).toContain('cargo /apps/native/src-tauri');
			expect(readFileSync(join(destDir, '.github/dependabot.yml'), 'utf8')).toBe(custom);
		} finally {
			rmSync(destDir, { recursive: true, force: true });
		}
	});

	it('handles --dry-run, re-run skipping, dangling symlinks, and --force for .claude/skills/arat-feedback', () => {
		const destDir = createEmptyTargetDir();
		try {
			const claudeLink = join(destDir, CLAUDE_FEEDBACK_SKILL_PATH);

			// --dry-run plans .claude/skills/arat-feedback without writing it
			const dryRes = runScaffold({
				target: 'native',
				variant: 'light',
				cloud: 'gcp',
				keepApi: false,
				withCi: false,
				withDocs: false,
				force: false,
				dryRun: true,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});
			expect(
				dryRes.actions.some(
					(entry) => entry.relPath === CLAUDE_FEEDBACK_SKILL_PATH && entry.kind === 'create'
				)
			).toBe(true);
			expect(pathExistsOnDisk(claudeLink)).toBe(false);

			// Initial scaffold creates .claude/skills/arat-feedback
			runScaffold({
				target: 'native',
				variant: 'light',
				cloud: 'gcp',
				keepApi: false,
				withCi: false,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});
			expect(pathExistsOnDisk(claudeLink)).toBe(true);

			// Re-running without --force skips cleanly
			const rerunRes = runScaffold({
				target: 'native',
				variant: 'light',
				cloud: 'gcp',
				keepApi: false,
				withCi: false,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});
			expect(
				rerunRes.actions.some(
					(entry) => entry.relPath === CLAUDE_FEEDBACK_SKILL_PATH && entry.kind === 'skip'
				)
			).toBe(true);

			// Replace with a dangling symlink (on POSIX) or custom directory to verify lstatSync + --force
			rmSync(claudeLink, { recursive: true, force: true });
			if (process.platform !== 'win32') {
				symlinkSync('../../.agents/skills/does-not-exist', claudeLink, 'dir');
				expect(existsSync(claudeLink)).toBe(false);
				expect(pathExistsOnDisk(claudeLink)).toBe(true);
			} else {
				mkdirSync(claudeLink, { recursive: true });
				writeFileSync(join(claudeLink, 'SKILL.md'), '# stale copy\n', 'utf8');
			}

			// Without --force, existing (even dangling) link is skipped without crashing
			const danglingSkipRes = runScaffold({
				target: 'native',
				variant: 'light',
				cloud: 'gcp',
				keepApi: false,
				withCi: false,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});
			expect(
				danglingSkipRes.actions.some(
					(entry) => entry.relPath === CLAUDE_FEEDBACK_SKILL_PATH && entry.kind === 'skip'
				)
			).toBe(true);

			// With --force, existing/dangling entry is replaced with a working skill link
			const forceRes = runScaffold({
				target: 'native',
				variant: 'light',
				cloud: 'gcp',
				keepApi: false,
				withCi: false,
				withDocs: false,
				force: true,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});
			expect(
				forceRes.actions.some(
					(entry) => entry.relPath === CLAUDE_FEEDBACK_SKILL_PATH && entry.kind === 'overwrite'
				)
			).toBe(true);
			if (process.platform !== 'win32') {
				expect(lstatSync(claudeLink).isSymbolicLink()).toBe(true);
				expect(readlinkSync(claudeLink)).toBe(CLAUDE_FEEDBACK_SKILL_TARGET);
			}
			expect(readFileSync(join(claudeLink, 'SKILL.md'), 'utf8')).toContain(
				`name: ${UPSTREAM_FEEDBACK_SKILL_NAME}`
			);
		} finally {
			rmSync(destDir, { recursive: true, force: true });
		}
	});

	it('exposes web skills under apps/web/.claude/skills when the template source holds no symlinks', () => {
		// A package-manager extraction of the GitHub tarball (the `bunx github:...` path) drops the
		// committed symlinks and leaves apps/web/.claude/skills/ empty.
		const templateCopy = realpathSync(mkdtempSync(join(tmpdir(), 'agent-ready-app-template-')));
		const destDir = createEmptyTargetDir();
		try {
			const excluded = new Set([
				'.git',
				'.worktrees',
				'node_modules',
				'target',
				'.svelte-kit',
				'build'
			]);
			cpSync(REPO_ROOT, templateCopy, {
				recursive: true,
				filter: (src) => {
					const rel = src.slice(REPO_ROOT.length + 1).replace(/\\/g, '/');
					if (rel === 'apps/web/.claude') return false;
					return !rel.split('/').some((part) => excluded.has(part));
				}
			});
			mkdirSync(join(templateCopy, 'apps/web/.claude/skills'), { recursive: true });

			const res = runScaffold({
				target: 'web',
				variant: 'light',
				cloud: 'gcp',
				keepApi: false,
				withCi: false,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: templateCopy
			});

			for (const webSkill of [
				'shadcn-svelte',
				'svelte-code-writer',
				'svelte-core-bestpractices'
			]) {
				const relPath = `apps/web/.claude/skills/${webSkill}`;
				expect(res.actions.filter((entry) => entry.relPath === relPath)).toHaveLength(1);
				const webSkillLink = join(destDir, relPath);
				if (process.platform !== 'win32') {
					expect(lstatSync(webSkillLink).isSymbolicLink()).toBe(true);
					expect(readlinkSync(webSkillLink)).toBe(`../../.agents/skills/${webSkill}`);
				}
				expect(readFileSync(join(webSkillLink, 'SKILL.md'), 'utf8')).toBe(
					readFileSync(join(destDir, 'apps/web/.agents/skills', webSkill, 'SKILL.md'), 'utf8')
				);
			}
		} finally {
			rmSync(templateCopy, { recursive: true, force: true });
			rmSync(destDir, { recursive: true, force: true });
		}
	}, 30_000);

	it('plans web skill links from the canonical directories and only for web targets', () => {
		const stagingDir = createEmptyTargetDir();
		const destDir = createEmptyTargetDir();
		try {
			mkdirSync(join(stagingDir, 'apps/web/.agents/skills/alpha'), { recursive: true });
			const stagedSkills = join(stagingDir, 'apps/web/.agents/skills');
			writeFileSync(join(stagedSkills, 'alpha/SKILL.md'), '# alpha\n', 'utf8');
			writeFileSync(join(stagedSkills, 'README.md'), '# not a skill\n', 'utf8');

			const planned = planWebClaudeSkillActions(stagingDir, destDir, {
				target: 'web',
				force: false
			});
			expect(planned.map((entry) => [entry.kind, entry.relPath, entry.symlinkTarget])).toEqual([
				['create', 'apps/web/.claude/skills/alpha', '../../.agents/skills/alpha']
			]);
			expect(
				planWebClaudeSkillActions(stagingDir, destDir, { target: 'native', force: false })
			).toEqual([]);

			// An existing entry (even a text stub left by a core.symlinks=false checkout) is skipped
			// without --force and replaced with it.
			mkdirSync(join(destDir, 'apps/web/.claude/skills'), { recursive: true });
			writeFileSync(
				join(destDir, 'apps/web/.claude/skills/alpha'),
				'../../.agents/skills/alpha',
				'utf8'
			);
			expect(
				planWebClaudeSkillActions(stagingDir, destDir, { target: 'both', force: false })[0]?.kind
			).toBe('skip');
			expect(
				planWebClaudeSkillActions(stagingDir, destDir, { target: 'both', force: true })[0]?.kind
			).toBe('overwrite');
		} finally {
			rmSync(stagingDir, { recursive: true, force: true });
			rmSync(destDir, { recursive: true, force: true });
		}
	});

	it('falls back to copying the skill directory when symlink creation fails with EPERM', () => {
		const destDir = createEmptyTargetDir();
		try {
			const canonicalSkillPath = join(destDir, UPSTREAM_FEEDBACK_SKILL_PATH);
			mkdirSync(join(destDir, '.agents/skills', UPSTREAM_FEEDBACK_SKILL_NAME), { recursive: true });
			writeFileSync(canonicalSkillPath, upstreamFeedbackSkillContent(), 'utf8');

			const claudeLink = join(destDir, CLAUDE_FEEDBACK_SKILL_PATH);
			const failingSymlink = (() => {
				const err = new Error('operation not permitted') as NodeJS.ErrnoException;
				err.code = 'EPERM';
				throw err;
			}) as unknown as typeof symlinkSync;

			const res = createRelativeSymlinkOrCopy(CLAUDE_FEEDBACK_SKILL_TARGET, claudeLink, {
				fallbackSrcPath: join(destDir, '.agents/skills', UPSTREAM_FEEDBACK_SKILL_NAME),
				symlinkFn: failingSymlink
			});

			expect(res.mode).toBe('copy');
			expect(lstatSync(claudeLink).isSymbolicLink()).toBe(false);
			expect(lstatSync(claudeLink).isDirectory()).toBe(true);
			expect(readFileSync(join(claudeLink, 'SKILL.md'), 'utf8')).toBe(
				upstreamFeedbackSkillContent()
			);
		} finally {
			rmSync(destDir, { recursive: true, force: true });
		}
	});

	it('produces a synchronized apps/web/bun.lock that passes real bun install --frozen-lockfile without leaving node_modules behind', () => {
		const destDir = createEmptyTargetDir();
		try {
			const result = runScaffold({
				target: 'web',
				variant: 'standard',
				cloud: 'aws',
				name: 'demo-app',
				keepApi: false,
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});

			expect(result.warnings).toEqual([]);
			const webDir = join(destDir, 'apps/web');
			expect(existsSync(join(webDir, 'bun.lock'))).toBe(true);
			expect(existsSync(join(webDir, 'node_modules'))).toBe(false);
			expect(readFileSync(join(webDir, 'bun.lock'), 'utf8')).toContain('"name": "demo-app"');

			const installRes = runCmd(['bun', 'install', '--frozen-lockfile'], webDir);
			if (installRes.exitCode !== 0) {
				throw new Error(
					`Scaffolded AWS Standard bun install --frozen-lockfile failed:\n${installRes.stdout}\n${installRes.stderr}`
				);
			}
		} finally {
			rmSync(destDir, { recursive: true, force: true });
		}
	}, 90_000);

	it('skips web lockfile sync for --target=native and --dry-run, and surfaces warnings cleanly when lockfile sync fails', () => {
		const desktopDest = createEmptyTargetDir();
		const dryRunDest = createEmptyTargetDir();
		const offlineDest = createEmptyTargetDir();
		try {
			let desktopRunnerCalled = false;
			const desktopRes = runScaffold({
				target: 'native',
				variant: 'light',
				cloud: 'gcp',
				name: 'desk-only',
				keepApi: false,
				withCi: false,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir: desktopDest,
				templateRoot: REPO_ROOT,
				lockfileRunner: () => {
					desktopRunnerCalled = true;
					return { exitCode: 0 };
				}
			});
			expect(desktopRunnerCalled).toBe(false);
			expect(desktopRes.warnings).toEqual([]);

			let dryRunRunnerCalled = false;
			const dryRunRes = runScaffold({
				target: 'web',
				variant: 'light',
				cloud: 'gcp',
				keepApi: false,
				withCi: false,
				withDocs: false,
				force: false,
				dryRun: true,
				yes: true,
				destDir: dryRunDest,
				templateRoot: REPO_ROOT,
				lockfileRunner: () => {
					dryRunRunnerCalled = true;
					return { exitCode: 0 };
				}
			});
			expect(dryRunRunnerCalled).toBe(false);
			expect(dryRunRes.warnings).toEqual([]);
			expect(existsSync(join(dryRunDest, 'apps/web'))).toBe(false);

			const offlineRes = runScaffold({
				target: 'web',
				variant: 'light',
				cloud: 'aws',
				name: 'offline-web',
				keepApi: false,
				withCi: false,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir: offlineDest,
				templateRoot: REPO_ROOT,
				lockfileRunner: () => ({
					exitCode: 1,
					stderr: 'error: failed to connect to registry (offline)'
				})
			});
			expect(offlineRes.created).toBeGreaterThan(0);
			expect(offlineRes.warnings).toHaveLength(1);
			expect(offlineRes.warnings[0]).toContain('apps/web/bun.lock');
			expect(offlineRes.warnings[0]).toContain('cd apps/web && bun install');
			expect(offlineRes.warnings[0]).toContain('offline');
			expect(existsSync(join(offlineDest, 'apps/web/bun.lock'))).toBe(true);
			expect(existsSync(join(offlineDest, 'apps/web/node_modules'))).toBe(false);
		} finally {
			rmSync(desktopDest, { recursive: true, force: true });
			rmSync(dryRunDest, { recursive: true, force: true });
			rmSync(offlineDest, { recursive: true, force: true });
		}
	}, 30_000);

	it('plans desktop-local skill links from canonical directories only for --target=desktop-local', () => {
		const stagingDir = createEmptyTargetDir();
		const destDir = createEmptyTargetDir();
		try {
			mkdirSync(join(stagingDir, 'apps/desktop-local/.agents/skills/alpha'), { recursive: true });
			const stagedSkills = join(stagingDir, 'apps/desktop-local/.agents/skills');
			writeFileSync(join(stagedSkills, 'alpha/SKILL.md'), '# alpha\n', 'utf8');
			writeFileSync(join(stagedSkills, 'README.md'), '# not a skill\n', 'utf8');

			const planned = planDesktopLocalClaudeSkillActions(stagingDir, destDir, {
				target: 'desktop-local',
				force: false
			});
			expect(planned.map((entry) => [entry.kind, entry.relPath, entry.symlinkTarget])).toEqual([
				['create', 'apps/desktop-local/.claude/skills/alpha', '../../.agents/skills/alpha']
			]);
			expect(
				planDesktopLocalClaudeSkillActions(stagingDir, destDir, { target: 'native', force: false })
			).toEqual([]);
			expect(
				planDesktopLocalClaudeSkillActions(stagingDir, destDir, { target: 'both', force: false })
			).toEqual([]);

			mkdirSync(join(destDir, 'apps/desktop-local/.claude/skills'), { recursive: true });
			writeFileSync(
				join(destDir, 'apps/desktop-local/.claude/skills/alpha'),
				'../../.agents/skills/alpha',
				'utf8'
			);
			expect(
				planDesktopLocalClaudeSkillActions(stagingDir, destDir, {
					target: 'desktop-local',
					force: false
				})[0]?.kind
			).toBe('skip');
			expect(
				planDesktopLocalClaudeSkillActions(stagingDir, destDir, {
					target: 'desktop-local',
					force: true
				})[0]?.kind
			).toBe('overwrite');
		} finally {
			rmSync(stagingDir, { recursive: true, force: true });
			rmSync(destDir, { recursive: true, force: true });
		}
	});

	it('scaffolds --target=desktop-local cleanly with -local renames, CI/Dependabot, idempotency, and --dry-run safety', () => {
		const destDir = createEmptyTargetDir();
		try {
			// Dry run writes nothing
			const dryRes = runScaffold({
				target: 'desktop-local',
				name: 'acme-tool',
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: true,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});
			expect(dryRes.created).toBeGreaterThan(0);
			expect(existsSync(join(destDir, 'apps/desktop-local'))).toBe(false);
			expect(existsSync(join(destDir, 'AGENTS.md'))).toBe(false);

			// Real scaffold
			const res = runScaffold({
				target: 'desktop-local',
				name: 'acme-tool',
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});
			expect(res.created).toBeGreaterThan(0);
			expect(res.warnings).toEqual([]);

			// Expected files present
			for (const expected of [
				'.bun-version',
				UPSTREAM_FEEDBACK_SKILL_PATH,
				'AGENTS.md',
				'.gitleaks.toml',
				'.github/dependabot.yml',
				'.github/workflows/desktop-local-ci.yml',
				'.github/workflows/secret-scan.yml',
				'apps/desktop-local/package.json',
				'apps/desktop-local/bun.lock',
				'apps/desktop-local/compose.yaml',
				'apps/desktop-local/docker/petstore/Dockerfile',
				'apps/desktop-local/AGENTS.md',
				'apps/desktop-local/CLAUDE.md',
				'apps/desktop-local/GEMINI.md',
				'apps/desktop-local/src-tauri/Cargo.toml',
				'apps/desktop-local/src-tauri/tauri.conf.json'
			]) {
				expect(existsSync(join(destDir, expected))).toBe(true);
			}
			expect(pathExistsOnDisk(join(destDir, CLAUDE_FEEDBACK_SKILL_PATH))).toBe(true);

			// Bundled Svelte skills linked for Claude Code
			for (const skill of ['shadcn-svelte', 'svelte-code-writer', 'svelte-core-bestpractices']) {
				const skillLink = join(destDir, `apps/desktop-local/.claude/skills/${skill}`);
				expect(pathExistsOnDisk(skillLink)).toBe(true);
				if (process.platform !== 'win32') {
					expect(lstatSync(skillLink).isSymbolicLink()).toBe(true);
					expect(readlinkSync(skillLink)).toBe(`../../.agents/skills/${skill}`);
				}
				expect(readFileSync(join(skillLink, 'SKILL.md'), 'utf8')).toBe(
					readFileSync(join(destDir, 'apps/desktop-local/.agents/skills', skill, 'SKILL.md'), 'utf8')
				);
			}

			// Never writes cloud or root repo files
			for (const forbidden of [
				'package.json',
				'.gitignore',
				'compose.yaml',
				'.dockerignore',
				'infra',
				'docker',
				'proto',
				'buf.yaml',
				'buf.gen.yaml',
				'apps/web',
				'apps/api',
				'apps/native',
				'.github/workflows/web-app-ci.yml',
				'.github/workflows/native-desktop-ci.yml',
				'.github/workflows/native-mobile-ci.yml',
				'.github/workflows/rust-api-ci.yml',
				'.github/workflows/terraform-validate.yml',
				'.github/workflows/aws-cdk-ci.yml',
				'.github/workflows/azure-bicep-ci.yml'
			]) {
				expect(existsSync(join(destDir, forbidden))).toBe(false);
			}

			// Dependabot excludes root bun `/` and cloud directories, keeps desktop-local entries
			const dependabot = readFileSync(join(destDir, '.github/dependabot.yml'), 'utf8');
			expect(dependabot).toContain('package-ecosystem: "github-actions"\n    directory: "/"');
			expect(dependabot).not.toContain('package-ecosystem: "bun"\n    directory: "/"');
			expect(dependabot).toContain(
				'package-ecosystem: "bun"\n    directory: "/apps/desktop-local"'
			);
			expect(dependabot).toContain('dependency-name: "typescript"');
			expect(dependabot).toContain(
				'package-ecosystem: "cargo"\n    directory: "/apps/desktop-local/src-tauri"'
			);
			expect(dependabot).not.toContain('directory: "/apps/web"');
			expect(dependabot).not.toContain('directory: "/apps/native"');
			expect(dependabot).not.toContain('directory: "/infra"');

			// Non-colliding -local renames
			expect(
				JSON.parse(readFileSync(join(destDir, 'apps/desktop-local/package.json'), 'utf8')).name
			).toBe('acme-tool-desktop-local');
			const tauriConf = JSON.parse(
				readFileSync(join(destDir, 'apps/desktop-local/src-tauri/tauri.conf.json'), 'utf8')
			);
			expect(tauriConf.productName).toBe('Acme Tool Local');
			expect(tauriConf.identifier).toBe('com.example.acme-tool-local');
			expect(
				readFileSync(join(destDir, 'apps/desktop-local/src-tauri/Cargo.toml'), 'utf8')
			).toContain('name = "acme_tool_desktop_local_lib"');
			expect(
				readFileSync(join(destDir, 'apps/desktop-local/src-tauri/src/main.rs'), 'utf8')
			).toContain('acme_tool_desktop_local_lib::run()');
			expect(
				JSON.parse(readFileSync(join(destDir, 'apps/desktop-local/messages/en.json'), 'utf8'))
					.app_name
			).toBe('Acme Tool Local');

			// Lockfile validates with --frozen-lockfile --lockfile-only
			const lockRes = runCmd(
				['bun', 'install', '--frozen-lockfile', '--lockfile-only'],
				join(destDir, 'apps/desktop-local')
			);
			if (lockRes.exitCode !== 0) {
				throw new Error(
					`Scaffolded desktop-local bun.lock out of sync:\n${lockRes.stdout}\n${lockRes.stderr}`
				);
			}

			// Re-running without --force is idempotent
			const rerunRes = runScaffold({
				target: 'desktop-local',
				name: 'acme-tool',
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});
			expect(rerunRes.created).toBe(0);
			expect(rerunRes.updated).toBe(0);
			expect(rerunRes.overwritten).toBe(0);
			expect(rerunRes.skipped).toBeGreaterThan(0);
		} finally {
			rmSync(destDir, { recursive: true, force: true });
		}
	}, 60_000);

	it('fails fast via API and CLI when cloud-only flags are combined with --target=desktop-local and runs CLI cleanly without them', () => {
		const destDir = createEmptyTargetDir();
		try {
			expect(() =>
				runScaffold({
					target: 'desktop-local',
					cloud: 'gcp',
					withCi: false,
					withDocs: false,
					force: false,
					dryRun: true,
					yes: true,
					destDir,
					templateRoot: REPO_ROOT
				})
			).toThrow('--cloud');
			expect(() =>
				runScaffold({
					target: 'desktop-local',
					variant: 'light',
					withCi: false,
					withDocs: false,
					force: false,
					dryRun: true,
					yes: true,
					destDir,
					templateRoot: REPO_ROOT
				})
			).toThrow('--variant');
			expect(() =>
				runScaffold({
					target: 'desktop-local',
					keepApi: true,
					withCi: false,
					withDocs: false,
					force: false,
					dryRun: true,
					yes: true,
					destDir,
					templateRoot: REPO_ROOT
				})
			).toThrow('--keep-api');

			const cliScript = join(REPO_ROOT, 'scripts/scaffold.ts');
			for (const badArgs of [
				['--target=desktop-local', '--cloud=gcp', '--yes'],
				['--target=desktop-local', '--variant=light', '--yes'],
				['--target=desktop-local', '--keep-api', '--yes']
			]) {
				const res = runCmd(['bun', cliScript, ...badArgs], destDir);
				expect(res.exitCode).not.toBe(0);
				expect(res.stderr).toContain('Error:');
			}

			const okRes = runCmd(
				['bun', cliScript, '--target=desktop-local', '--name=cli-local', '--with-ci', '--yes'],
				destDir
			);
			if (okRes.exitCode !== 0) {
				throw new Error(`scaffold desktop-local CLI failed:\n${okRes.stdout}\n${okRes.stderr}`);
			}
			expect(okRes.stdout).toContain('Scaffold complete!');
			expect(okRes.stdout).toContain('apps/desktop-local');
			expect(existsSync(join(destDir, 'apps/desktop-local/src-tauri/tauri.conf.json'))).toBe(true);
			expect(existsSync(join(destDir, '.github/workflows/desktop-local-ci.yml'))).toBe(true);
			expect(existsSync(join(destDir, 'apps/web'))).toBe(false);
		} finally {
			rmSync(destDir, { recursive: true, force: true });
		}
	}, 30_000);

	it('exposes desktop-local skills under apps/desktop-local/.claude/skills when template source has no symlinks', () => {
		const templateCopy = realpathSync(mkdtempSync(join(tmpdir(), 'agent-ready-app-dl-template-')));
		const destDir = createEmptyTargetDir();
		try {
			const excluded = new Set([
				'.git',
				'.worktrees',
				'node_modules',
				'target',
				'.svelte-kit',
				'build'
			]);
			cpSync(REPO_ROOT, templateCopy, {
				recursive: true,
				filter: (src) => {
					const rel = src.slice(REPO_ROOT.length + 1).replace(/\\/g, '/');
					if (rel === 'apps/desktop-local/.claude') return false;
					return !rel.split('/').some((part) => excluded.has(part));
				}
			});
			mkdirSync(join(templateCopy, 'apps/desktop-local/.claude/skills'), { recursive: true });

			const res = runScaffold({
				target: 'desktop-local',
				withCi: false,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: templateCopy
			});

			for (const skill of ['shadcn-svelte', 'svelte-code-writer', 'svelte-core-bestpractices']) {
				const relPath = `apps/desktop-local/.claude/skills/${skill}`;
				expect(res.actions.filter((entry) => entry.relPath === relPath)).toHaveLength(1);
				const skillLink = join(destDir, relPath);
				if (process.platform !== 'win32') {
					expect(lstatSync(skillLink).isSymbolicLink()).toBe(true);
					expect(readlinkSync(skillLink)).toBe(`../../.agents/skills/${skill}`);
				}
				expect(readFileSync(join(skillLink, 'SKILL.md'), 'utf8')).toBe(
					readFileSync(
						join(destDir, 'apps/desktop-local/.agents/skills', skill, 'SKILL.md'),
						'utf8'
					)
				);
			}
		} finally {
			rmSync(templateCopy, { recursive: true, force: true });
			rmSync(destDir, { recursive: true, force: true });
		}
	}, 30_000);

	it('supports additive co-existence between cloud targets and desktop-local without collisions or deletions', () => {
		const cloudFirstDir = createEmptyTargetDir();
		const localFirstDir = createEmptyTargetDir();
		try {
			// 1. Scaffold cloud `both` first, then add `desktop-local` with the same --name
			runScaffold({
				target: 'both',
				variant: 'light',
				cloud: 'gcp',
				name: 'acme-tool',
				keepApi: false,
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir: cloudFirstDir,
				templateRoot: REPO_ROOT,
				lockfileRunner: () => ({ exitCode: 0 })
			});
			expect(existsSync(join(cloudFirstDir, 'apps/desktop-local'))).toBe(false);
			expect(existsSync(join(cloudFirstDir, '.github/workflows/desktop-local-ci.yml'))).toBe(false);

			const addLocalRes = runScaffold({
				target: 'desktop-local',
				name: 'acme-tool',
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir: cloudFirstDir,
				templateRoot: REPO_ROOT
			});
			expect(
				addLocalRes.actions.some(
					(action) => action.relPath === '.github/dependabot.yml' && action.kind === 'update'
				)
			).toBe(true);

			// Existing cloud targets remain intact alongside desktop-local
			expect(existsSync(join(cloudFirstDir, 'apps/web/package.json'))).toBe(true);
			expect(existsSync(join(cloudFirstDir, 'apps/native/package.json'))).toBe(true);
			expect(existsSync(join(cloudFirstDir, 'apps/desktop-local/package.json'))).toBe(true);
			expect(existsSync(join(cloudFirstDir, 'infra/cloud_run.tf'))).toBe(true);
			expect(existsSync(join(cloudFirstDir, 'compose.yaml'))).toBe(true);
			expect(existsSync(join(cloudFirstDir, '.github/workflows/web-app-ci.yml'))).toBe(true);
			expect(existsSync(join(cloudFirstDir, '.github/workflows/native-desktop-ci.yml'))).toBe(true);
			expect(existsSync(join(cloudFirstDir, '.github/workflows/native-mobile-ci.yml'))).toBe(true);
			expect(existsSync(join(cloudFirstDir, '.github/workflows/desktop-local-ci.yml'))).toBe(true);

			// Non-colliding identifiers between apps/native and apps/desktop-local
			const cloudDesktopConf = JSON.parse(
				readFileSync(join(cloudFirstDir, 'apps/native/src-tauri/tauri.conf.json'), 'utf8')
			);
			const localDesktopConf = JSON.parse(
				readFileSync(join(cloudFirstDir, 'apps/desktop-local/src-tauri/tauri.conf.json'), 'utf8')
			);
			expect(cloudDesktopConf.identifier).toBe('com.example.acme-tool');
			expect(localDesktopConf.identifier).toBe('com.example.acme-tool-local');
			expect(cloudDesktopConf.productName).toBe('Acme Tool');
			expect(localDesktopConf.productName).toBe('Acme Tool Local');

			// Dependabot merged cleanly with both cloud and desktop-local ecosystems
			const mergedDependabot = readFileSync(join(cloudFirstDir, '.github/dependabot.yml'), 'utf8');
			expect(mergedDependabot.match(/package-ecosystem: "github-actions"/g)).toHaveLength(1);
			expect(mergedDependabot).toContain('directory: "/infra"');
			expect(mergedDependabot).toContain('directory: "/apps/web"');
			expect(mergedDependabot).toContain('directory: "/apps/native"');
			expect(mergedDependabot).toContain('directory: "/apps/native/src-tauri"');
			expect(mergedDependabot).toContain('directory: "/apps/desktop-local"');
			expect(mergedDependabot).toContain('directory: "/apps/desktop-local/src-tauri"');

			// 2. Reverse order: scaffold `desktop-local` first, then `web` — never deletes existing desktop-local
			runScaffold({
				target: 'desktop-local',
				name: 'acme-tool',
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir: localFirstDir,
				templateRoot: REPO_ROOT
			});
			runScaffold({
				target: 'web',
				variant: 'light',
				cloud: 'gcp',
				name: 'acme-tool',
				keepApi: false,
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir: localFirstDir,
				templateRoot: REPO_ROOT,
				lockfileRunner: () => ({ exitCode: 0 })
			});
			expect(existsSync(join(localFirstDir, 'apps/desktop-local/package.json'))).toBe(true);
			expect(existsSync(join(localFirstDir, '.github/workflows/desktop-local-ci.yml'))).toBe(true);
			expect(existsSync(join(localFirstDir, 'apps/web/package.json'))).toBe(true);
			const reverseDependabot = readFileSync(join(localFirstDir, '.github/dependabot.yml'), 'utf8');
			expect(reverseDependabot).toContain('directory: "/apps/desktop-local"');
			expect(reverseDependabot).toContain('directory: "/apps/desktop-local/src-tauri"');
			expect(reverseDependabot).toContain('directory: "/apps/web"');
			expect(reverseDependabot).toContain('directory: "/infra"');
		} finally {
			rmSync(cloudFirstDir, { recursive: true, force: true });
			rmSync(localFirstDir, { recursive: true, force: true });
		}
	}, 60_000);

	it('renames the Xcode project once when the slug itself ends in agent-ready-app', () => {
		const destDir = createEmptyTargetDir();
		try {
			runScaffold({
				target: 'native',
				name: 'my-agent-ready-app',
				withCi: false,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot: REPO_ROOT
			});
			const appleDir = join(destDir, 'apps/native/src-tauri/gen/apple');
			const pkgName = 'my-agent-ready-app-native';
			const projectYml = readFileSync(join(appleDir, 'project.yml'), 'utf8');
			const pbxproj = readFileSync(join(appleDir, `${pkgName}.xcodeproj/project.pbxproj`), 'utf8');
			const xcscheme = readFileSync(
				join(appleDir, `${pkgName}.xcodeproj/xcshareddata/xcschemes/${pkgName}_iOS.xcscheme`),
				'utf8'
			);
			for (const content of [projectYml, pbxproj, xcscheme]) {
				expect(content).toContain(`${pkgName}_iOS`);
				expect(content).not.toContain('my-my-');
			}
			expect(projectYml).toContain('PRODUCT_BUNDLE_IDENTIFIER: com.example.my-agent-ready-app\n');

			// Every file the Xcode project points at must exist under its renamed path.
			const referenced = [
				...pbxproj.matchAll(/(?:INFOPLIST_FILE|CODE_SIGN_ENTITLEMENTS) = "([^"]+)";/g)
			].map((match) => match[1] ?? '');
			expect(new Set(referenced)).toEqual(
				new Set([`${pkgName}_iOS/Info.plist`, `${pkgName}_iOS/${pkgName}_iOS.entitlements`])
			);
			for (const file of referenced) {
				expect(existsSync(join(appleDir, file))).toBe(true);
			}
		} finally {
			rmSync(destDir, { recursive: true, force: true });
		}
	});

	it('supports --platforms pruning for native and both targets and rejects invalid combinations', () => {
		const deskOnlyDir = createEmptyTargetDir();
		const mobOnlyDir = createEmptyTargetDir();
		const bothDeskDir = createEmptyTargetDir();
		try {
			// --target=native --platforms=desktop --with-ci
			runScaffold({
				target: 'native',
				platforms: 'desktop',
				name: 'my-desk',
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir: deskOnlyDir,
				templateRoot: REPO_ROOT
			});
			expect(existsSync(join(deskOnlyDir, 'apps/native/src-tauri/tauri.conf.json'))).toBe(true);
			expect(existsSync(join(deskOnlyDir, 'apps/native/src-tauri/gen/android'))).toBe(false);
			expect(existsSync(join(deskOnlyDir, 'apps/native/src-tauri/gen/apple'))).toBe(false);
			expect(existsSync(join(deskOnlyDir, '.github/workflows/native-desktop-ci.yml'))).toBe(true);
			expect(existsSync(join(deskOnlyDir, '.github/workflows/native-mobile-ci.yml'))).toBe(false);

			// --target=native --platforms=mobile --with-ci
			runScaffold({
				target: 'native',
				platforms: 'mobile',
				name: 'my-mob',
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir: mobOnlyDir,
				templateRoot: REPO_ROOT
			});
			expect(existsSync(join(mobOnlyDir, 'apps/native/src-tauri/gen/android'))).toBe(true);
			expect(existsSync(join(mobOnlyDir, 'apps/native/src-tauri/gen/apple'))).toBe(true);
			expect(existsSync(join(mobOnlyDir, '.github/workflows/native-mobile-ci.yml'))).toBe(true);
			expect(existsSync(join(mobOnlyDir, '.github/workflows/native-desktop-ci.yml'))).toBe(false);
			expect(
				readFileSync(join(mobOnlyDir, '.github/workflows/native-mobile-ci.yml'), 'utf8')
			).toContain('My Mob.app');
			expect(
				readFileSync(join(mobOnlyDir, '.github/workflows/native-mobile-ci.yml'), 'utf8')
			).toContain('"mymob"');
			expect(
				existsSync(
					join(mobOnlyDir, 'apps/native/src-tauri/gen/apple/my-mob-native.xcodeproj/project.pbxproj')
				)
			).toBe(true);

			// --target=both --platforms=desktop --with-ci
			runScaffold({
				target: 'both',
				variant: 'light',
				cloud: 'gcp',
				platforms: 'desktop',
				name: 'my-app',
				withCi: true,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir: bothDeskDir,
				templateRoot: REPO_ROOT,
				lockfileRunner: () => ({ exitCode: 0 })
			});
			expect(existsSync(join(bothDeskDir, 'apps/web/package.json'))).toBe(true);
			expect(existsSync(join(bothDeskDir, 'apps/native/src-tauri/tauri.conf.json'))).toBe(true);
			expect(existsSync(join(bothDeskDir, 'apps/native/src-tauri/gen/android'))).toBe(false);
			expect(existsSync(join(bothDeskDir, 'apps/native/src-tauri/gen/apple'))).toBe(false);
			expect(existsSync(join(bothDeskDir, '.github/workflows/native-desktop-ci.yml'))).toBe(true);
			expect(existsSync(join(bothDeskDir, '.github/workflows/native-mobile-ci.yml'))).toBe(false);

			// Invalid CLI combinations fail fast
			const cliScript = join(REPO_ROOT, 'scripts/scaffold.ts');
			for (const badArgs of [
				['--target=web', '--variant=light', '--platforms=desktop', '--dir', deskOnlyDir],
				['--target=desktop-local', '--platforms=desktop', '--dir', deskOnlyDir],
				['--target=native', '--platforms=invalid', '--dir', deskOnlyDir]
			]) {
				const res = runCmd(['bun', cliScript, ...badArgs], REPO_ROOT);
				expect(res.exitCode).not.toBe(0);
				expect(res.stderr).toContain('Error:');
			}
		} finally {
			rmSync(deskOnlyDir, { recursive: true, force: true });
			rmSync(mobOnlyDir, { recursive: true, force: true });
			rmSync(bothDeskDir, { recursive: true, force: true });
		}
	});

	it('keeps rewritten Rust sources rustfmt-clean across targets and slug lengths/ordering', () => {
		const cases: Array<{
			label: string;
			name?: string;
			target: 'both' | 'desktop-local';
			variant?: 'standard';
			cloud?: 'gcp';
			crates: string[];
		}> = [
			{
				label: 'GCP Standard both (default name)',
				target: 'both',
				variant: 'standard',
				cloud: 'gcp',
				crates: ['apps/api', 'apps/native/src-tauri']
			},
			{
				label: 'GCP Standard both (short slug aaa)',
				name: 'aaa',
				target: 'both',
				variant: 'standard',
				cloud: 'gcp',
				crates: ['apps/api', 'apps/native/src-tauri']
			},
			{
				label: 'GCP Standard both (short late-sorting slug zzz)',
				name: 'zzz',
				target: 'both',
				variant: 'standard',
				cloud: 'gcp',
				crates: ['apps/api', 'apps/native/src-tauri']
			},
			{
				label: 'GCP Standard both (max-length late-sorting slug)',
				name: 'zzzzzzzzzzzzzzzzzz',
				target: 'both',
				variant: 'standard',
				cloud: 'gcp',
				crates: ['apps/api', 'apps/native/src-tauri']
			},
			{
				label: 'desktop-local (short slug aaa)',
				name: 'aaa',
				target: 'desktop-local',
				crates: ['apps/desktop-local/src-tauri']
			},
			{
				label: 'desktop-local (max-length slug)',
				name: 'very-long-app-name',
				target: 'desktop-local',
				crates: ['apps/desktop-local/src-tauri']
			}
		];

		for (const testCase of cases) {
			const destDir = createEmptyTargetDir();
			try {
				runScaffold({
					target: testCase.target,
					...(testCase.target === 'desktop-local'
						? {}
						: { variant: testCase.variant, cloud: testCase.cloud, keepApi: false }),
					name: testCase.name,
					withCi: false,
					withDocs: false,
					force: false,
					dryRun: false,
					yes: true,
					destDir,
					templateRoot: REPO_ROOT,
					lockfileRunner: () => ({ exitCode: 0 })
				});
				expectRustfmtClean(destDir, testCase.crates, testCase.label);
			} finally {
				rmSync(destDir, { recursive: true, force: true });
			}
		}
	}, 60_000);

	it('does not leak template ADR numbers or broken relative docs/variant links into any scaffold variant', () => {
		const cases: Array<{
			label: string;
			target: 'both' | 'desktop-local';
			cloud?: 'gcp' | 'aws' | 'azure';
			variant?: 'light' | 'standard';
		}> = [
			{ label: 'GCP Light (both)', target: 'both', cloud: 'gcp', variant: 'light' },
			{ label: 'GCP Standard (both)', target: 'both', cloud: 'gcp', variant: 'standard' },
			{ label: 'AWS Light (both)', target: 'both', cloud: 'aws', variant: 'light' },
			{ label: 'AWS Standard (both)', target: 'both', cloud: 'aws', variant: 'standard' },
			{ label: 'Azure Light (both)', target: 'both', cloud: 'azure', variant: 'light' },
			{ label: 'Azure Standard (both)', target: 'both', cloud: 'azure', variant: 'standard' },
			{ label: 'desktop-local', target: 'desktop-local' }
		];

		function collectTextFiles(dir: string): string[] {
			const files: string[] = [];
			for (const entry of readdirSync(dir)) {
				if (entry === 'node_modules' || entry === 'target' || entry === '.git') continue;
				const fullPath = join(dir, entry);
				const st = lstatSync(fullPath);
				if (st.isSymbolicLink()) continue;
				if (st.isDirectory()) {
					files.push(...collectTextFiles(fullPath));
				} else if (st.isFile()) {
					files.push(fullPath);
				}
			}
			return files.sort();
		}

		const violations: string[] = [];

		for (const testCase of cases) {
			const destDir = createEmptyTargetDir();
			try {
				runScaffold({
					target: testCase.target,
					...(testCase.target === 'desktop-local'
						? {}
						: { variant: testCase.variant, cloud: testCase.cloud, keepApi: false }),
					name: 'demo-app',
					withCi: true,
					withDocs: false,
					force: false,
					dryRun: false,
					yes: true,
					destDir,
					templateRoot: REPO_ROOT,
					lockfileRunner: () => ({ exitCode: 0 })
				});

				for (const filePath of collectTextFiles(destDir)) {
					const rawBytes = readFileSync(filePath);
					if (rawBytes.includes(0)) continue; // skip binary files
					const content = rawBytes.toString('utf8');
					const relPath = relative(destDir, filePath).replace(/\\/g, '/');
					const lines = content.split(/\r?\n/);

					for (let i = 0; i < lines.length; i += 1) {
						const line = lines[i];
						const lineNo = i + 1;
						if (/\.\.\/docs\//.test(line)) {
							violations.push(
								`${testCase.label}: ${relPath}:${lineNo}: relative ../docs/ reference — ${line.trim()}`
							);
						}
						const withoutUrls = line.replace(/https?:\/\/\S+/g, '');
						if (/docs\/adr\//.test(withoutUrls)) {
							violations.push(
								`${testCase.label}: ${relPath}:${lineNo}: non-URL docs/adr/ reference — ${line.trim()}`
							);
						}
						if (/\bADR-\d{4}\b/i.test(line)) {
							violations.push(
								`${testCase.label}: ${relPath}:${lineNo}: bare template ADR number — ${line.trim()}`
							);
						}
						// Links to the upstream template must keep its `infra/<cloud>/<variant>/` layout
						// (init path promotion must not rewrite them into dead links).
						for (const match of line.matchAll(
							/https:\/\/github\.com\/theta-mynd\/agent-ready-app-template\/(?:tree|blob)\/main\/([^\s)#>\]]+)/g
						)) {
							if (!existsSync(join(REPO_ROOT, match[1]))) {
								violations.push(
									`${testCase.label}: ${relPath}:${lineNo}: upstream template URL path does not exist — ${match[0]}`
								);
							}
						}
						if (/\]\(\.\.\/(?:light|standard)\//.test(line)) {
							violations.push(
								`${testCase.label}: ${relPath}:${lineNo}: broken sibling variant link — ${line.trim()}`
							);
						}
					}
				}
			} finally {
				rmSync(destDir, { recursive: true, force: true });
			}
		}

		expect(violations).toEqual([]);
	}, 60_000);
});
