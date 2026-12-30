<script lang="ts">
import {
	computeSha256Base64,
	type UploadHeaderEntry,
	uploadFileDirect
} from '#lib/files/upload.js';

interface UploadLink {
	fileId: string;
	uploadUrl: string;
	requiredHeaders: UploadHeaderEntry[];
}

interface Props {
	id?: string;
	name?: string;
	purpose: string;
	accept?: string;
	maxBytes?: number;
	disabled?: boolean;
	requestUpload: (input: {
		purpose: string;
		contentType: string;
		sizeBytes: number;
		sha256Base64: string;
	}) => Promise<UploadLink>;
	verifyUpload: (fileId: string, expectedPurpose: string) => Promise<{ downloadUrl: string }>;
	onUploaded?: (result: { fileId: string; downloadUrl: string }) => void;
}

let {
	id = 'file-upload',
	name = 'fileId',
	purpose,
	accept = 'image/png,image/jpeg,image/webp',
	maxBytes,
	disabled = false,
	requestUpload,
	verifyUpload,
	onUploaded
}: Props = $props();

let uploading = $state(false);
let errorMessage = $state('');
let uploadedFileId = $state('');
let uploadedFileName = $state('');

async function handleChange(event: Event) {
	const input = event.currentTarget as HTMLInputElement;
	const file = input.files?.[0];
	errorMessage = '';
	if (!file) return;

	if (maxBytes !== undefined && file.size > maxBytes) {
		errorMessage = `File exceeds maximum size of ${Math.round(maxBytes / (1024 * 1024))} MB.`;
		input.value = '';
		return;
	}

	uploading = true;
	try {
		const sha256Base64 = await computeSha256Base64(file);
		const link = await requestUpload({
			purpose,
			contentType: file.type || 'application/octet-stream',
			sizeBytes: file.size,
			sha256Base64
		});
		await uploadFileDirect(link.uploadUrl, link.requiredHeaders, file);
		const verified = await verifyUpload(link.fileId, purpose);
		uploadedFileId = link.fileId;
		uploadedFileName = file.name;
		onUploaded?.({ fileId: link.fileId, downloadUrl: verified.downloadUrl });
	} catch (err) {
		errorMessage = err instanceof Error ? err.message : 'Upload failed. Please try again.';
		uploadedFileId = '';
		uploadedFileName = '';
	} finally {
		uploading = false;
	}
}
</script>

<div class="space-y-2">
	<input type="hidden" {name} value={uploadedFileId}>
	<input
		{id}
		type="file"
		{accept}
		disabled={disabled || uploading}
		onchange={handleChange}
		class="block w-full text-sm file:mr-3 file:rounded-md file:border file:border-input file:bg-background file:px-3 file:py-1.5 file:text-sm file:font-medium hover:file:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
	>
	{#if uploading}
		<p class="text-xs text-muted-foreground">Uploading…</p>
	{:else if uploadedFileName}
		<p class="text-xs text-muted-foreground">Uploaded: {uploadedFileName}</p>
	{/if}
	{#if errorMessage}
		<p class="text-xs text-destructive" role="alert">{errorMessage}</p>
	{/if}
</div>
