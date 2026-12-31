use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::time::Duration;

use aws_sdk_dynamodb::config::Credentials;
use aws_sdk_dynamodb::error::{DisplayErrorContext, SdkError};
use aws_sdk_dynamodb::operation::create_table::CreateTableError;
use aws_sdk_dynamodb::operation::describe_table::DescribeTableError;
use aws_sdk_dynamodb::operation::put_item::builders::PutItemFluentBuilder;
use aws_sdk_dynamodb::operation::put_item::PutItemError;
use aws_sdk_dynamodb::types::{
    AttributeDefinition, AttributeValue, BillingMode, KeySchemaElement, KeyType, ReturnValue,
    ReturnValuesOnConditionCheckFailure, ScalarAttributeType, TimeToLiveSpecification,
    TimeToLiveStatus,
};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::connect::ConnectError;

use super::{
    partition_key, KeyFilter, KvsItem, KvsKey, ListOptions, ListPage, EXPIRES_AT_MS_ATTRIBUTE,
    KVS_CALL_DEADLINE, KVS_OPERATION_TIMEOUT, MAX_LIST_LIMIT, MAX_PAYLOAD_BYTES,
    MAX_SORT_KEY_BYTES, RANGE_END_SUFFIX, TTL_ATTRIBUTE,
};

const PK_ATTR: &str = "pk";
const SK_ATTR: &str = "sk";
const KIND_ATTR: &str = "kind";
const PAYLOAD_ATTR: &str = "payload";
const UPDATED_AT_ATTR: &str = "updated_at";
/// A new value with every write. `update` writes only over the revision that it has read, and a conditional write
/// recognizes by it what it has written itself.
const REVISION_ATTR: &str = "rev";

/// Most items that one `Query` of `list` reads. DynamoDB also stops after 1 MB.
const MAX_QUERY_ITEMS: usize = 1_000;

#[derive(Debug, Clone)]
pub struct KvsStoreSettings {
    pub table_name: String,
    pub region: String,
    pub endpoint_url: Option<String>,
    /// Access key ID and secret for DynamoDB Local only. `None` uses the default AWS SDK chain
    /// (on ECS, the task role).
    pub credentials: Option<(String, String)>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PageCursor {
    k: String,
    sk: String,
}

#[derive(Clone)]
pub struct KvsStore {
    client: aws_sdk_dynamodb::Client,
    table_name: String,
}

impl KvsStore {
    pub async fn from_settings(
        settings: KvsStoreSettings,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let http_client = aws_smithy_http_client::Builder::new()
            .tls_provider(aws_smithy_http_client::tls::Provider::Rustls(
                aws_smithy_http_client::tls::rustls_provider::CryptoMode::Ring,
            ))
            .build_https();
        let timeout_config = aws_smithy_types::timeout::TimeoutConfig::builder()
            .operation_timeout(KVS_OPERATION_TIMEOUT)
            .build();

        let mut loader = aws_config::defaults(aws_config::BehaviorVersion::latest())
            .region(aws_config::Region::new(settings.region))
            .http_client(http_client)
            .timeout_config(timeout_config);
        if let Some((id, secret)) = settings.credentials {
            loader = loader.credentials_provider(Credentials::new(id, secret, None, None, "kvs"));
        }
        let shared_config = loader.load().await;

        let mut builder = aws_sdk_dynamodb::config::Builder::from(&shared_config);
        if let Some(endpoint) = settings.endpoint_url {
            builder = builder.endpoint_url(endpoint);
        }

        Ok(Self {
            client: aws_sdk_dynamodb::Client::from_conf(builder.build()),
            table_name: settings.table_name,
        })
    }

    pub fn table_name(&self) -> &str {
        &self.table_name
    }

    /// Creates the table and enables TTL when missing. Intended for DynamoDB Local only;
    /// on AWS, the CDK stack provisions the table.
    pub async fn ensure_table_exists(&self) -> Result<(), ConnectError> {
        let exists = match self
            .client
            .describe_table()
            .table_name(&self.table_name)
            .send()
            .await
        {
            Ok(_) => true,
            Err(err) if is_resource_not_found(&err) => false,
            Err(err) => return Err(map_dynamodb_error("DescribeTable", &err)),
        };

        if !exists {
            let create = self
                .client
                .create_table()
                .table_name(&self.table_name)
                .billing_mode(BillingMode::PayPerRequest)
                .key_schema(
                    KeySchemaElement::builder()
                        .attribute_name(PK_ATTR)
                        .key_type(KeyType::Hash)
                        .build()
                        .map_err(|err| {
                            tracing::error!(error = %err, "failed to build hash key schema");
                            ConnectError::internal("internal server error")
                        })?,
                )
                .key_schema(
                    KeySchemaElement::builder()
                        .attribute_name(SK_ATTR)
                        .key_type(KeyType::Range)
                        .build()
                        .map_err(|err| {
                            tracing::error!(error = %err, "failed to build range key schema");
                            ConnectError::internal("internal server error")
                        })?,
                )
                .attribute_definitions(
                    AttributeDefinition::builder()
                        .attribute_name(PK_ATTR)
                        .attribute_type(ScalarAttributeType::S)
                        .build()
                        .map_err(|err| {
                            tracing::error!(error = %err, "failed to build pk attribute definition");
                            ConnectError::internal("internal server error")
                        })?,
                )
                .attribute_definitions(
                    AttributeDefinition::builder()
                        .attribute_name(SK_ATTR)
                        .attribute_type(ScalarAttributeType::S)
                        .build()
                        .map_err(|err| {
                            tracing::error!(error = %err, "failed to build sk attribute definition");
                            ConnectError::internal("internal server error")
                        })?,
                )
                .send()
                .await;

            if let Err(err) = create {
                if !is_resource_in_use(&err) {
                    return Err(map_dynamodb_error("CreateTable", &err));
                }
            }
        }

        let ttl_enabled = match self
            .client
            .describe_time_to_live()
            .table_name(&self.table_name)
            .send()
            .await
        {
            Ok(out) => out
                .time_to_live_description()
                .and_then(|d| d.time_to_live_status())
                .is_some_and(|s| {
                    matches!(s, TimeToLiveStatus::Enabled | TimeToLiveStatus::Enabling)
                }),
            Err(err) => {
                tracing::debug!(
                    error = %DisplayErrorContext(&err),
                    "DescribeTimeToLive failed; attempting UpdateTimeToLive"
                );
                false
            }
        };

        if !ttl_enabled {
            let ttl_spec = TimeToLiveSpecification::builder()
                .attribute_name(TTL_ATTRIBUTE)
                .enabled(true)
                .build()
                .map_err(|err| {
                    tracing::error!(error = %err, "failed to build TTL specification");
                    ConnectError::internal("internal server error")
                })?;

            if let Err(err) = self
                .client
                .update_time_to_live()
                .table_name(&self.table_name)
                .time_to_live_specification(ttl_spec)
                .send()
                .await
            {
                let msg = err.as_service_error().and_then(|e| e.meta().message());
                let already_enabled = msg.is_some_and(|m| {
                    let lower = m.to_ascii_lowercase();
                    lower.contains("already enabled") || lower.contains("already")
                });
                if !already_enabled {
                    return Err(map_dynamodb_error("UpdateTimeToLive", &err));
                }
            }
        }

        Ok(())
    }

    /// Writes or replaces an item scoped strictly to `tenant_id` and `T::KIND`. The last write wins; see
    /// [`Self::put_new`] and [`Self::update`] when requests can meet at one key.
    pub async fn put<T: KvsItem>(&self, tenant_id: Uuid, item: &T) -> Result<(), ConnectError> {
        self.put_request(tenant_id, item)?
            .send()
            .await
            .map_err(|err| map_dynamodb_error("PutItem", &err))?;
        Ok(())
    }

    /// Writes an item unless there is a live one at its key. Returns whether it was written.
    pub async fn put_new<T: KvsItem>(
        &self,
        tenant_id: Uuid,
        item: &T,
    ) -> Result<bool, ConnectError> {
        let request = self
            .put_request(tenant_id, item)?
            .condition_expression(format!(
                "attribute_not_exists({PK_ATTR}) OR {EXPIRES_AT_MS_ATTRIBUTE} <= :now_ms"
            ))
            .expression_attribute_values(
                ":now_ms",
                AttributeValue::N(Utc::now().timestamp_millis().to_string()),
            );
        put_if_condition_holds(request).await
    }

    /// Changes an item from what it is now, and returns it, or `None` when there is none. If another request
    /// changes the item at the same time, `change` runs again on what that request wrote.
    pub async fn update<T: KvsItem>(
        &self,
        tenant_id: Uuid,
        key: &KvsKey,
        change: impl Fn(&mut T) -> Result<(), ConnectError> + Send + Sync,
    ) -> Result<Option<T>, ConnectError> {
        within_deadline(
            T::KIND,
            tenant_id,
            self.update_until_written(tenant_id, key, change),
        )
        .await
    }

    async fn update_until_written<T: KvsItem>(
        &self,
        tenant_id: Uuid,
        key: &KvsKey,
        change: impl Fn(&mut T) -> Result<(), ConnectError> + Send + Sync,
    ) -> Result<Option<T>, ConnectError> {
        for wait_ms in [0u64, 10, 20, 40, 80, 160, 320, 640] {
            // Requests that met once must not meet again: spread each wait over twice its length.
            let spread = u64::from(Uuid::new_v4().as_bytes()[0]) * wait_ms / 255;
            tokio::time::sleep(Duration::from_millis(wait_ms + spread)).await;

            let Some(attrs) = self.read(tenant_id, T::KIND, key).await? else {
                return Ok(None);
            };
            let mut item = decode_item::<T>(&attrs)?;
            change(&mut item)?;
            if item.key() != *key {
                tracing::error!(kind = T::KIND, "a kvs update must not change the key");
                return Err(ConnectError::internal("internal server error"));
            }
            let Some(revision) = attrs.get(REVISION_ATTR).cloned() else {
                tracing::error!(kind = T::KIND, "kvs item missing revision attribute");
                return Err(ConnectError::internal("internal server error"));
            };
            let request = self
                .put_request(tenant_id, &item)?
                .condition_expression(format!("{REVISION_ATTR} = :rev"))
                .expression_attribute_values(":rev", revision);
            if put_if_condition_holds(request).await? {
                return Ok(Some(item));
            }
        }
        Err(ConnectError::aborted(
            "too many requests are changing this item",
        ))
    }

    fn put_request<T: KvsItem>(
        &self,
        tenant_id: Uuid,
        item: &T,
    ) -> Result<PutItemFluentBuilder, ConnectError> {
        let pk = partition_key(tenant_id, T::KIND)?;
        let sk = item.key().encode()?;
        let payload = serde_json::to_string(item).map_err(|err| {
            tracing::error!(error = %err, kind = T::KIND, "failed to serialize kvs item");
            ConnectError::internal("internal server error")
        })?;
        if payload.len() > MAX_PAYLOAD_BYTES {
            return Err(ConnectError::invalid_argument(format!(
                "kvs item payload exceeds maximum size of {MAX_PAYLOAD_BYTES} bytes"
            )));
        }

        let now_ms = Utc::now().timestamp_millis();
        let mut req = self
            .client
            .put_item()
            .table_name(&self.table_name)
            .item(PK_ATTR, AttributeValue::S(pk))
            .item(SK_ATTR, AttributeValue::S(sk))
            .item(KIND_ATTR, AttributeValue::S(T::KIND.to_string()))
            .item(PAYLOAD_ATTR, AttributeValue::S(payload))
            .item(UPDATED_AT_ATTR, AttributeValue::N(now_ms.to_string()))
            .item(REVISION_ATTR, AttributeValue::S(Uuid::new_v4().to_string()));

        if let Some(expires_at) = item.expires_at() {
            let (ttl_secs, expires_ms) = encode_expiry(expires_at);
            req = req
                .item(TTL_ATTRIBUTE, AttributeValue::N(ttl_secs.to_string()))
                .item(
                    EXPIRES_AT_MS_ATTRIBUTE,
                    AttributeValue::N(expires_ms.to_string()),
                );
        }

        Ok(req)
    }

    /// Reads an item with strong consistency. Returns `Ok(None)` when absent or expired.
    pub async fn get<T: KvsItem>(
        &self,
        tenant_id: Uuid,
        key: &KvsKey,
    ) -> Result<Option<T>, ConnectError> {
        self.read(tenant_id, T::KIND, key)
            .await?
            .map(|attrs| decode_item(&attrs))
            .transpose()
    }

    async fn read(
        &self,
        tenant_id: Uuid,
        kind: &str,
        key: &KvsKey,
    ) -> Result<Option<HashMap<String, AttributeValue>>, ConnectError> {
        let pk = partition_key(tenant_id, kind)?;
        let sk = key.encode()?;

        let output = self
            .client
            .get_item()
            .table_name(&self.table_name)
            .key(PK_ATTR, AttributeValue::S(pk))
            .key(SK_ATTR, AttributeValue::S(sk))
            .consistent_read(true)
            .send()
            .await
            .map_err(|err| map_dynamodb_error("GetItem", &err))?;

        let now_ms = Utc::now().timestamp_millis();
        Ok(output.item.filter(|attrs| !is_expired(attrs, now_ms)))
    }

    /// Deletes an item inside `tenant_id` and `T::KIND`, and returns whether there was a live one. Deleting a
    /// missing item succeeds. Of two calls at the same time, at most one gets `true`, so a one-time token counts
    /// only for the request whose `delete` returned `true`. When the answer of DynamoDB gets lost and the SDK
    /// asks again, the item is already gone and the call returns `false`.
    pub async fn delete<T: KvsItem>(
        &self,
        tenant_id: Uuid,
        key: &KvsKey,
    ) -> Result<bool, ConnectError> {
        let pk = partition_key(tenant_id, T::KIND)?;
        let sk = key.encode()?;

        let result = self
            .client
            .delete_item()
            .table_name(&self.table_name)
            .key(PK_ATTR, AttributeValue::S(pk))
            .key(SK_ATTR, AttributeValue::S(sk))
            .condition_expression(format!("attribute_exists({PK_ATTR})"))
            .return_values(ReturnValue::AllOld)
            .send()
            .await;
        match result {
            Ok(output) => {
                let now_ms = Utc::now().timestamp_millis();
                Ok(output
                    .attributes
                    .is_some_and(|attrs| !is_expired(&attrs, now_ms)))
            }
            Err(err)
                if err
                    .as_service_error()
                    .is_some_and(|e| e.is_conditional_check_failed_exception()) =>
            {
                Ok(false)
            }
            Err(err) => Err(map_dynamodb_error("DeleteItem", &err)),
        }
    }

    /// Lists live items in key order (ascending by default) using strongly consistent reads.
    ///
    /// Expired items are filtered both server-side and in Rust so they are never returned even
    /// while DynamoDB TTL deletion is still pending.
    pub async fn list<T: KvsItem>(
        &self,
        tenant_id: Uuid,
        options: ListOptions,
    ) -> Result<ListPage<T>, ConnectError> {
        let pk = partition_key(tenant_id, T::KIND)?;
        if options.limit == 0 || options.limit > MAX_LIST_LIMIT {
            return Err(ConnectError::invalid_argument(format!(
                "kvs list limit must be in 1..={MAX_LIST_LIMIT}"
            )));
        }

        let mut start_sk = match options.cursor.as_deref() {
            Some(raw) => Some(decode_cursor(raw, T::KIND)?),
            None => None,
        };

        let key_condition = build_key_condition(&options.filter)?;
        // DynamoDB refuses to start outside the keys of the list. Such a cursor belongs to another list.
        if start_sk
            .as_deref()
            .is_some_and(|sk| !key_condition.holds(sk))
        {
            return Err(ConnectError::invalid_argument(
                "kvs pagination cursor does not match requested keys",
            ));
        }
        let now_ms = Utc::now().timestamp_millis();
        within_deadline(T::KIND, tenant_id, async {
            let mut items = Vec::with_capacity(options.limit);
            let mut last_live_sk: Option<String> = None;
            let mut query_limit = options.limit;

            loop {
                let mut req = self
                    .client
                    .query()
                    .table_name(&self.table_name)
                    .key_condition_expression(&key_condition.expression)
                    .filter_expression(format!(
                        "attribute_not_exists({EXPIRES_AT_MS_ATTRIBUTE}) OR {EXPIRES_AT_MS_ATTRIBUTE} > :now_ms"
                    ))
                    .expression_attribute_values(":pk", AttributeValue::S(pk.clone()))
                    .expression_attribute_values(
                        ":now_ms",
                        AttributeValue::N(now_ms.to_string()),
                    )
                    .consistent_read(true)
                    .scan_index_forward(options.ascending)
                    .limit(query_limit as i32);

                for (name, value) in &key_condition.values {
                    req = req.expression_attribute_values(*name, value.clone());
                }

                // Always build ExclusiveStartKey from the caller's pk so a cursor cannot cross tenants.
                if let Some(sk) = start_sk.as_ref() {
                    req = req
                        .exclusive_start_key(PK_ATTR, AttributeValue::S(pk.clone()))
                        .exclusive_start_key(SK_ATTR, AttributeValue::S(sk.clone()));
                }

                let output = req
                    .send()
                    .await
                    .map_err(|err| map_dynamodb_error("Query", &err))?;

                let check_now_ms = Utc::now().timestamp_millis();
                let live_before = items.len();
                start_sk = output
                    .last_evaluated_key
                    .as_ref()
                    .and_then(extract_sk)
                    .map(str::to_string);
                for attrs in output.items.unwrap_or_default() {
                    if is_expired(&attrs, check_now_ms) {
                        continue;
                    }
                    if items.len() == options.limit {
                        // This query has read past the page. The next page starts after the last item of this one.
                        start_sk = last_live_sk.clone();
                        break;
                    }
                    items.push(decode_item::<T>(&attrs)?);
                    last_live_sk = extract_sk(&attrs).map(str::to_string);
                }

                if start_sk.is_none() || items.len() == options.limit {
                    break;
                }
                query_limit = next_query_limit(
                    query_limit,
                    items.len() - live_before,
                    options.limit - items.len(),
                );
            }

            let next_cursor = start_sk
                .map(|sk| encode_cursor(T::KIND, &sk))
                .transpose()?;
            Ok(ListPage { items, next_cursor })
        })
        .await
    }
}

/// Ends a call that sends several requests before the web server gives up on it.
async fn within_deadline<R>(
    kind: &str,
    tenant_id: Uuid,
    call: impl Future<Output = Result<R, ConnectError>>,
) -> Result<R, ConnectError> {
    tokio::time::timeout(KVS_CALL_DEADLINE, call)
        .await
        .unwrap_or_else(|_| {
            tracing::warn!(kind, tenant_id = %tenant_id, "kvs call timed out");
            Err(ConnectError::unavailable(
                "key-value store temporarily unavailable",
            ))
        })
}

/// The `Limit` of the next query of a `list` that still misses `missing` items, after a query with the limit
/// `last` found `live` ones. `Limit` counts expired items, too, and every item read costs money: expect the same
/// share of live items again, and read four times as many when there was none, so that a long run of expired
/// items ends soon.
fn next_query_limit(last: usize, live: usize, missing: usize) -> usize {
    let most = (last * 4).min(MAX_QUERY_ITEMS);
    if live == 0 {
        most
    } else {
        (missing * last).div_ceil(live).clamp(missing, most)
    }
}

struct KeyCondition {
    expression: String,
    values: Vec<(&'static str, AttributeValue)>,
}

impl KeyCondition {
    /// Whether a list with this condition can contain the sort key.
    fn holds(&self, sk: &str) -> bool {
        self.values.iter().all(|(name, value)| {
            value.as_s().is_ok_and(|bound| match *name {
                ":prefix" => sk.starts_with(bound.as_str()),
                ":start" => sk >= bound.as_str(),
                _ => sk <= bound.as_str(),
            })
        })
    }
}

/// Sends a conditional write. Returns `false` when its condition does not hold.
///
/// When the answer of DynamoDB gets lost, the SDK sends the write again, and its condition no longer holds
/// because of the first one. The revision tells that this call has written the item: without it, `update` would
/// change the item twice.
async fn put_if_condition_holds(request: PutItemFluentBuilder) -> Result<bool, ConnectError> {
    let revision = |item: &HashMap<String, AttributeValue>| item.get(REVISION_ATTR).cloned();
    let written = request.get_item().as_ref().and_then(revision);
    let result = request
        .return_values_on_condition_check_failure(ReturnValuesOnConditionCheckFailure::AllOld)
        .send()
        .await;
    match result {
        Ok(_) => Ok(true),
        Err(err) => match err.as_service_error() {
            Some(PutItemError::ConditionalCheckFailedException(refusal)) => {
                let found = refusal.item().and_then(revision);
                Ok(found.is_some() && found == written)
            }
            _ => Err(map_dynamodb_error("PutItem", &err)),
        },
    }
}

fn build_key_condition(filter: &KeyFilter) -> Result<KeyCondition, ConnectError> {
    match filter {
        KeyFilter::All => Ok(KeyCondition {
            expression: format!("{PK_ATTR} = :pk"),
            values: Vec::new(),
        }),
        KeyFilter::Prefix(prefix) => match prefix.encode_prefix()? {
            None => Ok(KeyCondition {
                expression: format!("{PK_ATTR} = :pk"),
                values: Vec::new(),
            }),
            Some(encoded) => Ok(KeyCondition {
                expression: format!("{PK_ATTR} = :pk AND begins_with({SK_ATTR}, :prefix)"),
                values: vec![(":prefix", AttributeValue::S(encoded))],
            }),
        },
        KeyFilter::Range { start, end } => {
            let start_enc = match start {
                Some(k) => k.encode_prefix()?,
                None => None,
            };
            let end_upper = match end {
                Some(k) => k
                    .encode_prefix()?
                    .map(|encoded| format!("{encoded}{RANGE_END_SUFFIX}")),
                None => None,
            };
            if let (Some(s), Some(e)) = (&start_enc, &end_upper) {
                if s > e {
                    return Err(ConnectError::invalid_argument(
                        "kvs range start must not be greater than end",
                    ));
                }
            }
            match (start_enc, end_upper) {
                (None, None) => Ok(KeyCondition {
                    expression: format!("{PK_ATTR} = :pk"),
                    values: Vec::new(),
                }),
                (Some(s), None) => Ok(KeyCondition {
                    expression: format!("{PK_ATTR} = :pk AND {SK_ATTR} >= :start"),
                    values: vec![(":start", AttributeValue::S(s))],
                }),
                (None, Some(e)) => Ok(KeyCondition {
                    expression: format!("{PK_ATTR} = :pk AND {SK_ATTR} <= :end"),
                    values: vec![(":end", AttributeValue::S(e))],
                }),
                (Some(s), Some(e)) => Ok(KeyCondition {
                    expression: format!("{PK_ATTR} = :pk AND {SK_ATTR} BETWEEN :start AND :end"),
                    values: vec![
                        (":start", AttributeValue::S(s)),
                        (":end", AttributeValue::S(e)),
                    ],
                }),
            }
        }
    }
}

fn encode_expiry(expires_at: DateTime<Utc>) -> (i64, i64) {
    let expires_ms = expires_at.timestamp_millis();
    let ttl_secs = expires_at.timestamp() + i64::from(expires_at.timestamp_subsec_nanos() > 0);
    (ttl_secs, expires_ms)
}

fn is_expired(attrs: &HashMap<String, AttributeValue>, now_ms: i64) -> bool {
    let Some(val) = attrs.get(EXPIRES_AT_MS_ATTRIBUTE) else {
        return false;
    };
    match val.as_n().ok().and_then(|s| s.parse::<i64>().ok()) {
        Some(expires_ms) => expires_ms <= now_ms,
        None => true,
    }
}

fn extract_sk(key: &HashMap<String, AttributeValue>) -> Option<&str> {
    key.get(SK_ATTR)?.as_s().ok().map(String::as_str)
}

fn encode_cursor(kind: &str, sk: &str) -> Result<String, ConnectError> {
    let raw = serde_json::to_vec(&PageCursor {
        k: kind.to_string(),
        sk: sk.to_string(),
    })
    .map_err(|err| {
        tracing::error!(error = %err, "failed to encode kvs cursor");
        ConnectError::internal("internal server error")
    })?;
    Ok(URL_SAFE_NO_PAD.encode(raw))
}

fn decode_cursor(cursor: &str, expected_kind: &str) -> Result<String, ConnectError> {
    let bytes = URL_SAFE_NO_PAD
        .decode(cursor)
        .map_err(|_| ConnectError::invalid_argument("invalid kvs pagination cursor"))?;
    let decoded: PageCursor = serde_json::from_slice(&bytes)
        .map_err(|_| ConnectError::invalid_argument("invalid kvs pagination cursor"))?;
    if decoded.k != expected_kind || decoded.sk.is_empty() {
        return Err(ConnectError::invalid_argument(
            "kvs pagination cursor does not match requested item kind",
        ));
    }
    if decoded.sk.len() > MAX_SORT_KEY_BYTES {
        return Err(ConnectError::invalid_argument(
            "invalid kvs pagination cursor",
        ));
    }
    Ok(decoded.sk)
}

fn decode_item<T: KvsItem>(attrs: &HashMap<String, AttributeValue>) -> Result<T, ConnectError> {
    let payload = attrs
        .get(PAYLOAD_ATTR)
        .and_then(|v| v.as_s().ok())
        .ok_or_else(|| {
            tracing::error!(kind = T::KIND, "kvs item missing string payload attribute");
            ConnectError::internal("internal server error")
        })?;
    serde_json::from_str(payload).map_err(|err| {
        tracing::error!(error = %err, kind = T::KIND, "failed to deserialize kvs item payload");
        ConnectError::internal("internal server error")
    })
}

fn is_resource_not_found(err: &SdkError<DescribeTableError>) -> bool {
    matches!(
        err.as_service_error(),
        Some(DescribeTableError::ResourceNotFoundException(_))
    ) || matches!(
        err.as_service_error().and_then(|e| e.meta().code()),
        Some("ResourceNotFoundException")
    )
}

fn is_resource_in_use(err: &SdkError<CreateTableError>) -> bool {
    matches!(
        err.as_service_error(),
        Some(CreateTableError::ResourceInUseException(_))
    ) || matches!(
        err.as_service_error().and_then(|e| e.meta().code()),
        Some("ResourceInUseException")
    )
}

fn map_dynamodb_error<E>(operation: &str, err: &SdkError<E>) -> ConnectError
where
    E: std::error::Error + fmt::Debug + 'static,
{
    tracing::warn!(
        operation,
        error = %DisplayErrorContext(err),
        "DynamoDB operation failed"
    );
    ConnectError::unavailable("key-value store temporarily unavailable")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_round_trips_and_rejects_wrong_kind_or_corrupt_input() {
        let encoded = encode_cursor("draft", "u1\x1f001\x1f").unwrap();
        assert_eq!(decode_cursor(&encoded, "draft").unwrap(), "u1\x1f001\x1f");
        assert!(decode_cursor(&encoded, "session").is_err());
        assert!(decode_cursor("not-valid-base64!!!", "draft").is_err());
        let empty_sk = URL_SAFE_NO_PAD.encode(br#"{"k":"draft","sk":""}"#);
        assert!(decode_cursor(&empty_sk, "draft").is_err());
        let long_sk = encode_cursor("draft", &"a".repeat(MAX_SORT_KEY_BYTES + 1)).unwrap();
        assert!(decode_cursor(&long_sk, "draft").is_err());
    }

    #[test]
    fn next_query_reads_little_among_live_items_and_much_behind_expired_ones() {
        // One of 50 was expired: read about the one that is missing, not a second page.
        assert_eq!(next_query_limit(50, 49, 1), 2);
        assert_eq!(next_query_limit(50, 25, 25), 50);
        // Nothing but expired items, or almost.
        assert_eq!(next_query_limit(1, 0, 1), 4);
        assert_eq!(next_query_limit(50, 1, 49), 200);
        assert_eq!(next_query_limit(800, 0, 50), MAX_QUERY_ITEMS);
        // A query that DynamoDB ended after 1 MB.
        assert_eq!(next_query_limit(200, 200, 100), 100);
    }

    #[test]
    fn expiry_boundary_treats_now_as_expired_and_missing_as_live() {
        let now = 1_700_000_000_000i64;
        assert!(!is_expired(&HashMap::new(), now));

        let mut exact = HashMap::new();
        exact.insert(
            EXPIRES_AT_MS_ATTRIBUTE.to_string(),
            AttributeValue::N(now.to_string()),
        );
        assert!(is_expired(&exact, now));

        let mut future = HashMap::new();
        future.insert(
            EXPIRES_AT_MS_ATTRIBUTE.to_string(),
            AttributeValue::N((now + 1).to_string()),
        );
        assert!(!is_expired(&future, now));

        let mut malformed = HashMap::new();
        malformed.insert(
            EXPIRES_AT_MS_ATTRIBUTE.to_string(),
            AttributeValue::S("not-a-number".to_string()),
        );
        assert!(is_expired(&malformed, now));
    }

    #[test]
    fn range_validation_rejects_reversed_bounds_and_allows_child_start() {
        let start = Some(KvsKey::single("b"));
        let end = Some(KvsKey::single("a"));
        assert!(build_key_condition(&KeyFilter::Range { start, end }).is_err());

        let child_start = Some(KvsKey::single("a").push("child"));
        let parent_end = Some(KvsKey::single("a"));
        assert!(build_key_condition(&KeyFilter::Range {
            start: child_start,
            end: parent_end
        })
        .is_ok());
    }
}
