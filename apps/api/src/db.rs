use std::time::Duration;

use chrono::{DateTime, Utc};
use sqlx::migrate::Migrator;
use sqlx::{PgPool, Postgres, Transaction};
use thiserror::Error;
use uuid::Uuid;

use crate::auth::UserClaims;
use crate::connect::ConnectError;
use crate::proto::datetime_to_proto_timestamp;
use crate::proto::tenant::v1::{Tenant, TenantInvitation, TenantMember, TenantRole};

pub const MAX_TODO_TITLE_CHARS: usize = 200;
pub const MAX_TENANT_NAME_CHARS: usize = 120;
pub const MAX_TENANT_SLUG_CHARS: usize = 63;
pub const MAX_EMAIL_CHARS: usize = 254;

/// How long a request waits for a database connection before it fails with `unavailable`.
/// Keep it below `DEFAULT_API_CALL_TIMEOUT_MS` (10 s) in
/// `apps/web/src/lib/server/standard/api-client.ts`: a caller that gives up first cancels the
/// request, so an outage would look like a timeout there and leave no log here.
pub const ACQUIRE_TIMEOUT: Duration = Duration::from_secs(8);

/// SQL migrations embedded at compile time from `apps/api/migrations/`.
pub static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct TenantRecord {
    pub id: Uuid,
    pub name: String,
    pub slug: String,
    pub role: String,
    pub is_personal: bool,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct EnsuredTenantRecord {
    pub id: Uuid,
    pub name: String,
    pub slug: String,
    pub role: String,
    pub is_personal: bool,
    pub created_at: DateTime<Utc>,
    pub created: bool,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct TodoRecord {
    pub id: Uuid,
    pub tenant_id: Uuid,
    pub created_by_user_id: String,
    pub title: String,
    pub completed: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct MemberRecord {
    pub user_id: String,
    pub email: String,
    pub display_name: String,
    pub role: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct InvitationRecord {
    pub id: Uuid,
    pub tenant_id: Uuid,
    pub email: String,
    pub role: String,
    pub invited_by_user_id: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreatedOrganizationTenant {
    pub id: Uuid,
    pub name: String,
    pub slug: String,
    pub owner_email: String,
    pub invitation_id: Uuid,
}

#[derive(Debug, Error)]
pub enum CreateTenantError {
    #[error("invalid tenant name: {0}")]
    InvalidName(String),
    #[error("invalid owner email: {0}")]
    InvalidEmail(String),
    #[error("invalid tenant slug: {0}")]
    InvalidSlug(String),
    #[error("tenant slug already exists: {0}")]
    SlugAlreadyExists(String),
    #[error("database error: {0}")]
    Database(#[from] sqlx::Error),
}

impl From<TenantRecord> for Tenant {
    fn from(record: TenantRecord) -> Self {
        Self {
            id: record.id.to_string(),
            name: record.name,
            slug: record.slug,
            role: role_str_to_proto(&record.role) as i32,
            is_personal: record.is_personal,
            created_at: Some(datetime_to_proto_timestamp(record.created_at)),
        }
    }
}

impl From<EnsuredTenantRecord> for Tenant {
    fn from(record: EnsuredTenantRecord) -> Self {
        Self {
            id: record.id.to_string(),
            name: record.name,
            slug: record.slug,
            role: role_str_to_proto(&record.role) as i32,
            is_personal: record.is_personal,
            created_at: Some(datetime_to_proto_timestamp(record.created_at)),
        }
    }
}

impl From<TodoRecord> for crate::proto::todo::v1::Todo {
    fn from(record: TodoRecord) -> Self {
        Self {
            id: record.id.to_string(),
            tenant_id: record.tenant_id.to_string(),
            created_by_user_id: record.created_by_user_id,
            title: record.title,
            completed: record.completed,
            created_at: Some(datetime_to_proto_timestamp(record.created_at)),
            updated_at: Some(datetime_to_proto_timestamp(record.updated_at)),
        }
    }
}

impl From<MemberRecord> for TenantMember {
    fn from(record: MemberRecord) -> Self {
        Self {
            user_id: record.user_id,
            email: record.email,
            display_name: record.display_name,
            role: role_str_to_proto(&record.role) as i32,
            created_at: Some(datetime_to_proto_timestamp(record.created_at)),
        }
    }
}

impl From<InvitationRecord> for TenantInvitation {
    fn from(record: InvitationRecord) -> Self {
        Self {
            id: record.id.to_string(),
            tenant_id: record.tenant_id.to_string(),
            email: record.email,
            role: role_str_to_proto(&record.role) as i32,
            invited_by_user_id: record.invited_by_user_id.unwrap_or_default(),
            created_at: Some(datetime_to_proto_timestamp(record.created_at)),
        }
    }
}

pub fn role_str_to_proto(role: &str) -> TenantRole {
    match role {
        "owner" => TenantRole::Owner,
        "admin" => TenantRole::Admin,
        "member" => TenantRole::Member,
        _ => TenantRole::Unspecified,
    }
}

pub fn proto_to_role_str(role: i32) -> Result<&'static str, ConnectError> {
    match TenantRole::try_from(role) {
        Ok(TenantRole::Owner) => Ok("owner"),
        Ok(TenantRole::Admin) => Ok("admin"),
        Ok(TenantRole::Member) => Ok("member"),
        _ => Err(ConnectError::invalid_argument(
            "role must be TENANT_ROLE_OWNER, TENANT_ROLE_ADMIN, or TENANT_ROLE_MEMBER",
        )),
    }
}

pub fn is_unique_violation(err: &sqlx::Error) -> bool {
    err.as_database_error()
        .and_then(|db_err| db_err.code())
        .is_some_and(|code| code == "23505")
}

pub async fn run_migrations(pool: &PgPool) -> Result<(), sqlx::migrate::MigrateError> {
    MIGRATOR.run(pool).await
}

pub async fn ensure_personal_tenant(
    pool: &PgPool,
    user_id: &str,
    display_name: &str,
    email: &str,
) -> Result<EnsuredTenantRecord, ConnectError> {
    sqlx::query_as::<_, EnsuredTenantRecord>(
        r#"
        SELECT id, name, slug, role, is_personal, created_at, created
        FROM app.ensure_personal_tenant($1, $2, $3)
        "#,
    )
    .bind(user_id)
    .bind(display_name)
    .bind(email)
    .fetch_one(pool)
    .await
    .map_err(ConnectError::from)
}

pub async fn list_user_tenants(
    pool: &PgPool,
    user_id: &str,
) -> Result<Vec<TenantRecord>, ConnectError> {
    sqlx::query_as::<_, TenantRecord>(
        r#"
        SELECT id, name, slug, role, is_personal, created_at
        FROM app.list_user_tenants($1)
        "#,
    )
    .bind(user_id)
    .fetch_all(pool)
    .await
    .map_err(ConnectError::from)
}

pub async fn accept_pending_invitations(
    pool: &PgPool,
    user_id: &str,
    email: &str,
    display_name: &str,
) -> Result<i32, ConnectError> {
    let accepted: i32 = sqlx::query_scalar(
        r#"
        SELECT app.accept_pending_invitations($1, $2, $3)
        "#,
    )
    .bind(user_id)
    .bind(email)
    .bind(display_name)
    .fetch_one(pool)
    .await?;
    Ok(accepted)
}

pub async fn create_organization_tenant(
    pool: &PgPool,
    name: &str,
    owner_email: &str,
    slug_override: Option<&str>,
) -> Result<CreatedOrganizationTenant, CreateTenantError> {
    let validated_name = validate_tenant_name(name).map_err(CreateTenantError::InvalidName)?;
    let normalized_email = normalize_and_validate_email(owner_email)
        .map_err(|err| CreateTenantError::InvalidEmail(err.message))?;

    let tenant_id = Uuid::new_v4();
    let slug = match slug_override {
        Some(raw) => validate_tenant_slug(raw).map_err(CreateTenantError::InvalidSlug)?,
        None => generate_tenant_slug(&validated_name, tenant_id),
    };

    let mut tx = pool.begin().await?;

    if let Err(err) = sqlx::query(
        r#"
        INSERT INTO app.tenants (id, name, slug, is_personal)
        VALUES ($1, $2, $3, false)
        "#,
    )
    .bind(tenant_id)
    .bind(&validated_name)
    .bind(&slug)
    .execute(&mut *tx)
    .await
    {
        return Err(if is_unique_violation(&err) {
            CreateTenantError::SlugAlreadyExists(slug)
        } else {
            CreateTenantError::Database(err)
        });
    }

    let invitation_id: Uuid = sqlx::query_scalar(
        r#"
        INSERT INTO app.tenant_invitations (tenant_id, email, role, invited_by_user_id)
        VALUES ($1, $2, 'owner', NULL)
        RETURNING id
        "#,
    )
    .bind(tenant_id)
    .bind(&normalized_email)
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;

    Ok(CreatedOrganizationTenant {
        id: tenant_id,
        name: validated_name,
        slug,
        owner_email: normalized_email,
        invitation_id,
    })
}

pub async fn resolve_and_authorize_tenant(
    pool: &PgPool,
    claims: &UserClaims,
    request_tenant_id: &str,
    auto_create_personal_tenant: bool,
) -> Result<TenantRecord, ConnectError> {
    if claims.email_verified {
        accept_pending_invitations(
            pool,
            &claims.sub,
            &claims.email,
            claims.name.as_deref().unwrap_or(""),
        )
        .await?;
    }

    let requested_tenant_id = if !request_tenant_id.trim().is_empty() {
        Some(parse_uuid(request_tenant_id, "tenant_id")?)
    } else if let Some(tid) = claims.tid.as_deref().filter(|v| !v.trim().is_empty()) {
        Some(parse_uuid(tid, "tid")?)
    } else {
        None
    };

    let resolved = sqlx::query_as::<_, TenantRecord>(
        r#"
        SELECT id, name, slug, role, is_personal, created_at
        FROM app.resolve_user_tenant($1, $2)
        "#,
    )
    .bind(&claims.sub)
    .bind(requested_tenant_id)
    .fetch_optional(pool)
    .await?;

    if let Some(tenant) = resolved {
        return Ok(tenant);
    }

    if requested_tenant_id.is_some() {
        return Err(ConnectError::permission_denied(
            "caller is not authorized to access the requested tenant",
        ));
    }

    if !auto_create_personal_tenant {
        return Err(
            ConnectError::not_found("user does not belong to any tenant").with_reason("no_tenant"),
        );
    }

    // No explicit tenant was requested and the user has no memberships yet:
    // auto-bootstrap their personal workspace.
    let ensured = ensure_personal_tenant(
        pool,
        &claims.sub,
        claims.name.as_deref().unwrap_or(""),
        &claims.email,
    )
    .await?;

    Ok(TenantRecord {
        id: ensured.id,
        name: ensured.name,
        slug: ensured.slug,
        role: ensured.role,
        is_personal: ensured.is_personal,
        created_at: ensured.created_at,
    })
}

/// Opens a PostgreSQL transaction and binds the transaction-local
/// `app.current_tenant_id` GUC (`is_local = true`) so PostgreSQL
/// `FORCE ROW LEVEL SECURITY` scopes all subsequent queries in this
/// transaction to `tenant_id` and automatically clears on commit/rollback.
pub async fn begin_tenant_tx<'a>(
    pool: &'a PgPool,
    tenant_id: Uuid,
) -> Result<Transaction<'a, Postgres>, ConnectError> {
    tracing::Span::current().record("tenant_id", tracing::field::display(tenant_id));
    let mut tx = pool.begin().await?;

    sqlx::query("SELECT set_config('app.current_tenant_id', $1, true)")
        .bind(tenant_id.to_string())
        .execute(&mut *tx)
        .await?;

    Ok(tx)
}

pub fn parse_uuid(raw: &str, field_name: &str) -> Result<Uuid, ConnectError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ConnectError::invalid_argument(format!(
            "{field_name} must not be empty"
        )));
    }
    Uuid::parse_str(trimmed)
        .map_err(|_| ConnectError::invalid_argument(format!("{field_name} must be a valid UUID")))
}

pub fn validate_todo_title(raw: &str) -> Result<String, ConnectError> {
    let trimmed = raw.trim();
    let char_len = trimmed.chars().count();
    if char_len == 0 {
        return Err(ConnectError::invalid_argument("title must not be empty"));
    }
    if char_len > MAX_TODO_TITLE_CHARS {
        return Err(ConnectError::invalid_argument(format!(
            "title must be at most {MAX_TODO_TITLE_CHARS} characters"
        )));
    }
    Ok(trimmed.to_string())
}

pub fn normalize_and_validate_email(raw: &str) -> Result<String, ConnectError> {
    let normalized = raw.trim().to_lowercase();
    let char_len = normalized.chars().count();
    if !(3..=MAX_EMAIL_CHARS).contains(&char_len) {
        return Err(ConnectError::invalid_argument(format!(
            "email must be between 3 and {MAX_EMAIL_CHARS} characters"
        )));
    }
    if normalized
        .chars()
        .any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(ConnectError::invalid_argument(
            "email must not contain whitespace or control characters",
        ));
    }
    let Some((local, domain)) = normalized.split_once('@') else {
        return Err(ConnectError::invalid_argument("email must contain '@'"));
    };
    if local.is_empty() || domain.contains('@') || !domain.contains('.') {
        return Err(ConnectError::invalid_argument(
            "email must have a valid local part and domain",
        ));
    }
    if domain.starts_with('.')
        || domain.ends_with('.')
        || domain.starts_with('-')
        || domain.ends_with('-')
    {
        return Err(ConnectError::invalid_argument(
            "email domain must not start or end with '.' or '-'",
        ));
    }
    Ok(normalized)
}

pub fn validate_tenant_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let char_len = trimmed.chars().count();
    if char_len == 0 {
        return Err("name must not be empty".to_string());
    }
    if char_len > MAX_TENANT_NAME_CHARS {
        return Err(format!(
            "name must be at most {MAX_TENANT_NAME_CHARS} characters"
        ));
    }
    Ok(trimmed.to_string())
}

pub fn validate_tenant_slug(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_TENANT_SLUG_CHARS {
        return Err(format!(
            "slug must be between 1 and {MAX_TENANT_SLUG_CHARS} characters"
        ));
    }
    let bytes = trimmed.as_bytes();
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return Err("slug must start with a lowercase letter or digit".to_string());
    }
    let last = bytes[bytes.len() - 1];
    if !last.is_ascii_lowercase() && !last.is_ascii_digit() {
        return Err("slug must end with a lowercase letter or digit".to_string());
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
    {
        return Err("slug may contain only lowercase ASCII letters, digits, and '-'".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn generate_tenant_slug(name: &str, tenant_id: Uuid) -> String {
    let mut base = String::new();
    let mut prev_hyphen = false;
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            base.push(ch.to_ascii_lowercase());
            prev_hyphen = false;
        } else if !base.is_empty() && !prev_hyphen {
            base.push('-');
            prev_hyphen = true;
        }
    }
    let trimmed = base.trim_matches('-');
    let truncated = if trimmed.len() > 48 {
        trimmed[..48].trim_end_matches('-')
    } else {
        trimmed
    };
    let prefix = if truncated.is_empty() {
        "org"
    } else {
        truncated
    };
    let simple = tenant_id.simple().to_string();
    format!("{prefix}-{}", &simple[..8])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::ConnectCode;

    #[test]
    fn validate_todo_title_accepts_trimmed_non_empty_up_to_200_chars() {
        assert_eq!(validate_todo_title("  Buy milk  ").unwrap(), "Buy milk");

        let max_title = "a".repeat(MAX_TODO_TITLE_CHARS);
        assert_eq!(validate_todo_title(&max_title).unwrap(), max_title);

        let unicode_max = "あ".repeat(MAX_TODO_TITLE_CHARS);
        assert_eq!(validate_todo_title(&unicode_max).unwrap(), unicode_max);
    }

    #[test]
    fn validate_todo_title_rejects_empty_and_too_long() {
        let empty = validate_todo_title("   \t\n ").unwrap_err();
        assert_eq!(empty.code, ConnectCode::InvalidArgument);

        let too_long = "a".repeat(MAX_TODO_TITLE_CHARS + 1);
        let err = validate_todo_title(&too_long).unwrap_err();
        assert_eq!(err.code, ConnectCode::InvalidArgument);
    }

    #[test]
    fn parse_uuid_validates_format() {
        let valid = "11111111-1111-4111-8111-111111111111";
        assert_eq!(parse_uuid(valid, "id").unwrap().to_string(), valid);

        assert_eq!(
            parse_uuid("", "id").unwrap_err().code,
            ConnectCode::InvalidArgument
        );
        assert_eq!(
            parse_uuid("not-a-uuid", "id").unwrap_err().code,
            ConnectCode::InvalidArgument
        );
    }

    #[test]
    fn proto_to_role_str_validates_known_roles() {
        assert_eq!(
            proto_to_role_str(TenantRole::Owner as i32).unwrap(),
            "owner"
        );
        assert_eq!(
            proto_to_role_str(TenantRole::Admin as i32).unwrap(),
            "admin"
        );
        assert_eq!(
            proto_to_role_str(TenantRole::Member as i32).unwrap(),
            "member"
        );
        assert_eq!(
            proto_to_role_str(TenantRole::Unspecified as i32)
                .unwrap_err()
                .code,
            ConnectCode::InvalidArgument
        );
        assert_eq!(
            proto_to_role_str(99).unwrap_err().code,
            ConnectCode::InvalidArgument
        );
    }

    #[test]
    fn normalize_and_validate_email_accepts_valid_and_rejects_invalid() {
        assert_eq!(
            normalize_and_validate_email("  Alice.Smith+tag@Example.COM ").unwrap(),
            "alice.smith+tag@example.com"
        );

        for invalid in [
            "",
            "a@b",
            "alice",
            "alice@example",
            "alice@b@example.com",
            "@example.com",
            "alice@.example.com",
            "alice@example.com.",
            "alice@-example.com",
            "alice@example.com-",
            "alice smith@example.com",
            "alice\n@example.com",
        ] {
            assert_eq!(
                normalize_and_validate_email(invalid).unwrap_err().code,
                ConnectCode::InvalidArgument,
                "expected invalid_argument for {invalid:?}"
            );
        }
    }

    #[test]
    fn validate_tenant_name_and_slug() {
        assert_eq!(validate_tenant_name("  Acme Corp ").unwrap(), "Acme Corp");
        assert!(validate_tenant_name("   ").is_err());
        assert!(validate_tenant_name(&"x".repeat(MAX_TENANT_NAME_CHARS + 1)).is_err());

        assert_eq!(validate_tenant_slug("acme-corp-1").unwrap(), "acme-corp-1");
        assert_eq!(validate_tenant_slug("a").unwrap(), "a");
        for invalid in [
            "",
            "-acme",
            "acme-",
            "Acme",
            "acme_corp",
            "acme corp",
            "a/b",
        ] {
            assert!(
                validate_tenant_slug(invalid).is_err(),
                "expected slug error for {invalid:?}"
            );
        }
        assert!(validate_tenant_slug(&"a".repeat(MAX_TENANT_SLUG_CHARS + 1)).is_err());
    }

    #[test]
    fn generate_tenant_slug_handles_ascii_unicode_and_long_names() {
        let id = Uuid::parse_str("12345678-abcd-4ef0-9123-456789abcdef").unwrap();
        assert_eq!(generate_tenant_slug("Acme Corp!", id), "acme-corp-12345678");
        assert_eq!(generate_tenant_slug("日本語会社", id), "org-12345678");

        let long_slug = generate_tenant_slug(&"Acme-Corp-".repeat(10), id);
        assert!(long_slug.len() <= MAX_TENANT_SLUG_CHARS);
        assert!(long_slug.ends_with("-12345678"));
        assert!(validate_tenant_slug(&long_slug).is_ok());
    }
}
