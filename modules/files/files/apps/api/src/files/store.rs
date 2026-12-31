use aws_config::Region;
use aws_sdk_s3::config::Credentials;
use aws_sdk_s3::error::{DisplayErrorContext, SdkError};
use aws_sdk_s3::operation::get_object::GetObjectError;
use aws_sdk_s3::presigning::PresigningConfig;
use aws_sdk_s3::primitives::ByteStream;
use aws_sdk_s3::types::{BucketLocationConstraint, CreateBucketConfiguration};
use aws_smithy_types::timeout::TimeoutConfig;
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use chrono::{DateTime, Utc};
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::connect::ConnectError;
use crate::db;

use super::{
    content_disposition_attachment, matches_magic_bytes, object_key, parse_content_range_total,
    sanitize_filename, validate_sha256_base64, FilePolicyRegistry, ERROR_REASON_MISSING,
    ERROR_REASON_TOO_LARGE, ERROR_REASON_TYPE_MISMATCH, PRESIGN_TTL, S3_OPERATION_TIMEOUT,
};

#[derive(Debug, Clone)]
pub struct FileStoreSettings {
    pub bucket: String,
    pub region: String,
    pub endpoint_url: Option<String>,
    pub public_endpoint_url: Option<String>,
    pub force_path_style: bool,
    /// Access key ID and secret of the local S3 server. `None` uses the default chain of the AWS SDK
    /// (on ECS, the task role).
    pub credentials: Option<(String, String)>,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct FileRecord {
    pub tenant_id: Uuid,
    pub id: Uuid,
    pub purpose: String,
    pub content_type: String,
    pub size_bytes: i64,
    pub sha256_base64: String,
    pub original_filename: Option<String>,
    pub uploaded_by_user_id: String,
    pub status: String,
    pub created_at: DateTime<Utc>,
    pub verified_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone)]
pub struct CreateUploadInput {
    pub tenant_id: Uuid,
    pub user_id: String,
    pub purpose: String,
    pub content_type: String,
    pub size_bytes: i64,
    pub sha256_base64: String,
    pub original_filename: Option<String>,
}

/// Input for server-side uploads written directly by `apps/api` (e.g. generated PDFs or exports).
#[derive(Debug, Clone)]
pub struct PutFileInput {
    pub tenant_id: Uuid,
    pub user_id: String,
    pub purpose: String,
    pub content_type: String,
    pub original_filename: Option<String>,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct PresignedUpload {
    pub file_id: Uuid,
    pub upload_url: String,
    pub required_headers: Vec<(String, String)>,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct VerifiedFile {
    pub record: FileRecord,
    pub download_url: String,
    pub download_url_expires_at: DateTime<Utc>,
}

#[derive(Clone)]
pub struct FileStore {
    pool: PgPool,
    bucket: String,
    region: String,
    s3: aws_sdk_s3::Client,
    presign_s3: aws_sdk_s3::Client,
    policies: FilePolicyRegistry,
}

fn build_s3_client(
    base_config: &aws_config::SdkConfig,
    endpoint_url: Option<&str>,
    force_path_style: bool,
) -> aws_sdk_s3::Client {
    let mut builder =
        aws_sdk_s3::config::Builder::from(base_config).force_path_style(force_path_style);
    if let Some(url) = endpoint_url {
        builder = builder.endpoint_url(url);
    }
    aws_sdk_s3::Client::from_conf(builder.build())
}

impl FileStore {
    pub async fn from_settings(
        pool: PgPool,
        settings: FileStoreSettings,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let http_client = aws_smithy_http_client::Builder::new()
            .tls_provider(aws_smithy_http_client::tls::Provider::Rustls(
                aws_smithy_http_client::tls::rustls_provider::CryptoMode::Ring,
            ))
            .build_https();
        let timeout_config = TimeoutConfig::builder()
            .operation_timeout(S3_OPERATION_TIMEOUT)
            .build();

        let mut loader = aws_config::defaults(aws_config::BehaviorVersion::latest())
            .region(Region::new(settings.region.clone()))
            .http_client(http_client)
            .timeout_config(timeout_config);
        if let Some((id, secret)) = settings.credentials {
            loader = loader.credentials_provider(Credentials::new(id, secret, None, None, "files"));
        }
        let shared_config = loader.load().await;

        let s3 = build_s3_client(
            &shared_config,
            settings.endpoint_url.as_deref(),
            settings.force_path_style,
        );
        let presign_endpoint = settings
            .public_endpoint_url
            .as_deref()
            .or(settings.endpoint_url.as_deref());
        let presign_s3 =
            build_s3_client(&shared_config, presign_endpoint, settings.force_path_style);

        Ok(Self {
            pool,
            bucket: settings.bucket,
            region: settings.region,
            s3,
            presign_s3,
            policies: FilePolicyRegistry::with_defaults(),
        })
    }

    pub fn with_policies(mut self, policies: FilePolicyRegistry) -> Self {
        self.policies = policies;
        self
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    pub fn bucket(&self) -> &str {
        &self.bucket
    }

    /// Creates the bucket when it is missing. Only for the local S3 server (`versitygw`); on AWS, the
    /// CDK stack creates the bucket.
    pub async fn ensure_bucket_exists(&self) -> Result<(), ConnectError> {
        match self.s3.head_bucket().bucket(&self.bucket).send().await {
            Ok(_) => Ok(()),
            Err(_) => {
                let mut req = self.s3.create_bucket().bucket(&self.bucket);
                if self.region != "us-east-1" {
                    req = req.create_bucket_configuration(
                        CreateBucketConfiguration::builder()
                            .location_constraint(BucketLocationConstraint::from(
                                self.region.as_str(),
                            ))
                            .build(),
                    );
                }
                match req.send().await {
                    Ok(_) => Ok(()),
                    Err(err) => {
                        let code = err.as_service_error().and_then(|e| e.meta().code());
                        if matches!(
                            code,
                            Some("BucketAlreadyOwnedByYou" | "BucketAlreadyExists")
                        ) {
                            Ok(())
                        } else {
                            tracing::warn!(
                                error = %DisplayErrorContext(&err),
                                bucket = %self.bucket,
                                region = %self.region,
                                "failed to create bucket"
                            );
                            Err(ConnectError::unavailable("storage temporarily unavailable"))
                        }
                    }
                }
            }
        }
    }

    pub async fn create_upload(
        &self,
        input: CreateUploadInput,
    ) -> Result<PresignedUpload, ConnectError> {
        let (purpose, content_type) =
            self.policies
                .validate(&input.purpose, &input.content_type, input.size_bytes)?;
        let sha256_base64 = validate_sha256_base64(&input.sha256_base64)?;
        let input = CreateUploadInput {
            purpose,
            content_type: content_type.clone(),
            sha256_base64: sha256_base64.clone(),
            ..input
        };
        let file_id = self.insert_pending(&input).await?;
        let key = object_key(input.tenant_id, file_id);

        let presign_cfg = PresigningConfig::expires_in(PRESIGN_TTL).map_err(|err| {
            tracing::error!(error = %err, "invalid presign TTL");
            ConnectError::internal("internal server error")
        })?;

        let presigned = self
            .presign_s3
            .put_object()
            .bucket(&self.bucket)
            .key(&key)
            .content_type(&content_type)
            .content_length(input.size_bytes)
            .checksum_sha256(&sha256_base64)
            .if_none_match("*")
            .presigned(presign_cfg)
            .await
            .map_err(|err| {
                tracing::error!(error = %DisplayErrorContext(&err), bucket = %self.bucket, "failed to presign PUT");
                ConnectError::unavailable("storage temporarily unavailable")
            })?;

        let expires_at = Utc::now() + chrono::Duration::seconds(PRESIGN_TTL.as_secs() as i64);
        Ok(PresignedUpload {
            file_id,
            upload_url: presigned.uri().to_string(),
            required_headers: vec![
                ("content-type".to_string(), content_type),
                ("if-none-match".to_string(), "*".to_string()),
                ("x-amz-checksum-sha256".to_string(), sha256_base64),
            ],
            expires_at,
        })
    }

    pub async fn verify_uploaded_file(
        &self,
        tenant_id: Uuid,
        file_id: Uuid,
        expected_purpose: Option<&str>,
    ) -> Result<VerifiedFile, ConnectError> {
        let mut record = self.load_file(tenant_id, file_id).await?;
        if let Some(expected) = expected_purpose.map(str::trim).filter(|s| !s.is_empty()) {
            if record.purpose != expected {
                return Err(ConnectError::invalid_argument(format!(
                    "file purpose '{}' does not match expected '{expected}'",
                    record.purpose
                )));
            }
        }

        if record.status != "verified" {
            let key = object_key(tenant_id, file_id);
            let output = self
                .s3
                .get_object()
                .bucket(&self.bucket)
                .key(&key)
                .range("bytes=0-31")
                .send()
                .await
                .map_err(map_get_object_error)?;

            let actual_size = output
                .content_range()
                .and_then(parse_content_range_total)
                .or_else(|| output.content_length());
            if actual_size != Some(record.size_bytes) {
                return Err(ConnectError::invalid_argument(
                    "uploaded file size does not match declared size",
                )
                .with_reason(ERROR_REASON_TYPE_MISMATCH));
            }

            let head_bytes = output.body.collect().await.map_err(|err| {
                tracing::warn!(error = %DisplayErrorContext(&err), key = %key, "failed reading uploaded file header");
                ConnectError::unavailable("storage temporarily unavailable")
            })?;
            if !matches_magic_bytes(&record.content_type, &head_bytes.into_bytes()) {
                return Err(ConnectError::invalid_argument(
                    "uploaded file bytes do not match declared content type",
                )
                .with_reason(ERROR_REASON_TYPE_MISMATCH));
            }

            record = self.mark_verified(tenant_id, file_id).await?;
        }

        let (download_url, download_url_expires_at) =
            self.sign_get_url(tenant_id, file_id, None).await?;
        Ok(VerifiedFile {
            record,
            download_url,
            download_url_expires_at,
        })
    }

    pub async fn presign_download(
        &self,
        tenant_id: Uuid,
        file_id: Uuid,
    ) -> Result<VerifiedFile, ConnectError> {
        let record = self.load_verified_file(tenant_id, file_id).await?;
        let (download_url, download_url_expires_at) =
            self.sign_get_url(tenant_id, file_id, None).await?;
        Ok(VerifiedFile {
            record,
            download_url,
            download_url_expires_at,
        })
    }

    /// Returns a 5-minute presigned `GET` URL with `Content-Disposition: attachment`, using
    /// `filename_override`, then the stored `original_filename`, or bare `attachment`.
    pub async fn presign_attachment_download(
        &self,
        tenant_id: Uuid,
        file_id: Uuid,
        filename_override: Option<&str>,
    ) -> Result<VerifiedFile, ConnectError> {
        let record = self.load_verified_file(tenant_id, file_id).await?;
        let chosen = match filename_override {
            Some(raw) => sanitize_filename(raw)?,
            None => record.original_filename.clone(),
        };
        let disposition = match chosen.as_deref() {
            Some(name) => content_disposition_attachment(name)?,
            None => "attachment".to_string(),
        };
        let (download_url, download_url_expires_at) = self
            .sign_get_url(tenant_id, file_id, Some(&disposition))
            .await?;
        Ok(VerifiedFile {
            record,
            download_url,
            download_url_expires_at,
        })
    }

    /// Stores a file that the API made, such as a report, and returns its row, already `verified`. Call
    /// it before the domain transaction, because it waits for S3, and check the ID there with
    /// [`require_verified_file`], like that of an upload. If the domain transaction fails, the garbage
    /// collection removes the file.
    ///
    /// A purpose without a policy is only for the API; the policy of any other purpose applies.
    pub async fn put_bytes(&self, input: PutFileInput) -> Result<FileRecord, ConnectError> {
        let size_bytes = i64::try_from(input.bytes.len())
            .map_err(|_| ConnectError::invalid_argument("file is too large"))?;
        let (purpose, content_type) =
            self.policies
                .validate_server_file(&input.purpose, &input.content_type, size_bytes)?;
        if !matches_magic_bytes(&content_type, &input.bytes) {
            return Err(ConnectError::invalid_argument(
                "file bytes do not match declared content type",
            )
            .with_reason(ERROR_REASON_TYPE_MISMATCH));
        }
        let row = CreateUploadInput {
            tenant_id: input.tenant_id,
            user_id: input.user_id,
            purpose,
            content_type,
            size_bytes,
            sha256_base64: sha256_base64(&input.bytes),
            original_filename: input.original_filename,
        };
        // The row comes first: without one, nothing would ever delete the object.
        let file_id = self.insert_pending(&row).await?;
        let key = object_key(row.tenant_id, file_id);

        // No `If-None-Match`, unlike an upload link: nobody else knows this new key. With it, S3 would
        // refuse the retry of the SDK after a lost answer, although the first attempt stored the file.
        self.s3
            .put_object()
            .bucket(&self.bucket)
            .key(&key)
            .content_type(&row.content_type)
            .checksum_sha256(&row.sha256_base64)
            .body(ByteStream::from(input.bytes))
            .send()
            .await
            .map_err(|err| {
                tracing::warn!(error = %DisplayErrorContext(&err), key = %key, "S3 PutObject failed");
                ConnectError::unavailable("storage temporarily unavailable")
            })?;
        self.mark_verified(row.tenant_id, file_id).await
    }

    /// Reads a verified file into memory. A file over `max_bytes` is refused before it is read.
    pub async fn read_bytes(
        &self,
        tenant_id: Uuid,
        file_id: Uuid,
        max_bytes: usize,
    ) -> Result<(FileRecord, Vec<u8>), ConnectError> {
        let record = self.load_verified_file(tenant_id, file_id).await?;
        if usize::try_from(record.size_bytes).map_or(true, |size| size > max_bytes) {
            return Err(ConnectError::invalid_argument(format!(
                "file size {} exceeds read limit of {max_bytes} bytes",
                record.size_bytes
            ))
            .with_reason(ERROR_REASON_TOO_LARGE));
        }

        let key = object_key(tenant_id, file_id);
        let output = self
            .s3
            .get_object()
            .bucket(&self.bucket)
            .key(&key)
            .send()
            .await
            .map_err(map_get_object_error)?;
        let mismatch = || {
            tracing::error!(key = %key, "stored object does not match the size or SHA-256 of its row");
            ConnectError::internal("internal server error")
        };
        // Before the body is read: a larger object must not fill the memory.
        if output.content_length() != Some(record.size_bytes) {
            return Err(mismatch());
        }
        let body = output.body.collect().await.map_err(|err| {
            tracing::warn!(error = %DisplayErrorContext(&err), key = %key, "failed reading file object from S3");
            ConnectError::unavailable("storage temporarily unavailable")
        })?;
        let bytes = body.to_vec();
        if sha256_base64(&bytes) != record.sha256_base64 {
            return Err(mismatch());
        }
        Ok((record, bytes))
    }

    async fn insert_pending(&self, input: &CreateUploadInput) -> Result<Uuid, ConnectError> {
        let original_filename = match input.original_filename.as_deref() {
            Some(raw) => sanitize_filename(raw)?,
            None => None,
        };
        let file_id = Uuid::new_v4();
        let mut tx = db::begin_tenant_tx(&self.pool, input.tenant_id).await?;
        sqlx::query(
            r#"
            INSERT INTO app.files
                (tenant_id, id, purpose, content_type, size_bytes, sha256_base64, original_filename, uploaded_by_user_id, status)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending')
            "#,
        )
        .bind(input.tenant_id)
        .bind(file_id)
        .bind(&input.purpose)
        .bind(&input.content_type)
        .bind(input.size_bytes)
        .bind(&input.sha256_base64)
        .bind(original_filename.as_deref())
        .bind(&input.user_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(file_id)
    }

    async fn mark_verified(
        &self,
        tenant_id: Uuid,
        file_id: Uuid,
    ) -> Result<FileRecord, ConnectError> {
        let mut tx = db::begin_tenant_tx(&self.pool, tenant_id).await?;
        let record = sqlx::query_as::<_, FileRecord>(
            r#"
            UPDATE app.files
            SET status = 'verified', verified_at = COALESCE(verified_at, now())
            WHERE tenant_id = $1 AND id = $2
            RETURNING tenant_id, id, purpose, content_type, size_bytes, sha256_base64,
                      original_filename, uploaded_by_user_id, status, created_at, verified_at
            "#,
        )
        .bind(tenant_id)
        .bind(file_id)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(record)
    }

    pub(crate) async fn delete_object_ignoring_missing(
        &self,
        tenant_id: Uuid,
        file_id: Uuid,
    ) -> Result<(), ConnectError> {
        let key = object_key(tenant_id, file_id);
        match self
            .s3
            .delete_object()
            .bucket(&self.bucket)
            .key(&key)
            .send()
            .await
        {
            Ok(_) => Ok(()),
            Err(err) => {
                let code = err.as_service_error().and_then(|e| e.meta().code());
                if matches!(code, Some("NoSuchKey" | "NotFound")) {
                    Ok(())
                } else {
                    tracing::warn!(error = %DisplayErrorContext(&err), key = %key, "failed deleting file object from S3");
                    Err(ConnectError::unavailable("storage temporarily unavailable"))
                }
            }
        }
    }

    async fn load_verified_file(
        &self,
        tenant_id: Uuid,
        file_id: Uuid,
    ) -> Result<FileRecord, ConnectError> {
        let record = self.load_file(tenant_id, file_id).await?;
        if record.status != "verified" {
            return Err(ConnectError::not_found("file has not been verified")
                .with_reason(ERROR_REASON_MISSING));
        }
        Ok(record)
    }

    async fn load_file(&self, tenant_id: Uuid, file_id: Uuid) -> Result<FileRecord, ConnectError> {
        let mut tx = db::begin_tenant_tx(&self.pool, tenant_id).await?;
        let record = sqlx::query_as::<_, FileRecord>(
            r#"
            SELECT tenant_id, id, purpose, content_type, size_bytes, sha256_base64,
                   original_filename, uploaded_by_user_id, status, created_at, verified_at
            FROM app.files
            WHERE tenant_id = $1 AND id = $2
            "#,
        )
        .bind(tenant_id)
        .bind(file_id)
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        record.ok_or_else(|| {
            ConnectError::not_found("file not found").with_reason(ERROR_REASON_MISSING)
        })
    }

    /// A 5-minute link for a file that a domain row refers to. It asks neither PostgreSQL nor S3, so
    /// every row of a list can have one: join `app.files` for the name in the query of the list.
    ///
    /// It checks nothing. Pass only an ID that the caller has read from a domain row in a tenant
    /// transaction; [`require_verified_file`] has accepted it there. With `save_as`, the browser saves
    /// the file under this name instead of showing it.
    pub async fn sign_download(
        &self,
        tenant_id: Uuid,
        file_id: Uuid,
        save_as: Option<&str>,
    ) -> Result<(String, DateTime<Utc>), ConnectError> {
        let disposition = save_as.map(content_disposition_attachment).transpose()?;
        self.sign_get_url(tenant_id, file_id, disposition.as_deref())
            .await
    }

    async fn sign_get_url(
        &self,
        tenant_id: Uuid,
        file_id: Uuid,
        content_disposition: Option<&str>,
    ) -> Result<(String, DateTime<Utc>), ConnectError> {
        let key = object_key(tenant_id, file_id);
        let presign_cfg = PresigningConfig::expires_in(PRESIGN_TTL).map_err(|err| {
            tracing::error!(error = %err, "invalid presign TTL");
            ConnectError::internal("internal server error")
        })?;
        let mut req = self.presign_s3.get_object().bucket(&self.bucket).key(&key);
        if let Some(disposition) = content_disposition {
            req = req.response_content_disposition(disposition);
        }
        let presigned = req.presigned(presign_cfg).await.map_err(|err| {
            tracing::error!(error = %DisplayErrorContext(&err), key = %key, "failed to presign GET");
            ConnectError::unavailable("storage temporarily unavailable")
        })?;
        let expires_at = Utc::now() + chrono::Duration::seconds(PRESIGN_TTL.as_secs() as i64);
        Ok((presigned.uri().to_string(), expires_at))
    }
}

fn sha256_base64(bytes: &[u8]) -> String {
    STANDARD.encode(Sha256::digest(bytes))
}

fn map_get_object_error(err: SdkError<GetObjectError>) -> ConnectError {
    if let SdkError::ServiceError(service_err) = &err {
        let code = service_err.err().meta().code();
        if matches!(service_err.err(), GetObjectError::NoSuchKey(_))
            || matches!(code, Some("NoSuchKey" | "NotFound"))
        {
            return ConnectError::not_found("file has not been uploaded")
                .with_reason(ERROR_REASON_MISSING);
        }
    }
    tracing::warn!(error = %DisplayErrorContext(&err), "S3 GetObject failed");
    ConnectError::unavailable("storage temporarily unavailable")
}

/// Checks a file ID from a request before a domain row refers to it. The foreign key alone also
/// accepts a file that never arrived, and one that was uploaded under the policy of another purpose.
///
/// Call it in the tenant transaction that stores the ID (`db::begin_tenant_tx`). It locks the file
/// row, so the garbage collection cannot remove the file before the transaction ends.
pub async fn require_verified_file(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    file_id: Uuid,
    purpose: &str,
) -> Result<FileRecord, ConnectError> {
    sqlx::query_as::<_, FileRecord>(
        r#"
        SELECT tenant_id, id, purpose, content_type, size_bytes, sha256_base64,
               original_filename, uploaded_by_user_id, status, created_at, verified_at
        FROM app.files
        WHERE tenant_id = $1 AND id = $2 AND purpose = $3 AND status = 'verified'
        FOR KEY SHARE
        "#,
    )
    .bind(tenant_id)
    .bind(file_id)
    .bind(purpose)
    .fetch_optional(conn)
    .await?
    .ok_or_else(|| {
        ConnectError::not_found(format!("no verified file for purpose '{purpose}'"))
            .with_reason(ERROR_REASON_MISSING)
    })
}
