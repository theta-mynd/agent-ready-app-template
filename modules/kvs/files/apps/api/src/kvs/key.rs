use chrono::{DateTime, Datelike, NaiveDate, Utc};
use uuid::Uuid;

use crate::connect::ConnectError;

/// ASCII Unit Separator (`0x1F`), strictly below all printable ASCII (`0x20..=0x7E`) and multi-byte
/// UTF-8 characters so tuple-encoded composite sort keys compare element-by-element.
pub const KEY_PART_SEPARATOR: char = '\x1f';

/// DynamoDB enforces a 1,024-byte UTF-8 sort-key limit; keep headroom for range-end suffixes.
pub const MAX_SORT_KEY_BYTES: usize = 1020;

/// Maximum Unicode scalar value appended to `Range` end prefixes so child keys stay included.
pub const RANGE_END_SUFFIX: char = '\u{10FFFF}';

/// Max allowed length of a `KvsItem::KIND` identifier.
pub const MAX_KIND_LEN: usize = 64;

/// Validates an item kind identifier (`1..=64` chars, `[a-z0-9][a-z0-9_-]*`).
pub fn validate_kind(kind: &str) -> Result<(), ConnectError> {
    if kind.is_empty() || kind.len() > MAX_KIND_LEN {
        return Err(ConnectError::invalid_argument(format!(
            "kvs kind must be 1..={MAX_KIND_LEN} ASCII characters"
        )));
    }
    let mut bytes = kind.bytes();
    let first = bytes.next().unwrap_or_default();
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return Err(ConnectError::invalid_argument(format!(
            "kvs kind '{kind}' must start with [a-z0-9]"
        )));
    }
    if !bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-') {
        return Err(ConnectError::invalid_argument(format!(
            "kvs kind '{kind}' may only contain [a-z0-9_-]"
        )));
    }
    Ok(())
}

/// Sole generator of DynamoDB partition keys in this module so items can never cross tenants or kinds.
pub fn partition_key(tenant_id: Uuid, kind: &str) -> Result<String, ConnectError> {
    validate_kind(kind)?;
    Ok(format!("{tenant_id}#{kind}"))
}

/// One component of a composite sort key, encoded so UTF-8 byte order matches value order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyPart {
    Str(String),
    U64(u64),
    I64(i64),
    Date(NaiveDate),
    Timestamp(DateTime<Utc>),
    Uuid(Uuid),
}

impl KeyPart {
    pub fn str(value: impl Into<String>) -> Self {
        Self::Str(value.into())
    }

    pub fn u64(value: u64) -> Self {
        Self::U64(value)
    }

    pub fn i64(value: i64) -> Self {
        Self::I64(value)
    }

    pub fn date(value: NaiveDate) -> Self {
        Self::Date(value)
    }

    pub fn timestamp(value: DateTime<Utc>) -> Self {
        Self::Timestamp(value)
    }

    pub fn uuid(value: Uuid) -> Self {
        Self::Uuid(value)
    }

    pub(crate) fn encode_into(&self, out: &mut String) -> Result<(), ConnectError> {
        match self {
            Self::Str(raw) => {
                if raw.is_empty() {
                    return Err(ConnectError::invalid_argument(
                        "kvs key string part must not be empty",
                    ));
                }
                if raw.chars().any(|c| c < ' ') {
                    return Err(ConnectError::invalid_argument(
                        "kvs key string part must not contain control characters (< 0x20)",
                    ));
                }
                out.push_str(raw);
            }
            Self::U64(value) => {
                use std::fmt::Write as _;
                let _ = write!(out, "{value:020}");
            }
            Self::I64(value) => {
                use std::fmt::Write as _;
                // Flip the sign bit so i64::MIN maps to 0 and i64::MAX maps to u64::MAX.
                let biased = (*value as u64) ^ (1u64 << 63);
                let _ = write!(out, "{biased:020}");
            }
            Self::Date(date) => {
                let year = date.year();
                if !(0..=9999).contains(&year) {
                    return Err(ConnectError::invalid_argument(format!(
                        "kvs key date year must be in 0..=9999 (got {year})"
                    )));
                }
                use std::fmt::Write as _;
                let _ = write!(out, "{:04}-{:02}-{:02}", year, date.month(), date.day());
            }
            Self::Timestamp(ts) => {
                let year = ts.year();
                if !(0..=9999).contains(&year) {
                    return Err(ConnectError::invalid_argument(format!(
                        "kvs key timestamp year must be in 0..=9999 (got {year})"
                    )));
                }
                use std::fmt::Write as _;
                let _ = write!(out, "{}", ts.format("%Y-%m-%dT%H:%M:%S%.9fZ"));
            }
            Self::Uuid(id) => {
                use std::fmt::Write as _;
                let _ = write!(out, "{id}");
            }
        }
        Ok(())
    }
}

impl From<String> for KeyPart {
    fn from(value: String) -> Self {
        Self::Str(value)
    }
}

impl From<&str> for KeyPart {
    fn from(value: &str) -> Self {
        Self::Str(value.to_string())
    }
}

impl From<u64> for KeyPart {
    fn from(value: u64) -> Self {
        Self::U64(value)
    }
}

impl From<i64> for KeyPart {
    fn from(value: i64) -> Self {
        Self::I64(value)
    }
}

impl From<NaiveDate> for KeyPart {
    fn from(value: NaiveDate) -> Self {
        Self::Date(value)
    }
}

impl From<DateTime<Utc>> for KeyPart {
    fn from(value: DateTime<Utc>) -> Self {
        Self::Timestamp(value)
    }
}

impl From<Uuid> for KeyPart {
    fn from(value: Uuid) -> Self {
        Self::Uuid(value)
    }
}

/// Composite sort key made of one or more ordered [`KeyPart`] values.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct KvsKey {
    parts: Vec<KeyPart>,
}

impl KvsKey {
    pub fn new() -> Self {
        Self { parts: Vec::new() }
    }

    pub fn single(part: impl Into<KeyPart>) -> Self {
        Self {
            parts: vec![part.into()],
        }
    }

    pub fn from_parts(parts: impl IntoIterator<Item = KeyPart>) -> Self {
        Self {
            parts: parts.into_iter().collect(),
        }
    }

    pub fn push(mut self, part: impl Into<KeyPart>) -> Self {
        self.parts.push(part.into());
        self
    }

    pub fn is_empty(&self) -> bool {
        self.parts.is_empty()
    }

    pub fn len(&self) -> usize {
        self.parts.len()
    }

    pub fn parts(&self) -> &[KeyPart] {
        &self.parts
    }

    /// Encodes a non-empty key with a trailing separator so prefix scans on `["u1"]`
    /// (`"u1\x1f"`) never match sibling keys like `["u10", "a"]` (`"u10\x1f..."`).
    pub fn encode(&self) -> Result<String, ConnectError> {
        if self.parts.is_empty() {
            return Err(ConnectError::invalid_argument(
                "kvs key must contain at least one part",
            ));
        }
        let mut out = String::new();
        for part in &self.parts {
            part.encode_into(&mut out)?;
            out.push(KEY_PART_SEPARATOR);
        }
        if out.len() > MAX_SORT_KEY_BYTES {
            return Err(ConnectError::invalid_argument(format!(
                "kvs key exceeds maximum encoded length of {MAX_SORT_KEY_BYTES} bytes"
            )));
        }
        Ok(out)
    }

    /// Encodes an optional prefix (`None` when empty).
    pub fn encode_prefix(&self) -> Result<Option<String>, ConnectError> {
        if self.is_empty() {
            Ok(None)
        } else {
            self.encode().map(Some)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn encodes_u64_in_numeric_order() {
        let values = [0u64, 1, 9, 10, 99, 100, 1_000_000, u64::MAX];
        let encoded: Vec<String> = values
            .iter()
            .map(|&v| KvsKey::single(v).encode().unwrap())
            .collect();
        for pair in encoded.windows(2) {
            assert!(pair[0] < pair[1], "expected {:?} < {:?}", pair[0], pair[1]);
        }
    }

    #[test]
    fn encodes_i64_in_signed_numeric_order() {
        let values = [i64::MIN, -1_000, -10, -2, -1, 0, 1, 2, 10, 1_000, i64::MAX];
        let encoded: Vec<String> = values
            .iter()
            .map(|&v| KvsKey::single(v).encode().unwrap())
            .collect();
        for pair in encoded.windows(2) {
            assert!(pair[0] < pair[1], "expected {:?} < {:?}", pair[0], pair[1]);
        }
    }

    #[test]
    fn encodes_dates_and_timestamps_in_chronological_order() {
        let d1 = NaiveDate::from_ymd_opt(2025, 12, 31).unwrap();
        let d2 = NaiveDate::from_ymd_opt(2026, 1, 1).unwrap();
        let d3 = NaiveDate::from_ymd_opt(2026, 1, 31).unwrap();
        assert!(KvsKey::single(d1).encode().unwrap() < KvsKey::single(d2).encode().unwrap());
        assert!(KvsKey::single(d2).encode().unwrap() < KvsKey::single(d3).encode().unwrap());

        let t1 = Utc.with_ymd_and_hms(2026, 1, 1, 0, 0, 0).unwrap();
        let t2 = t1 + chrono::Duration::nanoseconds(5);
        let t3 = t1 + chrono::Duration::seconds(1);
        assert!(KvsKey::single(t1).encode().unwrap() < KvsKey::single(t2).encode().unwrap());
        assert!(KvsKey::single(t2).encode().unwrap() < KvsKey::single(t3).encode().unwrap());
    }

    #[test]
    fn rejects_out_of_range_years_control_chars_and_empty_parts() {
        let neg_date = NaiveDate::from_ymd_opt(-1, 1, 1).unwrap();
        assert!(KvsKey::single(neg_date).encode().is_err());

        let neg_ts = Utc.with_ymd_and_hms(-1, 1, 1, 0, 0, 0).unwrap();
        assert!(KvsKey::single(neg_ts).encode().is_err());

        assert!(KvsKey::new().encode().is_err());
        assert!(KvsKey::single("").encode().is_err());
        assert!(KvsKey::single("bad\x1fkey").encode().is_err());
        assert!(KvsKey::single("bad\0key").encode().is_err());
        assert!(KvsKey::single("bad\nkey").encode().is_err());
        assert!(KvsKey::single("a".repeat(MAX_SORT_KEY_BYTES))
            .encode()
            .is_err());
    }

    #[test]
    fn prefix_separator_prevents_sibling_collisions() {
        let prefix = KvsKey::single("u1").encode().unwrap();
        let exact = KvsKey::single("u1").encode().unwrap();
        let child = KvsKey::single("u1").push("a").encode().unwrap();
        let sibling_num = KvsKey::single("u10").push("a").encode().unwrap();
        let sibling_space = KvsKey::single("u1 ").encode().unwrap();
        let sibling_bang = KvsKey::single("u1!").encode().unwrap();

        assert!(exact.starts_with(&prefix));
        assert!(child.starts_with(&prefix));
        assert!(!sibling_num.starts_with(&prefix));
        assert!(!sibling_space.starts_with(&prefix));
        assert!(!sibling_bang.starts_with(&prefix));
        assert!(exact < child);
        assert!(child < sibling_space);
        assert!(sibling_space < sibling_bang);
    }

    #[test]
    fn validates_kind_and_scopes_partition_key_by_tenant() {
        let tenant = Uuid::nil();
        assert_eq!(
            partition_key(tenant, "user_draft-1").unwrap(),
            format!("{tenant}#user_draft-1")
        );
        for bad in ["", "Upper", "-lead", "_lead", "a#b", "a b"] {
            assert!(validate_kind(bad).is_err(), "expected {bad:?} to fail");
        }
        assert!(validate_kind(&"a".repeat(MAX_KIND_LEN + 1)).is_err());
    }
}
