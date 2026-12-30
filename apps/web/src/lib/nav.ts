// Sidebar navigation data, kept in one place so adding a screen is a one-line change to
// `workspaceItems`. `app-sidebar.svelte` renders what `buildNav` returns.
import ActivityIcon from '@lucide/svelte/icons/activity';
import BookOpenIcon from '@lucide/svelte/icons/book-open';
import CloudIcon from '@lucide/svelte/icons/cloud';
import DatabaseIcon from '@lucide/svelte/icons/database';
import HomeIcon from '@lucide/svelte/icons/home';
import KeyRoundIcon from '@lucide/svelte/icons/key-round';
import LayoutDashboardIcon from '@lucide/svelte/icons/layout-dashboard';
import ListTodoIcon from '@lucide/svelte/icons/list-todo';
import ServerIcon from '@lucide/svelte/icons/server';
import Settings2Icon from '@lucide/svelte/icons/settings-2';
import ShieldCheckIcon from '@lucide/svelte/icons/shield-check';
import UserCheckIcon from '@lucide/svelte/icons/user-check';
import UsersIcon from '@lucide/svelte/icons/users';
import type { Component } from 'svelte';
import { m } from '#lib/paraglide/messages.js';

type Icon = Component<{ class?: string }>;

/** A label: plain text, or a Paraglide message (called on render, so it follows the current locale). */
export type NavLabel = string | (() => string);

export interface NavLinkItem {
	title: NavLabel;
	url: string;
	icon?: Icon;
}

export interface NavLink {
	title: string;
	url: string;
	icon?: Icon;
}

export interface NavGroup extends NavLink {
	isActive?: boolean;
	items?: NavLink[];
}

export interface NavProject {
	name: string;
	url: string;
	icon: Icon;
}

export interface NavData {
	navMain: NavGroup[];
	projects: NavProject[];
}

/** Pages under "Workspace". Add one line per screen, for example `{ title: 'Orders', url: '/orders' }`. */
export const workspaceItems: NavLinkItem[] = [
	{ title: m.nav_overview, url: '/', icon: HomeIcon },
	{ title: m.nav_todo_sample, url: '/todos', icon: ListTodoIcon },
	{ title: m.nav_health_check, url: '/api/health', icon: ActivityIcon }
];

const label = (title: NavLabel): string => (typeof title === 'function' ? title() : title);

const link = ({ title, url, icon }: NavLinkItem): NavLink => ({ title: label(title), url, icon });

interface ArchitectureLinks {
	items: [compute: string, datastore: string, auth: string];
	projects: [compute: string, datastore: string, auth: string];
}

const ARCHITECTURE: Record<'standard' | 'dsql' | 'cosmos' | 'firestore', ArchitectureLinks> = {
	standard: {
		items: ['BFF + Rust API', 'PostgreSQL + RLS', 'Better Auth (DB)'],
		projects: ['Connect RPC API', 'PostgreSQL RLS', 'DB Sessions & Auth']
	},
	dsql: {
		items: ['Lambda Web Functions', 'Aurora DSQL', 'Better Auth'],
		projects: ['Lambda (scale-to-zero)', 'Aurora DSQL', 'Allowlist & Cognito']
	},
	cosmos: {
		items: ['Container Apps', 'Cosmos DB NoSQL', 'Better Auth'],
		projects: ['Container Apps (min=0)', 'Cosmos DB Serverless', 'Allowlist & Entra ID']
	},
	firestore: {
		items: ['Cloud Run v2', 'Firestore Standard', 'Better Auth'],
		projects: ['Cloud Run (min=0)', 'Firestore Native', 'Allowlist & OAuth']
	}
};

/** Sidebar groups and project shortcuts for the running architecture. Call it where the locale applies. */
export function buildNav(
	architectureVariant: 'light' | 'standard' = 'light',
	lightDatastoreProvider: 'firestore' | 'dsql' | 'cosmos' = 'firestore',
	canManageMembers = false
): NavData {
	const architecture =
		ARCHITECTURE[architectureVariant === 'standard' ? 'standard' : lightDatastoreProvider];
	const [computeItem, datastoreItem, authItem] = architecture.items;
	const [computeProject, datastoreProject, authProject] = architecture.projects;
	const settingsItems: NavLink[] = [
		...(architectureVariant === 'standard' && canManageMembers
			? [{ title: m.nav_members(), url: '/settings/members', icon: UsersIcon }]
			: []),
		{ title: m.nav_access_control(), url: '#auth', icon: UserCheckIcon }
	];

	return {
		navMain: [
			{
				title: m.nav_workspace(),
				url: '/',
				icon: LayoutDashboardIcon,
				isActive: true,
				items: workspaceItems.map(link)
			},
			{
				title: m.nav_architecture(),
				url: '#architecture',
				icon: BookOpenIcon,
				items: [
					{ title: computeItem, url: '#compute', icon: ServerIcon },
					{ title: datastoreItem, url: '#datastore', icon: DatabaseIcon },
					{ title: authItem, url: '#auth', icon: KeyRoundIcon }
				]
			},
			{
				title: m.nav_settings(),
				url: '#settings',
				icon: Settings2Icon,
				items: settingsItems
			}
		],
		projects: [
			{ name: computeProject, url: '#compute', icon: CloudIcon },
			{ name: datastoreProject, url: '#datastore', icon: DatabaseIcon },
			{ name: authProject, url: '#auth', icon: ShieldCheckIcon }
		]
	};
}
