mod common;

use std::time::Duration;

use axum::http::StatusCode;
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use http::{Method, Request, Uri};
use http_body_util::{BodyExt as _, Full};
use hyper::body::Bytes;
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use sha2::{Digest as _, Sha256};
use tokio::net::TcpListener;
use uuid::Uuid;

use agent_ready_app_api::connect::ConnectCode;
use agent_ready_app_api::files::{
    run_gc_pass, FileStore, FileStoreSettings, ERROR_REASON_MISSING, ERROR_REASON_TOO_LARGE,
    ERROR_REASON_TYPE_MISMATCH, ERROR_REASON_UNKNOWN_PURPOSE, ERROR_REASON_WRONG_TYPE,
};

use common::{error_reason, TestApp, TestUser};

/// Minimal 1x1 PNG with valid magic header.
const VALID_PNG: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89";

fn sha256_b64(bytes: &[u8]) -> String {
    STANDARD.encode(Sha256::digest(bytes))
}

async fn ensure_tenant(app: &TestApp, user: &TestUser) -> Uuid {
    let (status, body) = app
        .call(
            "/tenant.v1.TenantService/EnsurePersonalTenant",
            user,
            json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "ensure tenant failed: {body}");
    Uuid::parse_str(body["tenant"]["id"].as_str().unwrap()).unwrap()
}

async fn build_test_store(app: &TestApp) -> Option<FileStore> {
    let bucket = std::env::var("FILES_BUCKET_NAME")
        .ok()
        .filter(|s| !s.trim().is_empty())?;
    let endpoint = std::env::var("FILES_S3_ENDPOINT")
        .ok()
        .filter(|s| !s.trim().is_empty())?;
    let region = std::env::var("FILES_S3_REGION")
        .or_else(|_| std::env::var("AWS_REGION"))
        .unwrap_or_else(|_| "ap-northeast-1".to_string());
    let store = FileStore::from_settings(
        app.pool.clone(),
        FileStoreSettings {
            bucket,
            region,
            endpoint_url: Some(endpoint),
            public_endpoint_url: None,
            force_path_style: true,
        },
    )
    .await
    .expect("construct FileStore");
    let (res, log) = common::logged(store.ensure_bucket_exists()).await;
    res.unwrap_or_else(|err| panic!("ensure test S3 bucket exists: {err:?}\nlog:\n{log}"));
    Some(store)
}

async fn http_request(
    method: Method,
    url: &str,
    headers: &[(String, String)],
    body: Vec<u8>,
) -> (http::StatusCode, Vec<u8>) {
    let uri: Uri = url.parse().expect("valid presigned URI");
    let host = uri.host().expect("URI host");
    let port = uri.port_u16().unwrap_or(80);
    let authority = uri
        .authority()
        .map(|a| a.as_str().to_string())
        .unwrap_or_else(|| format!("{host}:{port}"));
    let path_and_query = uri.path_and_query().map(|pq| pq.as_str()).unwrap_or("/");

    let stream = tokio::net::TcpStream::connect((host, port))
        .await
        .expect("connect to local versitygw");
    let io = TokioIo::new(stream);
    let (mut sender, conn) = hyper::client::conn::http1::handshake(io)
        .await
        .expect("HTTP/1.1 handshake");
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let mut builder = Request::builder()
        .method(method)
        .uri(path_and_query)
        .header(http::header::HOST, authority)
        .header(http::header::CONTENT_LENGTH, body.len());
    for (name, value) in headers {
        builder = builder.header(name.as_str(), value.as_str());
    }
    let req = builder.body(Full::new(Bytes::from(body))).unwrap();
    let res = sender.send_request(req).await.expect("send HTTP request");
    let status = res.status();
    let collected = res.into_body().collect().await.expect("read body");
    (status, collected.to_bytes().to_vec())
}

fn headers_from_response(body: &Value) -> Vec<(String, String)> {
    body["requiredHeaders"]
        .as_array()
        .expect("requiredHeaders array")
        .iter()
        .map(|h| {
            (
                h["name"].as_str().unwrap().to_string(),
                h["value"].as_str().unwrap().to_string(),
            )
        })
        .collect()
}

#[tokio::test]
async fn direct_upload_verify_download_immutability_and_checksum() {
    let app = TestApp::new().await;
    let Some(store) = build_test_store(&app).await else {
        eprintln!("skipping files_integration: FILES_S3_ENDPOINT / FILES_BUCKET_NAME not set");
        return;
    };
    let _ = store;

    let alice = TestUser::new("user-files-alice", "files-alice@example.com");
    let bob = TestUser::new("user-files-bob", "files-bob@example.com");
    let tenant_a = ensure_tenant(&app, &alice).await;
    let tenant_b = ensure_tenant(&app, &bob).await;

    // 1. Happy path: CreateUpload -> direct PUT -> VerifyUpload -> GET.
    let (status, create_body) = app
        .call(
            "/files.v1.FileService/CreateUpload",
            &alice,
            json!({
                "tenantId": tenant_a,
                "purpose": "avatar",
                "contentType": "image/png",
                "sizeBytes": VALID_PNG.len(),
                "sha256Base64": sha256_b64(VALID_PNG)
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "CreateUpload failed: {create_body}");
    let file_id = create_body["fileId"].as_str().unwrap().to_string();
    let upload_url = create_body["uploadUrl"].as_str().unwrap().to_string();
    let headers = headers_from_response(&create_body);

    let (put_status, _) =
        http_request(Method::PUT, &upload_url, &headers, VALID_PNG.to_vec()).await;
    assert!(
        put_status.is_success(),
        "expected presigned PUT success, got {put_status}"
    );

    // 2. Immutability: second PUT to the same URL must fail with 412 Precondition Failed.
    let (dup_status, _) =
        http_request(Method::PUT, &upload_url, &headers, VALID_PNG.to_vec()).await;
    assert_eq!(
        dup_status,
        http::StatusCode::PRECONDITION_FAILED,
        "If-None-Match: * must block overwrite"
    );

    // 3. VerifyUpload succeeds and returns a presigned GET URL with exact bytes.
    let (verify_status, verify_body) = app
        .call(
            "/files.v1.FileService/VerifyUpload",
            &alice,
            json!({
                "tenantId": tenant_a,
                "fileId": file_id,
                "expectedPurpose": "avatar"
            }),
        )
        .await;
    assert_eq!(
        verify_status,
        StatusCode::OK,
        "VerifyUpload failed: {verify_body}"
    );
    let download_url = verify_body["downloadUrl"].as_str().unwrap();
    let (get_status, get_bytes) = http_request(Method::GET, download_url, &[], Vec::new()).await;
    assert_eq!(get_status, http::StatusCode::OK);
    assert_eq!(get_bytes.as_slice(), VALID_PNG);

    // 4. Tenant isolation: raw query without GUC sees 0 rows, and Tenant B gets 404.
    let visible_without_guc: i64 = sqlx::query_scalar("SELECT count(*) FROM app.files")
        .fetch_one(&app.pool)
        .await
        .unwrap();
    assert_eq!(visible_without_guc, 0);

    let (cross_status, cross_body) = app
        .call(
            "/files.v1.FileService/GetFileUrl",
            &bob,
            json!({ "tenantId": tenant_b, "fileId": file_id }),
        )
        .await;
    assert_eq!(cross_status, StatusCode::NOT_FOUND);
    assert_eq!(
        error_reason(&cross_body).as_deref(),
        Some(ERROR_REASON_MISSING)
    );

    // 5. Tampered checksum body is rejected by versitygw.
    let (bad_create_status, bad_create_body) = app
        .call(
            "/files.v1.FileService/CreateUpload",
            &alice,
            json!({
                "tenantId": tenant_a,
                "purpose": "avatar",
                "contentType": "image/png",
                "sizeBytes": VALID_PNG.len(),
                "sha256Base64": sha256_b64(VALID_PNG)
            }),
        )
        .await;
    assert_eq!(bad_create_status, StatusCode::OK);
    let mut tampered = VALID_PNG.to_vec();
    if let Some(last) = tampered.last_mut() {
        *last ^= 0xff;
    }
    let (tampered_status, _) = http_request(
        Method::PUT,
        bad_create_body["uploadUrl"].as_str().unwrap(),
        &headers_from_response(&bad_create_body),
        tampered,
    )
    .await;
    assert!(
        tampered_status.is_client_error(),
        "expected tampered checksum PUT to be rejected, got {tampered_status}"
    );
}

#[tokio::test]
async fn validation_refusals_and_magic_byte_mismatch_return_machine_reasons() {
    let app = TestApp::new().await;
    let Some(_store) = build_test_store(&app).await else {
        eprintln!("skipping files_integration: FILES_S3_ENDPOINT / FILES_BUCKET_NAME not set");
        return;
    };
    let user = TestUser::new("user-files-val", "files-val@example.com");
    let tenant_id = ensure_tenant(&app, &user).await;

    for (payload, expected_reason) in [
        (
            json!({
                "tenantId": tenant_id,
                "purpose": "unknown_use",
                "contentType": "image/png",
                "sizeBytes": VALID_PNG.len(),
                "sha256Base64": sha256_b64(VALID_PNG)
            }),
            ERROR_REASON_UNKNOWN_PURPOSE,
        ),
        (
            json!({
                "tenantId": tenant_id,
                "purpose": "avatar",
                "contentType": "application/pdf",
                "sizeBytes": VALID_PNG.len(),
                "sha256Base64": sha256_b64(VALID_PNG)
            }),
            ERROR_REASON_WRONG_TYPE,
        ),
        (
            json!({
                "tenantId": tenant_id,
                "purpose": "avatar",
                "contentType": "image/png",
                "sizeBytes": 6 * 1024 * 1024,
                "sha256Base64": sha256_b64(VALID_PNG)
            }),
            ERROR_REASON_TOO_LARGE,
        ),
    ] {
        let (status, body) = app
            .call("/files.v1.FileService/CreateUpload", &user, payload)
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "expected 400: {body}");
        assert_eq!(error_reason(&body).as_deref(), Some(expected_reason));
    }

    // Verify before upload -> 404 file_missing.
    let (missing_create_status, missing_create_body) = app
        .call(
            "/files.v1.FileService/CreateUpload",
            &user,
            json!({
                "tenantId": tenant_id,
                "purpose": "avatar",
                "contentType": "image/png",
                "sizeBytes": VALID_PNG.len(),
                "sha256Base64": sha256_b64(VALID_PNG)
            }),
        )
        .await;
    assert_eq!(missing_create_status, StatusCode::OK);
    let (miss_status, miss_body) = app
        .call(
            "/files.v1.FileService/VerifyUpload",
            &user,
            json!({
                "tenantId": tenant_id,
                "fileId": missing_create_body["fileId"].as_str().unwrap()
            }),
        )
        .await;
    assert_eq!(miss_status, StatusCode::NOT_FOUND);
    assert_eq!(
        error_reason(&miss_body).as_deref(),
        Some(ERROR_REASON_MISSING)
    );

    // Spoofed magic bytes (plain text labeled image/png) -> 400 file_type_mismatch.
    let spoofed = b"definitely not a png image bytes!";
    let (spoof_create_status, spoof_create_body) = app
        .call(
            "/files.v1.FileService/CreateUpload",
            &user,
            json!({
                "tenantId": tenant_id,
                "purpose": "avatar",
                "contentType": "image/png",
                "sizeBytes": spoofed.len(),
                "sha256Base64": sha256_b64(spoofed)
            }),
        )
        .await;
    assert_eq!(spoof_create_status, StatusCode::OK);
    let (put_status, _) = http_request(
        Method::PUT,
        spoof_create_body["uploadUrl"].as_str().unwrap(),
        &headers_from_response(&spoof_create_body),
        spoofed.to_vec(),
    )
    .await;
    assert!(put_status.is_success());

    let (verify_status, verify_body) = app
        .call(
            "/files.v1.FileService/VerifyUpload",
            &user,
            json!({
                "tenantId": tenant_id,
                "fileId": spoof_create_body["fileId"].as_str().unwrap()
            }),
        )
        .await;
    assert_eq!(verify_status, StatusCode::BAD_REQUEST);
    assert_eq!(
        error_reason(&verify_body).as_deref(),
        Some(ERROR_REASON_TYPE_MISMATCH)
    );
}

#[tokio::test]
async fn gc_keeps_fk_referenced_files_and_deletes_unreferenced_old_files() {
    let app = TestApp::new().await;
    let Some(store) = build_test_store(&app).await else {
        eprintln!("skipping files_integration: FILES_S3_ENDPOINT / FILES_BUCKET_NAME not set");
        return;
    };
    let user = TestUser::new("user-files-gc", "files-gc@example.com");
    let tenant_id = ensure_tenant(&app, &user).await;

    // Create a temporary domain table referencing app.files (tenant_id, id).
    sqlx::query(
        r#"
        CREATE TABLE app.test_file_refs (
          tenant_id uuid NOT NULL,
          file_id uuid NOT NULL,
          PRIMARY KEY (tenant_id, file_id),
          FOREIGN KEY (tenant_id, file_id) REFERENCES app.files(tenant_id, id)
        )
        "#,
    )
    .execute(&app.admin)
    .await
    .unwrap();

    let mut ids = Vec::new();
    for _ in 0..2 {
        let (status, body) = app
            .call(
                "/files.v1.FileService/CreateUpload",
                &user,
                json!({
                    "tenantId": tenant_id,
                    "purpose": "avatar",
                    "contentType": "image/png",
                    "sizeBytes": VALID_PNG.len(),
                    "sha256Base64": sha256_b64(VALID_PNG)
                }),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        let (put_status, _) = http_request(
            Method::PUT,
            body["uploadUrl"].as_str().unwrap(),
            &headers_from_response(&body),
            VALID_PNG.to_vec(),
        )
        .await;
        assert!(put_status.is_success());
        ids.push(Uuid::parse_str(body["fileId"].as_str().unwrap()).unwrap());
    }

    let kept_id = ids[0];
    let orphan_id = ids[1];

    // Reference `kept_id` via FK and backdate both rows past 24h.
    sqlx::query("INSERT INTO app.test_file_refs (tenant_id, file_id) VALUES ($1, $2)")
        .bind(tenant_id)
        .bind(kept_id)
        .execute(&app.admin)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE app.files SET created_at = now() - interval '2 days' WHERE tenant_id = $1 AND id = ANY($2)",
    )
    .bind(tenant_id)
    .bind(&ids)
    .execute(&app.admin)
    .await
    .unwrap();

    let report = run_gc_pass(&store, Duration::from_secs(86_400), 50)
        .await
        .unwrap();
    assert_eq!(report.deleted, 1);
    assert_eq!(report.skipped_in_use, 1);
    assert_eq!(report.errors, 0);

    let remaining: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM app.files WHERE tenant_id = $1 ORDER BY id")
            .bind(tenant_id)
            .fetch_all(&app.admin)
            .await
            .unwrap();
    assert_eq!(remaining, vec![kept_id]);

    // Orphan object is gone from S3 too.
    let err = store
        .verify_uploaded_file(tenant_id, orphan_id, None)
        .await
        .unwrap_err();
    assert_eq!(err.code, ConnectCode::NotFound);
}

#[tokio::test]
async fn storage_outage_maps_to_unavailable_without_leaking_endpoint() {
    let app = TestApp::new().await;
    // Bind and immediately drop a listener to obtain an unused loopback port.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_port = listener.local_addr().unwrap().port();
    drop(listener);

    let user = TestUser::new("user-files-outage", "files-outage@example.com");
    let tenant_id = ensure_tenant(&app, &user).await;
    let dead_store = FileStore::from_settings(
        app.pool.clone(),
        FileStoreSettings {
            bucket: "unreachable-bucket".to_string(),
            region: "ap-northeast-1".to_string(),
            endpoint_url: Some(format!("http://127.0.0.1:{dead_port}")),
            public_endpoint_url: None,
            force_path_style: true,
        },
    )
    .await
    .unwrap();

    let upload = dead_store
        .create_upload(agent_ready_app_api::files::CreateUploadInput {
            tenant_id,
            user_id: user.id,
            purpose: "avatar".to_string(),
            content_type: "image/png".to_string(),
            size_bytes: VALID_PNG.len() as i64,
            sha256_base64: sha256_b64(VALID_PNG),
        })
        .await
        .unwrap();

    let err = dead_store
        .verify_uploaded_file(tenant_id, upload.file_id, None)
        .await
        .unwrap_err();
    assert_eq!(err.code, ConnectCode::Unavailable);
    assert!(!err.message.contains(&dead_port.to_string()));
}
