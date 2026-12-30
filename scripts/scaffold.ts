#!/usr/bin/env bun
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
import { dirname, join, relative, resolve } from 'node:path';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { runAddCli } from './add.ts';
import {
	type ArchitectureVariant,
	type CloudProvider,
	runInit,
	validateAppName,
	validateCloud,
	validateVariant,
	type WebLockfileCommandRunner
} from './init.ts';
import {
	ARAT_MANIFEST_FILENAME,
	collectPostInstallCommands,
	parseWithModulesArg
} from './modules.ts';
import {
	UPSTREAM_FEEDBACK_SKILL_NAME,
	UPSTREAM_FEEDBACK_SKILL_PATH,
	upsertManagedAgentsSection
} from './upstream-feedback.ts';

export type ScaffoldTarget = 'web' | 'native' | 'both' | 'desktop-local';
export type ScaffoldPlatforms = 'all' | 'desktop' | 'mobile';

export interface ScaffoldOptions {
	target: ScaffoldTarget;
	variant?: ArchitectureVariant;
	cloud?: CloudProvider;
	platforms?: ScaffoldPlatforms;
	name?: string;
	keepApi?: boolean;
	withModules?: string[];
	withCi: boolean;
	withDocs: boolean;
	force: boolean;
	dryRun: boolean;
	yes: boolean;
	destDir: string;
	templateRoot: string;
	/** Injectable command runner for `apps/web/bun.lock` refresh (primarily for testing). */
	lockfileRunner?: WebLockfileCommandRunner;
}

export interface ParsedScaffoldArgs {
	target?: string;
	variant?: string;
	cloud?: string;
	platforms?: string;
	name?: string;
	dir?: string;
	keepApi: boolean;
	withModules?: string;
	withCi: boolean;
	withDocs: boolean;
	force: boolean;
	dryRun: boolean;
	yes: boolean;
	help: boolean;
}

export interface PlannedCopyAction {
	kind: 'create' | 'overwrite' | 'update' | 'skip';
	relPath: string;
	srcPath?: string;
	symlinkTarget?: string;
	content?: string;
	detail?: string;
	destPath: string;
}

export interface SymlinkOrCopyOptions {
	/** Directory (or file) to copy when symlink creation fails with a permission/support error. */
	fallbackSrcPath?: string;
	/** Remove an existing destination entry before creating the symlink or fallback copy. */
	force?: boolean;
	/** Injectable symlink creator for testing fallback behavior. */
	symlinkFn?: typeof symlinkSync;
}

export interface SymlinkOrCopyResult {
	mode: 'symlink' | 'copy';
}

export interface ScaffoldResult {
	actions: PlannedCopyAction[];
	created: number;
	updated: number;
	overwritten: number;
	skipped: number;
	warnings: string[];
}

export const CLAUDE_FEEDBACK_SKILL_PATH = `.claude/skills/${UPSTREAM_FEEDBACK_SKILL_NAME}`;
export const CLAUDE_FEEDBACK_SKILL_TARGET = `../../.agents/skills/${UPSTREAM_FEEDBACK_SKILL_NAME}`;
export const WEB_AGENT_SKILLS_DIR = 'apps/web/.agents/skills';
export const WEB_CLAUDE_SKILLS_DIR = 'apps/web/.claude/skills';
export const DESKTOP_LOCAL_AGENT_SKILLS_DIR = 'apps/desktop-local/.agents/skills';
export const DESKTOP_LOCAL_CLAUDE_SKILLS_DIR = 'apps/desktop-local/.claude/skills';

const SYMLINK_FALLBACK_ERROR_CODES = new Set(['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL', 'ENOSYS']);

const VALID_TARGETS: readonly ScaffoldTarget[] = ['web', 'native', 'both', 'desktop-local'];
const VALID_PLATFORMS: readonly ScaffoldPlatforms[] = ['all', 'desktop', 'mobile'];

const EXCLUDED_SEGMENTS = new Set([
	'.git',
	'.worktrees',
	'node_modules',
	'.svelte-kit',
	'.lambda',
	'.local-dev-data',
	'build',
	'dist',
	'.output',
	'target',
	'.gradle',
	'.terraform',
	'cdk.out',
	'test-reports',
	'test-results',
	'playwright-report',
	'.DS_Store'
]);

const HELP_TEXT = `Usage: bunx github:theta-mynd/agent-ready-app-template [options]

Scaffold selected components (web, native, both, or desktop-local) from
agent-ready-app-template into an existing or empty repository without overwriting
existing files by default.
Always places .agents/skills/arat-feedback/SKILL.md (plus .claude/skills/arat-feedback
for Claude Code) and upserts a managed feedback section in AGENTS.md (preserving
existing AGENTS.md content).

Options:
  --target <web|native|both|desktop-local>   Components to scaffold (prompted interactively if omitted)
  --variant <light|standard>                 Web architecture variant (required for web/both; disallowed for desktop-local)
  --cloud <gcp|aws|azure>                    Target cloud provider (default: gcp; disallowed for desktop-local)
  --platforms <all|desktop|mobile>           Native shell platforms for native/both (default: all)
  --name <slug>                              Optional app slug (3-18 lowercase alphanumeric/hyphen chars, e.g. my-app)
  --dir <path>                               Destination directory (default: current working directory)
  --keep-api                                 With --variant=light, keep apps/api/ and proto/ (disallowed for desktop-local)
  --with <m1,m2>                             With --variant=standard, install optional modules from modules/
  --with-ci                                  Also copy matching .github/workflows/*, .github/dependabot.yml, and .gitleaks.toml
  --with-docs                                Also copy full AGENTS.md, GEMINI.md, CLAUDE.md, and docs/
  --force                                    Overwrite existing files instead of skipping conflicts
  --dry-run                                  Preview planned file additions and conflicts without modifying anything
  -y, --yes                                  Skip interactive confirmation prompt
  -h, --help                                 Show this help message

Examples:
  bunx github:theta-mynd/agent-ready-app-template
  bunx github:theta-mynd/agent-ready-app-template --target=desktop-local --name=my-app --with-ci --yes
  bunx github:theta-mynd/agent-ready-app-template --target=web --variant=light --cloud=gcp --name=my-app --dry-run
  bunx github:theta-mynd/agent-ready-app-template --target=web --variant=light --cloud=aws --name=my-app --with-ci --yes
  bunx github:theta-mynd/agent-ready-app-template --target=web --variant=light --cloud=azure --name=my-app --with-ci --yes
  bunx github:theta-mynd/agent-ready-app-template --target=native --name=my-app --yes
  bunx github:theta-mynd/agent-ready-app-template --target=native --platforms=desktop --name=my-app --with-ci --yes
  bunx github:theta-mynd/agent-ready-app-template --target=both --variant=standard --cloud=azure --name=my-saas --with-ci --yes
`;

export function parseScaffoldArgs(argv: string[]): ParsedScaffoldArgs {
	const parsed: ParsedScaffoldArgs = {
		keepApi: false,
		withCi: false,
		withDocs: false,
		force: false,
		dryRun: false,
		yes: false,
		help: false
	};

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--') continue;
		if (arg === '-h' || arg === '--help') {
			parsed.help = true;
		} else if (arg === '--dry-run') {
			parsed.dryRun = true;
		} else if (arg === '-y' || arg === '--yes') {
			parsed.yes = true;
		} else if (arg === '--keep-api') {
			parsed.keepApi = true;
		} else if (arg === '--with-ci') {
			parsed.withCi = true;
		} else if (arg === '--with-docs') {
			parsed.withDocs = true;
		} else if (arg === '--force') {
			parsed.force = true;
		} else if (arg.startsWith('--target=')) {
			parsed.target = arg.slice('--target='.length);
		} else if (arg === '--target') {
			parsed.target = argv[++i];
		} else if (arg.startsWith('--variant=')) {
			parsed.variant = arg.slice('--variant='.length);
		} else if (arg === '--variant') {
			parsed.variant = argv[++i];
		} else if (arg.startsWith('--cloud=')) {
			parsed.cloud = arg.slice('--cloud='.length);
		} else if (arg === '--cloud') {
			parsed.cloud = argv[++i];
		} else if (arg.startsWith('--platforms=')) {
			parsed.platforms = arg.slice('--platforms='.length);
		} else if (arg === '--platforms') {
			parsed.platforms = argv[++i];
		} else if (arg.startsWith('--name=')) {
			parsed.name = arg.slice('--name='.length);
		} else if (arg === '--name') {
			parsed.name = argv[++i];
		} else if (arg.startsWith('--dir=')) {
			parsed.dir = arg.slice('--dir='.length);
		} else if (arg === '--dir') {
			parsed.dir = argv[++i];
		} else if (arg.startsWith('--with=')) {
			parsed.withModules = arg.slice('--with='.length);
		} else if (arg === '--with') {
			parsed.withModules = argv[++i] ?? '';
		} else {
			throw new Error(`Unknown option: ${arg}. Run with --help for usage.`);
		}
	}

	return parsed;
}

export function validateTarget(target: string | undefined): ScaffoldTarget {
	const normalized = target?.trim().toLowerCase();
	if (normalized && (VALID_TARGETS as readonly string[]).includes(normalized)) {
		return normalized as ScaffoldTarget;
	}
	throw new Error(
		`Invalid or missing --target "${target ?? ''}". Expected "web", "native", "both", or "desktop-local".`
	);
}

export function validatePlatforms(platforms: string | undefined): ScaffoldPlatforms {
	const normalized = (platforms ?? 'all').trim().toLowerCase();
	if ((VALID_PLATFORMS as readonly string[]).includes(normalized)) {
		return normalized as ScaffoldPlatforms;
	}
	throw new Error(
		`Invalid --platforms "${platforms}". Expected "all", "desktop", or "mobile".`
	);
}

export function assertValidScaffoldFlagCombination(
	target: ScaffoldTarget,
	flags: { cloud?: string; variant?: string; platforms?: string; keepApi?: boolean; withModules?: string }
): void {
	if (flags.withModules !== undefined) {
		if (target === 'desktop-local' || target === 'native') {
			throw new Error(`--with cannot be combined with --target=${target}.`);
		}
		if (flags.variant !== undefined && flags.variant.trim().toLowerCase() !== 'standard') {
			throw new Error('--with can only be used with --variant=standard.');
		}
	}
	if (target === 'web') {
		if (flags.platforms !== undefined) {
			throw new Error(
				'--platforms can only be used with --target=native or --target=both.'
			);
		}
		return;
	}
	if (target !== 'desktop-local') {
		return;
	}
	const invalid: string[] = [];
	if (flags.cloud !== undefined) invalid.push('--cloud');
	if (flags.variant !== undefined) invalid.push('--variant');
	if (flags.platforms !== undefined) invalid.push('--platforms');
	if (flags.keepApi) invalid.push('--keep-api');
	if (invalid.length > 0) {
		throw new Error(
			`${invalid.join(', ')} cannot be combined with --target=desktop-local (standalone local desktop app has no cloud provider, architecture variant, or backend API).`
		);
	}
}

const ANDROID_PROJECT_DIR = 'apps/native/src-tauri/gen/android/';

/**
 * Files that Gradle and the Tauri CLI write into the committed Android project, plus signing
 * material. They are gitignored, but a scaffold from a local checkout would copy them. `build/` and
 * `.gradle/` directories are already covered by `EXCLUDED_SEGMENTS`; do not match `app/build` by
 * prefix, because that also drops `app/build.gradle.kts`.
 */
const IGNORED_ANDROID_PROJECT_PATHS = [
	/^\.tauri(\/|$)/,
	/^tauri\.settings\.gradle$/,
	/^(app\/)?(local|key|keystore)\.properties$/,
	/^app\/(tauri\.build\.gradle\.kts|tauri\.properties|proguard-tauri\.pro)$/,
	/^app\/src\/main\/(jniLibs|assets\/resources)(\/|$)/,
	/^app\/src\/main\/assets\/tauri\.conf\.json$/,
	/^app\/src\/main\/(.+\/)?generated(\/|$)/,
	/\.(jks|keystore)$/
];

function isIgnoredAndroidProjectPath(normalizedRel: string): boolean {
	if (!normalizedRel.startsWith(ANDROID_PROJECT_DIR)) return false;
	const projectRel = normalizedRel.slice(ANDROID_PROJECT_DIR.length);
	return IGNORED_ANDROID_PROJECT_PATHS.some((pattern) => pattern.test(projectRel));
}

const APPLE_PROJECT_DIR = 'apps/native/src-tauri/gen/apple/';

/**
 * Files that Xcode and the Tauri CLI write into the committed Apple project. They are gitignored,
 * but a scaffold from a local checkout would copy them. `build/` is already covered by
 * `EXCLUDED_SEGMENTS`.
 */
const IGNORED_APPLE_PROJECT_PATHS = [
	/^\.tauri(\/|$)/,
	/^Externals(\/|$)/,
	/(^|\/)xcuserdata(\/|$)/,
	/^assets\/resources(\/|$)/,
	/^Pods(\/|$)/
];

function isIgnoredAppleProjectPath(normalizedRel: string): boolean {
	if (!normalizedRel.startsWith(APPLE_PROJECT_DIR)) return false;
	const projectRel = normalizedRel.slice(APPLE_PROJECT_DIR.length);
	return IGNORED_APPLE_PROJECT_PATHS.some((pattern) => pattern.test(projectRel));
}

function shouldIncludeTemplatePath(templateRoot: string, fullPath: string): boolean {
	const rel = relative(templateRoot, fullPath);
	if (!rel) return true;
	const parts = rel.split(/[\\/]/);

	for (const part of parts) {
		if (EXCLUDED_SEGMENTS.has(part)) return false;
	}

	const fileName = parts[parts.length - 1];
	if (fileName === '.terraform.lock.hcl') return false;
	if (fileName === '.env' || (fileName.startsWith('.env.') && fileName !== '.env.example')) {
		return false;
	}
	if (fileName.endsWith('.tfstate') || fileName.includes('.tfstate.')) return false;
	if (
		(fileName.endsWith('.tfvars') || fileName.endsWith('.tfvars.json')) &&
		!fileName.endsWith('.tfvars.example')
	) {
		return false;
	}
	const normalizedRel = rel.replace(/\\/g, '/');
	if (
		normalizedRel.startsWith('apps/native/src-tauri/gen/schemas') ||
		isIgnoredAndroidProjectPath(normalizedRel) ||
		isIgnoredAppleProjectPath(normalizedRel) ||
		normalizedRel.startsWith('apps/desktop-local/src-tauri/gen') ||
		normalizedRel.startsWith('apps/desktop-local/src-tauri/permissions/autogenerated') ||
		normalizedRel.startsWith('apps/desktop-local/src/lib/generated') ||
		normalizedRel.startsWith('apps/desktop-local/src/lib/paraglide') ||
		normalizedRel.startsWith('apps/desktop-local/project.inlang/cache')
	) {
		return false;
	}

	return true;
}

function getStagingRootEntries(options: ScaffoldOptions): string[] {
	const entries = new Set<string>();

	// Every target (web, native, both, desktop-local) uses Bun.
	entries.add('.bun-version');

	if (options.target === 'desktop-local') {
		entries.add('apps/desktop-local');
	}

	if (options.target === 'native' || options.target === 'both') {
		entries.add('apps/native');
	}

	if (options.target === 'web' || options.target === 'both') {
		entries.add('apps/web');
		entries.add('apps/api');
		entries.add('infra');
		entries.add('compose.yaml');
		entries.add('.dockerignore');
		entries.add('docker');
		entries.add('proto');
		entries.add('buf.yaml');
		entries.add('buf.gen.yaml');
		if (options.variant === 'standard' && options.withModules && options.withModules.length > 0) {
			entries.add('modules');
		}
	}

	if (options.withCi) {
		entries.add('.github/workflows');
		entries.add('.github/dependabot.yml');
		entries.add('.gitleaks.toml');
	}

	if (options.withDocs) {
		entries.add('AGENTS.md');
		entries.add('GEMINI.md');
		entries.add('CLAUDE.md');
		entries.add('docs');
	}

	return [...entries];
}

function getSelectedOutputEntries(options: ScaffoldOptions): string[] {
	const entries = new Set<string>();

	// Mandatory upstream feedback Agent Skill and pinned Bun version
	entries.add(UPSTREAM_FEEDBACK_SKILL_PATH);
	entries.add('.bun-version');

	if (options.target === 'desktop-local') {
		entries.add('apps/desktop-local');
	}

	if (options.target === 'native' || options.target === 'both') {
		entries.add('apps/native');
	}

	if (options.target === 'web' || options.target === 'both') {
		entries.add('apps/web');
		entries.add('infra');
		entries.add('compose.yaml');
		if (options.variant === 'standard') {
			entries.add('apps/api');
			entries.add('.dockerignore');
			entries.add('docker');
			entries.add('proto');
			entries.add('buf.yaml');
			entries.add('buf.gen.yaml');
			entries.add(ARAT_MANIFEST_FILENAME);
			if (options.withModules && options.withModules.length > 0) {
				entries.add('docs/modules');
			}
		} else if (options.keepApi) {
			entries.add('apps/api');
			entries.add('.dockerignore');
			entries.add('proto');
			entries.add('buf.yaml');
			entries.add('buf.gen.yaml');
		}
	}

	if (options.withCi) {
		entries.add('.gitleaks.toml');
		entries.add('.github/dependabot.yml');
		entries.add('.github/workflows/secret-scan.yml');
		if (options.target === 'desktop-local') {
			entries.add('.github/workflows/desktop-local-ci.yml');
		}
		if (options.target === 'native' || options.target === 'both') {
			const platforms = validatePlatforms(options.platforms);
			if (platforms !== 'mobile') {
				entries.add('.github/workflows/native-desktop-ci.yml');
			}
			if (platforms !== 'desktop') {
				entries.add('.github/workflows/native-mobile-ci.yml');
			}
		}
		if (options.target === 'web' || options.target === 'both') {
			entries.add('.github/workflows/web-app-ci.yml');
			if (options.variant === 'standard') {
				entries.add('.github/workflows/proto-stubs-ci.yml');
			}
			if (options.cloud === 'aws') {
				entries.add('.github/workflows/aws-cdk-ci.yml');
				if (options.variant === 'standard') {
					entries.add('.github/workflows/deploy-aws-standard.yml');
					entries.add('.github/workflows/rust-api-ci.yml');
				} else {
					entries.add('.github/workflows/deploy-aws-light.yml');
					if (options.keepApi) {
						entries.add('.github/workflows/rust-api-ci.yml');
					}
				}
			} else if (options.cloud === 'azure') {
				entries.add('.github/workflows/azure-bicep-ci.yml');
				if (options.variant === 'standard') {
					entries.add('.github/workflows/deploy-azure-standard.yml');
					entries.add('.github/workflows/rust-api-ci.yml');
				} else {
					entries.add('.github/workflows/deploy-azure-light.yml');
					if (options.keepApi) {
						entries.add('.github/workflows/rust-api-ci.yml');
					}
				}
			} else {
				entries.add('.github/workflows/terraform-validate.yml');
				if (options.variant === 'standard') {
					entries.add('.github/workflows/deploy-gcp-standard.yml');
					entries.add('.github/workflows/rust-api-ci.yml');
				} else {
					entries.add('.github/workflows/deploy-gcp.yml');
					if (options.keepApi) {
						entries.add('.github/workflows/rust-api-ci.yml');
					}
				}
			}
		}
	}

	if (options.withDocs) {
		// AGENTS.md is handled via managed section merging below
		entries.add('GEMINI.md');
		entries.add('CLAUDE.md');
		entries.add('docs');
	}

	return [...entries];
}

export function pathExistsOnDisk(targetPath: string): boolean {
	try {
		lstatSync(targetPath);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === 'ENOENT' || code === 'ENOTDIR') {
			return false;
		}
		throw err;
	}
}

export function createRelativeSymlinkOrCopy(
	symlinkTarget: string,
	destPath: string,
	options: SymlinkOrCopyOptions = {}
): SymlinkOrCopyResult {
	mkdirSync(dirname(destPath), { recursive: true });
	if (options.force && pathExistsOnDisk(destPath)) {
		rmSync(destPath, { recursive: true, force: true });
	}

	const fallbackCandidate =
		options.fallbackSrcPath && existsSync(options.fallbackSrcPath)
			? options.fallbackSrcPath
			: resolve(dirname(destPath), symlinkTarget);
	const symlinkType: 'dir' | 'file' =
		existsSync(fallbackCandidate) && !statSync(fallbackCandidate).isDirectory() ? 'file' : 'dir';

	const createSymlink = options.symlinkFn ?? symlinkSync;
	try {
		createSymlink(symlinkTarget, destPath, symlinkType);
		return { mode: 'symlink' };
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (!code || !SYMLINK_FALLBACK_ERROR_CODES.has(code)) {
			throw err;
		}
		if (existsSync(fallbackCandidate)) {
			cpSync(fallbackCandidate, destPath, {
				recursive: true,
				force: true,
				dereference: true
			});
			return { mode: 'copy' };
		}
		throw err;
	}
}

function collectFilesRecursively(baseDir: string, entryRelPath: string): string[] {
	const fullPath = join(baseDir, entryRelPath);
	let st: ReturnType<typeof lstatSync>;
	try {
		st = lstatSync(fullPath);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === 'ENOENT' || code === 'ENOTDIR') return [];
		throw err;
	}

	if (st.isSymbolicLink() || !st.isDirectory()) {
		return [entryRelPath.replace(/\\/g, '/')];
	}

	const files: string[] = [];
	const children = readdirSync(fullPath).sort();
	for (const child of children) {
		if (child === 'node_modules') continue;
		const childRel = join(entryRelPath, child);
		files.push(...collectFilesRecursively(baseDir, childRel));
	}
	return files;
}

function isDirectorySelected(relDir: string, selectedEntries: ReadonlySet<string>): boolean {
	for (const entry of selectedEntries) {
		if (relDir === entry || relDir.startsWith(`${entry}/`)) {
			return true;
		}
	}
	return false;
}

interface ParsedDependabotBlock {
	text: string;
	ecosystem: string | null;
	/** Normalized `directory` / `directories` values; empty when they could not be read. */
	directories: string[];
}

interface ParsedDependabotConfig {
	/** Everything up to and including the `updates:` line. */
	header: string;
	/** Indentation of the `-` that starts each update entry (null when the list is empty). */
	itemIndent: string | null;
	blocks: ParsedDependabotBlock[];
	/** Raw text before the end of the `updates` list, trailing whitespace removed. */
	head: string;
	/** Top-level content that follows the `updates` list (for example `registries:`). */
	trailer: string;
}

export interface DependabotMergePlan {
	/** Merged file content, or null when the existing file cannot be merged safely. */
	content: string | null;
	/** `<ecosystem> <directory>` labels of the template entries that are not in the existing file. */
	missing: string[];
}

function leadingSpaces(line: string): number | null {
	const match = /^[ \t]*/.exec(line);
	const indent = match ? match[0] : '';
	return indent.includes('\t') ? null : indent.length;
}

function isBlankOrComment(line: string): boolean {
	return /^\s*(#.*)?$/.test(line);
}

function parseYamlScalar(raw: string): string | null {
	const value = raw.trim();
	const quoted = /^(?:"([^"\\]*)"|'([^']*)')\s*(?:#.*)?$/.exec(value);
	if (quoted) {
		return quoted[1] ?? quoted[2] ?? '';
	}
	const plain = value.replace(/\s+#.*$/, '').trim();
	if (!plain || /^[&*!|>{[%@`"'#]/.test(plain)) {
		return null;
	}
	return plain;
}

function normalizeDependabotDirectory(directory: string): string {
	const withLeadingSlash = directory.startsWith('/') ? directory : `/${directory}`;
	const withoutTrailingSlash = withLeadingSlash.replace(/\/+$/, '');
	return withoutTrailingSlash || '/';
}

function parseDependabotBlock(lines: string[], itemIndent: number): ParsedDependabotBlock {
	const text = lines.join('\n');
	const unknown: ParsedDependabotBlock = { text, ecosystem: null, directories: [] };

	const firstIndex = lines.findIndex((line) => !isBlankOrComment(line));
	if (firstIndex === -1) return unknown;
	const first = lines[firstIndex];
	const marker = /^-([ ]*)/.exec(first.slice(itemIndent));
	if (!marker) return unknown;

	// Rewrite `- key: value` as `  key: value` so every key of the entry sits at one column.
	const entryLines = lines.slice(firstIndex);
	entryLines[0] = `${' '.repeat(itemIndent + marker[0].length)}${first.slice(itemIndent + marker[0].length)}`;

	let keyColumn: number | null = null;
	let ecosystem: string | null = null;
	let directories: string[] | null = null;

	for (let i = 0; i < entryLines.length; i += 1) {
		const line = entryLines[i];
		if (isBlankOrComment(line)) continue;
		const indent = leadingSpaces(line);
		if (indent === null) return unknown;
		keyColumn ??= indent;
		if (indent !== keyColumn) continue;

		const keyMatch = /^([A-Za-z0-9_-]+):(?:[ \t]+(.*))?$/.exec(line.slice(indent));
		if (!keyMatch) continue;
		const key = keyMatch[1];
		const rawValue = (keyMatch[2] ?? '').trim();

		if (key === 'package-ecosystem') {
			ecosystem = parseYamlScalar(rawValue);
		} else if (key === 'directory') {
			const value = parseYamlScalar(rawValue);
			directories = value === null ? [] : [value];
		} else if (key === 'directories') {
			const values: Array<string | null> = [];
			const flow = /^\[(.*)\]\s*(?:#.*)?$/.exec(rawValue);
			if (flow) {
				for (const part of flow[1].split(',')) {
					if (part.trim()) values.push(parseYamlScalar(part));
				}
			} else if (!rawValue || rawValue.startsWith('#')) {
				for (let j = i + 1; j < entryLines.length; j += 1) {
					const next = entryLines[j];
					if (isBlankOrComment(next)) continue;
					const nextIndent = leadingSpaces(next);
					if (nextIndent === null || nextIndent < keyColumn) break;
					const item = /^-[ ]+(.*)$/.exec(next.slice(nextIndent));
					if (!item) {
						if (nextIndent > keyColumn) values.push(null);
						break;
					}
					values.push(parseYamlScalar(item[1]));
				}
			} else {
				values.push(null);
			}
			directories = values.every((value): value is string => value !== null) ? values : [];
		}
	}

	if (!ecosystem || !directories || directories.length === 0) {
		return unknown;
	}
	return { text, ecosystem, directories: directories.map(normalizeDependabotDirectory) };
}

function parseDependabotConfig(rawContent: string): ParsedDependabotConfig | null {
	const lines = rawContent.replace(/\r\n/g, '\n').split('\n');
	const updatesIndex = lines.findIndex((line) => /^updates:[ \t]*(#.*)?$/.test(line));
	if (updatesIndex === -1) {
		return null;
	}

	// The list ends where the next top-level key starts; comments right above that key stay with it.
	let endIndex = lines.length;
	for (let i = updatesIndex + 1; i < lines.length; i += 1) {
		if (/^[^\s#-]/.test(lines[i])) {
			endIndex = i;
			break;
		}
	}
	while (endIndex - 1 > updatesIndex && /^(\s*|#.*)$/.test(lines[endIndex - 1])) {
		endIndex -= 1;
	}

	const header = lines.slice(0, updatesIndex + 1).join('\n');
	const head = lines.slice(0, endIndex).join('\n').replace(/\s+$/, '');
	const trailer = lines.slice(endIndex).join('\n').replace(/\s+$/, '');

	const body = lines.slice(updatesIndex + 1, endIndex);
	let itemIndent: number | null = null;
	const groups: string[][] = [];
	let pending: string[] = [];

	for (const line of body) {
		if (isBlankOrComment(line)) {
			pending.push(line);
			continue;
		}
		const indent = leadingSpaces(line);
		if (indent === null) return null;
		if (itemIndent === null) {
			if (!/^-(?: |$)/.test(line.slice(indent))) return null;
			itemIndent = indent;
		}
		if (indent === itemIndent && /^-(?: |$)/.test(line.slice(indent))) {
			// Comments directly above an entry belong to that entry.
			groups.push([...pending, line]);
			pending = [];
			continue;
		}
		if (indent <= itemIndent) return null;
		groups[groups.length - 1].push(...pending, line);
		pending = [];
	}

	const blocks = groups.map((group) => {
		while (group.length > 0 && !group[0].trim()) group.shift();
		while (group.length > 0 && !group[group.length - 1].trim()) group.pop();
		return parseDependabotBlock(group, itemIndent ?? 0);
	});

	return {
		header,
		itemIndent: itemIndent === null ? null : ' '.repeat(itemIndent),
		blocks,
		head,
		trailer
	};
}

function dependabotDirectoryCovers(pattern: string, directory: string): boolean {
	if (!pattern.includes('*')) {
		return pattern === directory;
	}
	const source = pattern
		.split(/(\*\*|\*)/)
		.map((part) =>
			part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
		)
		.join('');
	return new RegExp(`^${source}$`).test(directory);
}

function reindentDependabotBlock(text: string, fromIndent: string, toIndent: string): string {
	if (fromIndent === toIndent) return text;
	return text
		.split('\n')
		.map((line) => {
			if (!line.trim()) return '';
			return line.startsWith(fromIndent)
				? `${toIndent}${line.slice(fromIndent.length)}`
				: `${toIndent}${line.trimStart()}`;
		})
		.join('\n');
}

type YamlParser = (input: string) => unknown;

function getYamlParser(): YamlParser | null {
	const yaml = (globalThis as { Bun?: { YAML?: { parse?: YamlParser } } }).Bun?.YAML;
	return yaml && typeof yaml.parse === 'function'
		? (input) => (yaml.parse as YamlParser)(input)
		: null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Last line of defence for a merge: the result must still be valid YAML, keep everything the
 * existing file had, and gain exactly the appended entries. Runtimes without a YAML parser
 * rely on the structural checks in `parseDependabotConfig` alone.
 */
function isLosslessDependabotMerge(existing: string, merged: string, added: number): boolean {
	const parse = getYamlParser();
	if (!parse) return true;
	try {
		const before = parse(existing);
		const after = parse(merged);
		if (!isPlainRecord(before) || !isPlainRecord(after)) return false;
		const beforeUpdates = before.updates ?? [];
		const afterUpdates = after.updates;
		if (!Array.isArray(beforeUpdates) || !Array.isArray(afterUpdates)) return false;
		if (afterUpdates.length !== beforeUpdates.length + added) return false;
		if (
			JSON.stringify(afterUpdates.slice(0, beforeUpdates.length)) !== JSON.stringify(beforeUpdates)
		) {
			return false;
		}
		const withoutUpdates = (doc: Record<string, unknown>) =>
			JSON.stringify(Object.entries(doc).filter(([key]) => key !== 'updates'));
		return withoutUpdates(after) === withoutUpdates(before);
	} catch {
		return false;
	}
}

export function filterDependabotConfigForStaging(
	content: string,
	stagingDir: string,
	selectedEntries: ReadonlySet<string>
): string {
	const parsed = parseDependabotConfig(content);
	if (!parsed || parsed.blocks.length === 0) {
		return content;
	}

	const keptBlocks: string[] = [];

	for (const block of parsed.blocks) {
		if (block.directories.length === 0) {
			keptBlocks.push(block.text);
			continue;
		}
		const ecosystem = block.ecosystem?.toLowerCase();
		if (block.directories.includes('/')) {
			if (
				ecosystem === 'github-actions' ||
				((ecosystem === 'bun' || ecosystem === 'npm') &&
					existsSync(join(stagingDir, 'package.json'))) ||
				(ecosystem === 'docker' && existsSync(join(stagingDir, 'Dockerfile'))) ||
				(ecosystem !== undefined &&
					ecosystem !== 'bun' &&
					ecosystem !== 'npm' &&
					ecosystem !== 'docker')
			) {
				keptBlocks.push(block.text);
			}
			continue;
		}
		const keep = block.directories.some((directory) => {
			const relDir = directory.replace(/^\/+/, '');
			if (!isDirectorySelected(relDir, selectedEntries) || !existsSync(join(stagingDir, relDir))) {
				return false;
			}
			if (ecosystem === 'docker') {
				return existsSync(join(stagingDir, relDir, 'Dockerfile'));
			}
			return true;
		});
		if (keep) {
			keptBlocks.push(block.text);
		}
	}

	const trailer = parsed.trailer ? `\n${parsed.trailer}\n` : '';
	return `${parsed.header}\n${keptBlocks.join('\n\n')}\n${trailer}`;
}

/**
 * Plans how to add the template's update entries to an existing `.github/dependabot.yml`.
 * Entries are compared by ecosystem and directory, existing entries are left as written,
 * and new entries are inserted at the end of the `updates` list using the file's own
 * indentation. `content` is null when the file's shape is not understood well enough to
 * edit it without risk; `missing` then lists what to add by hand.
 */
export function planDependabotMerge(existing: string, incoming: string): DependabotMergePlan {
	const parsedIncoming = parseDependabotConfig(incoming);
	if (!parsedIncoming || parsedIncoming.blocks.some((block) => !block.ecosystem)) {
		return { content: null, missing: [] };
	}
	const describe = (block: ParsedDependabotBlock) =>
		`${block.ecosystem} ${block.directories.join(', ')}`;

	const parsedExisting = parseDependabotConfig(existing);
	if (!parsedExisting || parsedExisting.blocks.some((block) => !block.ecosystem)) {
		return { content: null, missing: parsedIncoming.blocks.map(describe) };
	}

	const covered = parsedExisting.blocks.map((block) => ({
		ecosystem: (block.ecosystem as string).toLowerCase(),
		directories: block.directories
	}));
	const isCovered = (ecosystem: string, directory: string) =>
		covered.some(
			(entry) =>
				entry.ecosystem === ecosystem &&
				entry.directories.some((pattern) => dependabotDirectoryCovers(pattern, directory))
		);

	const missingBlocks: ParsedDependabotBlock[] = [];
	for (const block of parsedIncoming.blocks) {
		const ecosystem = (block.ecosystem as string).toLowerCase();
		if (block.directories.every((directory) => isCovered(ecosystem, directory))) continue;
		missingBlocks.push(block);
		covered.push({ ecosystem, directories: block.directories });
	}

	if (missingBlocks.length === 0) {
		return { content: existing, missing: [] };
	}
	const missing = missingBlocks.map(describe);

	const fromIndent = parsedIncoming.itemIndent ?? '';
	const toIndent = parsedExisting.itemIndent ?? fromIndent;
	const appended = missingBlocks
		.map((block) => reindentDependabotBlock(block.text, fromIndent, toIndent))
		.join('\n\n');
	const separator = parsedExisting.blocks.length === 0 ? '\n' : '\n\n';
	const trailer = parsedExisting.trailer ? `\n${parsedExisting.trailer}\n` : '';
	let merged = `${parsedExisting.head}${separator}${appended}\n${trailer}`;
	if (existing.includes('\r\n')) {
		merged = merged.replace(/\n/g, '\r\n');
	}

	if (!isLosslessDependabotMerge(existing, merged, missingBlocks.length)) {
		return { content: null, missing };
	}
	return { content: merged, missing };
}

export function mergeDependabotConfigs(existing: string, incoming: string): string | null {
	return planDependabotMerge(existing, incoming).content;
}

interface PreparedStagingTree {
	stagingDir: string;
	warnings: string[];
}

function createPreparedStagingTree(options: ScaffoldOptions): PreparedStagingTree {
	const templateRoot = realpathSync(resolve(options.templateRoot));
	const stagingDir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-ready-app-scaffold-')));
	const warnings: string[] = [];

	try {
		for (const rel of getStagingRootEntries(options)) {
			const src = join(templateRoot, rel);
			if (!existsSync(src)) continue;
			const dest = join(stagingDir, rel);
			mkdirSync(dirname(dest), { recursive: true });
			try {
				cpSync(src, dest, {
					recursive: true,
					verbatimSymlinks: true,
					filter: (p) => shouldIncludeTemplatePath(templateRoot, p)
				});
			} catch (err) {
				const code = (err as NodeJS.ErrnoException)?.code;
				if (!code || !SYMLINK_FALLBACK_ERROR_CODES.has(code)) {
					throw err;
				}
				rmSync(dest, { recursive: true, force: true });
				cpSync(src, dest, {
					recursive: true,
					dereference: true,
					filter: (p) => shouldIncludeTemplatePath(templateRoot, p)
				});
			}
		}

		if (options.target === 'desktop-local') {
			runInit({
				target: 'desktop-local',
				name: options.name,
				dryRun: false,
				yes: true,
				rootDir: stagingDir,
				skipLockfileSync: true,
				onWarning: (warning) => warnings.push(warning),
				lockfileRunner: options.lockfileRunner
			});
		} else {
			runInit({
				target: 'cloud',
				variant: options.variant ?? 'light',
				cloud: options.cloud ?? 'gcp',
				native: options.target === 'web' ? 'none' : validatePlatforms(options.platforms),
				name: options.name,
				keepApi: options.variant === 'light' ? Boolean(options.keepApi) : false,
				withModules: options.variant === 'standard' ? options.withModules : undefined,
				templateVersion: (() => {
					const pkgPath = join(templateRoot, 'package.json');
					if (!existsSync(pkgPath)) return undefined;
					try {
						const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
						return typeof pkg.version === 'string' ? pkg.version : undefined;
					} catch {
						return undefined;
					}
				})(),
				dryRun: false,
				yes: true,
				rootDir: stagingDir,
				skipLockfileSync: options.dryRun,
				onWarning: (warning) => warnings.push(warning),
				lockfileRunner: options.lockfileRunner
			});
		}

		if (options.withCi) {
			const dependabotPath = join(stagingDir, '.github/dependabot.yml');
			if (existsSync(dependabotPath)) {
				const raw = readFileSync(dependabotPath, 'utf8');
				const selected = new Set(getSelectedOutputEntries(options));
				writeFileSync(
					dependabotPath,
					filterDependabotConfigForStaging(raw, stagingDir, selected),
					'utf8'
				);
			}
		}

		return { stagingDir, warnings };
	} catch (err) {
		rmSync(stagingDir, { recursive: true, force: true });
		throw err;
	}
}

function assertSafeDestination(templateRoot: string, destDir: string): void {
	const resolvedTemplate = realpathSync(resolve(templateRoot));
	const resolvedDest = existsSync(destDir) ? realpathSync(resolve(destDir)) : resolve(destDir);
	if (resolvedDest === resolvedTemplate) {
		throw new Error(
			'Destination directory points to the template repository itself. Run this CLI from another directory (or pass --dir <path>), or use `bun run init` for in-place initialization.'
		);
	}
}

function planManagedAgentsAction(
	stagingDir: string,
	destRoot: string,
	options: ScaffoldOptions
): PlannedCopyAction | null {
	const relPath = 'AGENTS.md';
	const destPath = join(destRoot, relPath);
	const stagedAgentsPath = join(stagingDir, relPath);
	const destExists = existsSync(destPath);
	// The manifest of an earlier Standard scaffold counts, too, e.g. when only `native` is added now.
	const optionalModules =
		existsSync(join(stagingDir, ARAT_MANIFEST_FILENAME)) ||
		existsSync(join(destRoot, ARAT_MANIFEST_FILENAME));

	if (!destExists) {
		const content =
			options.withDocs && existsSync(stagedAgentsPath)
				? readFileSync(stagedAgentsPath, 'utf8')
				: upsertManagedAgentsSection(null, { optionalModules });
		return {
			kind: 'create',
			relPath,
			content,
			detail: 'managed upstream template feedback section',
			destPath
		};
	}

	if (options.withDocs && options.force && existsSync(stagedAgentsPath)) {
		return {
			kind: 'overwrite',
			relPath,
			content: readFileSync(stagedAgentsPath, 'utf8'),
			destPath
		};
	}

	const existing = readFileSync(destPath, 'utf8');
	const updated = upsertManagedAgentsSection(existing, { optionalModules });
	if (updated === existing) {
		return null;
	}

	return {
		kind: 'update',
		relPath,
		content: updated,
		detail: 'upsert managed upstream template feedback section',
		destPath
	};
}

function planDependabotAction(
	stagingDir: string,
	destRoot: string,
	options: ScaffoldOptions
): PlannedCopyAction | null {
	if (!options.withCi) {
		return null;
	}

	const relPath = '.github/dependabot.yml';
	const stagedPath = join(stagingDir, relPath);
	if (!existsSync(stagedPath)) {
		return null;
	}

	const destPath = join(destRoot, relPath);
	const stagedContent = readFileSync(stagedPath, 'utf8');

	if (!existsSync(destPath)) {
		return {
			kind: 'create',
			relPath,
			content: stagedContent,
			destPath
		};
	}

	if (options.force) {
		return {
			kind: 'overwrite',
			relPath,
			content: stagedContent,
			destPath
		};
	}

	const existing = readFileSync(destPath, 'utf8');
	const plan = planDependabotMerge(existing, stagedContent);
	if (plan.content === null) {
		const entries = plan.missing.length > 0 ? `: ${plan.missing.join('; ')}` : '';
		return {
			kind: 'skip',
			relPath,
			srcPath: stagedPath,
			detail: `could not merge automatically; add these update entries by hand if they are missing${entries}`,
			destPath
		};
	}
	if (plan.content === existing) {
		return null;
	}

	return {
		kind: 'update',
		relPath,
		content: plan.content,
		detail: `merge missing Dependabot update entries: ${plan.missing.join('; ')}`,
		destPath
	};
}

function planClaudeFeedbackSkillAction(
	stagingDir: string,
	destRoot: string,
	options: ScaffoldOptions
): PlannedCopyAction | null {
	const stagedSkillDir = dirname(join(stagingDir, UPSTREAM_FEEDBACK_SKILL_PATH));
	if (!existsSync(stagedSkillDir)) {
		return null;
	}

	const relPath = CLAUDE_FEEDBACK_SKILL_PATH;
	const destPath = join(destRoot, relPath);
	const alreadyExists = pathExistsOnDisk(destPath);
	const kind: PlannedCopyAction['kind'] = !alreadyExists
		? 'create'
		: options.force
			? 'overwrite'
			: 'skip';

	return {
		kind,
		relPath,
		srcPath: stagedSkillDir,
		symlinkTarget: CLAUDE_FEEDBACK_SKILL_TARGET,
		destPath
	};
}

function planAppClaudeSkillActions(
	stagingDir: string,
	destRoot: string,
	agentSkillsDir: string,
	claudeSkillsDir: string,
	force: boolean
): PlannedCopyAction[] {
	const stagedSkillsDir = join(stagingDir, agentSkillsDir);
	if (!existsSync(stagedSkillsDir)) {
		return [];
	}

	const actions: PlannedCopyAction[] = [];
	for (const name of readdirSync(stagedSkillsDir).sort()) {
		const stagedSkillDir = join(stagedSkillsDir, name);
		if (!statSync(stagedSkillDir).isDirectory()) continue;

		const relPath = `${claudeSkillsDir}/${name}`;
		const destPath = join(destRoot, relPath);
		const kind: PlannedCopyAction['kind'] = !pathExistsOnDisk(destPath)
			? 'create'
			: force
				? 'overwrite'
				: 'skip';
		actions.push({
			kind,
			relPath,
			srcPath: stagedSkillDir,
			symlinkTarget: `../../.agents/skills/${name}`,
			destPath
		});
	}
	return actions;
}

/**
 * Plans `apps/web/.claude/skills/<name>` -> `../../.agents/skills/<name>` for every bundled web skill.
 *
 * The links are planned from the canonical skill directories instead of from the template's committed
 * symlinks, because those symlinks do not reach the CLI on every path: a package-manager extraction of
 * the GitHub tarball (`bunx github:...`) leaves `apps/web/.claude/skills/` empty, and a checkout with
 * `core.symlinks=false` turns each link into a small text file.
 */
export function planWebClaudeSkillActions(
	stagingDir: string,
	destRoot: string,
	options: Pick<ScaffoldOptions, 'target' | 'force'>
): PlannedCopyAction[] {
	if (options.target !== 'web' && options.target !== 'both') {
		return [];
	}
	return planAppClaudeSkillActions(
		stagingDir,
		destRoot,
		WEB_AGENT_SKILLS_DIR,
		WEB_CLAUDE_SKILLS_DIR,
		options.force
	);
}

/**
 * Plans `apps/desktop-local/.claude/skills/<name>` -> `../../.agents/skills/<name>` for every
 * bundled desktop-local skill (mirrors `planWebClaudeSkillActions`).
 */
export function planDesktopLocalClaudeSkillActions(
	stagingDir: string,
	destRoot: string,
	options: Pick<ScaffoldOptions, 'target' | 'force'>
): PlannedCopyAction[] {
	if (options.target !== 'desktop-local') {
		return [];
	}
	return planAppClaudeSkillActions(
		stagingDir,
		destRoot,
		DESKTOP_LOCAL_AGENT_SKILLS_DIR,
		DESKTOP_LOCAL_CLAUDE_SKILLS_DIR,
		options.force
	);
}

function planScaffoldFromStaging(stagingDir: string, options: ScaffoldOptions): PlannedCopyAction[] {
	const destRoot = resolve(options.destDir);
	const selectedEntries = getSelectedOutputEntries(options);
	const relFiles = new Set<string>();

	for (const entry of selectedEntries) {
		for (const file of collectFilesRecursively(stagingDir, entry)) {
			if (file === '.github/dependabot.yml') continue;
			relFiles.add(file);
		}
	}

	// App skill links are planned from the canonical directories below, so whatever the staged
	// template holds at those paths (a symlink, a text stub, or a dereferenced copy) is not copied.
	const appClaudeSkillActions = [
		...planWebClaudeSkillActions(stagingDir, destRoot, options),
		...planDesktopLocalClaudeSkillActions(stagingDir, destRoot, options)
	];
	const appClaudeSkillPaths = appClaudeSkillActions.map((action) => action.relPath);

	const actions: PlannedCopyAction[] = [];
	for (const relPath of [...relFiles].sort()) {
		if (appClaudeSkillPaths.some((p) => relPath === p || relPath.startsWith(`${p}/`))) {
			continue;
		}
		const srcPath = join(stagingDir, relPath);
		const destPath = join(destRoot, relPath);
		const alreadyExists = pathExistsOnDisk(destPath);
		const kind: PlannedCopyAction['kind'] = !alreadyExists
			? 'create'
			: options.force
				? 'overwrite'
				: 'skip';
		if (lstatSync(srcPath).isSymbolicLink()) {
			const symlinkTarget = readlinkSync(srcPath);
			const resolvedTarget = resolve(dirname(srcPath), symlinkTarget);
			actions.push({
				kind,
				relPath,
				srcPath: existsSync(resolvedTarget) ? resolvedTarget : undefined,
				symlinkTarget,
				destPath
			});
		} else {
			actions.push({ kind, relPath, srcPath, destPath });
		}
	}

	actions.push(...appClaudeSkillActions);

	const claudeFeedbackAction = planClaudeFeedbackSkillAction(stagingDir, destRoot, options);
	if (claudeFeedbackAction) {
		actions.push(claudeFeedbackAction);
	}

	const dependabotAction = planDependabotAction(stagingDir, destRoot, options);
	if (dependabotAction) {
		actions.push(dependabotAction);
	}

	const agentsAction = planManagedAgentsAction(stagingDir, destRoot, options);
	if (agentsAction) {
		actions.push(agentsAction);
	}

	return actions;
}

function applyCopyActions(actions: PlannedCopyAction[], warnings: string[] = []): ScaffoldResult {
	let created = 0;
	let updated = 0;
	let overwritten = 0;
	let skipped = 0;

	for (const action of actions) {
		if (action.kind === 'skip') {
			skipped += 1;
			continue;
		}
		mkdirSync(dirname(action.destPath), { recursive: true });
		if (action.symlinkTarget !== undefined) {
			createRelativeSymlinkOrCopy(action.symlinkTarget, action.destPath, {
				fallbackSrcPath: action.srcPath,
				force: action.kind === 'overwrite'
			});
		} else if (action.content !== undefined) {
			writeFileSync(action.destPath, action.content, 'utf8');
		} else if (action.srcPath !== undefined) {
			cpSync(action.srcPath, action.destPath, { force: true });
		}

		if (action.kind === 'create') {
			created += 1;
		} else if (action.kind === 'update') {
			updated += 1;
		} else {
			overwritten += 1;
		}
	}

	return { actions, created, updated, overwritten, skipped, warnings };
}

function summarizeActions(actions: PlannedCopyAction[], warnings: string[] = []): ScaffoldResult {
	let created = 0;
	let updated = 0;
	let overwritten = 0;
	let skipped = 0;
	for (const action of actions) {
		if (action.kind === 'create') created += 1;
		else if (action.kind === 'update') updated += 1;
		else if (action.kind === 'overwrite') overwritten += 1;
		else skipped += 1;
	}
	return { actions, created, updated, overwritten, skipped, warnings };
}

export function runScaffold(options: ScaffoldOptions): ScaffoldResult {
	validateTarget(options.target);
	assertValidScaffoldFlagCombination(options.target, {
		cloud: options.cloud,
		variant: options.variant,
		platforms: options.platforms,
		keepApi: options.keepApi
	});
	if (options.platforms !== undefined) {
		validatePlatforms(options.platforms);
	}
	assertSafeDestination(options.templateRoot, options.destDir);
	const { stagingDir, warnings } = createPreparedStagingTree(options);

	try {
		const actions = planScaffoldFromStaging(stagingDir, options);
		if (options.dryRun) {
			return summarizeActions(actions, warnings);
		}
		return applyCopyActions(actions, warnings);
	} finally {
		rmSync(stagingDir, { recursive: true, force: true });
	}
}

async function promptMissingScaffoldOptions(
	parsed: ParsedScaffoldArgs,
	templateRoot: string
): Promise<ScaffoldOptions> {
	const isInteractive = Boolean(stdin.isTTY && stdout.isTTY);
	const destDir = resolve(parsed.dir ?? process.cwd());

	let targetStr = parsed.target;
	let variantStr = parsed.variant;
	let cloudStr = parsed.cloud;
	let platformsStr = parsed.platforms;
	let nameStr = parsed.name;
	let keepApi = parsed.keepApi;
	let withCi = parsed.withCi;
	let withDocs = parsed.withDocs;

	if (targetStr !== undefined) {
		const validatedTarget = validateTarget(targetStr);
		assertValidScaffoldFlagCombination(validatedTarget, {
			cloud: cloudStr,
			variant: variantStr,
			platforms: platformsStr,
			keepApi,
			withModules: parsed.withModules
		});
	}

	const normalizedTarget = targetStr?.trim().toLowerCase();
	const needsInteractivePrompt =
		!targetStr ||
		(!variantStr && normalizedTarget !== 'native' && normalizedTarget !== 'desktop-local');

	if (needsInteractivePrompt) {
		if (!isInteractive) {
			if (!targetStr) {
				throw new Error(
					'Non-interactive shell requires --target=<web|native|both|desktop-local>. Run with --help for usage.'
				);
			}
			throw new Error(
				'Non-interactive shell requires --variant=<light|standard> when --target is web or both. Run with --help for usage.'
			);
		}

		const rl = createInterface({ input: stdin, output: stdout });
		try {
			console.log('\nagent-ready-app-template scaffold CLI\n');
			if (!targetStr) {
				console.log(
					'  1) web           - SvelteKit app (apps/web) + IaC (infra/) + Compose (+ apps/api for Standard)'
				);
				console.log('  2) native        - Tauri v2 cloud-backed native shell only (apps/native)');
				console.log('  3) both          - Web + Tauri native shell');
				console.log(
					'  4) desktop-local - Standalone local-only Tauri v2 desktop app (apps/desktop-local; SQLite, no cloud)\n'
				);
				const targetAns = (
					await rl.question('Choose components to scaffold [web/native/both/desktop-local]: ')
				)
					.trim()
					.toLowerCase();
				targetStr =
					targetAns === '1'
						? 'web'
						: targetAns === '2'
							? 'native'
							: targetAns === '3'
								? 'both'
								: targetAns === '4'
									? 'desktop-local'
									: targetAns;
			}

			const validatedTarget = validateTarget(targetStr);
			assertValidScaffoldFlagCombination(validatedTarget, {
				cloud: cloudStr,
				variant: variantStr,
				platforms: platformsStr,
				keepApi
			});

			const needsCloudVariant = validatedTarget !== 'native' && validatedTarget !== 'desktop-local';

			if (needsCloudVariant && !cloudStr) {
				console.log('\n  1) gcp   - Google Cloud (Terraform)');
				console.log('  2) aws   - Amazon Web Services (AWS CDK)');
				console.log('  3) azure - Microsoft Azure (Azure Bicep + AVM)\n');
				const cloudAns = (
					await rl.question('Choose cloud provider [gcp/aws/azure] (default: gcp): ')
				)
					.trim()
					.toLowerCase();
				cloudStr =
					cloudAns === '' || cloudAns === '1'
						? 'gcp'
						: cloudAns === '2'
							? 'aws'
							: cloudAns === '3'
								? 'azure'
								: cloudAns;
			}

			if (needsCloudVariant && !variantStr) {
				const chosenCloud = validateCloud(cloudStr);
				if (chosenCloud === 'aws') {
					console.log(
						'\n  1) light    - CloudFront + Lambda Web Functions + Aurora DSQL + Cognito (<$10/mo)'
					);
					console.log(
						'  2) standard - CloudFront VPC Origin + ECS Fargate (BFF & Rust API) + Aurora PostgreSQL 18 RLS\n'
					);
				} else if (chosenCloud === 'azure') {
					console.log(
						'\n  1) light    - Azure Container Apps (Consumption) + Cosmos DB Serverless + Entra ID (<$10/mo)'
					);
					console.log(
						'  2) standard - Container Apps (BFF & internal Rust API) + VNet + PostgreSQL 18 Flexible Server RLS\n'
					);
				} else {
					console.log('\n  1) light    - Single-container Cloud Run + Cloud Firestore (<$10/mo)');
					console.log('  2) standard - Cloud Run BFF + Rust Connect RPC API + PostgreSQL 18 RLS\n');
				}
				const varAns = (await rl.question('Choose architecture variant [light/standard]: '))
					.trim()
					.toLowerCase();
				variantStr = varAns === '1' ? 'light' : varAns === '2' ? 'standard' : varAns;
			}

			if ((validatedTarget === 'native' || validatedTarget === 'both') && !platformsStr) {
				console.log('\n  1) all     - Desktop + Mobile (Android & iOS)');
				console.log('  2) desktop - Desktop only (prune gen/android, gen/apple, native-mobile-ci.yml)');
				console.log('  3) mobile  - Mobile only (prune native-desktop-ci.yml)\n');
				const platAns = (
					await rl.question('Choose native platforms [all/desktop/mobile] (default: all): ')
				)
					.trim()
					.toLowerCase();
				platformsStr =
					platAns === '' || platAns === '1'
						? 'all'
						: platAns === '2'
							? 'desktop'
							: platAns === '3'
								? 'mobile'
								: platAns;
			}

			if (!nameStr) {
				const nameAns = (
					await rl.question(
						'App slug (optional, 3-18 lowercase chars, Enter to keep agent-ready-app): '
					)
				).trim();
				if (nameAns) nameStr = nameAns;
			}

			if (needsCloudVariant && variantStr === 'light' && !keepApi) {
				const keepAns = (
					await rl.question('Keep apps/api/ & proto/ as reference examples? [y/N]: ')
				)
					.trim()
					.toLowerCase();
				keepApi = keepAns === 'y' || keepAns === 'yes';
			}

			if (!withCi) {
				const ciAns = (
					await rl.question('Also copy GitHub Actions workflows (.github/workflows/)? [y/N]: ')
				)
					.trim()
					.toLowerCase();
				withCi = ciAns === 'y' || ciAns === 'yes';
			}

			if (!withDocs) {
				const docsAns = (
					await rl.question('Also copy full AGENTS.md, GEMINI.md, CLAUDE.md, and docs/? [y/N]: ')
				)
					.trim()
					.toLowerCase();
				withDocs = docsAns === 'y' || docsAns === 'yes';
			}
		} finally {
			rl.close();
		}
	}

	const target = validateTarget(targetStr);
	assertValidScaffoldFlagCombination(target, {
		cloud: cloudStr,
		variant: variantStr,
		platforms: platformsStr,
		keepApi,
		withModules: parsed.withModules
	});
	const name = nameStr ? validateAppName(nameStr) : undefined;
	const withModules = parseWithModulesArg(parsed.withModules);

	if (target === 'desktop-local') {
		return {
			target,
			name,
			keepApi: false,
			withCi,
			withDocs,
			force: parsed.force,
			dryRun: parsed.dryRun,
			yes: parsed.yes,
			destDir,
			templateRoot
		};
	}

	const variant: ArchitectureVariant =
		target === 'native' ? 'light' : validateVariant(variantStr);
	const cloud = validateCloud(cloudStr);
	const platforms =
		target === 'web' ? undefined : validatePlatforms(platformsStr);

	return {
		target,
		variant,
		cloud,
		platforms,
		name,
		keepApi: target !== 'native' && variant === 'light' ? keepApi : false,
		withModules: withModules.length > 0 ? withModules : undefined,
		withCi,
		withDocs,
		force: parsed.force,
		dryRun: parsed.dryRun,
		yes: parsed.yes,
		destDir,
		templateRoot
	};
}

function groupPreviewLines(actions: PlannedCopyAction[]): string[] {
	const lines: string[] = [];
	const createDirs = new Map<string, number>();

	for (const action of actions) {
		if (action.kind === 'create') {
			const parts = action.relPath.split('/');
			const group =
				parts.length >= 3 && parts[0] === 'apps'
					? `apps/${parts[1]}/`
					: parts.length >= 2
						? `${parts[0]}/`
						: action.relPath;
			createDirs.set(group, (createDirs.get(group) ?? 0) + 1);
		}
	}

	for (const [top, count] of [...createDirs.entries()].sort()) {
		lines.push(
			top.endsWith('/')
				? `  [CREATE]    ${top} (${count} file${count === 1 ? '' : 's'})`
				: `  [CREATE]    ${top}`
		);
	}

	for (const action of actions) {
		if (action.kind === 'update') {
			lines.push(
				`  [UPDATE]    ${action.relPath}${action.detail ? ` (${action.detail})` : ''}`
			);
		} else if (action.kind === 'overwrite') {
			lines.push(`  [OVERWRITE] ${action.relPath}`);
		} else if (action.kind === 'skip') {
			lines.push(
				`  [SKIP]      ${action.relPath} (already exists; ${action.detail ?? 'pass --force to overwrite'})`
			);
		}
	}

	return lines;
}

async function main(): Promise<void> {
	const rawArgs = process.argv.slice(2);
	if (rawArgs[0] === 'add') {
		const code = await runAddCli(rawArgs.slice(1), resolve(import.meta.dir, '..'));
		if (code !== 0) process.exit(code);
		return;
	}
	const parsed = parseScaffoldArgs(rawArgs);
	if (parsed.help) {
		console.log(HELP_TEXT);
		return;
	}

	const templateRoot = resolve(import.meta.dir, '..');
	const options = await promptMissingScaffoldOptions(parsed, templateRoot);
	assertSafeDestination(options.templateRoot, options.destDir);

	const { stagingDir, warnings } = createPreparedStagingTree(options);
	try {
		const actions = planScaffoldFromStaging(stagingDir, options);
		const summary = summarizeActions(actions, warnings);

		const variantLabel =
			options.target === 'native' || options.target === 'desktop-local'
				? ''
				: `, variant="${options.variant}"`;
		const cloudLabel =
			options.target === 'desktop-local' ? '' : `, cloud="${options.cloud ?? 'gcp'}"`;
		const platformsLabel =
			options.target === 'native' || options.target === 'both'
				? `, platforms="${options.platforms ?? 'all'}"`
				: '';
		const nameLabel = options.name ? `, name="${options.name}"` : '';
		const flags = [
			options.keepApi ? '--keep-api' : '',
			options.withCi ? '--with-ci' : '',
			options.withDocs ? '--with-docs' : '',
			options.force ? '--force' : '',
			options.dryRun ? '[DRY RUN]' : ''
		]
			.filter(Boolean)
			.join(' ');

		console.log(
			`\nScaffold plan: target="${options.target}"${variantLabel}${cloudLabel}${platformsLabel}${nameLabel}${flags ? ` ${flags}` : ''}`
		);
		console.log(`Destination: ${options.destDir}\n`);

		for (const line of groupPreviewLines(actions)) {
			console.log(line);
		}

		console.log(
			`\nSummary: ${summary.created} to create, ${summary.updated} to update, ${summary.overwritten} to overwrite, ${summary.skipped} skipped (conflict).`
		);

		if (options.dryRun) {
			console.log('\nDry run complete. No files were modified.');
			return;
		}

		if (summary.created === 0 && summary.updated === 0 && summary.overwritten === 0) {
			console.log(
				'\nNothing to write (all target files already exist). Pass --force to overwrite.'
			);
			return;
		}

		if (!options.yes) {
			if (!stdin.isTTY || !stdout.isTTY) {
				throw new Error(
					'Refusing to write files in non-interactive mode without --yes (or --dry-run).'
				);
			}
			const rl = createInterface({ input: stdin, output: stdout });
			try {
				const confirm = (await rl.question('\nApply these changes? [y/N]: ')).trim().toLowerCase();
				if (confirm !== 'y' && confirm !== 'yes') {
					console.log('Aborted. No files were modified.');
					return;
				}
			} finally {
				rl.close();
			}
		}

		const result = applyCopyActions(actions, warnings);

		if (result.warnings.length > 0) {
			console.warn('');
			for (const warning of result.warnings) {
				console.warn(`Warning: ${warning}`);
			}
		}

		console.log(
			`\nScaffold complete! (${result.created} created, ${result.updated} updated, ${result.overwritten} overwritten, ${result.skipped} skipped)\n`
		);
		console.log('Next steps:');
		let step = 1;
		if (options.target === 'web' || options.target === 'both') {
			const localDatastoreLabel =
				options.variant === 'standard'
					? 'PostgreSQL 18'
					: options.cloud === 'aws'
						? 'PostgreSQL 18 (local Aurora DSQL substitute)'
						: options.cloud === 'azure'
							? 'Azure Cosmos DB Linux vNext Emulator'
							: 'Firestore Emulator';
			if (result.warnings.length > 0) {
				console.log(
					`  ${step++}. Sync apps/web/bun.lock (and commit it before pushing to CI), then verify apps/web:`
				);
				console.log(
					'       cd apps/web && bun install && bun --bun run check && bun --bun run test:unit'
				);
			} else {
				console.log(`  ${step++}. Install & verify apps/web:`);
				console.log(
					'       cd apps/web && bun install --frozen-lockfile && bun --bun run check && bun --bun run test:unit'
				);
			}
			console.log(`  ${step++}. Start local ${localDatastoreLabel}:`);
			console.log('       docker compose up -d');
			if (options.variant === 'light' && options.cloud === 'aws') {
				console.log(
					`  ${step++}. Copy apps/web/.env.example to apps/web/.env, apply the local schema migrations, and start the SvelteKit dev server (from apps/web):`
				);
				console.log('       bun run db:migrate:local && bun run --bun dev');
			} else {
				console.log(
					`  ${step++}. Copy apps/web/.env.example to apps/web/.env and start ${options.variant === 'standard' ? 'the Rust API + SvelteKit dev server' : 'the SvelteKit dev server'}.`
				);
			}
			if (options.cloud === 'aws') {
				console.log(`  ${step++}. Verify promoted AWS CDK infrastructure:`);
				console.log('       cd infra && bun install && bun run check && bun run test && bun run synth');
			} else if (options.cloud === 'azure') {
				console.log(`  ${step++}. Verify promoted Azure Bicep infrastructure:`);
				console.log('       az bicep build --file infra/main.bicep && az bicep lint --file infra/main.bicep');
			}
		}
		if (options.target === 'desktop-local') {
			console.log(`  ${step++}. Install & verify apps/desktop-local (Tauri v2 + SQLite):`);
			console.log(
				'       cd apps/desktop-local && bun install --frozen-lockfile && bun run check && bun run test:unit && bun run check:rust'
			);
			console.log(`  ${step++}. Launch the local desktop app:`);
			console.log('       cd apps/desktop-local && bun run dev');
			console.log(
				`  ${step++}. (Optional) Start the local Petstore API container for the /pets sample:`
			);
			console.log('       cd apps/desktop-local && bun run petstore:up');
		}
		if (options.target === 'native' || options.target === 'both') {
			console.log(`  ${step++}. Install & run native shell (Tauri v2):`);
			console.log('       cd apps/native && bun install && bun run dev');
			if (options.target === 'native') {
				console.log(
					'       (Set APP_URL=https://... to point the shell at an existing web app.)'
				);
			}
		}
		const moduleCommands = collectPostInstallCommands(
			options.withModules ?? [],
			join(options.templateRoot, 'modules'),
			options.cloud ?? 'gcp'
		);
		if (moduleCommands.length > 0) {
			console.log(
				`  ${step++}. Regenerate the files that the optional modules change, and commit them:`
			);
			for (const command of moduleCommands) {
				console.log(`       ${command}`);
			}
		}
		if (result.skipped > 0) {
			console.log(
				`  ${step}. Review the ${result.skipped} skipped conflicting file(s) listed above (re-run with --force if you want to overwrite them).`
			);
		}
	} finally {
		rmSync(stagingDir, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	main().catch((err: unknown) => {
		console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	});
}
