<script lang="ts">
import Building2Icon from '@lucide/svelte/icons/building-2';
import CheckIcon from '@lucide/svelte/icons/check';
import ChevronsUpDownIcon from '@lucide/svelte/icons/chevrons-up-down';
import GalleryVerticalEndIcon from '@lucide/svelte/icons/gallery-vertical-end';
import type { ComponentProps } from 'svelte';
import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
import * as Sidebar from '#lib/components/ui/sidebar/index.js';
import { Spinner } from '#lib/components/ui/spinner/index.js';
import { buildNav } from '#lib/nav.js';
import { m } from '#lib/paraglide/messages.js';
import type { TenantSummary } from '#lib/server/types.js';
import { enhance, type SubmitFunction } from '$app/forms';
import { afterNavigate } from '$app/navigation';
import NavMain from './nav-main.svelte';
import NavProjects from './nav-projects.svelte';
import NavUser from './nav-user.svelte';

interface Props extends ComponentProps<typeof Sidebar.Root> {
	user: {
		name: string;
		email: string;
		image?: string | null;
	};
	architectureVariant?: 'light' | 'standard';
	lightDatastoreProvider?: 'firestore' | 'dsql' | 'cosmos';
	activeTenant?: TenantSummary | null;
	tenants?: TenantSummary[];
	hasNoTenant?: boolean;
	canManagePasskeys?: boolean;
}

let {
	user,
	architectureVariant = 'light',
	lightDatastoreProvider = 'firestore',
	activeTenant = null,
	tenants = [],
	hasNoTenant = false,
	canManagePasskeys = false,
	ref = $bindable(null),
	collapsible = 'icon',
	...restProps
}: Props = $props();

const canManageMembers = $derived(
	architectureVariant === 'standard' &&
		(activeTenant?.role === 'owner' || activeTenant?.role === 'admin')
);
const showTenantSwitcher = $derived(architectureVariant === 'standard' && tenants.length > 1);

// Navigation items live in #lib/nav.ts (add a screen to `workspaceItems` there).
const navData = $derived(buildNav(architectureVariant, lightDatastoreProvider, canManageMembers));

const sidebar = Sidebar.useSidebar();

let switchTenantForm: HTMLFormElement | undefined = $state();
let switchTenantInput: HTMLInputElement | undefined = $state();
let switchingTenantId = $state<string | null>(null);

function tenantKindLabel(tenant: TenantSummary): string {
	return tenant.isPersonal ? m.tenant_kind_personal() : m.tenant_kind_org();
}

function selectTenant(tenantId: string) {
	if (switchingTenantId || tenantId === activeTenant?.id) return;
	if (!switchTenantForm || !switchTenantInput) return;
	switchTenantInput.value = tenantId;
	switchTenantForm.requestSubmit();
}

const handleSwitchTenant: SubmitFunction = ({ formData, cancel }) => {
	const nextId = String(formData.get('tenantId') ?? '').trim();
	if (!nextId || switchingTenantId) {
		cancel();
		return;
	}
	switchingTenantId = nextId;
	return async ({ update }) => {
		try {
			await update({ refreshAll: true, navigate: false, reset: false });
		} finally {
			switchingTenantId = null;
		}
	};
};

// On phone widths the sidebar is a sheet over the page. Close it once a navigation has finished,
// whichever control started it, so the sheet never stays open over the new page.
afterNavigate(() => {
	sidebar.setOpenMobile(false);
});

// A same-page anchor (`#section`) scrolls without a navigation, so `afterNavigate` does not run for
// it. Close the sheet when a link in the navigation lists is activated in the current tab.
function closeMobileOnLinkClick(event: MouseEvent) {
	if (
		event.defaultPrevented ||
		event.button !== 0 ||
		event.metaKey ||
		event.ctrlKey ||
		event.shiftKey ||
		event.altKey
	) {
		return;
	}
	const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
	if (!anchor) return;
	const target = anchor.getAttribute('target');
	if (target && target !== '_self') return;
	sidebar.setOpenMobile(false);
}
</script>

<Sidebar.Root bind:ref {collapsible} {...restProps}>
	<Sidebar.Header class="h-12 justify-center">
		<Sidebar.Menu>
			<Sidebar.MenuItem>
				{#if showTenantSwitcher}
					<form
						method="POST"
						action="/?/switchTenant"
						bind:this={switchTenantForm}
						use:enhance={handleSwitchTenant}
						class="hidden"
						aria-hidden="true"
					>
						<input type="hidden" name="tenantId" bind:this={switchTenantInput}>
					</form>
					<DropdownMenu.Root>
						<DropdownMenu.Trigger disabled={switchingTenantId !== null}>
							{#snippet child({ props })}
								<Sidebar.MenuButton
									class="data-[slot=sidebar-menu-button]:p-1.5! data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground"
									aria-label={m.tenant_switcher_aria({ name: activeTenant?.name ?? m.app_name() })}
									{...props}
								>
									{#if switchingTenantId}
										<Spinner class="size-4 shrink-0" />
									{:else}
										<Building2Icon class="size-5! shrink-0" />
									{/if}
									<span class="truncate text-base font-semibold">
										{activeTenant ? activeTenant.name : m.app_name()}
									</span>
									<ChevronsUpDownIcon class="ms-auto size-4 shrink-0" aria-hidden="true" />
								</Sidebar.MenuButton>
							{/snippet}
						</DropdownMenu.Trigger>
						<DropdownMenu.Content
							class="w-(--bits-dropdown-menu-anchor-width) min-w-56 rounded-lg"
							side={sidebar.isMobile ? 'bottom' : 'right'}
							align="start"
							sideOffset={4}
						>
							<DropdownMenu.Label class="text-xs text-muted-foreground">
								{m.tenant_switcher_heading()}
							</DropdownMenu.Label>
							<DropdownMenu.Separator />
							{#each tenants as tenant (tenant.id)}
								{@const isActive = tenant.id === activeTenant?.id}
								<DropdownMenu.Item
									disabled={switchingTenantId !== null}
									onSelect={() => selectTenant(tenant.id)}
								>
									<Building2Icon class="size-4 shrink-0" aria-hidden="true" />
									<div class="grid flex-1 text-start text-sm leading-tight">
										<span class="truncate font-medium">{tenant.name}</span>
										<span class="truncate text-xs text-muted-foreground">
											{tenantKindLabel(tenant)}
										</span>
									</div>
									{#if isActive}
										<CheckIcon class="ms-auto size-4 shrink-0" aria-hidden="true" />
									{/if}
								</DropdownMenu.Item>
							{/each}
						</DropdownMenu.Content>
					</DropdownMenu.Root>
				{:else}
					<Sidebar.MenuButton class="data-[slot=sidebar-menu-button]:p-1.5!">
						{#snippet child({ props })}
							<a href="/" {...props}>
								<GalleryVerticalEndIcon class="size-5!" />
								<span class="truncate text-base font-semibold">
									{activeTenant ? activeTenant.name : m.app_name()}
								</span>
							</a>
						{/snippet}
					</Sidebar.MenuButton>
				{/if}
			</Sidebar.MenuItem>
		</Sidebar.Menu>
	</Sidebar.Header>
	<Sidebar.Content onclick={closeMobileOnLinkClick}>
		{#if !hasNoTenant}
			<NavMain items={navData.navMain} />
			<NavProjects projects={navData.projects} />
		{/if}
	</Sidebar.Content>
	<Sidebar.Footer>
		<NavUser {user} {canManagePasskeys} />
	</Sidebar.Footer>
	<Sidebar.Rail />
</Sidebar.Root>
