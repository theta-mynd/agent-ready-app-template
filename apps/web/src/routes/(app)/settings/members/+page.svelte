<script lang="ts">
import Building2Icon from '@lucide/svelte/icons/building-2';
import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
import InfoIcon from '@lucide/svelte/icons/info';
import MailPlusIcon from '@lucide/svelte/icons/mail-plus';
import ShieldAlertIcon from '@lucide/svelte/icons/shield-alert';
import Trash2Icon from '@lucide/svelte/icons/trash-2';
import * as Alert from '#lib/components/ui/alert/index.js';
import { Badge } from '#lib/components/ui/badge/index.js';
import { Button } from '#lib/components/ui/button/index.js';
import * as Card from '#lib/components/ui/card/index.js';
import { Input } from '#lib/components/ui/input/index.js';
import * as NativeSelect from '#lib/components/ui/native-select/index.js';
import { Spinner } from '#lib/components/ui/spinner/index.js';
import * as Table from '#lib/components/ui/table/index.js';
import { m } from '#lib/paraglide/messages.js';
import { getLocale } from '#lib/paraglide/runtime.js';
import type { TenantRoleName } from '#lib/server/types.js';
import { enhance, type SubmitFunction } from '$app/forms';
import type { PageProps } from './$types';

let { data, form }: PageProps = $props();

let inviteEmail = $state('');
let inviteRole = $state<TenantRoleName>('member');
let inviting = $state(false);
let pendingMemberActions = $state<Record<string, 'role' | 'remove'>>({});
let pendingRevokeIds = $state<Record<string, boolean>>({});

const isOwner = $derived(data.activeTenant?.role === 'owner');
const ownerCount = $derived(data.members.filter((member) => member.role === 'owner').length);

function roleLabel(role: TenantRoleName | 'unspecified'): string {
	switch (role) {
		case 'owner':
			return m.members_role_owner();
		case 'admin':
			return m.members_role_admin();
		case 'member':
			return m.members_role_member();
		default:
			return role;
	}
}

function formatDate(value: string): string {
	const parsed = new Date(value);
	if (Number.isNaN(parsed.getTime())) {
		return value;
	}
	return new Intl.DateTimeFormat(getLocale(), {
		dateStyle: 'medium',
		timeStyle: 'short'
	}).format(parsed);
}

// These handlers refresh the page after a refused change, too: most refusals mean that it is outdated.
const handleInvite: SubmitFunction = ({ cancel }) => {
	if (inviting) {
		cancel();
		return;
	}
	inviting = true;
	return async ({ result, update }) => {
		try {
			await update({ refreshAll: true });
			if (result.type === 'success') {
				inviteEmail = '';
				inviteRole = 'member';
			}
		} finally {
			inviting = false;
		}
	};
};

function handleMemberAction(userId: string, kind: 'role' | 'remove'): SubmitFunction {
	return ({ cancel }) => {
		if (pendingMemberActions[userId]) {
			cancel();
			return;
		}
		pendingMemberActions[userId] = kind;
		return async ({ update }) => {
			try {
				await update({ refreshAll: true });
			} finally {
				delete pendingMemberActions[userId];
			}
		};
	};
}

function handleRevoke(invitationId: string): SubmitFunction {
	return ({ cancel }) => {
		if (pendingRevokeIds[invitationId]) {
			cancel();
			return;
		}
		pendingRevokeIds[invitationId] = true;
		return async ({ update }) => {
			try {
				await update({ refreshAll: true });
			} finally {
				delete pendingRevokeIds[invitationId];
			}
		};
	};
}
</script>

<svelte:head>
	<title>{m.members_page_title({ appName: m.app_name() })}</title>
</svelte:head>

<div class="flex flex-col gap-4">
	<Card.Root>
		<Card.Header>
			<div class="flex min-w-0 flex-wrap items-center justify-between gap-2">
				<div>
					<Card.Title>{m.members_title()}</Card.Title>
					<Card.Description>{m.members_description()}</Card.Description>
				</div>
				{#if data.activeTenant}
					<div class="flex min-w-0 flex-wrap items-center gap-2">
						<Badge variant="outline" class="max-w-full shrink font-mono text-xs">
							<Building2Icon data-icon="inline-start" />
							<span class="truncate"> {data.activeTenant.name} (@{data.activeTenant.slug}) </span>
						</Badge>
						<Badge variant="secondary">{roleLabel(data.activeTenant.role)}</Badge>
					</div>
				{/if}
			</div>
		</Card.Header>
	</Card.Root>

	{#if data.forbidden}
		<Alert.Root variant="destructive">
			<ShieldAlertIcon />
			<Alert.Title>{m.members_forbidden_title()}</Alert.Title>
			<Alert.Description>{m.members_forbidden_desc()}</Alert.Description>
		</Alert.Root>
	{:else if data.connectionError}
		<Alert.Root variant="destructive">
			<CircleAlertIcon />
			<Alert.Title>{m.members_connection_error()}</Alert.Title>
			<Alert.Description>{data.connectionError}</Alert.Description>
		</Alert.Root>
	{:else if data.activeTenant}
		{#if form?.error}
			<Alert.Root variant="destructive">
				<CircleAlertIcon />
				<Alert.Title>{m.members_action_failed()}</Alert.Title>
				<Alert.Description>{form.error}</Alert.Description>
			</Alert.Root>
		{:else if form?.ok && form.message}
			<Alert.Root>
				<CircleCheckIcon />
				<Alert.Title>{form.message}</Alert.Title>
			</Alert.Root>
		{/if}

		{#if data.activeTenant.isPersonal}
			<Alert.Root>
				<InfoIcon />
				<Alert.Title>{m.members_personal_title()}</Alert.Title>
				<Alert.Description>{m.members_personal_desc()}</Alert.Description>
			</Alert.Root>
		{:else}
			<Card.Root>
				<Card.Header>
					<Card.Title class="text-base">{m.members_invite_heading()}</Card.Title>
					<Card.Description>{m.members_invite_desc()}</Card.Description>
				</Card.Header>
				<Card.Content>
					<form
						method="POST"
						action="?/invite"
						class="flex flex-wrap items-end gap-2"
						use:enhance={handleInvite}
					>
						<input type="hidden" name="tenantId" value={data.activeTenant.id}>
						<div class="min-w-56 flex-1">
							<label for="invite-email" class="mb-1.5 block text-xs font-medium">
								{m.members_email_label()}
							</label>
							<Input
								id="invite-email"
								type="email"
								name="email"
								placeholder={m.members_email_placeholder()}
								bind:value={inviteEmail}
								disabled={inviting}
								required
							/>
						</div>
						<div class="w-40">
							<label for="invite-role" class="mb-1.5 block text-xs font-medium">
								{m.members_role_label()}
							</label>
							<NativeSelect.Root
								id="invite-role"
								name="role"
								class="w-full"
								bind:value={inviteRole}
								disabled={inviting}
							>
								<NativeSelect.Option value="member">{m.members_role_member()}</NativeSelect.Option>
								<NativeSelect.Option value="admin">{m.members_role_admin()}</NativeSelect.Option>
								{#if isOwner}
									<NativeSelect.Option value="owner">{m.members_role_owner()}</NativeSelect.Option>
								{/if}
							</NativeSelect.Root>
						</div>
						<Button type="submit" disabled={inviting}>
							{#if inviting}
								<Spinner data-icon="inline-start" />
								{m.members_inviting()}
							{:else}
								<MailPlusIcon data-icon="inline-start" />
								{m.members_invite_button()}
							{/if}
						</Button>
					</form>
				</Card.Content>
			</Card.Root>
		{/if}

		<Card.Root>
			<Card.Header>
				<Card.Title class="text-base">
					{m.members_list_heading({ count: String(data.members.length) })}
				</Card.Title>
			</Card.Header>
			<Card.Content>
				<Table.Root>
					<Table.Header>
						<Table.Row>
							<Table.Head>{m.members_col_member()}</Table.Head>
							<Table.Head>{m.members_col_role()}</Table.Head>
							<Table.Head>{m.members_col_joined()}</Table.Head>
							<Table.Head class="text-end">{m.members_col_actions()}</Table.Head>
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{#each data.members as member (`${data.activeTenant.id}:${member.userId}`)}
							{@const roleLocked = !isOwner && member.role === 'owner'}
							{@const isLastOwner = member.role === 'owner' && ownerCount <= 1}
							{@const cannotChange = roleLocked || isLastOwner}
							{@const rowPending = pendingMemberActions[member.userId]}
							<Table.Row>
								<Table.Cell>
									<div class="flex flex-col">
										<span class="font-medium">
											{member.displayName || member.email || member.userId}
											{#if member.userId === data.currentUserId}
												<Badge variant="outline" class="ms-1.5 text-[10px]">
													{m.members_you_badge()}
												</Badge>
											{/if}
										</span>
										{#if member.email}
											<span class="text-xs text-muted-foreground">{member.email}</span>
										{/if}
									</div>
								</Table.Cell>
								<Table.Cell>
									{#if data.activeTenant.isPersonal || cannotChange}
										<Badge variant={member.role === 'owner' ? 'default' : 'secondary'}>
											{roleLabel(member.role)}
										</Badge>
									{:else}
										<form
											method="POST"
											action="?/updateRole"
											class="flex items-center gap-1.5"
											use:enhance={handleMemberAction(member.userId, 'role')}
										>
											<input type="hidden" name="tenantId" value={data.activeTenant.id}>
											<input type="hidden" name="userId" value={member.userId}>
											<NativeSelect.Root
												name="role"
												class="min-w-28"
												value={member.role}
												aria-label={m.members_role_select_aria({
													name: member.displayName || member.email || member.userId
												})}
												disabled={Boolean(rowPending)}
											>
												<NativeSelect.Option value="member">
													{m.members_role_member()}
												</NativeSelect.Option>
												<NativeSelect.Option value="admin">
													{m.members_role_admin()}
												</NativeSelect.Option>
												{#if isOwner}
													<NativeSelect.Option value="owner">
														{m.members_role_owner()}
													</NativeSelect.Option>
												{/if}
											</NativeSelect.Root>
											<Button
												type="submit"
												size="sm"
												variant="outline"
												disabled={Boolean(rowPending)}
											>
												{#if rowPending === 'role'}
													<Spinner />
												{:else}
													{m.common_save()}
												{/if}
											</Button>
										</form>
									{/if}
								</Table.Cell>
								<Table.Cell class="text-xs text-muted-foreground">
									{formatDate(member.createdAt)}
								</Table.Cell>
								<Table.Cell class="text-end">
									<form
										method="POST"
										action="?/remove"
										class="inline-flex"
										use:enhance={handleMemberAction(member.userId, 'remove')}
									>
										<input type="hidden" name="tenantId" value={data.activeTenant.id}>
										<input type="hidden" name="userId" value={member.userId}>
										<Button
											type="submit"
											size="sm"
											variant="ghost"
											class="text-destructive hover:text-destructive"
											disabled={cannotChange || Boolean(rowPending)}
											aria-label={m.members_remove_aria({
												name: member.displayName || member.email || member.userId
											})}
										>
											{#if rowPending === 'remove'}
												<Spinner data-icon="inline-start" />
											{:else}
												<Trash2Icon data-icon="inline-start" />
											{/if}
											{m.members_remove_button()}
										</Button>
									</form>
								</Table.Cell>
							</Table.Row>
						{/each}
					</Table.Body>
				</Table.Root>
			</Card.Content>
		</Card.Root>

		{#if !data.activeTenant.isPersonal || data.invitations.length > 0}
			<Card.Root>
				<Card.Header>
					<Card.Title class="text-base">
						{m.members_invitations_heading({ count: String(data.invitations.length) })}
					</Card.Title>
				</Card.Header>
				<Card.Content>
					{#if data.invitations.length === 0}
						<p class="py-4 text-center text-sm text-muted-foreground">
							{m.members_invitations_empty()}
						</p>
					{:else}
						<Table.Root>
							<Table.Header>
								<Table.Row>
									<Table.Head>{m.members_col_email()}</Table.Head>
									<Table.Head>{m.members_col_role()}</Table.Head>
									<Table.Head>{m.members_col_invited_at()}</Table.Head>
									<Table.Head class="text-end">{m.members_col_actions()}</Table.Head>
								</Table.Row>
							</Table.Header>
							<Table.Body>
								{#each data.invitations as invitation (invitation.id)}
									{@const cannotRevoke = !isOwner && invitation.role === 'owner'}
									{@const revoking = Boolean(pendingRevokeIds[invitation.id])}
									<Table.Row>
										<Table.Cell class="font-medium">{invitation.email}</Table.Cell>
										<Table.Cell>
											<Badge variant="outline">{roleLabel(invitation.role)}</Badge>
										</Table.Cell>
										<Table.Cell class="text-xs text-muted-foreground">
											{formatDate(invitation.createdAt)}
										</Table.Cell>
										<Table.Cell class="text-end">
											<form
												method="POST"
												action="?/revokeInvitation"
												class="inline-flex"
												use:enhance={handleRevoke(invitation.id)}
											>
												<input type="hidden" name="tenantId" value={data.activeTenant.id}>
												<input type="hidden" name="invitationId" value={invitation.id}>
												<Button
													type="submit"
													size="sm"
													variant="ghost"
													class="text-destructive hover:text-destructive"
													disabled={cannotRevoke || revoking}
													aria-label={m.members_revoke_aria({ email: invitation.email })}
												>
													{#if revoking}
														<Spinner data-icon="inline-start" />
													{:else}
														<Trash2Icon data-icon="inline-start" />
													{/if}
													{m.members_revoke_button()}
												</Button>
											</form>
										</Table.Cell>
									</Table.Row>
								{/each}
							</Table.Body>
						</Table.Root>
					{/if}
				</Card.Content>
			</Card.Root>
		{/if}
	{/if}
</div>
