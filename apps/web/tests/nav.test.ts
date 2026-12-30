import { describe, expect, it } from 'vitest';
import { buildNav, workspaceItems } from '#lib/nav.js';

const titles = (items: { title: string }[] | undefined) => items?.map((item) => item.title);

describe('buildNav', () => {
	it('lists the workspace pages first, then architecture and settings', () => {
		const nav = buildNav();
		expect(nav.navMain.map((group) => group.url)).toEqual(['/', '#architecture', '#settings']);
		expect(nav.navMain[0]?.items?.map((item) => item.url)).toEqual(['/', '/todos', '/api/health']);
		expect(nav.navMain[0]?.items).toHaveLength(workspaceItems.length);
		expect(titles(nav.navMain[0]?.items)?.every((title) => title.length > 0)).toBe(true);
	});

	it('describes the running architecture', () => {
		expect(titles(buildNav('light', 'firestore').navMain[1]?.items)).toEqual([
			'Cloud Run v2',
			'Firestore Standard',
			'Better Auth'
		]);
		expect(buildNav('light', 'dsql').projects.map((p) => p.name)).toEqual([
			'Lambda (scale-to-zero)',
			'Aurora DSQL',
			'Allowlist & Cognito'
		]);
		expect(titles(buildNav('light', 'cosmos').navMain[1]?.items)).toEqual([
			'Container Apps',
			'Cosmos DB NoSQL',
			'Better Auth'
		]);
		expect(buildNav('light', 'cosmos').projects.map((p) => p.name)).toEqual([
			'Container Apps (min=0)',
			'Cosmos DB Serverless',
			'Allowlist & Entra ID'
		]);
		expect(titles(buildNav('standard', 'dsql').navMain[1]?.items)).toEqual([
			'BFF + Rust API',
			'PostgreSQL + RLS',
			'Better Auth (DB)'
		]);
	});

	it('includes Members link in Settings only for Standard owners/admins', () => {
		expect(buildNav('light', 'firestore', true).navMain[2]?.items?.map((i) => i.url)).toEqual([
			'#auth'
		]);
		expect(buildNav('standard', 'dsql', false).navMain[2]?.items?.map((i) => i.url)).toEqual([
			'#auth'
		]);
		expect(buildNav('standard', 'dsql', true).navMain[2]?.items?.map((i) => i.url)).toEqual([
			'/settings/members',
			'#auth'
		]);
	});

	it('accepts plain-text titles for added screens', () => {
		workspaceItems.push({ title: 'Orders', url: '/orders' });
		try {
			expect(buildNav().navMain[0]?.items?.at(-1)).toEqual({
				title: 'Orders',
				url: '/orders',
				icon: undefined
			});
		} finally {
			workspaceItems.pop();
		}
	});
});
