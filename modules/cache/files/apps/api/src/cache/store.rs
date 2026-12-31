use std::collections::{HashMap, HashSet};
use std::fmt;
use std::future::Future;
use std::sync::{Arc, Mutex as StdMutex, MutexGuard};
use std::time::{Duration, Instant};

use aws_credential_types::provider::SharedCredentialsProvider;
use futures_util::future::join_all;
use redis::cluster::ClusterClientBuilder;
use redis::cluster_async::ClusterConnection;
use serde::de::DeserializeOwned;
use serde::Serialize;
use tokio::sync::Mutex;
use uuid::Uuid;

use super::auth::ElastiCacheIamCredentialsProvider;
use super::{
    cache_key, DEFAULT_CONNECT_TIMEOUT, DEFAULT_OPERATION_TIMEOUT, DEFAULT_RECONNECT_COOLDOWN,
    MARKER_TTL, MAX_PENDING_FORGETS, MAX_VALUE_BYTES,
};

const VALUE_PREFIX: u8 = b'=';
const MARKER_PREFIX: u8 = b'?';

/// Keys deleted under one operation timeout while catching up after an outage.
const FORGET_BATCH: usize = 200;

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
    /// Limit of one command, and the longest a request waits for a connection being opened.
    pub op_timeout: Duration,
    /// Limit of opening a connection, which goes on in the background after the request moved on.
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

/// Keys passed to `forget` whose `DEL` Valkey has not confirmed yet.
#[derive(Default)]
struct PendingForgets {
    /// Each key with the number of its latest `forget`, so confirming an earlier `DEL` cannot
    /// remove a key that was forgotten again in the meantime.
    keys: HashMap<String, u64>,
    last_forget: u64,
    retrying: bool,
}

struct ActiveCache {
    client: redis::cluster::ClusterClient,
    state: StdMutex<ConnectionState>,
    connect_lock: Mutex<()>,
    pending_forgets: StdMutex<PendingForgets>,
    op_timeout: Duration,
    connect_timeout: Duration,
    reconnect_cooldown: Duration,
    marker_ttl: Duration,
}

/// Shared Valkey cluster-mode cache with marker-based stale-write prevention.
///
/// Every failure, timeout, serialization error, or outage degrades gracefully: `get_or` calls
/// `make` and returns its result, and `forget` returns without error and keeps retrying the delete
/// in the background.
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
                state: StdMutex::new(ConnectionState::Disconnected {
                    next_retry_at: Instant::now(),
                }),
                connect_lock: Mutex::new(()),
                pending_forgets: StdMutex::default(),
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
        let Some(cache) = &self.inner else {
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

        // Valkey may still hold the value from before `forget`.
        if cache.pending_forgets().keys.contains_key(&full_key) {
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
                cache.mark_disconnected(&err);
                return make().await;
            }
            Err(_) => {
                tracing::warn!("cache SET NX GET timed out; falling back to make");
                cache.enter_cooldown();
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
                            cache.mark_disconnected(&err);
                        }
                        Err(_) => {
                            tracing::warn!("cache SET IFEQ timed out");
                            cache.enter_cooldown();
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
    /// mode.
    ///
    /// Never fails the caller. When Valkey does not confirm a delete, this process stops reading
    /// the key from the cache at once and retries in the background until the delete succeeds.
    /// Other processes that still reach Valkey can return the old value until then, and until
    /// `keep` ends if this process stops first.
    pub async fn forget<I, S>(&self, tenant_id: Uuid, keys: I)
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let Some(cache) = &self.inner else {
            return;
        };

        let mut full_keys = HashSet::new();
        for key in keys {
            match cache_key(tenant_id, key.as_ref()) {
                Ok(full_key) => {
                    full_keys.insert(full_key);
                }
                Err(err) => {
                    tracing::warn!(error = %err, "ignoring invalid cache key in forget");
                }
            }
        }

        if full_keys.is_empty() {
            return;
        }

        let batch = cache.track_forgets(full_keys);
        let cache = Arc::clone(cache);
        // Runs as its own task so a caller that goes away (client disconnect) cannot cancel it.
        let first_attempt = tokio::spawn(async move {
            let confirmed = match cache.get_connection().await {
                Some(conn) => cache.delete(&conn, batch).await,
                None => false,
            };
            if !confirmed {
                cache.retry_forgets();
            }
        });
        let _ = first_attempt.await;
    }
}

impl ActiveCache {
    fn state(&self) -> MutexGuard<'_, ConnectionState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn pending_forgets(&self) -> MutexGuard<'_, PendingForgets> {
        self.pending_forgets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    /// Returns the open connection, or opens one unless a cooldown or another attempt is running.
    ///
    /// Waits at most `op_timeout`; a slower attempt goes on in the background for later requests.
    async fn get_connection(self: &Arc<Self>) -> Option<ClusterConnection> {
        match &mut *self.state() {
            ConnectionState::Connected(conn) => return Some(conn.clone()),
            ConnectionState::Disconnected { next_retry_at } => {
                let now = Instant::now();
                if now < *next_retry_at {
                    return None;
                }
                // Others bypass the cache while this attempt runs. Its end replaces this time.
                *next_retry_at = now + self.connect_timeout + self.reconnect_cooldown;
            }
        }

        let cache = Arc::clone(self);
        let attempt = tokio::spawn(async move { cache.connect().await });
        match tokio::time::timeout(self.op_timeout, attempt).await {
            Ok(result) => result.ok().flatten(),
            Err(_) => {
                tracing::warn!(
                    "cache is still connecting; bypassing it until the connection opens"
                );
                None
            }
        }
    }

    /// Opens a connection unless one is already open. Ignores the cooldown.
    async fn connect(&self) -> Option<ClusterConnection> {
        let _connect_guard = self.connect_lock.lock().await;
        if let ConnectionState::Connected(conn) = &*self.state() {
            return Some(conn.clone());
        }

        match tokio::time::timeout(self.connect_timeout, self.client.get_async_connection()).await {
            Ok(Ok(conn)) => {
                *self.state() = ConnectionState::Connected(conn.clone());
                Some(conn)
            }
            Ok(Err(err)) => {
                tracing::warn!(error = %err, "cache connect failed; entering cooldown");
                self.enter_cooldown();
                None
            }
            Err(_) => {
                tracing::warn!("cache connect timed out; entering cooldown");
                self.enter_cooldown();
                None
            }
        }
    }

    /// Records the keys as not yet deleted and returns them with the number of this `forget`.
    fn track_forgets(&self, full_keys: HashSet<String>) -> Vec<(String, u64)> {
        let mut pending = self.pending_forgets();
        pending.last_forget += 1;
        let forget = pending.last_forget;
        let mut untracked = 0;
        for key in &full_keys {
            if pending.keys.len() < MAX_PENDING_FORGETS || pending.keys.contains_key(key) {
                pending.keys.insert(key.clone(), forget);
            } else {
                untracked += 1;
            }
        }
        if untracked > 0 {
            tracing::error!(
                keys = untracked,
                "too many unconfirmed cache deletes; these keys can stay stale until they expire"
            );
        }
        full_keys.into_iter().map(|key| (key, forget)).collect()
    }

    /// Deletes the keys and returns whether Valkey confirmed every delete.
    async fn delete(&self, conn: &ClusterConnection, batch: Vec<(String, u64)>) -> bool {
        let deletes = batch.into_iter().map(|(key, forget)| {
            let mut conn = conn.clone();
            async move {
                let mut cmd = redis::cmd("DEL");
                cmd.arg(&key);
                cmd.query_async::<i64>(&mut conn).await?;
                let mut pending = self.pending_forgets();
                if pending.keys.get(&key) == Some(&forget) {
                    pending.keys.remove(&key);
                }
                Ok::<_, redis::RedisError>(())
            }
        });

        match tokio::time::timeout(self.op_timeout, join_all(deletes)).await {
            Ok(results) => match results.into_iter().find_map(Result::err) {
                None => true,
                Some(err) => {
                    tracing::warn!(error = %err, "cache DEL failed");
                    self.mark_disconnected(&err);
                    false
                }
            },
            Err(_) => {
                tracing::warn!("cache DEL timed out");
                self.enter_cooldown();
                false
            }
        }
    }

    /// Starts the background task that repeats unconfirmed deletes, unless it is already running.
    fn retry_forgets(self: Arc<Self>) {
        {
            let mut pending = self.pending_forgets();
            if pending.retrying || pending.keys.is_empty() {
                return;
            }
            pending.retrying = true;
            tracing::warn!(
                keys = pending.keys.len(),
                "cache deletes not confirmed; retrying in the background"
            );
        }

        tokio::spawn(async move {
            loop {
                if let Some(conn) = self.connect().await {
                    while let Some(batch) = self.next_forget_batch() {
                        if !self.delete(&conn, batch).await {
                            break;
                        }
                    }
                }
                {
                    let mut pending = self.pending_forgets();
                    if pending.keys.is_empty() {
                        pending.retrying = false;
                        tracing::info!("cache deletes confirmed after retrying");
                        return;
                    }
                }
                tokio::time::sleep(self.reconnect_cooldown).await;
            }
        });
    }

    fn next_forget_batch(&self) -> Option<Vec<(String, u64)>> {
        let pending = self.pending_forgets();
        let batch: Vec<_> = pending
            .keys
            .iter()
            .take(FORGET_BATCH)
            .map(|(key, forget)| (key.clone(), *forget))
            .collect();
        (!batch.is_empty()).then_some(batch)
    }

    /// Deletes the key if it still holds `marker`. An expiry in the past makes Valkey delete the key
    /// at once, so the next request never sees a leftover empty value.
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
            .arg("PXAT")
            .arg(1u64);
        let _ =
            tokio::time::timeout(self.op_timeout, cmd.query_async::<Option<String>>(conn)).await;
    }

    fn mark_disconnected(&self, err: &redis::RedisError) {
        if err.is_io_error()
            || err.is_connection_dropped()
            || err.is_timeout()
            || err.kind() == redis::ErrorKind::AuthenticationFailed
            || err.kind() == redis::ErrorKind::ClusterConnectionNotFound
        {
            self.enter_cooldown();
        }
    }

    fn enter_cooldown(&self) {
        *self.state() = ConnectionState::Disconnected {
            next_retry_at: Instant::now() + self.reconnect_cooldown,
        };
    }
}

fn duration_to_ms(duration: Duration) -> u64 {
    duration.as_millis().min(u64::MAX as u128) as u64
}
