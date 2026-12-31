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
use sqlx::AssertSqlSafe;
use tokio::net::TcpListener;
use uuid::Uuid;

use agent_ready_app_api::connect::ConnectCode;
use agent_ready_app_api::db;
use agent_ready_app_api::env_file::env_or_dotenv_for_tests;
use agent_ready_app_api::files::{
    require_verified_file, run_gc_pass, FilePolicyRegistry, FilePurposePolicy, FileStore,
    FileStoreSettings, GcReport, PutFileInput, ERROR_REASON_MISSING, ERROR_REASON_TOO_LARGE,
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
    let setting = |name| env_or_dotenv_for_tests(name).filter(|raw| !raw.trim().is_empty());
    let store = FileStore::from_settings(
        app.pool.clone(),
        FileStoreSettings {
            bucket: setting("FILES_BUCKET_NAME")?,
            region: setting("FILES_S3_REGION").unwrap_or_else(|| "ap-northeast-1".to_string()),
            endpoint_url: Some(setting("FILES_S3_ENDPOINT")?),
            public_endpoint_url: None,
            force_path_style: true,
            credentials: setting("FILES_S3_ACCESS_KEY_ID")
                .zip(setting("FILES_S3_SECRET_ACCESS_KEY")),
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
    let res = http_response(method, url, headers, body).await;
    (res.status(), res.into_body())
}

async fn http_response(
    method: Method,
    url: &str,
    headers: &[(String, String)],
    body: Vec<u8>,
) -> http::Response<Vec<u8>> {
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
    let (parts, body) = res.into_parts();
    let collected = body.collect().await.expect("read body");
    http::Response::from_parts(parts, collected.to_bytes().to_vec())
}

/// What a browser gets from a link: the bytes, and the header that makes it save them as a file.
async fn open_link(url: &str) -> (Vec<u8>, Option<String>) {
    let res = http_response(Method::GET, url, &[], Vec::new()).await;
    assert_eq!(res.status(), http::StatusCode::OK);
    let disposition = res
        .headers()
        .get(http::header::CONTENT_DISPOSITION)
        .map(|value| value.to_str().unwrap().to_string());
    (res.into_body(), disposition)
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

const DAY: Duration = Duration::from_secs(86_400);

/// Creates a domain table that refers to `app.files` (tenant_id, id).
async fn create_ref_table(app: &TestApp, table: &str, on_delete: &str) {
    sqlx::query(AssertSqlSafe(format!(
        "CREATE TABLE app.{table} (tenant_id uuid NOT NULL, file_id uuid, \
         FOREIGN KEY (tenant_id, file_id) REFERENCES app.files (tenant_id, id) {on_delete})"
    )))
    .execute(&app.admin)
    .await
    .unwrap();
}

/// Adds `count` verified files of the given age, without objects. With `used_by`, a row of that table
/// refers to each of them.
async fn add_files(
    app: &TestApp,
    tenant_id: Uuid,
    count: i32,
    age_days: i32,
    used_by: Option<&str>,
) -> Vec<Uuid> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        r#"
        INSERT INTO app.files (tenant_id, purpose, content_type, size_bytes, sha256_base64,
                               uploaded_by_user_id, status, created_at)
        SELECT $1, 'avatar', 'image/png', 1, repeat('A', 43) || '=', 'gc', 'verified',
               now() - make_interval(days => $3)
        FROM generate_series(1, $2)
        RETURNING id
        "#,
    )
    .bind(tenant_id)
    .bind(count)
    .bind(age_days)
    .fetch_all(&app.admin)
    .await
    .unwrap();
    if let Some(table) = used_by {
        sqlx::query(AssertSqlSafe(format!(
            "INSERT INTO app.{table} (tenant_id, file_id) SELECT $1, unnest($2::uuid[])"
        )))
        .bind(tenant_id)
        .bind(&ids)
        .execute(&app.admin)
        .await
        .unwrap();
    }
    ids
}

async fn existing_files(app: &TestApp, ids: &[Uuid]) -> Vec<Uuid> {
    sqlx::query_scalar("SELECT id FROM app.files WHERE id = ANY($1) ORDER BY id")
        .bind(ids)
        .fetch_all(&app.admin)
        .await
        .unwrap()
}

/// Uploads a PNG as `user` and returns its file ID. It is not verified yet.
async fn upload_png(app: &TestApp, user: &TestUser, tenant_id: Uuid) -> Uuid {
    let (status, body) = app
        .call(
            "/files.v1.FileService/CreateUpload",
            user,
            json!({
                "tenantId": tenant_id,
                "purpose": "avatar",
                "contentType": "image/png",
                "sizeBytes": VALID_PNG.len(),
                "sha256Base64": sha256_b64(VALID_PNG)
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "CreateUpload failed: {body}");
    let (put_status, _) = http_request(
        Method::PUT,
        body["uploadUrl"].as_str().unwrap(),
        &headers_from_response(&body),
        VALID_PNG.to_vec(),
    )
    .await;
    assert!(put_status.is_success());
    Uuid::parse_str(body["fileId"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn gc_removes_old_unused_files_with_their_objects() {
    let app = TestApp::new().await;
    let Some(store) = build_test_store(&app).await else {
        eprintln!("skipping files_integration: FILES_S3_ENDPOINT / FILES_BUCKET_NAME not set");
        return;
    };
    let user = TestUser::new("user-files-gc", "files-gc@example.com");
    let tenant_id = ensure_tenant(&app, &user).await;
    create_ref_table(&app, "test_file_refs", "").await;

    let used = upload_png(&app, &user, tenant_id).await;
    let unused = upload_png(&app, &user, tenant_id).await;
    let recent = upload_png(&app, &user, tenant_id).await;
    sqlx::query("INSERT INTO app.test_file_refs (tenant_id, file_id) VALUES ($1, $2)")
        .bind(tenant_id)
        .bind(used)
        .execute(&app.admin)
        .await
        .unwrap();
    sqlx::query("UPDATE app.files SET created_at = now() - interval '2 days' WHERE id = ANY($1)")
        .bind(vec![used, unused])
        .execute(&app.admin)
        .await
        .unwrap();

    let verified = store
        .verify_uploaded_file(tenant_id, unused, None)
        .await
        .unwrap();
    let report = run_gc_pass(&store, DAY).await.unwrap();
    assert_eq!(
        report,
        GcReport {
            tenants_scanned: 1,
            deleted: 1,
            ..GcReport::default()
        }
    );

    let mut kept = vec![used, recent];
    kept.sort();
    assert_eq!(existing_files(&app, &[used, unused, recent]).await, kept);
    let (status, _) = http_request(Method::GET, &verified.download_url, &[], Vec::new()).await;
    assert_eq!(status, http::StatusCode::NOT_FOUND, "the object is gone");
}

#[tokio::test]
async fn gc_reaches_unused_files_behind_files_in_use_and_every_tenant() {
    let app = TestApp::new().await;
    let Some(store) = build_test_store(&app).await else {
        eprintln!("skipping files_integration: FILES_S3_ENDPOINT / FILES_BUCKET_NAME not set");
        return;
    };
    create_ref_table(&app, "test_file_refs", "").await;
    // The API cannot read this table, so only the foreign key protects its files.
    create_ref_table(&app, "test_private_refs", "").await;
    sqlx::query("REVOKE ALL ON app.test_private_refs FROM app_user")
        .execute(&app.admin)
        .await
        .unwrap();

    // More tenants, and more older files in use, than one page of a pass holds.
    let tenants: Vec<Uuid> = sqlx::query_scalar(
        "INSERT INTO app.tenants (name, slug) SELECT 'GC ' || n, 'gc-' || n \
         FROM generate_series(1, 60) AS n RETURNING id",
    )
    .fetch_all(&app.admin)
    .await
    .unwrap();
    let mut unused = Vec::new();
    for tenant_id in &tenants {
        add_files(&app, *tenant_id, 1, 3, Some("test_file_refs")).await;
        unused.extend(add_files(&app, *tenant_id, 1, 2, None).await);
    }
    add_files(&app, tenants[0], 101, 4, Some("test_file_refs")).await;
    add_files(&app, tenants[0], 101, 4, Some("test_private_refs")).await;

    let report = run_gc_pass(&store, DAY).await.unwrap();
    assert_eq!(
        report,
        GcReport {
            tenants_scanned: 60,
            deleted: 60,
            skipped_in_use: 101,
            errors: 0
        }
    );
    assert!(existing_files(&app, &unused).await.is_empty());
}

#[tokio::test]
async fn gc_keeps_files_in_use_whatever_the_foreign_key_does_on_delete() {
    let app = TestApp::new().await;
    let Some(store) = build_test_store(&app).await else {
        eprintln!("skipping files_integration: FILES_S3_ENDPOINT / FILES_BUCKET_NAME not set");
        return;
    };
    let user = TestUser::new("user-files-fk", "files-fk@example.com");
    let tenant_id = ensure_tenant(&app, &user).await;

    for (table, on_delete) in [
        ("test_refs_cascade", "ON DELETE CASCADE"),
        ("test_refs_set_null", "ON DELETE SET NULL (file_id)"),
    ] {
        create_ref_table(&app, table, on_delete).await;
        let used = add_files(&app, tenant_id, 1, 2, Some(table)).await;

        let report = run_gc_pass(&store, DAY).await.unwrap();
        assert_eq!((report.deleted, report.errors), (0, 0), "{on_delete}");
        let referenced: Vec<Option<Uuid>> =
            sqlx::query_scalar(AssertSqlSafe(format!("SELECT file_id FROM app.{table}")))
                .fetch_all(&app.admin)
                .await
                .unwrap();
        assert_eq!(referenced, vec![Some(used[0])], "{on_delete}");
    }
}

#[tokio::test]
async fn domain_rows_accept_only_verified_files_of_the_tenant_and_purpose() {
    let app = TestApp::new().await;
    let Some(store) = build_test_store(&app).await else {
        eprintln!("skipping files_integration: FILES_S3_ENDPOINT / FILES_BUCKET_NAME not set");
        return;
    };
    let alice = TestUser::new("user-files-domain-a", "files-domain-a@example.com");
    let bob = TestUser::new("user-files-domain-b", "files-domain-b@example.com");
    let tenant_a = ensure_tenant(&app, &alice).await;
    let tenant_b = ensure_tenant(&app, &bob).await;
    let file_id = upload_png(&app, &alice, tenant_a).await;

    let check = async |tenant_id: Uuid, purpose: &str| {
        let mut tx = db::begin_tenant_tx(&app.pool, tenant_id).await.unwrap();
        require_verified_file(&mut tx, tenant_id, file_id, purpose).await
    };
    let err = check(tenant_a, "avatar").await.unwrap_err();
    assert_eq!(err.code, ConnectCode::NotFound, "not verified yet");

    store
        .verify_uploaded_file(tenant_a, file_id, Some("avatar"))
        .await
        .unwrap();
    assert_eq!(check(tenant_a, "avatar").await.unwrap().id, file_id);
    for (tenant_id, purpose) in [(tenant_a, "attachment"), (tenant_b, "avatar")] {
        let err = check(tenant_id, purpose).await.unwrap_err();
        assert_eq!(err.code, ConnectCode::NotFound, "{tenant_id} {purpose}");
    }
}

#[tokio::test]
async fn a_tenant_with_files_cannot_be_deleted() {
    let app = TestApp::new().await;
    let user = TestUser::new("user-files-tenant", "files-tenant@example.com");
    let tenant_id = ensure_tenant(&app, &user).await;
    let ids = add_files(&app, tenant_id, 1, 0, None).await;

    let delete_tenant = async || {
        sqlx::query("DELETE FROM app.tenants WHERE id = $1")
            .bind(tenant_id)
            .execute(&app.admin)
            .await
    };
    assert!(delete_tenant().await.is_err(), "its objects would be lost");
    assert_eq!(existing_files(&app, &ids).await, ids);

    sqlx::query("DELETE FROM app.files WHERE tenant_id = $1")
        .bind(tenant_id)
        .execute(&app.admin)
        .await
        .unwrap();
    assert_eq!(delete_tenant().await.unwrap().rows_affected(), 1);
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
            credentials: Some(("local-key".to_string(), "local-secret".to_string())),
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
            original_filename: None,
        })
        .await
        .unwrap();

    let (result, log) =
        common::logged(dead_store.verify_uploaded_file(tenant_id, upload.file_id, None)).await;
    let err = result.unwrap_err();
    assert_eq!(err.code, ConnectCode::Unavailable);
    assert!(
        log.contains("Connection refused"),
        "log names no cause: {log}"
    );
    assert!(!err.message.contains(&dead_port.to_string()));
}

#[tokio::test]
async fn original_filename_and_content_disposition_attachment_round_trip() {
    let app = TestApp::new().await;
    let Some(store) = build_test_store(&app).await else {
        eprintln!("skipping S3 integration test (FILES_BUCKET_NAME/FILES_S3_ENDPOINT not set)");
        return;
    };
    let alice = TestUser::new("user-files-disp", "files-disp@example.com");
    let tenant_id = ensure_tenant(&app, &alice).await;

    let (status, create_body) = app
        .call(
            "/files.v1.FileService/CreateUpload",
            &alice,
            json!({
                "tenantId": tenant_id,
                "purpose": "attachment",
                "contentType": "application/pdf",
                "sizeBytes": b"%PDF-1.7\nhello".len().to_string(),
                "sha256Base64": sha256_b64(b"%PDF-1.7\nhello"),
                "originalFilename": "/tmp/dir/quarterly\nreport.pdf"
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "CreateUpload failed: {create_body}");
    let file_id = create_body["fileId"].as_str().unwrap().to_string();
    let upload_url = create_body["uploadUrl"].as_str().unwrap();
    let headers: Vec<(String, String)> = create_body["requiredHeaders"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| {
            (
                h["name"].as_str().unwrap().to_string(),
                h["value"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    let (put_status, _) = http_request(
        Method::PUT,
        upload_url,
        &headers,
        b"%PDF-1.7\nhello".to_vec(),
    )
    .await;
    assert_eq!(put_status, StatusCode::OK);

    let (verify_status, verify_body) = app
        .call(
            "/files.v1.FileService/VerifyUpload",
            &alice,
            json!({
                "tenantId": tenant_id,
                "fileId": file_id,
                "expectedPurpose": "attachment"
            }),
        )
        .await;
    assert_eq!(
        verify_status,
        StatusCode::OK,
        "VerifyUpload failed: {verify_body}"
    );
    assert_eq!(
        verify_body["file"]["originalFilename"],
        "quarterlyreport.pdf"
    );

    // The default link shows the file.
    let (inline_status, inline_body) = app
        .call(
            "/files.v1.FileService/GetFileUrl",
            &alice,
            json!({
                "tenantId": tenant_id,
                "fileId": file_id
            }),
        )
        .await;
    assert_eq!(inline_status, StatusCode::OK);
    let (shown, disposition) = open_link(inline_body["downloadUrl"].as_str().unwrap()).await;
    assert_eq!(
        (shown.as_slice(), disposition),
        (b"%PDF-1.7\nhello".as_slice(), None)
    );

    // A download link saves the file under its stored name.
    let (dl_status, dl_body) = app
        .call(
            "/files.v1.FileService/GetFileUrl",
            &alice,
            json!({
                "tenantId": tenant_id,
                "fileId": file_id,
                "download": true
            }),
        )
        .await;
    assert_eq!(dl_status, StatusCode::OK);
    let (_, disposition) = open_link(dl_body["downloadUrl"].as_str().unwrap()).await;
    assert_eq!(
        disposition.as_deref(),
        Some("attachment; filename=\"quarterlyreport.pdf\"; filename*=UTF-8''quarterlyreport.pdf")
    );

    // Override with a UTF-8 filename.
    let override_dl = store
        .presign_attachment_download(
            tenant_id,
            Uuid::parse_str(&file_id).unwrap(),
            Some("請求書.pdf"),
        )
        .await
        .unwrap();
    let expected =
        "attachment; filename=\"___.pdf\"; filename*=UTF-8''%E8%AB%8B%E6%B1%82%E6%9B%B8.pdf";
    let (_, disposition) = open_link(&override_dl.download_url).await;
    assert_eq!(disposition.as_deref(), Some(expected));

    // The link for a row of a list needs no lookup.
    let file_id = Uuid::parse_str(&file_id).unwrap();
    let (listed_url, _) = store
        .sign_download(tenant_id, file_id, Some("請求書.pdf"))
        .await
        .unwrap();
    assert_eq!(open_link(&listed_url).await.1.as_deref(), Some(expected));
    let (listed_url, _) = store.sign_download(tenant_id, file_id, None).await.unwrap();
    assert_eq!(open_link(&listed_url).await.1, None);
}

#[tokio::test]
async fn a_purpose_without_a_policy_is_only_for_the_api() {
    let app = TestApp::new().await;
    let Some(store) = build_test_store(&app).await else {
        eprintln!("skipping S3 integration test (FILES_BUCKET_NAME/FILES_S3_ENDPOINT not set)");
        return;
    };
    let alice = TestUser::new("user-files-report", "files-report@example.com");
    let tenant_id = ensure_tenant(&app, &alice).await;
    let report = |bytes: &[u8]| PutFileInput {
        tenant_id,
        user_id: alice.id.clone(),
        purpose: "report".to_string(),
        content_type: "text/csv; charset=utf-8".to_string(),
        original_filename: Some("report.csv".to_string()),
        bytes: bytes.to_vec(),
    };

    let rec = store.put_bytes(report(b"id\n1\n")).await.unwrap();
    assert_eq!(
        (rec.purpose.as_str(), rec.content_type.as_str()),
        ("report", "text/csv")
    );
    let empty = store.put_bytes(report(b"")).await.unwrap_err();
    assert_eq!(empty.code, ConnectCode::InvalidArgument);

    // A user cannot upload a file that passes for a report.
    let (status, body) = app
        .call(
            "/files.v1.FileService/CreateUpload",
            &alice,
            json!({
                "tenantId": tenant_id,
                "purpose": "report",
                "contentType": "text/csv",
                "sizeBytes": 1,
                "sha256Base64": sha256_b64(b"x")
            }),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        error_reason(&body).as_deref(),
        Some(ERROR_REASON_UNKNOWN_PURPOSE)
    );
}

#[tokio::test]
async fn put_bytes_and_read_bytes_enforce_policy_isolation_and_limits() {
    let app = TestApp::new().await;
    let Some(base_store) = build_test_store(&app).await else {
        eprintln!("skipping S3 integration test (FILES_BUCKET_NAME/FILES_S3_ENDPOINT not set)");
        return;
    };
    let mut policies = FilePolicyRegistry::with_defaults();
    policies.register(
        "csv-import",
        FilePurposePolicy {
            content_types: vec!["text/csv"],
            max_bytes: 1024,
        },
    );
    let store = base_store.with_policies(policies);

    let alice = TestUser::new("user-files-srv-a", "files-srv-a@example.com");
    let bob = TestUser::new("user-files-srv-b", "files-srv-b@example.com");
    let tenant_a = ensure_tenant(&app, &alice).await;
    let tenant_b = ensure_tenant(&app, &bob).await;

    let csv = b"id,name\n1,alice\n".to_vec();
    let rec = store
        .put_bytes(PutFileInput {
            tenant_id: tenant_a,
            user_id: alice.id.clone(),
            purpose: "csv-import".to_string(),
            content_type: "text/csv".to_string(),
            original_filename: Some("users.csv".to_string()),
            bytes: csv.clone(),
        })
        .await
        .unwrap();
    assert_eq!(rec.status, "verified");
    assert_eq!(rec.original_filename.as_deref(), Some("users.csv"));

    // Read back inside tenant A.
    let (meta, read_back) = store.read_bytes(tenant_a, rec.id, 1024).await.unwrap();
    assert_eq!(meta.id, rec.id);
    assert_eq!(read_back, csv);

    // Compatible with require_verified_file in a domain transaction.
    let mut tx = db::begin_tenant_tx(&app.pool, tenant_a).await.unwrap();
    let locked = require_verified_file(&mut tx, tenant_a, rec.id, "csv-import")
        .await
        .unwrap();
    assert_eq!(locked.id, rec.id);
    tx.commit().await.unwrap();

    // Cross-tenant isolation: Tenant B cannot read Tenant A's file.
    let cross = store.read_bytes(tenant_b, rec.id, 1024).await.unwrap_err();
    assert_eq!(cross.code, ConnectCode::NotFound);

    // max_bytes guard rejects oversized reads.
    let too_big = store.read_bytes(tenant_a, rec.id, 4).await.unwrap_err();
    assert_eq!(too_big.code, ConnectCode::InvalidArgument);
    assert_eq!(
        error_reason(&json!({ "details": too_big.details })).as_deref(),
        Some(ERROR_REASON_TOO_LARGE)
    );

    // Content that is not what the row says is a fault of the server, not of the request.
    for column in [
        "size_bytes = size_bytes + 1",
        "sha256_base64 = repeat('A', 43) || '='",
    ] {
        let mut tx = db::begin_tenant_tx(&app.pool, tenant_a).await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE app.files SET {column} WHERE id = $1"
        )))
        .bind(rec.id)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        let (res, log) = common::logged(store.read_bytes(tenant_a, rec.id, 1024)).await;
        assert_eq!(res.unwrap_err().code, ConnectCode::Internal, "{column}");
        assert!(log.contains("does not match"), "{log}");
        let mut tx = db::begin_tenant_tx(&app.pool, tenant_a).await.unwrap();
        sqlx::query("UPDATE app.files SET size_bytes = $2, sha256_base64 = $3 WHERE id = $1")
            .bind(rec.id)
            .bind(rec.size_bytes)
            .bind(&rec.sha256_base64)
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }

    // Magic-byte check rejects mismatched bytes in put_bytes.
    let bad_pdf = store
        .put_bytes(PutFileInput {
            tenant_id: tenant_a,
            user_id: alice.id,
            purpose: "attachment".to_string(),
            content_type: "application/pdf".to_string(),
            original_filename: Some("fake.pdf".to_string()),
            bytes: b"not a pdf".to_vec(),
        })
        .await
        .unwrap_err();
    assert_eq!(bad_pdf.code, ConnectCode::InvalidArgument);
    assert_eq!(
        error_reason(&json!({ "details": bad_pdf.details })).as_deref(),
        Some(ERROR_REASON_TYPE_MISMATCH)
    );
}
