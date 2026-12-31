import { type Timestamp, timestampDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import {
	type FileMetadata as ProtoFileMetadata,
	FileStatus as ProtoFileStatus
} from '#lib/gen/files/v1/files_pb.js';
import { m } from '#lib/paraglide/messages.js';
import type { ApiClients } from '../tenant-clients.js';
import {
	API_TIMEOUT_ERROR_MESSAGE,
	API_UNAVAILABLE_ERROR_MESSAGE,
	ApiUnavailableError,
	findApiErrorReason
} from './api-client.js';

/** The clients of `tenantClients(event, ...)`. */
type FilesApi = Pick<ApiClients, 'files' | 'tenantId'>;

export type FileStatusName = 'unspecified' | 'pending' | 'verified';

export interface FileMetadataSummary {
	id: string;
	tenantId: string;
	purpose: string;
	contentType: string;
	sizeBytes: number;
	status: FileStatusName;
	originalFilename: string;
	createdAt: string;
	verifiedAt: string;
}

function formatTimestamp(ts: Timestamp | undefined): string {
	if (!ts) return '';
	return timestampDate(ts).toISOString();
}

function formatStatus(status: ProtoFileStatus): FileStatusName {
	switch (status) {
		case ProtoFileStatus.PENDING:
			return 'pending';
		case ProtoFileStatus.VERIFIED:
			return 'verified';
		default:
			return 'unspecified';
	}
}

function mapFile(file: ProtoFileMetadata): FileMetadataSummary {
	return {
		id: file.id,
		tenantId: file.tenantId,
		purpose: file.purpose,
		contentType: file.contentType,
		sizeBytes: Number(file.sizeBytes),
		status: formatStatus(file.status),
		originalFilename: file.originalFilename,
		createdAt: formatTimestamp(file.createdAt),
		verifiedAt: formatTimestamp(file.verifiedAt)
	};
}

async function runCall<T>(call: () => Promise<T>): Promise<T> {
	try {
		return await call();
	} catch (err) {
		if (err instanceof ConnectError) {
			if (err.code === Code.DeadlineExceeded) {
				throw new ApiUnavailableError(API_TIMEOUT_ERROR_MESSAGE, { cause: err });
			}
			if (err.code === Code.Unavailable) {
				throw new ApiUnavailableError(API_UNAVAILABLE_ERROR_MESSAGE, { cause: err });
			}
		}
		throw err;
	}
}

/**
 * The message for a file that the API refused, or `undefined` for any other error. The reasons are
 * the `ERROR_REASON_*` of `apps/api/src/files/mod.rs` that a user can do something about.
 */
export function fileRefusalMessage(err: unknown): string | undefined {
	switch (findApiErrorReason(err)) {
		case 'file_wrong_type':
			return m.file_err_wrong_type();
		case 'file_too_large':
			return m.file_err_too_large();
		case 'file_type_mismatch':
			return m.file_err_type_mismatch();
		case 'file_missing':
			return m.file_err_missing();
		default:
			return undefined;
	}
}

export async function createApiFileUpload(
	{ files, tenantId }: FilesApi,
	input: {
		purpose: string;
		contentType: string;
		sizeBytes: number;
		sha256Base64: string;
		originalFilename?: string;
	}
): Promise<{
	fileId: string;
	uploadUrl: string;
	requiredHeaders: Array<{ name: string; value: string }>;
	expiresAt: string;
}> {
	const response = await runCall(() =>
		files.createUpload({
			tenantId,
			purpose: input.purpose,
			contentType: input.contentType,
			sizeBytes: BigInt(input.sizeBytes),
			sha256Base64: input.sha256Base64,
			originalFilename: input.originalFilename ?? ''
		})
	);
	return {
		fileId: response.fileId,
		uploadUrl: response.uploadUrl,
		requiredHeaders: response.requiredHeaders.map((h) => ({ name: h.name, value: h.value })),
		expiresAt: formatTimestamp(response.expiresAt)
	};
}

export async function verifyApiFileUpload(
	{ files, tenantId }: FilesApi,
	fileId: string,
	expectedPurpose: string
): Promise<{ file: FileMetadataSummary; downloadUrl: string; downloadUrlExpiresAt: string }> {
	const response = await runCall(() => files.verifyUpload({ tenantId, fileId, expectedPurpose }));
	if (!response.file) {
		throw new ApiUnavailableError('API did not return verified file metadata.');
	}
	return {
		file: mapFile(response.file),
		downloadUrl: response.downloadUrl,
		downloadUrlExpiresAt: formatTimestamp(response.downloadUrlExpiresAt)
	};
}

export async function getApiFileUrl(
	{ files, tenantId }: FilesApi,
	fileId: string,
	options?: { download?: boolean; filename?: string }
): Promise<{ file: FileMetadataSummary; downloadUrl: string; expiresAt: string }> {
	const response = await runCall(() =>
		files.getFileUrl({
			tenantId,
			fileId,
			download: options?.download ?? false,
			filename: options?.filename ?? ''
		})
	);
	if (!response.file) {
		throw new ApiUnavailableError('API did not return file metadata.');
	}
	return {
		file: mapFile(response.file),
		downloadUrl: response.downloadUrl,
		expiresAt: formatTimestamp(response.expiresAt)
	};
}
