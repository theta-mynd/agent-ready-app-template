export interface UploadHeaderEntry {
	name: string;
	value: string;
}

/** Computes a standard Base64-encoded SHA-256 checksum for S3 `x-amz-checksum-sha256`. */
export async function computeSha256Base64(file: Blob): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
	const bytes = new Uint8Array(digest);
	let binary = '';
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary);
}

/** Uploads bytes straight to Amazon S3 (or local versitygw) using a presigned PUT URL. */
export async function uploadFileDirect(
	uploadUrl: string,
	requiredHeaders: UploadHeaderEntry[],
	file: Blob
): Promise<void> {
	const headers = new Headers();
	for (const entry of requiredHeaders) {
		headers.set(entry.name, entry.value);
	}
	const response = await fetch(uploadUrl, {
		method: 'PUT',
		headers,
		body: file
	});
	if (!response.ok) {
		throw new Error(`Direct upload failed with HTTP ${response.status}`);
	}
}
