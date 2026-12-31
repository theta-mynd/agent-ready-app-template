use std::collections::HashSet;
use std::fmt;
use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, Instant};

use aws_credential_types::provider::SharedCredentialsProvider;
use futures_util::future::join_all;
use redis::cluster::ClusterClientBuilder;
use redis::cluster_async::ClusterConnection;
use serde::de::DeserializeOwned;
use serde::Serialize;
use tokio::sync::{Mutex, RwLock};
use uuid::Uuid;

use super::auth::ElastiCacheIamCredentialsProvider;
use super::{
    cache_key, DEFAULT_CONNECT_TIMEOUT, DEFAULT_OPERATION_TIMEOUT, DEFAULT_RECONNECT_COOLDOWN,
    MARKER_TTL, MAX_VALUE_BYTES,
};

const VALUE_PREFIX: u8 = b'=';
const MARKER_PREFIX: u8 = b'?';

/// AWS IAM authentication settings for ElastiCache Serverless for Valkey.
#[derive(Debug, Clone)]
pub struct CacheIamAuth {
    pub cluster_name: String,
    pub user_id: String,
    pub region: String,
}

#[derive(Debug, Clone)]
pub struct CacheSettings {
    pub endpoint: String,
    pub port: u16,
    pub tls: bool,
    pub iam_auth: Option<CacheIamAuth>,
    pub op_timeout: Duration,
    pub connect_timeout: Duration,
    pub reconnect_cooldown: Duration,
    pub marker_ttl: Duration,
}

impl CacheSettings {
    pub fn new(
        endpoint: impl Into<String>,
        port: u16,
        tls: bool,
        iam_auth: Option<CacheIamAuth>,
    ) -> Self {
        Self {
            endpoint: endpoint.into(),
            port,
            tls,
            iam_auth,
            op_timeout: DEFAULT_OPERATION_TIMEOUT,
            connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            reconnect_cooldown: DEFAULT_RECONNECT_COOLDOWN,
            marker_ttl: MARKER_TTL,
        }
    }
}

enum ConnectionState {
    Connected(ClusterConnection),
    Disconnected { next_retry_at: Instant },
}

struct ActiveCache {
    client: redis::cluster::ClusterClient,
    state: RwLock<ConnectionState>,
    connect_lock: Mutex<()>,
    op_timeout: Duration,
    connect_timeout: Duration,
    reconnect_cooldown: Duration,
    marker_ttl: Duration,
}

/// Shared Valkey cluster-mode cache with marker-based stale-write prevention.
///
/// Every failure, timeout, serialization error, or outage degrades gracefully: `get_or` calls
/// `make` and returns its result, and `forget` logs a warning and returns without error.
#[derive(Clone)]
pub struct CacheStore {
    inner: Option<Arc<ActiveCache>>,
}

impl fmt::Debug for CacheStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CacheStore")
            .field("enabled", &self.inner.is_some())
            .finish()
    }
}

impl CacheStore {
    /// Returns a no-op cache that always invokes `make` without touching the network.
    pub fn disabled() -> Self {
        Self { inner: None }
    }

    pub fn is_enabled(&self) -> bool {
        self.inner.is_some()
    }

    /// Configures the Valkey cluster client lazily (does not open a TCP connection at startup, so
    /// an unreachable cache never prevents the API from booting).
    pub async fn from_settings(
        settings: CacheSettings,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        if settings.tls {
            let _ = rustls::crypto::ring::default_provider().install_default();
        }

        let scheme = if settings.tls { "rediss" } else { "redis" };
        let seed_url = format!("{scheme}://{}:{}", settings.endpoint, settings.port);
        let mut builder = ClusterClientBuilder::new(vec![seed_url])
            .connection_timeout(settings.connect_timeout)
            .response_timeout(settings.op_timeout)
            .overall_response_timeout(Some(settings.op_timeout))
            .retries(1);

        if let Some(iam) = settings.iam_auth {
            let http_client = aws_smithy_http_client::Builder::new()
                .tls_provider(aws_smithy_http_client::tls::Provider::Rustls(
                    aws_smithy_http_client::tls::rustls_provider::CryptoMode::Ring,
                ))
                .build_https();
            let shared_config = aws_config::defaults(aws_config::BehaviorVersion::latest())
                .region(aws_config::Region::new(iam.region.clone()))
                .http_client(http_client)
                .load()
                .await;
            let creds_provider: SharedCredentialsProvider = shared_config
                .credentials_provider()
                .ok_or("AWS credentials provider unavailable for ElastiCache IAM auth")?;
            let provider = ElastiCacheIamCredentialsProvider::new(
                iam.cluster_name,
                iam.user_id,
                iam.region,
                creds_provider,
            );
            builder = builder.set_credentials_provider(provider);
        }

        let client = builder.build()?;
        Ok(Self {
            inner: Some(Arc::new(ActiveCache {
                client,
                state: RwLock::new(ConnectionState::Disconnected {
                    next_retry_at: Instant::now(),
                }),
                connect_lock: Mutex::new(()),
                op_timeout: settings.op_timeout,
                connect_timeout: settings.connect_timeout,
                reconnect_cooldown: settings.reconnect_cooldown,
                marker_ttl: settings.marker_ttl,
            })),
        })
    }

    /// Returns the cached value for `(tenant_id, key)`, or computes it with `make` and stores it
    /// for `keep`.
    ///
    /// Uses a `?`-prefixed in-flight marker (`SET <key> ?<id> NX GET PX <marker_ttl>`) followed by
    /// a conditional write (`SET <key> =<json> IFEQ ?<id> PX <keep>`) so a value computed from old
    /// rows can never overwrite the cache after another request calls `forget`.
    ///
    /// Requires Valkey 8.1+ (for `SET ... IFEQ`). A cache outage, timeout, or schema mismatch
    /// never fails the caller.
    pub async fn get_or<T, E, F, Fut>(
        &self,
        tenant_id: Uuid,
        key: &str,
        keep: Duration,
        make: F,
    ) -> Result<T, E>
    where
        T: Serialize + DeserializeOwned,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, E>>,
    {
        let Some(cache) = self.inner.as_deref() else {
            return make().await;
        };

        let full_key = match cache_key(tenant_id, key) {
            Ok(k) => k,
            Err(err) => {
                tracing::warn!(error = %err, "cache key rejected; bypassing cache");
                return make().await;
            }
        };

        let keep_ms = duration_to_ms(keep);
        if keep_ms == 0 {
            return make().await;
        }

        let Some(mut conn) = cache.get_connection().await else {
            return make().await;
        };

        // Step 1: Atomically return an existing entry or plant our own computation marker.
        let marker = format!("?{}", Uuid::new_v4().simple()).into_bytes();
        let marker_ms = duration_to_ms(cache.marker_ttl).max(1);
        let mut plant_cmd = redis::cmd("SET");
        plant_cmd
            .arg(&full_key)
            .arg(&marker)
            .arg("NX")
            .arg("GET")
            .arg("PX")
            .arg(marker_ms);

        let existing: Option<Vec<u8>> = match tokio::time::timeout(
            cache.op_timeout,
            plant_cmd.query_async::<Option<Vec<u8>>>(&mut conn),
        )
        .await
        {
            Ok(Ok(value)) => value,
            Ok(Err(err)) => {
                tracing::warn!(error = %err, "cache SET NX GET failed; falling back to make");
                cache.mark_disconnected(&err).await;
                return make().await;
            }
            Err(_) => {
                tracing::warn!("cache SET NX GET timed out; falling back to make");
                cache.enter_cooldown().await;
                return make().await;
            }
        };

        let expected: Option<Vec<u8>> = match existing {
            None => Some(marker),
            Some(bytes) if bytes.first() == Some(&VALUE_PREFIX) => {
                match serde_json::from_slice::<T>(&bytes[1..]) {
                    Ok(cached) => return Ok(cached),
                    Err(err) => {
                        tracing::warn!(
                            error = %err,
                            "cached value failed to deserialize; recomputing and upgrading entry"
                        );
                        Some(bytes)
                    }
                }
            }
            Some(bytes) if bytes.first() == Some(&MARKER_PREFIX) => None,
            Some(bytes) => {
                tracing::warn!("cached value missing expected tag byte; recomputing");
                Some(bytes)
            }
        };

        // Step 2: Compute the fresh value outside Valkey.
        let value = match make().await {
            Ok(v) => v,
            Err(err) => {
                if let Some(ref token) = expected {
                    if token.first() == Some(&MARKER_PREFIX) {
                        cache
                            .clear_marker_best_effort(&mut conn, &full_key, token)
                            .await;
                    }
                }
                return Err(err);
            }
        };

        // Step 3: Store only if our marker (or exact stale entry we observed) is still in place.
        if let Some(expected_token) = expected {
            let mut encoded = Vec::with_capacity(256);
            encoded.push(VALUE_PREFIX);
            match serde_json::to_writer(&mut encoded, &value) {
                Ok(()) if encoded.len() <= MAX_VALUE_BYTES => {
                    let mut store_cmd = redis::cmd("SET");
                    store_cmd
                        .arg(&full_key)
                        .arg(&encoded)
                        .arg("IFEQ")
                        .arg(&expected_token)
                        .arg("PX")
                        .arg(keep_ms);

                    match tokio::time::timeout(
                        cache.op_timeout,
                        store_cmd.query_async::<Option<String>>(&mut conn),
                    )
                    .await
                    {
                        Ok(Ok(_)) => {}
                        Ok(Err(err)) => {
                            tracing::warn!(error = %err, "cache SET IFEQ failed");
                            cache.mark_disconnected(&err).await;
                        }
                        Err(_) => {
                            tracing::warn!("cache SET IFEQ timed out");
                            cache.enter_cooldown().await;
                        }
                    }
                }
                Ok(()) => {
                    tracing::warn!(
                        bytes = encoded.len(),
                        max_bytes = MAX_VALUE_BYTES,
                        "cache value exceeds maximum size; skipping store"
                    );
                    if expected_token.first() == Some(&MARKER_PREFIX) {
                        cache
                            .clear_marker_best_effort(&mut conn, &full_key, &expected_token)
                            .await;
                    }
                }
                Err(err) => {
                    tracing::warn!(error = %err, "failed to serialize cache value; skipping store");
                    if expected_token.first() == Some(&MARKER_PREFIX) {
                        cache
                            .clear_marker_best_effort(&mut conn, &full_key, &expected_token)
                            .await;
                    }
                }
            }
        }

        Ok(value)
    }

    /// Deletes the given tenant-scoped keys from the cache.
    ///
    /// Call this **after** committing the PostgreSQL transaction that changed the underlying rows.
    /// Keys are deleted individually so multi-key `forget` never fails with `CROSSSLOT` in cluster
    /// mode. Failures are logged and never propagated to the caller.
    pub async fn forget<I, S>(&self, tenant_id: Uuid, keys: I)
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let Some(cache) = self.inner.as_deref() else {
            return;
        };

        let mut seen = HashSet::new();
        let mut full_keys = Vec::new();
        for key in keys {
            match cache_key(tenant_id, key.as_ref()) {
                Ok(full_key) => {
                    if seen.insert(full_key.clone()) {
                        full_keys.push(full_key);
                    }
                }
                Err(err) => {
                    tracing::warn!(error = %err, "ignoring invalid cache key in forget");
                }
            }
        }

        if full_keys.is_empty() {
            return;
        }

        let Some(conn) = cache.get_connection().await else {
            return;
        };

        let futs = full_keys.into_iter().map(|full_key| {
            let mut c = conn.clone();
            async move {
                let mut cmd = redis::cmd("DEL");
                cmd.arg(&full_key);
                cmd.query_async::<i64>(&mut c).await
            }
        });

        match tokio::time::timeout(cache.op_timeout, join_all(futs)).await {
            Ok(results) => {
                for result in results {
                    if let Err(err) = result {
                        tracing::warn!(error = %err, "cache DEL failed");
                        cache.mark_disconnected(&err).await;
                        break;
                    }
                }
            }
            Err(_) => {
                tracing::warn!("cache forget timed out");
                cache.enter_cooldown().await;
            }
        }
    }
}

impl ActiveCache {
    async fn get_connection(&self) -> Option<ClusterConnection> {
        {
            let guard = self.state.read().await;
            match &*guard {
                ConnectionState::Connected(conn) => return Some(conn.clone()),
                ConnectionState::Disconnected { next_retry_at } => {
                    if Instant::now() < *next_retry_at {
                        return None;
                    }
                }
            }
        }

        let _connect_guard = self.connect_lock.lock().await;
        {
            let guard = self.state.read().await;
            match &*guard {
                ConnectionState::Connected(conn) => return Some(conn.clone()),
                ConnectionState::Disconnected { next_retry_at } => {
                    if Instant::now() < *next_retry_at {
                        return None;
                    }
                }
            }
        }

        match tokio::time::timeout(self.connect_timeout, self.client.get_async_connection()).await {
            Ok(Ok(conn)) => {
                let mut guard = self.state.write().await;
                *guard = ConnectionState::Connected(conn.clone());
                Some(conn)
            }
            Ok(Err(err)) => {
                tracing::warn!(error = %err, "cache connect failed; entering cooldown");
                self.enter_cooldown().await;
                None
            }
            Err(_) => {
                tracing::warn!("cache connect timed out; entering cooldown");
                self.enter_cooldown().await;
                None
            }
        }
    }

    async fn clear_marker_best_effort(
        &self,
        conn: &mut ClusterConnection,
        full_key: &str,
        marker: &[u8],
    ) {
        let mut cmd = redis::cmd("SET");
        cmd.arg(full_key)
            .arg("")
            .arg("IFEQ")
            .arg(marker)
            .arg("PX")
            .arg(1u64);
        let _ =
            tokio::time::timeout(self.op_timeout, cmd.query_async::<Option<String>>(conn)).await;
    }

    async fn mark_disconnected(&self, err: &redis::RedisError) {
        if err.is_io_error()
            || err.is_connection_dropped()
            || err.is_timeout()
            || err.kind() == redis::ErrorKind::AuthenticationFailed
            || err.kind() == redis::ErrorKind::ClusterConnectionNotFound
        {
            self.enter_cooldown().await;
        }
    }

    async fn enter_cooldown(&self) {
        let mut guard = self.state.write().await;
        *guard = ConnectionState::Disconnected {
            next_retry_at: Instant::now() + self.reconnect_cooldown,
        };
    }
}

fn duration_to_ms(duration: Duration) -> u64 {
    duration.as_millis().min(u64::MAX as u128) as u64
}
