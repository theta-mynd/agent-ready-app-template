pub mod engine;
pub mod rpc;
pub mod worker;

use std::collections::BTreeMap;
use std::time::Duration;

use serde_json::{Map, Value};

use crate::connect::ConnectError;

pub use engine::{
    run_idempotent_step, DomainRejection, OrchestrationRecord, OrchestrationRuntime,
    OrchestrationStep, OrchestrationWorkflow, StepContext, StepError, StepFuture,
};
pub use worker::{run_recovery_pass, spawn_recovery_worker};

/// Default caller wait budget (below `apps/web`'s 10 s `DEFAULT_API_CALL_TIMEOUT_MS`).
pub const DEFAULT_CALLER_TIMEOUT_MS: u64 = 7_000;
/// Maximum allowed caller wait budget so the API responds before `apps/web` times out.
pub const MAX_CALLER_TIMEOUT_MS: u64 = 9_500;
pub const DEFAULT_CALLER_TIMEOUT: Duration = Duration::from_millis(DEFAULT_CALLER_TIMEOUT_MS);

/// Default lease TTL held while a worker actively drives an orchestration run.
pub const DEFAULT_LEASE_DURATION: Duration = Duration::from_secs(15);

/// Default background poll interval in seconds (`0` disables polling).
pub const DEFAULT_RECOVERY_INTERVAL_SECS: u64 = 30;

pub const MAX_REQUEST_ID_CHARS: usize = 128;
pub const MAX_OPERATION_CHARS: usize = 128;

pub const ERROR_REASON_REQUEST_CONFLICT: &str = "request_conflict";
pub const ERROR_REASON_IN_PROGRESS: &str = "orchestration_in_progress";

pub fn validate_request_id(raw: &str) -> Result<String, ConnectError> {
    let trimmed = raw.trim();
    let len = trimmed.chars().count();
    if len == 0 {
        return Err(ConnectError::invalid_argument(
            "request_id must not be empty",
        ));
    }
    if len > MAX_REQUEST_ID_CHARS {
        return Err(ConnectError::invalid_argument(format!(
            "request_id must be at most {MAX_REQUEST_ID_CHARS} characters"
        )));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(ConnectError::invalid_argument(
            "request_id must not contain control characters",
        ));
    }
    Ok(trimmed.to_string())
}

/// Recursively sorts JSON object keys so equivalent payloads produce identical text for
/// deterministic conflict detection and replay.
pub fn canonical_json(value: &Value) -> String {
    let normalized = sort_json_value(value);
    serde_json::to_string(&normalized).unwrap_or_else(|_| "null".to_string())
}

fn sort_json_value(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(sort_json_value).collect()),
        Value::Object(map) => {
            let sorted: BTreeMap<String, Value> = map
                .iter()
                .map(|(k, v)| (k.clone(), sort_json_value(v)))
                .collect();
            let mut out = Map::with_capacity(sorted.len());
            for (k, v) in sorted {
                out.insert(k, v);
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::ConnectCode;
    use serde_json::json;

    #[test]
    fn canonical_json_ignores_object_key_order() {
        let a = json!({ "b": 1, "a": { "z": true, "y": [{ "d": 2, "c": 3 }] } });
        let b = json!({ "a": { "y": [{ "c": 3, "d": 2 }], "z": true }, "b": 1 });
        assert_eq!(canonical_json(&a), canonical_json(&b));
    }

    #[test]
    fn validate_request_id_enforces_bounds() {
        assert_eq!(validate_request_id("  req-1  ").unwrap(), "req-1");
        assert_eq!(
            validate_request_id("   ").unwrap_err().code,
            ConnectCode::InvalidArgument
        );
        assert_eq!(
            validate_request_id("a\u{0}b").unwrap_err().code,
            ConnectCode::InvalidArgument
        );
        assert_eq!(
            validate_request_id(&"a".repeat(MAX_REQUEST_ID_CHARS + 1))
                .unwrap_err()
                .code,
            ConnectCode::InvalidArgument
        );
    }
}
