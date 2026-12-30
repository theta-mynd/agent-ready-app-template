include!(concat!(env!("OUT_DIR"), "/packages.rs"));

use chrono::{DateTime, Utc};
use pbjson_types::Timestamp;

pub fn datetime_to_proto_timestamp(dt: DateTime<Utc>) -> Timestamp {
    Timestamp {
        seconds: dt.timestamp(),
        nanos: dt.timestamp_subsec_nanos() as i32,
    }
}
