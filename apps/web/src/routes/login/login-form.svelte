<script lang="ts">
import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
import LoaderCircleIcon from '@lucide/svelte/icons/loader-circle';
import ShieldCheckIcon from '@lucide/svelte/icons/shield-check';
import type { HTMLAttributes } from 'svelte/elements';
import { authClient } from '#lib/auth-client.js';
import LanguageToggle from '#lib/components/language-toggle.svelte';
import ThemeToggle from '#lib/components/theme-toggle.svelte';
import * as Alert from '#lib/components/ui/alert/index.js';
import { Button } from '#lib/components/ui/button/index.js';
import * as Card from '#lib/components/ui/card/index.js';
import {
	Field,
	FieldDescription,
	FieldGroup,
	FieldLabel,
	FieldSeparator
} from '#lib/components/ui/field/index.js';
import { Input } from '#lib/components/ui/input/index.js';
import { m } from '#lib/paraglide/messages.js';
import { cn } from '#lib/utils.js';
import { goto } from '$app/navigation';
import {
	getLoginCallbackErrorMessage,
	getLoginProviderState,
	type LoginCallbackError,
	type SocialLoginProvider
} from './providers.js';

interface Props extends HTMLAttributes<HTMLDivElement> {
	enableE2ePasswordAuth?: boolean;
	googleOAuthConfigured?: boolean;
	cognitoConfigured?: boolean;
	microsoftConfigured?: boolean;
	callbackError?: LoginCallbackError | null;
}

let {
	class: className,
	enableE2ePasswordAuth = false,
	googleOAuthConfigured = false,
	cognitoConfigured = false,
	microsoftConfigured = false,
	callbackError = null,
	...restProps
}: Props = $props();

const id = $props.id();

let email = $state('');
let password = $state('');
let errorMessage = $state<string | null>(null);
let pendingMode = $state<SocialLoginProvider | 'password' | null>(null);
// The error a failed OAuth callback brought back in the URL; hidden once the user tries again.
let callbackErrorDismissed = $state(false);
let shownError = $derived(
	errorMessage ?? (callbackErrorDismissed ? null : getLoginCallbackErrorMessage(callbackError))
);

let providerState = $derived(
	getLoginProviderState({
		googleOAuthConfigured,
		cognitoConfigured,
		microsoftConfigured,
		enableE2ePasswordAuth
	})
);

async function handleSocialLogin(provider: SocialLoginProvider) {
	errorMessage = null;
	callbackErrorDismissed = true;
	pendingMode = provider;
	const label =
		provider === 'cognito' ? 'Cognito' : provider === 'microsoft' ? 'Microsoft' : 'Google';
	try {
		const res = await authClient.signIn.social({
			provider,
			callbackURL: '/',
			// A refused callback (for example `account_not_linked`) comes back here as `?error=<code>`.
			errorCallbackURL: '/login'
		});
		if (res.error) {
			errorMessage = res.error.message || m.login_provider_failed({ provider: label });
		}
	} catch (err) {
		errorMessage =
			err instanceof Error ? err.message : m.login_provider_failed({ provider: label });
	} finally {
		pendingMode = null;
	}
}

async function handlePasswordLogin(event: SubmitEvent) {
	event.preventDefault();
	errorMessage = null;
	callbackErrorDismissed = true;
	pendingMode = 'password';
	try {
		const res = await authClient.signIn.email({
			email,
			password,
			callbackURL: '/'
		});
		if (res.error) {
			errorMessage = res.error.message || m.login_invalid_credentials();
			return;
		}
		if (!res.data?.redirect) {
			await goto('/');
		}
	} catch (err) {
		errorMessage = err instanceof Error ? err.message : m.login_sign_in_failed();
	} finally {
		pendingMode = null;
	}
}
</script>

<div class={cn('flex flex-col gap-6', className)} {...restProps}>
	<Card.Root>
		<Card.Header class="text-center">
			<div class="relative flex items-center justify-center px-16">
				<Card.Title class="text-xl">{m.login_welcome_back()}</Card.Title>
				<div class="absolute end-0 top-1/2 flex -translate-y-1/2 items-center gap-0.5">
					<LanguageToggle />
					<ThemeToggle />
				</div>
			</div>
			<Card.Description>{providerState.description}</Card.Description>
		</Card.Header>
		<Card.Content class="flex flex-col gap-4">
			{#if shownError}
				<Alert.Root variant="destructive">
					<CircleAlertIcon />
					<Alert.Title>{m.login_auth_error_title()}</Alert.Title>
					<Alert.Description>{shownError}</Alert.Description>
				</Alert.Root>
			{/if}

			{#if providerState.showSetupNotice}
				<Alert.Root>
					<CircleAlertIcon />
					<Alert.Title>{m.login_no_provider_title()}</Alert.Title>
					<Alert.Description>
						{m.login_no_provider_prefix()}<code>MICROSOFT_CLIENT_ID</code>,
						<code>MICROSOFT_CLIENT_SECRET</code>,
						<code>MICROSOFT_TENANT_ID</code>{m.login_no_provider_cognito()}<code
							>COGNITO_CLIENT_ID</code
						>, <code>COGNITO_CLIENT_SECRET</code>, <code>COGNITO_DOMAIN</code>,
						<code>COGNITO_REGION</code>,
						<code>COGNITO_USER_POOL_ID</code>{m.login_no_provider_middle()}<code
							>GOOGLE_CLIENT_ID</code
						>, <code>GOOGLE_CLIENT_SECRET</code>{m.login_no_provider_suffix()}
					</Alert.Description>
				</Alert.Root>
			{/if}

			{#if providerState.hasSocialProvider || enableE2ePasswordAuth}
				<form onsubmit={handlePasswordLogin}>
					<FieldGroup>
						{#if cognitoConfigured}
							<Field>
								<Button
									variant="outline"
									type="button"
									disabled={pendingMode !== null}
									onclick={() => handleSocialLogin('cognito')}
								>
									{#if pendingMode === 'cognito'}
										<LoaderCircleIcon data-icon="inline-start" class="animate-spin" />
									{:else}
										<ShieldCheckIcon data-icon="inline-start" />
									{/if}
									{m.login_sign_in_cognito()}
								</Button>
							</Field>
						{/if}

						{#if microsoftConfigured}
							<Field>
								<Button
									variant="outline"
									type="button"
									disabled={pendingMode !== null}
									onclick={() => handleSocialLogin('microsoft')}
								>
									{#if pendingMode === 'microsoft'}
										<LoaderCircleIcon data-icon="inline-start" class="animate-spin" />
									{:else}
										<svg
											xmlns="http://www.w3.org/2000/svg"
											viewBox="0 0 21 21"
											aria-hidden="true"
											data-icon="inline-start"
										>
											<rect x="1" y="1" width="9" height="9" fill="currentColor" />
											<rect x="11" y="1" width="9" height="9" fill="currentColor" />
											<rect x="1" y="11" width="9" height="9" fill="currentColor" />
											<rect x="11" y="11" width="9" height="9" fill="currentColor" />
										</svg>
									{/if}
									{m.login_sign_in_microsoft()}
								</Button>
							</Field>
						{/if}

						{#if googleOAuthConfigured}
							<Field>
								<Button
									variant="outline"
									type="button"
									disabled={pendingMode !== null}
									onclick={() => handleSocialLogin('google')}
								>
									{#if pendingMode === 'google'}
										<LoaderCircleIcon data-icon="inline-start" class="animate-spin" />
									{:else}
										<svg
											xmlns="http://www.w3.org/2000/svg"
											viewBox="0 0 24 24"
											aria-hidden="true"
											data-icon="inline-start"
										>
											<path
												d="M12.48 10.92v3.28h7.84c-.24 1.84-.853 3.187-1.787 4.133-1.147 1.147-2.933 2.4-6.053 2.4-4.827 0-8.6-3.893-8.6-8.72s3.773-8.72 8.6-8.72c2.6 0 4.507 1.027 5.907 2.347l2.307-2.307C18.747 1.44 16.133 0 12.48 0 5.867 0 .307 5.387.307 12s5.56 12 12.173 12c3.573 0 6.267-1.173 8.373-3.36 2.16-2.16 2.84-5.213 2.84-7.667 0-.76-.053-1.467-.173-2.053H12.48z"
												fill="currentColor"
											/>
										</svg>
									{/if}
									{m.login_sign_in_google()}
								</Button>
							</Field>
						{/if}

						{#if enableE2ePasswordAuth}
							{#if providerState.showE2eSeparator}
								<FieldSeparator class="*:data-[slot=field-separator-content]:bg-card">
									{m.login_e2e_separator()}
								</FieldSeparator>
							{/if}
							<Field>
								<FieldLabel for="email-{id}">{m.login_email_label()}</FieldLabel>
								<Input
									id="email-{id}"
									type="email"
									placeholder="dev@example.com"
									autocomplete="email"
									bind:value={email}
									required
								/>
							</Field>
							<Field>
								<FieldLabel for="password-{id}">{m.login_password_label()}</FieldLabel>
								<Input
									id="password-{id}"
									type="password"
									autocomplete="current-password"
									bind:value={password}
									required
								/>
							</Field>
							<Field>
								<Button type="submit" disabled={pendingMode !== null}>
									{#if pendingMode === 'password'}
										<LoaderCircleIcon data-icon="inline-start" class="animate-spin" />
									{/if}
									{m.login_sign_in_email()}
								</Button>
							</Field>
						{/if}
					</FieldGroup>
				</form>
			{/if}
		</Card.Content>
	</Card.Root>
	<FieldDescription class="px-6 text-center">
		{m.login_footer_notice()}
	</FieldDescription>
</div>
