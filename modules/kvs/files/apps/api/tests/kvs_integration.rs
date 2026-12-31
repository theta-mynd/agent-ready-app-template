use std::time::Duration;

use chrono::{DateTime, NaiveDate, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::OnceCell;
use uuid::Uuid;

use agent_ready_app_api::connect::{ConnectCode, ConnectError};
use agent_ready_app_api::env_file::env_or_dotenv_for_tests;
use agent_ready_app_api::kvs::{
    KvsItem, KvsKey, KvsStore, KvsStoreSettings, ListOptions, MAX_PAYLOAD_BYTES,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct DraftItem {
    user_id: String,
    draft_id: String,
    body: String,
    expires_at_ms: Option<i64>,
}

impl KvsItem for DraftItem {
    const KIND: &'static str = "draft";

    fn key(&self) -> KvsKey {
        KvsKey::single(self.user_id.as_str()).push(self.draft_id.as_str())
    }

    fn expires_at(&self) -> Option<DateTime<Utc>> {
        self.expires_at_ms.and_then(DateTime::from_timestamp_millis)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct OtherKindItem {
    user_id: String,
    draft_id: String,
    note: String,
}

impl KvsItem for OtherKindItem {
    const KIND: &'static str = "note";

    fn key(&self) -> KvsKey {
        KvsKey::single(self.user_id.as_str()).push(self.draft_id.as_str())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct NumericKeyItem {
    seq: i64,
    label: String,
}

impl KvsItem for NumericKeyItem {
    const KIND: &'static str = "num";

    fn key(&self) -> KvsKey {
        KvsKey::single(self.seq)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct DateEntryItem {
    date: String,
    entry_id: String,
    value: i64,
}

impl KvsItem for DateEntryItem {
    const KIND: &'static str = "daily";

    fn key(&self) -> KvsKey {
        let parsed = NaiveDate::parse_from_str(&self.date, "%Y-%m-%d").expect("valid date");
        KvsKey::single(parsed).push(self.entry_id.as_str())
    }
}

/// The item of the usage example in `docs/modules/kvs.md`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct TimedItem {
    user_id: String,
    draft_id: String,
    body: String,
    saved_at: DateTime<Utc>,
    expires_at: Option<DateTime<Utc>>,
}

impl KvsItem for TimedItem {
    const KIND: &'static str = "timed";

    fn key(&self) -> KvsKey {
        KvsKey::single(self.user_id.as_str()).push(self.draft_id.as_str())
    }

    fn expires_at(&self) -> Option<DateTime<Utc>> {
        self.expires_at
    }
}

static TABLE_INIT: OnceCell<()> = OnceCell::const_new();

fn endpoint() -> String {
    env_or_dotenv_for_tests("KVS_DYNAMODB_ENDPOINT")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            let port = env_or_dotenv_for_tests("DYNAMODB_PORT")
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "8000".to_string());
            format!("http://127.0.0.1:{port}")
        })
}

async fn test_store() -> KvsStore {
    let _ = tracing_subscriber::fmt().with_test_writer().try_init();
    let store = store_at(endpoint()).await;
    TABLE_INIT
        .get_or_init(|| async {
            store
                .ensure_table_exists()
                .await
                .expect("ensure DynamoDB Local table exists (start amazon/dynamodb-local)");
        })
        .await;
    store
}

async fn store_at(endpoint: String) -> KvsStore {
    let table_name = env_or_dotenv_for_tests("KVS_TABLE_NAME")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "app-kvs-test".to_string());
    let region = env_or_dotenv_for_tests("KVS_DYNAMODB_REGION")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "ap-northeast-1".to_string());
    let access_key = env_or_dotenv_for_tests("KVS_DYNAMODB_ACCESS_KEY_ID")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "localdevdynamodbkey".to_string());
    let secret_key = env_or_dotenv_for_tests("KVS_DYNAMODB_SECRET_ACCESS_KEY")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "localdevdynamodbsecret".to_string());

    KvsStore::from_settings(KvsStoreSettings {
        table_name,
        region,
        endpoint_url: Some(endpoint),
        credentials: Some((access_key, secret_key)),
    })
    .await
    .expect("initialize KvsStore")
}

/// Reads one HTTP message with a `Content-Length`, or `None` when the connection ends.
async fn read_http_message(stream: &mut TcpStream) -> Option<Vec<u8>> {
    let mut message = Vec::new();
    loop {
        if let Some(end) = message.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&message[..end]).to_ascii_lowercase();
            let length: usize = head
                .lines()
                .find_map(|line| line.strip_prefix("content-length:"))
                .map_or(0, |value| value.trim().parse().unwrap());
            if message.len() >= end + 4 + length {
                return Some(message);
            }
        }
        if stream.read_buf(&mut message).await.ok()? == 0 {
            return None;
        }
    }
}

/// A store whose first `operation` reaches DynamoDB Local, but its answer gets lost. The SDK then sends it again.
async fn store_that_loses_an_answer(operation: &str) -> KvsStore {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy = format!("http://{}", listener.local_addr().unwrap());
    let target = format!("x-amz-target: dynamodb_20120810.{operation}").to_ascii_lowercase();
    tokio::spawn(async move {
        let mut lost = false;
        // The SDK sends one request at a time here, so one connection at a time is enough.
        while let Ok((mut client, _)) = listener.accept().await {
            let upstream = endpoint().replace("http://", "");
            let mut dynamodb = TcpStream::connect(upstream).await.unwrap();
            while let Some(request) = read_http_message(&mut client).await {
                dynamodb.write_all(&request).await.unwrap();
                let answer = read_http_message(&mut dynamodb).await.unwrap();
                let head = String::from_utf8_lossy(&request).to_ascii_lowercase();
                if !lost && head.contains(&target) {
                    lost = true;
                    break;
                }
                client.write_all(&answer).await.unwrap();
            }
        }
    });
    store_at(proxy).await
}

#[tokio::test]
async fn crud_and_strong_consistency() {
    let store = test_store().await;
    let tenant = Uuid::new_v4();
    let item = DraftItem {
        user_id: "u1".to_string(),
        draft_id: "d1".to_string(),
        body: "first".to_string(),
        expires_at_ms: None,
    };

    store.put(tenant, &item).await.unwrap();
    let fetched: Option<DraftItem> = store.get(tenant, &item.key()).await.unwrap();
    assert_eq!(fetched.as_ref(), Some(&item));

    let updated = DraftItem {
        body: "second".to_string(),
        ..item.clone()
    };
    store.put(tenant, &updated).await.unwrap();
    let fetched: Option<DraftItem> = store.get(tenant, &item.key()).await.unwrap();
    assert_eq!(fetched.as_ref(), Some(&updated));

    store
        .delete::<DraftItem>(tenant, &item.key())
        .await
        .unwrap();
    let fetched: Option<DraftItem> = store.get(tenant, &item.key()).await.unwrap();
    assert_eq!(fetched, None);

    // Deleting a missing item is idempotent.
    store
        .delete::<DraftItem>(tenant, &item.key())
        .await
        .unwrap();
}

#[tokio::test]
async fn isolates_tenants_kinds_and_cursors() {
    let store = test_store().await;
    let tenant_a = Uuid::new_v4();
    let tenant_b = Uuid::new_v4();

    let draft_a1 = DraftItem {
        user_id: "u1".to_string(),
        draft_id: "a1".to_string(),
        body: "secret-a1".to_string(),
        expires_at_ms: None,
    };
    let draft_a2 = DraftItem {
        user_id: "u1".to_string(),
        draft_id: "a2".to_string(),
        body: "secret-a2".to_string(),
        expires_at_ms: None,
    };
    let note_a = OtherKindItem {
        user_id: "u1".to_string(),
        draft_id: "a1".to_string(),
        note: "different-kind".to_string(),
    };

    store.put(tenant_a, &draft_a1).await.unwrap();
    store.put(tenant_a, &draft_a2).await.unwrap();
    store.put(tenant_a, &note_a).await.unwrap();

    // Tenant B cannot read, list, or delete Tenant A's items.
    assert_eq!(
        store
            .get::<DraftItem>(tenant_b, &draft_a1.key())
            .await
            .unwrap(),
        None
    );
    store
        .delete::<DraftItem>(tenant_b, &draft_a1.key())
        .await
        .unwrap();
    assert_eq!(
        store
            .get::<DraftItem>(tenant_a, &draft_a1.key())
            .await
            .unwrap()
            .as_ref(),
        Some(&draft_a1)
    );

    // Even with Tenant A's pagination cursor, Tenant B receives zero items.
    let page_a = store
        .list::<DraftItem>(tenant_a, ListOptions::new().with_limit(1))
        .await
        .unwrap();
    assert_eq!(page_a.items, vec![draft_a1.clone()]);
    assert!(page_a.next_cursor.is_some());

    let page_b = store
        .list::<DraftItem>(
            tenant_b,
            ListOptions::new()
                .with_limit(10)
                .with_cursor(page_a.next_cursor.clone()),
        )
        .await
        .unwrap();
    assert!(page_b.items.is_empty());
    assert!(page_b.next_cursor.is_none());

    // Kind isolation: `note` cannot read `draft`, and `draft`'s cursor is rejected for `note`.
    let notes = store
        .list::<OtherKindItem>(tenant_a, ListOptions::new())
        .await
        .unwrap();
    assert_eq!(notes.items, vec![note_a]);

    let wrong_kind = store
        .list::<OtherKindItem>(tenant_a, ListOptions::new().with_cursor(page_a.next_cursor))
        .await
        .unwrap_err();
    assert_eq!(wrong_kind.code, ConnectCode::InvalidArgument);
}

#[tokio::test]
async fn orders_numeric_and_date_keys_isolates_prefixes_and_paginates() {
    let store = test_store().await;
    let tenant = Uuid::new_v4();

    for seq in [10i64, -100, 0, -1, 2, 1000] {
        store
            .put(
                tenant,
                &NumericKeyItem {
                    seq,
                    label: format!("n={seq}"),
                },
            )
            .await
            .unwrap();
    }
    let asc = store
        .list::<NumericKeyItem>(tenant, ListOptions::new())
        .await
        .unwrap();
    assert_eq!(
        asc.items.iter().map(|i| i.seq).collect::<Vec<_>>(),
        vec![-100, -1, 0, 2, 10, 1000]
    );
    let desc = store
        .list::<NumericKeyItem>(tenant, ListOptions::new().descending())
        .await
        .unwrap();
    assert_eq!(
        desc.items.iter().map(|i| i.seq).collect::<Vec<_>>(),
        vec![1000, 10, 2, 0, -1, -100]
    );

    // Prefix isolation: Prefix(["u1"]) never includes ["u10", ...].
    for (uid, did) in [("u1", "a"), ("u1", "b"), ("u1", "c"), ("u10", "x")] {
        store
            .put(
                tenant,
                &DraftItem {
                    user_id: uid.to_string(),
                    draft_id: did.to_string(),
                    body: format!("{uid}:{did}"),
                    expires_at_ms: None,
                },
            )
            .await
            .unwrap();
    }
    let mut collected = Vec::new();
    let mut cursor = None;
    loop {
        let page = store
            .list::<DraftItem>(
                tenant,
                ListOptions::new()
                    .with_prefix(KvsKey::single("u1"))
                    .with_limit(2)
                    .with_cursor(cursor),
            )
            .await
            .unwrap();
        collected.extend(page.items.into_iter().map(|d| (d.user_id, d.draft_id)));
        match page.next_cursor {
            Some(c) => cursor = Some(c),
            None => break,
        }
    }
    assert_eq!(
        collected,
        vec![
            ("u1".to_string(), "a".to_string()),
            ("u1".to_string(), "b".to_string()),
            ("u1".to_string(), "c".to_string()),
        ]
    );

    // Range query on 2-part date keys includes children of `end` and excludes later dates.
    for (date, entry_id, value) in [
        ("2025-12-31", "z", 1),
        ("2026-01-01", "a", 2),
        ("2026-01-31", "z", 3),
        ("2026-02-01", "a", 4),
    ] {
        store
            .put(
                tenant,
                &DateEntryItem {
                    date: date.to_string(),
                    entry_id: entry_id.to_string(),
                    value,
                },
            )
            .await
            .unwrap();
    }
    let start = KvsKey::single(NaiveDate::from_ymd_opt(2026, 1, 1).unwrap());
    let end = KvsKey::single(NaiveDate::from_ymd_opt(2026, 1, 31).unwrap());
    let range_page = store
        .list::<DateEntryItem>(
            tenant,
            ListOptions::new().with_range(Some(start.clone()), Some(end.clone())),
        )
        .await
        .unwrap();
    assert_eq!(
        range_page.items.iter().map(|e| e.value).collect::<Vec<_>>(),
        vec![2, 3]
    );

    let reversed = store
        .list::<DateEntryItem>(
            tenant,
            ListOptions::new().with_range(Some(end), Some(start)),
        )
        .await
        .unwrap_err();
    assert_eq!(reversed.code, ConnectCode::InvalidArgument);
}

#[tokio::test]
async fn filters_expired_items_even_before_ttl_deletion() {
    let store = test_store().await;
    let tenant = Uuid::new_v4();

    // Past-expired item is never returned.
    let expired_at = Utc.with_ymd_and_hms(2020, 1, 1, 0, 0, 0).unwrap();
    let past_item = DraftItem {
        user_id: "u-exp".to_string(),
        draft_id: "old".to_string(),
        body: "expired".to_string(),
        expires_at_ms: Some(expired_at.timestamp_millis()),
    };
    store.put(tenant, &past_item).await.unwrap();
    assert_eq!(
        store
            .get::<DraftItem>(tenant, &past_item.key())
            .await
            .unwrap(),
        None
    );

    // Short-lived item is visible until expiry and hidden immediately after.
    let soon = (Utc::now() + chrono::Duration::milliseconds(200)).timestamp_millis();
    let short_item = DraftItem {
        user_id: "u-short".to_string(),
        draft_id: "d1".to_string(),
        body: "alive".to_string(),
        expires_at_ms: Some(soon),
    };
    store.put(tenant, &short_item).await.unwrap();
    assert_eq!(
        store
            .get::<DraftItem>(tenant, &short_item.key())
            .await
            .unwrap()
            .as_ref(),
        Some(&short_item)
    );
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        store
            .get::<DraftItem>(tenant, &short_item.key())
            .await
            .unwrap(),
        None
    );

    // 30 expired items ahead of 3 live items with limit = 2 must skip expired entries seamlessly.
    for i in 0..30 {
        store
            .put(
                tenant,
                &DraftItem {
                    user_id: "u-wall".to_string(),
                    draft_id: format!("a-{i:02}"),
                    body: "expired".to_string(),
                    expires_at_ms: Some(expired_at.timestamp_millis()),
                },
            )
            .await
            .unwrap();
    }
    for i in 0..3 {
        store
            .put(
                tenant,
                &DraftItem {
                    user_id: "u-wall".to_string(),
                    draft_id: format!("z-{i:02}"),
                    body: format!("live-{i}"),
                    expires_at_ms: None,
                },
            )
            .await
            .unwrap();
    }

    let first = store
        .list::<DraftItem>(
            tenant,
            ListOptions::new()
                .with_prefix(KvsKey::single("u-wall"))
                .with_limit(2),
        )
        .await
        .unwrap();
    assert_eq!(
        first
            .items
            .iter()
            .map(|d| d.draft_id.as_str())
            .collect::<Vec<_>>(),
        vec!["z-00", "z-01"]
    );
    assert!(first.next_cursor.is_some());

    let second = store
        .list::<DraftItem>(
            tenant,
            ListOptions::new()
                .with_prefix(KvsKey::single("u-wall"))
                .with_limit(2)
                .with_cursor(first.next_cursor),
        )
        .await
        .unwrap();
    assert_eq!(
        second
            .items
            .iter()
            .map(|d| d.draft_id.as_str())
            .collect::<Vec<_>>(),
        vec!["z-02"]
    );
    assert!(second.next_cursor.is_none());
}

fn counter(count: i64, expires_at_ms: Option<i64>) -> DraftItem {
    DraftItem {
        user_id: "u1".to_string(),
        draft_id: "counter".to_string(),
        body: count.to_string(),
        expires_at_ms,
    }
}

#[tokio::test]
async fn keeps_the_times_in_an_item_exactly() {
    let store = test_store().await;
    let tenant = Uuid::new_v4();
    // `Utc::now()` has nanoseconds, and the item keeps all of them.
    let saved_at =
        Utc.with_ymd_and_hms(2026, 3, 4, 5, 6, 7).unwrap() + Duration::from_nanos(123_456_789);
    let live = TimedItem {
        user_id: "u-time".to_string(),
        draft_id: "live".to_string(),
        body: "body".to_string(),
        saved_at,
        expires_at: Some(Utc::now() + Duration::from_secs(3_600)),
    };
    let expired = TimedItem {
        draft_id: "expired".to_string(),
        expires_at: Some(saved_at),
        ..live.clone()
    };
    store.put(tenant, &live).await.unwrap();
    store.put(tenant, &expired).await.unwrap();

    let options = ListOptions::new().with_prefix(KvsKey::single("u-time"));
    let page = store.list::<TimedItem>(tenant, options).await.unwrap();
    assert_eq!(page.items, vec![live]);
}

#[tokio::test]
async fn put_new_keeps_a_live_item_and_replaces_an_expired_one() {
    let store = test_store().await;
    let tenant = Uuid::new_v4();
    let past = (Utc::now() - Duration::from_secs(1)).timestamp_millis();

    assert!(store.put_new(tenant, &counter(1, None)).await.unwrap());
    assert!(!store.put_new(tenant, &counter(2, None)).await.unwrap());
    let key = counter(0, None).key();
    let kept = store.get::<DraftItem>(tenant, &key).await.unwrap();
    assert_eq!(kept, Some(counter(1, None)));

    store.put(tenant, &counter(3, Some(past))).await.unwrap();
    assert!(store.put_new(tenant, &counter(4, None)).await.unwrap());
    let replaced = store.get::<DraftItem>(tenant, &key).await.unwrap();
    assert_eq!(replaced, Some(counter(4, None)));
}

#[tokio::test]
async fn concurrent_updates_all_count() {
    let store = test_store().await;
    let tenant = Uuid::new_v4();
    let key = counter(0, None).key();
    let add_one = |item: &mut DraftItem| {
        item.body = (item.body.parse::<i64>().unwrap() + 1).to_string();
        Ok(())
    };
    assert_eq!(store.update(tenant, &key, add_one).await.unwrap(), None);

    store.put(tenant, &counter(0, None)).await.unwrap();
    let mut updates = tokio::task::JoinSet::new();
    for _ in 0..10 {
        let (store, key) = (store.clone(), key.clone());
        updates.spawn(async move { store.update(tenant, &key, add_one).await });
    }
    for result in updates.join_all().await {
        assert!(result.unwrap().is_some());
    }
    let total = store.get::<DraftItem>(tenant, &key).await.unwrap();
    assert_eq!(total, Some(counter(10, None)));

    // A refusal of the caller writes nothing, and neither does a change of the key.
    let refuse = |_: &mut DraftItem| Err(ConnectError::aborted("changed since you opened it"));
    let err = store.update(tenant, &key, refuse).await.unwrap_err();
    assert_eq!(err.code, ConnectCode::Aborted);
    let move_away = |item: &mut DraftItem| {
        item.draft_id = "other".to_string();
        Ok(())
    };
    let err = store.update(tenant, &key, move_away).await.unwrap_err();
    assert_eq!(err.code, ConnectCode::Internal);
    let total = store.get::<DraftItem>(tenant, &key).await.unwrap();
    assert_eq!(total, Some(counter(10, None)));
}

#[tokio::test]
async fn a_lost_answer_does_not_repeat_or_hide_a_write() {
    let store = test_store().await;
    let tenant = Uuid::new_v4();
    let key = counter(0, None).key();

    let losing = store_that_loses_an_answer("PutItem").await;
    assert!(losing.put_new(tenant, &counter(1, None)).await.unwrap());

    let losing = store_that_loses_an_answer("PutItem").await;
    let add_one = |item: &mut DraftItem| {
        item.body = (item.body.parse::<i64>().unwrap() + 1).to_string();
        Ok(())
    };
    let updated = losing.update(tenant, &key, add_one).await.unwrap();
    assert_eq!(updated, Some(counter(2, None)));
    let stored = store.get::<DraftItem>(tenant, &key).await.unwrap();
    assert_eq!(stored, Some(counter(2, None)));

    // Nobody can tell who deleted the item, so the token is used up without a `true`.
    let losing = store_that_loses_an_answer("DeleteItem").await;
    assert!(!losing.delete::<DraftItem>(tenant, &key).await.unwrap());
    let stored = store.get::<DraftItem>(tenant, &key).await.unwrap();
    assert_eq!(stored, None);
}

#[tokio::test]
async fn only_one_of_two_requests_uses_up_a_one_time_token() {
    let store = test_store().await;
    let tenant = Uuid::new_v4();
    let key = counter(0, None).key();
    for _ in 0..20 {
        store.put(tenant, &counter(1, None)).await.unwrap();
        let (first, second) = tokio::join!(
            store.delete::<DraftItem>(tenant, &key),
            store.delete::<DraftItem>(tenant, &key),
        );
        assert_ne!(first.unwrap(), second.unwrap());
    }

    let past = (Utc::now() - Duration::from_secs(1)).timestamp_millis();
    store.put(tenant, &counter(1, Some(past))).await.unwrap();
    assert!(!store.delete::<DraftItem>(tenant, &key).await.unwrap());
}

#[tokio::test]
async fn list_ends_soon_behind_many_expired_items_and_refuses_the_cursor_of_another_list() {
    let store = test_store().await;
    let tenant = Uuid::new_v4();
    let past = (Utc::now() - Duration::from_secs(1)).timestamp_millis();
    let item = |user_id: &str, draft_id: String, expires_at_ms| DraftItem {
        user_id: user_id.to_string(),
        draft_id,
        body: "body".to_string(),
        expires_at_ms,
    };

    let mut puts = tokio::task::JoinSet::new();
    for n in 0..2_000 {
        let (store, expired) = (store.clone(), item("u1", format!("a{n:04}"), Some(past)));
        puts.spawn(async move { store.put(tenant, &expired).await });
        if puts.len() == 50 {
            puts.join_next().await.unwrap().unwrap().unwrap();
        }
    }
    puts.join_all().await;
    for n in 0..3 {
        let live = item("u1", format!("b{n}"), None);
        store.put(tenant, &live).await.unwrap();
    }

    let of = |user_id: &str| ListOptions::new().with_prefix(KvsKey::single(user_id));
    let mut seen = Vec::new();
    let mut cursor = None;
    let started = std::time::Instant::now();
    loop {
        let options = of("u1").with_limit(1).with_cursor(cursor);
        let page = store.list::<DraftItem>(tenant, options).await.unwrap();
        seen.extend(page.items.into_iter().map(|item| item.draft_id));
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(seen, ["b0", "b1", "b2"]);
    assert!(started.elapsed() < Duration::from_secs(1));

    let first = store
        .list::<DraftItem>(tenant, of("u1").with_limit(1))
        .await
        .unwrap();
    let err = store
        .list::<DraftItem>(tenant, of("u2").with_cursor(first.next_cursor))
        .await
        .unwrap_err();
    assert_eq!(err.code, ConnectCode::InvalidArgument);
}

#[tokio::test]
async fn rejects_limits_and_maps_outage_to_unavailable() {
    let store = test_store().await;
    let tenant = Uuid::new_v4();

    let oversized = DraftItem {
        user_id: "u1".to_string(),
        draft_id: "big".to_string(),
        body: "x".repeat(MAX_PAYLOAD_BYTES + 1),
        expires_at_ms: None,
    };
    assert_eq!(
        store.put(tenant, &oversized).await.unwrap_err().code,
        ConnectCode::InvalidArgument
    );

    let bad_key = DraftItem {
        user_id: "bad\x1fuser".to_string(),
        draft_id: "d1".to_string(),
        body: "ok".to_string(),
        expires_at_ms: None,
    };
    assert_eq!(
        store.put(tenant, &bad_key).await.unwrap_err().code,
        ConnectCode::InvalidArgument
    );

    let unreachable = KvsStore::from_settings(KvsStoreSettings {
        table_name: "app-kvs-down".to_string(),
        region: "ap-northeast-1".to_string(),
        endpoint_url: Some("http://127.0.0.1:1".to_string()),
        credentials: Some(("dummy".to_string(), "dummy".to_string())),
    })
    .await
    .unwrap();
    let sample = DraftItem {
        user_id: "u1".to_string(),
        draft_id: "d1".to_string(),
        body: "ok".to_string(),
        expires_at_ms: None,
    };

    assert_eq!(
        unreachable.put(tenant, &sample).await.unwrap_err().code,
        ConnectCode::Unavailable
    );
    assert_eq!(
        unreachable
            .get::<DraftItem>(tenant, &sample.key())
            .await
            .unwrap_err()
            .code,
        ConnectCode::Unavailable
    );
    assert_eq!(
        unreachable
            .delete::<DraftItem>(tenant, &sample.key())
            .await
            .unwrap_err()
            .code,
        ConnectCode::Unavailable
    );
    assert_eq!(
        unreachable
            .list::<DraftItem>(tenant, ListOptions::new())
            .await
            .unwrap_err()
            .code,
        ConnectCode::Unavailable
    );
}
