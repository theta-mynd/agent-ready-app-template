import { type Timestamp, timestampDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import {
	type FileMetadata as ProtoFileMetadata,
	FileStatus as ProtoFileStatus
} from '#lib/gen/files/v1/files_pb.js';
import { getServerConfig, type ServerConfig } from '../env.js';
import {
	API_TIMEOUT_ERROR_MESSAGE,
	API_UNAVAILABLE_ERROR_MESSAGE,
	type ApiCaller,
	type ApiCallOptions,
	ApiUnavailableError,
	createApiClients,
	resolveRemainingTimeoutMs
} from './api-client.js';

export type FileStatusName = 'unspecified' | 'pending' | 'verified';

export interface FileMetadataSummary {
	id: string;
	tenantId: string;
	purpose: string;
	contentType: string;
	sizeBytes: number;
	status: FileStatusName;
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

function buildCallOptions(timeoutMs: number, options?: ApiCallOptions) {
	return {
		timeoutMs,
		...(options?.signal ? { signal: options.signal } : {})
	};
}

export async function createApiFileUpload(
	caller: ApiCaller,
	tenantId: string,
	input: { purpose: string; contentType: string; sizeBytes: number; sha256Base64: string },
	config: ServerConfig = getServerConfig(),
	options?: ApiCallOptions
): Promise<{
	fileId: string;
	uploadUrl: string;
	requiredHeaders: Array<{ name: string; value: string }>;
	expiresAt: string;
}> {
	const timeoutMs = resolveRemainingTimeoutMs(options);
	const { files } = createApiClients(caller, tenantId, config, {
		timeoutMs,
		fetch: options?.fetch
	});
	const response = await runCall(() =>
		files.createUpload(
			{
				tenantId,
				purpose: input.purpose,
				contentType: input.contentType,
				sizeBytes: BigInt(input.sizeBytes),
				sha256Base64: input.sha256Base64
			},
			buildCallOptions(timeoutMs, options)
		)
	);
	return {
		fileId: response.fileId,
		uploadUrl: response.uploadUrl,
		requiredHeaders: response.requiredHeaders.map((h) => ({ name: h.name, value: h.value })),
		expiresAt: formatTimestamp(response.expiresAt)
	};
}

export async function verifyApiFileUpload(
	caller: ApiCaller,
	tenantId: string,
	fileId: string,
	expectedPurpose = '',
	config: ServerConfig = getServerConfig(),
	options?: ApiCallOptions
): Promise<{ file: FileMetadataSummary; downloadUrl: string; downloadUrlExpiresAt: string }> {
	const timeoutMs = resolveRemainingTimeoutMs(options);
	const { files } = createApiClients(caller, tenantId, config, {
		timeoutMs,
		fetch: options?.fetch
	});
	const response = await runCall(() =>
		files.verifyUpload({ tenantId, fileId, expectedPurpose }, buildCallOptions(timeoutMs, options))
	);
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
	caller: ApiCaller,
	tenantId: string,
	fileId: string,
	config: ServerConfig = getServerConfig(),
	options?: ApiCallOptions
): Promise<{ file: FileMetadataSummary; downloadUrl: string; expiresAt: string }> {
	const timeoutMs = resolveRemainingTimeoutMs(options);
	const { files } = createApiClients(caller, tenantId, config, {
		timeoutMs,
		fetch: options?.fetch
	});
	const response = await runCall(() =>
		files.getFileUrl({ tenantId, fileId }, buildCallOptions(timeoutMs, options))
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
