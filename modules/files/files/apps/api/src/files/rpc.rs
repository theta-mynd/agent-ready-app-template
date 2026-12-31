use axum::body::Bytes;
use axum::extract::{Extension, State};
use axum::http::HeaderMap;
use axum::response::Response;

use crate::auth::AuthenticatedUser;
use crate::connect::{ConnectCodec, ConnectError};
use crate::db;
use crate::proto::datetime_to_proto_timestamp;
use crate::proto::files::v1::{
    CreateUploadRequest, CreateUploadResponse, FileMetadata, FileStatus, GetFileUrlRequest,
    GetFileUrlResponse, UploadHeader, VerifyUploadRequest, VerifyUploadResponse,
};
use crate::AppState;

use super::{CreateUploadInput, FileRecord, FileStore};

fn require_file_store(state: &AppState) -> Result<&FileStore, ConnectError> {
    state
        .files
        .as_deref()
        .ok_or_else(|| ConnectError::unavailable("file storage is not configured"))
}

fn status_to_proto(status: &str) -> FileStatus {
    match status {
        "pending" => FileStatus::Pending,
        "verified" => FileStatus::Verified,
        _ => FileStatus::Unspecified,
    }
}

fn record_to_proto(record: FileRecord) -> FileMetadata {
    FileMetadata {
        id: record.id.to_string(),
        tenant_id: record.tenant_id.to_string(),
        purpose: record.purpose,
        content_type: record.content_type,
        size_bytes: record.size_bytes,
        status: status_to_proto(&record.status) as i32,
        created_at: Some(datetime_to_proto_timestamp(record.created_at)),
        verified_at: record.verified_at.map(datetime_to_proto_timestamp),
        original_filename: record.original_filename.unwrap_or_default(),
    }
}

pub async fn create_upload(
    State(state): State<AppState>,
    Extension(AuthenticatedUser(claims)): Extension<AuthenticatedUser>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ConnectError> {
    let codec = ConnectCodec::from_headers(&headers)?;
    let req: CreateUploadRequest = codec.decode(&body)?;
    let store = require_file_store(&state)?;

    let tenant = db::resolve_and_authorize_tenant(
        &state.pool,
        &claims,
        &req.tenant_id,
        state.auto_create_personal_tenant,
    )
    .await?;

    let upload = store
        .create_upload(CreateUploadInput {
            tenant_id: tenant.id,
            user_id: claims.sub,
            purpose: req.purpose,
            content_type: req.content_type,
            size_bytes: req.size_bytes,
            sha256_base64: req.sha256_base64,
            original_filename: if req.original_filename.trim().is_empty() {
                None
            } else {
                Some(req.original_filename)
            },
        })
        .await?;

    codec.encode_response(&CreateUploadResponse {
        file_id: upload.file_id.to_string(),
        upload_url: upload.upload_url,
        required_headers: upload
            .required_headers
            .into_iter()
            .map(|(name, value)| UploadHeader { name, value })
            .collect(),
        expires_at: Some(datetime_to_proto_timestamp(upload.expires_at)),
    })
}

pub async fn verify_upload(
    State(state): State<AppState>,
    Extension(AuthenticatedUser(claims)): Extension<AuthenticatedUser>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ConnectError> {
    let codec = ConnectCodec::from_headers(&headers)?;
    let req: VerifyUploadRequest = codec.decode(&body)?;
    let file_id = db::parse_uuid(&req.file_id, "file_id")?;
    let store = require_file_store(&state)?;

    let tenant = db::resolve_and_authorize_tenant(
        &state.pool,
        &claims,
        &req.tenant_id,
        state.auto_create_personal_tenant,
    )
    .await?;

    let expected_purpose = if req.expected_purpose.trim().is_empty() {
        None
    } else {
        Some(req.expected_purpose.as_str())
    };
    let verified = store
        .verify_uploaded_file(tenant.id, file_id, expected_purpose)
        .await?;

    codec.encode_response(&VerifyUploadResponse {
        file: Some(record_to_proto(verified.record)),
        download_url: verified.download_url,
        download_url_expires_at: Some(datetime_to_proto_timestamp(
            verified.download_url_expires_at,
        )),
    })
}

pub async fn get_file_url(
    State(state): State<AppState>,
    Extension(AuthenticatedUser(claims)): Extension<AuthenticatedUser>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ConnectError> {
    let codec = ConnectCodec::from_headers(&headers)?;
    let req: GetFileUrlRequest = codec.decode(&body)?;
    let file_id = db::parse_uuid(&req.file_id, "file_id")?;
    let store = require_file_store(&state)?;

    let tenant = db::resolve_and_authorize_tenant(
        &state.pool,
        &claims,
        &req.tenant_id,
        state.auto_create_personal_tenant,
    )
    .await?;

    let verified = if req.download || !req.filename.trim().is_empty() {
        let filename_override = if req.filename.trim().is_empty() {
            None
        } else {
            Some(req.filename.as_str())
        };
        store
            .presign_attachment_download(tenant.id, file_id, filename_override)
            .await?
    } else {
        store.presign_download(tenant.id, file_id).await?
    };
    codec.encode_response(&GetFileUrlResponse {
        file: Some(record_to_proto(verified.record)),
        download_url: verified.download_url,
        expires_at: Some(datetime_to_proto_timestamp(
            verified.download_url_expires_at,
        )),
    })
}
