//! Helpers for the integration tests of the app and of its domain crates.

// arat:module:api-test-mods

use std::cell::RefCell;
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::future::Future;
use std::hash::{Hash, Hasher};
use std::io;
use std::path::PathBuf;
use std::sync::{Arc, Once};
use std::time::Duration;

use axum::body::Body;
use axum::http::{header, Method, Request, StatusCode};
use axum::Router;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use base64::Engine as _;
use chrono::Utc;
use http_body_util::BodyExt;
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use prost::Message;
use serde_json::Value;
use sqlx::migrate::Migrator;
use sqlx::postgres::PgPoolOptions;
use sqlx::{AssertSqlSafe, Connection, PgConnection, PgPool};
use tokio::sync::OnceCell;
use tower::ServiceExt;
use tracing_subscriber::filter::dynamic_filter_fn;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::Layer;

use agent_ready_app_api::auth::{
    JwtVerifier, UserClaims, EXPECTED_AUDIENCE, EXPECTED_ISSUER, USER_TOKEN_HEADER,
};
use agent_ready_app_api::connect::{CONTENT_TYPE_JSON, CONTENT_TYPE_PROTO, ERROR_REASON_TYPE};
use agent_ready_app_api::env_file::env_or_dotenv_for_tests;
use agent_ready_app_api::proto::common::v1::ErrorReason;
use agent_ready_app_api::{build_router, AppState, Domain};

pub const TEST_JWT_SECRET: &str = "integration-test-internal-api-jwt-secret-32-bytes-minimum";

const MIGRATOR_CONNECT_HINT: &str = concat!(
    "connect to the local PostgreSQL of the tests as migrator ",
    "(start with: docker compose --profile standard up -d --wait postgres-test)",
);

const TEMPLATE_DB_PREFIX: &str = "test_tpl_";
const BUILDING_DB_SUFFIX: &str = "_building";
const SLOT_LOCK_NAMESPACE: i32 = 0x4152_4154;
const TEMPLATE_LOCK_NAMESPACE: i32 = 0x4152_4155;
const MAX_TEST_SLOTS: i32 = 1024;
const FILE_COPY_RETRIES: usize = 5;

thread_local! {
    static LOG: RefCell<Option<Vec<u8>>> = const { RefCell::new(None) };
}

struct LogWriter;

impl io::Write for LogWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        LOG.with(|cell| {
            if let Some(target) = cell.borrow_mut().as_mut() {
                target.extend_from_slice(buf);
            }
        });
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

struct LogGuard;

impl Drop for LogGuard {
    fn drop(&mut self) {
        LOG.with(|cell| {
            *cell.borrow_mut() = None;
        });
    }
}

/// Installs the global subscriber used by [`logged`] once per test binary.
///
/// Tests that do not opt into capture pay zero formatting overhead; tests that call [`logged`]
/// capture every tracing event emitted on the current thread (including the router when run on a
/// single-threaded `#[tokio::test]` runtime) without cross-test callsite interference.
fn listen() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let layer = tracing_subscriber::fmt::layer()
            .with_ansi(false)
            .with_writer(|| LogWriter)
            .with_filter(dynamic_filter_fn(|_, _| {
                LOG.with(|cell| cell.borrow().is_some())
            }));
        let _ = tracing_subscriber::registry().with(layer).try_init();
    });
}

/// The reason in an error response (`ConnectError::with_reason`), or `None` when there is none.
pub fn error_reason(error: &Value) -> Option<String> {
    let details = error.get("details")?.as_array()?;
    for detail in details {
        if detail.get("type").and_then(Value::as_str) != Some(ERROR_REASON_TYPE) {
            continue;
        }
        let Some(encoded) = detail.get("value").and_then(Value::as_str) else {
            continue;
        };
        let Ok(raw) = STANDARD_NO_PAD.decode(encoded) else {
            continue;
        };
        let Ok(decoded) = ErrorReason::decode(raw.as_slice()) else {
            continue;
        };
        let reason = decoded.reason.trim();
        if !reason.is_empty() {
            return Some(reason.to_string());
        }
    }
    None
}

/// Runs `work` and returns its output together with everything logged on the current thread at
/// every level.
pub async fn logged<F: Future>(work: F) -> (F::Output, String) {
    listen();
    LOG.with(|cell| {
        *cell.borrow_mut() = Some(Vec::new());
    });
    let guard = LogGuard;
    let output = work.await;
    let captured = LOG
        .with(|cell| cell.borrow_mut().take())
        .unwrap_or_default();
    drop(guard);
    let text = String::from_utf8(captured).expect("captured log must be valid UTF-8");
    (output, text)
}

#[derive(Debug, Clone)]
pub struct TestUser {
    pub id: String,
    pub email: String,
    pub email_verified: bool,
    pub name: Option<String>,
    pub tenant_id: Option<String>,
}

impl TestUser {
    pub fn new(id: impl Into<String>, email: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            email: email.into(),
            email_verified: true,
            name: None,
            tenant_id: None,
        }
    }

    pub fn with_email_verified(mut self, verified: bool) -> Self {
        self.email_verified = verified;
        self
    }

    pub fn with_name(mut self, name: impl Into<String>) -> Self {
        self.name = Some(name.into());
        self
    }

    pub fn with_tenant(mut self, tenant_id: impl Into<String>) -> Self {
        self.tenant_id = Some(tenant_id.into());
        self
    }
}

pub struct TestApp {
    /// Pool authenticated as the schema owner (`migrator`) for arranging and asserting rows.
    pub admin: PgPool,
    /// Pool authenticated as the runtime role (`app_user`, `NOBYPASSRLS`). Close it to test DB outages.
    pub pool: PgPool,
    /// Axum router backed by `pool` and `TEST_JWT_SECRET`.
    pub router: Router,
    auth_db_url: String,
    _slot_conn: PgConnection,
}

impl TestApp {
    /// Provisions an isolated, freshly migrated database cloned from a cached template database
    /// using `CREATE DATABASE ... STRATEGY FILE_COPY`.
    pub async fn new() -> Self {
        Self::new_with_auto_create_personal_tenant(true).await
    }

    /// Provisions an isolated test app with an explicit `auto_create_personal_tenant` setting.
    pub async fn new_with_auto_create_personal_tenant(auto_create_personal_tenant: bool) -> Self {
        Self::start(auto_create_personal_tenant, vec![]).await
    }

    /// Provisions an isolated test app that serves the given domain crates, like the server.
    pub async fn with_domains(domains: Vec<Domain>) -> Self {
        Self::start(true, domains).await
    }

    async fn start(auto_create_personal_tenant: bool, domains: Vec<Domain>) -> Self {
        listen();

        let init_sql_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../docker/postgres/initdb.d/01-init.sql");
        let init_sql = fs::read_to_string(&init_sql_path).unwrap_or_else(|err| {
            panic!("failed to read {}: {err}", init_sql_path.display());
        });

        let migrator = migrator().await;
        let schema_hash = compute_schema_hash(&init_sql, migrator);
        let template_db = format!("{TEMPLATE_DB_PREFIX}{schema_hash:016x}");
        let base_migrator_url = migrator_database_url();
        let base_app_url = app_database_url();
        let base_auth_url = auth_database_url();

        let mut slot_conn = PgConnection::connect(&base_migrator_url)
            .await
            .expect(MIGRATOR_CONNECT_HINT);
        let slot = acquire_slot(&mut slot_conn).await;
        let test_db = format!("test_{slot}");

        let mut setup_conn = PgConnection::connect(&base_migrator_url)
            .await
            .expect(MIGRATOR_CONNECT_HINT);
        ensure_template_db(
            &mut setup_conn,
            &base_migrator_url,
            &template_db,
            &init_sql,
            migrator,
        )
        .await;

        let drop_sql = format!(r#"DROP DATABASE IF EXISTS "{test_db}" WITH (FORCE)"#);
        sqlx::query(AssertSqlSafe(drop_sql))
            .execute(&mut setup_conn)
            .await
            .unwrap_or_else(|err| panic!("failed to drop old test database {test_db}: {err}"));

        let create_sql =
            format!(r#"CREATE DATABASE "{test_db}" TEMPLATE "{template_db}" STRATEGY FILE_COPY"#);
        create_database_with_retry(&mut setup_conn, &create_sql).await;

        // Re-apply database-scoped statements (ON DATABASE / IN DATABASE) because template copies
        // do not copy database-level ACLs or per-database ALTER ROLE ... SET settings.
        for line in init_sql.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with("--") {
                continue;
            }
            if trimmed.contains("ON DATABASE") || trimmed.contains("IN DATABASE") {
                let rewritten = replace_database_identifier(trimmed, &test_db);
                sqlx::query(AssertSqlSafe(rewritten.as_str()))
                    .execute(&mut setup_conn)
                    .await
                    .unwrap_or_else(|err| {
                        panic!("failed to apply database-scoped SQL ({rewritten}): {err}")
                    });
            }
        }
        let _ = setup_conn.close().await;

        let admin_url = replace_database_in_url(&base_migrator_url, &test_db);
        let app_url = replace_database_in_url(&base_app_url, &test_db);
        let auth_db_url = replace_database_in_url(&base_auth_url, &test_db);

        let admin = PgPoolOptions::new()
            .max_connections(2)
            .acquire_timeout(Duration::from_secs(10))
            .connect(&admin_url)
            .await
            .unwrap_or_else(|err| panic!("connect to {test_db} as migrator: {err}"));

        let pool = PgPoolOptions::new()
            .max_connections(4)
            .acquire_timeout(Duration::from_secs(10))
            .connect(&app_url)
            .await
            .unwrap_or_else(|err| panic!("connect to {test_db} as app_user (NOBYPASSRLS): {err}"));

        // arat:module:api-test-setup

        let state = AppState {
            pool: pool.clone(),
            jwt_verifier: Arc::new(
                JwtVerifier::new(TEST_JWT_SECRET).expect("valid test JWT verifier"),
            ),
            auto_create_personal_tenant,
            // arat:module:api-test-state-init
        };
        let router = build_router(state, domains);

        Self {
            admin,
            pool,
            router,
            auth_db_url,
            _slot_conn: slot_conn,
        }
    }

    /// Opens a pool connected as `auth_user` to this test's isolated database.
    pub async fn connect_auth(&self) -> PgPool {
        PgPoolOptions::new()
            .max_connections(2)
            .acquire_timeout(Duration::from_secs(10))
            .connect(&self.auth_db_url)
            .await
            .expect("connect to test database as auth_user")
    }

    /// Mints a short-lived HS256 `x-app-user-token` JWT for `user`.
    pub fn mint_token(&self, user: &TestUser) -> String {
        let now = Utc::now().timestamp();
        let claims = UserClaims {
            iss: EXPECTED_ISSUER.to_string(),
            aud: EXPECTED_AUDIENCE.to_string(),
            sub: user.id.clone(),
            email: user.email.clone(),
            email_verified: user.email_verified,
            name: user.name.clone(),
            tid: user.tenant_id.clone(),
            iat: now,
            exp: now + 60,
        };

        encode(
            &Header::new(Algorithm::HS256),
            &claims,
            &EncodingKey::from_secret(TEST_JWT_SECRET.as_bytes()).expect("valid HMAC key"),
        )
        .expect("mint HS256 JWT")
    }

    /// Sends an authenticated Connect JSON RPC request through the real Axum router.
    pub async fn call(&self, path: &str, user: &TestUser, payload: Value) -> (StatusCode, Value) {
        let token = self.mint_token(user);
        self.post_json(path, Some(&token), payload).await
    }

    /// Sends an unauthenticated Connect JSON RPC request through the real Axum router.
    pub async fn call_unauthenticated(&self, path: &str, payload: Value) -> (StatusCode, Value) {
        self.post_json(path, None, payload).await
    }

    /// Sends an authenticated Connect binary protobuf RPC request through the real Axum router.
    pub async fn call_proto<Req>(
        &self,
        path: &str,
        user: &TestUser,
        req: &Req,
    ) -> (StatusCode, Vec<u8>)
    where
        Req: Message,
    {
        let token = self.mint_token(user);
        let request = Request::builder()
            .method(Method::POST)
            .uri(path)
            .header(header::CONTENT_TYPE, CONTENT_TYPE_PROTO)
            .header(USER_TOKEN_HEADER, token)
            .body(Body::from(req.encode_to_vec()))
            .unwrap();

        let response = self.router.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = response
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .to_vec();
        (status, bytes)
    }

    /// Calls `GET /healthz` through the real Axum router.
    pub async fn get_healthz(&self) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(Method::GET)
            .uri("/healthz")
            .body(Body::empty())
            .unwrap();
        let response = self.router.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let json: Value = serde_json::from_slice(&bytes).expect("healthz must return JSON");
        (status, json)
    }

    async fn post_json(
        &self,
        path: &str,
        token: Option<&str>,
        payload: Value,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder()
            .method(Method::POST)
            .uri(path)
            .header(header::CONTENT_TYPE, CONTENT_TYPE_JSON);
        if let Some(tok) = token {
            builder = builder.header(USER_TOKEN_HEADER, tok);
        }

        let request = builder
            .body(Body::from(serde_json::to_vec(&payload).unwrap()))
            .unwrap();

        let response = self.router.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let body_json: Value = serde_json::from_slice(&bytes).unwrap_or_else(|err| {
            panic!(
                "expected JSON response for {path} (status {status}): {err}; raw={}",
                String::from_utf8_lossy(&bytes)
            )
        });
        (status, body_json)
    }
}

async fn acquire_slot(conn: &mut PgConnection) -> i32 {
    for slot in 0..MAX_TEST_SLOTS {
        let acquired: bool = sqlx::query_scalar("SELECT pg_try_advisory_lock($1, $2)")
            .bind(SLOT_LOCK_NAMESPACE)
            .bind(slot)
            .fetch_one(&mut *conn)
            .await
            .expect("acquire test database slot advisory lock");
        if acquired {
            return slot;
        }
    }
    panic!("exhausted all {MAX_TEST_SLOTS} parallel test database slots");
}

async fn database_exists(conn: &mut PgConnection, name: &str) -> bool {
    sqlx::query_scalar::<_, i32>("SELECT 1 FROM pg_database WHERE datname = $1")
        .bind(name)
        .fetch_optional(conn)
        .await
        .expect("query pg_database")
        .is_some()
}

/// The advisory lock of a template, from the schema hash in its name. A test holds it shared while
/// it copies the template. A run holds it exclusively while it builds or drops the template.
fn template_lock_key(template_db: &str) -> Option<i64> {
    let hash = template_db.strip_prefix(TEMPLATE_DB_PREFIX)?;
    let hash = hash.strip_suffix(BUILDING_DB_SUFFIX).unwrap_or(hash);
    let hash = u64::from_str_radix(hash, 16).ok()?;
    // Combine namespace into a single 64-bit key distinct from slot locks.
    Some(((TEMPLATE_LOCK_NAMESPACE as i64) << 32) ^ ((hash & 0x7fff_ffff_ffff_ffff) as i64))
}

/// Builds the template unless it exists. Leaves its shared lock on `conn`, so that no other run
/// drops it before the test has copied it.
async fn ensure_template_db(
    conn: &mut PgConnection,
    base_migrator_url: &str,
    template_db: &str,
    init_sql: &str,
    migrator: &Migrator,
) {
    let lock_key = template_lock_key(template_db).expect("template name has a schema hash");
    let mut built = false;

    // Between the exclusive lock of the build and the shared lock of the copy, another run can drop
    // the template, so look again.
    loop {
        sqlx::query("SELECT pg_advisory_lock_shared($1)")
            .bind(lock_key)
            .execute(&mut *conn)
            .await
            .expect("acquire shared template lock");

        if database_exists(conn, template_db).await {
            break;
        }

        sqlx::query("SELECT pg_advisory_unlock_shared($1)")
            .bind(lock_key)
            .execute(&mut *conn)
            .await
            .expect("release shared template lock");

        sqlx::query("SELECT pg_advisory_lock($1)")
            .bind(lock_key)
            .execute(&mut *conn)
            .await
            .expect("acquire exclusive template lock");

        if !database_exists(conn, template_db).await {
            build_template_db(conn, base_migrator_url, template_db, init_sql, migrator).await;
            built = true;
        }

        sqlx::query("SELECT pg_advisory_unlock($1)")
            .bind(lock_key)
            .execute(&mut *conn)
            .await
            .expect("release exclusive template lock");
    }

    if built {
        drop_unused_templates(conn, template_db).await;
    }
}

async fn build_template_db(
    conn: &mut PgConnection,
    base_migrator_url: &str,
    template_db: &str,
    init_sql: &str,
    migrator: &Migrator,
) {
    // Build under another name and rename at the end, so that an interrupted run or a failed
    // migration never leaves a half-made database that later runs would copy.
    let building_db = format!("{template_db}{BUILDING_DB_SUFFIX}");
    for sql in [
        format!(r#"DROP DATABASE IF EXISTS "{building_db}" WITH (FORCE)"#),
        format!(r#"CREATE DATABASE "{building_db}""#),
    ] {
        sqlx::query(AssertSqlSafe(sql))
            .execute(&mut *conn)
            .await
            .unwrap_or_else(|err| {
                panic!("failed to create template database {building_db}: {err}")
            });
    }

    let tpl_url = replace_database_in_url(base_migrator_url, &building_db);
    let tpl_pool = PgPoolOptions::new()
        .max_connections(2)
        .acquire_timeout(Duration::from_secs(10))
        .connect(&tpl_url)
        .await
        .unwrap_or_else(|err| panic!("connect to template database {building_db}: {err}"));

    let rewritten_init = replace_database_identifier(init_sql, &building_db);
    sqlx::raw_sql(AssertSqlSafe(rewritten_init))
        .execute(&tpl_pool)
        .await
        .unwrap_or_else(|err| {
            panic!("failed to initialize template database {building_db}: {err}")
        });

    migrator.run(&tpl_pool).await.unwrap_or_else(|err| {
        panic!("failed to run migrations on template database {building_db}: {err}")
    });

    tpl_pool.close().await;

    sqlx::query(
        r#"
        SELECT pg_terminate_backend(pid)
        FROM pg_stat_activity
        WHERE datname = $1
          AND pid <> pg_backend_pid()
        "#,
    )
    .bind(&building_db)
    .execute(&mut *conn)
    .await
    .expect("terminate leftover connections on template database");

    let rename_sql = format!(r#"ALTER DATABASE "{building_db}" RENAME TO "{template_db}""#);
    sqlx::query(AssertSqlSafe(rename_sql))
        .execute(&mut *conn)
        .await
        .unwrap_or_else(|err| panic!("failed to publish template database {template_db}: {err}"));
}

/// Drops the templates of other schemas, because the server keeps them in memory. Those that
/// another run is copying or building stay. A run that needs a dropped one later builds it again.
async fn drop_unused_templates(conn: &mut PgConnection, template_db: &str) {
    let others: Vec<String> = sqlx::query_scalar(
        "SELECT datname FROM pg_database WHERE starts_with(datname, $1) AND datname <> $2",
    )
    .bind(TEMPLATE_DB_PREFIX)
    .bind(template_db)
    .fetch_all(&mut *conn)
    .await
    .expect("list template databases");

    for other in others {
        let Some(lock_key) = template_lock_key(&other) else {
            continue;
        };
        let unused: bool = sqlx::query_scalar("SELECT pg_try_advisory_lock($1)")
            .bind(lock_key)
            .fetch_one(&mut *conn)
            .await
            .expect("try to acquire exclusive template lock");
        if !unused {
            continue;
        }

        let drop_sql = format!(r#"DROP DATABASE IF EXISTS "{other}" WITH (FORCE)"#);
        if let Err(err) = sqlx::query(AssertSqlSafe(drop_sql))
            .execute(&mut *conn)
            .await
        {
            // Not worth a failed test: the template only takes up memory.
            eprintln!("failed to drop unused template database {other}: {err}");
        }

        sqlx::query("SELECT pg_advisory_unlock($1)")
            .bind(lock_key)
            .execute(&mut *conn)
            .await
            .expect("release exclusive template lock");
    }
}

async fn create_database_with_retry(conn: &mut PgConnection, create_sql: &str) {
    for attempt in 1..=FILE_COPY_RETRIES {
        match sqlx::query(AssertSqlSafe(create_sql))
            .execute(&mut *conn)
            .await
        {
            Ok(_) => return,
            Err(err) if is_object_in_use(&err) && attempt < FILE_COPY_RETRIES => {
                tokio::time::sleep(Duration::from_millis(50 * attempt as u64)).await;
            }
            Err(err) => panic!("failed to create test database ({create_sql}): {err}"),
        }
    }
}

fn is_object_in_use(err: &sqlx::Error) -> bool {
    err.as_database_error()
        .and_then(|db_err| db_err.code())
        .is_some_and(|code| code == "55006")
}

/// The migrations in `apps/api/migrations`, read once in each process. They are not compiled in with
/// `sqlx::migrate!`: each new one would rebuild this crate and all the tests that use it.
async fn migrator() -> &'static Migrator {
    static MIGRATOR: OnceCell<Migrator> = OnceCell::const_new();
    MIGRATOR
        .get_or_init(|| async {
            let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../migrations");
            Migrator::new(dir.as_path())
                .await
                .unwrap_or_else(|err| panic!("failed to read {}: {err}", dir.display()))
        })
        .await
}

/// Identifies the schema by `01-init.sql` and the migrations. Takes them as they were read for the
/// template: the files can change during a run, and would then name a template they are not in.
fn compute_schema_hash(init_sql: &str, migrator: &Migrator) -> u64 {
    let mut hasher = DefaultHasher::new();
    init_sql.hash(&mut hasher);
    for migration in migrator.iter() {
        migration.version.hash(&mut hasher);
        migration.checksum.hash(&mut hasher);
    }
    hasher.finish()
}

fn replace_database_identifier(sql: &str, db_name: &str) -> String {
    let quoted = format!(r#""{db_name}""#);
    sql.replace("DATABASE app ", &format!("DATABASE {quoted} "))
        .replace("DATABASE app;", &format!("DATABASE {quoted};"))
}

fn replace_database_in_url(url: &str, database: &str) -> String {
    let (without_query, query) = match url.split_once('?') {
        Some((base, q)) => (base, Some(q)),
        None => (url, None),
    };
    let (prefix, _) = without_query
        .rsplit_once('/')
        .unwrap_or_else(|| panic!("invalid PostgreSQL URL (missing database segment): {url}"));
    match query {
        Some(q) => format!("{prefix}/{database}?{q}"),
        None => format!("{prefix}/{database}"),
    }
}

/// Host port of the local `postgres-test` container: `TEST_POSTGRES_PORT` (the variable
/// `compose.yaml` publishes the port with, read from the process environment or `apps/api/.env`), or
/// 5433. Keeps the default URLs below on this checkout's container when another checkout or worktree
/// owns the default port.
fn test_postgres_port() -> u16 {
    match env_or_dotenv_for_tests("TEST_POSTGRES_PORT") {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return 5433;
            }
            let port = trimmed.parse::<u16>().unwrap_or_else(|err| {
                panic!(
                    "TEST_POSTGRES_PORT must be a valid TCP port (1-65535), got {trimmed:?}: {err}"
                )
            });
            assert!(
                port > 0,
                "TEST_POSTGRES_PORT must be a valid TCP port (1-65535), got {trimmed:?}"
            );
            port
        }
        None => 5433,
    }
}

fn local_database_url(user: &str, password: &str) -> String {
    format!(
        "postgres://{user}:{password}@127.0.0.1:{}/app",
        test_postgres_port()
    )
}

fn migrator_database_url() -> String {
    env_or_dotenv_for_tests("TEST_MIGRATOR_DATABASE_URL")
        .filter(|raw| !raw.trim().is_empty())
        .unwrap_or_else(|| local_database_url("migrator", "local-dev-migrator-password"))
}

fn app_database_url() -> String {
    env_or_dotenv_for_tests("TEST_APP_DATABASE_URL")
        .filter(|raw| !raw.trim().is_empty())
        .unwrap_or_else(|| local_database_url("app_user", "local-dev-app-password"))
}

fn auth_database_url() -> String {
    env_or_dotenv_for_tests("TEST_AUTH_DATABASE_URL")
        .filter(|raw| !raw.trim().is_empty())
        .unwrap_or_else(|| local_database_url("auth_user", "local-dev-auth-password"))
}
