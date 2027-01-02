#!/usr/bin/env bun
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import {
	ARAT_MANIFEST_FILENAME,
	applyModuleAdd,
	collectPostInstallCommands,
	detectStandardProject,
	loadModuleCatalog,
	parseWithModulesArg,
	planModuleAdd,
	preserveModuleAnchorBlocks,
	readAratManifest,
	resolveModuleSelection,
	writeAratManifest
} from './modules.ts';
import {
	UPSTREAM_FEEDBACK_SKILL_NAME,
	UPSTREAM_FEEDBACK_SKILL_PATH,
	upsertManagedAgentsSection,
	upstreamFeedbackSkillContent
} from './upstream-feedback.ts';

export type InitTarget = 'cloud' | 'desktop-local';
export type ArchitectureVariant = 'light' | 'standard';
export type CloudProvider = 'gcp' | 'aws' | 'azure';
export type NativePlatforms = 'all' | 'desktop' | 'mobile' | 'none';

export interface WebLockfileCommandResult {
	exitCode: number | null;
	stdout?: string;
	stderr?: string;
	error?: unknown;
}

export type WebLockfileCommandRunner = (cmd: string[], cwd: string) => WebLockfileCommandResult;

export interface SyncWebLockfileOptions {
	/** Injectable command runner for testing (defaults to `Bun.spawnSync`). */
	runCommand?: WebLockfileCommandRunner;
	/** Bun executable to invoke (defaults to `process.execPath` under Bun, else `"bun"`). */
	bunExecutable?: string;
}

export interface SyncWebLockfileResult {
	status: 'synced' | 'skipped' | 'failed';
	warning?: string;
}

export interface InitOptions {
	target?: InitTarget;
	variant?: ArchitectureVariant;
	cloud?: CloudProvider;
	native?: NativePlatforms;
	name?: string;
	keepApi?: boolean;
	withModules?: string[];
	dryRun: boolean;
	yes: boolean;
	rootDir: string;
	/** Skip refreshing `apps/web/bun.lock` (e.g. during scaffold `--dry-run` staging). */
	skipLockfileSync?: boolean;
	/** Optional template version override for `.arat.json` (used by `scaffold.ts` staging). */
	templateVersion?: string;
	/** Optional callback invoked when a non-fatal warning occurs (defaults to `console.warn`). */
	onWarning?: (message: string) => void;
	/** Injectable command runner for `apps/web/bun.lock` refresh (primarily for testing). */
	lockfileRunner?: WebLockfileCommandRunner;
}

export interface ParsedCliArgs {
	target?: string;
	variant?: string;
	cloud?: string;
	native?: string;
	name?: string;
	keepApi: boolean;
	withModules?: string;
	dryRun: boolean;
	yes: boolean;
	help: boolean;
	rootDir?: string;
}

export interface PlannedAction {
	kind: 'delete' | 'write' | 'promote';
	path: string;
	detail: string;
	execute: () => void;
}

const APP_NAME_PATTERN = /^[a-z][a-z0-9-]{2,17}$/;
const SUPPORTED_TARGETS: readonly InitTarget[] = ['cloud', 'desktop-local'];
const SUPPORTED_CLOUDS: readonly CloudProvider[] = ['gcp', 'aws', 'azure'];
const SUPPORTED_NATIVE_PLATFORMS: readonly NativePlatforms[] = ['all', 'desktop', 'mobile', 'none'];

const HELP_TEXT = `Usage: bun run init -- [options]

Initialize this repository from agent-ready-app-template into a focused Cloud (Light/Standard)
or standalone Desktop Local project.

Options:
  --target <cloud|desktop-local>        Target application shape (default: cloud)
  --variant <light|standard>            Target architecture variant for --target=cloud (prompted if omitted)
  --cloud <gcp|aws|azure>               Target cloud provider for --target=cloud (default: gcp)
  --native <all|desktop|mobile|none>    Native shell platforms for --target=cloud (default: all)
  --name <slug>                         Optional app slug (3-18 lowercase alphanumeric/hyphen chars, e.g. my-app)
  --keep-api                            With --variant=light, keep apps/api/ and proto/ as reference examples
  --with <m1,m2>                        With --variant=standard, install optional modules from modules/
  --dry-run                             Preview planned file changes without modifying anything
  -y, --yes                             Skip interactive confirmation prompt
  --root <path>                         Override repository root directory (primarily for testing)
  -h, --help                            Show this help message

Examples:
  bun run init
  bun run init -- --target=desktop-local --name=my-local-app --dry-run
  bun run init -- --target=desktop-local --name=my-local-app --yes
  bun run init -- --variant=standard --cloud=gcp --name=my-saas-app --dry-run
  bun run init -- --variant=standard --cloud=gcp --name=my-saas-app --yes
  bun run init -- --variant=light --cloud=gcp --native=desktop --name=my-lean-app --yes
  bun run init -- --variant=light --cloud=gcp --native=none --name=my-web-app --yes
  bun run init -- --variant=light --cloud=aws --name=my-aws-app --yes
  bun run init -- --variant=standard --cloud=aws --name=my-aws-saas --yes
  bun run init -- --variant=light --cloud=azure --name=my-azure-app --yes
  bun run init -- --variant=standard --cloud=azure --name=my-azure-saas --yes
  bun run init -- --variant=light --keep-api --yes
`;

export function parseCliArgs(argv: string[]): ParsedCliArgs {
	const parsed: ParsedCliArgs = {
		keepApi: false,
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
		} else if (arg.startsWith('--native=')) {
			parsed.native = arg.slice('--native='.length);
		} else if (arg === '--native') {
			parsed.native = argv[++i];
		} else if (arg.startsWith('--name=')) {
			parsed.name = arg.slice('--name='.length);
		} else if (arg === '--name') {
			parsed.name = argv[++i];
		} else if (arg.startsWith('--with=')) {
			parsed.withModules = arg.slice('--with='.length);
		} else if (arg === '--with') {
			parsed.withModules = argv[++i] ?? '';
		} else if (arg.startsWith('--root=')) {
			parsed.rootDir = arg.slice('--root='.length);
		} else if (arg === '--root') {
			parsed.rootDir = argv[++i];
		} else {
			throw new Error(`Unknown option: ${arg}. Run with --help for usage.`);
		}
	}

	return parsed;
}

export function validateInitTarget(target: string | undefined): InitTarget {
	const normalized = (target ?? 'cloud').trim().toLowerCase();
	if ((SUPPORTED_TARGETS as readonly string[]).includes(normalized)) {
		return normalized as InitTarget;
	}
	throw new Error(
		`Invalid --target "${target}". Expected "cloud" or "desktop-local".`
	);
}

export function assertValidInitFlagCombination(
	target: InitTarget,
	flags: { cloud?: string; variant?: string; native?: string; keepApi?: boolean; withModules?: string }
): void {
	if (target !== 'desktop-local') {
		return;
	}
	const invalid: string[] = [];
	if (flags.cloud !== undefined) invalid.push('--cloud');
	if (flags.variant !== undefined) invalid.push('--variant');
	if (flags.native !== undefined) invalid.push('--native');
	if (flags.keepApi) invalid.push('--keep-api');
	if (flags.withModules !== undefined) invalid.push('--with');
	if (invalid.length > 0) {
		throw new Error(
			`${invalid.join(', ')} cannot be combined with --target=desktop-local (standalone local desktop app has no cloud provider, architecture variant, cloud-backed native shell, or backend API).`
		);
	}
}

export function validateNativePlatforms(native: string | undefined): NativePlatforms {
	const normalized = (native ?? 'all').trim().toLowerCase();
	if ((SUPPORTED_NATIVE_PLATFORMS as readonly string[]).includes(normalized)) {
		return normalized as NativePlatforms;
	}
	throw new Error(
		`Invalid --native "${native}". Expected "all", "desktop", "mobile", or "none".`
	);
}

export function validateAppName(name: string): string {
	const trimmed = name.trim();
	if (!APP_NAME_PATTERN.test(trimmed)) {
		throw new Error(
			`Invalid --name "${name}". Use 3-18 characters matching ^[a-z][a-z0-9-]{2,17}$ (matches cloud resource naming constraints).`
		);
	}
	return trimmed;
}

export function validateVariant(variant: string | undefined): ArchitectureVariant {
	const normalized = variant?.trim().toLowerCase();
	if (normalized === 'light' || normalized === 'standard') {
		return normalized;
	}
	throw new Error(
		`Invalid or missing --variant "${variant ?? ''}". Expected "light" or "standard".`
	);
}

export function validateCloud(cloud: string | undefined): CloudProvider {
	const normalized = (cloud ?? 'gcp').trim().toLowerCase();
	if ((SUPPORTED_CLOUDS as readonly string[]).includes(normalized)) {
		return normalized as CloudProvider;
	}
	throw new Error(
		`Unsupported --cloud "${cloud}". Currently supported: ${SUPPORTED_CLOUDS.join(', ')}.`
	);
}

function toDisplayName(slug: string): string {
	return slug
		.split('-')
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(' ');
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

function toScheme(slug: string): string {
	return slug.replace(/[^a-z0-9]/g, '');
}

/**
 * Normalizes an app slug to Azure Bicep's `projectName` / `appName` length bounds (3..16 chars,
 * lowercase alphanumeric/hyphen without trailing hyphen).
 */
function toAzureName(slug: string): string {
	const trimmed = slug.slice(0, 16).replace(/-+$/, '');
	if (trimmed.length >= 3) {
		return trimmed;
	}
	return slug.replace(/-/g, '').slice(0, 16);
}

function lightBackendTs(cloud: CloudProvider): string {
	return `import { getServerConfig, type ServerConfig } from './env.js';
import { lightBackend } from './light/index.js';
import type {
	ActiveTenantResolution,
	ApiCaller,
	AuthSessionStore,
	BackendAdapter,
	BackendAuthMode,
	BackendHealthResponse,
	InvitedAccessCheckResult,
	LightDatastoreStatus,
	TenantInvitation,
	TenantMember,
	TenantMembersLoadResult,
	TenantRoleName,
	TenantSummary
} from './types.js';

/**
 * Light architecture BFF backend entry point (generated by \`bun run init --variant=light --cloud=${cloud}\`).
 */
export function getBackendAdapter(_config: ServerConfig = getServerConfig()): BackendAdapter {
	return lightBackend;
}

export function getBackendAuthMode(config: ServerConfig = getServerConfig()): BackendAuthMode {
	return getBackendAdapter(config).authMode;
}

export function createAuthSessionStore(
	config: ServerConfig = getServerConfig()
): Promise<AuthSessionStore> {
	return getBackendAdapter(config).createAuthSessionStore(config);
}

export function getBackendHealth(config: ServerConfig = getServerConfig()): BackendHealthResponse {
	return getBackendAdapter(config).getHealth(config);
}

export function getLightDatastoreStatus(
	config: ServerConfig = getServerConfig()
): LightDatastoreStatus {
	return getBackendAdapter(config).getLightDatastoreStatus(config);
}

export function resolveTenantShellContext(
	user: ApiCaller,
	preferredTenantId?: string | null,
	config: ServerConfig = getServerConfig(),
	prefetchedTenants?: TenantSummary[]
): Promise<ActiveTenantResolution> {
	return getBackendAdapter(config).resolveTenantShellContext(
		user,
		preferredTenantId,
		config,
		prefetchedTenants
	);
}

export function checkInvitedUserAccess(
	user: ApiCaller,
	config: ServerConfig = getServerConfig()
): Promise<InvitedAccessCheckResult> {
	return getBackendAdapter(config).checkInvitedUserAccess(user, config);
}

export function loadTenantMembers(
	user: ApiCaller,
	preferredTenantId?: string | null,
	config: ServerConfig = getServerConfig()
): Promise<TenantMembersLoadResult> {
	return getBackendAdapter(config).loadTenantMembers(user, preferredTenantId, config);
}

export function inviteTenantMember(
	user: ApiCaller,
	preferredTenantId: string | null | undefined,
	shownTenantId: string,
	email: string,
	role: TenantRoleName,
	config: ServerConfig = getServerConfig()
): Promise<TenantInvitation> {
	return getBackendAdapter(config).inviteTenantMember(
		user,
		preferredTenantId,
		shownTenantId,
		email,
		role,
		config
	);
}

export function revokeTenantInvitation(
	user: ApiCaller,
	preferredTenantId: string | null | undefined,
	shownTenantId: string,
	invitationId: string,
	config: ServerConfig = getServerConfig()
): Promise<void> {
	return getBackendAdapter(config).revokeTenantInvitation(
		user,
		preferredTenantId,
		shownTenantId,
		invitationId,
		config
	);
}

export function updateTenantMemberRole(
	user: ApiCaller,
	preferredTenantId: string | null | undefined,
	shownTenantId: string,
	targetUserId: string,
	role: TenantRoleName,
	config: ServerConfig = getServerConfig()
): Promise<TenantMember> {
	return getBackendAdapter(config).updateTenantMemberRole(
		user,
		preferredTenantId,
		shownTenantId,
		targetUserId,
		role,
		config
	);
}

export function removeTenantMember(
	user: ApiCaller,
	preferredTenantId: string | null | undefined,
	shownTenantId: string,
	targetUserId: string,
	config: ServerConfig = getServerConfig()
): Promise<void> {
	return getBackendAdapter(config).removeTenantMember(
		user,
		preferredTenantId,
		shownTenantId,
		targetUserId,
		config
	);
}

export function findBackendErrorReason(
	err: unknown,
	config: ServerConfig = getServerConfig()
): string | undefined {
	return getBackendAdapter(config).findErrorReason(err);
}

export function formatBackendError(err: unknown, config: ServerConfig = getServerConfig()): string {
	return getBackendAdapter(config).formatError(err, config);
}
`;
}

function standardBackendTs(cloud: CloudProvider): string {
	return `import { getServerConfig, type ServerConfig } from './env.js';
import { standardBackend } from './standard/index.js';
import type {
	ActiveTenantResolution,
	ApiCaller,
	AuthSessionStore,
	BackendAdapter,
	BackendAuthMode,
	BackendHealthResponse,
	InvitedAccessCheckResult,
	LightDatastoreStatus,
	TenantInvitation,
	TenantMember,
	TenantMembersLoadResult,
	TenantRoleName,
	TenantSummary
} from './types.js';

/**
 * Standard architecture BFF backend entry point (generated by \`bun run init --variant=standard --cloud=${cloud}\`).
 *
 * All business-domain operations go exclusively through \`./standard/api-client.ts\`
 * (Rust Connect RPC API -> PostgreSQL with RLS). Only Better Auth sessions touch the
 * PostgreSQL \`auth\` schema via \`./standard/auth-db.ts\`.
 */
export function getBackendAdapter(_config: ServerConfig = getServerConfig()): BackendAdapter {
	return standardBackend;
}

export function getBackendAuthMode(config: ServerConfig = getServerConfig()): BackendAuthMode {
	return getBackendAdapter(config).authMode;
}

export function createAuthSessionStore(
	config: ServerConfig = getServerConfig()
): Promise<AuthSessionStore> {
	return getBackendAdapter(config).createAuthSessionStore(config);
}

export function getBackendHealth(config: ServerConfig = getServerConfig()): BackendHealthResponse {
	return getBackendAdapter(config).getHealth(config);
}

export function getLightDatastoreStatus(
	config: ServerConfig = getServerConfig()
): LightDatastoreStatus {
	return getBackendAdapter(config).getLightDatastoreStatus(config);
}

export function resolveTenantShellContext(
	user: ApiCaller,
	preferredTenantId?: string | null,
	config: ServerConfig = getServerConfig(),
	prefetchedTenants?: TenantSummary[]
): Promise<ActiveTenantResolution> {
	return getBackendAdapter(config).resolveTenantShellContext(
		user,
		preferredTenantId,
		config,
		prefetchedTenants
	);
}

export function checkInvitedUserAccess(
	user: ApiCaller,
	config: ServerConfig = getServerConfig()
): Promise<InvitedAccessCheckResult> {
	return getBackendAdapter(config).checkInvitedUserAccess(user, config);
}

export function loadTenantMembers(
	user: ApiCaller,
	preferredTenantId?: string | null,
	config: ServerConfig = getServerConfig()
): Promise<TenantMembersLoadResult> {
	return getBackendAdapter(config).loadTenantMembers(user, preferredTenantId, config);
}

export function inviteTenantMember(
	user: ApiCaller,
	preferredTenantId: string | null | undefined,
	shownTenantId: string,
	email: string,
	role: TenantRoleName,
	config: ServerConfig = getServerConfig()
): Promise<TenantInvitation> {
	return getBackendAdapter(config).inviteTenantMember(
		user,
		preferredTenantId,
		shownTenantId,
		email,
		role,
		config
	);
}

export function revokeTenantInvitation(
	user: ApiCaller,
	preferredTenantId: string | null | undefined,
	shownTenantId: string,
	invitationId: string,
	config: ServerConfig = getServerConfig()
): Promise<void> {
	return getBackendAdapter(config).revokeTenantInvitation(
		user,
		preferredTenantId,
		shownTenantId,
		invitationId,
		config
	);
}

export function updateTenantMemberRole(
	user: ApiCaller,
	preferredTenantId: string | null | undefined,
	shownTenantId: string,
	targetUserId: string,
	role: TenantRoleName,
	config: ServerConfig = getServerConfig()
): Promise<TenantMember> {
	return getBackendAdapter(config).updateTenantMemberRole(
		user,
		preferredTenantId,
		shownTenantId,
		targetUserId,
		role,
		config
	);
}

export function removeTenantMember(
	user: ApiCaller,
	preferredTenantId: string | null | undefined,
	shownTenantId: string,
	targetUserId: string,
	config: ServerConfig = getServerConfig()
): Promise<void> {
	return getBackendAdapter(config).removeTenantMember(
		user,
		preferredTenantId,
		shownTenantId,
		targetUserId,
		config
	);
}

export function findBackendErrorReason(
	err: unknown,
	config: ServerConfig = getServerConfig()
): string | undefined {
	return getBackendAdapter(config).findErrorReason(err);
}

export function formatBackendError(err: unknown, config: ServerConfig = getServerConfig()): string {
	return getBackendAdapter(config).formatError(err, config);
}
`;
}

function gcpLightIndexTs(): string {
	return `import type { ServerConfig } from '../env.js';
import type {
	ApiCaller,
	BackendAdapter,
	LightDatastoreStatus,
	TodoItem,
	TodosLoadResult
} from '../types.js';
import {
	createTodo as createFirestoreTodo,
	deleteTodo as deleteFirestoreTodo,
	getFirestoreStatus,
	listTodos as listFirestoreTodos,
	toggleTodo as toggleFirestoreTodo,
	updateTodoTitle as updateFirestoreTodoTitle
} from './gcp/firestore.js';

/**
 * GCP Light architecture backend adapter (generated by \`bun run init --variant=light --cloud=gcp\`).
 *
 * Uses Better Auth in Stateless JWE Cookie mode (0 DB reads per session check) paired with
 * Cloud Firestore (Standard Edition, Native Mode).
 */
export const lightBackend: BackendAdapter = {
	variant: 'light',
	authMode: 'stateless',

	async createAuthSessionStore() {
		return {
			authMode: 'stateless',
			cookieCacheEnabled: true
		};
	},

	getHealth(config: ServerConfig) {
		const status = getFirestoreStatus(config);
		return {
			status: 'ok',
			architecture: 'light',
			firestore: status.mode
		};
	},

	getLightDatastoreStatus(config: ServerConfig): LightDatastoreStatus {
		return getFirestoreStatus(config);
	},

	async resolveTenantShellContext() {
		return { activeTenant: null, tenants: [], resolved: false };
	},

	async checkInvitedUserAccess() {
		return { allowed: false, tenants: [] };
	},

	async loadTenantMembers() {
		return {
			activeTenant: null,
			members: [],
			invitations: [],
			forbidden: true,
			connectionError: null
		};
	},

	async inviteTenantMember() {
		throw new Error('Member management is only available in Standard architecture mode.');
	},

	async revokeTenantInvitation() {
		throw new Error('Member management is only available in Standard architecture mode.');
	},

	async updateTenantMemberRole() {
		throw new Error('Member management is only available in Standard architecture mode.');
	},

	async removeTenantMember() {
		throw new Error('Member management is only available in Standard architecture mode.');
	},

	findErrorReason() {
		return undefined;
	},

	async loadTodos(
		user: ApiCaller | null,
		_preferredTenantId: string | null | undefined,
		config: ServerConfig
	): Promise<TodosLoadResult> {
		const datastoreStatus = getFirestoreStatus(config);

		if (datastoreStatus.mode === 'unconfigured' || !user) {
			return {
				architecture: 'light',
				firestore: datastoreStatus,
				apiConfigured: false,
				activeTenant: null,
				tenants: [],
				todos: [],
				connectionError: null
			};
		}

		try {
			const todos = await listFirestoreTodos(user.id, config);
			return {
				architecture: 'light',
				firestore: datastoreStatus,
				apiConfigured: false,
				activeTenant: null,
				tenants: [],
				todos,
				connectionError: null
			};
		} catch (err) {
			return {
				architecture: 'light',
				firestore: datastoreStatus,
				apiConfigured: false,
				activeTenant: null,
				tenants: [],
				todos: [],
				connectionError: lightBackend.formatError(err, config)
			};
		}
	},

	async createTodo(
		user: ApiCaller,
		title: string,
		_preferredTenantId: string | null | undefined,
		_shownTenantId: string,
		config: ServerConfig
	): Promise<TodoItem> {
		return createFirestoreTodo(user.id, title, config);
	},

	async toggleTodo(
		user: ApiCaller,
		id: string,
		completed: boolean,
		_preferredTenantId: string | null | undefined,
		_shownTenantId: string,
		config: ServerConfig
	): Promise<void> {
		await toggleFirestoreTodo(user.id, id, completed, config);
	},

	async updateTodoTitle(
		user: ApiCaller,
		id: string,
		title: string,
		_preferredTenantId: string | null | undefined,
		_shownTenantId: string,
		config: ServerConfig
	): Promise<void> {
		await updateFirestoreTodoTitle(user.id, id, title, config);
	},

	async deleteTodo(
		user: ApiCaller,
		id: string,
		_preferredTenantId: string | null | undefined,
		_shownTenantId: string,
		config: ServerConfig
	): Promise<void> {
		await deleteFirestoreTodo(user.id, id, config);
	},

	async verifyTenantSwitch() {
		throw new Error('Tenant switching is only available in Standard architecture mode.');
	},

	formatError(err: unknown, config: ServerConfig): string {
		if (err instanceof Error && err.name === 'FirestoreUnavailableError') {
			return err.message;
		}
		const detail = err instanceof Error ? err.message : String(err);
		const firestoreMode = getFirestoreStatus(config).mode;
		if (firestoreMode === 'emulator') {
			return \`Could not reach the Firestore Emulator. Start it with "docker compose up -d" (macOS/Linux) or "wslc run -d --rm --name firestore-emulator -p 127.0.0.1:8080:8080 gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators gcloud emulators firestore start --host-port=0.0.0.0:8080" (Windows). (\${detail})\`;
		}
		console.error('[firestore] request failed:', err);
		return 'Firestore request failed. Please try again later.';
	}
};
`;
}

function awsLightIndexTs(): string {
	return `import type { ServerConfig } from '../env.js';
import type {
	ApiCaller,
	BackendAdapter,
	LightDatastoreStatus,
	TodoItem,
	TodosLoadResult
} from '../types.js';
import {
	createTodo as createDsqlTodo,
	deleteTodo as deleteDsqlTodo,
	formatDsqlError,
	getDsqlStatus,
	listTodos as listDsqlTodos,
	toggleTodo as toggleDsqlTodo,
	updateTodoTitle as updateDsqlTodoTitle
} from './aws/dsql.js';

/**
 * AWS Light architecture backend adapter (generated by \`bun run init --variant=light --cloud=aws\`).
 *
 * Uses Better Auth in Stateless JWE Cookie mode (0 DB reads per session check) paired with
 * Amazon Aurora DSQL (IAM-authenticated PostgreSQL-compatible serverless datastore).
 */
export const lightBackend: BackendAdapter = {
	variant: 'light',
	authMode: 'stateless',

	async createAuthSessionStore() {
		return {
			authMode: 'stateless',
			cookieCacheEnabled: true
		};
	},

	getHealth() {
		const status = getDsqlStatus();
		return {
			status: 'ok',
			architecture: 'light',
			firestore: status.mode
		};
	},

	getLightDatastoreStatus(): LightDatastoreStatus {
		return getDsqlStatus();
	},

	async resolveTenantShellContext() {
		return { activeTenant: null, tenants: [], resolved: false };
	},

	async checkInvitedUserAccess() {
		return { allowed: false, tenants: [] };
	},

	async loadTenantMembers() {
		return {
			activeTenant: null,
			members: [],
			invitations: [],
			forbidden: true,
			connectionError: null
		};
	},

	async inviteTenantMember() {
		throw new Error('Member management is only available in Standard architecture mode.');
	},

	async revokeTenantInvitation() {
		throw new Error('Member management is only available in Standard architecture mode.');
	},

	async updateTenantMemberRole() {
		throw new Error('Member management is only available in Standard architecture mode.');
	},

	async removeTenantMember() {
		throw new Error('Member management is only available in Standard architecture mode.');
	},

	findErrorReason() {
		return undefined;
	},

	async loadTodos(
		user: ApiCaller | null,
		_preferredTenantId: string | null | undefined,
		config: ServerConfig
	): Promise<TodosLoadResult> {
		const datastoreStatus = getDsqlStatus();

		if (datastoreStatus.mode === 'unconfigured' || !user) {
			return {
				architecture: 'light',
				firestore: datastoreStatus,
				apiConfigured: false,
				activeTenant: null,
				tenants: [],
				todos: [],
				connectionError: null
			};
		}

		try {
			const todos = await listDsqlTodos(user.id);
			return {
				architecture: 'light',
				firestore: datastoreStatus,
				apiConfigured: false,
				activeTenant: null,
				tenants: [],
				todos,
				connectionError: null
			};
		} catch (err) {
			return {
				architecture: 'light',
				firestore: datastoreStatus,
				apiConfigured: false,
				activeTenant: null,
				tenants: [],
				todos: [],
				connectionError: lightBackend.formatError(err, config)
			};
		}
	},

	async createTodo(user: ApiCaller, title: string): Promise<TodoItem> {
		return createDsqlTodo(user.id, title);
	},

	async toggleTodo(user: ApiCaller, id: string, completed: boolean): Promise<void> {
		await toggleDsqlTodo(user.id, id, completed);
	},

	async updateTodoTitle(user: ApiCaller, id: string, title: string): Promise<void> {
		await updateDsqlTodoTitle(user.id, id, title);
	},

	async deleteTodo(user: ApiCaller, id: string): Promise<void> {
		await deleteDsqlTodo(user.id, id);
	},

	async verifyTenantSwitch() {
		throw new Error('Tenant switching is only available in Standard architecture mode.');
	},

	formatError(err: unknown): string {
		return formatDsqlError(err);
	}
};
`;
}

function azureLightIndexTs(): string {
	return `import type { ServerConfig } from '../env.js';
import type {
	ApiCaller,
	BackendAdapter,
	LightDatastoreStatus,
	TodoItem,
	TodosLoadResult
} from '../types.js';
import {
	createTodo as createCosmosTodo,
	deleteTodo as deleteCosmosTodo,
	formatCosmosError,
	getCosmosStatus,
	listTodos as listCosmosTodos,
	toggleTodo as toggleCosmosTodo,
	updateTodoTitle as updateCosmosTodoTitle
} from './azure/cosmos.js';

/**
 * Azure Light architecture backend adapter (generated by \`bun run init --variant=light --cloud=azure\`).
 *
 * Uses Better Auth in Stateless JWE Cookie mode (0 DB reads per session check) paired with
 * Azure Cosmos DB for NoSQL Serverless (keyless Microsoft Entra ID RBAC in cloud, local Linux
 * vNext Emulator in development).
 */
export const lightBackend: BackendAdapter = {
	variant: 'light',
	authMode: 'stateless',

	async createAuthSessionStore() {
		return {
			authMode: 'stateless',
			cookieCacheEnabled: true
		};
	},

	getHealth() {
		const status = getCosmosStatus();
		return {
			status: 'ok',
			architecture: 'light',
			firestore: status.mode
		};
	},

	getLightDatastoreStatus(): LightDatastoreStatus {
		return getCosmosStatus();
	},

	async resolveTenantShellContext() {
		return { activeTenant: null, tenants: [], resolved: false };
	},

	async checkInvitedUserAccess() {
		return { allowed: false, tenants: [] };
	},

	async loadTenantMembers() {
		return {
			activeTenant: null,
			members: [],
			invitations: [],
			forbidden: true,
			connectionError: null
		};
	},

	async inviteTenantMember() {
		throw new Error('Member management is only available in Standard architecture mode.');
	},

	async revokeTenantInvitation() {
		throw new Error('Member management is only available in Standard architecture mode.');
	},

	async updateTenantMemberRole() {
		throw new Error('Member management is only available in Standard architecture mode.');
	},

	async removeTenantMember() {
		throw new Error('Member management is only available in Standard architecture mode.');
	},

	findErrorReason() {
		return undefined;
	},

	async loadTodos(
		user: ApiCaller | null,
		_preferredTenantId: string | null | undefined,
		config: ServerConfig
	): Promise<TodosLoadResult> {
		const datastoreStatus = getCosmosStatus();

		if (datastoreStatus.mode === 'unconfigured' || !user) {
			return {
				architecture: 'light',
				firestore: datastoreStatus,
				apiConfigured: false,
				activeTenant: null,
				tenants: [],
				todos: [],
				connectionError: null
			};
		}

		try {
			const todos = await listCosmosTodos(user.id);
			return {
				architecture: 'light',
				firestore: datastoreStatus,
				apiConfigured: false,
				activeTenant: null,
				tenants: [],
				todos,
				connectionError: null
			};
		} catch (err) {
			return {
				architecture: 'light',
				firestore: datastoreStatus,
				apiConfigured: false,
				activeTenant: null,
				tenants: [],
				todos: [],
				connectionError: lightBackend.formatError(err, config)
			};
		}
	},

	async createTodo(user: ApiCaller, title: string): Promise<TodoItem> {
		return createCosmosTodo(user.id, title);
	},

	async toggleTodo(user: ApiCaller, id: string, completed: boolean): Promise<void> {
		await toggleCosmosTodo(user.id, id, completed);
	},

	async updateTodoTitle(user: ApiCaller, id: string, title: string): Promise<void> {
		await updateCosmosTodoTitle(user.id, id, title);
	},

	async deleteTodo(user: ApiCaller, id: string): Promise<void> {
		await deleteCosmosTodo(user.id, id);
	},

	async verifyTenantSwitch() {
		throw new Error('Tenant switching is only available in Standard architecture mode.');
	},

	formatError(err: unknown): string {
		return formatCosmosError(err);
	}
};
`;
}

function viteConfigTs(cloud: CloudProvider, variant: ArchitectureVariant): string {
	if (cloud === 'aws' && variant === 'light') {
		return `import { paraglideVitePlugin } from '@inlang/paraglide-js';
import bunAdapter from '@sveltejs/adapter-bun';
import nodeAdapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import tailwindcss from '@tailwindcss/vite';
import { configDefaults, defineConfig } from 'vitest/config';
import { paraglideOptions } from './paraglide.config.js';

const adapterName = process.env.SVELTEKIT_ADAPTER?.trim().toLowerCase() || 'bun';
if (adapterName !== 'bun' && adapterName !== 'node') {
	throw new Error(\`Unsupported SVELTEKIT_ADAPTER: "\${adapterName}". Expected "bun" or "node".\`);
}

// Opt-in unminified sourcemap build into \`.svelte-kit/coverage-build\` for \`bun run test:coverage:screens\`.
// Production builds (\`bun run build\`, \`bun run build:lambda\`) leave this off and write minified assets without sourcemaps.
const coverageBuild = process.env.SVELTEKIT_COVERAGE_BUILD === 'true';
if (coverageBuild && adapterName !== 'bun') {
	throw new Error('SVELTEKIT_COVERAGE_BUILD=true is only supported with SVELTEKIT_ADAPTER=bun.');
}

const adapter =
	adapterName === 'node'
		? nodeAdapter()
		: bunAdapter(coverageBuild ? { out: '.svelte-kit/coverage-build' } : undefined);

export default defineConfig({
	plugins: [
		tailwindcss(),
		paraglideVitePlugin(paraglideOptions),
		sveltekit({
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
				runes: ({ filename }) =>
					filename.split(/[/\\\\]/).includes('node_modules') ? undefined : true
			},
			adapter
		})
	],
	...(coverageBuild
		? {
				build: {
					sourcemap: true,
					minify: false
				}
			}
		: {}),
	ssr: {
		external: ['bun:sqlite'],
		...(adapterName === 'node'
			? {
					noExternal: [/^postgres$/, /^better-auth(\\/.*)?$/, /^@aws-sdk\\/dsql-signer$/]
				}
			: {})
	},
	test: {
		include: ['tests/**/*.test.ts'],
		environment: 'node',
		// Keep the default console reporter and also write a machine-readable report for agents and CI.
		reporters: [...configDefaults.reporters, 'json'],
		outputFile: { json: 'test-reports/unit.json' },
		includeTaskLocation: true,
		// Opt-in coverage (\`bun run test:coverage\`); writes machine-readable summaries next to unit.json.
		coverage: {
			provider: 'v8',
			reportsDirectory: 'test-reports/coverage',
			reporter: ['text', 'json-summary', 'json', 'lcov'],
			include: ['src/**/*.{ts,js}', 'lambda/**/*.{ts,js}'],
			exclude: [
				'src/lib/paraglide/**',
				'src/lib/generated/**',
				'src/lib/components/ui/**',
				'**/*.d.ts'
			]
		}
	}
});
`;
	}

	const externals =
		variant === 'standard'
			? "['bun:sqlite', 'pg']"
			: cloud === 'azure'
				? "['bun:sqlite']"
				: "['bun:sqlite', '@google-cloud/firestore']";
	const coverageExcludes =
		variant === 'standard'
			? `[
				'src/lib/paraglide/**',
				'src/lib/generated/**',
				'src/lib/gen/**',
				'src/lib/components/ui/**',
				'**/*.d.ts'
			]`
			: `[
				'src/lib/paraglide/**',
				'src/lib/generated/**',
				'src/lib/components/ui/**',
				'**/*.d.ts'
			]`;

	return `import { paraglideVitePlugin } from '@inlang/paraglide-js';
import bunAdapter from '@sveltejs/adapter-bun';
import { sveltekit } from '@sveltejs/kit/vite';
import tailwindcss from '@tailwindcss/vite';
import { configDefaults, defineConfig } from 'vitest/config';
import { paraglideOptions } from './paraglide.config.js';

// Opt-in unminified sourcemap build into \`.svelte-kit/coverage-build\` for \`bun run test:coverage:screens\`.
// Production builds (\`bun run build\`) leave this off and write minified assets without sourcemaps.
const coverageBuild = process.env.SVELTEKIT_COVERAGE_BUILD === 'true';

export default defineConfig({
	plugins: [
		tailwindcss(),
		paraglideVitePlugin(paraglideOptions),
		sveltekit({
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
				runes: ({ filename }) =>
					filename.split(/[/\\\\]/).includes('node_modules') ? undefined : true
			},
			adapter: bunAdapter(coverageBuild ? { out: '.svelte-kit/coverage-build' } : undefined)
		})
	],
	...(coverageBuild
		? {
				build: {
					sourcemap: true,
					minify: false
				}
			}
		: {}),
	ssr: {
		external: ${externals}
	},
	test: {
		include: ['tests/**/*.test.ts'],
		environment: 'node',
		// Keep the default console reporter and also write a machine-readable report for agents and CI.
		reporters: [...configDefaults.reporters, 'json'],
		outputFile: { json: 'test-reports/unit.json' },
		includeTaskLocation: true,
		// Opt-in coverage (\`bun run test:coverage\`); writes machine-readable summaries next to unit.json.
		coverage: {
			provider: 'v8',
			reportsDirectory: 'test-reports/coverage',
			reporter: ['text', 'json-summary', 'json', 'lcov'],
			include: ['src/**/*.{ts,js}'],
			exclude: ${coverageExcludes}
		}
	}
});
`;
}

interface EnvExampleOptions {
	includeNative?: boolean;
	nativeScheme?: string;
}

function nativeBridgeEnvSection(options: EnvExampleOptions): string {
	if (!options.includeNative) {
		return '';
	}
	const schemeHint = options.nativeScheme
		? `\`${options.nativeScheme}\``
		: 'the scheme `apps/native` registers (`agentreadyapp` until `init --name` renames it)';
	const exampleValue = options.nativeScheme ?? 'your-app-scheme';
	return `
# Tauri Native Shell OAuth Deep-Link Bridge (optional)
# Defaults to ${schemeHint} in development and is disabled in production unless set to the
# derived app's custom URI scheme matching \`apps/native/src-tauri/src/identity.rs\`.
# Leave it unset on deployments without a native app.
# NATIVE_DEEP_LINK_SCHEME=${exampleValue}
`;
}

function envExampleFor(
	cloud: CloudProvider,
	variant: ArchitectureVariant,
	options: EnvExampleOptions = {}
): string {
	const base = baseEnvExampleFor(cloud, variant);
	const nativeSection = nativeBridgeEnvSection(options);
	if (!nativeSection) {
		return base;
	}
	const anchor = 'BETTER_AUTH_SECRET=CHANGE_ME_GENERATE_32_BYTE_RANDOM_SECRET\n';
	if (!base.includes(anchor)) {
		throw new Error(`envExampleFor(${cloud}, ${variant}) is missing BETTER_AUTH_SECRET anchor`);
	}
	return base.replace(anchor, `${anchor}${nativeSection}`);
}

function baseEnvExampleFor(cloud: CloudProvider, variant: ArchitectureVariant): string {
	if (cloud === 'azure' && variant === 'light') {
		return `# Public / App URLs
PUBLIC_APP_URL=http://localhost:5173

# Better Auth (Stateless JWE Cookie in production)
BETTER_AUTH_URL=http://localhost:5173
BETTER_AUTH_SECRET=CHANGE_ME_GENERATE_32_BYTE_RANDOM_SECRET

# Microsoft Entra ID (Workforce OAuth; shown on /login when CLIENT_ID, CLIENT_SECRET, and TENANT_ID are configured)
MICROSOFT_CLIENT_ID=your-microsoft-client-id
MICROSOFT_CLIENT_SECRET=CHANGE_ME_MICROSOFT_CLIENT_SECRET
MICROSOFT_TENANT_ID=your-microsoft-tenant-id
# MICROSOFT_AUTHORITY=https://login.microsoftonline.com

# Google OAuth 2.0 (optional; shown on /login when configured)
# GOOGLE_CLIENT_ID=your-google-client-id.apps.googleusercontent.com
# GOOGLE_CLIENT_SECRET=CHANGE_ME_GOOGLE_CLIENT_SECRET

# Access Control (open | allowlist)
AUTH_ACCESS_MODE=allowlist
ALLOWED_EMAILS=
ALLOWED_DOMAINS=

# E2E Test Auth (keep false in production)
ENABLE_E2E_PASSWORD_AUTH=false
E2E_TEST_EMAIL=
E2E_TEST_PASSWORD=

# Mock screens: serve fixture data per UI state (?state= and /mock). Development only. Turning the
# flag on locally also needs APP_STAGE=local (dev and test also pass); without APP_STAGE, or with any
# other value, the app refuses to start (see "Mock Screens" in apps/web/README.md).
ENABLE_MOCK_SCREENS=false
# APP_STAGE=local

# Architecture Variant
ARCHITECTURE_VARIANT=light

# Azure Cosmos DB for NoSQL Serverless (uses local Linux vNext Emulator when AZURE_COSMOS_EMULATOR_ENDPOINT is set)
LIGHT_DATASTORE=cosmos
AZURE_COSMOS_EMULATOR_ENDPOINT=http://localhost:8081
# AZURE_COSMOS_ENDPOINT=https://your-cosmos-account.documents.azure.com:443/
AZURE_COSMOS_DATABASE=app
AZURE_COSMOS_CONTAINER=todos
# User-Assigned Managed Identity client ID for keyless cloud RBAC (set automatically on Azure Container Apps)
# AZURE_CLIENT_ID=your-uami-client-id
`;
	}

	if (cloud === 'azure' && variant === 'standard') {
		return `# Public / App URLs
PUBLIC_APP_URL=http://localhost:5173

# Better Auth (PostgreSQL DB Session in auth schema)
BETTER_AUTH_URL=http://localhost:5173
BETTER_AUTH_SECRET=CHANGE_ME_GENERATE_32_BYTE_RANDOM_SECRET

# Microsoft Entra ID (Workforce OAuth; shown on /login when CLIENT_ID, CLIENT_SECRET, and TENANT_ID are configured)
MICROSOFT_CLIENT_ID=your-microsoft-client-id
MICROSOFT_CLIENT_SECRET=CHANGE_ME_MICROSOFT_CLIENT_SECRET
MICROSOFT_TENANT_ID=your-microsoft-tenant-id
# MICROSOFT_AUTHORITY=https://login.microsoftonline.com

# Google OAuth 2.0 (optional; shown on /login when configured)
# GOOGLE_CLIENT_ID=your-google-client-id.apps.googleusercontent.com
# GOOGLE_CLIENT_SECRET=CHANGE_ME_GOOGLE_CLIENT_SECRET

# Access Control (open | allowlist)
AUTH_ACCESS_MODE=allowlist
ALLOWED_EMAILS=
ALLOWED_DOMAINS=

# E2E Test Auth (keep false in production)
ENABLE_E2E_PASSWORD_AUTH=false
E2E_TEST_EMAIL=
E2E_TEST_PASSWORD=

# Mock screens: serve fixture data per UI state (?state= and /mock). Development only. Turning the
# flag on locally also needs APP_STAGE=local (dev and test also pass); without APP_STAGE, or with any
# other value, the app refuses to start (see "Mock Screens" in apps/web/README.md).
ENABLE_MOCK_SCREENS=false
# APP_STAGE=local

# Architecture Variant
ARCHITECTURE_VARIANT=standard

# Standard Architecture (Better Auth PG pool + internal Rust Connect RPC API on Azure Container Apps)
# Local PostgreSQL from compose.yaml:
AUTH_DATABASE_URL=postgres://auth_user:local-dev-auth-password@localhost:5432/app
API_BASE_URL=http://localhost:8080
INTERNAL_API_JWT_SECRET=CHANGE_ME_LOCAL_DEV_INTERNAL_API_JWT_SECRET_32_BYTES_MIN
# arat:module:web-env
`;
	}

	if (cloud === 'aws' && variant === 'light') {
		return `# Public / App URLs (ORIGIN is used as fallback when PUBLIC_APP_URL is unset, e.g. AWS CloudFront)
PUBLIC_APP_URL=http://localhost:5173
# ORIGIN=https://d111111abcdef8.cloudfront.net
# CloudFront Function forwarded headers:
# ADDRESS_HEADER=x-client-ip
# HOST_HEADER=x-viewer-host
# PROTOCOL_HEADER=x-viewer-proto

# Better Auth (Stateless JWE Cookie in production)
BETTER_AUTH_URL=http://localhost:5173
BETTER_AUTH_SECRET=CHANGE_ME_GENERATE_32_BYTE_RANDOM_SECRET

# Amazon Cognito Managed Login (shown on /login when all 5 vars are configured)
COGNITO_CLIENT_ID=your-cognito-client-id
COGNITO_CLIENT_SECRET=CHANGE_ME_COGNITO_CLIENT_SECRET
COGNITO_DOMAIN=your-cognito-domain.auth.ap-northeast-1.amazoncognito.com
COGNITO_REGION=ap-northeast-1
COGNITO_USER_POOL_ID=ap-northeast-1_CHANGE_ME

# Google OAuth 2.0 (optional; shown on /login when configured)
# GOOGLE_CLIENT_ID=your-google-client-id.apps.googleusercontent.com
# GOOGLE_CLIENT_SECRET=CHANGE_ME_GOOGLE_CLIENT_SECRET

# Access Control (open | allowlist)
AUTH_ACCESS_MODE=allowlist
ALLOWED_EMAILS=
ALLOWED_DOMAINS=

# E2E Test Auth (keep false in production)
ENABLE_E2E_PASSWORD_AUTH=false
E2E_TEST_EMAIL=
E2E_TEST_PASSWORD=

# Mock screens: serve fixture data per UI state (?state= and /mock). Development only. Turning the
# flag on locally also needs APP_STAGE=local (dev and test also pass); without APP_STAGE, or with any
# other value, the app refuses to start (see "Mock Screens" in apps/web/README.md).
ENABLE_MOCK_SCREENS=false
# APP_STAGE=local

# Architecture Variant
ARCHITECTURE_VARIANT=light

# Amazon Aurora DSQL (uses local PostgreSQL 18 from compose.yaml when DATABASE_AUTH=local)
LIGHT_DATASTORE=dsql
DATABASE_URL=postgres://postgres:local-dev-postgres-password@localhost:5432/postgres
DATABASE_AUTH=local
AWS_REGION=ap-northeast-1
`;
	}

	if (cloud === 'aws' && variant === 'standard') {
		return `# Public / App URLs (ORIGIN is used as fallback when PUBLIC_APP_URL is unset, e.g. AWS CloudFront)
PUBLIC_APP_URL=http://localhost:5173
# ORIGIN=https://d111111abcdef8.cloudfront.net
# CloudFront Function forwarded headers:
# ADDRESS_HEADER=x-client-ip
# HOST_HEADER=x-viewer-host
# PROTOCOL_HEADER=x-viewer-proto

# Better Auth (PostgreSQL DB Session in auth schema)
BETTER_AUTH_URL=http://localhost:5173
BETTER_AUTH_SECRET=CHANGE_ME_GENERATE_32_BYTE_RANDOM_SECRET

# Amazon Cognito Managed Login (shown on /login when all 5 vars are configured)
COGNITO_CLIENT_ID=your-cognito-client-id
COGNITO_CLIENT_SECRET=CHANGE_ME_COGNITO_CLIENT_SECRET
COGNITO_DOMAIN=your-cognito-domain.auth.ap-northeast-1.amazoncognito.com
COGNITO_REGION=ap-northeast-1
COGNITO_USER_POOL_ID=ap-northeast-1_CHANGE_ME

# Google OAuth 2.0 (optional; shown on /login when configured)
# GOOGLE_CLIENT_ID=your-google-client-id.apps.googleusercontent.com
# GOOGLE_CLIENT_SECRET=CHANGE_ME_GOOGLE_CLIENT_SECRET

# Access Control (open | allowlist)
AUTH_ACCESS_MODE=allowlist
ALLOWED_EMAILS=
ALLOWED_DOMAINS=

# E2E Test Auth (keep false in production)
ENABLE_E2E_PASSWORD_AUTH=false
E2E_TEST_EMAIL=
E2E_TEST_PASSWORD=

# Mock screens: serve fixture data per UI state (?state= and /mock). Development only. Turning the
# flag on locally also needs APP_STAGE=local (dev and test also pass); without APP_STAGE, or with any
# other value, the app refuses to start (see "Mock Screens" in apps/web/README.md).
ENABLE_MOCK_SCREENS=false
# APP_STAGE=local

# Architecture Variant
ARCHITECTURE_VARIANT=standard

# Standard Architecture (Better Auth PG pool + internal Rust Connect RPC API via ECS Service Connect)
# Local PostgreSQL from compose.yaml:
AUTH_DATABASE_URL=postgres://auth_user:local-dev-auth-password@localhost:5432/app
API_BASE_URL=http://localhost:8080
INTERNAL_API_JWT_SECRET=CHANGE_ME_LOCAL_DEV_INTERNAL_API_JWT_SECRET_32_BYTES_MIN
# arat:module:web-env
`;
	}

	if (variant === 'standard') {
		return `# Public / App URLs
PUBLIC_APP_URL=http://localhost:5173

# Better Auth (PostgreSQL DB Session in auth schema)
BETTER_AUTH_URL=http://localhost:5173
BETTER_AUTH_SECRET=CHANGE_ME_GENERATE_32_BYTE_RANDOM_SECRET

# Google OAuth 2.0 (shown on /login when configured)
GOOGLE_CLIENT_ID=your-google-client-id.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=CHANGE_ME_GOOGLE_CLIENT_SECRET

# Amazon Cognito Managed Login (optional; shown on /login when all 5 vars are configured)
# COGNITO_CLIENT_ID=your-cognito-client-id
# COGNITO_CLIENT_SECRET=CHANGE_ME_COGNITO_CLIENT_SECRET
# COGNITO_DOMAIN=your-cognito-domain.auth.ap-northeast-1.amazoncognito.com
# COGNITO_REGION=ap-northeast-1
# COGNITO_USER_POOL_ID=ap-northeast-1_CHANGE_ME

# Access Control (open | allowlist)
AUTH_ACCESS_MODE=allowlist
ALLOWED_EMAILS=
ALLOWED_DOMAINS=

# E2E Test Auth (keep false in production)
ENABLE_E2E_PASSWORD_AUTH=false
E2E_TEST_EMAIL=
E2E_TEST_PASSWORD=

# Mock screens: serve fixture data per UI state (?state= and /mock). Development only. Turning the
# flag on locally also needs APP_STAGE=local (dev and test also pass); without APP_STAGE, or with any
# other value, the app refuses to start (see "Mock Screens" in apps/web/README.md).
ENABLE_MOCK_SCREENS=false
# APP_STAGE=local

# Architecture Variant
ARCHITECTURE_VARIANT=standard

# Standard Architecture (Better Auth PG pool + internal Rust Connect RPC API)
# Local PostgreSQL from compose.yaml:
AUTH_DATABASE_URL=postgres://auth_user:local-dev-auth-password@localhost:5432/app
API_BASE_URL=http://localhost:8080
API_AUDIENCE=
INTERNAL_API_JWT_SECRET=CHANGE_ME_LOCAL_DEV_INTERNAL_API_JWT_SECRET_32_BYTES_MIN
# arat:module:web-env
`;
	}

	return `# Public / App URLs
PUBLIC_APP_URL=http://localhost:5173

# Better Auth (Stateless JWE Cookie in production)
BETTER_AUTH_URL=http://localhost:5173
BETTER_AUTH_SECRET=CHANGE_ME_GENERATE_32_BYTE_RANDOM_SECRET

# Google OAuth 2.0 (shown on /login when configured)
GOOGLE_CLIENT_ID=your-google-client-id.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=CHANGE_ME_GOOGLE_CLIENT_SECRET

# Amazon Cognito Managed Login (optional; shown on /login when all 5 vars are configured)
# COGNITO_CLIENT_ID=your-cognito-client-id
# COGNITO_CLIENT_SECRET=CHANGE_ME_COGNITO_CLIENT_SECRET
# COGNITO_DOMAIN=your-cognito-domain.auth.ap-northeast-1.amazoncognito.com
# COGNITO_REGION=ap-northeast-1
# COGNITO_USER_POOL_ID=ap-northeast-1_CHANGE_ME

# Access Control (open | allowlist)
AUTH_ACCESS_MODE=allowlist
ALLOWED_EMAILS=
ALLOWED_DOMAINS=

# E2E Test Auth (keep false in production)
ENABLE_E2E_PASSWORD_AUTH=false
E2E_TEST_EMAIL=
E2E_TEST_PASSWORD=

# Mock screens: serve fixture data per UI state (?state= and /mock). Development only. Turning the
# flag on locally also needs APP_STAGE=local (dev and test also pass); without APP_STAGE, or with any
# other value, the app refuses to start (see "Mock Screens" in apps/web/README.md).
ENABLE_MOCK_SCREENS=false
# APP_STAGE=local

# Architecture Variant
ARCHITECTURE_VARIANT=light

# Cloud Firestore (uses local emulator when FIRESTORE_EMULATOR_HOST is set)
GOOGLE_CLOUD_PROJECT=your-gcp-project-id
FIRESTORE_EMULATOR_HOST=localhost:8080
`;
}

function gcpLightComposeYaml(): string {
	return `# Local development services (GCP Light architecture — Firestore Emulator)
#
# macOS / Linux (Docker Compose):
#   docker compose up -d
#   # Binds to 127.0.0.1 by default (set COMPOSE_HOST_IP to expose on another interface).
#   # Host port (override when 8080 is taken, e.g. by another checkout or worktree):
#   FIRESTORE_EMULATOR_PORT=18080 docker compose up -d
#
# Windows (WSL Containers / \`wslc\` — standalone \`run\` until compose support lands):
#   wslc run -d --rm --name firestore-emulator -p 127.0.0.1:8080:8080 gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators gcloud emulators firestore start --host-port=0.0.0.0:8080

services:
  firestore-emulator:
    image: gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators
    ports:
      - "\${COMPOSE_HOST_IP:-127.0.0.1}:\${FIRESTORE_EMULATOR_PORT:-8080}:8080"
    command:
      - gcloud
      - emulators
      - firestore
      - start
      - --host-port=0.0.0.0:8080
`;
}

function awsLightComposeYaml(): string {
	return `# Local development services (AWS Light architecture — PostgreSQL 18 as local Aurora DSQL substitute)
#
# macOS / Linux (Docker Compose):
#   docker compose up -d
#   # Reset PostgreSQL volume:
#   docker compose down -v
#   # Binds to 127.0.0.1 by default (set COMPOSE_HOST_IP to expose on another interface).
#   # Host port (override when 5432 is taken, e.g. by another checkout or worktree):
#   POSTGRES_PORT=55432 docker compose up -d
#
# Windows (WSL Containers / \`wslc\` — standalone \`run\` until compose support lands):
#   wslc run -d --rm --name postgres-dsql -p 127.0.0.1:5432:5432 \\
#     -e POSTGRES_DB=postgres \\
#     -e POSTGRES_USER=postgres \\
#     -e POSTGRES_PASSWORD=local-dev-postgres-password \\
#     postgres:18-alpine

services:
  postgres:
    image: postgres:18-alpine
    ports:
      - "\${COMPOSE_HOST_IP:-127.0.0.1}:\${POSTGRES_PORT:-5432}:5432"
    environment:
      # Local development dummy credentials only — never use in production.
      POSTGRES_DB: postgres
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: local-dev-postgres-password
    volumes:
      # PostgreSQL 18+ official image stores PGDATA under /var/lib/postgresql/18/docker
      - postgres-data:/var/lib/postgresql
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres -d postgres"]
      interval: 5s
      timeout: 5s
      retries: 10

volumes:
  postgres-data:
`;
}

function azureLightComposeYaml(): string {
	return `# Local development services (Azure Light architecture — Azure Cosmos DB Linux vNext Emulator)
#
# macOS / Linux (Docker Compose):
#   docker compose up -d
#   # Gateway: http://localhost:8081  |  Data Explorer: http://localhost:1234
#   # Binds to 127.0.0.1 by default (set COMPOSE_HOST_IP to expose on another interface).
#   # Host ports (override when 8081 / 1234 are taken, e.g. by another checkout or worktree, and point
#   # AZURE_COSMOS_EMULATOR_ENDPOINT in apps/web/.env at the same Gateway port):
#   COSMOS_EMULATOR_PORT=18081 COSMOS_EXPLORER_PORT=11234 docker compose up -d
#
# Windows (WSL Containers / \`wslc\` — standalone \`run\` until compose support lands):
#   wslc run -d --rm --name cosmos-emulator -p 127.0.0.1:8081:8081 -p 127.0.0.1:1234:1234 \\
#     -e PROTOCOL=http \\
#     -e ENABLE_EXPLORER=true \\
#     mcr.microsoft.com/cosmosdb/linux/azure-cosmos-emulator:vnext-latest

services:
  cosmos-emulator:
    image: mcr.microsoft.com/cosmosdb/linux/azure-cosmos-emulator:vnext-latest
    ports:
      - "\${COMPOSE_HOST_IP:-127.0.0.1}:\${COSMOS_EMULATOR_PORT:-8081}:8081"
      - "\${COMPOSE_HOST_IP:-127.0.0.1}:\${COSMOS_EXPLORER_PORT:-1234}:1234"
    environment:
      PROTOCOL: http
      ENABLE_EXPLORER: "true"
`;
}

function standardComposeYaml(): string {
	return `# Local development services (Standard architecture — PostgreSQL 18 with auth/app schemas & RLS roles)
#
# macOS / Linux (Docker Compose):
#   docker compose up -d
#   # Or only the PostgreSQL of \`cargo test\` in apps/api (in memory, empty again after a stop):
#   docker compose up -d postgres-test
#   # Reset PostgreSQL volume (re-runs docker/postgres/initdb.d/*.sql):
#   docker compose down -v
#   # Binds to 127.0.0.1 by default (set COMPOSE_HOST_IP to expose on another interface).
#   # Host ports (override when 5432 / 5433 are taken, e.g. by another checkout or worktree):
#   POSTGRES_PORT=55432 TEST_POSTGRES_PORT=55433 docker compose up -d
#
# Windows (WSL Containers / \`wslc\` — standalone \`run\` until compose support lands):
#   wslc run -d --rm --name postgres -p 127.0.0.1:5432:5432 \\
#     -e POSTGRES_DB=app \\
#     -e POSTGRES_USER=migrator \\
#     -e POSTGRES_PASSWORD=local-dev-migrator-password \\
#     -v "$PWD/docker/postgres/initdb.d:/docker-entrypoint-initdb.d:ro" \\
#     postgres:18-alpine \\
#     postgres -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_connections=500
#   # \`cargo test\` in apps/api uses a second one: --name postgres-test -p 127.0.0.1:5433:5432
# arat:module:compose-wslc

services:
  postgres:
    image: postgres:18-alpine
    # Local development and test speed tuning only — never use in production.
    command:
      - postgres
      - -c
      - fsync=off
      - -c
      - synchronous_commit=off
      - -c
      - full_page_writes=off
      - -c
      - max_connections=500
    ports:
      - "\${COMPOSE_HOST_IP:-127.0.0.1}:\${POSTGRES_PORT:-5432}:5432"
    environment:
      # Local development dummy credentials only — never use in production.
      POSTGRES_DB: app
      POSTGRES_USER: migrator
      POSTGRES_PASSWORD: local-dev-migrator-password
    volumes:
      # PostgreSQL 18+ official image stores PGDATA under /var/lib/postgresql/18/docker
      - postgres-data:/var/lib/postgresql
      - ./docker/postgres/initdb.d:/docker-entrypoint-initdb.d:ro
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U migrator -d app"]
      interval: 5s
      timeout: 5s
      retries: 10

  # The PostgreSQL of \`cargo test\` in apps/api. Each test copies a database, so this one keeps its
  # data in memory. \`postgres\` cannot: it would lose the development data whenever it stops.
  postgres-test:
    image: postgres:18-alpine
    # Local development and test speed tuning only — never use in production.
    command:
      - postgres
      - -c
      - fsync=off
      - -c
      - synchronous_commit=off
      - -c
      - full_page_writes=off
      - -c
      - max_connections=500
      # Copies databases faster in memory, but slower on a disk.
      - -c
      - file_copy_method=clone
    ports:
      - "\${COMPOSE_HOST_IP:-127.0.0.1}:\${TEST_POSTGRES_PORT:-5433}:5432"
    environment:
      # Local development dummy credentials only — never use in production.
      POSTGRES_DB: app
      POSTGRES_USER: migrator
      POSTGRES_PASSWORD: local-dev-migrator-password
    tmpfs:
      # PostgreSQL 18+ official image stores PGDATA under /var/lib/postgresql/18/docker
      - /var/lib/postgresql
    volumes:
      - ./docker/postgres/initdb.d:/docker-entrypoint-initdb.d:ro
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U migrator -d app"]
      interval: 5s
      timeout: 5s
      retries: 10

  # arat:module:compose-services

volumes:
  postgres-data:
  # arat:module:compose-volumes
`;
}

/**
 * Last-resort action refs for the CI workflows this script regenerates. They are used only when
 * the workflow being replaced is absent from the target root; otherwise the `uses:` lines already
 * in that workflow are carried over (see `readWorkflowActionRefs`), so the commit-SHA pins that
 * Dependabot maintains in `.github/workflows/*.yml` are the single source of truth.
 */
const FALLBACK_WORKFLOW_ACTION_REFS = {
	'actions/checkout': 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
	'hashicorp/setup-terraform':
		'hashicorp/setup-terraform@dfe3c3f87815947d99a8997f908cb6525fc44e9e # v4.0.1',
	'oven-sh/setup-bun': 'oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0'
} as const;

type RegeneratedWorkflowAction = keyof typeof FALLBACK_WORKFLOW_ACTION_REFS;
type WorkflowActionRefs = (action: RegeneratedWorkflowAction) => string;

/** Matches a workflow `uses: owner/repo@ref  # comment` line (step or job level). */
const WORKFLOW_USES_LINE = /^\s*(?:-\s+)?uses:\s*["']?([^\s"'#@]+)@([^\s"'#]+)["']?\s*(#.*)?$/;

/**
 * Reads the `uses:` value (`owner/repo@ref`, plus its trailing `# version` comment) of each action
 * from an existing workflow so a regenerated workflow keeps exactly the refs it replaces instead of
 * silently reverting commit-SHA pins to mutable tags.
 */
export function readWorkflowActionRefs(workflowPath: string): WorkflowActionRefs {
	const found = new Map<string, string>();
	if (existsSync(workflowPath)) {
		for (const line of readFileSync(workflowPath, 'utf8').split(/\r?\n/)) {
			const match = WORKFLOW_USES_LINE.exec(line);
			if (!match) continue;
			const [, action, ref, comment] = match;
			if (!found.has(action)) {
				found.set(action, `${action}@${ref}${comment ? ` ${comment.trimEnd()}` : ''}`);
			}
		}
	}
	return (action) => found.get(action) ?? FALLBACK_WORKFLOW_ACTION_REFS[action];
}

const FALLBACK_BICEP_CLI_VERSION = 'v0.49.2';

function readBicepCliVersion(workflowPath: string): string {
	if (existsSync(workflowPath)) {
		// Accepts `--version v1.2.3`, `--version=v1.2.3` and a quoted value.
		const match = /\baz bicep install --version(?:\s+|=)["']?(v[0-9A-Za-z._-]+)/.exec(
			readFileSync(workflowPath, 'utf8')
		);
		if (match) return match[1];
	}
	return FALLBACK_BICEP_CLI_VERSION;
}

function singleTerraformValidateWorkflow(
	cloud: CloudProvider,
	variant: ArchitectureVariant,
	actionRef: WorkflowActionRefs
): string {
	const cloudLabel = cloud.toUpperCase();
	const variantLabel = variant === 'standard' ? 'Standard' : 'Light';
	return `name: Terraform Validate

on:
  push:
    branches: ["main"]
    paths:
      - "infra/**"
      - ".github/workflows/terraform-validate.yml"
  pull_request:
    paths:
      - "infra/**"
      - ".github/workflows/terraform-validate.yml"
  workflow_dispatch:

permissions:
  contents: read

jobs:
  validate:
    name: Format & Validate (${cloudLabel} / ${variantLabel})
    runs-on: ubuntu-latest
    defaults:
      run:
        working-directory: infra
    steps:
      - name: Checkout repository
        uses: ${actionRef('actions/checkout')}

      - name: Setup Terraform
        uses: ${actionRef('hashicorp/setup-terraform')}

      - name: Terraform Format Check
        run: terraform fmt -check -recursive

      - name: Terraform Init (No Backend)
        run: terraform init -backend=false -input=false

      - name: Terraform Validate
        run: terraform validate -no-color
`;
}

function singleAwsCdkCiWorkflow(
	variant: ArchitectureVariant,
	actionRef: WorkflowActionRefs
): string {
	const variantLabel = variant === 'standard' ? 'Standard' : 'Light';
	const prodSynthCmd =
		variant === 'standard'
			? 'bun run synth -- -c env=prod -c domainName=app.example.com -c hostedZoneId=Z0000000EXAMPLE -c zoneName=example.com'
			: 'bun run synth -- -c env=prod';
	return `name: AWS CDK CI

on:
  push:
    branches: ["main"]
    paths:
      - "infra/**"
      - ".bun-version"
      - ".github/workflows/aws-cdk-ci.yml"
  pull_request:
    paths:
      - "infra/**"
      - ".bun-version"
      - ".github/workflows/aws-cdk-ci.yml"
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: aws-cdk-ci-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  validate:
    name: Validate & Synth (AWS / ${variantLabel})
    runs-on: ubuntu-latest
    defaults:
      run:
        working-directory: infra
    steps:
      - name: Checkout repository
        uses: ${actionRef('actions/checkout')}

      - name: Setup Bun
        uses: ${actionRef('oven-sh/setup-bun')}
        with:
          bun-version-file: .bun-version

      - name: Install dependencies
        run: bun install --frozen-lockfile

      - name: Typecheck
        run: bun run check

      - name: Lint & Format Check (Biome)
        run: bun run lint

      - name: Unit & Template Tests (Vitest)
        run: bun run test

      - name: Offline Synth & cdk-nag (dev)
        run: |
          bun run synth
          bun run nag

      - name: Offline Synth & cdk-nag (prod)
        run: |
          ${prodSynthCmd}
          bun run nag
${variant === 'standard' ? '      # arat:module:ci-cdk-steps\n' : ''}`;
}

function singleAzureBicepCiWorkflow(
	variant: ArchitectureVariant,
	actionRef: WorkflowActionRefs,
	bicepCliVersion = FALLBACK_BICEP_CLI_VERSION
): string {
	const variantLabel = variant === 'standard' ? 'Standard' : 'Light';
	return `name: Azure Bicep CI

on:
  push:
    branches: ["main"]
    paths:
      - "infra/**"
      - ".github/workflows/azure-bicep-ci.yml"
  pull_request:
    paths:
      - "infra/**"
      - ".github/workflows/azure-bicep-ci.yml"
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: azure-bicep-ci-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  validate:
    name: Build & Lint Azure Bicep (Azure / ${variantLabel})
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: ${actionRef('actions/checkout')}

      - name: Ensure Pinned Bicep CLI is Installed
        run: |
          az bicep install --version ${bicepCliVersion}
          az bicep version

      - name: Build, Lint, and Validate Parameter Files (infra/)
        run: |
          set -euo pipefail
          main_bicep="infra/main.bicep"
          if [ ! -f "$main_bicep" ]; then
            echo "::error::Missing infra/main.bicep."
            exit 1
          fi

          echo "Running az bicep build on \${main_bicep}..."
          build_out="$(az bicep build --file "$main_bicep" --outfile "/tmp/azure-main.json" 2>&1)"
          if [ -n "$build_out" ]; then
            echo "$build_out"
          fi
          if echo "$build_out" | grep -E "Warning |Error "; then
            echo "::error::Bicep build reported warnings or errors in \${main_bicep}"
            exit 1
          fi

          echo "Running az bicep lint on \${main_bicep}..."
          lint_out="$(az bicep lint --file "$main_bicep" 2>&1)"
          if [ -n "$lint_out" ]; then
            echo "$lint_out"
          fi
          if echo "$lint_out" | grep -E "Warning |Error "; then
            echo "::error::Bicep lint reported warnings or errors in \${main_bicep}"
            exit 1
          fi

          for param_file in infra/*.bicepparam; do
            [ -f "$param_file" ] || continue
            base="$(basename "$param_file" .bicepparam)"
            out_file="/tmp/azure-\${base}.params.json"
            echo "Running az bicep build-params on \${param_file}..."
            params_out="$(az bicep build-params --file "$param_file" --outfile "$out_file" 2>&1)"
            if [ -n "$params_out" ]; then
              echo "$params_out"
            fi
            if echo "$params_out" | grep -E "Warning |Error "; then
              echo "::error::Bicep build-params reported warnings or errors in \${param_file}"
              exit 1
            fi

            if [[ "$base" == *".prod"* ]]; then
              e2e_flag="$(jq -r 'if .parameters.auth.value.enableE2ePasswordAuth != null then .parameters.auth.value.enableE2ePasswordAuth else .parameters.enableE2ePasswordAuth.value end' "$out_file")"
              if [ "$e2e_flag" != "false" ]; then
                echo "::error::Production parameter file \${param_file} must enforce enableE2ePasswordAuth = false (got: \${e2e_flag})"
                exit 1
              fi
              echo "Verified prod auth guardrail: enableE2ePasswordAuth == false in \${param_file}"
            fi
          done

          rm -f /tmp/azure-*.json
`;
}

function writeTextFile(filePath: string, content: string): void {
	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(filePath, content, 'utf8');
}

function writeTextFilePreservingModuleBlocks(filePath: string, content: string): void {
	const merged = existsSync(filePath)
		? preserveModuleAnchorBlocks(readFileSync(filePath, 'utf8'), content)
		: content;
	writeTextFile(filePath, merged);
}

function updateJsonFile(filePath: string, mutator: (data: Record<string, unknown>) => void): void {
	const raw = readFileSync(filePath, 'utf8');
	const indent = raw.includes('\n\t') ? '\t' : 2;
	const parsed = JSON.parse(raw) as Record<string, unknown>;
	mutator(parsed);
	writeFileSync(filePath, `${JSON.stringify(parsed, null, indent)}\n`, 'utf8');
}

/**
 * Sets string properties of a JSON file by editing the first `"key": "..."` line of each key in
 * place, leaving every other byte untouched (callers pass keys whose first occurrence is the
 * top-level one).
 *
 * `updateJsonFile` re-serializes the whole document, which expands short arrays onto several
 * lines. `apps/desktop-local/` lints its JSON with Biome (`bun run lint`, also run by
 * `desktop-local-ci.yml`), so a re-serialized file there fails the format check.
 */
function setJsonStringProperties(filePath: string, values: Record<string, string>): void {
	let src = readFileSync(filePath, 'utf8');
	for (const [key, value] of Object.entries(values)) {
		const pattern = new RegExp(
			`^(\\s*${JSON.stringify(key)}\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`,
			'm'
		);
		src = src.replace(pattern, (_match, prefix: string) => `${prefix}${JSON.stringify(value)}`);
	}
	writeFileSync(filePath, src, 'utf8');
}

function defaultWebLockfileRunner(cmd: string[], cwd: string): WebLockfileCommandResult {
	try {
		const proc = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' });
		return {
			exitCode: proc.exitCode,
			stdout: new TextDecoder().decode(proc.stdout),
			stderr: new TextDecoder().decode(proc.stderr)
		};
	} catch (error) {
		return {
			exitCode: null,
			error
		};
	}
}

/**
 * Refreshes `apps/web/bun.lock` after pruning dependencies from `apps/web/package.json` using
 * `bun install --lockfile-only --ignore-scripts`, without creating or leaving behind
 * `apps/web/node_modules`. Returns a non-fatal warning result on error instead of throwing.
 */
export function syncWebLockfile(
	webDir: string,
	options: SyncWebLockfileOptions = {}
): SyncWebLockfileResult {
	const pkgPath = join(webDir, 'package.json');
	const lockPath = join(webDir, 'bun.lock');
	if (!existsSync(pkgPath) || !existsSync(lockPath)) {
		return { status: 'skipped' };
	}

	const nodeModulesPath = join(webDir, 'node_modules');
	const hadNodeModules = existsSync(nodeModulesPath);
	const bunExecutable =
		options.bunExecutable ?? (typeof Bun !== 'undefined' ? process.execPath : 'bun');
	const runCommand = options.runCommand ?? defaultWebLockfileRunner;

	let result: WebLockfileCommandResult;
	try {
		result = runCommand([bunExecutable, 'install', '--lockfile-only', '--ignore-scripts'], webDir);
	} catch (error) {
		result = { exitCode: null, error };
	} finally {
		if (!hadNodeModules && existsSync(nodeModulesPath)) {
			rmSync(nodeModulesPath, { recursive: true, force: true });
		}
	}

	if (result.exitCode === 0 && result.error === undefined) {
		return { status: 'synced' };
	}

	const rawDetail =
		result.error instanceof Error
			? result.error.message
			: result.error !== undefined
				? String(result.error)
				: result.stderr?.trim() ||
					result.stdout?.trim() ||
					`exit code ${result.exitCode ?? 'unknown'}`;
	// `bun install` prints progress lines ("Resolving dependencies", ...) before the failure, so the
	// first line rarely says what went wrong. Prefer the first `error:` line, then the last line.
	const detailLines = rawDetail
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	const detail =
		detailLines.find((line) => /^error\b/i.test(line)) ?? detailLines.at(-1) ?? rawDetail;

	return {
		status: 'failed',
		warning: `Could not automatically refresh apps/web/bun.lock (${detail}). Run "cd apps/web && bun install" and commit the updated apps/web/bun.lock before pushing to CI.`
	};
}

function collectRustFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(dir).sort()) {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) {
			out.push(...collectRustFiles(full));
		} else if (entry.endsWith('.rs')) {
			out.push(full);
		}
	}
	return out;
}

const KNOWN_CLOUD_DIRS = ['aws', 'azure', 'gcp'] as const;
const PROMOTE_SKIP_ENTRIES = new Set([
	'.terraform',
	'.terraform.lock.hcl',
	'node_modules',
	'cdk.out'
]);

/**
 * Rewrites template-layout paths in a promoted infra README to the flattened `infra/` layout.
 * Absolute URLs are left untouched so links to the upstream template repository (which keeps
 * the `infra/<cloud>/<variant>/` layout) are not turned into dead links.
 */
export function rewritePromotedReadmePaths(
	content: string,
	selectedCloud: CloudProvider,
	selectedVariant: ArchitectureVariant
): string {
	return content
		.split(/(https?:\/\/[^\s)>\]]+)/)
		.map((segment, index) =>
			index % 2 === 1
				? segment
				: segment
						.replaceAll('../../../docs/', '../docs/')
						.replaceAll('../../../apps/', '../apps/')
						.replaceAll('../../../.github/', '../.github/')
						.replaceAll(`infra/${selectedCloud}/${selectedVariant}`, 'infra')
						.replaceAll(`infra/${selectedCloud}`, 'infra')
		)
		.join('');
}

function promoteInfraDirectory(
	infraRoot: string,
	selectedCloud: CloudProvider,
	selectedVariant: ArchitectureVariant
): void {
	const selectedDir = join(infraRoot, selectedCloud, selectedVariant);
	if (!existsSync(selectedDir)) {
		return;
	}

	const entries = readdirSync(selectedDir);
	for (const entry of entries) {
		if (PROMOTE_SKIP_ENTRIES.has(entry)) {
			continue;
		}
		const src = join(selectedDir, entry);
		const dest = join(infraRoot, entry);
		const st = statSync(src);
		if (st.isDirectory()) {
			cpSync(src, dest, {
				recursive: true,
				filter: (p) => {
					const name = p.split(/[\\/]/).pop() ?? '';
					return !PROMOTE_SKIP_ENTRIES.has(name);
				}
			});
		} else {
			let content = readFileSync(src, 'utf8');
			if (entry === 'README.md') {
				content = rewritePromotedReadmePaths(content, selectedCloud, selectedVariant);
			}
			writeFileSync(dest, content, 'utf8');
		}
	}

	// Adjust relative repo_root in promoted AWS Standard RDS CA bundle helper
	const rdsCaScriptPath = join(infraRoot, 'scripts/rds-ca-bundle.sh');
	if (existsSync(rdsCaScriptPath)) {
		const scriptSrc = readFileSync(rdsCaScriptPath, 'utf8');
		const updatedScript = scriptSrc.replace(
			'repo_root="$(cd "$(dirname "$0")/../../../.." && pwd)"',
			'repo_root="$(cd "$(dirname "$0")/../.." && pwd)"'
		);
		if (updatedScript !== scriptSrc) {
			writeFileSync(rdsCaScriptPath, updatedScript, 'utf8');
		}
	}

	for (const cloudDir of KNOWN_CLOUD_DIRS) {
		const target = join(infraRoot, cloudDir);
		if (existsSync(target)) {
			rmSync(target, { recursive: true, force: true });
		}
	}
}

function formatDependabotEntry(
	ecosystem: string,
	directory: string,
	extraLines: string[] = []
): string {
	return [
		`  - package-ecosystem: "${ecosystem}"`,
		`    directory: "${directory}"`,
		'    schedule:',
		'      interval: "weekly"',
		...extraLines
	].join('\n');
}

const SVELTE_DEPENDABOT_EXTRA_LINES = [
	'    groups:',
	'      vitest:',
	'        patterns:',
	'          - "vitest"',
	'          - "@vitest/*"',
	'    ignore:',
	'      # TypeScript 7.0.x does not yet fully support TypeScript 6.x features required by SvelteKit / svelte-check; wait for 7.1.0 stable.',
	'      - dependency-name: "typescript"',
	'        versions: ["7.0.x"]'
];

function buildDesktopLocalInitPlan(root: string, options: InitOptions): PlannedAction[] {
	const actions: PlannedAction[] = [];

	const addDelete = (relPath: string, detail: string) => {
		const fullPath = join(root, relPath);
		if (existsSync(fullPath)) {
			actions.push({
				kind: 'delete',
				path: relPath,
				detail,
				execute: () => rmSync(fullPath, { recursive: true, force: true })
			});
		}
	};

	const addWrite = (relPath: string, detail: string, execute: () => void) => {
		actions.push({ kind: 'write', path: relPath, detail, execute });
	};

	// Remove cloud-backed apps, IaC, root cloud Compose stack, Docker/Protobuf definitions, and cloud workflows
	addDelete('apps/web', 'Remove cloud web BFF application');
	addDelete('apps/api', 'Remove Standard Rust Connect RPC API');
	addDelete('apps/native', 'Remove cloud-backed Tauri native shell');
	addDelete('infra', 'Remove cloud infrastructure-as-code directories (GCP/AWS/Azure)');
	addDelete('compose.yaml', 'Remove root cloud emulator / PostgreSQL Compose stack');
	addDelete('.dockerignore', 'Remove root cloud container Docker ignore file');
	addDelete('docker', 'Remove Standard PostgreSQL RLS init scripts');
	addDelete('proto', 'Remove Protobuf definitions');
	addDelete('buf.yaml', 'Remove Buf workspace config');
	addDelete('buf.gen.yaml', 'Remove Buf codegen config');
	addDelete('modules', 'Remove Standard optional module catalog');

	addDelete('.github/workflows/web-app-ci.yml', 'Remove cloud Web App CI workflow');
	addDelete('.github/workflows/rust-api-ci.yml', 'Remove Rust API CI workflow');
	addDelete('.github/workflows/proto-stubs-ci.yml', 'Remove TypeScript Connect stub sync CI workflow');
	addDelete('.github/workflows/native-desktop-ci.yml', 'Remove Native Desktop CI workflow');
	addDelete('.github/workflows/native-mobile-ci.yml', 'Remove Native Mobile CI workflow');
	addDelete('.github/workflows/terraform-validate.yml', 'Remove GCP Terraform validate workflow');
	addDelete('.github/workflows/deploy-gcp.yml', 'Remove GCP Light deploy workflow');
	addDelete('.github/workflows/deploy-gcp-standard.yml', 'Remove GCP Standard deploy workflow');
	addDelete('.github/workflows/aws-cdk-ci.yml', 'Remove AWS CDK CI workflow');
	addDelete('.github/workflows/deploy-aws-light.yml', 'Remove AWS Light deploy workflow');
	addDelete('.github/workflows/deploy-aws-standard.yml', 'Remove AWS Standard deploy workflow');
	addDelete('.github/workflows/azure-bicep-ci.yml', 'Remove Azure Bicep CI workflow');
	addDelete('.github/workflows/deploy-azure-light.yml', 'Remove Azure Light deploy workflow');
	addDelete('.github/workflows/deploy-azure-standard.yml', 'Remove Azure Standard deploy workflow');
	addDelete('.github/workflows/scripts-ci.yml', 'Remove template-repository scripts CI workflow');
	addDelete(
		'.github/workflows/release-assets.yml',
		'Remove template-repository release assets workflow'
	);

	const dependabotPath = join(root, '.github/dependabot.yml');
	if (existsSync(dependabotPath)) {
		addWrite(
			'.github/dependabot.yml',
			'Simplify Dependabot config for standalone desktop-local project',
			() => {
				const entries = [formatDependabotEntry('github-actions', '/')];
				if (existsSync(join(root, 'package.json'))) {
					entries.push(formatDependabotEntry('bun', '/'));
				}
				entries.push(
					formatDependabotEntry('bun', '/apps/desktop-local', SVELTE_DEPENDABOT_EXTRA_LINES),
					formatDependabotEntry('cargo', '/apps/desktop-local/src-tauri')
				);
				writeFileSync(dependabotPath, `version: 2\nupdates:\n${entries.join('\n\n')}\n`, 'utf8');
			}
		);
	}

	// Upstream feedback Agent Skill + managed AGENTS.md section
	const feedbackSkillFullPath = join(root, UPSTREAM_FEEDBACK_SKILL_PATH);
	addWrite(
		UPSTREAM_FEEDBACK_SKILL_PATH,
		`Add ${UPSTREAM_FEEDBACK_SKILL_NAME} Agent Skill for upstream template feedback`,
		() => writeTextFile(feedbackSkillFullPath, upstreamFeedbackSkillContent())
	);

	const agentsMdPath = join(root, 'AGENTS.md');
	addWrite('AGENTS.md', 'Add/update managed upstream template feedback section', () => {
		const existing = existsSync(agentsMdPath) ? readFileSync(agentsMdPath, 'utf8') : null;
		writeTextFile(agentsMdPath, upsertManagedAgentsSection(existing));
	});

	// Optional application rename (--name=<slug>) using non-colliding -local identifiers
	if (options.name) {
		const slug = validateAppName(options.name);
		const display = toDisplayName(slug);
		const snake = toSnakeCase(slug);
		const localPkgName = `${slug}-desktop-local`;
		const localLibName = `${snake}_desktop_local_lib`;
		const localDisplayName = `${display} Local`;
		const localIdentifier = `com.example.${slug}-local`;

		const localPkgPath = join(root, 'apps/desktop-local/package.json');
		if (existsSync(localPkgPath)) {
			addWrite(
				'apps/desktop-local/package.json',
				`Set desktop-local package name to "${localPkgName}"`,
				() => {
					setJsonStringProperties(localPkgPath, { name: localPkgName });
				}
			);
		}

		const localLockPath = join(root, 'apps/desktop-local/bun.lock');
		if (existsSync(localLockPath)) {
			addWrite(
				'apps/desktop-local/bun.lock',
				`Sync desktop-local lockfile package name to "${localPkgName}"`,
				() => {
					const src = readFileSync(localLockPath, 'utf8');
					writeFileSync(
						localLockPath,
						src.replace('"name": "agent-ready-app-desktop-local"', `"name": "${localPkgName}"`),
						'utf8'
					);
				}
			);
		}

		const localCargoPath = join(root, 'apps/desktop-local/src-tauri/Cargo.toml');
		if (existsSync(localCargoPath)) {
			addWrite(
				'apps/desktop-local/src-tauri/Cargo.toml',
				`Update Tauri crate/lib names to "${localPkgName}"`,
				() => {
					const src = readFileSync(localCargoPath, 'utf8');
					const updated = src
						.replace(/^name = "agent-ready-app-desktop-local"/m, `name = "${localPkgName}"`)
						.replace(/^name = "agent_ready_app_desktop_local_lib"/m, `name = "${localLibName}"`)
						.replace(
							/^description = "Cloud-free standalone local Tauri v2 desktop application for agent-ready-app"/m,
							`description = "Cloud-free standalone local Tauri v2 desktop application for ${slug}"`
						);
					writeFileSync(localCargoPath, updated, 'utf8');
				}
			);
		}

		const localCargoLockPath = join(root, 'apps/desktop-local/src-tauri/Cargo.lock');
		if (existsSync(localCargoLockPath)) {
			addWrite(
				'apps/desktop-local/src-tauri/Cargo.lock',
				`Sync Tauri lockfile package name to "${localPkgName}"`,
				() => {
					const src = readFileSync(localCargoLockPath, 'utf8');
					writeFileSync(
						localCargoLockPath,
						src.replace(/^name = "agent-ready-app-desktop-local"/m, `name = "${localPkgName}"`),
						'utf8'
					);
				}
			);
		}

		const localMainPath = join(root, 'apps/desktop-local/src-tauri/src/main.rs');
		if (existsSync(localMainPath)) {
			addWrite(
				'apps/desktop-local/src-tauri/src/main.rs',
				`Update Tauri entrypoint crate reference to "${localLibName}"`,
				() => {
					const src = readFileSync(localMainPath, 'utf8');
					writeFileSync(
						localMainPath,
						src.replaceAll('agent_ready_app_desktop_local_lib', localLibName),
						'utf8'
					);
				}
			);
		}

		const localLibPath = join(root, 'apps/desktop-local/src-tauri/src/lib.rs');
		if (existsSync(localLibPath)) {
			addWrite(
				'apps/desktop-local/src-tauri/src/lib.rs',
				`Update fallback app title to "${localDisplayName}"`,
				() => {
					const src = readFileSync(localLibPath, 'utf8');
					writeFileSync(
						localLibPath,
						src.replace(
							'.unwrap_or("Agent Ready App Local")',
							`.unwrap_or("${localDisplayName}")`
						),
						'utf8'
					);
				}
			);
		}

		const localTauriConfPath = join(root, 'apps/desktop-local/src-tauri/tauri.conf.json');
		if (existsSync(localTauriConfPath)) {
			addWrite(
				'apps/desktop-local/src-tauri/tauri.conf.json',
				`Update Tauri productName ("${localDisplayName}") and identifier ("${localIdentifier}")`,
				() => {
					setJsonStringProperties(localTauriConfPath, {
						productName: localDisplayName,
						identifier: localIdentifier
					});
				}
			);
		}

		for (const relMessagesPath of [
			'apps/desktop-local/messages/en.json',
			'apps/desktop-local/messages/ja.json'
		]) {
			const messagesPath = join(root, relMessagesPath);
			if (existsSync(messagesPath)) {
				addWrite(relMessagesPath, `Set localized app_name to "${localDisplayName}"`, () => {
					setJsonStringProperties(messagesPath, { app_name: localDisplayName });
				});
			}
		}
	}

	return actions;
}

export function buildInitPlan(rawOptions: InitOptions): PlannedAction[] {
	const target = validateInitTarget(rawOptions.target);
	assertValidInitFlagCombination(target, {
		cloud: rawOptions.cloud,
		variant: rawOptions.variant,
		native: rawOptions.native,
		keepApi: Boolean(rawOptions.keepApi)
	});

	const root = resolve(rawOptions.rootDir);
	if (target === 'desktop-local') {
		return buildDesktopLocalInitPlan(root, rawOptions);
	}

	const native = validateNativePlatforms(rawOptions.native);
	const includeNative = native !== 'none';
	const includeNativeDesktop = native === 'all' || native === 'desktop';
	const includeNativeMobile = native === 'all' || native === 'mobile';

	const options = {
		...rawOptions,
		target,
		variant: validateVariant(rawOptions.variant),
		cloud: validateCloud(rawOptions.cloud),
		native,
		keepApi: Boolean(rawOptions.keepApi)
	};
	const actions: PlannedAction[] = [];

	const addDelete = (relPath: string, detail: string) => {
		const fullPath = join(root, relPath);
		if (existsSync(fullPath)) {
			actions.push({
				kind: 'delete',
				path: relPath,
				detail,
				execute: () => rmSync(fullPath, { recursive: true, force: true })
			});
		}
	};

	const addWrite = (relPath: string, detail: string, execute: () => void) => {
		actions.push({ kind: 'write', path: relPath, detail, execute });
	};

	const relocatePath = (fromPath: string, toPath: string) => {
		if (fromPath === toPath || !existsSync(fromPath)) return;
		mkdirSync(dirname(toPath), { recursive: true });
		cpSync(fromPath, toPath, { recursive: true, force: true });
		rmSync(fromPath, { recursive: true, force: true });
	};

	const appPkgPath = join(root, 'apps/web/package.json');
	const appLockPath = join(root, 'apps/web/bun.lock');
	const backendPath = join(root, 'apps/web/src/lib/server/backend.ts');
	const lightIndexPath = join(root, 'apps/web/src/lib/server/light/index.ts');
	const viteConfigPath = join(root, 'apps/web/vite.config.ts');
	const envPath = join(root, 'apps/web/src/lib/server/env.ts');
	const envExamplePath = join(root, 'apps/web/.env.example');
	const hasNative = includeNative && existsSync(join(root, 'apps/native'));
	const nativeScheme = options.name ? toScheme(options.name) : undefined;
	const composePath = join(root, 'compose.yaml');
	const tfValidatePath = join(root, '.github/workflows/terraform-validate.yml');
	const awsCdkCiPath = join(root, '.github/workflows/aws-cdk-ci.yml');
	const azureBicepCiPath = join(root, '.github/workflows/azure-bicep-ci.yml');
	// Capture the refs of the workflows that get regenerated below before anything is rewritten.
	const tfValidateActionRef = readWorkflowActionRefs(tfValidatePath);
	const awsCdkCiActionRef = readWorkflowActionRefs(awsCdkCiPath);
	const azureBicepCiActionRef = readWorkflowActionRefs(azureBicepCiPath);
	const azureBicepCliVersion = readBicepCliVersion(azureBicepCiPath);
	const dependabotPath = join(root, '.github/dependabot.yml');
	const infraRoot = join(root, 'infra');
	const selectedInfraSource = join(infraRoot, options.cloud, options.variant);

	const pruneUnusedCloudCerts = () => {
		const keepRdsBundle = options.cloud === 'aws' && options.variant === 'standard';
		const keepAzureBundle = options.cloud === 'azure' && options.variant === 'standard';
		const willKeepApi = options.variant === 'standard' || options.keepApi;

		const stripCertLinesFromDockerfile = (relDockerfile: string) => {
			const fullPath = join(root, relDockerfile);
			if (!existsSync(fullPath)) return;
			const removedBundles: string[] = [];
			if (!keepRdsBundle) removedBundles.push('rds-global-bundle.pem');
			if (!keepAzureBundle) removedBundles.push('azure-pg-root-ca.pem');
			if (removedBundles.length === 0) return;

			addWrite(
				relDockerfile,
				`Remove unused CA bundle COPY line(s) (${removedBundles.join(', ')})`,
				() => {
					const src = readFileSync(fullPath, 'utf8');
					const lines = src.split('\n').filter((line) => {
						if (!keepRdsBundle && line.includes('rds-global-bundle.pem')) return false;
						if (!keepAzureBundle && line.includes('azure-pg-root-ca.pem')) return false;
						return true;
					});
					writeFileSync(fullPath, lines.join('\n'), 'utf8');
				}
			);
		};

		if (!keepRdsBundle && !keepAzureBundle) {
			addDelete('apps/web/certs', 'Remove unused cloud PostgreSQL CA bundles');
			if (willKeepApi) {
				addDelete('apps/api/certs', 'Remove unused cloud PostgreSQL CA bundles');
			}
		} else {
			if (!keepRdsBundle) {
				addDelete('apps/web/certs/rds-global-bundle.pem', 'Remove unused AWS RDS CA bundle');
				if (willKeepApi) {
					addDelete('apps/api/certs/rds-global-bundle.pem', 'Remove unused AWS RDS CA bundle');
				}
			}
			if (!keepAzureBundle) {
				addDelete(
					'apps/web/certs/azure-pg-root-ca.pem',
					'Remove unused Azure PostgreSQL CA bundle'
				);
				if (willKeepApi) {
					addDelete(
						'apps/api/certs/azure-pg-root-ca.pem',
						'Remove unused Azure PostgreSQL CA bundle'
					);
				}
			}
		}

		stripCertLinesFromDockerfile('apps/web/Dockerfile');
		if (willKeepApi) {
			stripCertLinesFromDockerfile('apps/api/Dockerfile');
		}
	};

	if (options.variant === 'standard') {
		// 1. Prune Light-only BFF code, Lambda Web Functions artifacts, and tests
		addDelete(
			'apps/web/src/lib/server/light',
			'Remove Light direct-datastore BFF adapters (Cloud Firestore, Aurora DSQL, & Cosmos DB)'
		);
		addDelete('apps/web/tests/server/light', 'Remove Light-only BFF unit tests');
		addDelete('apps/web/lambda', 'Remove AWS Light Lambda Web Functions runtime & db-job');
		addDelete('apps/web/scripts/bundle-lambda.ts', 'Remove AWS Light Lambda bundle script');
		addDelete('apps/web/scripts/migrate-local.ts', 'Remove AWS Light local migration script');
		pruneUnusedCloudCerts();

		addWrite(
			'apps/web/src/lib/server/backend.ts',
			`Lock BFF backend entry point to Standard adapter only (${options.cloud.toUpperCase()})`,
			() => writeTextFile(backendPath, standardBackendTs(options.cloud))
		);

		if (existsSync(viteConfigPath)) {
			addWrite(
				'apps/web/vite.config.ts',
				'Simplify Vite config to @sveltejs/adapter-bun for Standard container runtime',
				() => writeTextFile(viteConfigPath, viteConfigTs(options.cloud, 'standard'))
			);
		}

		if (existsSync(envPath)) {
			addWrite(
				'apps/web/src/lib/server/env.ts',
				'Set DEFAULT_ARCHITECTURE_VARIANT to "standard"',
				() => {
					const src = readFileSync(envPath, 'utf8');
					const updated = src.replace(
						/export const DEFAULT_ARCHITECTURE_VARIANT: ArchitectureVariant = '(light|standard)';/,
						"export const DEFAULT_ARCHITECTURE_VARIANT: ArchitectureVariant = 'standard';"
					);
					writeFileSync(envPath, updated, 'utf8');
				}
			);
		}

		if (existsSync(appPkgPath)) {
			addWrite(
				'apps/web/package.json',
				'Remove Light-only packages (@google-cloud/firestore, postgres, @aws-sdk/*, @azure/*, @sveltejs/adapter-node) and Lambda scripts',
				() => {
					updateJsonFile(appPkgPath, (pkg) => {
						const scripts = pkg.scripts as Record<string, string> | undefined;
						if (scripts) {
							delete scripts['build:lambda'];
							delete scripts['bundle:lambda'];
							delete scripts['smoke:lambda'];
							delete scripts['db:migrate:local'];
						}
						const deps = pkg.dependencies as Record<string, string> | undefined;
						if (deps) {
							delete deps['@google-cloud/firestore'];
							delete deps['@aws-sdk/dsql-signer'];
							delete deps['@azure/cosmos'];
							delete deps['@azure/identity'];
							delete deps.postgres;
						}
						const devDeps = pkg.devDependencies as Record<string, string> | undefined;
						if (devDeps) {
							delete devDeps['@sveltejs/adapter-node'];
							delete devDeps['@aws-sdk/client-secrets-manager'];
							delete devDeps['@aws-sdk/client-ssm'];
						}
					});
				}
			);
		}

		addWrite(
			'apps/web/.env.example',
			`Write ${options.cloud.toUpperCase()} Standard environment variable template`,
			() =>
				writeTextFilePreservingModuleBlocks(
					envExamplePath,
					envExampleFor(options.cloud, 'standard', { includeNative: hasNative, nativeScheme })
				)
		);

		addWrite('compose.yaml', 'Switch default Compose stack to PostgreSQL 18 (Standard)', () =>
			writeTextFilePreservingModuleBlocks(composePath, standardComposeYaml())
		);

		// The generated Standard compose.yaml has no profiles, so `up -d` starts every service.
		for (const relPath of [
			'apps/web/src/lib/server/standard/index.ts',
			'apps/web/README.md',
			'apps/api/.env.example'
		]) {
			const fullPath = join(root, relPath);
			if (!existsSync(fullPath)) continue;
			addWrite(relPath, 'Point local PostgreSQL hints at "docker compose up -d"', () => {
				const src = readFileSync(fullPath, 'utf8');
				writeFileSync(
					fullPath,
					src
						.replaceAll(
							'docker compose --profile standard up -d --wait postgres',
							'docker compose up -d --wait'
						)
						.replaceAll('docker compose --profile standard up -d postgres', 'docker compose up -d')
						.replaceAll('docker compose --profile standard down', 'docker compose down'),
					'utf8'
				);
			});
		}

		for (const relPath of [
			'apps/api/README.md',
			'apps/api/test-support/src/lib.rs',
			'apps/api/tests/rls_integration.rs'
		]) {
			const fullPath = join(root, relPath);
			if (!existsSync(fullPath)) continue;
			addWrite(relPath, 'Point local PostgreSQL hints at "docker compose up -d --wait"', () => {
				const src = readFileSync(fullPath, 'utf8');
				writeFileSync(
					fullPath,
					src
						// Before the command of `postgres`, which is the start of this one.
						.replaceAll(
							'docker compose --profile standard up -d --wait postgres-test',
							'docker compose up -d --wait postgres-test'
						)
						.replaceAll(
							'docker compose --profile standard up -d --wait postgres',
							'docker compose up -d --wait'
						)
						.replaceAll('docker compose --profile standard down', 'docker compose down'),
					'utf8'
				);
			});
		}

		if (existsSync(selectedInfraSource)) {
			actions.push({
				kind: 'promote',
				path: 'infra',
				detail: `Promote infra/${options.cloud}/standard/ -> infra/ and remove provider subdirectories`,
				execute: () => promoteInfraDirectory(infraRoot, options.cloud, 'standard')
			});
		}

		if (options.cloud === 'aws') {
			addDelete(
				'.github/workflows/terraform-validate.yml',
				'Remove GCP Terraform validate workflow'
			);
			addDelete('.github/workflows/deploy-gcp.yml', 'Remove GCP Light deploy workflow');
			addDelete('.github/workflows/deploy-gcp-standard.yml', 'Remove GCP Standard deploy workflow');
			addDelete('.github/workflows/deploy-aws-light.yml', 'Remove AWS Light deploy workflow');
			addDelete('.github/workflows/azure-bicep-ci.yml', 'Remove Azure Bicep CI workflow');
			addDelete('.github/workflows/deploy-azure-light.yml', 'Remove Azure Light deploy workflow');
			addDelete(
				'.github/workflows/deploy-azure-standard.yml',
				'Remove Azure Standard deploy workflow'
			);

			const awsStdDeployPath = join(root, '.github/workflows/deploy-aws-standard.yml');
			if (existsSync(awsStdDeployPath)) {
				addWrite(
					'.github/workflows/deploy-aws-standard.yml',
					'Update promoted AWS Standard CDK paths to infra/',
					() => {
						const src = readFileSync(awsStdDeployPath, 'utf8');
						writeFileSync(
							awsStdDeployPath,
							src
								.replaceAll('infra/aws/standard', 'infra')
								.replaceAll('infra/aws/README.md', 'infra/README.md'),
							'utf8'
						);
					}
				);
			}

			addWrite(
				'.github/workflows/aws-cdk-ci.yml',
				'Simplify AWS CDK CI workflow to validate promoted infra/',
				() =>
					writeTextFilePreservingModuleBlocks(
						awsCdkCiPath,
						singleAwsCdkCiWorkflow('standard', awsCdkCiActionRef)
					)
			);
		} else if (options.cloud === 'azure') {
			addDelete(
				'.github/workflows/terraform-validate.yml',
				'Remove GCP Terraform validate workflow'
			);
			addDelete('.github/workflows/deploy-gcp.yml', 'Remove GCP Light deploy workflow');
			addDelete('.github/workflows/deploy-gcp-standard.yml', 'Remove GCP Standard deploy workflow');
			addDelete('.github/workflows/aws-cdk-ci.yml', 'Remove AWS CDK CI workflow');
			addDelete('.github/workflows/deploy-aws-light.yml', 'Remove AWS Light deploy workflow');
			addDelete('.github/workflows/deploy-aws-standard.yml', 'Remove AWS Standard deploy workflow');
			addDelete('.github/workflows/deploy-azure-light.yml', 'Remove Azure Light deploy workflow');

			const azureStdDeployPath = join(root, '.github/workflows/deploy-azure-standard.yml');
			if (existsSync(azureStdDeployPath)) {
				addWrite(
					'.github/workflows/deploy-azure-standard.yml',
					'Update promoted Azure Standard Bicep & script paths to infra/',
					() => {
						const src = readFileSync(azureStdDeployPath, 'utf8');
						writeFileSync(
							azureStdDeployPath,
							src
								.replaceAll('infra/azure/standard', 'infra')
								.replaceAll('infra/azure/README.md', 'infra/README.md'),
							'utf8'
						);
					}
				);
			}

			addWrite(
				'.github/workflows/azure-bicep-ci.yml',
				'Simplify Azure Bicep CI workflow to validate promoted infra/',
				() =>
					writeTextFile(
						azureBicepCiPath,
						singleAzureBicepCiWorkflow('standard', azureBicepCiActionRef, azureBicepCliVersion)
					)
			);
		} else {
			addDelete('.github/workflows/deploy-gcp.yml', 'Remove Light-only GCP deploy workflow');
			addDelete('.github/workflows/aws-cdk-ci.yml', 'Remove AWS CDK CI workflow');
			addDelete('.github/workflows/deploy-aws-light.yml', 'Remove AWS Light deploy workflow');
			addDelete('.github/workflows/deploy-aws-standard.yml', 'Remove AWS Standard deploy workflow');
			addDelete('.github/workflows/azure-bicep-ci.yml', 'Remove Azure Bicep CI workflow');
			addDelete('.github/workflows/deploy-azure-light.yml', 'Remove Azure Light deploy workflow');
			addDelete(
				'.github/workflows/deploy-azure-standard.yml',
				'Remove Azure Standard deploy workflow'
			);

			const stdDeployPath = join(root, '.github/workflows/deploy-gcp-standard.yml');
			if (existsSync(stdDeployPath)) {
				addWrite(
					'.github/workflows/deploy-gcp-standard.yml',
					'Update promoted Terraform README path to infra/README.md',
					() => {
						const src = readFileSync(stdDeployPath, 'utf8');
						writeFileSync(
							stdDeployPath,
							src
								.replaceAll('infra/gcp/standard/README.md', 'infra/README.md')
								.replaceAll('infra/gcp/README.md', 'infra/README.md'),
							'utf8'
						);
					}
				);
			}

			addWrite(
				'.github/workflows/terraform-validate.yml',
				'Simplify Terraform CI workflow to validate infra',
				() =>
					writeTextFile(tfValidatePath, singleTerraformValidateWorkflow(options.cloud, 'standard', tfValidateActionRef))
			);
		}
	} else {
		// Light variant (GCP Firestore, AWS Aurora DSQL, or Azure Cosmos DB)
		addDelete(
			'apps/web/src/lib/server/standard',
			'Remove Standard BFF adapter (Connect RPC client, internal JWT, PG auth pool)'
		);
		addDelete(
			'apps/web/src/lib/server/tenant-clients.ts',
			'Remove Standard-only tenant API client helper'
		);
		addDelete('apps/web/src/lib/gen', 'Remove generated Connect RPC / Protobuf stubs');
		addDelete('apps/web/tests/server/standard', 'Remove Standard-only BFF unit tests');
		addDelete(
			'apps/web/scripts/test-e2e-standard.ts',
			'Remove Standard full-stack E2E runner script'
		);
		addDelete(
			'apps/web/tests/scripts/test-e2e-standard.test.ts',
			'Remove Standard full-stack E2E runner unit tests'
		);
		addDelete('apps/web/e2e/standard.spec.ts', 'Remove Standard full-stack E2E spec');
		addDelete(
			'apps/web/e2e/standard-fixtures.ts',
			'Remove Standard E2E fixtures (they need the pg package)'
		);
		pruneUnusedCloudCerts();

		if (options.cloud === 'aws') {
			addDelete('apps/web/src/lib/server/light/gcp', 'Remove GCP Firestore Light adapter');
			addDelete('apps/web/src/lib/server/light/azure', 'Remove Azure Cosmos DB Light adapter');
			addDelete('apps/web/tests/server/light/firestore.test.ts', 'Remove GCP Firestore unit tests');
			addDelete('apps/web/tests/server/light/cosmos.test.ts', 'Remove Azure Cosmos DB unit tests');

			addWrite(
				'apps/web/src/lib/server/light/index.ts',
				'Lock Light BFF adapter to Amazon Aurora DSQL only',
				() => writeTextFile(lightIndexPath, awsLightIndexTs())
			);

			// The generated compose.yaml has a single `postgres` service and no profiles.
			for (const relPath of [
				'apps/web/src/lib/server/light/aws/dsql.ts',
				'apps/web/scripts/migrate-local.ts',
				'apps/web/tests/server/light/dsql.test.ts',
				'apps/web/tests/server/light/migrate-local.test.ts',
				'apps/web/messages/en.json',
				'apps/web/messages/ja.json'
			]) {
				const fullPath = join(root, relPath);
				if (!existsSync(fullPath)) continue;
				addWrite(relPath, 'Point local PostgreSQL hints at "docker compose up -d"', () => {
					const src = readFileSync(fullPath, 'utf8');
					writeFileSync(
						fullPath,
						src
							.replaceAll(
								'docker compose --profile aws-light up -d postgres-dsql',
								'docker compose up -d'
							)
							.replaceAll(
								'infra/aws/light/scripts/deploy-light.sh',
								'infra/scripts/deploy-light.sh'
							),
						'utf8'
					);
				});
			}

			const webReadmePath = join(root, 'apps/web/README.md');
			if (existsSync(webReadmePath)) {
				addWrite('apps/web/README.md', 'Describe the local PostgreSQL 18 in Light Mode', () => {
					const src = readFileSync(webReadmePath, 'utf8');
					writeFileSync(
						webReadmePath,
						src
							.replace(
								'# 1. Start the local Firestore Emulator from repo root',
								'# 1. Start local PostgreSQL 18 (local Aurora DSQL substitute) from repo root'
							)
							.replace(
								'# 3. Install dependencies and run the dev server\nbun install\nbun run --bun dev',
								'# 3. Install dependencies, apply local schema migrations, and run the dev server\nbun install\nbun run db:migrate:local\nbun run --bun dev'
							)
							.replaceAll(
								'docker compose --profile aws-light up -d postgres-dsql',
								'docker compose up -d'
							)
							.replaceAll('docker compose --profile aws-light down', 'docker compose down'),
						'utf8'
					);
				});
			}
		} else if (options.cloud === 'azure') {
			addDelete('apps/web/src/lib/server/light/gcp', 'Remove GCP Firestore Light adapter');
			addDelete('apps/web/src/lib/server/light/aws', 'Remove AWS Aurora DSQL Light adapter');
			addDelete('apps/web/lambda', 'Remove AWS Light Lambda Web Functions runtime & db-job');
			addDelete('apps/web/scripts/bundle-lambda.ts', 'Remove AWS Light Lambda bundle script');
			addDelete('apps/web/scripts/migrate-local.ts', 'Remove AWS Light local migration script');
			addDelete('apps/web/tests/server/light/firestore.test.ts', 'Remove GCP Firestore unit tests');
			addDelete('apps/web/tests/server/light/dsql.test.ts', 'Remove AWS Aurora DSQL unit tests');
			addDelete(
				'apps/web/tests/server/light/migrate-local.test.ts',
				'Remove AWS Light local migration unit tests'
			);
			addDelete(
				'apps/web/tests/server/light/lambda-runtime.test.ts',
				'Remove AWS Lambda runtime unit tests'
			);
			addDelete(
				'apps/web/tests/server/light/lambda-db-job.test.ts',
				'Remove AWS Lambda db-job unit tests'
			);

			addWrite(
				'apps/web/src/lib/server/light/index.ts',
				'Lock Light BFF adapter to Azure Cosmos DB for NoSQL only',
				() => writeTextFile(lightIndexPath, azureLightIndexTs())
			);

			// The generated compose.yaml has a single `cosmos-emulator` service and no profiles.
			for (const relPath of [
				'apps/web/src/lib/server/light/azure/config.ts',
				'apps/web/tests/server/light/cosmos.test.ts',
				'apps/web/messages/en.json',
				'apps/web/messages/ja.json'
			]) {
				const fullPath = join(root, relPath);
				if (!existsSync(fullPath)) continue;
				addWrite(relPath, 'Point local Cosmos DB Emulator hints at "docker compose up -d"', () => {
					const src = readFileSync(fullPath, 'utf8');
					writeFileSync(
						fullPath,
						src.replaceAll('docker compose --profile azure-light up -d', 'docker compose up -d'),
						'utf8'
					);
				});
			}

			const webReadmePath = join(root, 'apps/web/README.md');
			if (existsSync(webReadmePath)) {
				addWrite(
					'apps/web/README.md',
					'Describe the local Azure Cosmos DB Emulator in Light Mode',
					() => {
						const src = readFileSync(webReadmePath, 'utf8');
						writeFileSync(
							webReadmePath,
							src.replace(
								'# 1. Start the local Firestore Emulator from repo root',
								'# 1. Start the local Azure Cosmos DB Emulator from repo root'
							),
							'utf8'
						);
					}
				);
			}
		} else {
			addDelete('apps/web/src/lib/server/light/aws', 'Remove AWS Aurora DSQL Light adapter');
			addDelete('apps/web/src/lib/server/light/azure', 'Remove Azure Cosmos DB Light adapter');
			addDelete('apps/web/lambda', 'Remove AWS Light Lambda Web Functions runtime & db-job');
			addDelete('apps/web/scripts/bundle-lambda.ts', 'Remove AWS Light Lambda bundle script');
			addDelete('apps/web/scripts/migrate-local.ts', 'Remove AWS Light local migration script');
			addDelete('apps/web/tests/server/light/dsql.test.ts', 'Remove AWS Aurora DSQL unit tests');
			addDelete('apps/web/tests/server/light/cosmos.test.ts', 'Remove Azure Cosmos DB unit tests');
			addDelete(
				'apps/web/tests/server/light/migrate-local.test.ts',
				'Remove AWS Light local migration unit tests'
			);
			addDelete(
				'apps/web/tests/server/light/lambda-runtime.test.ts',
				'Remove AWS Lambda runtime unit tests'
			);
			addDelete(
				'apps/web/tests/server/light/lambda-db-job.test.ts',
				'Remove AWS Lambda db-job unit tests'
			);

			addWrite(
				'apps/web/src/lib/server/light/index.ts',
				'Lock Light BFF adapter to Cloud Firestore only',
				() => writeTextFile(lightIndexPath, gcpLightIndexTs())
			);
		}

		addWrite(
			'apps/web/src/lib/server/backend.ts',
			`Lock BFF backend entry point to Light adapter only (${options.cloud.toUpperCase()})`,
			() => writeTextFile(backendPath, lightBackendTs(options.cloud))
		);

		if (existsSync(viteConfigPath)) {
			addWrite(
				'apps/web/vite.config.ts',
				options.cloud === 'aws'
					? 'Keep Bun/Node dual adapter config for AWS Lambda Web Functions and prune Firestore/pg externals'
					: `Simplify Vite config to @sveltejs/adapter-bun for ${options.cloud.toUpperCase()} Light container runtime`,
				() => writeTextFile(viteConfigPath, viteConfigTs(options.cloud, 'light'))
			);
		}

		if (existsSync(envPath)) {
			addWrite(
				'apps/web/src/lib/server/env.ts',
				'Ensure DEFAULT_ARCHITECTURE_VARIANT is "light"',
				() => {
					const src = readFileSync(envPath, 'utf8');
					const updated = src.replace(
						/export const DEFAULT_ARCHITECTURE_VARIANT: ArchitectureVariant = '(light|standard)';/,
						"export const DEFAULT_ARCHITECTURE_VARIANT: ArchitectureVariant = 'light';"
					);
					writeFileSync(envPath, updated, 'utf8');
				}
			);
		}

		if (existsSync(appPkgPath)) {
			addWrite(
				'apps/web/package.json',
				options.cloud === 'aws'
					? 'Remove Standard-only, GCP-only, & Azure-only packages (@google-cloud/firestore, @azure/*, pg, @types/pg, @connectrpc/*, @bufbuild/*)'
					: options.cloud === 'azure'
						? 'Remove Standard-only, GCP-only, & AWS-only packages (@google-cloud/firestore, pg, @types/pg, @connectrpc/*, @bufbuild/*, postgres, @aws-sdk/*, @sveltejs/adapter-node)'
						: 'Remove Standard-only, AWS-only, & Azure-only packages (pg, @types/pg, @connectrpc/*, @bufbuild/*, postgres, @aws-sdk/*, @azure/*, @sveltejs/adapter-node)',
				() => {
					updateJsonFile(appPkgPath, (pkg) => {
						const scripts = pkg.scripts as Record<string, string> | undefined;
						if (scripts) {
							delete scripts['test:e2e:standard'];
							if (options.cloud !== 'aws') {
								delete scripts['build:lambda'];
								delete scripts['bundle:lambda'];
								delete scripts['smoke:lambda'];
								delete scripts['db:migrate:local'];
							}
						}
						const deps = pkg.dependencies as Record<string, string> | undefined;
						if (deps) {
							delete deps.pg;
							delete deps['@connectrpc/connect'];
							delete deps['@connectrpc/connect-web'];
							delete deps['@bufbuild/protobuf'];
							if (options.cloud === 'aws') {
								delete deps['@google-cloud/firestore'];
								delete deps['@azure/cosmos'];
								delete deps['@azure/identity'];
							} else if (options.cloud === 'azure') {
								delete deps['@google-cloud/firestore'];
								delete deps['@aws-sdk/dsql-signer'];
								delete deps.postgres;
							} else {
								delete deps['@aws-sdk/dsql-signer'];
								delete deps['@azure/cosmos'];
								delete deps['@azure/identity'];
								delete deps.postgres;
							}
						}
						const devDeps = pkg.devDependencies as Record<string, string> | undefined;
						if (devDeps) {
							delete devDeps['@types/pg'];
							delete devDeps['@bufbuild/protoc-gen-es'];
							if (options.cloud !== 'aws') {
								delete devDeps['@sveltejs/adapter-node'];
								delete devDeps['@aws-sdk/client-secrets-manager'];
								delete devDeps['@aws-sdk/client-ssm'];
							}
						}
					});
				}
			);
		}

		addWrite(
			'apps/web/.env.example',
			`Write ${options.cloud.toUpperCase()} Light environment variable template`,
			() =>
				writeTextFile(
					envExamplePath,
					envExampleFor(options.cloud, 'light', { includeNative: hasNative, nativeScheme })
				)
		);

		addWrite(
			'compose.yaml',
			options.cloud === 'aws'
				? 'Configure PostgreSQL 18 as local Aurora DSQL substitute in Compose stack'
				: options.cloud === 'azure'
					? 'Keep Azure Cosmos DB Linux vNext Emulator only in Compose stack'
					: 'Keep Firestore Emulator only in Compose stack',
			() =>
				writeTextFile(
					composePath,
					options.cloud === 'aws'
						? awsLightComposeYaml()
						: options.cloud === 'azure'
							? azureLightComposeYaml()
							: gcpLightComposeYaml()
				)
		);
		addDelete('docker', 'Remove Standard PostgreSQL RLS init scripts');
		addDelete(
			'.github/workflows/proto-stubs-ci.yml',
			'Remove TypeScript Connect stub sync CI workflow'
		);

		if (!options.keepApi) {
			addDelete('apps/api', 'Remove Standard Rust Connect RPC API');
			addDelete('proto', 'Remove Protobuf definitions');
			addDelete('buf.yaml', 'Remove Buf workspace config');
			addDelete('buf.gen.yaml', 'Remove Buf codegen config');
			addDelete('.github/workflows/rust-api-ci.yml', 'Remove Rust API CI workflow');
		}

		if (existsSync(selectedInfraSource)) {
			actions.push({
				kind: 'promote',
				path: 'infra',
				detail: `Promote infra/${options.cloud}/light/ -> infra/ and remove provider subdirectories`,
				execute: () => promoteInfraDirectory(infraRoot, options.cloud, 'light')
			});
		}

		if (options.cloud === 'aws') {
			addDelete(
				'.github/workflows/terraform-validate.yml',
				'Remove GCP Terraform validate workflow'
			);
			addDelete('.github/workflows/deploy-gcp.yml', 'Remove GCP Light deploy workflow');
			addDelete('.github/workflows/deploy-gcp-standard.yml', 'Remove GCP Standard deploy workflow');
			addDelete('.github/workflows/deploy-aws-standard.yml', 'Remove AWS Standard deploy workflow');
			addDelete('.github/workflows/azure-bicep-ci.yml', 'Remove Azure Bicep CI workflow');
			addDelete('.github/workflows/deploy-azure-light.yml', 'Remove Azure Light deploy workflow');
			addDelete(
				'.github/workflows/deploy-azure-standard.yml',
				'Remove Azure Standard deploy workflow'
			);

			const awsLightDeployPath = join(root, '.github/workflows/deploy-aws-light.yml');
			if (existsSync(awsLightDeployPath)) {
				addWrite(
					'.github/workflows/deploy-aws-light.yml',
					'Update promoted AWS Light CDK paths to infra/',
					() => {
						const src = readFileSync(awsLightDeployPath, 'utf8');
						writeFileSync(
							awsLightDeployPath,
							src
								.replaceAll('infra/aws/light', 'infra')
								.replaceAll('infra/aws/README.md', 'infra/README.md'),
							'utf8'
						);
					}
				);
			}

			addWrite(
				'.github/workflows/aws-cdk-ci.yml',
				'Simplify AWS CDK CI workflow to validate promoted infra/',
				() => writeTextFile(awsCdkCiPath, singleAwsCdkCiWorkflow('light', awsCdkCiActionRef))
			);
		} else if (options.cloud === 'azure') {
			addDelete(
				'.github/workflows/terraform-validate.yml',
				'Remove GCP Terraform validate workflow'
			);
			addDelete('.github/workflows/deploy-gcp.yml', 'Remove GCP Light deploy workflow');
			addDelete('.github/workflows/deploy-gcp-standard.yml', 'Remove GCP Standard deploy workflow');
			addDelete('.github/workflows/aws-cdk-ci.yml', 'Remove AWS CDK CI workflow');
			addDelete('.github/workflows/deploy-aws-light.yml', 'Remove AWS Light deploy workflow');
			addDelete('.github/workflows/deploy-aws-standard.yml', 'Remove AWS Standard deploy workflow');
			addDelete(
				'.github/workflows/deploy-azure-standard.yml',
				'Remove Azure Standard deploy workflow'
			);

			const azureLightDeployPath = join(root, '.github/workflows/deploy-azure-light.yml');
			if (existsSync(azureLightDeployPath)) {
				addWrite(
					'.github/workflows/deploy-azure-light.yml',
					'Update promoted Azure Light Bicep paths to infra/',
					() => {
						const src = readFileSync(azureLightDeployPath, 'utf8');
						writeFileSync(
							azureLightDeployPath,
							src
								.replaceAll('infra/azure/light', 'infra')
								.replaceAll('infra/azure/README.md', 'infra/README.md'),
							'utf8'
						);
					}
				);
			}

			addWrite(
				'.github/workflows/azure-bicep-ci.yml',
				'Simplify Azure Bicep CI workflow to validate promoted infra/',
				() =>
					writeTextFile(
						azureBicepCiPath,
						singleAzureBicepCiWorkflow('light', azureBicepCiActionRef, azureBicepCliVersion)
					)
			);
		} else {
			addDelete(
				'.github/workflows/deploy-gcp-standard.yml',
				'Remove Standard-only GCP deploy workflow'
			);
			addDelete('.github/workflows/aws-cdk-ci.yml', 'Remove AWS CDK CI workflow');
			addDelete('.github/workflows/deploy-aws-light.yml', 'Remove AWS Light deploy workflow');
			addDelete('.github/workflows/deploy-aws-standard.yml', 'Remove AWS Standard deploy workflow');
			addDelete('.github/workflows/azure-bicep-ci.yml', 'Remove Azure Bicep CI workflow');
			addDelete('.github/workflows/deploy-azure-light.yml', 'Remove Azure Light deploy workflow');
			addDelete(
				'.github/workflows/deploy-azure-standard.yml',
				'Remove Azure Standard deploy workflow'
			);

			const lightDeployPath = join(root, '.github/workflows/deploy-gcp.yml');
			if (existsSync(lightDeployPath)) {
				addWrite(
					'.github/workflows/deploy-gcp.yml',
					'Update promoted Terraform README path to infra/README.md',
					() => {
						const src = readFileSync(lightDeployPath, 'utf8');
						writeFileSync(
							lightDeployPath,
							src
								.replaceAll('infra/gcp/light/README.md', 'infra/README.md')
								.replaceAll('infra/gcp/README.md', 'infra/README.md'),
							'utf8'
						);
					}
				);
			}

			addWrite(
				'.github/workflows/terraform-validate.yml',
				'Simplify Terraform CI workflow to validate infra',
				() => writeTextFile(tfValidatePath, singleTerraformValidateWorkflow(options.cloud, 'light', tfValidateActionRef))
			);
		}
	}

	if (!includeNative) {
		addDelete('apps/native', 'Remove cloud-backed Tauri native shell (--native=none)');
		addDelete(
			'.github/workflows/native-desktop-ci.yml',
			'Remove Native Desktop CI workflow (--native=none)'
		);
		addDelete(
			'.github/workflows/native-mobile-ci.yml',
			'Remove Native Mobile CI workflow (--native=none)'
		);
	} else if (!includeNativeMobile) {
		addDelete(
			'apps/native/src-tauri/gen/android',
			'Remove Android project (--native=desktop)'
		);
		addDelete(
			'apps/native/src-tauri/gen/apple',
			'Remove Apple/iOS project (--native=desktop)'
		);
		addDelete(
			'apps/native/src-tauri/tauri.android.conf.json',
			'Remove Android Tauri config override (--native=desktop)'
		);
		addDelete(
			'apps/native/src-tauri/tauri.ios.conf.json',
			'Remove iOS Tauri config override (--native=desktop)'
		);
		addDelete(
			'.github/workflows/native-mobile-ci.yml',
			'Remove Native Mobile CI workflow (--native=desktop)'
		);
	} else if (!includeNativeDesktop) {
		addDelete(
			'.github/workflows/native-desktop-ci.yml',
			'Remove Native Desktop CI workflow (--native=mobile)'
		);
	}

	addDelete('apps/desktop-local', 'Remove standalone local-only Tauri v2 desktop app');
	addDelete(
		'.github/workflows/desktop-local-ci.yml',
		'Remove standalone local desktop CI workflow'
	);
	addDelete('.github/workflows/scripts-ci.yml', 'Remove template-repository scripts CI workflow');
	addDelete(
		'.github/workflows/release-assets.yml',
		'Remove template-repository release assets workflow'
	);

	if (existsSync(dependabotPath)) {
		const keepApi = options.variant === 'standard' || options.keepApi;
		const infraEcosystem =
			options.cloud === 'aws' ? 'bun' : options.cloud === 'gcp' ? 'terraform' : null;
		addWrite(
			'.github/dependabot.yml',
			infraEcosystem
				? `Simplify Dependabot config for promoted /infra directory (${infraEcosystem})`
				: 'Simplify Dependabot config for Azure Bicep project',
			() => {
				const entries = [formatDependabotEntry('github-actions', '/')];
				if (existsSync(join(root, 'package.json'))) {
					entries.push(formatDependabotEntry('bun', '/'));
				}
				if (infraEcosystem) {
					entries.push(formatDependabotEntry(infraEcosystem, '/infra'));
				}
				entries.push(formatDependabotEntry('bun', '/apps/web', SVELTE_DEPENDABOT_EXTRA_LINES));
				if (hasNative) {
					entries.push(formatDependabotEntry('bun', '/apps/native'));
				}
				if (keepApi) {
					entries.push(formatDependabotEntry('cargo', '/apps/api'));
				}
				if (hasNative) {
					entries.push(formatDependabotEntry('cargo', '/apps/native/src-tauri'));
				}
				if (existsSync(join(root, 'apps/web/Dockerfile'))) {
					entries.push(formatDependabotEntry('docker', '/apps/web'));
				}
				if (keepApi && existsSync(join(root, 'apps/api/Dockerfile'))) {
					entries.push(formatDependabotEntry('docker', '/apps/api'));
				}
				writeFileSync(dependabotPath, `version: 2\nupdates:\n${entries.join('\n\n')}\n`, 'utf8');
			}
		);
	}

	// Upstream feedback Agent Skill + managed AGENTS.md section
	const feedbackSkillFullPath = join(root, UPSTREAM_FEEDBACK_SKILL_PATH);
	addWrite(
		UPSTREAM_FEEDBACK_SKILL_PATH,
		`Add ${UPSTREAM_FEEDBACK_SKILL_NAME} Agent Skill for upstream template feedback`,
		() => writeTextFile(feedbackSkillFullPath, upstreamFeedbackSkillContent())
	);

	const agentsMdPath = join(root, 'AGENTS.md');
	addWrite('AGENTS.md', 'Add/update managed upstream template feedback section', () => {
		const existing = existsSync(agentsMdPath) ? readFileSync(agentsMdPath, 'utf8') : null;
		writeTextFile(
			agentsMdPath,
			upsertManagedAgentsSection(existing, { optionalModules: options.variant === 'standard' })
		);
	});

	// Optional application rename (--name=<slug>)
	if (options.name) {
		const slug = options.name;
		const display = toDisplayName(slug);
		const pascal = toPascalCase(slug);
		const snake = toSnakeCase(slug);
		const scheme = toScheme(slug);

		if (existsSync(appPkgPath)) {
			addWrite('apps/web/package.json', `Set package name to "${slug}"`, () => {
				updateJsonFile(appPkgPath, (pkg) => {
					pkg.name = slug;
				});
			});
		}

		if (existsSync(appLockPath)) {
			addWrite('apps/web/bun.lock', `Sync web lockfile package name to "${slug}"`, () => {
				const src = readFileSync(appLockPath, 'utf8');
				writeFileSync(
					appLockPath,
					src.replace('"name": "agent-ready-app"', `"name": "${slug}"`),
					'utf8'
				);
			});
		}

		const apiCargoPath = join(root, 'apps/api/Cargo.toml');
		const willKeepApi = options.variant === 'standard' || options.keepApi;
		if (willKeepApi && existsSync(apiCargoPath)) {
			addWrite('apps/api/Cargo.toml', `Set Rust API crate name to "${slug}-api"`, () => {
				const src = readFileSync(apiCargoPath, 'utf8');
				writeFileSync(
					apiCargoPath,
					src.replace(/^name = "agent-ready-app-api"/m, `name = "${slug}-api"`),
					'utf8'
				);
			});
		}

		// The crates next to the library depend on it by name, and the server names the binary after it.
		const domainsPath = join(root, 'apps/api/domains');
		const domains = existsSync(domainsPath) ? readdirSync(domainsPath).sort() : [];
		for (const dir of ['server', 'test-support', ...domains.map((name) => `domains/${name}`)]) {
			const relPath = `apps/api/${dir}/Cargo.toml`;
			const fullPath = join(root, relPath);
			if (!willKeepApi || !existsSync(fullPath)) continue;
			addWrite(relPath, `Update Rust API crate name to "${slug}-api"`, () => {
				const src = readFileSync(fullPath, 'utf8');
				writeFileSync(
					fullPath,
					src.replace(/^(name = ")?agent-ready-app-api\b/gm, `$1${slug}-api`),
					'utf8'
				);
			});
		}

		const apiCargoLockPath = join(root, 'apps/api/Cargo.lock');
		if (willKeepApi && existsSync(apiCargoLockPath)) {
			addWrite(
				'apps/api/Cargo.lock',
				`Sync Rust API lockfile package name to "${slug}-api"`,
				() => {
					const src = readFileSync(apiCargoLockPath, 'utf8');
					writeFileSync(
						apiCargoLockPath,
						src.replaceAll('"agent-ready-app-api"', `"${slug}-api"`),
						'utf8'
					);
				}
			);
		}

		// The library crate name follows the package name, so `use agent_ready_app_api::...` must follow too.
		const apiRustFiles = willKeepApi
			? ['domains', 'server', 'src', 'test-support', 'tests'].flatMap((dir) =>
					collectRustFiles(join(root, 'apps/api', dir))
				)
			: [];
		for (const rustPath of apiRustFiles) {
			if (!readFileSync(rustPath, 'utf8').includes('agent_ready_app_api')) continue;
			const relRustPath = relative(root, rustPath).split('\\').join('/');
			addWrite(relRustPath, `Update Rust API crate references to "${snake}_api"`, () => {
				const src = readFileSync(rustPath, 'utf8');
				writeFileSync(rustPath, src.replaceAll('agent_ready_app_api', `${snake}_api`), 'utf8');
			});
		}

		// The README shows how to write a crate that depends on the library.
		const apiReadmePath = join(root, 'apps/api/README.md');
		if (willKeepApi && existsSync(apiReadmePath)) {
			addWrite(
				'apps/api/README.md',
				`Update Rust API crate name in the examples to "${slug}-api"`,
				() => {
					const src = readFileSync(apiReadmePath, 'utf8');
					writeFileSync(
						apiReadmePath,
						src
							.replaceAll('agent_ready_app_api', `${snake}_api`)
							.replaceAll('agent-ready-app-api = {', `${slug}-api = {`),
						'utf8'
					);
				}
			);
		}

		const apiEnvExamplePath = join(root, 'apps/api/.env.example');
		if (
			willKeepApi &&
			existsSync(apiEnvExamplePath) &&
			readFileSync(apiEnvExamplePath, 'utf8').includes('agent_ready_app_api')
		) {
			addWrite(
				'apps/api/.env.example',
				`Update Rust API RUST_LOG crate example to "${snake}_api"`,
				() => {
					const src = readFileSync(apiEnvExamplePath, 'utf8');
					writeFileSync(
						apiEnvExamplePath,
						src.replaceAll('agent_ready_app_api', `${snake}_api`),
						'utf8'
					);
				}
			);
		}

		const apiDockerfilePath = join(root, 'apps/api/Dockerfile');
		if (willKeepApi && existsSync(apiDockerfilePath)) {
			addWrite('apps/api/Dockerfile', `Update Rust API binary name to "${slug}-api"`, () => {
				const src = readFileSync(apiDockerfilePath, 'utf8');
				writeFileSync(
					apiDockerfilePath,
					src.replaceAll('agent-ready-app-api', `${slug}-api`),
					'utf8'
				);
			});
		}

		const nativePkgName = `${slug}-native`;
		const nativeSnake = `${snake}_native`;
		const bundleId = `com.example.${slug}`;
		const androidPkg = `com.example.${snake}`;

		if (hasNative) {
			const nativePkgPath = join(root, 'apps/native/package.json');
			if (existsSync(nativePkgPath)) {
				addWrite(
					'apps/native/package.json',
					`Set native package name to "${nativePkgName}"`,
					() => {
						updateJsonFile(nativePkgPath, (pkg) => {
							pkg.name = nativePkgName;
						});
					}
				);
			}

			const nativeLockPath = join(root, 'apps/native/bun.lock');
			if (existsSync(nativeLockPath)) {
				addWrite(
					'apps/native/bun.lock',
					`Sync native lockfile package name to "${nativePkgName}"`,
					() => {
						const src = readFileSync(nativeLockPath, 'utf8');
						writeFileSync(
							nativeLockPath,
							src.replace('"name": "agent-ready-app-native"', `"name": "${nativePkgName}"`),
							'utf8'
						);
					}
				);
			}

			const nativeCargoPath = join(root, 'apps/native/src-tauri/Cargo.toml');
			if (existsSync(nativeCargoPath)) {
				addWrite(
					'apps/native/src-tauri/Cargo.toml',
					`Update Tauri crate/lib names to "${nativePkgName}"`,
					() => {
						const src = readFileSync(nativeCargoPath, 'utf8');
						const updated = src
							.replace(/^name = "agent-ready-app-native"/m, `name = "${nativePkgName}"`)
							.replace(/^name = "agent_ready_app_native_lib"/m, `name = "${nativeSnake}_lib"`)
							.replace(
								/^description = "Tauri v2 native shell \(desktop and mobile\) for agent-ready-app"/m,
								`description = "Tauri v2 native shell (desktop and mobile) for ${slug}"`
							);
						writeFileSync(nativeCargoPath, updated, 'utf8');
					}
				);
			}

			const nativeCargoLockPath = join(root, 'apps/native/src-tauri/Cargo.lock');
			if (existsSync(nativeCargoLockPath)) {
				addWrite(
					'apps/native/src-tauri/Cargo.lock',
					`Sync Tauri lockfile package name to "${nativePkgName}"`,
					() => {
						const src = readFileSync(nativeCargoLockPath, 'utf8');
						writeFileSync(
							nativeCargoLockPath,
							src.replace(/^name = "agent-ready-app-native"/m, `name = "${nativePkgName}"`),
							'utf8'
						);
					}
				);
			}

			const nativeMainPath = join(root, 'apps/native/src-tauri/src/main.rs');
			if (existsSync(nativeMainPath)) {
				addWrite(
					'apps/native/src-tauri/src/main.rs',
					`Update Tauri entrypoint crate reference to "${nativeSnake}_lib"`,
					() => {
						const src = readFileSync(nativeMainPath, 'utf8');
						writeFileSync(
							nativeMainPath,
							src.replaceAll('agent_ready_app_native_lib', `${nativeSnake}_lib`),
							'utf8'
						);
					}
				);
			}

			const nativeIdentityPath = join(root, 'apps/native/src-tauri/src/identity.rs');
			if (existsSync(nativeIdentityPath)) {
				addWrite(
					'apps/native/src-tauri/src/identity.rs',
					`Set DEEP_LINK_SCHEME to "${scheme}"`,
					() => {
						const src = readFileSync(nativeIdentityPath, 'utf8');
						writeFileSync(
							nativeIdentityPath,
							src.replace(
								/pub const DEEP_LINK_SCHEME: &str = "agentreadyapp";/,
								`pub const DEEP_LINK_SCHEME: &str = "${scheme}";`
							),
							'utf8'
						);
					}
				);
			}

			const nativeLibPath = join(root, 'apps/native/src-tauri/src/lib.rs');
			if (existsSync(nativeLibPath)) {
				addWrite(
					'apps/native/src-tauri/src/lib.rs',
					`Set DEFAULT_WINDOW_TITLE to "${display}"`,
					() => {
						const src = readFileSync(nativeLibPath, 'utf8');
						writeFileSync(
							nativeLibPath,
							src.replace(
								/const DEFAULT_WINDOW_TITLE: &str = "Agent Ready App";/,
								`const DEFAULT_WINDOW_TITLE: &str = "${display}";`
							),
							'utf8'
						);
					}
				);
			}

			const nativeIndexHtmlPath = join(root, 'apps/native/public/index.html');
			if (existsSync(nativeIndexHtmlPath)) {
				addWrite(
					'apps/native/public/index.html',
					`Set native setup page display name to "${display}"`,
					() => {
						const src = readFileSync(nativeIndexHtmlPath, 'utf8');
						writeFileSync(nativeIndexHtmlPath, src.replaceAll('Agent Ready App', display), 'utf8');
					}
				);
			}

			const nativeCapabilityPath = join(root, 'apps/native/src-tauri/capabilities/default.json');
			if (existsSync(nativeCapabilityPath)) {
				addWrite(
					'apps/native/src-tauri/capabilities/default.json',
					`Set native capability description display name to "${display}"`,
					() => {
						const src = readFileSync(nativeCapabilityPath, 'utf8');
						writeFileSync(
							nativeCapabilityPath,
							src.replaceAll('Agent Ready App', display),
							'utf8'
						);
					}
				);
			}
		}

		// The web server's development default must name the same scheme as the native shell, or the
		// OS-browser sign-in handoff targets a scheme that the renamed native app does not register.
		const webNativeAuthPath = join(root, 'apps/web/src/lib/server/native-auth.ts');
		if (existsSync(webNativeAuthPath)) {
			addWrite(
				'apps/web/src/lib/server/native-auth.ts',
				`Set DEFAULT_DEV_NATIVE_DEEP_LINK_SCHEME to "${scheme}"`,
				() => {
					const src = readFileSync(webNativeAuthPath, 'utf8');
					writeFileSync(
						webNativeAuthPath,
						src.replace(
							/export const DEFAULT_DEV_NATIVE_DEEP_LINK_SCHEME = 'agentreadyapp';/,
							`export const DEFAULT_DEV_NATIVE_DEEP_LINK_SCHEME = '${scheme}';`
						),
						'utf8'
					);
				}
			);
		}

		if (hasNative) {
			const tauriConfPath = join(root, 'apps/native/src-tauri/tauri.conf.json');
			if (existsSync(tauriConfPath)) {
				addWrite(
					'apps/native/src-tauri/tauri.conf.json',
					`Update Tauri productName ("${display}"), identifier ("${bundleId}"), and deep-link scheme ("${scheme}")`,
					() => {
						updateJsonFile(tauriConfPath, (conf) => {
							conf.productName = display;
							conf.identifier = bundleId;
							const plugins = conf.plugins as
								| {
										'deep-link'?: {
											desktop?: { schemes?: string[] };
											mobile?: { scheme?: string[] }[];
										};
								  }
								| undefined;
							const deepLink = plugins?.['deep-link'];
							if (deepLink?.desktop) {
								deepLink.desktop.schemes = [scheme];
							}
							for (const entry of deepLink?.mobile ?? []) {
								if (entry.scheme?.includes('agentreadyapp')) {
									entry.scheme = [scheme];
								}
							}
						});
					}
				);
			}
		}

		if (hasNative && includeNativeMobile) {
			// Android project identifier, package, theme, display name, and deep-link scheme.
			const androidRootRel = 'apps/native/src-tauri/gen/android';
			const androidGradleRel = `${androidRootRel}/app/build.gradle.kts`;
			const androidGradlePath = join(root, androidGradleRel);
			if (existsSync(androidGradlePath)) {
				addWrite(
					androidGradleRel,
					`Set Android namespace and applicationId to "${androidPkg}"`,
					() => {
						const src = readFileSync(androidGradlePath, 'utf8');
						writeFileSync(
							androidGradlePath,
							src
								.replaceAll(
									'namespace = "com.example.agent_ready_app"',
									`namespace = "${androidPkg}"`
								)
								.replaceAll(
									'applicationId = "com.example.agent_ready_app"',
									`applicationId = "${androidPkg}"`
								),
							'utf8'
						);
					}
				);
			}

			// The deep-link plugin rewrites this intent filter from `tauri.conf.json` on every
			// Android build, and the native unit tests compare the two, so rename both together.
			const androidManifestRel = `${androidRootRel}/app/src/main/AndroidManifest.xml`;
			const androidManifestPath = join(root, androidManifestRel);
			if (existsSync(androidManifestPath)) {
				addWrite(
					androidManifestRel,
					`Set Android theme ("Theme.${nativeSnake}") and deep-link scheme ("${scheme}")`,
					() => {
						const src = readFileSync(androidManifestPath, 'utf8');
						writeFileSync(
							androidManifestPath,
							src
								.replaceAll(
									'android:theme="@style/Theme.agent_ready_app_native"',
									`android:theme="@style/Theme.${nativeSnake}"`
								)
								.replaceAll('android:scheme="agentreadyapp"', `android:scheme="${scheme}"`),
							'utf8'
						);
					}
				);
			}

			const androidStringsRel = `${androidRootRel}/app/src/main/res/values/strings.xml`;
			const androidStringsPath = join(root, androidStringsRel);
			if (existsSync(androidStringsPath)) {
				addWrite(androidStringsRel, `Set Android app name to "${display}"`, () => {
					const src = readFileSync(androidStringsPath, 'utf8');
					writeFileSync(
						androidStringsPath,
						src.replaceAll('"Agent Ready App"', `"${display}"`),
						'utf8'
					);
				});
			}

			for (const themeRel of [
				`${androidRootRel}/app/src/main/res/values/themes.xml`,
				`${androidRootRel}/app/src/main/res/values-night/themes.xml`
			]) {
				const themePath = join(root, themeRel);
				if (existsSync(themePath)) {
					addWrite(themeRel, `Set Android theme name to "Theme.${nativeSnake}"`, () => {
						const src = readFileSync(themePath, 'utf8');
						writeFileSync(
							themePath,
							src.replaceAll('Theme.agent_ready_app_native', `Theme.${nativeSnake}`),
							'utf8'
						);
					});
				}
			}

			const androidMainActivityRel = `${androidRootRel}/app/src/main/java/com/example/agent_ready_app/MainActivity.kt`;
			const androidMainActivityPath = join(root, androidMainActivityRel);
			if (existsSync(androidMainActivityPath)) {
				addWrite(
					androidMainActivityRel,
					`Set MainActivity package to "${androidPkg}"`,
					() => {
						const src = readFileSync(androidMainActivityPath, 'utf8');
						writeFileSync(
							androidMainActivityPath,
							src.replaceAll('package com.example.agent_ready_app', `package ${androidPkg}`),
							'utf8'
						);
					}
				);
			}

			if (snake !== 'agent_ready_app') {
				const oldJavaDirRel = `${androidRootRel}/app/src/main/java/com/example/agent_ready_app`;
				const newJavaDirRel = `${androidRootRel}/app/src/main/java/com/example/${snake}`;
				if (existsSync(join(root, oldJavaDirRel))) {
					addWrite(
						newJavaDirRel,
						`Relocate Android Kotlin sources from ${oldJavaDirRel}`,
						() => relocatePath(join(root, oldJavaDirRel), join(root, newJavaDirRel))
					);
				}

				const oldBuildSrcRel = `${androidRootRel}/buildSrc/src/main/java/com/example/agent_ready_app`;
				const newBuildSrcRel = `${androidRootRel}/buildSrc/src/main/java/com/example/${snake}`;
				if (existsSync(join(root, oldBuildSrcRel))) {
					addWrite(
						newBuildSrcRel,
						`Relocate Android buildSrc sources from ${oldBuildSrcRel}`,
						() => relocatePath(join(root, oldBuildSrcRel), join(root, newBuildSrcRel))
					);
				}
			}

			// Apple / iOS Xcode project, targets, schemes, bundle identifier, and deep-link scheme.
			// Replace the package name once per file, without a separate `_iOS` pass: a slug that itself
			// ends in "agent-ready-app" (e.g. `my-agent-ready-app`) would be matched and expanded twice.
			const appleRootRel = 'apps/native/src-tauri/gen/apple';
			const projectYmlRel = `${appleRootRel}/project.yml`;
			const projectYmlPath = join(root, projectYmlRel);
			if (existsSync(projectYmlPath)) {
				addWrite(
					projectYmlRel,
					`Rename XcodeGen project/target to "${nativePkgName}" and bundle ID to "${bundleId}"`,
					() => {
						const src = readFileSync(projectYmlPath, 'utf8');
						writeFileSync(
							projectYmlPath,
							src
								.replaceAll('com.example.agent-ready-app', bundleId)
								.replaceAll('agent-ready-app-native', nativePkgName)
								.replaceAll('PRODUCT_NAME: Agent Ready App', `PRODUCT_NAME: ${display}`),
							'utf8'
						);
					}
				);
			}

			const podfileRel = `${appleRootRel}/Podfile`;
			const podfilePath = join(root, podfileRel);
			if (existsSync(podfilePath)) {
				addWrite(podfileRel, `Rename CocoaPods targets to "${nativePkgName}_{iOS,macOS}"`, () => {
					const src = readFileSync(podfilePath, 'utf8');
					writeFileSync(
						podfilePath,
						src
							.replaceAll('agent-ready-app-native_iOS', `${nativePkgName}_iOS`)
							.replaceAll('agent-ready-app-native_macOS', `${nativePkgName}_macOS`),
						'utf8'
					);
				});
			}

			if (nativePkgName !== 'agent-ready-app-native') {
				const oldSourcesRel = `${appleRootRel}/Sources/agent-ready-app-native`;
				const newSourcesRel = `${appleRootRel}/Sources/${nativePkgName}`;
				if (existsSync(join(root, oldSourcesRel))) {
					addWrite(
						newSourcesRel,
						`Relocate iOS Sources directory from ${oldSourcesRel}`,
						() => relocatePath(join(root, oldSourcesRel), join(root, newSourcesRel))
					);
				}
			}

			// The deep-link plugin rewrites CFBundleURLTypes in Info.plist from `tauri.conf.json`
			// on every iOS build, and the native unit tests compare the two, so rename both.
			const iosDirOldRel = `${appleRootRel}/agent-ready-app-native_iOS`;
			const iosInfoPlistRel = `${iosDirOldRel}/Info.plist`;
			const iosInfoPlistPath = join(root, iosInfoPlistRel);
			if (existsSync(iosInfoPlistPath)) {
				addWrite(iosInfoPlistRel, `Set iOS deep-link scheme to "${scheme}"`, () => {
					const src = readFileSync(iosInfoPlistPath, 'utf8');
					writeFileSync(
						iosInfoPlistPath,
						src
							.replaceAll('<string>agentreadyapp</string>', `<string>${scheme}</string>`)
							.replaceAll(
								'<string>$(PRODUCT_BUNDLE_IDENTIFIER).agentreadyapp</string>',
								`<string>$(PRODUCT_BUNDLE_IDENTIFIER).${scheme}</string>`
							),
						'utf8'
					);
				});
			}

			if (nativePkgName !== 'agent-ready-app-native') {
				const oldEntitlementsRel = `${iosDirOldRel}/agent-ready-app-native_iOS.entitlements`;
				const newEntitlementsRel = `${iosDirOldRel}/${nativePkgName}_iOS.entitlements`;
				if (existsSync(join(root, oldEntitlementsRel))) {
					addWrite(
						newEntitlementsRel,
						`Rename iOS entitlements file to "${nativePkgName}_iOS.entitlements"`,
						() => relocatePath(join(root, oldEntitlementsRel), join(root, newEntitlementsRel))
					);
				}

				const iosDirNewRel = `${appleRootRel}/${nativePkgName}_iOS`;
				if (existsSync(join(root, iosDirOldRel))) {
					addWrite(iosDirNewRel, `Relocate iOS app directory from ${iosDirOldRel}`, () =>
						relocatePath(join(root, iosDirOldRel), join(root, iosDirNewRel))
					);
				}
			}

			const xcodeprojOldRel = `${appleRootRel}/agent-ready-app-native.xcodeproj`;
			const pbxprojRel = `${xcodeprojOldRel}/project.pbxproj`;
			const pbxprojPath = join(root, pbxprojRel);
			if (existsSync(pbxprojPath)) {
				addWrite(
					pbxprojRel,
					`Rename Xcode project targets, bundle ID ("${bundleId}"), and PRODUCT_NAME ("${display}")`,
					() => {
						const src = readFileSync(pbxprojPath, 'utf8');
						writeFileSync(
							pbxprojPath,
							src
								.replaceAll('com.example.agent-ready-app', bundleId)
								.replaceAll('agent-ready-app-native', nativePkgName)
								.replaceAll('PRODUCT_NAME = "Agent Ready App";', `PRODUCT_NAME = "${display}";`),
							'utf8'
						);
					}
				);
			}

			const schemeOldRel = `${xcodeprojOldRel}/xcshareddata/xcschemes/agent-ready-app-native_iOS.xcscheme`;
			const schemeOldPath = join(root, schemeOldRel);
			if (existsSync(schemeOldPath)) {
				addWrite(
					schemeOldRel,
					`Update Xcode scheme references to "${nativePkgName}_iOS"`,
					() => {
						const src = readFileSync(schemeOldPath, 'utf8');
						writeFileSync(
							schemeOldPath,
							src
								.replaceAll('agent-ready-app-native_iOS', `${nativePkgName}_iOS`)
								.replaceAll('agent-ready-app-native.xcodeproj', `${nativePkgName}.xcodeproj`),
							'utf8'
						);
					}
				);
			}

			if (nativePkgName !== 'agent-ready-app-native') {
				const schemeNewRel = `${xcodeprojOldRel}/xcshareddata/xcschemes/${nativePkgName}_iOS.xcscheme`;
				if (existsSync(schemeOldPath)) {
					addWrite(
						schemeNewRel,
						`Rename Xcode scheme to "${nativePkgName}_iOS.xcscheme"`,
						() => relocatePath(join(root, schemeOldRel), join(root, schemeNewRel))
					);
				}

				const xcodeprojNewRel = `${appleRootRel}/${nativePkgName}.xcodeproj`;
				if (existsSync(join(root, xcodeprojOldRel))) {
					addWrite(
						xcodeprojNewRel,
						`Relocate Xcode project from ${xcodeprojOldRel}`,
						() => relocatePath(join(root, xcodeprojOldRel), join(root, xcodeprojNewRel))
					);
				}
			}

			const mobileCiRel = '.github/workflows/native-mobile-ci.yml';
			const mobileCiPath = join(root, mobileCiRel);
			if (existsSync(mobileCiPath)) {
				addWrite(
					mobileCiRel,
					`Update iOS CI bundle check to "${display}.app" and scheme "${scheme}"`,
					() => {
						const src = readFileSync(mobileCiPath, 'utf8');
						writeFileSync(
							mobileCiPath,
							src
								.replaceAll('Agent Ready App.app', `${display}.app`)
								.replaceAll('"agentreadyapp"', `"${scheme}"`),
							'utf8'
						);
					}
				);
			}
		}

		// Infra files (operate on promoted infra/)
		if (options.cloud === 'aws') {
			addWrite('infra/package.json', `Set AWS CDK package name to "${slug}-infra"`, () => {
				const infraPkgPath = join(infraRoot, 'package.json');
				if (existsSync(infraPkgPath)) {
					updateJsonFile(infraPkgPath, (pkg) => {
						pkg.name = `${slug}-infra`;
					});
				}
			});

			addWrite('infra/bun.lock', `Sync AWS CDK lockfile package name to "${slug}-infra"`, () => {
				const infraLockPath = join(infraRoot, 'bun.lock');
				if (existsSync(infraLockPath)) {
					const src = readFileSync(infraLockPath, 'utf8');
					const oldName =
						options.variant === 'light'
							? 'agent-ready-app-aws-light'
							: 'agent-ready-app-aws-standard-infra';
					writeFileSync(
						infraLockPath,
						src.replace(`"name": "${oldName}"`, `"name": "${slug}-infra"`),
						'utf8'
					);
				}
			});

			const oldPrefixBase = options.variant === 'light' ? 'agent-ready-light' : 'agent-ready-app';
			const oldStackBase = options.variant === 'light' ? 'AgentReadyLight' : 'AgentReadyApp';
			const renameAwsTokens = (src: string): string =>
				src
					.replaceAll(`${oldPrefixBase}-dev`, `${slug}-dev`)
					.replaceAll(`${oldPrefixBase}-prod`, `${slug}-prod`)
					.replaceAll(`${oldStackBase}Dev`, `${pascal}Dev`)
					.replaceAll(`${oldStackBase}Prod`, `${pascal}Prod`);

			addWrite(
				'infra/lib/config.ts',
				`Set AWS CDK resource prefix ("${slug}-{dev,prod}") and stackPrefix ("${pascal}{Dev,Prod}")`,
				() => {
					const cfgPath = join(infraRoot, 'lib/config.ts');
					if (existsSync(cfgPath)) {
						writeFileSync(cfgPath, renameAwsTokens(readFileSync(cfgPath, 'utf8')), 'utf8');
					}
				}
			);

			const cdkTestFiles =
				options.variant === 'light'
					? ['test/light.test.ts']
					: ['test/auth-and-guard.test.ts', 'test/stacks.test.ts'];
			for (const relTest of cdkTestFiles) {
				addWrite(
					`infra/${relTest}`,
					`Update AWS CDK test assertions for prefix "${slug}-{dev,prod}"`,
					() => {
						const fullTestPath = join(infraRoot, relTest);
						if (existsSync(fullTestPath)) {
							writeFileSync(
								fullTestPath,
								renameAwsTokens(readFileSync(fullTestPath, 'utf8')),
								'utf8'
							);
						}
					}
				);
			}

			addWrite('infra/README.md', `Update AWS CDK README prefixes to "${slug}-{dev,prod}"`, () => {
				const infraReadmePath = join(infraRoot, 'README.md');
				if (existsSync(infraReadmePath)) {
					writeFileSync(
						infraReadmePath,
						renameAwsTokens(readFileSync(infraReadmePath, 'utf8')),
						'utf8'
					);
				}
			});
		} else if (options.cloud === 'azure') {
			const azureName = toAzureName(slug);
			const paramName = options.variant === 'light' ? 'projectName' : 'appName';
			const paramFiles =
				options.variant === 'light'
					? ['main.dev.bicepparam', 'main.prod.bicepparam']
					: ['main.dev.bicepparam', 'main.dev.japanwest.bicepparam', 'main.prod.bicepparam'];

			addWrite('infra/main.bicep', `Set default ${paramName} to "${azureName}"`, () => {
				const mainBicepPath = join(infraRoot, 'main.bicep');
				if (existsSync(mainBicepPath)) {
					const src = readFileSync(mainBicepPath, 'utf8');
					writeFileSync(
						mainBicepPath,
						src.replace(
							new RegExp(`^param ${paramName} string = 'agentapp'$`, 'm'),
							`param ${paramName} string = '${azureName}'`
						),
						'utf8'
					);
				}
			});

			for (const relParam of paramFiles) {
				addWrite(`infra/${relParam}`, `Set ${paramName} to "${azureName}"`, () => {
					const fullParamPath = join(infraRoot, relParam);
					if (existsSync(fullParamPath)) {
						const src = readFileSync(fullParamPath, 'utf8');
						writeFileSync(
							fullParamPath,
							src.replace(
								new RegExp(`^param ${paramName} = 'agentapp'$`, 'm'),
								`param ${paramName} = '${azureName}'`
							),
							'utf8'
						);
					}
				});
			}
		} else {
			addWrite('infra/terraform.tfvars.example', `Set default service_name to "${slug}"`, () => {
				const tfvarsPath = join(infraRoot, 'terraform.tfvars.example');
				if (existsSync(tfvarsPath)) {
					const src = readFileSync(tfvarsPath, 'utf8');
					writeFileSync(
						tfvarsPath,
						src.replace(/^service_name\s*=\s*"agent-ready-app"/m, `service_name = "${slug}"`),
						'utf8'
					);
				}
			});

			addWrite('infra/variables.tf', `Set service_name default to "${slug}"`, () => {
				const varsPath = join(infraRoot, 'variables.tf');
				if (existsSync(varsPath)) {
					const src = readFileSync(varsPath, 'utf8');
					writeFileSync(
						varsPath,
						src.replace(/default\s*=\s*"agent-ready-app"/, `default     = "${slug}"`),
						'utf8'
					);
				}
			});

			const deployWorkflowRel =
				options.variant === 'standard'
					? '.github/workflows/deploy-gcp-standard.yml'
					: '.github/workflows/deploy-gcp.yml';
			const deployWorkflowPath = join(root, deployWorkflowRel);
			if (existsSync(deployWorkflowPath)) {
				addWrite(deployWorkflowRel, `Set fallback GCP_SERVICE_NAME to "${slug}"`, () => {
					const src = readFileSync(deployWorkflowPath, 'utf8');
					writeFileSync(
						deployWorkflowPath,
						src.replaceAll("'agent-ready-app'", `'${slug}'`),
						'utf8'
					);
				});
			}
		}
	}

	const requestedModules = options.withModules ?? [];
	if (requestedModules.length > 0 && options.variant !== 'standard') {
		throw new Error(
			'--with can only be used with --variant=standard (optional modules are not available for Light).'
		);
	}
	const resolvedModules =
		requestedModules.length > 0
			? resolveModuleSelection(
					requestedModules,
					loadModuleCatalog(join(root, 'modules')),
					options.cloud ?? 'gcp'
				)
			: [];

	if (options.variant === 'standard') {
		const rootPkgPath = join(root, 'package.json');
		let templateVersion = options.templateVersion ?? '0.0.0';
		if (!options.templateVersion && existsSync(rootPkgPath)) {
			try {
				const rootPkg = JSON.parse(readFileSync(rootPkgPath, 'utf8')) as { version?: unknown };
				if (typeof rootPkg.version === 'string' && rootPkg.version.trim()) {
					templateVersion = rootPkg.version.trim();
				}
			} catch {
				// keep fallback version
			}
			addWrite(
				'package.json',
				'Add "add" helper script for post-scaffold optional modules',
				() => {
					updateJsonFile(rootPkgPath, (pkg) => {
						const scripts = pkg.scripts as Record<string, string> | undefined;
						// `modules/` is removed below, so the template's own `bun scripts/add.ts` would find
						// no module here. Keep any other "add" script.
						if (scripts && (!scripts.add || scripts.add === 'bun scripts/add.ts')) {
							scripts.add = 'bunx github:theta-mynd/agent-ready-app-template add';
						}
					});
				}
			);
		}
		addWrite(
			ARAT_MANIFEST_FILENAME,
			`Write ${ARAT_MANIFEST_FILENAME} metadata for post-scaffold optional module management`,
			() => {
				const existingManifest = readAratManifest(root);
				const preservedModules =
					existingManifest?.variant === 'standard' &&
					existingManifest.cloud === (options.cloud ?? 'gcp')
						? [...existingManifest.modules]
						: [];
				writeAratManifest(root, {
					schemaVersion: 1,
					templateVersion,
					variant: 'standard',
					cloud: options.cloud ?? 'gcp',
					...(options.name ? { name: options.name } : {}),
					modules: preservedModules
				});
			}
		);
	}

	if (resolvedModules.length > 0) {
		const catalogDir = join(root, 'modules');
		for (const mod of resolvedModules) {
			addWrite(
				`modules/${mod.id}`,
				`Install optional module "${mod.id}" (${mod.title})`,
				() => {
					const project = detectStandardProject(root, {
						cloud: options.cloud ?? 'gcp',
						name: options.name
					});
					const plan = planModuleAdd({
						module: mod,
						moduleDir: join(catalogDir, mod.id),
						projectRoot: root,
						project
					});
					const res = applyModuleAdd(plan);
					if (res.manualEdits.length > 0 || res.conflicts.length > 0) {
						const details = [
							...res.conflicts.map((c) => `conflict: ${c}`),
							...res.manualEdits.map((e) => `${e.target}: ${e.reason}`)
						].join('; ');
						throw new Error(`Failed to apply optional module "${mod.id}" cleanly: ${details}`);
					}
				}
			);
		}
	}

	if (existsSync(join(root, 'modules'))) {
		addDelete('modules', 'Remove Standard optional module catalog');
	}

	if (!options.skipLockfileSync && existsSync(appPkgPath) && existsSync(appLockPath)) {
		const webDir = join(root, 'apps/web');
		addWrite(
			'apps/web/bun.lock',
			'Refresh Bun lockfile to match pruned apps/web/package.json (bun install --lockfile-only --ignore-scripts)',
			() => {
				const syncResult = syncWebLockfile(webDir, {
					runCommand: options.lockfileRunner
				});
				if (syncResult.status === 'failed' && syncResult.warning) {
					if (options.onWarning) {
						options.onWarning(syncResult.warning);
					} else {
						console.warn(`Warning: ${syncResult.warning}`);
					}
				}
			}
		);
	}

	return actions;
}

export function runInit(options: InitOptions): PlannedAction[] {
	const plan = buildInitPlan(options);
	if (!options.dryRun) {
		for (const action of plan) {
			action.execute();
		}
	}
	return plan;
}

async function promptMissingOptions(
	parsed: ParsedCliArgs,
	defaultRoot: string
): Promise<InitOptions> {
	const isInteractive = Boolean(stdin.isTTY && stdout.isTTY);
	const rootDir = resolve(parsed.rootDir ?? defaultRoot);

	let targetStr = parsed.target;
	let variantStr = parsed.variant;
	let cloudStr = parsed.cloud;
	let nativeStr = parsed.native;
	let nameStr = parsed.name;
	let keepApi = parsed.keepApi;
	const withModules = parseWithModulesArg(parsed.withModules);

	if (targetStr !== undefined) {
		const validatedTarget = validateInitTarget(targetStr);
		assertValidInitFlagCombination(validatedTarget, {
			cloud: cloudStr,
			variant: variantStr,
			native: nativeStr,
			keepApi,
			withModules: parsed.withModules
		});
		if (validatedTarget === 'desktop-local') {
			return {
				target: 'desktop-local',
				name: nameStr ? validateAppName(nameStr) : undefined,
				dryRun: parsed.dryRun,
				yes: parsed.yes,
				rootDir
			};
		}
	}

	if (!variantStr) {
		if (!isInteractive) {
			throw new Error(
				'Non-interactive shell requires --variant=light, --variant=standard, or --target=desktop-local. Run with --help for usage.'
			);
		}
		const rl = createInterface({ input: stdin, output: stdout });
		try {
			console.log('\nagent-ready-app-template initializer\n');

			if (!targetStr && !cloudStr && !nativeStr && !keepApi) {
				console.log('  1) cloud         - Cloud Web + Native (Desktop / Mobile) project (GCP / AWS / Azure)');
				console.log(
					'  2) desktop-local - Standalone local-only Tauri v2 desktop app (SQLite, no cloud)\n'
				);
				const targetAnswer = (
					await rl.question('Choose project target [cloud/desktop-local] (default: cloud): ')
				)
					.trim()
					.toLowerCase();
				targetStr =
					targetAnswer === '' || targetAnswer === '1'
						? 'cloud'
						: targetAnswer === '2'
							? 'desktop-local'
							: targetAnswer;
			}

			const chosenTarget = validateInitTarget(targetStr);
			assertValidInitFlagCombination(chosenTarget, {
				cloud: cloudStr,
				variant: variantStr,
				native: nativeStr,
				keepApi
			});

			if (chosenTarget === 'desktop-local') {
				if (!nameStr) {
					const nameAnswer = (
						await rl.question(
							'App slug (optional, 3-18 lowercase chars, Enter to keep agent-ready-app): '
						)
					).trim();
					if (nameAnswer) {
						nameStr = nameAnswer;
					}
				}
				return {
					target: 'desktop-local',
					name: nameStr ? validateAppName(nameStr) : undefined,
					dryRun: parsed.dryRun,
					yes: parsed.yes,
					rootDir
				};
			}

			if (!cloudStr) {
				console.log(
					'  1) gcp   - Google Cloud (Terraform: Cloud Run v2 + Firestore / Cloud SQL PG 18)'
				);
				console.log(
					'  2) aws   - Amazon Web Services (AWS CDK: Lambda Web Functions + Aurora DSQL / ECS Fargate + Aurora PG 18)'
				);
				console.log(
					'  3) azure - Microsoft Azure (Azure Bicep + AVM: Container Apps + Cosmos DB Serverless / PostgreSQL 18 RLS)\n'
				);
				const cloudAnswer = (
					await rl.question('Choose cloud provider [gcp/aws/azure] (default: gcp): ')
				)
					.trim()
					.toLowerCase();
				cloudStr =
					cloudAnswer === '' || cloudAnswer === '1'
						? 'gcp'
						: cloudAnswer === '2'
							? 'aws'
							: cloudAnswer === '3'
								? 'azure'
								: cloudAnswer;
			}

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
			const answer = (await rl.question('Choose architecture variant [light/standard]: '))
				.trim()
				.toLowerCase();
			variantStr = answer === '1' ? 'light' : answer === '2' ? 'standard' : answer;

			if (!nativeStr) {
				console.log('\n  1) all     - Desktop + Mobile (Android & iOS)');
				console.log('  2) desktop - Desktop only (prune gen/android, gen/apple, native-mobile-ci.yml)');
				console.log('  3) mobile  - Mobile only (prune native-desktop-ci.yml)');
				console.log('  4) none    - Remove apps/native and native CI workflows\n');
				const nativeAnswer = (
					await rl.question('Choose native platforms [all/desktop/mobile/none] (default: all): ')
				)
					.trim()
					.toLowerCase();
				nativeStr =
					nativeAnswer === '' || nativeAnswer === '1'
						? 'all'
						: nativeAnswer === '2'
							? 'desktop'
							: nativeAnswer === '3'
								? 'mobile'
								: nativeAnswer === '4'
									? 'none'
									: nativeAnswer;
			}

			if (!nameStr) {
				const nameAnswer = (
					await rl.question(
						'App slug (optional, 3-18 lowercase chars, Enter to keep agent-ready-app): '
					)
				).trim();
				if (nameAnswer) {
					nameStr = nameAnswer;
				}
			}

			if (variantStr === 'light' && !keepApi) {
				const keepAnswer = (
					await rl.question('Keep apps/api/ & proto/ as reference examples? [y/N]: ')
				)
					.trim()
					.toLowerCase();
				keepApi = keepAnswer === 'y' || keepAnswer === 'yes';
			}
		} finally {
			rl.close();
		}
	}

	const target = validateInitTarget(targetStr);
	assertValidInitFlagCombination(target, {
		cloud: cloudStr,
		variant: variantStr,
		native: nativeStr,
		keepApi,
		withModules: parsed.withModules
	});
	const variant = validateVariant(variantStr);
	const cloud = validateCloud(cloudStr);
	const native = validateNativePlatforms(nativeStr);
	const name = nameStr ? validateAppName(nameStr) : undefined;

	return {
		target,
		variant,
		cloud,
		native,
		name,
		keepApi: variant === 'light' ? keepApi : false,
		withModules: withModules.length > 0 ? withModules : undefined,
		dryRun: parsed.dryRun,
		yes: parsed.yes,
		rootDir
	};
}

async function main(): Promise<void> {
	const parsed = parseCliArgs(process.argv.slice(2));
	if (parsed.help) {
		console.log(HELP_TEXT);
		return;
	}

	const defaultRoot = resolve(import.meta.dir, '..');
	const options = await promptMissingOptions(parsed, defaultRoot);
	const warnings: string[] = [];
	const plan = buildInitPlan({
		...options,
		onWarning: (warning) => warnings.push(warning)
	});

	const planSummary =
		options.target === 'desktop-local'
			? `target="desktop-local"${options.name ? `, name="${options.name}"` : ''}`
			: `variant="${options.variant}", cloud="${options.cloud}", native="${options.native ?? 'all'}"${options.name ? `, name="${options.name}"` : ''}${options.keepApi ? ' (--keep-api)' : ''}`;
	console.log(`\nPlan for ${planSummary}${options.dryRun ? ' [DRY RUN]' : ''}:`);
	console.log(`Target root: ${relative(process.cwd(), options.rootDir) || '.'}\n`);

	for (const action of plan) {
		const tag =
			action.kind === 'delete'
				? '[DELETE] '
				: action.kind === 'promote'
					? '[PROMOTE]'
					: '[WRITE]  ';
		console.log(`  ${tag} ${action.path} — ${action.detail}`);
	}

	if (options.dryRun) {
		console.log('\nDry run complete. No files were modified.');
		return;
	}

	if (!options.yes) {
		if (!stdin.isTTY || !stdout.isTTY) {
			throw new Error(
				'Refusing to modify files in non-interactive mode without --yes (or --dry-run).'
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

	// Read before the plan runs, because it removes modules/.
	const moduleCommands = collectPostInstallCommands(
		options.withModules ?? [],
		join(options.rootDir, 'modules'),
		options.cloud ?? 'gcp'
	);

	for (const action of plan) {
		action.execute();
	}

	if (warnings.length > 0) {
		console.warn('');
		for (const warning of warnings) {
			console.warn(`Warning: ${warning}`);
		}
	}

	console.log('\nInitialization complete!\n');
	console.log('Next steps:');
	if (options.target === 'desktop-local') {
		console.log('  1. Install & verify apps/desktop-local:');
		console.log(
			'       cd apps/desktop-local && bun install --frozen-lockfile && bun run check && bun run test:unit && bun run check:rust'
		);
		console.log('  2. Launch the local Tauri desktop app:');
		console.log('       cd apps/desktop-local && bun run dev');
		console.log('  3. (Optional) Start the local Petstore API container for the /pets sample:');
		console.log('       cd apps/desktop-local && bun run petstore:up');
		return;
	}
	if (warnings.length > 0) {
		console.log(
			'  1. Sync apps/web/bun.lock (and commit it before pushing to CI), then verify apps/web:'
		);
		console.log(
			'       cd apps/web && bun install && bun --bun run check && bun --bun run test:unit'
		);
	} else {
		console.log('  1. Install & verify apps/web:');
		console.log(
			'       cd apps/web && bun install --frozen-lockfile && bun --bun run check && bun --bun run test:unit'
		);
	}
	if (options.variant === 'standard') {
		console.log('  2. Start local PostgreSQL 18:');
		console.log('       docker compose up -d');
		console.log('  3. Configure apps/web/.env and start the Rust API + SvelteKit dev server.');
	} else if (options.cloud === 'aws') {
		console.log('  2. Start local PostgreSQL 18 (local Aurora DSQL substitute):');
		console.log('       docker compose up -d');
		console.log(
			'  3. Configure apps/web/.env, apply local schema migrations, and start the SvelteKit dev server:'
		);
		console.log('       cd apps/web && bun run db:migrate:local && bun run --bun dev');
	} else if (options.cloud === 'azure') {
		console.log('  2. Start local Azure Cosmos DB Linux vNext Emulator:');
		console.log('       docker compose up -d');
		console.log('  3. Configure apps/web/.env and start the SvelteKit dev server.');
	} else {
		console.log('  2. Start local Firestore Emulator:');
		console.log('       docker compose up -d');
		console.log('  3. Configure apps/web/.env and start the SvelteKit dev server.');
	}
	if (options.cloud === 'aws') {
		console.log('  4. Verify promoted AWS CDK infrastructure:');
		console.log('       cd infra && bun install && bun run check && bun run test && bun run synth');
	} else if (options.cloud === 'azure') {
		console.log('  4. Verify promoted Azure Bicep infrastructure:');
		console.log(
			'       az bicep build --file infra/main.bicep && az bicep lint --file infra/main.bicep'
		);
	}
	if (moduleCommands.length > 0) {
		console.log(
			`  ${options.cloud === 'gcp' ? 4 : 5}. Regenerate the files that the optional modules change, and commit them:`
		);
		for (const command of moduleCommands) {
			console.log(`       ${command}`);
		}
	}
}

if (import.meta.main) {
	main().catch((err: unknown) => {
		console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	});
}
