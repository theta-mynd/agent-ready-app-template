<script lang="ts">
import { Input } from '#lib/components/ui/input/index.js';
import { Spinner } from '#lib/components/ui/spinner/index.js';
import {
	computeSha256Base64,
	type UploadHeaderEntry,
	UploadRefusedError,
	uploadFileDirect
} from '#lib/files/upload.js';
import { m } from '#lib/paraglide/messages.js';
import { getLocale } from '#lib/paraglide/runtime.js';

interface UploadLink {
	fileId: string;
	uploadUrl: string;
	requiredHeaders: UploadHeaderEntry[];
}

interface Props {
	id?: string;
	/** Name of the hidden input that holds the ID of the verified file. It is empty without a file. */
	name?: string;
	purpose: string;
	accept?: string;
	maxBytes?: number;
	required?: boolean;
	disabled?: boolean;
	/** Throw `UploadRefusedError` to show its message. Any other error is logged, and the user sees a general one. */
	requestUpload: (input: {
		purpose: string;
		contentType: string;
		sizeBytes: number;
		sha256Base64: string;
		originalFilename?: string;
	}) => Promise<UploadLink>;
	/** The same rule as for `requestUpload` applies to its errors. */
	verifyUpload: (fileId: string, expectedPurpose: string) => Promise<{ downloadUrl: string }>;
	onUploaded?: (result: { fileId: string; downloadUrl: string }) => void;
}

let {
	id = 'file-upload',
	name = 'fileId',
	purpose,
	accept = 'image/png,image/jpeg,image/webp',
	maxBytes,
	required = false,
	disabled = false,
	requestUpload,
	verifyUpload,
	onUploaded
}: Props = $props();

let uploading = $state(false);
let errorMessage = $state('');
let uploaded = $state.raw<{ fileId: string; fileName: string } | null>(null);
let upload: AbortController | undefined;
/** The value of the file input. `Input` binds it, so clear the choice here: Svelte throws if the element was cleared. */
let chosen = $state('');

/** Forgets the last file. The form must never send its ID with a newer choice or for the next record. */
function clear() {
	upload?.abort();
	uploading = false;
	errorMessage = '';
	uploaded = null;
}

/** A reset does not change a hidden input, and `use:enhance` resets the form after every success. */
function clearOnReset(input: HTMLInputElement) {
	const { form } = input;
	form?.addEventListener('reset', clear);
	return () => {
		form?.removeEventListener('reset', clear);
		upload?.abort();
	};
}

/** Keeps the browser from sending the form. This does not work on a disabled input. */
function blockSubmitWhileUploading(input: HTMLInputElement) {
	input.setCustomValidity(uploading ? m.file_field_uploading() : '');
}

function formatSize(bytes: number): string {
	const kilobytes = bytes / 1024;
	const [value, unit] = kilobytes < 1024 ? [kilobytes, 'kilobyte'] : [kilobytes / 1024, 'megabyte'];
	return new Intl.NumberFormat(getLocale(), {
		style: 'unit',
		unit,
		maximumFractionDigits: 1
	}).format(value);
}

async function handleChange(event: Event & { currentTarget: HTMLInputElement }) {
	const input = event.currentTarget;
	clear();
	const file = input.files?.[0];
	if (!file) return;

	if (maxBytes !== undefined && file.size > maxBytes) {
		errorMessage = m.file_err_too_large_max({ max: formatSize(maxBytes) });
		chosen = '';
		return;
	}

	upload = new AbortController();
	const { signal } = upload;
	uploading = true;
	try {
		const sha256Base64 = await computeSha256Base64(file);
		signal.throwIfAborted();
		const link = await requestUpload({
			purpose,
			contentType: file.type || 'application/octet-stream',
			sizeBytes: file.size,
			sha256Base64,
			originalFilename: file.name
		});
		await uploadFileDirect(link.uploadUrl, link.requiredHeaders, file, signal);
		const { downloadUrl } = await verifyUpload(link.fileId, purpose);
		signal.throwIfAborted();
		uploaded = { fileId: link.fileId, fileName: file.name };
		onUploaded?.({ fileId: link.fileId, downloadUrl });
	} catch (err) {
		// A newer choice or a reset owns the field now.
		if (signal.aborted) return;
		if (err instanceof UploadRefusedError) {
			errorMessage = err.message;
		} else {
			console.error('[files] upload failed:', err);
			errorMessage = m.file_err_failed();
		}
		chosen = '';
	} finally {
		if (!signal.aborted) uploading = false;
	}
}
</script>

<div>
	<input type="hidden" {name} value={uploaded?.fileId ?? ''} {@attach clearOnReset}>
	<Input
		{id}
		type="file"
		bind:value={chosen}
		{accept}
		{required}
		{disabled}
		onchange={handleChange}
		aria-invalid={errorMessage ? 'true' : undefined}
		aria-describedby={errorMessage ? `${id}-error` : undefined}
		{@attach blockSubmitWhileUploading}
	/>
	<div class="text-xs text-muted-foreground" aria-live="polite">
		{#if uploading}
			<p class="mt-2 flex items-center gap-2">
				<Spinner class="size-3" />
				{m.file_field_uploading()}
			</p>
		{:else if uploaded}
			<p class="mt-2 break-all">{m.file_field_uploaded({ name: uploaded.fileName })}</p>
		{/if}
	</div>
	{#if errorMessage}
		<p id="{id}-error" class="mt-2 text-xs text-destructive" role="alert">{errorMessage}</p>
	{/if}
</div>
