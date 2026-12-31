import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it, vi } from 'vitest';

vi.mock('$app/env/private', () => ({}));

import { ErrorReasonSchema } from '#lib/gen/common/v1/error_pb.js';
import type { ServerConfig } from '#lib/server/env.js';
import { ApiUnavailableError, createApiClients } from '#lib/server/standard/api-client.js';
import {
	createApiFileUpload,
	fileRefusalMessage,
	getApiFileUrl,
	verifyApiFileUpload
} from '#lib/server/standard/files.js';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const FILE_ID = '22222222-2222-4222-8222-222222222222';

/** Clients whose API gives `answer`, and the last request that they sent. */
function apiThatAnswers(answer: () => Response) {
	const sent: { url?: string; body?: unknown } = {};
	const config = {
		apiConfigured: true,
		apiBaseUrl: 'http://api.test',
		apiAudience: '',
		internalApiJwtSecret: 'x'.repeat(32)
	} as ServerConfig;
	const clients = createApiClients(
		{ id: 'user-1', email: 'user@example.com', name: 'User', emailVerified: true },
		TENANT_ID,
		config,
		{
			fetch: (async (url: string, init: RequestInit) => {
				sent.url = String(url);
				sent.body = JSON.parse(new TextDecoder().decode(init.body as Uint8Array));
				return answer();
			}) as unknown as typeof fetch
		}
	);
	return { api: { ...clients, tenantId: TENANT_ID }, sent };
}

function refusal(reason: string): ConnectError {
	return new ConnectError('refused', Code.InvalidArgument, undefined, [
		{ desc: ErrorReasonSchema, value: create(ErrorReasonSchema, { reason }) }
	]);
}

describe('files module BFF helpers', () => {
	it('requests an upload for the tenant of the clients', async () => {
		const { api, sent } = apiThatAnswers(() =>
			Response.json({
				fileId: FILE_ID,
				uploadUrl: 'http://127.0.0.1:7070/app-files-local/x',
				requiredHeaders: [{ name: 'if-none-match', value: '*' }],
				expiresAt: '2026-12-31T00:05:00Z'
			})
		);
		const link = await createApiFileUpload(api, {
			purpose: 'avatar',
			contentType: 'image/png',
			sizeBytes: 10,
			sha256Base64: 'abc',
			originalFilename: 'photo.png'
		});
		expect(sent.url).toBe('http://api.test/files.v1.FileService/CreateUpload');
		expect(sent.body).toMatchObject({
			tenantId: TENANT_ID,
			purpose: 'avatar',
			sizeBytes: '10',
			originalFilename: 'photo.png'
		});
		expect(link).toEqual({
			fileId: FILE_ID,
			uploadUrl: 'http://127.0.0.1:7070/app-files-local/x',
			requiredHeaders: [{ name: 'if-none-match', value: '*' }],
			expiresAt: '2026-12-31T00:05:00.000Z'
		});
	});

	it('reports an outage as ApiUnavailableError, without a message about the file', async () => {
		const { api } = apiThatAnswers(() =>
			Response.json({ code: 'unavailable', message: 'down' }, { status: 503 })
		);
		const err = await verifyApiFileUpload(api, FILE_ID, 'avatar').catch((cause) => cause);
		expect(err).toBeInstanceOf(ApiUnavailableError);
		expect(fileRefusalMessage(err)).toBeUndefined();
	});

	it('turns the reasons that a user can act on into messages', () => {
		const messages = [
			'file_wrong_type',
			'file_too_large',
			'file_type_mismatch',
			'file_missing'
		].map((reason) => fileRefusalMessage(refusal(reason)));
		expect(messages.every(Boolean)).toBe(true);
		expect(new Set(messages).size).toBe(messages.length);
		// A purpose that the API does not know is a mistake in the code.
		expect(fileRefusalMessage(refusal('file_unknown_purpose'))).toBeUndefined();
		expect(fileRefusalMessage(new Error('boom'))).toBeUndefined();
	});

	it('forwards download and filename override options on getApiFileUrl', async () => {
		const { api, sent } = apiThatAnswers(() =>
			Response.json({
				file: {
					id: FILE_ID,
					tenantId: TENANT_ID,
					purpose: 'attachment',
					contentType: 'application/pdf',
					sizeBytes: '42',
					status: 'FILE_STATUS_VERIFIED',
					originalFilename: 'stored.pdf',
					createdAt: '2026-12-31T00:00:00Z',
					verifiedAt: '2026-12-31T00:01:00Z'
				},
				downloadUrl: 'http://127.0.0.1:7070/app-files-local/x',
				expiresAt: '2026-12-31T00:06:00Z'
			})
		);
		const result = await getApiFileUrl(api, FILE_ID, {
			download: true,
			filename: 'invoice.pdf'
		});
		expect(sent.url).toBe('http://api.test/files.v1.FileService/GetFileUrl');
		expect(sent.body).toEqual({
			tenantId: TENANT_ID,
			fileId: FILE_ID,
			download: true,
			filename: 'invoice.pdf'
		});
		expect(result.file.originalFilename).toBe('stored.pdf');
	});
});
