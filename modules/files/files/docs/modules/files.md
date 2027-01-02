# Optional Module: `files` (AWS Standard)

Direct-to-S3 immutable file uploads for the **AWS Standard** variant, keeping large uploads out of the web server and WAF body-size limits while enforcing strict tenant isolation.

## When to Use This Module (and When PostgreSQL Is Enough)

- **Use `files`** for user-uploaded images, avatars, PDFs, or attachments that exceed request body limits (e.g., AWS WAF 16 KB default) or should be served directly via short-lived presigned links.
- **Keep data in PostgreSQL** for small structured text/metadata where transactional querying is needed.

## Lowest Monthly Cost (Tokyo `ap-northeast-1`)

- **`$0` fixed** beyond your existing AWS Standard deployment.
- Usage-based: **`~$0.025/GB-month`** (S3 Standard) + request fees + egress.
- Reuses the VPC's existing free S3 Gateway Endpoint (zero Interface Endpoint hourly fee).

## How It Works

1. **Request an upload link (`files.v1.FileService/CreateUpload`):** Validates the purpose policy (`avatar`, `attachment` by default), content type, size, Base64 SHA-256 checksum, and file name; inserts a `pending` row in `app.files`; and returns a 5-minute presigned `PUT` URL that requires `content-type`, `if-none-match: *`, and `x-amz-checksum-sha256`.
2. **Direct browser upload:** `uploadFileDirect()` sends the bytes straight to S3 (or local `versity/versitygw`), so neither the web app nor WAF inspects the file body.
3. **Verify (`files.v1.FileService/VerifyUpload`):** Reads `bytes=0-31` from S3, confirms that the total size and the magic bytes match the declared media type, marks the row `verified`, and returns a 5-minute presigned `GET` URL.
4. **Attach:** Your domain row stores the file ID ([below](#storing-a-file-id-in-a-domain-table)).
5. **Display (`files.v1.FileService/GetFileUrl`):** Returns a 5-minute presigned `GET` URL for a verified file of the caller's tenant. With `download`, the browser [saves the file](#file-names-and-download-links) instead of showing it.

## Storing a File ID in a Domain Table

Refer to the file with a composite foreign key, and index its columns. The garbage collection looks for a row that refers to a file, and scans the whole table without the index:

```sql
ALTER TABLE app.projects
  ADD COLUMN cover_file_id uuid,
  ADD FOREIGN KEY (tenant_id, cover_file_id) REFERENCES app.files(tenant_id, id);
CREATE INDEX ON app.projects (tenant_id, cover_file_id);
```

The foreign key alone also accepts a file that never arrived, and one that was uploaded for another purpose. Check the ID in the transaction that stores it:

```rust
let mut tx = db::begin_tenant_tx(&state.pool, tenant.id).await?;
files::require_verified_file(&mut tx, tenant.id, cover_file_id, "avatar").await?;
// Insert or update the domain row here.
tx.commit().await?;
```

**`GetFileUrl` gives every member of the tenant a link to any verified file whose ID they know.** If a domain shows a record only to some members, do not call it from a page for such a file: check the permission on the record in an RPC of the domain, and call `state.files` (`FileStore::presign_download`) there.

## Uploading from a Form

`FileField` writes the ID of the verified file into a hidden input. The browser does not send the form while an upload is running, and a new choice or a reset of the form clears the ID. The two callbacks call form actions of the page:

```ts
// +page.server.ts
import { fail, type RequestEvent } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import {
	createApiFileUpload,
	fileRefusalMessage,
	verifyApiFileUpload
} from '#lib/server/standard/files.js';
import { type ApiClients, tenantClients } from '#lib/server/tenant-clients.js';
import type { Actions } from './$types';

const PURPOSE = 'avatar';

async function fileAction<T>(
	event: RequestEvent,
	operation: string,
	call: (api: ApiClients, form: FormData) => Promise<T>
) {
	const form = await event.request.formData();
	const api = await tenantClients(event, form.get('tenantId'));
	if (!api) return fail(409, { message: m.tenant_err_active_changed() });
	try {
		return await call(api, form);
	} catch (err) {
		const message = fileRefusalMessage(err);
		if (message) return fail(400, { message });
		console.error(`[files] ${operation} failed (tenant ${api.tenantId}):`, err);
		return fail(503, { message: m.file_err_failed() });
	}
}

export const actions: Actions = {
	createUpload: (event) =>
		fileAction(event, 'createUpload', (api, form) =>
			createApiFileUpload(api, {
				purpose: PURPOSE,
				contentType: String(form.get('contentType')),
				sizeBytes: Number(form.get('sizeBytes')),
				sha256Base64: String(form.get('sha256Base64')),
				originalFilename: String(form.get('originalFilename') ?? '')
			})
		),
	verifyUpload: (event) =>
		fileAction(event, 'verifyUpload', (api, form) =>
			verifyApiFileUpload(api, String(form.get('fileId')), PURPOSE)
		),
	save: (event) =>
		fileAction(event, 'save', async (_api, form) => {
			const coverFileId = String(form.get('coverFileId'));
			// Call the RPC of the domain here. It checks the ID with `require_verified_file`.
			return { coverFileId };
		})
};
```

```svelte
<!-- +page.svelte -->
<script lang="ts">
import FileField from '#lib/components/file-field.svelte';
import { Button } from '#lib/components/ui/button/index.js';
import { Label } from '#lib/components/ui/label/index.js';
import { type UploadHeaderEntry, UploadRefusedError } from '#lib/files/upload.js';
import { m } from '#lib/paraglide/messages.js';
import { deserialize, enhance } from '$app/forms';
import type { PageProps } from './$types';

let { data }: PageProps = $props();

const tenantId = $derived(data.activeTenant?.id ?? '');

async function callAction<T>(action: string, fields: Record<string, string>): Promise<T> {
	const body = new FormData();
	for (const [name, value] of Object.entries({ tenantId, ...fields })) body.set(name, value);
	const response = await fetch(`?/${action}`, { method: 'POST', body });
	const result = deserialize(await response.text());
	if (result.type === 'success') return result.data as T;
	if (result.type === 'failure') throw new UploadRefusedError(String(result.data?.message));
	throw new Error(`The action ${action} returned "${result.type}".`);
}
</script>

<form method="POST" action="?/save" use:enhance>
	<input type="hidden" name="tenantId" value={tenantId}>
	<Label for="cover">{m.project_cover_label()}</Label>
	<FileField
		id="cover"
		name="coverFileId"
		purpose="avatar"
		maxBytes={5 * 1024 * 1024}
		required
		requestUpload={({ contentType, sizeBytes, sha256Base64, originalFilename = '' }) =>
			callAction<{ fileId: string; uploadUrl: string; requiredHeaders: UploadHeaderEntry[] }>(
				'createUpload',
				{ contentType, sizeBytes: String(sizeBytes), sha256Base64, originalFilename }
			)}
		verifyUpload={(fileId) => callAction<{ downloadUrl: string }>('verifyUpload', { fileId })}
	/>
	<Button type="submit">{m.project_save()}</Button>
</form>
```

`m.project_cover_label()` and `m.project_save()` stand for messages of your own. Leave out `required` when the record can do without a file; the hidden input is then empty.

The API attaches a `common.v1.ErrorReason` to a refusal. `fileRefusalMessage()` turns the ones that a user can act on into a localized message:

| Reason | Meaning |
| :--- | :--- |
| `file_wrong_type`, `file_too_large` | The policy of the purpose does not allow the file. |
| `file_type_mismatch` | The first bytes do not belong to the declared content type. |
| `file_missing` | The object did not arrive, or no verified file has this ID and purpose. |
| `file_unknown_purpose` | No policy has this name, or its files are `api_only`. This is a mistake in the code, so it has no message. |

## Adding a Purpose or a Content Type

Register the policy in `FilePolicyRegistry::with_defaults` (`apps/api/src/files/mod.rs`). `matches_magic_bytes` in the same file knows PNG, JPEG, WebP, GIF, PDF, ZIP, and Office Open XML files. Any other type that a policy allows passes with only its size and checksum verified, so add its signature there if it has one.

Set `api_only: true` in the policy of a purpose whose files only the API makes, such as reports. `CreateUpload` then refuses the purpose with `file_unknown_purpose`. Without it, every member can upload a file for the purpose, and `require_verified_file` accepts the upload like a file that the API made.

## File Names and Download Links

`FileField` passes the name of the picked file to `requestUpload`, and the form action [above](#uploading-from-a-form) sends it to `CreateUpload`. The API removes directories and control characters, and stores the rest in `app.files.original_filename` (at most 255 characters).

- **Show the file (default):** `GetFileUrl` and `FileStore::presign_download` return a link without `Content-Disposition`.
- **Save the file:** Pass `download: true` to `GetFileUrl` (`getApiFileUrl(api, fileId, { download: true })`), or call `FileStore::presign_attachment_download` in an RPC of the domain. The browser saves the file under its stored name, or under the `filename` that you pass. The link carries `attachment; filename="<ascii>"; filename*=UTF-8''<utf-8>`.

`GetFileUrl` takes one RPC and one transaction for each file. For a list, join `app.files` for the name in the query of the domain, and sign a link for each row. `sign_download` asks neither PostgreSQL nor S3, and it checks nothing, so pass only IDs that you have just read from rows of the tenant:

```rust
let store = state
    .files
    .as_deref()
    .ok_or_else(|| ConnectError::unavailable("file storage is not configured"))?;
for row in &rows {
    let (cover_url, _) = store.sign_download(tenant.id, row.cover_file_id, None).await?;
    // Pass `Some(&row.cover_name)` instead of `None` for a link that saves the file.
}
```

## Files That the API Makes or Reads

`FileStore::put_bytes` stores content that the API made, such as a report or an export, and `FileStore::read_bytes` returns the content of a verified file, for example of a CSV import. Both hold it in memory, so keep them for small files. Call them outside a database transaction, because they wait for S3, and check the new ID like that of an upload. The example needs a [policy](#adding-a-purpose-or-a-content-type) for `report` that has `api_only: true` and allows `text/csv`:

```rust
// `store` as in the example above.
let report = store
    .put_bytes(files::PutFileInput {
        tenant_id: tenant.id,
        user_id: claims.sub.clone(),
        purpose: "report".to_string(),
        content_type: "text/csv".to_string(),
        original_filename: Some("report.csv".to_string()),
        bytes: csv.into_bytes(),
    })
    .await?;
let mut tx = db::begin_tenant_tx(&state.pool, tenant.id).await?;
files::require_verified_file(&mut tx, tenant.id, report.id, "report").await?;
// Insert or update the domain row here.
tx.commit().await?;

let (record, content) = store.read_bytes(tenant.id, import_file_id, 5 * 1024 * 1024).await?;
```

- `put_bytes` checks the content type, the size, and the first bytes against the policy of the purpose, like an upload.
- If the domain transaction fails after `put_bytes`, or S3 does not answer, the [garbage collection](#daily-garbage-collection) removes what is left.
- `read_bytes` refuses a file over the given limit before it reads the content, and compares the content with the stored SHA-256.

## Testing a Domain That Stores Files

The module installs helpers for the tests of your own domains. In a test of the API, `store_file` replaces the upload, and `open_link` opens a link of a response like a browser:

```rust
// apps/api/tests/projects_integration.rs, or a test of a domain crate
use api_test_support::files::{open_link, request_upload, store_file, VALID_PNG};
use api_test_support::{error_reason, TestApp, TestUser};

let cover = store_file(&app, tenant_id, &alice, "avatar", "image/png", "cover.png", VALID_PNG).await;
let project = json!({ "tenantId": tenant_id, "coverFileId": cover });
let (status, body) = app.call("/project.v1.ProjectService/CreateProject", &alice, project).await;
assert_eq!(status, StatusCode::OK, "{body}");
let (content, _) = open_link(body["project"]["coverUrl"].as_str().unwrap()).await;
assert_eq!(content, VALID_PNG);

// What the policy of the purpose refuses, without a file of that size.
let too_large = 5 * 1024 * 1024 + 1;
let (_, body) = request_upload(&app, tenant_id, &alice, "avatar", "image/png", too_large).await;
assert_eq!(error_reason(&body).as_deref(), Some("file_too_large"));
```

In an E2E spec, `pickFile` returns when the file is uploaded and the form can be sent:

```ts
// apps/web/e2e/projects.spec.ts
import { expectPicture, PICTURE, pickFile, stopFiles } from './files';

await pickFile(page.getByLabel('Cover'));
await page.getByRole('button', { name: 'Save' }).click();
await expectPicture(page.getByRole('img', { name: 'Cover' }));

// `FileField` refuses a file over `maxBytes` before it uploads anything.
const buffer = Buffer.alloc(5 * 1024 * 1024 + 1);
await page.getByLabel('Cover').setInputFiles({ ...PICTURE, buffer });
await expect(page.getByRole('alert')).toHaveText('The file must be 5 MB or smaller.');

// S3 does not answer.
await stopFiles(page);
```

## Security & Isolation Guarantees

- **Single key generator:** `files::object_key(tenant_id, file_id)` always generates `files/<tenant_id>/<file_id>`. An upload link cannot replace an object (`If-None-Match: *`).
- **Tenant RLS:** `app.files` enables `FORCE ROW LEVEL SECURITY` with primary key `(tenant_id, id)`.
- **Minimal IAM (`FilesBucket.grantApiAccess`):** Grants `s3:ListBucket` on the bucket ARN (so S3 returns `NoSuchKey` rather than `AccessDenied` for missing uploads) and `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` scoped to `files/*`.
- **Backup-aligned versioning:** S3 versioning is enabled, and noncurrent versions expire after `max(aurora.backupRetentionDays, 1)` days, so the files of a restored database can be [brought back](#operating).
- **CSP:** `FILES_BUCKET_ORIGIN` is validated (HTTPS or loopback HTTP only) and added to both `img-src` and `connect-src`.

## Daily Garbage Collection

A background task deletes the files that no row refers to and that are older than `FILES_GC_MIN_AGE_SECS` (default `86400`, at least `600`). It runs 10 minutes after the API starts and then every `FILES_GC_INTERVAL_SECS` (default `86400`, `0` turns it off).

- **Which files are in use** comes from the foreign keys in `pg_constraint`, so a new domain column needs no change here. This also holds for `ON DELETE CASCADE` and `ON DELETE SET NULL`: a file in use is never deleted.
- **What it cannot see:** An ID that is stored without a foreign key does not count as use. If the API role cannot see all rows of a domain table inside the tenant (no `SELECT`, or a stricter row-level policy), leave out the `ON DELETE` action: PostgreSQL then refuses to delete a file in use.
- A pass walks through all tenants. `app.list_gc_candidate_file_tenants` (`SECURITY DEFINER`) returns only tenant IDs; everything else runs in a tenant-scoped RLS transaction.
- The row is locked, the S3 object is deleted, and then the row. If S3 does not answer, the row stays for the next pass.

## Local Development (`versity/versitygw:v1.12.0`)

```sh
docker compose up -d --wait
```

On Windows with `wslc`, run the `wslc run` command printed in root `compose.yaml`.

The values in `apps/api/.env.example` and `apps/web/.env.example` work as they are: copy the lines of the module into your `.env` files. The API creates the local bucket when it starts. If port `7070` is in use, set `S3_PORT` in the shell or in the root `.env`, and change the port in `FILES_S3_ENDPOINT` (`apps/api/.env`) and `FILES_BUCKET_ORIGIN` (`apps/web/.env`), too.

`FILES_S3_ACCESS_KEY_ID` and `FILES_S3_SECRET_ACCESS_KEY` are for the local server only. On AWS they are unset, and the API uses its ECS task role.

## Operating

- **Deleting a tenant:** `app.files` has no `ON DELETE CASCADE`, so PostgreSQL refuses to delete a tenant that still has files. As the `migrator` role, delete the domain rows that refer to files, then the files, then the tenant, in one transaction. After 5 minutes, when the last upload link has expired, delete the objects:
  ```sh
  aws s3 rm "s3://<files-bucket>/files/<tenant_id>/" --recursive
  ```
- **After restoring the database to an earlier time:** Files that were deleted since then have their row back, but a delete marker hides the object. List the markers, and delete those whose key belongs to a row in `app.files`; the object is then visible again:
  ```sh
  aws s3api list-object-versions --bucket <files-bucket> --prefix files/ \
    --query 'DeleteMarkers[?IsLatest].[Key,VersionId]' --output text
  aws s3api delete-object --bucket <files-bucket> --key <key> --version-id <version_id>
  ```
- **Before `cdk destroy` of a `dev` environment:** Empty the files bucket, including its older versions (**Empty** in the S3 console). CloudFormation cannot delete a bucket that still has objects.

## Post-Install Commands

```sh
(cd apps/api && cargo check && cargo about generate --locked --fail --manifest-path server/Cargo.toml -o THIRD_PARTY_LICENSES.txt about.hbs)
(cd apps/web && bun install)
PATH="$PWD/apps/web/node_modules/.bin:$PATH" bunx @bufbuild/buf generate
(cd infra && bun install && bun run lint && bun run check && bun run test)
```

The module adds a migration. Apply it to the local database from `apps/api/`; the deploy workflow runs it before it rolls out the new version:

```sh
DATABASE_URL="postgres://migrator:local-dev-migrator-password@127.0.0.1:5432/app" cargo run -- --migrate-only
```

## Running Tests

```sh
# From apps/api/ with the local postgres-test (PostgreSQL 18) and versitygw running
cargo test --test files_integration
```

## Notes for Live AWS Verification

`versitygw` does not enforce IAM policies or S3 bucket CORS the same way as AWS IAM. Before going live, verify on a real AWS `dev` stack:
- Browser presigned `PUT` CORS preflight (`content-type`, `if-none-match`, `x-amz-checksum-sha256`).
- `VerifyUpload` on an un-uploaded `file_id` returns `NotFound` (`file_missing`), confirming `s3:ListBucket` permission.
