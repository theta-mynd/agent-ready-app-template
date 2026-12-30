<script lang="ts">
import Building2Icon from '@lucide/svelte/icons/building-2';
import CheckIcon from '@lucide/svelte/icons/check';
import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
import PencilIcon from '@lucide/svelte/icons/pencil';
import PlusIcon from '@lucide/svelte/icons/plus';
import Trash2Icon from '@lucide/svelte/icons/trash-2';
import XIcon from '@lucide/svelte/icons/x';
import * as Alert from '#lib/components/ui/alert/index.js';
import { Badge } from '#lib/components/ui/badge/index.js';
import { Button } from '#lib/components/ui/button/index.js';
import * as Card from '#lib/components/ui/card/index.js';
import { Input } from '#lib/components/ui/input/index.js';
import { Spinner } from '#lib/components/ui/spinner/index.js';
import { m } from '#lib/paraglide/messages.js';
import { getLocale } from '#lib/paraglide/runtime.js';
import { enhance, type SubmitFunction } from '$app/forms';
import type { PageProps } from './$types';

let { data, form }: PageProps = $props();

let newTitle = $state('');
let creating = $state(false);
let editingId = $state<string | null>(null);
let editingTitle = $state('');
let pendingActions = $state<Record<string, 'toggle' | 'update' | 'delete'>>({});

const isStandard = $derived(data.architecture === 'standard');
const isDsql = $derived(!isStandard && data.firestore.provider === 'dsql');
const isCosmos = $derived(!isStandard && data.firestore.provider === 'cosmos');
const lightDatastoreLabel = $derived(
	isDsql ? 'Aurora DSQL' : isCosmos ? 'Azure Cosmos DB' : 'Firestore'
);
const isBackendUnconfigured = $derived(
	isStandard ? !data.apiConfigured : data.firestore.mode === 'unconfigured'
);
const isSavingEdit = $derived(editingId !== null && pendingActions[editingId] === 'update');

function formatUpdatedAt(value: string): string {
	const parsed = new Date(value);
	if (Number.isNaN(parsed.getTime())) {
		return value;
	}
	return new Intl.DateTimeFormat(getLocale(), {
		dateStyle: 'medium',
		timeStyle: 'short'
	}).format(parsed);
}

function startEditing(id: string, title: string) {
	if (isSavingEdit || pendingActions[id]) return;
	editingId = id;
	editingTitle = title;
}

function cancelEditing() {
	editingId = null;
	editingTitle = '';
}

// These handlers refresh the page after a refused change, too: most refusals mean that it is outdated.
const handleCreate: SubmitFunction = ({ cancel }) => {
	if (creating) {
		cancel();
		return;
	}
	creating = true;
	return async ({ result, update }) => {
		try {
			await update({ refreshAll: true });
			if (result.type === 'success') {
				newTitle = '';
			}
		} finally {
			creating = false;
		}
	};
};

function handleRowAction(id: string, kind: 'toggle' | 'update' | 'delete'): SubmitFunction {
	return ({ cancel }) => {
		if (pendingActions[id]) {
			cancel();
			return;
		}
		pendingActions[id] = kind;
		return async ({ result, update }) => {
			try {
				await update({ refreshAll: true });
				if (kind === 'update' && result.type === 'success') {
					cancelEditing();
				}
			} finally {
				delete pendingActions[id];
			}
		};
	};
}
</script>

<svelte:head>
	<title>{m.todos_page_title({ appName: m.app_name() })}</title>
</svelte:head>

{#snippet shownTenantField()}
	{#if data.activeTenant}
		<input type="hidden" name="tenantId" value={data.activeTenant.id}>
	{/if}
{/snippet}

{#snippet stableSubmitLabel(
	pending: boolean,
	idleText: string,
	pendingText: string,
	gapClass: string,
	iconSizeClass: string,
	IdleIcon: typeof PlusIcon
)}
	<span class="inline-grid place-items-center">
		<span
			class={[
				'col-start-1 row-start-1 inline-flex items-center justify-center',
				gapClass,
				pending && 'invisible'
			]}
			aria-hidden={pending ? 'true' : undefined}
		>
			<IdleIcon class={iconSizeClass} />
			<span>{idleText}</span>
		</span>
		<span
			class={[
				'col-start-1 row-start-1 inline-flex items-center justify-center',
				gapClass,
				!pending && 'invisible'
			]}
			aria-hidden={!pending ? 'true' : undefined}
		>
			{#if pending}
				<Spinner class={iconSizeClass} />
			{:else}
				<span class={['shrink-0', iconSizeClass]} aria-hidden="true"></span>
			{/if}
			<span>{pendingText}</span>
		</span>
	</span>
{/snippet}

<div class="flex flex-col gap-4">
	<Card.Root>
		<Card.Header>
			<div class="flex flex-wrap items-center justify-between gap-2">
				<div>
					<Card.Title>
						{isStandard
							? m.todos_title_standard()
							: m.todos_title_light({ datastore: lightDatastoreLabel })}
					</Card.Title>
					<Card.Description>{m.todos_description()}</Card.Description>
				</div>
				<div class="flex flex-wrap items-center gap-2">
					{#if isStandard}
						<Badge variant={data.apiConfigured ? 'secondary' : 'outline'}>
							connect-rpc / postgres-rls
						</Badge>
						{#if data.activeTenant}
							<Badge variant="outline" class="font-mono text-xs">
								<Building2Icon data-icon="inline-start" />
								{data.activeTenant.name} (@{data.activeTenant.slug})
							</Badge>
						{/if}
					{:else}
						<Badge variant="outline">
							{isDsql ? 'aurora-dsql' : isCosmos ? 'cosmos-db' : 'firestore'}
						</Badge>
						<Badge variant={data.firestore.mode === 'unconfigured' ? 'outline' : 'secondary'}>
							{data.firestore.mode}
						</Badge>
						{#if data.firestore.emulatorHost}
							<Badge variant="outline" class="font-mono text-xs"
								>{data.firestore.emulatorHost}</Badge
							>
						{/if}
					{/if}
				</div>
			</div>
		</Card.Header>
		<Card.Content class="flex flex-col gap-4">
			{#if isBackendUnconfigured}
				<Alert.Root>
					<CircleAlertIcon />
					{#if isStandard}
						<Alert.Title>{m.todos_unconfigured_standard_title()}</Alert.Title>
						<Alert.Description>{m.todos_unconfigured_standard_desc()}</Alert.Description>
					{:else if isDsql}
						<Alert.Title>{m.todos_unconfigured_dsql_title()}</Alert.Title>
						<Alert.Description>{m.todos_unconfigured_dsql_desc()}</Alert.Description>
					{:else if isCosmos}
						<Alert.Title>{m.todos_unconfigured_cosmos_title()}</Alert.Title>
						<Alert.Description>{m.todos_unconfigured_cosmos_desc()}</Alert.Description>
					{:else}
						<Alert.Title>{m.todos_unconfigured_firestore_title()}</Alert.Title>
						<Alert.Description>{m.todos_unconfigured_firestore_desc()}</Alert.Description>
					{/if}
				</Alert.Root>
			{:else if data.connectionError}
				<Alert.Root variant="destructive">
					<CircleAlertIcon />
					<Alert.Title>
						{isStandard
							? m.todos_connection_issue_standard()
							: m.todos_connection_issue_light({ datastore: lightDatastoreLabel })}
					</Alert.Title>
					<Alert.Description>{data.connectionError}</Alert.Description>
				</Alert.Root>
			{/if}

			{#if form?.error}
				<Alert.Root variant="destructive">
					<CircleAlertIcon />
					<Alert.Title>{m.todos_operation_failed()}</Alert.Title>
					<Alert.Description>{form.error}</Alert.Description>
				</Alert.Root>
			{/if}

			<form method="POST" action="?/create" class="flex gap-2" use:enhance={handleCreate}>
				{@render shownTenantField()}
				<Input
					name="title"
					placeholder={isStandard
						? m.todos_placeholder_standard()
						: m.todos_placeholder_light({ datastore: lightDatastoreLabel })}
					bind:value={newTitle}
					maxlength={200}
					disabled={isBackendUnconfigured || creating}
					required
				/>
				<Button type="submit" disabled={isBackendUnconfigured || creating}>
					{@render stableSubmitLabel(
						creating,
						m.todos_add(),
						m.todos_adding(),
						'gap-1.5',
						'size-4',
						PlusIcon
					)}
				</Button>
			</form>
		</Card.Content>
	</Card.Root>

	<Card.Root>
		<Card.Header>
			<div class="flex items-center justify-between gap-2">
				<Card.Title class="text-base">
					{m.todos_tasks_heading({ count: String(data.todos.length) })}
				</Card.Title>
				<span class="font-mono text-xs text-muted-foreground">
					{#if isStandard}
						{data.activeTenant
							? `tenant/${data.activeTenant.slug}/todos`
							: 'tenant/unresolved/todos'}
					{:else if isDsql}
						app.todos
					{:else if isCosmos}
						app/todos (pk: /userId)
					{:else}
						users/{data.user.id}/todos
					{/if}
				</span>
			</div>
		</Card.Header>
		<Card.Content>
			{#if data.todos.length === 0}
				<p class="py-6 text-center text-sm text-muted-foreground">
					{isStandard
						? m.todos_empty_standard()
						: m.todos_empty_light({ datastore: lightDatastoreLabel })}
				</p>
			{:else}
				<ul class="divide-y divide-border">
					{#each data.todos as todo (todo.id)}
						{@const rowPending = pendingActions[todo.id]}
						<li class="flex flex-wrap items-center justify-between gap-2 py-3 first:pt-0 last:pb-0">
							{#if editingId === todo.id}
								<form
									method="POST"
									action="?/update"
									class="flex flex-1 items-center gap-2"
									use:enhance={handleRowAction(todo.id, 'update')}
								>
									{@render shownTenantField()}
									<input type="hidden" name="id" value={todo.id}>
									<Input
										name="title"
										bind:value={editingTitle}
										maxlength={200}
										disabled={rowPending === 'update'}
										required
									/>
									<Button type="submit" size="sm" disabled={rowPending === 'update'}>
										{@render stableSubmitLabel(
											rowPending === 'update',
											m.common_save(),
											m.common_saving(),
											'gap-1',
											'size-3.5',
											CheckIcon
										)}
									</Button>
									<Button
										type="button"
										variant="ghost"
										size="sm"
										disabled={rowPending === 'update'}
										onclick={cancelEditing}
									>
										<XIcon data-icon="inline-start" />
										{m.common_cancel()}
									</Button>
								</form>
							{:else}
								<div class="flex min-w-0 flex-1 items-center gap-3">
									<form
										method="POST"
										action="?/toggle"
										use:enhance={handleRowAction(todo.id, 'toggle')}
									>
										{@render shownTenantField()}
										<input type="hidden" name="id" value={todo.id}>
										<input type="hidden" name="completed" value={String(!todo.completed)}>
										<Button
											type="submit"
											variant={todo.completed ? 'secondary' : 'outline'}
											size="icon-sm"
											disabled={Boolean(rowPending)}
											aria-label={todo.completed
												? m.todos_mark_incomplete()
												: m.todos_mark_complete()}
										>
											{#if rowPending === 'toggle'}
												<Spinner />
											{:else if todo.completed}
												<CheckIcon />
											{/if}
										</Button>
									</form>
									<div class="min-w-0 flex-1">
										<p
											class={[
												'truncate text-sm font-medium',
												todo.completed && 'text-muted-foreground line-through'
											]}
										>
											{todo.title}
										</p>
										{#if todo.updatedAt}
											<p class="text-xs text-muted-foreground">
												{m.todos_updated_at({ timestamp: formatUpdatedAt(todo.updatedAt) })}
											</p>
										{/if}
									</div>
								</div>
								<div class="flex items-center gap-1">
									<Button
										type="button"
										variant="ghost"
										size="icon-sm"
										aria-label={m.todos_edit_task()}
										disabled={Boolean(rowPending) || isSavingEdit}
										onclick={() => startEditing(todo.id, todo.title)}
									>
										<PencilIcon />
									</Button>
									<form
										method="POST"
										action="?/delete"
										use:enhance={handleRowAction(todo.id, 'delete')}
									>
										{@render shownTenantField()}
										<input type="hidden" name="id" value={todo.id}>
										<Button
											type="submit"
											variant="ghost"
											size="icon-sm"
											aria-label={m.todos_delete_task()}
											disabled={Boolean(rowPending)}
											class="text-destructive hover:text-destructive"
										>
											{#if rowPending === 'delete'}
												<Spinner />
											{:else}
												<Trash2Icon />
											{/if}
										</Button>
									</form>
								</div>
							{/if}
						</li>
					{/each}
				</ul>
			{/if}
		</Card.Content>
	</Card.Root>
</div>
