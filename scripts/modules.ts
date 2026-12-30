import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export type ModuleCloudProvider = 'gcp' | 'aws' | 'azure';

export const ARAT_MANIFEST_FILENAME = '.arat.json';
export const MODULE_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
const VALID_CLOUDS: readonly ModuleCloudProvider[] = ['gcp', 'aws', 'azure'];

export interface AratProjectManifest {
	schemaVersion: 1;
	templateVersion: string;
	variant: 'standard';
	cloud: ModuleCloudProvider;
	name?: string;
	modules: string[];
}

export interface ModuleFileEntry {
	/** Relative path under `modules/<id>/files/`. */
	source: string;
	/** Target path relative to project root (template layout; `infra/<cloud>/standard/` is promoted to `infra/` when needed). */
	target: string;
	/** Set true for files that should be skipped if an optional path is absent (rare). */
	skipIfMissing?: boolean;
}

export interface ModuleAnchorPatch {
	kind: 'anchor';
	/** Target path relative to project root (template layout; `infra/<cloud>/standard/` is promoted to `infra/` when needed). */
	target: string;
	/** Exact anchor token line substring to insert immediately before (e.g. `arat:module:api-mods`). */
	anchor: string;
	/** Snippet lines inserted between `arat:module:<id>:start` and `arat:module:<id>:end`. */
	content: string;
	/** Override comment prefix derived from file extension (`//` or `#`). */
	commentStyle?: '//' | '#';
	/** Append a trailing comma to the preceding code line when missing (for `trailingComma: "none"` objects/arrays). */
	ensureTrailingComma?: boolean;
	/** Skip without counting as a manual edit when the target file does not exist (defaults true for `.github/workflows/*`). */
	skipIfMissing?: boolean;
	/** Optional short description shown in dry-run and manual instructions. */
	description?: string;
}

export interface ModuleJsonPatch {
	kind: 'json';
	/** Target JSON file relative to project root. */
	target: string;
	/** JSON key path (e.g. `["dependencies", "foo"]`). */
	path: string[];
	/** Value to set if absent. Existing equal value is a no-op; different value is reported as a manual conflict. */
	value: unknown;
	skipIfMissing?: boolean;
	description?: string;
}

export type ModulePatch = ModuleAnchorPatch | ModuleJsonPatch;

export interface ModuleManifest {
	schemaVersion: 1;
	id: string;
	title: string;
	description: string;
	supportedVariants: ['standard'];
	supportedClouds: ModuleCloudProvider[];
	requires: string[];
	monthlyCost: string;
	docsPath: string;
	files: ModuleFileEntry[];
	patches: ModulePatch[];
	postInstallCommands: string[];
}

export interface DetectedProject {
	variant: 'standard';
	cloud: ModuleCloudProvider;
	name?: string;
	infraLayout: 'promoted' | 'template';
	hasManifest: boolean;
	installedModules: string[];
}

export interface StandardModuleAnchorSpec {
	/** Template path (or promoted path in a derived project when `promotedPath` is set). */
	path: string;
	promotedPath?: string;
	anchor: string;
	clouds?: readonly ModuleCloudProvider[];
}

/**
 * Canonical inventory of anchors expected in a freshly initialized Standard project.
 * `scripts/modules.test.ts` checks every entry against generated GCP, AWS, and Azure Standard projects.
 */
export const STANDARD_MODULE_ANCHORS: readonly StandardModuleAnchorSpec[] = [
	{ path: 'apps/api/Cargo.toml', anchor: 'arat:module:api-dependencies' },
	{ path: 'apps/api/Cargo.toml', anchor: 'arat:module:api-dev-dependencies' },
	{ path: 'apps/api/src/lib.rs', anchor: 'arat:module:api-mods' },
	{ path: 'apps/api/src/lib.rs', anchor: 'arat:module:api-state-fields' },
	{ path: 'apps/api/src/lib.rs', anchor: 'arat:module:api-rpc-routes' },
	{ path: 'apps/api/src/config.rs', anchor: 'arat:module:api-config-fields' },
	{ path: 'apps/api/src/config.rs', anchor: 'arat:module:api-config-parse' },
	{ path: 'apps/api/src/config.rs', anchor: 'arat:module:api-config-init' },
	{ path: 'apps/api/src/main.rs', anchor: 'arat:module:api-server-setup' },
	{ path: 'apps/api/src/main.rs', anchor: 'arat:module:api-state-init' },
	{ path: 'apps/api/src/main.rs', anchor: 'arat:module:api-background-tasks' },
	{ path: 'apps/api/tests/common/mod.rs', anchor: 'arat:module:api-test-setup' },
	{ path: 'apps/api/tests/common/mod.rs', anchor: 'arat:module:api-test-state-init' },
	{ path: 'apps/api/.env.example', anchor: 'arat:module:api-env' },
	{ path: 'apps/web/src/env.ts', anchor: 'arat:module:web-env-vars' },
	{
		path: 'apps/web/src/lib/server/standard/api-client.ts',
		anchor: 'arat:module:web-api-client-imports'
	},
	{
		path: 'apps/web/src/lib/server/standard/api-client.ts',
		anchor: 'arat:module:web-api-clients'
	},
	{ path: 'apps/web/src/lib/server/security-headers.ts', anchor: 'arat:module:web-csp-origins' },
	{ path: 'apps/web/.env.example', anchor: 'arat:module:web-env' },
	{ path: 'compose.yaml', anchor: 'arat:module:compose-wslc' },
	{ path: 'compose.yaml', anchor: 'arat:module:compose-services' },
	{ path: 'compose.yaml', anchor: 'arat:module:compose-volumes' },
	{ path: '.github/workflows/rust-api-ci.yml', anchor: 'arat:module:ci-api-services' },
	{ path: '.github/workflows/rust-api-ci.yml', anchor: 'arat:module:ci-api-test-env' },
	{ path: '.github/workflows/web-app-ci.yml', anchor: 'arat:module:ci-e2e-services' },
	{ path: '.github/workflows/web-app-ci.yml', anchor: 'arat:module:ci-e2e-test-env' },
	{
		path: '.github/workflows/aws-cdk-ci.yml',
		anchor: 'arat:module:ci-cdk-steps',
		clouds: ['aws']
	},
	{
		path: 'infra/aws/standard/lib/config.ts',
		promotedPath: 'infra/lib/config.ts',
		anchor: 'arat:module:cdk-config-fields',
		clouds: ['aws']
	},
	{
		path: 'infra/aws/standard/lib/config.ts',
		promotedPath: 'infra/lib/config.ts',
		anchor: 'arat:module:cdk-config-dev',
		clouds: ['aws']
	},
	{
		path: 'infra/aws/standard/lib/config.ts',
		promotedPath: 'infra/lib/config.ts',
		anchor: 'arat:module:cdk-config-prod',
		clouds: ['aws']
	},
	{
		path: 'infra/aws/standard/lib/config.ts',
		promotedPath: 'infra/lib/config.ts',
		anchor: 'arat:module:cdk-config-resolve',
		clouds: ['aws']
	},
	{
		path: 'infra/aws/standard/lib/network-stack.ts',
		promotedPath: 'infra/lib/network-stack.ts',
		anchor: 'arat:module:cdk-vpc-gateway-endpoints',
		clouds: ['aws']
	},
	{
		path: 'infra/aws/standard/lib/app.ts',
		promotedPath: 'infra/lib/app.ts',
		anchor: 'arat:module:cdk-app-imports',
		clouds: ['aws']
	},
	{
		path: 'infra/aws/standard/lib/app.ts',
		promotedPath: 'infra/lib/app.ts',
		anchor: 'arat:module:cdk-app-constructs',
		clouds: ['aws']
	},
	{
		path: 'infra/aws/standard/lib/app.ts',
		promotedPath: 'infra/lib/app.ts',
		anchor: 'arat:module:cdk-service-props',
		clouds: ['aws']
	},
	{
		path: 'infra/aws/standard/lib/app.ts',
		promotedPath: 'infra/lib/app.ts',
		anchor: 'arat:module:cdk-app-stacks',
		clouds: ['aws']
	},
	{
		path: 'infra/aws/standard/lib/service-stack.ts',
		promotedPath: 'infra/lib/service-stack.ts',
		anchor: 'arat:module:cdk-service-imports',
		clouds: ['aws']
	},
	{
		path: 'infra/aws/standard/lib/service-stack.ts',
		promotedPath: 'infra/lib/service-stack.ts',
		anchor: 'arat:module:cdk-service-props-type',
		clouds: ['aws']
	},
	{
		path: 'infra/aws/standard/lib/service-stack.ts',
		promotedPath: 'infra/lib/service-stack.ts',
		anchor: 'arat:module:cdk-api-env',
		clouds: ['aws']
	},
	{
		path: 'infra/aws/standard/lib/service-stack.ts',
		promotedPath: 'infra/lib/service-stack.ts',
		anchor: 'arat:module:cdk-api-grants',
		clouds: ['aws']
	}
];

export type PlannedFileKind = 'create' | 'already-applied' | 'conflict' | 'overwrite';

export interface PlannedModuleFile {
	kind: PlannedFileKind;
	sourcePath: string;
	targetRelPath: string;
	destPath: string;
	content: string;
}

export type PlannedPatchKind = 'patch' | 'already-applied' | 'skip-missing-optional' | 'manual';

export interface ManualEditInstruction {
	target: string;
	reason: string;
	anchor?: string;
	snippet: string;
}

export interface PlannedModulePatch {
	kind: PlannedPatchKind;
	targetRelPath: string;
	destPath: string;
	nextContent?: string;
	detail: string;
	manual?: ManualEditInstruction;
}

export interface ModuleAddPlan {
	module: ModuleManifest;
	projectRoot: string;
	project: DetectedProject;
	files: PlannedModuleFile[];
	patches: PlannedModulePatch[];
	postInstallCommands: string[];
}

export interface ModuleAddResult {
	moduleId: string;
	created: string[];
	overwritten: string[];
	patched: string[];
	alreadyApplied: string[];
	skippedOptional: string[];
	conflicts: string[];
	manualEdits: ManualEditInstruction[];
	postInstallCommands: string[];
}

/** Parse comma-separated module IDs from `--with=<m1,m2>`, deduplicating while preserving order. */
export function parseWithModulesArg(raw: string | undefined): string[] {
	if (raw === undefined) return [];
	const parts = raw.split(',').map((part) => part.trim());
	if (parts.length === 0 || parts.some((part) => part.length === 0)) {
		throw new Error(`Invalid --with value "${raw}". Pass comma-separated module IDs (e.g. --with=files,kvs).`);
	}
	const seen = new Set<string>();
	const result: string[] = [];
	for (const part of parts) {
		if (!MODULE_ID_PATTERN.test(part)) {
			throw new Error(
				`Invalid module ID "${part}". Module IDs must match ${MODULE_ID_PATTERN.source}.`
			);
		}
		if (!seen.has(part)) {
			seen.add(part);
			result.push(part);
		}
	}
	return result;
}

function toPascalCase(slug: string): string {
	return slug
		.split('-')
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join('');
}

function toSnakeCase(slug: string): string {
	return slug.replace(/-/g, '_');
}

function validateModuleManifest(raw: unknown, dirName: string, moduleDir: string): ModuleManifest {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new Error(`Module "${dirName}": module.json must be a JSON object.`);
	}
	const obj = raw as Record<string, unknown>;
	if (obj.schemaVersion !== 1) {
		throw new Error(`Module "${dirName}": schemaVersion must be 1.`);
	}
	if (typeof obj.id !== 'string' || !MODULE_ID_PATTERN.test(obj.id) || obj.id !== dirName) {
		throw new Error(
			`Module "${dirName}": id must match directory name and ${MODULE_ID_PATTERN.source}.`
		);
	}
	if (typeof obj.title !== 'string' || !obj.title.trim()) {
		throw new Error(`Module "${dirName}": title must be a non-empty string.`);
	}
	if (typeof obj.description !== 'string' || !obj.description.trim()) {
		throw new Error(`Module "${dirName}": description must be a non-empty string.`);
	}
	if (
		!Array.isArray(obj.supportedVariants) ||
		obj.supportedVariants.length !== 1 ||
		obj.supportedVariants[0] !== 'standard'
	) {
		throw new Error(`Module "${dirName}": supportedVariants must be ["standard"].`);
	}
	if (
		!Array.isArray(obj.supportedClouds) ||
		obj.supportedClouds.length === 0 ||
		!obj.supportedClouds.every(
			(cloud) => typeof cloud === 'string' && VALID_CLOUDS.includes(cloud as ModuleCloudProvider)
		)
	) {
		throw new Error(
			`Module "${dirName}": supportedClouds must be a non-empty subset of ${VALID_CLOUDS.join(', ')}.`
		);
	}
	if (
		!Array.isArray(obj.requires) ||
		!obj.requires.every((req) => typeof req === 'string' && MODULE_ID_PATTERN.test(req))
	) {
		throw new Error(`Module "${dirName}": requires must be an array of valid module IDs.`);
	}
	if (typeof obj.monthlyCost !== 'string' || !obj.monthlyCost.trim()) {
		throw new Error(`Module "${dirName}": monthlyCost must be a non-empty string.`);
	}
	const expectedDocsPath = `docs/modules/${obj.id}.md`;
	if (obj.docsPath !== expectedDocsPath) {
		throw new Error(`Module "${dirName}": docsPath must be "${expectedDocsPath}".`);
	}
	if (!Array.isArray(obj.files) || obj.files.length === 0) {
		throw new Error(`Module "${dirName}": files must be a non-empty array.`);
	}
	let hasDocsFile = false;
	const files: ModuleFileEntry[] = obj.files.map((entry, idx) => {
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
			throw new Error(`Module "${dirName}": files[${idx}] must be an object.`);
		}
		const rec = entry as Record<string, unknown>;
		if (typeof rec.source !== 'string' || !rec.source.trim()) {
			throw new Error(`Module "${dirName}": files[${idx}].source must be a non-empty string.`);
		}
		if (typeof rec.target !== 'string' || !rec.target.trim()) {
			throw new Error(`Module "${dirName}": files[${idx}].target must be a non-empty string.`);
		}
		const sourceAbs = join(moduleDir, 'files', rec.source);
		if (!existsSync(sourceAbs)) {
			throw new Error(
				`Module "${dirName}": files[${idx}].source does not exist (${sourceAbs}).`
			);
		}
		if (rec.target === expectedDocsPath) hasDocsFile = true;
		return {
			source: rec.source,
			target: rec.target,
			...(typeof rec.skipIfMissing === 'boolean' ? { skipIfMissing: rec.skipIfMissing } : {})
		};
	});
	if (!hasDocsFile) {
		throw new Error(`Module "${dirName}": files must include "${expectedDocsPath}".`);
	}
	if (!Array.isArray(obj.patches)) {
		throw new Error(`Module "${dirName}": patches must be an array.`);
	}
	const patches: ModulePatch[] = obj.patches.map((entry, idx) => {
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
			throw new Error(`Module "${dirName}": patches[${idx}] must be an object.`);
		}
		const rec = entry as Record<string, unknown>;
		if (typeof rec.target !== 'string' || !rec.target.trim()) {
			throw new Error(`Module "${dirName}": patches[${idx}].target must be a non-empty string.`);
		}
		if (rec.kind === 'anchor') {
			if (typeof rec.anchor !== 'string' || !rec.anchor.trim()) {
				throw new Error(
					`Module "${dirName}": patches[${idx}].anchor must be a non-empty string.`
				);
			}
			if (typeof rec.content !== 'string') {
				throw new Error(`Module "${dirName}": patches[${idx}].content must be a string.`);
			}
			if (
				rec.commentStyle !== undefined &&
				rec.commentStyle !== '//' &&
				rec.commentStyle !== '#'
			) {
				throw new Error(`Module "${dirName}": patches[${idx}].commentStyle must be "//" or "#".`);
			}
			return {
				kind: 'anchor',
				target: rec.target,
				anchor: rec.anchor,
				content: rec.content,
				...(rec.commentStyle ? { commentStyle: rec.commentStyle as '//' | '#' } : {}),
				...(typeof rec.ensureTrailingComma === 'boolean'
					? { ensureTrailingComma: rec.ensureTrailingComma }
					: {}),
				...(typeof rec.skipIfMissing === 'boolean' ? { skipIfMissing: rec.skipIfMissing } : {}),
				...(typeof rec.description === 'string' ? { description: rec.description } : {})
			};
		}
		if (rec.kind === 'json') {
			if (
				!Array.isArray(rec.path) ||
				rec.path.length === 0 ||
				!rec.path.every((seg) => typeof seg === 'string' && seg.length > 0)
			) {
				throw new Error(
					`Module "${dirName}": patches[${idx}].path must be a non-empty array of strings.`
				);
			}
			return {
				kind: 'json',
				target: rec.target,
				path: rec.path as string[],
				value: rec.value,
				...(typeof rec.skipIfMissing === 'boolean' ? { skipIfMissing: rec.skipIfMissing } : {}),
				...(typeof rec.description === 'string' ? { description: rec.description } : {})
			};
		}
		throw new Error(`Module "${dirName}": patches[${idx}].kind must be "anchor" or "json".`);
	});
	const postInstallCommands = Array.isArray(obj.postInstallCommands)
		? obj.postInstallCommands.filter((cmd): cmd is string => typeof cmd === 'string')
		: [];

	return {
		schemaVersion: 1,
		id: obj.id,
		title: obj.title,
		description: obj.description,
		supportedVariants: ['standard'],
		supportedClouds: obj.supportedClouds as ModuleCloudProvider[],
		requires: obj.requires as string[],
		monthlyCost: obj.monthlyCost,
		docsPath: expectedDocsPath,
		files,
		patches,
		postInstallCommands
	};
}

/** Load and validate every module under `catalogDir` (`modules/`). Returns an empty map if none exist. */
export function loadModuleCatalog(catalogDir: string): Map<string, ModuleManifest> {
	const catalog = new Map<string, ModuleManifest>();
	if (!existsSync(catalogDir)) {
		return catalog;
	}
	for (const entry of readdirSync(catalogDir, { withFileTypes: true }).sort((a, b) =>
		a.name.localeCompare(b.name)
	)) {
		if (!entry.isDirectory()) continue;
		const moduleDir = join(catalogDir, entry.name);
		const manifestPath = join(moduleDir, 'module.json');
		if (!existsSync(manifestPath)) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
		} catch (err) {
			throw new Error(
				`Failed to parse ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`
			);
		}
		const manifest = validateModuleManifest(parsed, entry.name, moduleDir);
		catalog.set(manifest.id, manifest);
	}
	return catalog;
}

/** Resolve requested module IDs with transitive `requires` dependencies and cloud compatibility checks. */
export function resolveModuleSelection(
	ids: readonly string[],
	catalog: Map<string, ModuleManifest>,
	cloud: ModuleCloudProvider
): ModuleManifest[] {
	const ordered: ModuleManifest[] = [];
	const visited = new Set<string>();
	const visiting = new Set<string>();

	const visit = (id: string) => {
		if (visited.has(id)) return;
		if (visiting.has(id)) {
			throw new Error(`Circular module dependency detected involving "${id}".`);
		}
		const manifest = catalog.get(id);
		if (!manifest) {
			const available = [...catalog.keys()];
			const hint =
				available.length > 0
					? `Available modules: ${available.join(', ')}.`
					: 'No optional modules are registered in this template version yet.';
			throw new Error(`Unknown optional module "${id}". ${hint}`);
		}
		if (!manifest.supportedClouds.includes(cloud)) {
			throw new Error(
				`Optional module "${id}" does not support cloud "${cloud}". Supported clouds: ${manifest.supportedClouds.join(', ')}.`
			);
		}
		visiting.add(id);
		for (const dep of manifest.requires) {
			visit(dep);
		}
		visiting.delete(id);
		visited.add(id);
		ordered.push(manifest);
	};

	for (const id of ids) {
		visit(id);
	}
	return ordered;
}

export function readAratManifest(projectRoot: string): AratProjectManifest | null {
	const path = join(projectRoot, ARAT_MANIFEST_FILENAME);
	if (!existsSync(path)) return null;
	const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<AratProjectManifest>;
	if (parsed.schemaVersion !== 1 || parsed.variant !== 'standard' || !parsed.cloud) {
		throw new Error(`Invalid ${ARAT_MANIFEST_FILENAME} at ${path}.`);
	}
	if (!VALID_CLOUDS.includes(parsed.cloud)) {
		throw new Error(`Invalid cloud "${parsed.cloud}" in ${ARAT_MANIFEST_FILENAME}.`);
	}
	return {
		schemaVersion: 1,
		templateVersion: typeof parsed.templateVersion === 'string' ? parsed.templateVersion : 'unknown',
		variant: 'standard',
		cloud: parsed.cloud,
		...(typeof parsed.name === 'string' ? { name: parsed.name } : {}),
		modules: Array.isArray(parsed.modules)
			? parsed.modules.filter((m): m is string => typeof m === 'string')
			: []
	};
}

export function writeAratManifest(projectRoot: string, manifest: AratProjectManifest): void {
	const path = join(projectRoot, ARAT_MANIFEST_FILENAME);
	writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

function inferProjectSlug(projectRoot: string): string | undefined {
	const cargoPath = join(projectRoot, 'apps/api/Cargo.toml');
	if (existsSync(cargoPath)) {
		const match = /^name\s*=\s*"([a-z][a-z0-9-]*)-api"/m.exec(readFileSync(cargoPath, 'utf8'));
		if (match) return match[1];
	}
	const webPkgPath = join(projectRoot, 'apps/web/package.json');
	if (existsSync(webPkgPath)) {
		try {
			const pkg = JSON.parse(readFileSync(webPkgPath, 'utf8')) as { name?: unknown };
			if (typeof pkg.name === 'string' && pkg.name !== 'agent-ready-app-web') {
				return pkg.name;
			}
		} catch {
			// ignore invalid package.json during inference
		}
	}
	return undefined;
}

function inferCloudAndLayout(projectRoot: string): {
	cloud: ModuleCloudProvider;
	infraLayout: 'promoted' | 'template';
} {
	if (existsSync(join(projectRoot, 'infra/aws/standard/lib/app.ts'))) {
		return { cloud: 'aws', infraLayout: 'template' };
	}
	if (existsSync(join(projectRoot, 'infra/azure/standard/main.bicep'))) {
		return { cloud: 'azure', infraLayout: 'template' };
	}
	if (existsSync(join(projectRoot, 'infra/gcp/standard/cloud_sql.tf'))) {
		return { cloud: 'gcp', infraLayout: 'template' };
	}
	if (
		existsSync(join(projectRoot, 'infra/lib/app.ts')) ||
		existsSync(join(projectRoot, 'infra/bin/app.ts'))
	) {
		return { cloud: 'aws', infraLayout: 'promoted' };
	}
	if (existsSync(join(projectRoot, 'infra/main.bicep'))) {
		return { cloud: 'azure', infraLayout: 'promoted' };
	}
	if (existsSync(join(projectRoot, 'infra/cloud_sql.tf'))) {
		return { cloud: 'gcp', infraLayout: 'promoted' };
	}
	return { cloud: 'gcp', infraLayout: 'promoted' };
}

/** Detect whether `projectRoot` is a Standard project, using `.arat.json` when available. */
export function detectStandardProject(
	projectRoot: string,
	overrides: { cloud?: ModuleCloudProvider; name?: string } = {}
): DetectedProject {
	const root = resolve(projectRoot);
	const hasApi = existsSync(join(root, 'apps/api/Cargo.toml'));
	const hasStandardWeb = existsSync(join(root, 'apps/web/src/lib/server/standard'));
	if (!hasApi && !hasStandardWeb) {
		throw new Error(
			`Optional modules require a Standard project (expected apps/api/Cargo.toml or apps/web/src/lib/server/standard under ${root}).`
		);
	}

	const manifest = readAratManifest(root);
	const inferred = inferCloudAndLayout(root);
	const cloud = overrides.cloud ?? manifest?.cloud ?? inferred.cloud;
	const name = overrides.name ?? manifest?.name ?? inferProjectSlug(root);
	return {
		variant: 'standard',
		cloud,
		...(name ? { name } : {}),
		infraLayout: inferred.infraLayout,
		hasManifest: manifest !== null,
		installedModules: manifest?.modules ?? []
	};
}

export function rewriteModuleTargetPath(templatePath: string, project: DetectedProject): string {
	const normalized = templatePath.replace(/\\/g, '/');
	if (project.infraLayout === 'promoted') {
		const prefix = `infra/${project.cloud}/standard/`;
		if (normalized.startsWith(prefix)) {
			return `infra/${normalized.slice(prefix.length)}`;
		}
	}
	return normalized;
}

export function rewriteModuleContent(content: string, slug: string | undefined): string {
	if (!slug || slug === 'agent-ready-app') return content;
	const snake = toSnakeCase(slug);
	const pascal = toPascalCase(slug);
	return content
		.replaceAll('agent_ready_app_api', `${snake}_api`)
		.replaceAll('agent-ready-app-api', `${slug}-api`)
		.replaceAll('agent-ready-app', slug)
		.replaceAll('AgentReadyApp', pascal);
}

function commentPrefixFor(relPath: string, override?: '//' | '#'): '//' | '#' {
	if (override) return override;
	const lower = relPath.toLowerCase();
	if (
		lower.endsWith('.rs') ||
		lower.endsWith('.ts') ||
		lower.endsWith('.js') ||
		lower.endsWith('.svelte')
	) {
		return '//';
	}
	return '#';
}

function ensureCommaOnPreviousCodeLine(
	lines: string[],
	beforeIndex: number,
	commentPrefix: '//' | '#'
): void {
	for (let i = beforeIndex - 1; i >= 0; i -= 1) {
		const line = lines[i];
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith(commentPrefix) || trimmed.startsWith('//') || trimmed.startsWith('#')) {
			continue;
		}
		if (!/[{[,]$/.test(trimmed)) {
			lines[i] = `${line},`;
		}
		return;
	}
}

function deepEqualJson(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

function applyJsonPath(
	root: Record<string, unknown>,
	keyPath: string[],
	value: unknown
): { status: 'patch' | 'already-applied' | 'conflict'; existing?: unknown } {
	let current: Record<string, unknown> = root;
	for (let i = 0; i < keyPath.length - 1; i += 1) {
		const key = keyPath[i];
		const next = current[key];
		if (next === undefined) {
			const created: Record<string, unknown> = {};
			current[key] = created;
			current = created;
		} else if (next && typeof next === 'object' && !Array.isArray(next)) {
			current = next as Record<string, unknown>;
		} else {
			return { status: 'conflict', existing: next };
		}
	}
	const leaf = keyPath[keyPath.length - 1];
	if (!(leaf in current)) {
		current[leaf] = value;
		return { status: 'patch' };
	}
	if (deepEqualJson(current[leaf], value)) {
		return { status: 'already-applied' };
	}
	return { status: 'conflict', existing: current[leaf] };
}

/** Build a non-destructive installation plan for a single module into `projectRoot`. */
export function planModuleAdd(options: {
	module: ModuleManifest;
	moduleDir: string;
	projectRoot: string;
	project: DetectedProject;
	force?: boolean;
}): ModuleAddPlan {
	const { module, moduleDir, projectRoot, project, force = false } = options;
	const root = resolve(projectRoot);

	const files: PlannedModuleFile[] = module.files.map((entry) => {
		const sourcePath = join(moduleDir, 'files', entry.source);
		const targetRelPath = rewriteModuleTargetPath(entry.target, project);
		const destPath = join(root, targetRelPath);
		const raw = readFileSync(sourcePath, 'utf8');
		const content = rewriteModuleContent(raw, project.name);

		if (!existsSync(destPath)) {
			return { kind: 'create', sourcePath, targetRelPath, destPath, content };
		}
		const existing = readFileSync(destPath, 'utf8');
		if (existing.replace(/\r\n/g, '\n') === content.replace(/\r\n/g, '\n')) {
			return { kind: 'already-applied', sourcePath, targetRelPath, destPath, content };
		}
		return {
			kind: force ? 'overwrite' : 'conflict',
			sourcePath,
			targetRelPath,
			destPath,
			content
		};
	});

	const patchBuffers = new Map<string, string>();
	const patches: PlannedModulePatch[] = [];

	for (const patch of module.patches) {
		const targetRelPath = rewriteModuleTargetPath(patch.target, project);
		const destPath = join(root, targetRelPath);
		const skipIfMissing = patch.skipIfMissing ?? targetRelPath.startsWith('.github/workflows/');

		if (patch.kind === 'anchor') {
			const prefix = commentPrefixFor(targetRelPath, patch.commentStyle);
			const startMarker = `${prefix} arat:module:${module.id}:start`;
			const endMarker = `${prefix} arat:module:${module.id}:end`;
			const rewrittenContent = rewriteModuleContent(patch.content, project.name);
			const snippet = [startMarker, rewrittenContent, endMarker].join('\n');

			if (!existsSync(destPath)) {
				if (skipIfMissing) {
					patches.push({
						kind: 'skip-missing-optional',
						targetRelPath,
						destPath,
						detail: `skipped (optional file ${targetRelPath} not present)`
					});
				} else {
					patches.push({
						kind: 'manual',
						targetRelPath,
						destPath,
						detail: `missing file ${targetRelPath}`,
						manual: {
							target: targetRelPath,
							anchor: patch.anchor,
							reason: patch.description ?? `Target file "${targetRelPath}" does not exist.`,
							snippet
						}
					});
				}
				continue;
			}

			const currentContent = patchBuffers.get(destPath) ?? readFileSync(destPath, 'utf8');
			if (currentContent.includes(startMarker)) {
				patches.push({
					kind: 'already-applied',
					targetRelPath,
					destPath,
					detail: `already applied (${startMarker})`
				});
				continue;
			}

			const eol = currentContent.includes('\r\n') ? '\r\n' : '\n';
			const lines = currentContent.split(/\r?\n/);
			const anchorIdx = lines.findIndex((line) => line.includes(patch.anchor));
			if (anchorIdx === -1) {
				patches.push({
					kind: 'manual',
					targetRelPath,
					destPath,
					detail: `missing anchor "${patch.anchor}"`,
					manual: {
						target: targetRelPath,
						anchor: patch.anchor,
						reason:
							patch.description ??
							`Anchor "${patch.anchor}" was not found in "${targetRelPath}". Apply manually without guessing.`,
						snippet
					}
				});
				continue;
			}

			const indent = /^(\s*)/.exec(lines[anchorIdx])?.[1] ?? '';
			if (patch.ensureTrailingComma) {
				ensureCommaOnPreviousCodeLine(lines, anchorIdx, prefix);
			}
			const blockLines = [
				`${indent}${startMarker}`,
				...rewrittenContent.split(/\r?\n/).map((line) => (line.length > 0 ? `${indent}${line}` : '')),
				`${indent}${endMarker}`
			];
			lines.splice(anchorIdx, 0, ...blockLines);
			const nextContent = lines.join(eol);
			patchBuffers.set(destPath, nextContent);
			patches.push({
				kind: 'patch',
				targetRelPath,
				destPath,
				nextContent,
				detail: `insert before "${patch.anchor}"`
			});
		} else {
			const snippet = `${patch.path.join('.')} = ${JSON.stringify(patch.value)}`;
			if (!existsSync(destPath)) {
				if (skipIfMissing) {
					patches.push({
						kind: 'skip-missing-optional',
						targetRelPath,
						destPath,
						detail: `skipped (optional file ${targetRelPath} not present)`
					});
				} else {
					patches.push({
						kind: 'manual',
						targetRelPath,
						destPath,
						detail: `missing file ${targetRelPath}`,
						manual: {
							target: targetRelPath,
							reason: patch.description ?? `Target JSON file "${targetRelPath}" does not exist.`,
							snippet
						}
					});
				}
				continue;
			}

			const currentContent = patchBuffers.get(destPath) ?? readFileSync(destPath, 'utf8');
			let parsed: Record<string, unknown>;
			try {
				parsed = JSON.parse(currentContent) as Record<string, unknown>;
			} catch (err) {
				patches.push({
					kind: 'manual',
					targetRelPath,
					destPath,
					detail: `invalid JSON in ${targetRelPath}`,
					manual: {
						target: targetRelPath,
						reason: `Could not parse JSON (${err instanceof Error ? err.message : String(err)}).`,
						snippet
					}
				});
				continue;
			}
			const outcome = applyJsonPath(parsed, patch.path, patch.value);
			if (outcome.status === 'already-applied') {
				patches.push({
					kind: 'already-applied',
					targetRelPath,
					destPath,
					detail: `already set (${patch.path.join('.')})`
				});
			} else if (outcome.status === 'conflict') {
				patches.push({
					kind: 'manual',
					targetRelPath,
					destPath,
					detail: `existing value differs for ${patch.path.join('.')}`,
					manual: {
						target: targetRelPath,
						reason: `Key "${patch.path.join('.')}" already has value ${JSON.stringify(outcome.existing)}.`,
						snippet
					}
				});
			} else {
				const indent = /^\{\r?\n(\s+)/.exec(currentContent)?.[1] ?? '  ';
				const eol = currentContent.includes('\r\n') ? '\r\n' : '\n';
				const nextContent = `${JSON.stringify(parsed, null, indent)}${eol}`.replace(/\n/g, eol);
				patchBuffers.set(destPath, nextContent);
				patches.push({
					kind: 'patch',
					targetRelPath,
					destPath,
					nextContent,
					detail: `set ${patch.path.join('.')}`
				});
			}
		}
	}

	return {
		module,
		projectRoot: root,
		project,
		files,
		patches,
		postInstallCommands: module.postInstallCommands
	};
}

/** Apply a planned module installation, writing all safe files/patches and recording `.arat.json`. */
export function applyModuleAdd(
	plan: ModuleAddPlan,
	options: { dryRun?: boolean } = {}
): ModuleAddResult {
	const dryRun = options.dryRun ?? false;
	const result: ModuleAddResult = {
		moduleId: plan.module.id,
		created: [],
		overwritten: [],
		patched: [],
		alreadyApplied: [],
		skippedOptional: [],
		conflicts: [],
		manualEdits: [],
		postInstallCommands: plan.postInstallCommands
	};

	for (const file of plan.files) {
		if (file.kind === 'create') {
			if (!dryRun) {
				mkdirSync(dirname(file.destPath), { recursive: true });
				writeFileSync(file.destPath, file.content, 'utf8');
			}
			result.created.push(file.targetRelPath);
		} else if (file.kind === 'overwrite') {
			if (!dryRun) {
				mkdirSync(dirname(file.destPath), { recursive: true });
				writeFileSync(file.destPath, file.content, 'utf8');
			}
			result.overwritten.push(file.targetRelPath);
		} else if (file.kind === 'already-applied') {
			result.alreadyApplied.push(file.targetRelPath);
		} else {
			result.conflicts.push(file.targetRelPath);
		}
	}

	// Write the final accumulated content per file when multiple patches target the same file.
	const finalWrites = new Map<string, string>();
	for (const patch of plan.patches) {
		if (patch.kind === 'patch' && patch.nextContent !== undefined) {
			finalWrites.set(patch.destPath, patch.nextContent);
			result.patched.push(`${patch.targetRelPath} (${patch.detail})`);
		} else if (patch.kind === 'already-applied') {
			result.alreadyApplied.push(`${patch.targetRelPath} (${patch.detail})`);
		} else if (patch.kind === 'skip-missing-optional') {
			result.skippedOptional.push(`${patch.targetRelPath} (${patch.detail})`);
		} else if (patch.kind === 'manual' && patch.manual) {
			result.manualEdits.push(patch.manual);
		}
	}
	if (!dryRun) {
		for (const [destPath, content] of finalWrites) {
			writeFileSync(destPath, content, 'utf8');
		}
		const manifest = readAratManifest(plan.projectRoot);
		if (manifest && !manifest.modules.includes(plan.module.id)) {
			manifest.modules.push(plan.module.id);
			writeAratManifest(plan.projectRoot, manifest);
		}
	}

	return result;
}

export function formatModuleAddSummary(result: ModuleAddResult, module: ModuleManifest): string {
	const lines: string[] = [
		`Module "${module.id}" (${module.title}):`,
		`  Created: ${result.created.length}, Overwritten: ${result.overwritten.length}, Patched: ${result.patched.length}, Already applied: ${result.alreadyApplied.length}, Skipped optional: ${result.skippedOptional.length}, Conflicts: ${result.conflicts.length}, Manual edits: ${result.manualEdits.length}`
	];

	if (result.conflicts.length > 0) {
		lines.push('  Conflicting files (pass --force to overwrite):');
		for (const rel of result.conflicts) {
			lines.push(`    - ${rel}`);
		}
	}
	if (result.manualEdits.length > 0) {
		lines.push('  Manual edits required (no guessing performed):');
		for (const edit of result.manualEdits) {
			lines.push(`    - ${edit.target}: ${edit.reason}`);
			if (edit.anchor) {
				lines.push(`      (expected anchor: ${edit.anchor})`);
			}
			for (const snippetLine of edit.snippet.split(/\r?\n/)) {
				lines.push(`      | ${snippetLine}`);
			}
		}
	}
	if (result.postInstallCommands.length > 0) {
		lines.push('  Run these regeneration/verification commands:');
		for (const cmd of result.postInstallCommands) {
			lines.push(`    $ ${cmd}`);
		}
	}
	return lines.join('\n');
}
