//! Files for the tests of domains that store file IDs. Add `mod files;` next to `mod common;`.
//! See "Testing a Domain That Stores Files" in `docs/modules/files.md`.

// Every test file compiles its own copy of this module and rarely uses all of it.
#![allow(dead_code)]

use axum::http::StatusCode;
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use http::{Method, Request, Uri};
use http_body_util::{BodyExt as _, Full};
use hyper::body::Bytes;
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use sha2::{Digest as _, Sha256};
use uuid::Uuid;

use agent_ready_app_api::env_file::env_or_dotenv_for_tests;
use agent_ready_app_api::files::{FileStore, FileStoreSettings, PutFileInput};

use crate::common::{self, TestApp, TestUser};

/// The start of a 1x1 PNG, which is all that the API looks at.
pub const VALID_PNG: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89";

pub fn sha256_b64(bytes: &[u8]) -> String {
    STANDARD.encode(Sha256::digest(bytes))
}

/// The store that the API uses, or `None` if `apps/api/.env` does not set up the local S3 server.
pub async fn build_test_store(app: &TestApp) -> Option<FileStore> {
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

/// Stores a verified file, as if `user` had uploaded it, and returns the ID that the RPC of a domain takes.
pub async fn store_file(
    app: &TestApp,
    tenant_id: Uuid,
    user: &TestUser,
    purpose: &str,
    content_type: &str,
    filename: &str,
    bytes: &[u8],
) -> Uuid {
    let store = build_test_store(app).await.expect(
        "FILES_BUCKET_NAME and FILES_S3_ENDPOINT are not set: copy them from apps/api/.env.example to .env",
    );
    let file = PutFileInput {
        tenant_id,
        user_id: user.id.clone(),
        purpose: purpose.to_string(),
        content_type: content_type.to_string(),
        original_filename: Some(filename.to_string()),
        bytes: bytes.to_vec(),
    };
    store.put_bytes(file).await.expect("store the file").id
}

/// What `CreateUpload` answers for a file of this type and size, to test the policy of a purpose.
pub async fn request_upload(
    app: &TestApp,
    tenant_id: Uuid,
    user: &TestUser,
    purpose: &str,
    content_type: &str,
    size_bytes: usize,
) -> (StatusCode, Value) {
    app.call(
        "/files.v1.FileService/CreateUpload",
        user,
        json!({
            "tenantId": tenant_id,
            "purpose": purpose,
            "contentType": content_type,
            "sizeBytes": size_bytes,
            "sha256Base64": sha256_b64(b"")
        }),
    )
    .await
}

/// What a browser gets from a link: the bytes, and the header that makes it save them as a file.
pub async fn open_link(url: &str) -> (Vec<u8>, Option<String>) {
    let res = http_response(Method::GET, url, &[], Vec::new()).await;
    assert_eq!(res.status(), http::StatusCode::OK);
    let disposition = res
        .headers()
        .get(http::header::CONTENT_DISPOSITION)
        .map(|value| value.to_str().unwrap().to_string());
    (res.into_body(), disposition)
}

/// Sends a request to a presigned link.
pub async fn http_response(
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
