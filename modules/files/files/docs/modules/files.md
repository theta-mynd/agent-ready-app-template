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

1. **Request upload link (`files.v1.FileService/CreateUpload`):** Validates purpose policy (`avatar`, `attachment` by default), content type, max size, and Base64 SHA-256 checksum; inserts a `pending` row in `app.files`; and returns a 5-minute presigned `PUT` URL requiring `content-type`, `if-none-match: *`, and `x-amz-checksum-sha256`.
2. **Direct browser upload:** `uploadFileDirect()` sends the bytes straight to S3 (or local `versity/versitygw`) so neither the web app nor WAF inspects the file body.
3. **Verify & attach (`files.v1.FileService/VerifyUpload`):** Reads `bytes=0-31` from S3, confirms total size and magic bytes match the declared media type, marks `status = 'verified'`, and returns a 5-minute presigned `GET` URL. Your domain table stores the returned `file_id` with a composite FK:
   ```sql
   FOREIGN KEY (tenant_id, cover_file_id) REFERENCES app.files(tenant_id, id)
   ```
4. **Short-lived display (`files.v1.FileService/GetFileUrl`):** Returns a 5-minute presigned `GET` URL for verified files inside the caller's tenant.

## Security & Isolation Guarantees

- **Single key generator:** `files::object_key(tenant_id, file_id)` always generates `files/<tenant_id>/<file_id>`. Objects are immutable (`If-None-Match: *`).
- **Tenant RLS:** `app.files` enables `FORCE ROW LEVEL SECURITY` with primary key `(tenant_id, id)`.
- **Minimal IAM (`FilesBucket.grantApiAccess`):** Grants `s3:ListBucket` on the bucket ARN (so S3 returns `NoSuchKey` rather than `AccessDenied` for missing uploads) and `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` scoped to `files/*`.
- **Backup-aligned versioning:** S3 versioning is enabled, and noncurrent versions expire after `max(aurora.backupRetentionDays, 1)` days so a restored database still finds its files.
- **CSP:** `FILES_BUCKET_ORIGIN` is validated (HTTPS or loopback HTTP only) and added to both `img-src` and `connect-src`.

## FK-Driven Daily Garbage Collection

A background task runs daily (`FILES_GC_INTERVAL_SECS`, default `86400`, `0` to disable) and scans unreferenced rows older than `FILES_GC_MIN_AGE_SECS` (default `86400`):

- Discovers candidate tenant IDs via the minimal `SECURITY DEFINER` function `app.list_gc_candidate_file_tenants(p_older_than, p_limit)` (returns only `tenant_id`).
- Attempts `DELETE FROM app.files` inside a tenant-scoped RLS transaction with `FOR UPDATE SKIP LOCKED` and a `SAVEPOINT`:
  - `SQLSTATE 23503` (still referenced by a domain FK): rolls back and leaves both DB row and S3 object intact.
  - Delete succeeds: deletes the S3 object first; only commits the DB delete if S3 deletion succeeds (or returns missing).

## Local Development (`versity/versitygw:v1.12.0`)

```sh
docker compose up -d --wait
```

On Windows with `wslc`, run the `wslc run` command printed in root `compose.yaml`.

## Post-Install Commands

```sh
cd apps/api && cargo check && cargo about generate --locked --fail -o THIRD_PARTY_LICENSES.txt about.hbs
cd apps/web && bun install
PATH="$PWD/apps/web/node_modules/.bin:$PATH" bunx @bufbuild/buf generate
cd infra && bun install && bun run lint && bun run check && bun run test
```

## Notes for Live AWS Verification

`versitygw` does not enforce IAM policies or S3 bucket CORS the same way as AWS IAM. Before going live, verify on a real AWS `dev` stack:
- Browser presigned `PUT` CORS preflight (`content-type`, `if-none-match`, `x-amz-checksum-sha256`).
- `VerifyUpload` on an un-uploaded `file_id` returns `NotFound` (`file_missing`), confirming `s3:ListBucket` permission.
