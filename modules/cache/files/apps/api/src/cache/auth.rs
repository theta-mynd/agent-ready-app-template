use std::fmt;
use std::pin::Pin;
use std::time::{Duration, SystemTime};

use aws_credential_types::provider::{ProvideCredentials, SharedCredentialsProvider};
use aws_credential_types::Credentials;
use aws_sigv4::http_request::{
    sign, PercentEncodingMode, SignableBody, SignableRequest, SignatureLocation, SigningSettings,
};
use aws_sigv4::sign::v4;
use aws_smithy_runtime_api::client::identity::Identity;
use futures_util::stream;
use redis::{BasicAuth, ErrorKind, RedisError, RedisResult, StreamingCredentialsProvider};
use thiserror::Error;

use super::{IAM_TOKEN_REFRESH_INTERVAL, IAM_TOKEN_RETRY_INTERVAL, IAM_TOKEN_TTL};

const ELASTICACHE_SERVICE_NAME: &str = "elasticache";
const HTTP_SCHEME_PREFIX: &str = "http://";

#[derive(Debug, Error)]
pub enum CacheAuthError {
    #[error("invalid IAM auth parameter {name}: {reason}")]
    InvalidConfig { name: &'static str, reason: String },
    #[error("failed to load AWS credentials: {0}")]
    Credentials(String),
    #[error("failed to build ElastiCache IAM auth token request: {0}")]
    Build(String),
    #[error("failed to sign ElastiCache IAM auth token: {0}")]
    Sign(String),
}

/// Generates a SigV4-presigned authentication token for Amazon ElastiCache Serverless with IAM
/// authentication.
///
/// Format per AWS ElastiCache documentation (`auth-iam.html`):
/// `<cache-name-lower>/?Action=connect&ResourceType=ServerlessCache&User=<user>&X-Amz-...`
///
/// The returned string is passed as the Valkey `AUTH`/`HELLO` password alongside `user_id`.
pub fn sign_iam_auth_token(
    cache_name: &str,
    user_id: &str,
    region: &str,
    credentials: &Credentials,
    now: SystemTime,
) -> Result<String, CacheAuthError> {
    let cache_name = cache_name.trim();
    if cache_name.is_empty() {
        return Err(CacheAuthError::InvalidConfig {
            name: "cache_name",
            reason: "must not be empty".to_string(),
        });
    }
    let user_id = user_id.trim();
    if user_id.is_empty() {
        return Err(CacheAuthError::InvalidConfig {
            name: "user_id",
            reason: "must not be empty".to_string(),
        });
    }
    let region = region.trim();
    if region.is_empty() {
        return Err(CacheAuthError::InvalidConfig {
            name: "region",
            reason: "must not be empty".to_string(),
        });
    }

    // ElastiCache lowercases cache names at creation time and verifies the lowercase host.
    let cache_name_lower = cache_name.to_ascii_lowercase();
    let encoded_user = encode_query_component(user_id);
    let unsigned_url = format!(
        "{HTTP_SCHEME_PREFIX}{cache_name_lower}/?Action=connect&ResourceType=ServerlessCache&User={encoded_user}"
    );

    let mut request = http::Request::builder()
        .method("GET")
        .uri(&unsigned_url)
        .body(())
        .map_err(|err| CacheAuthError::Build(err.to_string()))?;

    let identity: Identity = credentials.clone().into();
    let mut settings = SigningSettings::default();
    settings.signature_location = SignatureLocation::QueryParams;
    settings.percent_encoding_mode = PercentEncodingMode::Single;
    settings.expires_in = Some(IAM_TOKEN_TTL);

    let signing_params = v4::SigningParams::builder()
        .identity(&identity)
        .region(region)
        .name(ELASTICACHE_SERVICE_NAME)
        .time(now)
        .settings(settings)
        .build()
        .map_err(|err| CacheAuthError::Sign(err.to_string()))?
        .into();

    let signable = SignableRequest::new(
        "GET",
        &unsigned_url,
        std::iter::empty(),
        SignableBody::Bytes(&[]),
    )
    .map_err(|err| CacheAuthError::Sign(err.to_string()))?;

    let (instructions, _signature) = sign(signable, &signing_params)
        .map_err(|err| CacheAuthError::Sign(err.to_string()))?
        .into_parts();
    instructions.apply_to_request_http1x(&mut request);

    let signed_uri = request.uri().to_string();
    signed_uri
        .strip_prefix(HTTP_SCHEME_PREFIX)
        .map(str::to_string)
        .ok_or_else(|| {
            CacheAuthError::Build("signed URI unexpectedly lost http:// prefix".to_string())
        })
}

fn encode_query_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => {
                out.push('%');
                out.push(HEX_UPPER[(byte >> 4) as usize] as char);
                out.push(HEX_UPPER[(byte & 0x0F) as usize] as char);
            }
        }
    }
    out
}

const HEX_UPPER: &[u8; 16] = b"0123456789ABCDEF";

/// Streaming credentials provider that refreshes ElastiCache Serverless IAM SigV4 tokens so
/// cluster connections automatically re-authenticate before the 15-minute token expiry and the
/// 12-hour connection limit.
#[derive(Clone)]
pub struct ElastiCacheIamCredentialsProvider {
    cache_name: String,
    user_id: String,
    region: String,
    credentials_provider: SharedCredentialsProvider,
    refresh_interval: Duration,
}

impl fmt::Debug for ElastiCacheIamCredentialsProvider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ElastiCacheIamCredentialsProvider")
            .field("cache_name", &self.cache_name)
            .field("user_id", &self.user_id)
            .field("region", &self.region)
            .field("refresh_interval", &self.refresh_interval)
            .finish_non_exhaustive()
    }
}

impl ElastiCacheIamCredentialsProvider {
    pub fn new(
        cache_name: impl Into<String>,
        user_id: impl Into<String>,
        region: impl Into<String>,
        credentials_provider: SharedCredentialsProvider,
    ) -> Self {
        Self {
            cache_name: cache_name.into().trim().to_ascii_lowercase(),
            user_id: user_id.into().trim().to_string(),
            region: region.into().trim().to_string(),
            credentials_provider,
            refresh_interval: IAM_TOKEN_REFRESH_INTERVAL,
        }
    }

    pub fn with_refresh_interval(mut self, interval: Duration) -> Self {
        self.refresh_interval = interval;
        self
    }

    async fn next_auth(&self) -> Result<BasicAuth, CacheAuthError> {
        let credentials = self
            .credentials_provider
            .provide_credentials()
            .await
            .map_err(|err| CacheAuthError::Credentials(err.to_string()))?;
        let token = sign_iam_auth_token(
            &self.cache_name,
            &self.user_id,
            &self.region,
            &credentials,
            SystemTime::now(),
        )?;
        Ok(BasicAuth::new(self.user_id.clone(), token))
    }
}

impl StreamingCredentialsProvider for ElastiCacheIamCredentialsProvider {
    fn subscribe(
        &self,
    ) -> Pin<Box<dyn futures_util::Stream<Item = RedisResult<BasicAuth>> + Send + 'static>> {
        let provider = self.clone();
        Box::pin(stream::unfold(
            (provider, true),
            |(provider, is_initial)| async move {
                if is_initial {
                    let result = provider.next_auth().await.map_err(|err| {
                        RedisError::from((
                            ErrorKind::AuthenticationFailed,
                            "ElastiCache IAM token signing failed",
                            err.to_string(),
                        ))
                    });
                    return Some((result, (provider, false)));
                }

                let mut wait = provider.refresh_interval;
                loop {
                    tokio::time::sleep(wait).await;
                    match provider.next_auth().await {
                        Ok(auth) => return Some((Ok(auth), (provider, false))),
                        Err(err) => {
                            tracing::warn!(
                                error = %err,
                                retry_secs = IAM_TOKEN_RETRY_INTERVAL.as_secs(),
                                "failed to refresh ElastiCache IAM auth token; retrying"
                            );
                            wait = IAM_TOKEN_RETRY_INTERVAL;
                        }
                    }
                }
            },
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, UNIX_EPOCH};

    fn test_creds(session_token: Option<&str>) -> Credentials {
        Credentials::new(
            "AKIAIOSFODNN7EXAMPLE",
            "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            session_token.map(str::to_string),
            None,
            "unit-test",
        )
    }

    #[test]
    fn signs_serverless_iam_token_with_required_query_params() {
        let now = UNIX_EPOCH + Duration::from_secs(1_735_689_600);
        let token = sign_iam_auth_token(
            "My-App-Dev-Cache",
            "my-app-dev-api",
            "ap-northeast-1",
            &test_creds(None),
            now,
        )
        .expect("token should sign");

        assert!(token.starts_with("my-app-dev-cache/?"));
        assert!(!token.contains("http://"));
        assert!(token.contains("Action=connect"));
        assert!(token.contains("ResourceType=ServerlessCache"));
        assert!(token.contains("User=my-app-dev-api"));
        assert!(token.contains("X-Amz-Algorithm=AWS4-HMAC-SHA256"));
        assert!(token.contains("X-Amz-Expires=900"));
        assert!(token.contains("X-Amz-SignedHeaders=host"));
        assert!(token.contains("X-Amz-Signature="));
        assert!(token.contains("ap-northeast-1%2Felasticache%2Faws4_request"));
        assert!(!token.contains("X-Amz-Security-Token"));
    }

    #[test]
    fn includes_security_token_for_temporary_credentials() {
        let now = UNIX_EPOCH + Duration::from_secs(1_735_689_600);
        let token = sign_iam_auth_token(
            "app-cache",
            "api-user",
            "ap-northeast-1",
            &test_creds(Some("temp-token+1/2==")),
            now,
        )
        .expect("token should sign");

        assert!(token.contains("X-Amz-Security-Token=temp-token%2B1%2F2%3D%3D"));
    }

    #[test]
    fn rejects_empty_parameters() {
        let creds = test_creds(None);
        assert!(matches!(
            sign_iam_auth_token("  ", "user", "ap-northeast-1", &creds, UNIX_EPOCH),
            Err(CacheAuthError::InvalidConfig {
                name: "cache_name",
                ..
            })
        ));
        assert!(matches!(
            sign_iam_auth_token("cache", "", "ap-northeast-1", &creds, UNIX_EPOCH),
            Err(CacheAuthError::InvalidConfig {
                name: "user_id",
                ..
            })
        ));
        assert!(matches!(
            sign_iam_auth_token("cache", "user", "", &creds, UNIX_EPOCH),
            Err(CacheAuthError::InvalidConfig { name: "region", .. })
        ));
    }

    #[test]
    fn debug_does_not_leak_credentials_or_tokens() {
        let provider = ElastiCacheIamCredentialsProvider::new(
            "app-cache",
            "api-user",
            "ap-northeast-1",
            SharedCredentialsProvider::new(test_creds(Some("super-secret-token"))),
        );
        let debug = format!("{provider:?}");
        assert!(debug.contains("app-cache"));
        assert!(debug.contains("api-user"));
        assert!(!debug.contains("super-secret-token"));
        assert!(!debug.contains("wJalrXUtnFEMI"));
    }
}
