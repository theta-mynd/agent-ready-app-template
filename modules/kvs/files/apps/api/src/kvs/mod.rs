pub mod key;
pub mod store;

use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::de::DeserializeOwned;
use serde::Serialize;

pub use key::{
    partition_key, validate_kind, KeyPart, KvsKey, KEY_PART_SEPARATOR, MAX_KIND_LEN,
    MAX_SORT_KEY_BYTES, RANGE_END_SUFFIX,
};
pub use store::{KvsStore, KvsStoreSettings};

/// Per-DynamoDB-request timeout kept well below `apps/web`'s 10 s Connect RPC timeout.
pub const KVS_OPERATION_TIMEOUT: Duration = Duration::from_secs(5);

/// Overall deadline for a call that may send several requests: `list` to skip expired items, and `update` to try
/// again after another request changed the item.
pub const KVS_CALL_DEADLINE: Duration = Duration::from_secs(8);

/// Default number of live items returned by `list` when no explicit limit is supplied.
pub const DEFAULT_LIST_LIMIT: usize = 50;

/// Maximum number of live items returned by a single `list` call.
pub const MAX_LIST_LIMIT: usize = 200;

/// Maximum serialized JSON payload size per item (leaving headroom below DynamoDB's 400 KB limit).
pub const MAX_PAYLOAD_BYTES: usize = 350 * 1024;

/// DynamoDB TTL attribute name storing epoch seconds (rounded up so TTL never deletes early).
pub const TTL_ATTRIBUTE: &str = "expires_at";

/// Exact millisecond expiry attribute checked on every read because DynamoDB TTL deletion is delayed.
pub const EXPIRES_AT_MS_ATTRIBUTE: &str = "expires_at_ms";

/// Trait implemented by every item stored in the `kvs` DynamoDB table.
pub trait KvsItem: Serialize + DeserializeOwned + Send + Sync {
    /// Logical namespace scoped into the partition key (`<tenant_id>#<KIND>`).
    const KIND: &'static str;

    /// Composite sort key identifying the item within `(tenant_id, KIND)`.
    fn key(&self) -> KvsKey;

    /// Optional expiration instant. Expired items are never returned by `get` or `list`.
    fn expires_at(&self) -> Option<DateTime<Utc>> {
        None
    }
}

/// Sort-key filter applied during `list`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum KeyFilter {
    #[default]
    All,
    Prefix(KvsKey),
    Range {
        start: Option<KvsKey>,
        end: Option<KvsKey>,
    },
}

/// Options controlling `KvsStore::list`.
#[derive(Debug, Clone)]
pub struct ListOptions {
    pub filter: KeyFilter,
    pub limit: usize,
    pub cursor: Option<String>,
    pub ascending: bool,
}

impl Default for ListOptions {
    fn default() -> Self {
        Self {
            filter: KeyFilter::All,
            limit: DEFAULT_LIST_LIMIT,
            cursor: None,
            ascending: true,
        }
    }
}

impl ListOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_prefix(mut self, prefix: KvsKey) -> Self {
        self.filter = KeyFilter::Prefix(prefix);
        self
    }

    pub fn with_range(mut self, start: Option<KvsKey>, end: Option<KvsKey>) -> Self {
        self.filter = KeyFilter::Range { start, end };
        self
    }

    pub fn with_limit(mut self, limit: usize) -> Self {
        self.limit = limit;
        self
    }

    pub fn with_cursor(mut self, cursor: Option<String>) -> Self {
        self.cursor = cursor;
        self
    }

    pub fn descending(mut self) -> Self {
        self.ascending = false;
        self
    }
}

/// One page of live items returned by `KvsStore::list`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListPage<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
}
