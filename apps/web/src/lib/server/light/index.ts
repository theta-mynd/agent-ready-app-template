import type { ServerConfig } from '../env.js';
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
import {
	formatCosmosError,
	getCosmosStatus,
	resolveLightDatastoreProvider
} from './azure/config.js';

export { resolveLightDatastoreProvider };

function getFirestoreStatusSync(config: ServerConfig): LightDatastoreStatus {
	if (config.firestoreEmulatorHost) {
		return {
			provider: 'firestore',
			mode: 'emulator',
			projectId: config.googleCloudProject || 'agent-ready-app-local',
			emulatorHost: config.firestoreEmulatorHost
		};
	}

	if (config.googleCloudProject && !config.googleCloudProject.startsWith('your-gcp-project-id')) {
		return {
			provider: 'firestore',
			mode: 'cloud',
			projectId: config.googleCloudProject,
			emulatorHost: null
		};
	}

	return {
		provider: 'firestore',
		mode: 'unconfigured',
		projectId: 'not-set',
		emulatorHost: null
	};
}

// Lazy-load cloud-specific SDKs only when their provider is active so AWS Lambda Web Functions
// and other cloud runtimes never evaluate `@google-cloud/firestore` or `@azure/cosmos` at startup.
const loadFirestoreModule = () => import('./gcp/firestore.js');
const loadCosmosModule = () => import('./azure/cosmos.js');

/**
 * Light architecture backend adapter.
 *
 * Uses Better Auth in Stateless JWE Cookie mode (0 DB reads per session check) across
 * GCP (Cloud Firestore under `gcp/firestore.ts`), AWS (Amazon Aurora DSQL under
 * `aws/dsql.ts`), and Azure (Azure Cosmos DB for NoSQL under `azure/cosmos.ts`).
 * This entire `light/` directory is removed when initializing a Standard project via
 * `bun run init --variant=standard`.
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
		const status = lightBackend.getLightDatastoreStatus(config);
		return {
			status: 'ok',
			architecture: 'light',
			firestore: status.mode
		};
	},

	getLightDatastoreStatus(config: ServerConfig) {
		const provider = resolveLightDatastoreProvider(config);
		if (provider === 'cosmos') {
			return getCosmosStatus();
		}
		if (provider === 'dsql') {
			return getDsqlStatus();
		}
		return getFirestoreStatusSync(config);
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
		const provider = resolveLightDatastoreProvider(config);
		const datastoreStatus =
			provider === 'cosmos'
				? getCosmosStatus()
				: provider === 'dsql'
					? getDsqlStatus()
					: getFirestoreStatusSync(config);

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
			const todos =
				provider === 'cosmos'
					? await (await loadCosmosModule()).listTodos(user.id)
					: provider === 'dsql'
						? await listDsqlTodos(user.id)
						: await (await loadFirestoreModule()).listTodos(user.id, config);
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
		const provider = resolveLightDatastoreProvider(config);
		if (provider === 'cosmos') {
			const { createTodo } = await loadCosmosModule();
			return createTodo(user.id, title);
		}
		if (provider === 'dsql') {
			return createDsqlTodo(user.id, title);
		}
		const { createTodo } = await loadFirestoreModule();
		return createTodo(user.id, title, config);
	},

	async toggleTodo(
		user: ApiCaller,
		id: string,
		completed: boolean,
		_preferredTenantId: string | null | undefined,
		_shownTenantId: string,
		config: ServerConfig
	): Promise<void> {
		const provider = resolveLightDatastoreProvider(config);
		if (provider === 'cosmos') {
			const { toggleTodo } = await loadCosmosModule();
			await toggleTodo(user.id, id, completed);
			return;
		}
		if (provider === 'dsql') {
			await toggleDsqlTodo(user.id, id, completed);
			return;
		}
		const { toggleTodo } = await loadFirestoreModule();
		await toggleTodo(user.id, id, completed, config);
	},

	async updateTodoTitle(
		user: ApiCaller,
		id: string,
		title: string,
		_preferredTenantId: string | null | undefined,
		_shownTenantId: string,
		config: ServerConfig
	): Promise<void> {
		const provider = resolveLightDatastoreProvider(config);
		if (provider === 'cosmos') {
			const { updateTodoTitle } = await loadCosmosModule();
			await updateTodoTitle(user.id, id, title);
			return;
		}
		if (provider === 'dsql') {
			await updateDsqlTodoTitle(user.id, id, title);
			return;
		}
		const { updateTodoTitle } = await loadFirestoreModule();
		await updateTodoTitle(user.id, id, title, config);
	},

	async deleteTodo(
		user: ApiCaller,
		id: string,
		_preferredTenantId: string | null | undefined,
		_shownTenantId: string,
		config: ServerConfig
	): Promise<void> {
		const provider = resolveLightDatastoreProvider(config);
		if (provider === 'cosmos') {
			const { deleteTodo } = await loadCosmosModule();
			await deleteTodo(user.id, id);
			return;
		}
		if (provider === 'dsql') {
			await deleteDsqlTodo(user.id, id);
			return;
		}
		const { deleteTodo } = await loadFirestoreModule();
		await deleteTodo(user.id, id, config);
	},

	async verifyTenantSwitch() {
		throw new Error('Tenant switching is only available in Standard architecture mode.');
	},

	formatError(err: unknown, config: ServerConfig): string {
		const provider = resolveLightDatastoreProvider(config);
		if (provider === 'cosmos') {
			return formatCosmosError(err);
		}
		if (provider === 'dsql') {
			return formatDsqlError(err);
		}
		if (err instanceof Error && err.name === 'FirestoreUnavailableError') {
			return err.message;
		}
		const detail = err instanceof Error ? err.message : String(err);
		const firestoreMode = getFirestoreStatusSync(config).mode;
		if (firestoreMode === 'emulator') {
			return `Could not reach the Firestore Emulator. Start it with "docker compose up -d" (macOS/Linux) or "wslc run -d --rm --name firestore-emulator -p 127.0.0.1:8080:8080 gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators gcloud emulators firestore start --host-port=0.0.0.0:8080" (Windows). (${detail})`;
		}
		console.error('[firestore] request failed:', err);
		return 'Firestore request failed. Please try again later.';
	}
};
