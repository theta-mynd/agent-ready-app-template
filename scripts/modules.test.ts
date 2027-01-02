import { describe, expect, it } from 'bun:test';
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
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

/** Write the smallest tree that `add` accepts as a promoted Standard project on `cloud`. */
function writeMinimalProject(root: string, files: Record<string, string> = {}, cloud = 'aws'): void {
	const infra = { aws: 'infra/lib/app.ts', azure: 'infra/main.bicep', gcp: 'infra/cloud_sql.tf' };
	const all: Record<string, string> = {
		'apps/api/Cargo.toml': '[package]\nname = "acme-app-api"\n',
		'apps/api/server/Cargo.toml': '',
		'apps/api/test-support/Cargo.toml': '',
		'apps/web/src/lib/server/standard/index.ts': '',
		[infra[cloud as keyof typeof infra]]: '',
		...files
	};
	for (const [rel, content] of Object.entries(all)) {
		mkdirSync(resolve(join(root, rel), '..'), { recursive: true });
		writeFileSync(join(root, rel), content, 'utf8');
	}
}

function docsOnly(id: string) {
	return {
		files: [{ source: `docs/modules/${id}.md`, target: `docs/modules/${id}.md` }],
		contents: { [`docs/modules/${id}.md`]: `# ${id}\n` }
	};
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
				// modules/ is gone, so `bun run add` has to take the catalog from the template repository.
				expect(
					JSON.parse(readFileSync(join(tempRoot, 'package.json'), 'utf8')).scripts.add
				).toBe('bunx github:theta-mynd/agent-ready-app-template add');
				expect(readFileSync(join(tempRoot, 'AGENTS.md'), 'utf8')).toContain(
					'agent-ready-app-template add <module>'
				);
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
			writeMinimalProject(projectDir, {
				'apps/api/src/lib.rs': 'pub mod service;\n// no anchor here\n',
				'apps/web/src/env.ts':
					'export const variables = defineEnvVars({\n\tINTERNAL_API_JWT_SECRET: { schema: optionalString }\n\t// arat:module:web-env-vars\n});\n',
				'apps/web/package.json': JSON.stringify(
					{ name: 'acme-app', dependencies: { existing: '1.0.0' } },
					null,
					2
				)
			});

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
			expect(project.cloud).toBe('aws');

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

			// mod-a's block ends with a comment, so ensureTrailingComma has to walk up to MOD_A_URL.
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

			// `add` does not create a manifest in a project that has none.
			expect(existsSync(join(projectDir, ARAT_MANIFEST_FILENAME))).toBe(false);
		} finally {
			rmSync(catalogDir, { recursive: true, force: true });
			rmSync(projectDir, { recursive: true, force: true });
		}
	});

	it('applies every patch of a module and keeps the changes of modules added in the same run', async () => {
		const catalogDir = makeTempDir('arat-cat-multi-');
		const projectDir = makeTempDir('arat-proj-multi-');
		const libRs =
			'pub mod service;\n// arat:module:api-mods\n\npub struct AppState {\n    // arat:module:api-state-fields\n}\n';
		const appTs =
			"import { ServiceStack } from './service-stack.ts';\n// arat:module:cdk-app-imports\n";
		try {
			writeMinimalProject(projectDir, { 'apps/api/src/lib.rs': libRs, 'infra/lib/app.ts': appTs });
			for (const id of ['mod-a', 'mod-b']) {
				const snake = id.replace('-', '_');
				createFixtureModule(
					catalogDir,
					{
						id,
						files: docsOnly(id).files,
						patches: [
							{
								kind: 'anchor',
								target: 'apps/api/src/lib.rs',
								anchor: 'arat:module:api-mods',
								content: `pub mod ${snake};`
							},
							{
								kind: 'anchor',
								target: 'apps/api/src/lib.rs',
								anchor: 'arat:module:api-state-fields',
								content: `pub ${snake}: ${snake}::Store,`
							},
							{
								kind: 'anchor',
								target: 'infra/aws/standard/lib/app.ts',
								anchor: 'arat:module:cdk-app-imports',
								content: `import { X } from './${id}-stack.ts';`
							}
						]
					},
					docsOnly(id).contents
				);
			}
			const args = ['mod-a,mod-b', '--dir', projectDir, '--catalog', catalogDir];

			expect(await runAddCli([...args, '--dry-run'], REPO_ROOT)).toBe(0);
			expect(readFileSync(join(projectDir, 'apps/api/src/lib.rs'), 'utf8')).toBe(libRs);
			expect(existsSync(join(projectDir, 'docs'))).toBe(false);

			expect(await runAddCli([...args, '--yes'], REPO_ROOT)).toBe(0);
			const patched = readFileSync(join(projectDir, 'apps/api/src/lib.rs'), 'utf8');
			expect(patched).toBe(
				[
					'pub mod service;',
					'// arat:module:mod-a:start api-mods',
					'pub mod mod_a;',
					'// arat:module:mod-a:end api-mods',
					'// arat:module:mod-b:start api-mods',
					'pub mod mod_b;',
					'// arat:module:mod-b:end api-mods',
					'// arat:module:api-mods',
					'',
					'pub struct AppState {',
					'    // arat:module:mod-a:start api-state-fields',
					'    pub mod_a: mod_a::Store,',
					'    // arat:module:mod-a:end api-state-fields',
					'    // arat:module:mod-b:start api-state-fields',
					'    pub mod_b: mod_b::Store,',
					'    // arat:module:mod-b:end api-state-fields',
					'    // arat:module:api-state-fields',
					'}',
					''
				].join('\n')
			);
			// The blank line keeps Biome from sorting the import into the imports above the marker.
			expect(readFileSync(join(projectDir, 'infra/lib/app.ts'), 'utf8')).toContain(
				"// arat:module:mod-a:start cdk-app-imports\n\nimport { X } from './mod-a-stack.ts';\n// arat:module:mod-a:end"
			);

			expect(await runAddCli([...args, '--yes'], REPO_ROOT)).toBe(0);
			expect(readFileSync(join(projectDir, 'apps/api/src/lib.rs'), 'utf8')).toBe(patched);
		} finally {
			rmSync(catalogDir, { recursive: true, force: true });
			rmSync(projectDir, { recursive: true, force: true });
		}
	});

	it('leaves an installed dependency alone, also with --force', async () => {
		const catalogDir = makeTempDir('arat-cat-dep-');
		const projectDir = makeTempDir('arat-proj-dep-');
		try {
			writeMinimalProject(projectDir, {
				[ARAT_MANIFEST_FILENAME]: JSON.stringify({
					schemaVersion: 1,
					templateVersion: '0.0.0',
					variant: 'standard',
					cloud: 'aws',
					modules: ['base-mod']
				}),
				'docs/modules/base-mod.md': '# Edited by the project\n'
			});
			createFixtureModule(
				catalogDir,
				{ id: 'base-mod', files: docsOnly('base-mod').files },
				docsOnly('base-mod').contents
			);
			createFixtureModule(
				catalogDir,
				{ id: 'top-mod', requires: ['base-mod'], files: docsOnly('top-mod').files },
				docsOnly('top-mod').contents
			);
			expect(
				await runAddCli(
					['top-mod', '--dir', projectDir, '--catalog', catalogDir, '--yes', '--force'],
					REPO_ROOT
				)
			).toBe(0);
			expect(readFileSync(join(projectDir, 'docs/modules/base-mod.md'), 'utf8')).toBe(
				'# Edited by the project\n'
			);
			expect(readAratManifest(projectDir)?.modules).toEqual(['base-mod', 'top-mod']);
		} finally {
			rmSync(catalogDir, { recursive: true, force: true });
			rmSync(projectDir, { recursive: true, force: true });
		}
	});

	it('changes only the added key of a JSON file, with LF and CRLF line endings', async () => {
		const catalogDir = makeTempDir('arat-cat-json-');
		try {
			createFixtureModule(
				catalogDir,
				{
					id: 'mod-json',
					files: docsOnly('mod-json').files,
					patches: [
						{
							kind: 'json',
							target: 'infra/aws/standard/cdk.json',
							path: ['context', 'added'],
							value: true
						}
					]
				},
				docsOnly('mod-json').contents
			);
			for (const eol of ['\n', '\r\n']) {
				const projectDir = makeTempDir('arat-proj-json-');
				try {
					const lines = [
						'{',
						'  "watch": {',
						'    "include": ["bin/**", "lib/**"]',
						'  },',
						'  "context": {',
						'    "partitions": ["aws", "aws-cn"]'
					];
					writeMinimalProject(projectDir, {
						'infra/cdk.json': [...lines, '  }', '}', ''].join(eol)
					});
					await runAddCli(
						['mod-json', '--dir', projectDir, '--catalog', catalogDir, '--yes'],
						REPO_ROOT
					);
					expect(readFileSync(join(projectDir, 'infra/cdk.json'), 'utf8')).toBe(
						[...lines.slice(0, -1), `${lines.at(-1)},`, '    "added": true', '  }', '}', ''].join(eol)
					);
				} finally {
					rmSync(projectDir, { recursive: true, force: true });
				}
			}
		} finally {
			rmSync(catalogDir, { recursive: true, force: true });
		}
	});

	it('accepts only Standard projects and never guesses the cloud', () => {
		const projectDir = makeTempDir('arat-proj-detect-');
		try {
			writeMinimalProject(projectDir, {}, 'azure');
			expect(detectStandardProject(projectDir)).toMatchObject({
				cloud: 'azure',
				infraLayout: 'promoted'
			});
			rmSync(join(projectDir, 'infra'), { recursive: true, force: true });
			expect(() => detectStandardProject(projectDir)).toThrow('Pass --cloud=');
			expect(detectStandardProject(projectDir, { cloud: 'gcp' }).cloud).toBe('gcp');
			// Light with --keep-api: apps/api/ exists, the Standard BFF does not.
			rmSync(join(projectDir, 'apps/web/src/lib/server/standard'), { recursive: true, force: true });
			expect(() => detectStandardProject(projectDir, { cloud: 'gcp' })).toThrow(
				'require a Standard project'
			);
			// This repository before `bun run init` has the infrastructure of every cloud.
			expect(() => detectStandardProject(REPO_ROOT)).toThrow('Run "bun run init" first');
		} finally {
			rmSync(projectDir, { recursive: true, force: true });
		}
	});

	it('writes nothing into a project whose API is still a single crate', async () => {
		const projectDir = makeTempDir('arat-proj-single-crate-');
		try {
			writeMinimalProject(projectDir);
			for (const dir of ['server', 'test-support']) {
				rmSync(join(projectDir, 'apps/api', dir), { recursive: true });
			}
			const before = readdirSync(projectDir, { recursive: true });
			await expect(
				runAddCli(['files', '--dir', projectDir, '--yes'], REPO_ROOT)
			).rejects.toThrow('#v0.12.2 add <module>');
			expect(readdirSync(projectDir, { recursive: true })).toEqual(before);
		} finally {
			rmSync(projectDir, { recursive: true, force: true });
		}
	});

	it('rejects a manifest that uses an anchor twice or an invalid anchor', () => {
		const patch = { kind: 'anchor' as const, target: 'apps/api/src/lib.rs', content: 'x' };
		for (const [anchors, message] of [
			[['arat:module:api-mods', 'arat:module:api-mods'], 'repeats anchor'],
			[['api-mods'], 'anchor must match']
		] as const) {
			const catalogDir = makeTempDir('arat-cat-anchor-');
			try {
				createFixtureModule(
					catalogDir,
					{
						id: 'mod-x',
						files: docsOnly('mod-x').files,
						patches: anchors.map((anchor) => ({ ...patch, anchor }))
					},
					docsOnly('mod-x').contents
				);
				expect(() => loadModuleCatalog(catalogDir)).toThrow(message);
			} finally {
				rmSync(catalogDir, { recursive: true, force: true });
			}
		}
	});

	it('places ensureTrailingComma before inline comments and skips comment-only lines', () => {
		const catalogDir = makeTempDir('arat-cat-comma-');
		const projectDir = makeTempDir('arat-proj-comma-');
		try {
			mkdirSync(join(projectDir, 'apps/web/src'), { recursive: true });
			mkdirSync(join(projectDir, 'apps/api/src'), { recursive: true });
			writeFileSync(
				join(projectDir, 'apps/web/src/env.ts'),
				[
					'export const a = {',
					'\tFOO: "bar" // inline note',
					'\t/* standalone block note */',
					'\t// arat:module:web-env-vars',
					'};',
					'export const b = {',
					'\tURL: "https://example.com" // url comment',
					'\t// arat:module:web-csp-origins',
					'};',
					'export const c = {',
					'\tALREADY: "ok", // keep single comma',
					'\t// arat:module:web-api-clients',
					'};',
					'export const d = {',
					'\tBLOCK: 1 /* trailing block */',
					'\t// arat:module:web-api-client-imports',
					'};'
				].join('\n'),
				'utf8'
			);
			writeFileSync(
				join(projectDir, 'apps/web/src/hash.py'),
				['items = {', '\t"KEY": "val" # hash note', '\t# arat:module:compose-services', '}'].join(
					'\n'
				),
				'utf8'
			);

			const modDir = createFixtureModule(
				catalogDir,
				{
					id: 'comma-mod',
					files: docsOnly('comma-mod').files,
					patches: [
						{
							kind: 'anchor',
							target: 'apps/web/src/env.ts',
							anchor: 'arat:module:web-env-vars',
							ensureTrailingComma: true,
							content: 'NEXT_A: "1"'
						},
						{
							kind: 'anchor',
							target: 'apps/web/src/env.ts',
							anchor: 'arat:module:web-csp-origins',
							ensureTrailingComma: true,
							content: 'NEXT_B: "2"'
						},
						{
							kind: 'anchor',
							target: 'apps/web/src/env.ts',
							anchor: 'arat:module:web-api-clients',
							ensureTrailingComma: true,
							content: 'NEXT_C: "3"'
						},
						{
							kind: 'anchor',
							target: 'apps/web/src/env.ts',
							anchor: 'arat:module:web-api-client-imports',
							ensureTrailingComma: true,
							content: 'NEXT_D: "4"'
						},
						{
							kind: 'anchor',
							target: 'apps/web/src/hash.py',
							anchor: 'arat:module:compose-services',
							commentStyle: '#',
							ensureTrailingComma: true,
							content: '"NEXT": "2"'
						}
					]
				},
				docsOnly('comma-mod').contents
			);

			const res = applyModuleAdd(
				planModuleAdd({
					module: loadModuleCatalog(catalogDir).get('comma-mod')!,
					moduleDir: modDir,
					projectRoot: projectDir,
					project: {
						variant: 'standard',
						cloud: 'gcp',
						infraLayout: 'promoted',
						hasManifest: true,
						installedModules: []
					}
				})
			);
			expect(res.manualEdits).toEqual([]);
			const envOut = readFileSync(join(projectDir, 'apps/web/src/env.ts'), 'utf8');
			expect(envOut).toContain('\tFOO: "bar", // inline note');
			expect(envOut).toContain('\t/* standalone block note */\n');
			expect(envOut).toContain('\tURL: "https://example.com", // url comment');
			expect(envOut).toContain('\tALREADY: "ok", // keep single comma');
			expect(envOut).not.toContain('ALREADY: "ok",,');
			expect(envOut).toContain('\tBLOCK: 1, /* trailing block */');
			const hashOut = readFileSync(join(projectDir, 'apps/web/src/hash.py'), 'utf8');
			expect(hashOut).toContain('\t"KEY": "val", # hash note');
		} finally {
			rmSync(catalogDir, { recursive: true, force: true });
			rmSync(projectDir, { recursive: true, force: true });
		}
	});

	it('preserves installed module anchor blocks and .arat.json modules when init is re-run', () => {
		const tempRoot = copyTemplateRepo();
		const externalCatalog = makeTempDir('arat-cat-rerun-');
		try {
			const modDir = createFixtureModule(
				externalCatalog,
				{
					id: 'keep-mod',
					supportedClouds: ['aws'],
					files: docsOnly('keep-mod').files,
					patches: [
						{
							kind: 'anchor',
							target: 'compose.yaml',
							anchor: 'arat:module:compose-services',
							content: 'keep-svc:\n  image: alpine:latest'
						},
						{
							kind: 'anchor',
							target: 'apps/web/.env.example',
							anchor: 'arat:module:web-env',
							content: 'KEEP_MOD_ENABLED=true'
						},
						{
							kind: 'anchor',
							target: '.github/workflows/aws-cdk-ci.yml',
							anchor: 'arat:module:ci-cdk-steps',
							content: '- name: Keep mod check\n  run: echo ok'
						}
					]
				},
				docsOnly('keep-mod').contents
			);

			// First init creates the AWS Standard project and removes modules/.
			runInit({
				variant: 'standard',
				cloud: 'aws',
				name: 'rerun-app',
				dryRun: false,
				yes: true,
				rootDir: tempRoot,
				skipLockfileSync: true
			});

			const mod = loadModuleCatalog(externalCatalog).get('keep-mod')!;
			const project = detectStandardProject(tempRoot);
			const installRes = applyModuleAdd(
				planModuleAdd({
					module: mod,
					moduleDir: modDir,
					projectRoot: tempRoot,
					project
				})
			);
			expect(installRes.manualEdits).toEqual([]);
			const manifestPath = join(tempRoot, ARAT_MANIFEST_FILENAME);
			const manifestBefore = readAratManifest(tempRoot)!;
			writeFileSync(
				manifestPath,
				`${JSON.stringify({ ...manifestBefore, modules: ['keep-mod'] }, null, 2)}\n`,
				'utf8'
			);

			// Re-run init on the already-initialized project.
			runInit({
				variant: 'standard',
				cloud: 'aws',
				name: 'rerun-app',
				dryRun: false,
				yes: true,
				rootDir: tempRoot,
				skipLockfileSync: true
			});

			expect(readFileSync(join(tempRoot, 'compose.yaml'), 'utf8')).toContain(
				'arat:module:keep-mod:start compose-services'
			);
			expect(readFileSync(join(tempRoot, 'apps/web/.env.example'), 'utf8')).toContain(
				'KEEP_MOD_ENABLED=true'
			);
			expect(readFileSync(join(tempRoot, '.github/workflows/aws-cdk-ci.yml'), 'utf8')).toContain(
				'- name: Keep mod check'
			);
			expect(readAratManifest(tempRoot)?.modules).toEqual(['keep-mod']);

			// Re-running plan/apply reports zero new patches or creations.
			const rerunRes = applyModuleAdd(
				planModuleAdd({
					module: mod,
					moduleDir: modDir,
					projectRoot: tempRoot,
					project: detectStandardProject(tempRoot)
				})
			);
			expect(rerunRes.created).toEqual([]);
			expect(rerunRes.patched).toEqual([]);
			expect(rerunRes.manualEdits).toEqual([]);
			expect(rerunRes.alreadyApplied.length).toBeGreaterThanOrEqual(4);
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
			rmSync(externalCatalog, { recursive: true, force: true });
		}
	}, 60_000);
});

describe('real modules/ catalog end-to-end installation', () => {
	const catalogDir = join(REPO_ROOT, 'modules');
	const catalog = loadModuleCatalog(catalogDir);

	for (const [id, manifest] of catalog) {
		it(`installs real module "${id}" via --with, post-scaffold add, idempotent re-run, and manual fallback`, async () => {
			const cloud = manifest.supportedClouds[0];
			const withRoot = copyTemplateRepo();
			const addRoot = copyTemplateRepo();
			const fallbackRoot = copyTemplateRepo();
			try {
				// 1. Install via --with during init.
				runInit({
					variant: 'standard',
					cloud,
					name: 'real-mod-app',
					withModules: [id],
					dryRun: false,
					yes: true,
					rootDir: withRoot,
					skipLockfileSync: true
				});
				expect(existsSync(join(withRoot, 'modules'))).toBe(false);
				expect(readAratManifest(withRoot)?.modules).toEqual([id]);
				expect(existsSync(join(withRoot, manifest.docsPath))).toBe(true);

				// 2. Install via post-scaffold add and verify idempotent re-run.
				runInit({
					variant: 'standard',
					cloud,
					name: 'real-mod-app',
					dryRun: false,
					yes: true,
					rootDir: addRoot,
					skipLockfileSync: true
				});
				const firstExit = await runAddCli(
					[id, '--dir', addRoot, '--catalog', catalogDir, '--yes'],
					REPO_ROOT
				);
				expect(firstExit).toBe(0);
				expect(readAratManifest(addRoot)?.modules).toEqual([id]);

				const secondRes = applyModuleAdd(
					planModuleAdd({
						module: manifest,
						moduleDir: join(catalogDir, id),
						projectRoot: addRoot,
						project: detectStandardProject(addRoot)
					})
				);
				expect(secondRes.created).toEqual([]);
				expect(secondRes.patched).toEqual([]);
				expect(secondRes.conflicts).toEqual([]);
				expect(secondRes.manualEdits).toEqual([]);

				// 3. Remove one anchor (if any) and verify non-guessing manual fallback exit code 2.
				const firstAnchor = manifest.patches.find((p) => p.kind === 'anchor');
				if (firstAnchor) {
					runInit({
						variant: 'standard',
						cloud,
						name: 'real-mod-app',
						dryRun: false,
						yes: true,
						rootDir: fallbackRoot,
						skipLockfileSync: true
					});
					const targetPath = join(fallbackRoot, firstAnchor.target);
					const stripped = readFileSync(targetPath, 'utf8')
						.split(/\r?\n/)
						.filter((line) => !line.includes(firstAnchor.anchor))
						.join('\n');
					writeFileSync(targetPath, stripped, 'utf8');
					const fallbackExit = await runAddCli(
						[id, '--dir', fallbackRoot, '--catalog', catalogDir, '--yes'],
						REPO_ROOT
					);
					expect(fallbackExit).toBe(2);
				}
			} finally {
				rmSync(withRoot, { recursive: true, force: true });
				rmSync(addRoot, { recursive: true, force: true });
				rmSync(fallbackRoot, { recursive: true, force: true });
			}
		}, 90_000);
	}

	it('deduplicates exact TOML keys in the same table and reports conflicts without guessing', async () => {
		const catalogDir = makeTempDir('arat-cat-toml-');
		const projectDir = makeTempDir('arat-proj-toml-');
		const cargoInitial = [
			'[dependencies]',
			'shared-exact = "1"',
			'shared-conflict = "1"',
			'# arat:module:api-dependencies',
			'',
			'[dev-dependencies]',
			'# arat:module:api-dev-dependencies',
			''
		].join('\n');
		try {
			writeMinimalProject(projectDir, { 'apps/api/Cargo.toml': cargoInitial });
			createFixtureModule(
				catalogDir,
				{
					id: 'toml-ok',
					files: docsOnly('toml-ok').files,
					patches: [
						{
							kind: 'anchor',
							target: 'apps/api/Cargo.toml',
							anchor: 'arat:module:api-dependencies',
							dedupeTomlKeys: true,
							content: 'shared-exact = "1"\nunique-dep = "2"'
						},
						{
							kind: 'anchor',
							target: 'apps/api/Cargo.toml',
							anchor: 'arat:module:api-dev-dependencies',
							dedupeTomlKeys: true,
							content: 'shared-exact = "1"'
						}
					]
				},
				docsOnly('toml-ok').contents
			);
			createFixtureModule(
				catalogDir,
				{
					id: 'toml-conflict',
					files: docsOnly('toml-conflict').files,
					patches: [
						{
							kind: 'anchor',
							target: 'apps/api/Cargo.toml',
							anchor: 'arat:module:api-dependencies',
							dedupeTomlKeys: true,
							content: 'shared-conflict = "2"\nshould-not-write = "1"'
						}
					]
				},
				docsOnly('toml-conflict').contents
			);

			expect(
				await runAddCli(['toml-ok', '--dir', projectDir, '--catalog', catalogDir, '--yes'], REPO_ROOT)
			).toBe(0);
			const afterOk = readFileSync(join(projectDir, 'apps/api/Cargo.toml'), 'utf8');
			expect(afterOk.match(/^shared-exact = "1"$/gm)?.length).toBe(2); // once in [dependencies], once in [dev-dependencies]
			expect(afterOk).toContain('unique-dep = "2"');

			// Re-run is idempotent.
			expect(
				await runAddCli(['toml-ok', '--dir', projectDir, '--catalog', catalogDir, '--yes'], REPO_ROOT)
			).toBe(0);
			expect(readFileSync(join(projectDir, 'apps/api/Cargo.toml'), 'utf8')).toBe(afterOk);

			// Conflicting value leaves Cargo.toml untouched and exits with code 2.
			expect(
				await runAddCli(
					['toml-conflict', '--dir', projectDir, '--catalog', catalogDir, '--yes'],
					REPO_ROOT
				)
			).toBe(2);
			expect(readFileSync(join(projectDir, 'apps/api/Cargo.toml'), 'utf8')).toBe(afterOk);
		} finally {
			rmSync(catalogDir, { recursive: true, force: true });
			rmSync(projectDir, { recursive: true, force: true });
		}
	});

	it('asks for a manual edit when an older project has chrono without the serde feature that kvs needs', () => {
		const cargo = readFileSync(join(REPO_ROOT, 'apps/api/Cargo.toml'), 'utf8');
		const cargoWithoutSerde = cargo.replace(/^(chrono = .*)"serde", /m, '$1');
		expect(cargoWithoutSerde).not.toBe(cargo);
		const catalogDir = join(REPO_ROOT, 'modules');
		const planCargoPatches = (content: string) => {
			const projectDir = makeTempDir();
			try {
				writeMinimalProject(projectDir, { 'apps/api/Cargo.toml': content });
				return planModuleAdd({
					module: loadModuleCatalog(catalogDir).get('kvs')!,
					moduleDir: join(catalogDir, 'kvs'),
					projectRoot: projectDir,
					project: detectStandardProject(projectDir)
				}).patches.filter((patch) => patch.targetRelPath === 'apps/api/Cargo.toml');
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		};

		const [current, ...otherCurrent] = planCargoPatches(cargo);
		expect(otherCurrent.filter((patch) => patch.kind !== 'patch')).toEqual([]);
		expect(current.kind).toBe('patch');
		expect(current.nextContent?.match(/^chrono\s*=/gm)?.length).toBe(1);

		const [older] = planCargoPatches(cargoWithoutSerde);
		expect(older.kind).toBe('manual');
		expect(older.manual?.reason).toContain('Key "chrono" already exists');
		expect(older.manual?.snippet).toContain('"serde"');
	});

	it('installs orchestration, files, kvs, and cache together on AWS Standard (both orders) without duplicate Cargo keys', () => {
		for (const order of [
			['orchestration', 'files', 'kvs', 'cache'],
			['cache', 'kvs', 'files']
		]) {
			const combinedRoot = copyTemplateRepo();
			try {
				runInit({
					variant: 'standard',
					cloud: 'aws',
					name: 'combined-app',
					withModules: order,
					dryRun: false,
					yes: true,
					rootDir: combinedRoot,
					skipLockfileSync: true
				});
				expect(existsSync(join(combinedRoot, 'modules'))).toBe(false);
				expect(readAratManifest(combinedRoot)?.modules).toEqual(order);
				for (const id of order) {
					expect(existsSync(join(combinedRoot, `docs/modules/${id}.md`))).toBe(true);
				}
				const cargo = readFileSync(join(combinedRoot, 'apps/api/Cargo.toml'), 'utf8');
				expect(cargo.match(/^aws-config\s*=/gm)?.length).toBe(1);
				expect(cargo.match(/^aws-smithy-http-client\s*=/gm)?.length).toBe(1);
				expect(cargo.match(/^aws-smithy-types\s*=/gm)?.length).toBe(1);
				expect(cargo).toContain('aws-sdk-s3');
				expect(cargo).toContain('aws-sdk-dynamodb');
				expect(cargo).toContain('redis =');
				expect(cargo).toContain('aws-sigv4 =');
				// The API compiles only the directories that its build script lists.
				const buildRs = readFileSync(join(combinedRoot, 'apps/api/build.rs'), 'utf8');
				for (const entry of readdirSync(join(combinedRoot, 'proto'), { withFileTypes: true })) {
					if (entry.isDirectory()) expect(buildRs).toContain(`"${entry.name}",`);
				}
				const libRs = readFileSync(join(combinedRoot, 'apps/api/src/lib.rs'), 'utf8');
				expect(libRs.includes('pub workflows:')).toBe(order.includes('orchestration'));
				const networkStack = readFileSync(
					join(combinedRoot, 'infra/lib/network-stack.ts'),
					'utf8'
				);
				expect(networkStack).toContain('GatewayVpcEndpointAwsService.DYNAMODB');
				const serviceStack = readFileSync(
					join(combinedRoot, 'infra/lib/service-stack.ts'),
					'utf8'
				);
				expect(serviceStack).toContain('FilesBucket');
				expect(serviceStack).toContain('KvsTable');
				expect(serviceStack).toContain('ValkeyCache');
			} finally {
				rmSync(combinedRoot, { recursive: true, force: true });
			}
		}
	}, 90_000);
});
