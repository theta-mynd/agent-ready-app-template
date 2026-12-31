pub mod auth;
pub mod store;

use std::time::Duration;

use thiserror::Error;
use uuid::Uuid;

pub use auth::{sign_iam_auth_token, CacheAuthError, ElastiCacheIamCredentialsProvider};
pub use store::{CacheIamAuth, CacheSettings, CacheStore};

/// Default per-command deadline. Well below the web BFF's 10s RPC timeout so a slow cache never
/// stalls a user request.
pub const DEFAULT_OPERATION_TIMEOUT: Duration = Duration::from_millis(500);

/// Default limit of opening a cluster connection (credentials, TCP, TLS, `AUTH`, slot discovery).
/// AWS recommends at least 5 seconds with TLS. Requests wait at most the per-command deadline.
pub const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

/// Cooldown after a connection or operation failure before attempting to reconnect.
pub const DEFAULT_RECONNECT_COOLDOWN: Duration = Duration::from_secs(5);

/// Lifetime of the `?`-prefixed in-flight marker planted by `SET ... NX GET PX`.
pub const MARKER_TTL: Duration = Duration::from_secs(10);

/// Maximum number of keys kept for retry while Valkey does not confirm their `DEL`.
pub const MAX_PENDING_FORGETS: usize = 10_000;

/// Maximum byte length of the caller-supplied key portion (excluding the `<tenant_id>:` prefix).
pub const MAX_KEY_BYTES: usize = 256;

/// Maximum encoded value size stored in Valkey (including the `=` type-tag byte).
pub const MAX_VALUE_BYTES: usize = 512 * 1024;

/// Maximum lifetime of an ElastiCache IAM authentication token (15 minutes).
pub const IAM_TOKEN_TTL: Duration = Duration::from_secs(900);

/// Refresh cadence for streaming IAM re-authentication (10 minutes — safely inside both the
/// 15-minute token validity window and the 12-hour connection re-auth limit).
pub const IAM_TOKEN_REFRESH_INTERVAL: Duration = Duration::from_secs(600);

/// Retry delay after a transient background IAM credential refresh failure.
pub(crate) const IAM_TOKEN_RETRY_INTERVAL: Duration = Duration::from_secs(30);

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum CacheKeyError {
    #[error("cache key must not be empty")]
    Empty,
    #[error("cache key exceeds {max} bytes")]
    TooLong { max: usize },
    #[error("cache key must not contain whitespace or control characters")]
    InvalidCharacters,
}

/// Builds the tenant-scoped Valkey key `<tenant_id>:<key>`.
///
/// The tenant ID is always the prefix so entries of different tenants cannot collide or be
/// forgotten across tenants. Hash tags (`{...}`) are intentionally avoided to prevent hot shards.
pub fn cache_key(tenant_id: Uuid, key: &str) -> Result<String, CacheKeyError> {
    if key.is_empty() {
        return Err(CacheKeyError::Empty);
    }
    if key.len() > MAX_KEY_BYTES {
        return Err(CacheKeyError::TooLong { max: MAX_KEY_BYTES });
    }
    if key.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(CacheKeyError::InvalidCharacters);
    }
    Ok(format!("{tenant_id}:{key}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_key_prefixes_with_tenant_id() {
        let tenant = Uuid::nil();
        assert_eq!(
            cache_key(tenant, "dashboard:summary").unwrap(),
            "00000000-0000-0000-0000-000000000000:dashboard:summary"
        );
    }

    #[test]
    fn cache_key_rejects_empty_oversized_whitespace_and_control_chars() {
        let tenant = Uuid::new_v4();
        assert_eq!(cache_key(tenant, ""), Err(CacheKeyError::Empty));
        assert_eq!(
            cache_key(tenant, &"a".repeat(MAX_KEY_BYTES + 1)),
            Err(CacheKeyError::TooLong { max: MAX_KEY_BYTES })
        );
        assert_eq!(
            cache_key(tenant, "a b"),
            Err(CacheKeyError::InvalidCharacters)
        );
        assert_eq!(
            cache_key(tenant, "a\nb"),
            Err(CacheKeyError::InvalidCharacters)
        );
        assert_eq!(
            cache_key(tenant, "a\x7fb"),
            Err(CacheKeyError::InvalidCharacters)
        );
        assert!(cache_key(tenant, &"a".repeat(MAX_KEY_BYTES)).is_ok());
    }
}
