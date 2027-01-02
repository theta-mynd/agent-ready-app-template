import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export type ModuleCloudProvider = 'gcp' | 'aws' | 'azure';

export const ARAT_MANIFEST_FILENAME = '.arat.json';
export const MODULE_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
const ANCHOR_PREFIX = 'arat:module:';
const ANCHOR_PATTERN = /^arat:module:[a-z][a-z0-9-]*$/;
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
}

export interface ModuleAnchorPatch {
	kind: 'anchor';
	/** Target path relative to project root (template layout; `infra/<cloud>/standard/` is promoted to `infra/` when needed). */
	target: string;
	/** Anchor to insert immediately before (e.g. `arat:module:api-mods`). */
	anchor: string;
	/** Snippet lines inserted between `arat:module:<id>:start <slot>` and `arat:module:<id>:end <slot>`. */
	content: string;
	/** Override comment prefix derived from file extension (`//` or `#`). */
	commentStyle?: '//' | '#';
	/** Append a trailing comma to the preceding code line when missing (for `trailingComma: "none"` objects/arrays). */
	ensureTrailingComma?: boolean;
	/** Deduplicate exact `key = value` lines inside the enclosing TOML `[table]`, and report conflicting values as manual edits. */
	dedupeTomlKeys?: boolean;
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
	{ path: 'apps/api/about.toml', anchor: 'arat:module:api-accepted-licenses' },
	{ path: 'apps/api/build.rs', anchor: 'arat:module:api-proto-packages' },
	{ path: 'apps/api/src/lib.rs', anchor: 'arat:module:api-mods' },
	{ path: 'apps/api/src/lib.rs', anchor: 'arat:module:api-state-fields' },
	{ path: 'apps/api/src/lib.rs', anchor: 'arat:module:api-domain-fields' },
	{ path: 'apps/api/src/lib.rs', anchor: 'arat:module:api-rpc-routes' },
	{ path: 'apps/api/src/config.rs', anchor: 'arat:module:api-config-fields' },
	{ path: 'apps/api/src/config.rs', anchor: 'arat:module:api-config-parse' },
	{ path: 'apps/api/src/config.rs', anchor: 'arat:module:api-config-init' },
	{ path: 'apps/api/server/src/main.rs', anchor: 'arat:module:api-server-setup' },
	{ path: 'apps/api/server/src/main.rs', anchor: 'arat:module:api-state-init' },
	{ path: 'apps/api/server/src/main.rs', anchor: 'arat:module:api-background-tasks' },
	{ path: 'apps/api/test-support/Cargo.toml', anchor: 'arat:module:api-test-dependencies' },
	{ path: 'apps/api/test-support/src/lib.rs', anchor: 'arat:module:api-test-mods' },
	{ path: 'apps/api/test-support/src/lib.rs', anchor: 'arat:module:api-test-setup' },
	{ path: 'apps/api/test-support/src/lib.rs', anchor: 'arat:module:api-test-state-init' },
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
	{ path: 'apps/web/src/lib/server/security-headers.ts', anchor: 'arat:module:web-csp-imports' },
	{ path: 'apps/web/src/lib/server/security-headers.ts', anchor: 'arat:module:web-csp-origins' },
	{ path: 'apps/web/.env.example', anchor: 'arat:module:web-env' },
	{ path: 'compose.yaml', anchor: 'arat:module:compose-wslc' },
	{ path: 'compose.yaml', anchor: 'arat:module:compose-services' },
	{ path: 'compose.yaml', anchor: 'arat:module:compose-volumes' },
	{ path: '.github/workflows/rust-api-ci.yml', anchor: 'arat:module:ci-api-services' },
	{ path: '.github/workflows/rust-api-ci.yml', anchor: 'arat:module:ci-api-setup' },
	{ path: '.github/workflows/rust-api-ci.yml', anchor: 'arat:module:ci-api-test-env' },
	{ path: '.github/workflows/web-app-ci.yml', anchor: 'arat:module:ci-e2e-services' },
	{ path: '.github/workflows/web-app-ci.yml', anchor: 'arat:module:ci-e2e-setup' },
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
		anchor: 'arat:module:cdk-service-constructs',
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
	},
	{
		path: 'infra/aws/standard/lib/service-stack.ts',
		promotedPath: 'infra/lib/service-stack.ts',
		anchor: 'arat:module:cdk-service-connections',
		clouds: ['aws']
	},
	{
		path: 'infra/aws/standard/lib/service-stack.ts',
		promotedPath: 'infra/lib/service-stack.ts',
		anchor: 'arat:module:cdk-app-env',
		clouds: ['aws']
	},
	{
		path: 'infra/aws/standard/test/stacks.test.ts',
		promotedPath: 'infra/test/stacks.test.ts',
		anchor: 'arat:module:cdk-test-dev-stacks',
		clouds: ['aws']
	},
	{
		path: 'infra/aws/standard/test/stacks.test.ts',
		promotedPath: 'infra/test/stacks.test.ts',
		anchor: 'arat:module:cdk-test-prod-stacks',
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
			target: rec.target
		};
	});
	if (!hasDocsFile) {
		throw new Error(`Module "${dirName}": files must include "${expectedDocsPath}".`);
	}
	if (!Array.isArray(obj.patches)) {
		throw new Error(`Module "${dirName}": patches must be an array.`);
	}
	const seenAnchors = new Set<string>();
	const patches: ModulePatch[] = obj.patches.map((entry, idx) => {
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
			throw new Error(`Module "${dirName}": patches[${idx}] must be an object.`);
		}
		const rec = entry as Record<string, unknown>;
		if (typeof rec.target !== 'string' || !rec.target.trim()) {
			throw new Error(`Module "${dirName}": patches[${idx}].target must be a non-empty string.`);
		}
		if (rec.kind === 'anchor') {
			if (typeof rec.anchor !== 'string' || !ANCHOR_PATTERN.test(rec.anchor)) {
				throw new Error(
					`Module "${dirName}": patches[${idx}].anchor must match ${ANCHOR_PATTERN.source}.`
				);
			}
			// The markers name the module and the anchor, so a second patch for the same anchor would
			// look like it had been applied already.
			const anchorKey = `${rec.target}\n${rec.anchor}`;
			if (seenAnchors.has(anchorKey)) {
				throw new Error(
					`Module "${dirName}": patches[${idx}] repeats anchor "${rec.anchor}" in "${rec.target}". Merge both snippets into one patch.`
				);
			}
			seenAnchors.add(anchorKey);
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
				...(typeof rec.dedupeTomlKeys === 'boolean'
					? { dedupeTomlKeys: rec.dedupeTomlKeys }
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

/** Commands to run after `--with` installed `ids` (deduplicated, dependencies first). */
export function collectPostInstallCommands(
	ids: readonly string[],
	catalogDir: string,
	cloud: ModuleCloudProvider
): string[] {
	if (ids.length === 0) return [];
	const selected = resolveModuleSelection(ids, loadModuleCatalog(catalogDir), cloud);
	return [...new Set(selected.flatMap((module) => module.postInstallCommands))];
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

const INFRA_PROBES: readonly {
	cloud: ModuleCloudProvider;
	infraLayout: 'promoted' | 'template';
	path: string;
}[] = [
	{ cloud: 'aws', infraLayout: 'template', path: 'infra/aws/standard/lib/app.ts' },
	{ cloud: 'azure', infraLayout: 'template', path: 'infra/azure/standard/main.bicep' },
	{ cloud: 'gcp', infraLayout: 'template', path: 'infra/gcp/standard/cloud_sql.tf' },
	{ cloud: 'aws', infraLayout: 'promoted', path: 'infra/lib/app.ts' },
	{ cloud: 'azure', infraLayout: 'promoted', path: 'infra/main.bicep' },
	{ cloud: 'gcp', infraLayout: 'promoted', path: 'infra/cloud_sql.tf' }
];

/** Detect whether `projectRoot` is a Standard project, using `.arat.json` when available. */
export function detectStandardProject(
	projectRoot: string,
	overrides: { cloud?: ModuleCloudProvider; name?: string } = {}
): DetectedProject {
	const root = resolve(projectRoot);
	const hasApi = existsSync(join(root, 'apps/api/Cargo.toml'));
	const hasStandardWeb = existsSync(join(root, 'apps/web/src/lib/server/standard'));
	// Both are needed: a Light project created with --keep-api has apps/api/, too.
	if (!hasApi || !hasStandardWeb) {
		throw new Error(
			`Optional modules require a Standard project (expected apps/api/Cargo.toml and apps/web/src/lib/server/standard under ${root}).`
		);
	}

	// The modules change these crates, and their tests need them. Stop before half of a module is written.
	if (!['server', 'test-support'].every((dir) => existsSync(join(root, 'apps/api', dir)))) {
		throw new Error(
			`The modules of this version need the crates apps/api/server and apps/api/test-support, which are not in ${root}. For a project that was created with v0.12.2 or earlier, add the modules of that version: bunx github:theta-mynd/agent-ready-app-template#v0.12.2 add <module>`
		);
	}

	const manifest = readAratManifest(root);
	const found = INFRA_PROBES.filter((probe) => existsSync(join(root, probe.path)));
	const cloud =
		overrides.cloud ?? manifest?.cloud ?? (found.length === 1 ? found[0].cloud : undefined);
	if (!cloud) {
		throw new Error(
			found.length === 0
				? `Could not detect the cloud provider from infra/ under ${root}. Pass --cloud=<gcp|aws|azure>.`
				: `Found infrastructure for several clouds under ${root}. Run "bun run init" first (it accepts --with=<modules>), or pass --cloud=<gcp|aws|azure>.`
		);
	}
	const name = overrides.name ?? manifest?.name ?? inferProjectSlug(root);
	return {
		variant: 'standard',
		cloud,
		...(name ? { name } : {}),
		infraLayout: found.find((probe) => probe.cloud === cloud)?.infraLayout ?? 'promoted',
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

/**
 * Splits a single line into its code prefix and any trailing inline comment (including trailing
 * block comments like `/* note *\/`), ignoring comment-like tokens inside string literals.
 */
function splitTrailingComment(
	line: string,
	commentPrefix: '//' | '#'
): { code: string; trailing: string } {
	let quote: "'" | '"' | '`' | null = null;
	let escaped = false;
	let trailingBlockStart = -1;
	let commentStart = -1;

	for (let i = 0; i < line.length; i += 1) {
		const ch = line[i];
		if (quote !== null) {
			if (escaped) {
				escaped = false;
			} else if (ch === '\\') {
				escaped = true;
			} else if (ch === quote) {
				quote = null;
			}
			continue;
		}
		if (ch === "'" || ch === '"' || ch === '`') {
			quote = ch;
			trailingBlockStart = -1;
			continue;
		}
		if (commentPrefix === '//' && ch === '/' && line[i + 1] === '/') {
			commentStart = trailingBlockStart !== -1 ? trailingBlockStart : i;
			break;
		}
		if (commentPrefix === '#' && ch === '#') {
			commentStart = trailingBlockStart !== -1 ? trailingBlockStart : i;
			break;
		}
		if (commentPrefix === '//' && ch === '/' && line[i + 1] === '*') {
			const endIdx = line.indexOf('*/', i + 2);
			if (endIdx === -1) {
				commentStart = trailingBlockStart !== -1 ? trailingBlockStart : i;
				break;
			}
			if (trailingBlockStart === -1) {
				trailingBlockStart = i;
			}
			i = endIdx + 1;
			continue;
		}
		if (ch !== ' ' && ch !== '\t') {
			trailingBlockStart = -1;
		}
	}

	const splitAt =
		commentStart !== -1
			? commentStart
			: trailingBlockStart !== -1
				? trailingBlockStart
				: line.length;
	const code = line.slice(0, splitAt).trimEnd();
	return { code, trailing: line.slice(code.length) };
}

function ensureCommaOnPreviousCodeLine(
	lines: string[],
	beforeIndex: number,
	commentPrefix: '//' | '#'
): void {
	for (let i = beforeIndex - 1; i >= 0; i -= 1) {
		const line = lines[i];
		const trimmed = line.trim();
		if (
			!trimmed ||
			trimmed.startsWith(commentPrefix) ||
			trimmed.startsWith('//') ||
			trimmed.startsWith('#')
		) {
			continue;
		}
		const { code, trailing } = splitTrailingComment(line, commentPrefix);
		if (!code.trim()) {
			continue;
		}
		if (!/[{[,]$/.test(code)) {
			lines[i] = `${code},${trailing}`;
		}
		return;
	}
}

const MODULE_START_MARKER_RE =
	/^[ \t]*(?:\/\/|#)[ \t]+arat:module:([a-z][a-z0-9-]{1,31}):start[ \t]+([a-z][a-z0-9-]*)[ \t]*$/;

/**
 * Carries closed `arat:module:<id>:start <slot>` ... `end <slot>` blocks from `previousContent`
 * into `nextContent` immediately before each matching `arat:module:<slot>` anchor. Unclosed blocks
 * are ignored, and blocks whose start marker is already present in `nextContent` are skipped.
 */
export function preserveModuleAnchorBlocks(previousContent: string, nextContent: string): string {
	const prevLines = previousContent.split(/\r?\n/);
	const blocksBySlot = new Map<string, { key: string; marker: string; lines: string[] }[]>();
	const seenKeys = new Set<string>();

	let i = 0;
	while (i < prevLines.length) {
		const match = MODULE_START_MARKER_RE.exec(prevLines[i]);
		if (!match) {
			i += 1;
			continue;
		}
		const [, id, slot] = match;
		const endRe = new RegExp(
			`^[ \\t]*(?:\\/\\/|#)[ \\t]+arat:module:${id}:end[ \\t]+${slot}[ \\t]*$`
		);
		let endIdx = -1;
		for (let j = i + 1; j < prevLines.length; j += 1) {
			if (endRe.test(prevLines[j])) {
				endIdx = j;
				break;
			}
		}
		if (endIdx === -1) {
			i += 1;
			continue;
		}
		const key = `${id}\n${slot}`;
		if (!seenKeys.has(key)) {
			seenKeys.add(key);
			const list = blocksBySlot.get(slot) ?? [];
			list.push({
				key,
				marker: prevLines[i].trim(),
				lines: prevLines.slice(i, endIdx + 1)
			});
			blocksBySlot.set(slot, list);
		}
		i = endIdx + 1;
	}

	if (blocksBySlot.size === 0) {
		return nextContent;
	}

	const eol = nextContent.includes('\r\n') ? '\r\n' : '\n';
	const nextLines = nextContent.split(/\r?\n/);

	for (const [slot, blocks] of blocksBySlot) {
		let anchorIdx = findAnchorLine(nextLines, `${ANCHOR_PREFIX}${slot}`);
		if (anchorIdx === -1) {
			continue;
		}
		for (const block of blocks) {
			if (nextLines.some((line) => line.trim() === block.marker)) {
				continue;
			}
			nextLines.splice(anchorIdx, 0, ...block.lines);
			anchorIdx += block.lines.length;
		}
	}

	return nextLines.join(eol);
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

/**
 * Serialize `value` in the style of `original`: same indentation, and arrays that `original` has on
 * one line stay on one line. `JSON.stringify` alone would expand them, which adds unrelated changes
 * and fails the Biome check of `infra/`.
 */
function stringifyJsonLike(original: string, value: unknown): string {
	const indent = /^\{\r?\n([ \t]+)/.exec(original)?.[1] ?? '  ';
	return JSON.stringify(value, null, indent).replace(/\[\n[^[\]{}]*\n\s*\]/g, (block) => {
		const inline = `[${(JSON.parse(block) as unknown[]).map((item) => JSON.stringify(item)).join(', ')}]`;
		return original.includes(inline) ? inline : block;
	});
}

/** Line index of `anchor`, matching the whole token (`api-config` is not `api-config-fields`). */
function findAnchorLine(lines: readonly string[], anchor: string): number {
	const token = new RegExp(`${anchor}(?![a-z0-9:-])`);
	return lines.findIndex((line) => token.test(line));
}

/**
 * Build a non-destructive installation plan for a single module into `projectRoot`.
 * Pass the same `pending` map when planning several modules before applying any of them, so that
 * each plan builds on the changes of the previous ones instead of overwriting them.
 */
export function planModuleAdd(options: {
	module: ModuleManifest;
	moduleDir: string;
	projectRoot: string;
	project: DetectedProject;
	force?: boolean;
	pending?: Map<string, string>;
}): ModuleAddPlan {
	const { module, moduleDir, projectRoot, project, force = false } = options;
	const pending = options.pending ?? new Map<string, string>();
	const root = resolve(projectRoot);
	/** Planned content if any, else the content on disk, else undefined when the file does not exist. */
	const readCurrent = (destPath: string): string | undefined =>
		pending.get(destPath) ??
		(existsSync(destPath) ? readFileSync(destPath, 'utf8') : undefined);

	const files: PlannedModuleFile[] = module.files.map((entry) => {
		const sourcePath = join(moduleDir, 'files', entry.source);
		const targetRelPath = rewriteModuleTargetPath(entry.target, project);
		const destPath = join(root, targetRelPath);
		const raw = readFileSync(sourcePath, 'utf8');
		const content = rewriteModuleContent(raw, project.name);

		const existing = readCurrent(destPath);
		if (existing === undefined) {
			pending.set(destPath, content);
			return { kind: 'create', sourcePath, targetRelPath, destPath, content };
		}
		if (existing.replace(/\r\n/g, '\n') === content.replace(/\r\n/g, '\n')) {
			return { kind: 'already-applied', sourcePath, targetRelPath, destPath, content };
		}
		if (force) pending.set(destPath, content);
		return {
			kind: force ? 'overwrite' : 'conflict',
			sourcePath,
			targetRelPath,
			destPath,
			content
		};
	});

	const patches: PlannedModulePatch[] = [];

	for (const patch of module.patches) {
		const targetRelPath = rewriteModuleTargetPath(patch.target, project);
		const destPath = join(root, targetRelPath);
		const skipIfMissing = patch.skipIfMissing ?? targetRelPath.startsWith('.github/workflows/');
		const currentContent = readCurrent(destPath);

		if (patch.kind === 'anchor') {
			const prefix = commentPrefixFor(targetRelPath, patch.commentStyle);
			// The slot keeps the patches of one module in the same file apart.
			const slot = patch.anchor.slice(ANCHOR_PREFIX.length);
			const startMarker = `${prefix} ${ANCHOR_PREFIX}${module.id}:start ${slot}`;
			const endMarker = `${prefix} ${ANCHOR_PREFIX}${module.id}:end ${slot}`;
			const rewrittenContent = rewriteModuleContent(patch.content, project.name);
			const snippet = [startMarker, rewrittenContent, endMarker].join('\n');

			if (currentContent === undefined) {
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

			if (currentContent.split(/\r?\n/).some((line) => line.trim() === startMarker)) {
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
			const anchorIdx = findAnchorLine(lines, patch.anchor);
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
			let contentLines = rewrittenContent.split(/\r?\n/);
			if (patch.dedupeTomlKeys) {
				let tableStart = 0;
				for (let i = anchorIdx - 1; i >= 0; i -= 1) {
					if (/^\s*\[/.test(lines[i])) {
						tableStart = i + 1;
						break;
					}
				}
				let tableEnd = lines.length;
				for (let i = anchorIdx + 1; i < lines.length; i += 1) {
					if (/^\s*\[/.test(lines[i])) {
						tableEnd = i;
						break;
					}
				}
				const tableKeys = new Map<string, string>();
				const keyRe = /^\s*([A-Za-z0-9_-]+)\s*=/;
				for (let i = tableStart; i < tableEnd; i += 1) {
					const trimmed = lines[i].trim();
					if (!trimmed || trimmed.startsWith('#')) continue;
					const m = keyRe.exec(trimmed);
					if (m && !tableKeys.has(m[1])) {
						tableKeys.set(m[1], trimmed);
					}
				}
				const kept: string[] = [];
				let conflict: { key: string; existing: string } | null = null;
				for (const line of contentLines) {
					const trimmed = line.trim();
					const m = keyRe.exec(trimmed);
					if (!m) {
						kept.push(line);
						continue;
					}
					const existing = tableKeys.get(m[1]);
					if (existing === undefined) {
						kept.push(line);
					} else if (existing === trimmed) {
						// Exact match already present in this TOML table — skip duplicate key.
					} else {
						conflict = { key: m[1], existing };
						break;
					}
				}
				if (conflict) {
					patches.push({
						kind: 'manual',
						targetRelPath,
						destPath,
						detail: `existing key "${conflict.key}" differs in ${targetRelPath}`,
						manual: {
							target: targetRelPath,
							anchor: patch.anchor,
							reason: `Key "${conflict.key}" already exists in "${targetRelPath}" with a different value (${conflict.existing}).`,
							snippet
						}
					});
					continue;
				}
				contentLines = kept;
			}
			if (patch.ensureTrailingComma) {
				ensureCommaOnPreviousCodeLine(lines, anchorIdx, prefix);
			}
			// Biome sorts imports up to the next comment that is followed by a blank line. Without that line it
			// reports the new import as unsorted, and its fix moves other imports between the markers.
			const isImportBlock = targetRelPath.endsWith('.ts') && /^import\b/.test(rewrittenContent);
			const blockLines = [
				`${indent}${startMarker}`,
				...(isImportBlock ? [''] : []),
				...contentLines.map((line) => (line.length > 0 ? `${indent}${line}` : '')),
				`${indent}${endMarker}`
			];
			lines.splice(anchorIdx, 0, ...blockLines);
			const nextContent = lines.join(eol);
			pending.set(destPath, nextContent);
			patches.push({
				kind: 'patch',
				targetRelPath,
				destPath,
				nextContent,
				detail: `insert before "${patch.anchor}"`
			});
		} else {
			const snippet = `${patch.path.join('.')} = ${JSON.stringify(patch.value)}`;
			if (currentContent === undefined) {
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
				const eol = currentContent.includes('\r\n') ? '\r\n' : '\n';
				const nextContent = `${stringifyJsonLike(currentContent, parsed)}\n`.replace(/\n/g, eol);
				pending.set(destPath, nextContent);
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

	for (const [label, entries] of [
		['Created', result.created],
		['Overwritten', result.overwritten],
		['Patched', result.patched],
		['Already applied', result.alreadyApplied],
		['Skipped optional', result.skippedOptional]
	] as const) {
		if (entries.length === 0) continue;
		lines.push(`  ${label}:`);
		for (const entry of entries) {
			lines.push(`    - ${entry}`);
		}
	}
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
