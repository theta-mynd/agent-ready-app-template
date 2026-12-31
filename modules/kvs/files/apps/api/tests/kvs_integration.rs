use std::time::Duration;

use chrono::{DateTime, NaiveDate, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use tokio::sync::OnceCell;
use uuid::Uuid;

use agent_ready_app_api::connect::ConnectCode;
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

static TABLE_INIT: OnceCell<()> = OnceCell::const_new();

async fn test_store() -> KvsStore {
    let _ = tracing_subscriber::fmt().with_test_writer().try_init();
    let endpoint = env_or_dotenv_for_tests("KVS_DYNAMODB_ENDPOINT")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            let port = env_or_dotenv_for_tests("DYNAMODB_PORT")
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "8000".to_string());
            format!("http://127.0.0.1:{port}")
        });
    let table_name = env_or_dotenv_for_tests("KVS_TABLE_NAME")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "app-kvs-test".to_string());
    let region = env_or_dotenv_for_tests("KVS_DYNAMODB_REGION")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "ap-northeast-1".to_string());
    let access_key = env_or_dotenv_for_tests("KVS_DYNAMODB_ACCESS_KEY_ID")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "local-dev-dynamodb-key".to_string());
    let secret_key = env_or_dotenv_for_tests("KVS_DYNAMODB_SECRET_ACCESS_KEY")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "local-dev-dynamodb-secret".to_string());

    let store = KvsStore::from_settings(KvsStoreSettings {
        table_name,
        region,
        endpoint_url: Some(endpoint),
        credentials: Some((access_key, secret_key)),
    })
    .await
    .expect("initialize KvsStore");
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
