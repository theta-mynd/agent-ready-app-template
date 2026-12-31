pub mod gc;
pub mod rpc;
pub mod store;

use std::collections::HashMap;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use uuid::Uuid;

use crate::connect::ConnectError;

pub use gc::{run_gc_pass, spawn_gc_worker, GcReport};
pub use store::{
    require_verified_file, CreateUploadInput, FileRecord, FileStore, FileStoreSettings,
    PresignedUpload, PutFileInput, VerifiedFile,
};

/// Lifetime of presigned `PUT` and `GET` links (5 minutes).
pub const PRESIGN_TTL: Duration = Duration::from_secs(300);

/// Per-operation S3 timeout kept below `apps/web`'s 10 s RPC limit.
pub const S3_OPERATION_TIMEOUT: Duration = Duration::from_secs(8);

/// Default daily GC cadence (24 hours; `0` disables background GC).
pub const DEFAULT_GC_INTERVAL_SECS: u64 = 86_400;

/// Default minimum age before an unreferenced `app.files` row becomes eligible for GC (24 hours).
pub const DEFAULT_GC_MIN_AGE_SECS: u64 = 86_400;

/// Smallest accepted minimum age. A file has to outlive its upload link: an object that arrives after
/// its row is gone would stay in the bucket forever.
pub const MIN_GC_MIN_AGE_SECS: u64 = 2 * PRESIGN_TTL.as_secs();

/// Maximum allowed length (in Unicode scalar values) of a sanitized original filename.
pub const MAX_FILENAME_CHARS: usize = 255;

pub const ERROR_REASON_UNKNOWN_PURPOSE: &str = "file_unknown_purpose";
pub const ERROR_REASON_WRONG_TYPE: &str = "file_wrong_type";
pub const ERROR_REASON_TOO_LARGE: &str = "file_too_large";
pub const ERROR_REASON_MISSING: &str = "file_missing";
pub const ERROR_REASON_TYPE_MISMATCH: &str = "file_type_mismatch";

/// Sole generator of S3 object keys in this module so keys can never escape a tenant prefix.
pub fn object_key(tenant_id: Uuid, file_id: Uuid) -> String {
    format!("files/{tenant_id}/{file_id}")
}

#[derive(Debug, Clone)]
pub struct FilePurposePolicy {
    pub content_types: Vec<&'static str>,
    pub max_bytes: i64,
}

#[derive(Debug, Clone)]
pub struct FilePolicyRegistry {
    policies: HashMap<String, FilePurposePolicy>,
}

impl FilePolicyRegistry {
    pub fn with_defaults() -> Self {
        let mut registry = Self {
            policies: HashMap::new(),
        };
        registry.register(
            "avatar",
            FilePurposePolicy {
                content_types: vec!["image/png", "image/jpeg", "image/webp"],
                max_bytes: 5 * 1024 * 1024,
            },
        );
        registry.register(
            "attachment",
            FilePurposePolicy {
                content_types: vec![
                    "image/png",
                    "image/jpeg",
                    "image/webp",
                    "image/gif",
                    "application/pdf",
                ],
                max_bytes: 20 * 1024 * 1024,
            },
        );
        registry
    }

    pub fn register(&mut self, purpose: impl Into<String>, policy: FilePurposePolicy) {
        self.policies.insert(purpose.into(), policy);
    }

    pub fn validate(
        &self,
        purpose: &str,
        content_type: &str,
        size_bytes: i64,
    ) -> Result<(String, String), ConnectError> {
        let purpose = purpose.trim();
        let Some(policy) = self.policies.get(purpose) else {
            return Err(ConnectError::invalid_argument(format!(
                "unknown file purpose '{purpose}'"
            ))
            .with_reason(ERROR_REASON_UNKNOWN_PURPOSE));
        };
        let normalized_type = normalize_content_type(content_type);
        if !policy.content_types.contains(&normalized_type.as_str()) {
            return Err(ConnectError::invalid_argument(format!(
                "content type '{normalized_type}' is not allowed for purpose '{purpose}'"
            ))
            .with_reason(ERROR_REASON_WRONG_TYPE));
        }
        if size_bytes <= 0 {
            return Err(ConnectError::invalid_argument(
                "size_bytes must be greater than 0",
            ));
        }
        if size_bytes > policy.max_bytes {
            return Err(ConnectError::invalid_argument(format!(
                "file size {size_bytes} exceeds maximum {} bytes for purpose '{purpose}'",
                policy.max_bytes
            ))
            .with_reason(ERROR_REASON_TOO_LARGE));
        }
        Ok((purpose.to_string(), normalized_type))
    }

    /// The same check for a file that the API makes itself. It may also use a purpose without a policy:
    /// `CreateUpload` refuses such a purpose, so no user can upload a file that passes for one of the API.
    pub fn validate_server_file(
        &self,
        purpose: &str,
        content_type: &str,
        size_bytes: i64,
    ) -> Result<(String, String), ConnectError> {
        if self.policies.contains_key(purpose.trim()) {
            return self.validate(purpose, content_type, size_bytes);
        }
        if size_bytes <= 0 {
            return Err(ConnectError::invalid_argument("file must not be empty"));
        }
        Ok((
            purpose.trim().to_string(),
            normalize_content_type(content_type),
        ))
    }
}

/// The media type in lower case, without parameters such as `charset`.
fn normalize_content_type(raw: &str) -> String {
    raw.split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

pub fn validate_sha256_base64(raw: &str) -> Result<String, ConnectError> {
    let trimmed = raw.trim();
    let decoded = STANDARD
        .decode(trimmed)
        .map_err(|_| ConnectError::invalid_argument("sha256_base64 must be valid base64"))?;
    if decoded.len() != 32 {
        return Err(ConnectError::invalid_argument(
            "sha256_base64 must decode to exactly 32 bytes",
        ));
    }
    Ok(trimmed.to_string())
}

/// Checks whether the first bytes of an uploaded object match its declared MIME type. Types without
/// a signature here, such as `text/csv`, pass: the policy of the purpose allows them.
pub fn matches_magic_bytes(content_type: &str, bytes: &[u8]) -> bool {
    match content_type {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => {
            bytes.len() >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff
        }
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        "application/pdf" => bytes.starts_with(b"%PDF-"),
        "application/zip" => bytes.starts_with(b"PK\x03\x04") || bytes.starts_with(b"PK\x05\x06"),
        // .docx, .xlsx, .pptx
        office if office.starts_with("application/vnd.openxmlformats-officedocument.") => {
            bytes.starts_with(b"PK\x03\x04")
        }
        _ => true,
    }
}

pub fn parse_content_range_total(header: &str) -> Option<i64> {
    let (_, total) = header.trim().rsplit_once('/')?;
    if total == "*" {
        return None;
    }
    total.trim().parse::<i64>().ok()
}

/// Strips directory components and control characters from a filename. A user cannot do much about a
/// line break in the name of a file, so it does not refuse the upload. Returns `Ok(None)` when nothing
/// is left of an empty name. Rejects `.` / `..`, and names longer than [`MAX_FILENAME_CHARS`].
pub fn sanitize_filename(raw: &str) -> Result<Option<String>, ConnectError> {
    let printable: String = raw.chars().filter(|c| !c.is_control()).collect();
    let trimmed = printable.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let base = trimmed.rsplit(['/', '\\']).next().unwrap_or("").trim();
    if base.is_empty() || base == "." || base == ".." {
        return Err(ConnectError::invalid_argument("invalid filename"));
    }
    if base.chars().count() > MAX_FILENAME_CHARS {
        return Err(ConnectError::invalid_argument(format!(
            "filename must be at most {MAX_FILENAME_CHARS} characters"
        )));
    }
    Ok(Some(base.to_string()))
}

fn is_rfc5987_attr_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric()
        || matches!(
            byte,
            b'!' | b'#' | b'$' | b'&' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~'
        )
}

/// Builds a safe `Content-Disposition: attachment` header value with both an ASCII
/// fallback `filename="..."` and RFC 5987 UTF-8 `filename*=UTF-8''...`.
pub fn content_disposition_attachment(filename: &str) -> Result<String, ConnectError> {
    let clean = sanitize_filename(filename)?
        .ok_or_else(|| ConnectError::invalid_argument("filename must not be empty"))?;
    let mut ascii = String::with_capacity(clean.len());
    for ch in clean.chars() {
        if ch.is_ascii() && !ch.is_ascii_control() && ch != '"' && ch != '\\' && ch != ';' {
            ascii.push(ch);
        } else if ch != '"' && ch != '\\' && ch != ';' {
            ascii.push('_');
        }
    }
    let ascii = ascii.trim();
    let fallback = if ascii.is_empty() { "download" } else { ascii };

    let mut encoded = String::with_capacity(clean.len());
    for &byte in clean.as_bytes() {
        if is_rfc5987_attr_char(byte) {
            encoded.push(byte as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    Ok(format!(
        "attachment; filename=\"{fallback}\"; filename*=UTF-8''{encoded}"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn object_key_uses_tenant_and_file_uuids() {
        let tenant = Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap();
        let file = Uuid::parse_str("22222222-2222-4222-8222-222222222222").unwrap();
        assert_eq!(
            object_key(tenant, file),
            "files/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"
        );
    }

    #[test]
    fn magic_bytes_match_supported_media_types() {
        assert!(matches_magic_bytes(
            "image/png",
            b"\x89PNG\r\n\x1a\n\x00\x00"
        ));
        assert!(!matches_magic_bytes("image/png", b"not a png"));
        assert!(matches_magic_bytes("image/jpeg", b"\xff\xd8\xff\xe0"));
        assert!(matches_magic_bytes("image/gif", b"GIF89a\x01\x00"));
        assert!(matches_magic_bytes(
            "image/webp",
            b"RIFF\x00\x00\x00\x00WEBP"
        ));
        assert!(matches_magic_bytes("application/pdf", b"%PDF-1.7\n"));
        assert!(!matches_magic_bytes("application/pdf", b"hello"));
        let xlsx = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
        assert!(matches_magic_bytes(xlsx, b"PK\x03\x04\x14\x00"));
        assert!(!matches_magic_bytes(xlsx, b"hello"));
        assert!(matches_magic_bytes("text/csv", b"id,name\n"));
    }

    #[test]
    fn policy_registry_rejects_unknown_wrong_type_and_oversized() {
        let registry = FilePolicyRegistry::with_defaults();
        assert!(registry.validate("avatar", "image/png", 1024).is_ok());
        assert!(registry.validate("missing", "image/png", 1024).is_err());
        assert!(registry
            .validate("avatar", "application/pdf", 1024)
            .is_err());
        assert!(registry
            .validate("avatar", "image/png", 6 * 1024 * 1024)
            .is_err());
    }

    #[test]
    fn sha256_base64_validates_32_byte_digest() {
        let valid = STANDARD.encode([0u8; 32]);
        assert_eq!(validate_sha256_base64(&valid).unwrap(), valid);
        assert!(validate_sha256_base64("not-valid").is_err());
        assert!(validate_sha256_base64(&STANDARD.encode([0u8; 16])).is_err());
    }

    #[test]
    fn content_range_total_parses_standard_header() {
        assert_eq!(parse_content_range_total("bytes 0-31/1234"), Some(1234));
        assert_eq!(parse_content_range_total("bytes 0-7/8"), Some(8));
        assert_eq!(parse_content_range_total("bytes */*"), None);
    }

    #[test]
    fn sanitize_filename_strips_paths_and_control_characters() {
        assert_eq!(sanitize_filename("").unwrap(), None);
        assert_eq!(sanitize_filename("   ").unwrap(), None);
        assert_eq!(
            sanitize_filename("/tmp/dir/report.pdf").unwrap().as_deref(),
            Some("report.pdf")
        );
        assert_eq!(
            sanitize_filename(r"C:\Users\alice\売上表.xlsx")
                .unwrap()
                .as_deref(),
            Some("売上表.xlsx")
        );
        assert_eq!(
            sanitize_filename("line\r\nbreak\0.pdf").unwrap().as_deref(),
            Some("linebreak.pdf")
        );
        assert_eq!(sanitize_filename("\r\n").unwrap(), None);
        assert!(sanitize_filename("..").is_err());
        assert!(sanitize_filename(".").is_err());
        assert!(sanitize_filename(&"a".repeat(MAX_FILENAME_CHARS + 1)).is_err());
    }

    #[test]
    fn content_disposition_attachment_encodes_ascii_and_utf8() {
        assert_eq!(
            content_disposition_attachment("report.pdf").unwrap(),
            "attachment; filename=\"report.pdf\"; filename*=UTF-8''report.pdf"
        );
        assert_eq!(
            content_disposition_attachment("a \"quoted\"; name.txt").unwrap(),
            "attachment; filename=\"a quoted name.txt\"; filename*=UTF-8''a%20%22quoted%22%3B%20name.txt"
        );
        let ja = content_disposition_attachment("請求書.pdf").unwrap();
        assert!(ja.starts_with("attachment; filename=\"___.pdf\"; filename*=UTF-8''"));
        assert!(ja.ends_with(".pdf"));
    }
}
