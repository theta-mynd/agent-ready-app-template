use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::net::TcpListener;
use tokio::sync::Notify;
use uuid::Uuid;

use agent_ready_app_api::cache::{CacheSettings, CacheStore, MAX_VALUE_BYTES};
use agent_ready_app_api::env_file::env_or_dotenv_for_tests;

async fn test_cache() -> CacheStore {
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

    CacheStore::from_settings(CacheSettings::new(endpoint, port, tls, None))
        .await
        .expect("build test CacheStore")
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
