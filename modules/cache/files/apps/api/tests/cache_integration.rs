use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::FutureExt;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Notify;
use uuid::Uuid;

use agent_ready_app_api::cache::{CacheSettings, CacheStore, MAX_VALUE_BYTES};
use agent_ready_app_api::env_file::env_or_dotenv_for_tests;

fn test_settings() -> CacheSettings {
    let endpoint = env_or_dotenv_for_tests("CACHE_ENDPOINT")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .expect("CACHE_ENDPOINT must be set to run cache integration tests (start valkey/valkey:9-alpine in cluster mode)");
    let port = env_or_dotenv_for_tests("CACHE_PORT")
        .and_then(|s| s.trim().parse::<u16>().ok())
        .unwrap_or(6379);
    let tls = env_or_dotenv_for_tests("CACHE_TLS")
        .map(|s| matches!(s.trim().to_ascii_lowercase().as_str(), "true" | "1"))
        .unwrap_or(false);

    CacheSettings::new(endpoint, port, tls, None)
}

async fn test_cache() -> CacheStore {
    CacheStore::from_settings(test_settings())
        .await
        .expect("build test CacheStore")
}

/// Forwards to the test Valkey, delaying every reply by `reply_delay`. While `outage` is set, it
/// swallows commands without forwarding or answering them.
///
/// Rewrites the port in `CLUSTER SLOTS` replies so the client keeps using the proxy.
async fn spawn_proxy(reply_delay: Duration, outage: Arc<AtomicBool>) -> CacheSettings {
    let mut settings = test_settings();
    let upstream = (settings.endpoint.clone(), settings.port);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_port = listener.local_addr().unwrap().port();
    let from = format!(":{}\r\n", settings.port);
    let to = format!(":{proxy_port}\r\n");

    tokio::spawn(async move {
        while let Ok((mut client, _)) = listener.accept().await {
            let (upstream, outage) = (upstream.clone(), Arc::clone(&outage));
            let (from, to) = (from.clone(), to.clone());
            tokio::spawn(async move {
                let mut server = TcpStream::connect(upstream).await.unwrap();
                let (mut request, mut reply) = (vec![0; 65536], vec![0; 65536]);
                loop {
                    tokio::select! {
                        read = client.read(&mut request) => match read {
                            Ok(n) if n > 0 => {
                                if !outage.load(Ordering::SeqCst) {
                                    server.write_all(&request[..n]).await.unwrap();
                                }
                            }
                            _ => return,
                        },
                        read = server.read(&mut reply) => match read {
                            Ok(n) if n > 0 => {
                                tokio::time::sleep(reply_delay).await;
                                let text = String::from_utf8_lossy(&reply[..n]).replace(&from, &to);
                                if client.write_all(text.as_bytes()).await.is_err() {
                                    return;
                                }
                            }
                            _ => return,
                        },
                    }
                }
            });
        }
    });

    settings.endpoint = "127.0.0.1".to_string();
    settings.port = proxy_port;
    settings.op_timeout = Duration::from_millis(200);
    settings.connect_timeout = Duration::from_millis(1500);
    settings.reconnect_cooldown = Duration::from_millis(300);
    settings
}

/// Returns the cached value of `key`, or caches and returns `computed`.
async fn read(cache: &CacheStore, tenant: Uuid, key: &str, computed: &str) -> String {
    cache
        .get_or(tenant, key, Duration::from_secs(60), || async {
            Ok::<_, ()>(computed.to_string())
        })
        .await
        .unwrap()
}

/// Polls until `key` no longer holds `old` (then caches `new`), as another API task would see it.
async fn wait_until_replaced(cache: &CacheStore, tenant: Uuid, key: &str, old: &str, new: &str) {
    for _ in 0..50 {
        if read(cache, tenant, key, new).await != old {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("{key} still holds the value from before forget");
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Summary {
    label: String,
    count: u32,
}

#[tokio::test]
async fn get_or_caches_value_and_expires_after_keep_duration() {
    let cache = test_cache().await;
    let tenant = Uuid::new_v4();
    let key = format!("summary-{}", Uuid::new_v4().simple());
    let calls = Arc::new(AtomicUsize::new(0));

    let first = cache
        .get_or(tenant, &key, Duration::from_millis(250), {
            let calls = Arc::clone(&calls);
            move || async move {
                let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                Ok::<_, ()>(Summary {
                    label: format!("run-{n}"),
                    count: n as u32,
                })
            }
        })
        .await
        .unwrap();
    assert_eq!(first.count, 1);

    let second = cache
        .get_or(tenant, &key, Duration::from_secs(60), {
            let calls = Arc::clone(&calls);
            move || async move {
                let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                Ok::<_, ()>(Summary {
                    label: format!("run-{n}"),
                    count: n as u32,
                })
            }
        })
        .await
        .unwrap();
    assert_eq!(second, first);
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    tokio::time::sleep(Duration::from_millis(350)).await;

    let third = cache
        .get_or(tenant, &key, Duration::from_secs(60), {
            let calls = Arc::clone(&calls);
            move || async move {
                let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                Ok::<_, ()>(Summary {
                    label: format!("run-{n}"),
                    count: n as u32,
                })
            }
        })
        .await
        .unwrap();
    assert_eq!(third.count, 2);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn tenant_isolation_prevents_cross_tenant_reads_and_forgets() {
    let cache = test_cache().await;
    let tenant_a = Uuid::new_v4();
    let tenant_b = Uuid::new_v4();
    let key = format!("dashboard-{}", Uuid::new_v4().simple());

    let val_a = cache
        .get_or(tenant_a, &key, Duration::from_secs(60), || async {
            Ok::<_, ()>("alpha".to_string())
        })
        .await
        .unwrap();
    let val_b = cache
        .get_or(tenant_b, &key, Duration::from_secs(60), || async {
            Ok::<_, ()>("beta".to_string())
        })
        .await
        .unwrap();
    assert_eq!(val_a, "alpha");
    assert_eq!(val_b, "beta");

    cache.forget(tenant_a, [&key]).await;

    let tenant_b_still_cached = cache
        .get_or(tenant_b, &key, Duration::from_secs(60), || async {
            Ok::<_, ()>("beta-recomputed".to_string())
        })
        .await
        .unwrap();
    assert_eq!(tenant_b_still_cached, "beta");

    let tenant_a_recomputed = cache
        .get_or(tenant_a, &key, Duration::from_secs(60), || async {
            Ok::<_, ()>("alpha-recomputed".to_string())
        })
        .await
        .unwrap();
    assert_eq!(tenant_a_recomputed, "alpha-recomputed");
}

#[tokio::test]
async fn forget_during_computation_prevents_stale_write() {
    let cache = test_cache().await;
    let tenant = Uuid::new_v4();
    let key = format!("race-{}", Uuid::new_v4().simple());

    let marker_planted = Arc::new(Notify::new());
    let resume_stale = Arc::new(Notify::new());

    let task_stale = {
        let cache = cache.clone();
        let key = key.clone();
        let marker_planted = Arc::clone(&marker_planted);
        let resume_stale = Arc::clone(&resume_stale);
        tokio::spawn(async move {
            cache
                .get_or(tenant, &key, Duration::from_secs(60), move || async move {
                    marker_planted.notify_one();
                    resume_stale.notified().await;
                    Ok::<_, ()>("stale".to_string())
                })
                .await
                .unwrap()
        })
    };

    marker_planted.notified().await;
    // Rows change and the writer invalidates the key while task_stale is computing.
    cache.forget(tenant, [&key]).await;
    resume_stale.notify_one();
    assert_eq!(task_stale.await.unwrap(), "stale");

    // Because `forget` removed the marker, `SET ... IFEQ` must have rejected "stale".
    let after = cache
        .get_or(tenant, &key, Duration::from_secs(60), || async {
            Ok::<_, ()>("fresh".to_string())
        })
        .await
        .unwrap();
    assert_eq!(after, "fresh");
}

#[tokio::test]
async fn stale_writer_cannot_overwrite_newer_cached_value() {
    let cache = test_cache().await;
    let tenant = Uuid::new_v4();
    let key = format!("race-overwrite-{}", Uuid::new_v4().simple());

    let marker_planted = Arc::new(Notify::new());
    let resume_stale = Arc::new(Notify::new());

    let task_stale = {
        let cache = cache.clone();
        let key = key.clone();
        let marker_planted = Arc::clone(&marker_planted);
        let resume_stale = Arc::clone(&resume_stale);
        tokio::spawn(async move {
            cache
                .get_or(tenant, &key, Duration::from_secs(60), move || async move {
                    marker_planted.notify_one();
                    resume_stale.notified().await;
                    Ok::<_, ()>("stale".to_string())
                })
                .await
                .unwrap()
        })
    };

    marker_planted.notified().await;
    cache.forget(tenant, [&key]).await;

    // A newer request arrives before task_stale finishes and populates "fresh".
    let fresh = cache
        .get_or(tenant, &key, Duration::from_secs(60), || async {
            Ok::<_, ()>("fresh".to_string())
        })
        .await
        .unwrap();
    assert_eq!(fresh, "fresh");

    resume_stale.notify_one();
    assert_eq!(task_stale.await.unwrap(), "stale");

    let still_fresh = cache
        .get_or(tenant, &key, Duration::from_secs(60), || async {
            Ok::<_, ()>("unexpected-recompute".to_string())
        })
        .await
        .unwrap();
    assert_eq!(still_fresh, "fresh");
}

#[tokio::test]
async fn concurrent_miss_does_not_clobber_marker_and_failed_make_clears_marker() {
    let cache = test_cache().await;
    let tenant = Uuid::new_v4();
    let key = format!("marker-owner-{}", Uuid::new_v4().simple());

    let owner_started = Arc::new(Notify::new());
    let owner_release = Arc::new(Notify::new());

    let owner = {
        let cache = cache.clone();
        let key = key.clone();
        let owner_started = Arc::clone(&owner_started);
        let owner_release = Arc::clone(&owner_release);
        tokio::spawn(async move {
            cache
                .get_or(tenant, &key, Duration::from_secs(60), move || async move {
                    owner_started.notify_one();
                    owner_release.notified().await;
                    Ok::<_, ()>("from-owner".to_string())
                })
                .await
                .unwrap()
        })
    };

    owner_started.notified().await;
    // Concurrent reader sees the marker, computes its own value, and does not touch the key.
    let follower = cache
        .get_or(tenant, &key, Duration::from_secs(60), || async {
            Ok::<_, ()>("from-follower".to_string())
        })
        .await
        .unwrap();
    assert_eq!(follower, "from-follower");

    owner_release.notify_one();
    assert_eq!(owner.await.unwrap(), "from-owner");

    // Owner's marker survived, so its value is now cached.
    let cached = cache
        .get_or(tenant, &key, Duration::from_secs(60), || async {
            Ok::<_, ()>("unexpected".to_string())
        })
        .await
        .unwrap();
    assert_eq!(cached, "from-owner");

    // A failing `make` must clear its marker immediately so the next request can cache.
    let err_key = format!("marker-err-{}", Uuid::new_v4().simple());
    let failed: Result<String, &str> = cache
        .get_or(tenant, &err_key, Duration::from_secs(60), || async {
            Err("boom")
        })
        .await;
    assert_eq!(failed, Err("boom"));

    let recovered = cache
        .get_or(tenant, &err_key, Duration::from_secs(60), || async {
            Ok::<_, ()>("ok-after-error".to_string())
        })
        .await
        .unwrap();
    assert_eq!(recovered, "ok-after-error");

    let cached_recovered = cache
        .get_or(tenant, &err_key, Duration::from_secs(60), || async {
            Ok::<_, ()>("unexpected-2".to_string())
        })
        .await
        .unwrap();
    assert_eq!(cached_recovered, "ok-after-error");
}

#[tokio::test]
async fn outage_and_blackhole_never_fail_requests() {
    let tenant = Uuid::new_v4();

    // Connection refused on an unused loopback port.
    let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_port = probe.local_addr().unwrap().port();
    drop(probe);

    let mut settings = CacheSettings::new("127.0.0.1", dead_port, false, None);
    settings.connect_timeout = Duration::from_millis(150);
    settings.op_timeout = Duration::from_millis(150);
    settings.reconnect_cooldown = Duration::from_secs(30);
    let dead = CacheStore::from_settings(settings).await.unwrap();

    let value = dead
        .get_or(tenant, "k", Duration::from_secs(60), || async {
            Ok::<_, ()>("fallback".to_string())
        })
        .await
        .unwrap();
    assert_eq!(value, "fallback");
    dead.forget(tenant, ["k"]).await;

    // Blackhole listener: accepts TCP connection and never replies.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let blackhole_port = listener.local_addr().unwrap().port();
    let accept_task = tokio::spawn(async move {
        let mut sockets = Vec::new();
        while let Ok((socket, _)) = listener.accept().await {
            sockets.push(socket);
        }
    });

    let mut bh_settings = CacheSettings::new("127.0.0.1", blackhole_port, false, None);
    bh_settings.connect_timeout = Duration::from_millis(150);
    bh_settings.op_timeout = Duration::from_millis(150);
    bh_settings.reconnect_cooldown = Duration::from_secs(30);
    let blackhole = CacheStore::from_settings(bh_settings).await.unwrap();

    let start = Instant::now();
    let v1 = blackhole
        .get_or(tenant, "k", Duration::from_secs(60), || async {
            Ok::<_, ()>("bh-1".to_string())
        })
        .await
        .unwrap();
    assert_eq!(v1, "bh-1");
    assert!(start.elapsed() < Duration::from_secs(2));

    // Subsequent call during cooldown falls back immediately.
    let fast_start = Instant::now();
    let v2 = blackhole
        .get_or(tenant, "k", Duration::from_secs(60), || async {
            Ok::<_, ()>("bh-2".to_string())
        })
        .await
        .unwrap();
    assert_eq!(v2, "bh-2");
    assert!(fast_start.elapsed() < Duration::from_millis(100));
    blackhole.forget(tenant, ["k"]).await;

    accept_task.abort();
}

#[tokio::test]
async fn oversized_schema_mismatch_and_multi_slot_forget() {
    let cache = test_cache().await;
    let tenant = Uuid::new_v4();

    // Oversized value returns Ok from `make`, is skipped, and clears its marker.
    let big_key = format!("big-{}", Uuid::new_v4().simple());
    let big = "x".repeat(MAX_VALUE_BYTES + 16);
    let got_big = cache
        .get_or(
            tenant,
            &big_key,
            Duration::from_secs(60),
            move || async move { Ok::<_, ()>(big) },
        )
        .await
        .unwrap();
    assert_eq!(got_big.len(), MAX_VALUE_BYTES + 16);

    let after_big = cache
        .get_or(tenant, &big_key, Duration::from_secs(60), || async {
            Ok::<_, ()>("small".to_string())
        })
        .await
        .unwrap();
    assert_eq!(after_big, "small");

    // Reading an entry with an incompatible type recomputes and upgrades via IFEQ.
    let schema_key = format!("schema-{}", Uuid::new_v4().simple());
    let _: String = cache
        .get_or(tenant, &schema_key, Duration::from_secs(60), || async {
            Ok::<_, ()>("legacy-string".to_string())
        })
        .await
        .unwrap();
    let upgraded: Summary = cache
        .get_or(tenant, &schema_key, Duration::from_secs(60), || async {
            Ok::<_, ()>(Summary {
                label: "v2".to_string(),
                count: 42,
            })
        })
        .await
        .unwrap();
    assert_eq!(upgraded.count, 42);

    // Multi-key forget works across different cluster hash slots without CROSSSLOT errors.
    let keys: Vec<String> = (0..10)
        .map(|i| format!("slot-key-{i}-{}", Uuid::new_v4().simple()))
        .collect();
    for k in &keys {
        cache
            .get_or(tenant, k, Duration::from_secs(60), || async {
                Ok::<_, ()>("present".to_string())
            })
            .await
            .unwrap();
    }
    cache.forget(tenant, &keys).await;
    for k in &keys {
        let v = cache
            .get_or(tenant, k, Duration::from_secs(60), || async {
                Ok::<_, ()>("recomputed".to_string())
            })
            .await
            .unwrap();
        assert_eq!(v, "recomputed");
    }
}

#[tokio::test]
async fn forget_during_an_outage_is_retried_until_the_old_value_is_gone() {
    let outage = Arc::new(AtomicBool::new(false));
    let settings = spawn_proxy(Duration::ZERO, Arc::clone(&outage)).await;
    let cache = CacheStore::from_settings(settings).await.unwrap();
    let other_task = test_cache().await;
    let tenant = Uuid::new_v4();
    let keys = ["timed-out", "in-cooldown"];
    for key in keys {
        assert_eq!(read(&cache, tenant, key, "old").await, "old");
        assert_eq!(read(&other_task, tenant, key, "unexpected").await, "old");
    }

    outage.store(true, Ordering::SeqCst);
    // The first call times out and starts the cooldown that the second one runs into.
    for key in keys {
        let start = Instant::now();
        cache.forget(tenant, [key]).await;
        assert!(start.elapsed() < Duration::from_secs(1));
        // This task must not return the old value from here on.
        assert_eq!(read(&cache, tenant, key, "new").await, "new");
    }
    assert_eq!(
        read(&other_task, tenant, keys[0], "unexpected").await,
        "old"
    );

    outage.store(false, Ordering::SeqCst);
    for key in keys {
        wait_until_replaced(&other_task, tenant, key, "old", "new").await;
    }

    // The store that went through the outage caches again.
    let mut last = String::new();
    for i in 0..50 {
        let value = read(&cache, tenant, "after-outage", &i.to_string()).await;
        if value == last {
            return;
        }
        last = value;
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("the store did not use the cache again after the outage");
}

#[tokio::test]
async fn forget_completes_when_the_caller_is_cancelled() {
    let cache = test_cache().await;
    let tenant = Uuid::new_v4();
    assert_eq!(read(&cache, tenant, "k", "old").await, "old");

    // Polled once and dropped, like a handler whose client disconnected.
    assert!(cache.forget(tenant, ["k"]).now_or_never().is_none());

    wait_until_replaced(&test_cache().await, tenant, "k", "old", "new").await;
}

#[tokio::test]
async fn slow_connection_opens_in_the_background() {
    // Opening a connection takes several replies, so it takes longer than `op_timeout`.
    let settings = spawn_proxy(Duration::from_millis(120), Arc::default()).await;
    let cache = CacheStore::from_settings(settings).await.unwrap();
    let tenant = Uuid::new_v4();

    let start = Instant::now();
    assert_eq!(read(&cache, tenant, "k", "bypassed").await, "bypassed");
    assert!(start.elapsed() < Duration::from_secs(1));

    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(read(&cache, tenant, "k", "cached").await, "cached");
    assert_eq!(read(&cache, tenant, "k", "unexpected").await, "cached");
}
