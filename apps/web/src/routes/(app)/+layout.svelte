<script lang="ts">
import AppSidebar from '#lib/components/app-sidebar.svelte';
import * as Breadcrumb from '#lib/components/ui/breadcrumb/index.js';
import { Separator } from '#lib/components/ui/separator/index.js';
import * as Sidebar from '#lib/components/ui/sidebar/index.js';
import { Skeleton } from '#lib/components/ui/skeleton/index.js';
import { m } from '#lib/paraglide/messages.js';
import { afterNavigate, beforeNavigate } from '$app/navigation';
import { navigating, page } from '$app/state';
import type { LayoutProps } from './$types';

let { data, children }: LayoutProps = $props();

const pageTitles = $derived<Record<string, string>>({
	'/': m.nav_overview(),
	'/todos': m.nav_todo_sample(),
	'/settings/members': m.nav_members(),
	'/no-tenant': m.no_tenant_nav_title(),
	'/licenses': m.nav_user_licenses(),
	'/account/passkey': m.nav_user_passkeys()
});

// The skeleton takes the place of the page only when another page is coming. A navigation within a page (its query: a
// page number, a filter) keeps what the user has typed, opened and selected there.
const nextPage = $derived(
	navigating.to && navigating.to.url.pathname !== navigating.from?.url.pathname
		? navigating.complete
		: null
);
// But another tab may have switched the tenant since. Such a navigation then brings the data of the new one: start the
// page again, so that nothing typed for the old tenant is sent to the new one.
let shownTenant = '';
let pageKey = $state(0);
beforeNavigate(() => {
	if (data.activeTenant) shownTenant = data.activeTenant.id;
});
afterNavigate(({ from, to }) => {
	const tenant = data.activeTenant?.id;
	if (from?.url.pathname === to?.url.pathname && tenant && tenant !== shownTenant) pageKey += 1;
});
const activePathname = $derived(navigating.to?.url.pathname ?? page.url.pathname);

const currentTitle = $derived.by(() => {
	if (activePathname in pageTitles) return pageTitles[activePathname];
	const segment = activePathname.split('/').filter(Boolean).pop();
	return segment ? segment.charAt(0).toUpperCase() + segment.slice(1) : m.nav_overview();
});
</script>

<Sidebar.Provider>
	<AppSidebar
		user={data.user}
		architectureVariant={data.architectureVariant}
		lightDatastoreProvider={data.lightDatastoreProvider}
		activeTenant={data.activeTenant}
		tenants={data.tenants}
		hasNoTenant={data.hasNoTenant}
		canManagePasskeys={data.canManagePasskeys}
	/>
	<Sidebar.Inset class="min-w-0">
		<header class="flex h-12 shrink-0 items-center gap-2 transition-[width,height] ease-linear">
			<div class="flex items-center gap-2 px-4">
				<Sidebar.Trigger class="-ms-1" />
				<Separator orientation="vertical" class="me-2 data-vertical:h-4 data-vertical:self-auto" />
				<Breadcrumb.Root>
					<Breadcrumb.List>
						<Breadcrumb.Item class="hidden md:block">
							<Breadcrumb.Link href="/">{m.app_name()}</Breadcrumb.Link>
						</Breadcrumb.Item>
						<Breadcrumb.Separator class="hidden md:block" />
						<Breadcrumb.Item>
							<Breadcrumb.Page>{currentTitle}</Breadcrumb.Page>
						</Breadcrumb.Item>
					</Breadcrumb.List>
				</Breadcrumb.Root>
			</div>
		</header>

		<div class="flex flex-1 flex-col gap-4 p-4 pt-0">
			{#await nextPage}
				<div
					class="flex flex-1 flex-col gap-4"
					role="status"
					aria-busy="true"
					aria-label={m.common_loading_page()}
				>
					<div class="grid gap-4 md:grid-cols-3">
						<Skeleton class="h-36 w-full rounded-xl" />
						<Skeleton class="h-36 w-full rounded-xl" />
						<Skeleton class="h-36 w-full rounded-xl" />
					</div>
					<Skeleton class="min-h-64 flex-1 rounded-xl" />
				</div>
			{:then}
				{#key pageKey}
					{@render children()}
				{/key}
			{:catch}
				{#key pageKey}
					{@render children()}
				{/key}
			{/await}
		</div>
	</Sidebar.Inset>
</Sidebar.Provider>
