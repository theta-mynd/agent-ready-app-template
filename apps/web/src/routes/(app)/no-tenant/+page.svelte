<script lang="ts">
import Building2Icon from '@lucide/svelte/icons/building-2';
import { Button } from '#lib/components/ui/button/index.js';
import * as Card from '#lib/components/ui/card/index.js';
import { m } from '#lib/paraglide/messages.js';
import type { PageProps } from './$types';

let { data }: PageProps = $props();
</script>

<svelte:head>
	<title>{m.no_tenant_page_title({ appName: m.app_name() })}</title>
</svelte:head>

<div class="flex flex-1 items-center justify-center p-6">
	<Card.Root class="w-full max-w-md">
		<Card.Header class="text-center">
			<div
				class="mx-auto mb-2 flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground"
			>
				<Building2Icon class="size-5" aria-hidden="true" />
			</div>
			<Card.Title class="text-xl">{m.no_tenant_title()}</Card.Title>
			<Card.Description>
				{m.no_tenant_desc({ email: data.email })}
			</Card.Description>
		</Card.Header>
		<Card.Footer class="flex flex-wrap justify-center gap-2">
			<Button href="/" variant="secondary" data-sveltekit-reload>
				{m.no_tenant_check_again()}
			</Button>
			<form method="POST" action="/logout">
				<Button type="submit" variant="outline">{m.unauthorized_sign_out()}</Button>
			</form>
		</Card.Footer>
	</Card.Root>
</div>
