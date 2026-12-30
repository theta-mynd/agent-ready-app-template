import { describe, expect, it } from 'bun:test';
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { runAddCli } from './add.ts';
import { runInit } from './init.ts';
import {
	ARAT_MANIFEST_FILENAME,
	applyModuleAdd,
	detectStandardProject,
	loadModuleCatalog,
	type ModuleManifest,
	parseWithModulesArg,
	planModuleAdd,
	readAratManifest,
	resolveModuleSelection,
	STANDARD_MODULE_ANCHORS
} from './modules.ts';
import { runScaffold } from './scaffold.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');

function makeTempDir(prefix = 'arat-modules-test-'): string {
	return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function copyTemplateRepo(): string {
	const dest = makeTempDir('arat-tpl-');
	cpSync(REPO_ROOT, dest, {
		recursive: true,
		filter: (src) => {
			const rel = relative(REPO_ROOT, src).replace(/\\/g, '/');
			if (!rel) return true;
			const parts = rel.split('/');
			return !parts.some((seg) =>
				[
					'.git',
					'.worktrees',
					'node_modules',
					'.svelte-kit',
					'target',
					'build',
					'cdk.out',
					'test-reports',
					'.terraform'
				].includes(seg)
			);
		}
	});
	return dest;
}

function createFixtureModule(
	catalogDir: string,
	manifest: Partial<ModuleManifest> & { id: string },
	files: Record<string, string>
): string {
	const modDir = join(catalogDir, manifest.id);
	mkdirSync(join(modDir, 'files'), { recursive: true });
	for (const [rel, content] of Object.entries(files)) {
		const full = join(modDir, 'files', rel);
		mkdirSync(resolve(full, '..'), { recursive: true });
		writeFileSync(full, content, 'utf8');
	}
	const fullManifest: ModuleManifest = {
		schemaVersion: 1,
		id: manifest.id,
		title: manifest.title ?? `Fixture ${manifest.id}`,
		description: manifest.description ?? `Fixture module ${manifest.id}`,
		supportedVariants: ['standard'],
		supportedClouds: manifest.supportedClouds ?? ['gcp', 'aws', 'azure'],
		requires: manifest.requires ?? [],
		monthlyCost: manifest.monthlyCost ?? '$0 fixed',
		docsPath: `docs/modules/${manifest.id}.md`,
		files: manifest.files ?? [],
		patches: manifest.patches ?? [],
		postInstallCommands: manifest.postInstallCommands ?? []
	};
	writeFileSync(join(modDir, 'module.json'), `${JSON.stringify(fullManifest, null, 2)}\n`, 'utf8');
	return modDir;
}

describe('scripts/modules CLI parsing and catalog validation', () => {
	it('parses and deduplicates --with module IDs and rejects invalid values', () => {
		expect(parseWithModulesArg(undefined)).toEqual([]);
		expect(parseWithModulesArg('files,kvs,files')).toEqual(['files', 'kvs']);
		expect(parseWithModulesArg(' orchestration , files ')).toEqual(['orchestration', 'files']);
		expect(() => parseWithModulesArg('')).toThrow();
		expect(() => parseWithModulesArg('files,,kvs')).toThrow();
		expect(() => parseWithModulesArg('Files')).toThrow();
		expect(() => parseWithModulesArg('a')).toThrow();
		expect(() => parseWithModulesArg('../escape')).toThrow();
	});

	it('validates the real repository modules/ catalog', () => {
		const catalog = loadModuleCatalog(join(REPO_ROOT, 'modules'));
		expect(catalog).toBeInstanceOf(Map);
	});

	it('rejects malformed module manifests and resolves dependencies in order', () => {
		const catalogDir = makeTempDir('arat-cat-');
		try {
			createFixtureModule(
				catalogDir,
				{
					id: 'base-mod',
					supportedClouds: ['aws'],
					files: [{ source: 'docs/modules/base-mod.md', target: 'docs/modules/base-mod.md' }]
				},
				{ 'docs/modules/base-mod.md': '# Base\n' }
			);
			createFixtureModule(
				catalogDir,
				{
					id: 'top-mod',
					supportedClouds: ['aws'],
					requires: ['base-mod'],
					files: [{ source: 'docs/modules/top-mod.md', target: 'docs/modules/top-mod.md' }]
				},
				{ 'docs/modules/top-mod.md': '# Top\n' }
			);
			const catalog = loadModuleCatalog(catalogDir);
			expect(resolveModuleSelection(['top-mod'], catalog, 'aws').map((m) => m.id)).toEqual([
				'base-mod',
				'top-mod'
			]);
			expect(() => resolveModuleSelection(['top-mod'], catalog, 'gcp')).toThrow(
				'does not support cloud "gcp"'
			);
			expect(() => resolveModuleSelection(['missing'], catalog, 'aws')).toThrow(
				'Unknown optional module "missing"'
			);
		} finally {
			rmSync(catalogDir, { recursive: true, force: true });
		}
	});
});

describe('STANDARD_MODULE_ANCHORS in freshly initialized Standard projects', () => {
	for (const cloud of ['gcp', 'aws', 'azure'] as const) {
		it(`contains every required anchor in a generated ${cloud.toUpperCase()} Standard project`, () => {
			const tempRoot = copyTemplateRepo();
			try {
				runInit({
					variant: 'standard',
					cloud,
					name: `std-${cloud}`,
					dryRun: false,
					yes: true,
					rootDir: tempRoot,
					skipLockfileSync: true
				});
				expect(existsSync(join(tempRoot, 'modules'))).toBe(false);
				const manifest = readAratManifest(tempRoot);
				expect(manifest).toMatchObject({
					schemaVersion: 1,
					variant: 'standard',
					cloud,
					name: `std-${cloud}`,
					modules: []
				});

				for (const spec of STANDARD_MODULE_ANCHORS) {
					if (spec.clouds && !spec.clouds.includes(cloud)) continue;
					const relPath = spec.promotedPath ?? spec.path;
					const fullPath = join(tempRoot, relPath);
					expect(existsSync(fullPath), `${cloud}: missing file ${relPath}`).toBe(true);
					const content = readFileSync(fullPath, 'utf8');
					expect(content, `${cloud}: missing anchor "${spec.anchor}" in ${relPath}`).toContain(
						spec.anchor
					);
				}
			} finally {
				rmSync(tempRoot, { recursive: true, force: true });
			}
		}, 60_000);
	}
});

describe('optional module installation (--with, add, idempotency, fallback)', () => {
	it('installs via --with during init and removes modules/ afterwards', () => {
		const tempRoot = copyTemplateRepo();
		try {
			createFixtureModule(
				join(tempRoot, 'modules'),
				{
					id: 'sample',
					supportedClouds: ['aws'],
					files: [
						{ source: 'apps/api/src/sample.rs', target: 'apps/api/src/sample.rs' },
						{
							source: 'infra/aws/standard/lib/sample.ts',
							target: 'infra/aws/standard/lib/sample.ts'
						},
						{ source: 'docs/modules/sample.md', target: 'docs/modules/sample.md' }
					],
					patches: [
						{
							kind: 'anchor',
							target: 'apps/api/src/lib.rs',
							anchor: 'arat:module:api-mods',
							content: 'pub mod sample;'
						},
						{
							kind: 'anchor',
							target: 'infra/aws/standard/lib/config.ts',
							anchor: 'arat:module:cdk-config-fields',
							content: 'readonly sampleEnabled?: boolean;'
						}
					]
				},
				{
					'apps/api/src/sample.rs': 'pub const CRATE: &str = "agent_ready_app_api";\n',
					'infra/aws/standard/lib/sample.ts': 'export const PREFIX = "agent-ready-app";\n',
					'docs/modules/sample.md': '# Sample\n'
				}
			);

			runInit({
				variant: 'standard',
				cloud: 'aws',
				name: 'my-saas',
				withModules: ['sample'],
				dryRun: false,
				yes: true,
				rootDir: tempRoot,
				skipLockfileSync: true
			});

			expect(existsSync(join(tempRoot, 'modules'))).toBe(false);
			expect(readFileSync(join(tempRoot, 'apps/api/src/sample.rs'), 'utf8')).toContain(
				'my_saas_api'
			);
			expect(readFileSync(join(tempRoot, 'infra/lib/sample.ts'), 'utf8')).toContain('my-saas');
			expect(existsSync(join(tempRoot, 'docs/modules/sample.md'))).toBe(true);
			expect(readFileSync(join(tempRoot, 'apps/api/src/lib.rs'), 'utf8')).toContain(
				'arat:module:sample:start'
			);
			expect(readFileSync(join(tempRoot, 'infra/lib/config.ts'), 'utf8')).toContain(
				'readonly sampleEnabled?: boolean;'
			);
			expect(readAratManifest(tempRoot)?.modules).toEqual(['sample']);
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	}, 60_000);

	it('installs via scaffold --with, copies docs/modules/ and .arat.json, and skips modules/', () => {
		const templateRoot = copyTemplateRepo();
		const destDir = makeTempDir('arat-scaf-');
		try {
			createFixtureModule(
				join(templateRoot, 'modules'),
				{
					id: 'demo-mod',
					supportedClouds: ['gcp'],
					files: [{ source: 'docs/modules/demo-mod.md', target: 'docs/modules/demo-mod.md' }],
					patches: [
						{
							kind: 'anchor',
							target: 'apps/web/src/env.ts',
							anchor: 'arat:module:web-env-vars',
							ensureTrailingComma: true,
							content: 'DEMO_MOD_URL: { schema: optionalString }'
						}
					]
				},
				{ 'docs/modules/demo-mod.md': '# Demo Mod\n' }
			);

			runScaffold({
				target: 'web',
				variant: 'standard',
				cloud: 'gcp',
				name: 'demo-app',
				withModules: ['demo-mod'],
				withCi: false,
				withDocs: false,
				force: false,
				dryRun: false,
				yes: true,
				destDir,
				templateRoot
			});

			expect(existsSync(join(destDir, 'modules'))).toBe(false);
			expect(existsSync(join(destDir, 'docs/modules/demo-mod.md'))).toBe(true);
			expect(readAratManifest(destDir)?.modules).toEqual(['demo-mod']);
			expect(readFileSync(join(destDir, 'apps/web/src/env.ts'), 'utf8')).toContain(
				'INTERNAL_API_JWT_SECRET: { schema: optionalString },'
			);
		} finally {
			rmSync(templateRoot, { recursive: true, force: true });
			rmSync(destDir, { recursive: true, force: true });
		}
	}, 60_000);

	it('supports sequential installs with ensureTrailingComma, idempotent re-run, missing-anchor fallback, JSON patches, and legacy projects', async () => {
		const catalogDir = makeTempDir('arat-cat-seq-');
		const projectDir = makeTempDir('arat-proj-seq-');
		try {
			mkdirSync(join(projectDir, 'apps/api/src'), { recursive: true });
			mkdirSync(join(projectDir, 'apps/web/src'), { recursive: true });
			writeFileSync(
				join(projectDir, 'apps/api/Cargo.toml'),
				'[package]\nname = "acme-app-api"\n',
				'utf8'
			);
			writeFileSync(
				join(projectDir, 'apps/api/src/lib.rs'),
				'pub mod service;\n// no anchor here\n',
				'utf8'
			);
			writeFileSync(
				join(projectDir, 'apps/web/src/env.ts'),
				'export const variables = defineEnvVars({\n\tINTERNAL_API_JWT_SECRET: { schema: optionalString }\n\t// arat:module:web-env-vars\n});\n',
				'utf8'
			);
			writeFileSync(
				join(projectDir, 'apps/web/package.json'),
				JSON.stringify({ name: 'acme-app', dependencies: { existing: '1.0.0' } }, null, 2),
				'utf8'
			);

			const modA = createFixtureModule(
				catalogDir,
				{
					id: 'mod-a',
					files: [{ source: 'docs/modules/mod-a.md', target: 'docs/modules/mod-a.md' }],
					patches: [
						{
							kind: 'anchor',
							target: 'apps/web/src/env.ts',
							anchor: 'arat:module:web-env-vars',
							ensureTrailingComma: true,
							content: 'MOD_A_URL: { schema: optionalString }'
						},
						{
							kind: 'anchor',
							target: 'apps/api/src/lib.rs',
							anchor: 'arat:module:api-mods',
							content: 'pub mod mod_a;'
						},
						{
							kind: 'anchor',
							target: '.github/workflows/rust-api-ci.yml',
							anchor: 'arat:module:ci-api-services',
							content: 's3:\n  image: versity/versitygw'
						},
						{
							kind: 'json',
							target: 'apps/web/package.json',
							path: ['dependencies', 'mod-a-pkg'],
							value: '1.0.0'
						},
						{
							kind: 'json',
							target: 'apps/web/package.json',
							path: ['dependencies', 'existing'],
							value: '2.0.0'
						}
					],
					postInstallCommands: ['cd apps/api && cargo check']
				},
				{ 'docs/modules/mod-a.md': '# Mod A\n' }
			);
			createFixtureModule(
				catalogDir,
				{
					id: 'mod-b',
					files: [{ source: 'docs/modules/mod-b.md', target: 'docs/modules/mod-b.md' }],
					patches: [
						{
							kind: 'anchor',
							target: 'apps/web/src/env.ts',
							anchor: 'arat:module:web-env-vars',
							ensureTrailingComma: true,
							content: 'MOD_B_URL: { schema: optionalString }'
						}
					]
				},
				{ 'docs/modules/mod-b.md': '# Mod B\n' }
			);

			// Legacy project (no .arat.json) is auto-detected.
			const project = detectStandardProject(projectDir);
			expect(project.hasManifest).toBe(false);
			expect(project.name).toBe('acme-app');

			const catalog = loadModuleCatalog(catalogDir);
			const planA1 = planModuleAdd({
				module: catalog.get('mod-a')!,
				moduleDir: modA,
				projectRoot: projectDir,
				project
			});
			const resA1 = applyModuleAdd(planA1);
			expect(resA1.created).toEqual(['docs/modules/mod-a.md']);
			expect(resA1.skippedOptional).toHaveLength(1);
			// Missing anchor in lib.rs and conflicting JSON key in package.json must both be manual.
			expect(resA1.manualEdits).toHaveLength(2);
			expect(resA1.manualEdits.map((e) => e.target).sort()).toEqual([
				'apps/api/src/lib.rs',
				'apps/web/package.json'
			]);
			// lib.rs must remain untouched (no guessing).
			expect(readFileSync(join(projectDir, 'apps/api/src/lib.rs'), 'utf8')).toBe(
				'pub mod service;\n// no anchor here\n'
			);
			// Existing JSON key must not be overwritten.
			const pkgAfterA = JSON.parse(
				readFileSync(join(projectDir, 'apps/web/package.json'), 'utf8')
			) as { dependencies: Record<string, string> };
			expect(pkgAfterA.dependencies.existing).toBe('1.0.0');
			expect(pkgAfterA.dependencies['mod-a-pkg']).toBe('1.0.0');

			// Re-running mod-a must be idempotent for every applied change.
			const afterAEnv = readFileSync(join(projectDir, 'apps/web/src/env.ts'), 'utf8');
			const resA2 = applyModuleAdd(
				planModuleAdd({
					module: catalog.get('mod-a')!,
					moduleDir: modA,
					projectRoot: projectDir,
					project
				})
			);
			expect(resA2.created).toEqual([]);
			expect(resA2.patched).toEqual([]);
			expect(readFileSync(join(projectDir, 'apps/web/src/env.ts'), 'utf8')).toBe(afterAEnv);

			// Installing mod-b via CLI cleanly returns exit 0 and adds trailing comma after mod-a end marker?
			// Note: mod-a's block ends with a comment, so ensureTrailingComma must walk up to MOD_A_URL!
			const exitB = await runAddCli(
				['mod-b', '--dir', projectDir, '--catalog', catalogDir, '--yes'],
				REPO_ROOT
			);
			expect(exitB).toBe(0);
			const envAfterB = readFileSync(join(projectDir, 'apps/web/src/env.ts'), 'utf8');
			expect(envAfterB).toContain('MOD_A_URL: { schema: optionalString },');
			expect(envAfterB).toContain('MOD_B_URL: { schema: optionalString }');

			// CLI returns exit 2 when manual edits remain on mod-a.
			const exitA = await runAddCli(
				['mod-a', '--dir', projectDir, '--catalog', catalogDir, '--yes'],
				REPO_ROOT
			);
			expect(exitA).toBe(2);

			// Dry-run does not modify anything.
			expect(existsSync(join(projectDir, ARAT_MANIFEST_FILENAME))).toBe(false);
		} finally {
			rmSync(catalogDir, { recursive: true, force: true });
			rmSync(projectDir, { recursive: true, force: true });
		}
	});
});
