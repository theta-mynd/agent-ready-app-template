use axum::body::Bytes;
use axum::extract::{Extension, State};
use axum::http::HeaderMap;
use axum::response::Response;
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

use crate::auth::AuthenticatedUser;
use crate::connect::{ConnectCodec, ConnectError};
use crate::db::{self, InvitationRecord, MemberRecord};
use crate::proto::tenant::v1::{
    EnsurePersonalTenantRequest, EnsurePersonalTenantResponse, GetActiveTenantRequest,
    GetActiveTenantResponse, InviteMemberRequest, InviteMemberResponse, ListMembersRequest,
    ListMembersResponse, ListTenantsRequest, ListTenantsResponse, RemoveMemberRequest,
    RemoveMemberResponse, RevokeInvitationRequest, RevokeInvitationResponse, Tenant,
    TenantInvitation, TenantMember, UpdateMemberRoleRequest, UpdateMemberRoleResponse,
};
use crate::AppState;

fn require_tenant_admin(role: &str) -> Result<(), ConnectError> {
    if matches!(role, "owner" | "admin") {
        Ok(())
    } else {
        Err(ConnectError::permission_denied(
            "only tenant owners and admins can manage members",
        ))
    }
}

/// Locks the caller, `target_user_id` and every owner of the tenant, and returns the caller's role
/// together with the locked rows. Decide on these values, not on the role that was resolved before
/// the transaction: another request may have demoted or removed the caller in the meantime.
async fn lock_members_for_change(
    tx: &mut Transaction<'_, Postgres>,
    tenant_id: Uuid,
    caller_user_id: &str,
    target_user_id: &str,
) -> Result<(String, Vec<MemberRecord>), ConnectError> {
    let locked = sqlx::query_as::<_, MemberRecord>(
        r#"
        SELECT user_id, email, display_name, role, created_at
        FROM app.tenant_memberships
        WHERE tenant_id = $1
          AND (role = 'owner' OR user_id IN ($2, $3))
        ORDER BY user_id ASC
        FOR UPDATE
        "#,
    )
    .bind(tenant_id)
    .bind(caller_user_id)
    .bind(target_user_id)
    .fetch_all(&mut **tx)
    .await?;

    let caller_role = locked
        .iter()
        .find(|m| m.user_id == caller_user_id)
        .map(|m| m.role.clone())
        .ok_or_else(|| {
            ConnectError::permission_denied(
                "caller is not authorized to access the requested tenant",
            )
        })?;
    require_tenant_admin(&caller_role)?;

    Ok((caller_role, locked))
}

pub async fn ensure_personal_tenant(
    State(state): State<AppState>,
    Extension(AuthenticatedUser(claims)): Extension<AuthenticatedUser>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ConnectError> {
    let codec = ConnectCodec::from_headers(&headers)?;
    let req: EnsurePersonalTenantRequest = codec.decode(&body)?;

    if !state.auto_create_personal_tenant {
        return Err(ConnectError::permission_denied(
            "automatic personal tenant creation is disabled",
        )
        .with_reason("personal_tenant_disabled"));
    }

    let display_name = if !req.display_name.trim().is_empty() {
        req.display_name.trim()
    } else {
        claims.name.as_deref().unwrap_or("")
    };

    let ensured =
        db::ensure_personal_tenant(&state.pool, &claims.sub, display_name, &claims.email).await?;
    let created = ensured.created;

    let response = EnsurePersonalTenantResponse {
        tenant: Some(Tenant::from(ensured)),
        created,
    };
    codec.encode_response(&response)
}

pub async fn list_tenants(
    State(state): State<AppState>,
    Extension(AuthenticatedUser(claims)): Extension<AuthenticatedUser>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ConnectError> {
    let codec = ConnectCodec::from_headers(&headers)?;
    let _req: ListTenantsRequest = codec.decode(&body)?;

    if claims.email_verified {
        db::accept_pending_invitations(
            &state.pool,
            &claims.sub,
            &claims.email,
            claims.name.as_deref().unwrap_or(""),
        )
        .await?;
    }

    let records = db::list_user_tenants(&state.pool, &claims.sub).await?;
    let response = ListTenantsResponse {
        tenants: records.into_iter().map(Tenant::from).collect(),
    };
    codec.encode_response(&response)
}

pub async fn get_active_tenant(
    State(state): State<AppState>,
    Extension(AuthenticatedUser(claims)): Extension<AuthenticatedUser>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ConnectError> {
    let codec = ConnectCodec::from_headers(&headers)?;
    let req: GetActiveTenantRequest = codec.decode(&body)?;

    let tenant = db::resolve_and_authorize_tenant(
        &state.pool,
        &claims,
        &req.tenant_id,
        state.auto_create_personal_tenant,
    )
    .await?;
    let response = GetActiveTenantResponse {
        tenant: Some(Tenant::from(tenant)),
    };
    codec.encode_response(&response)
}

pub async fn list_members(
    State(state): State<AppState>,
    Extension(AuthenticatedUser(claims)): Extension<AuthenticatedUser>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ConnectError> {
    let codec = ConnectCodec::from_headers(&headers)?;
    let req: ListMembersRequest = codec.decode(&body)?;

    let tenant =
        db::resolve_and_authorize_tenant(&state.pool, &claims, &req.tenant_id, false).await?;
    require_tenant_admin(&tenant.role)?;

    let mut tx = db::begin_tenant_tx(&state.pool, tenant.id).await?;

    let members = sqlx::query_as::<_, MemberRecord>(
        r#"
        SELECT user_id, email, display_name, role, created_at
        FROM app.tenant_memberships
        WHERE tenant_id = $1
        ORDER BY
          CASE role
            WHEN 'owner' THEN 1
            WHEN 'admin' THEN 2
            WHEN 'member' THEN 3
            ELSE 4
          END ASC,
          created_at ASC,
          user_id ASC
        "#,
    )
    .bind(tenant.id)
    .fetch_all(&mut *tx)
    .await?;

    let invitations = sqlx::query_as::<_, InvitationRecord>(
        r#"
        SELECT id, tenant_id, email, role, invited_by_user_id, created_at
        FROM app.tenant_invitations
        WHERE tenant_id = $1
        ORDER BY created_at ASC, id ASC
        "#,
    )
    .bind(tenant.id)
    .fetch_all(&mut *tx)
    .await?;

    tx.commit().await?;

    let response = ListMembersResponse {
        members: members.into_iter().map(TenantMember::from).collect(),
        invitations: invitations
            .into_iter()
            .map(TenantInvitation::from)
            .collect(),
    };
    codec.encode_response(&response)
}

pub async fn invite_member(
    State(state): State<AppState>,
    Extension(AuthenticatedUser(claims)): Extension<AuthenticatedUser>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ConnectError> {
    let codec = ConnectCodec::from_headers(&headers)?;
    let req: InviteMemberRequest = codec.decode(&body)?;

    let email = db::normalize_and_validate_email(&req.email)?;
    let role = db::proto_to_role_str(req.role)?;

    let tenant =
        db::resolve_and_authorize_tenant(&state.pool, &claims, &req.tenant_id, false).await?;
    require_tenant_admin(&tenant.role)?;

    // `app.ensure_personal_tenant` and `app.resolve_user_tenant` take any personal tenant that the
    // user belongs to for the user's own, so an invited user would work in the inviter's workspace.
    if tenant.is_personal {
        return Err(
            ConnectError::permission_denied("personal tenants cannot have other members")
                .with_reason("personal_tenant"),
        );
    }

    if tenant.role != "owner" && role == "owner" {
        return Err(
            ConnectError::permission_denied("only owners can invite owners")
                .with_reason("owner_role_requires_owner"),
        );
    }

    let mut tx = db::begin_tenant_tx(&state.pool, tenant.id).await?;

    let existing_member: Option<(i32,)> = sqlx::query_as(
        r#"
        SELECT 1
        FROM app.tenant_memberships
        WHERE tenant_id = $1
          AND email <> ''
          AND lower(email) = $2
        LIMIT 1
        "#,
    )
    .bind(tenant.id)
    .bind(&email)
    .fetch_optional(&mut *tx)
    .await?;

    if existing_member.is_some() {
        return Err(
            ConnectError::already_exists("user is already a member of this tenant")
                .with_reason("already_member"),
        );
    }

    let invitation = match sqlx::query_as::<_, InvitationRecord>(
        r#"
        INSERT INTO app.tenant_invitations (tenant_id, email, role, invited_by_user_id)
        VALUES ($1, $2, $3, $4)
        RETURNING id, tenant_id, email, role, invited_by_user_id, created_at
        "#,
    )
    .bind(tenant.id)
    .bind(&email)
    .bind(role)
    .bind(&claims.sub)
    .fetch_one(&mut *tx)
    .await
    {
        Ok(record) => record,
        Err(err) if db::is_unique_violation(&err) => {
            return Err(ConnectError::already_exists(
                "an invitation for this email already exists",
            )
            .with_reason("already_invited"));
        }
        Err(err) => return Err(ConnectError::from(err)),
    };

    tx.commit().await?;

    let response = InviteMemberResponse {
        invitation: Some(TenantInvitation::from(invitation)),
    };
    codec.encode_response(&response)
}

pub async fn revoke_invitation(
    State(state): State<AppState>,
    Extension(AuthenticatedUser(claims)): Extension<AuthenticatedUser>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ConnectError> {
    let codec = ConnectCodec::from_headers(&headers)?;
    let req: RevokeInvitationRequest = codec.decode(&body)?;

    let invitation_id = db::parse_uuid(&req.invitation_id, "invitation_id")?;
    let tenant =
        db::resolve_and_authorize_tenant(&state.pool, &claims, &req.tenant_id, false).await?;
    require_tenant_admin(&tenant.role)?;

    let mut tx = db::begin_tenant_tx(&state.pool, tenant.id).await?;

    let maybe_inv = sqlx::query_as::<_, InvitationRecord>(
        r#"
        SELECT id, tenant_id, email, role, invited_by_user_id, created_at
        FROM app.tenant_invitations
        WHERE id = $1 AND tenant_id = $2
        FOR UPDATE
        "#,
    )
    .bind(invitation_id)
    .bind(tenant.id)
    .fetch_optional(&mut *tx)
    .await?;

    let Some(inv) = maybe_inv else {
        return Err(ConnectError::not_found("invitation not found"));
    };

    if tenant.role != "owner" && inv.role == "owner" {
        return Err(
            ConnectError::permission_denied("only owners can revoke owner invitations")
                .with_reason("owner_role_requires_owner"),
        );
    }

    sqlx::query(
        r#"
        DELETE FROM app.tenant_invitations
        WHERE id = $1 AND tenant_id = $2
        "#,
    )
    .bind(invitation_id)
    .bind(tenant.id)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;

    codec.encode_response(&RevokeInvitationResponse {})
}

pub async fn update_member_role(
    State(state): State<AppState>,
    Extension(AuthenticatedUser(claims)): Extension<AuthenticatedUser>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ConnectError> {
    let codec = ConnectCodec::from_headers(&headers)?;
    let req: UpdateMemberRoleRequest = codec.decode(&body)?;

    let target_user_id = req.user_id.trim();
    if target_user_id.is_empty() {
        return Err(ConnectError::invalid_argument("user_id must not be empty"));
    }
    let new_role = db::proto_to_role_str(req.role)?;

    let tenant =
        db::resolve_and_authorize_tenant(&state.pool, &claims, &req.tenant_id, false).await?;
    require_tenant_admin(&tenant.role)?;

    let mut tx = db::begin_tenant_tx(&state.pool, tenant.id).await?;

    let (caller_role, locked) =
        lock_members_for_change(&mut tx, tenant.id, &claims.sub, target_user_id).await?;

    let Some(target) = locked.iter().find(|m| m.user_id == target_user_id) else {
        return Err(ConnectError::not_found("member not found"));
    };

    if caller_role != "owner" && (target.role == "owner" || new_role == "owner") {
        return Err(
            ConnectError::permission_denied("only owners can change owner roles")
                .with_reason("owner_role_requires_owner"),
        );
    }

    let owner_count = locked.iter().filter(|m| m.role == "owner").count();
    if target.role == "owner" && new_role != "owner" && owner_count <= 1 {
        return Err(
            ConnectError::aborted("cannot demote the last owner of a tenant")
                .with_reason("last_owner"),
        );
    }

    let updated = sqlx::query_as::<_, MemberRecord>(
        r#"
        UPDATE app.tenant_memberships
        SET role = $1
        WHERE tenant_id = $2 AND user_id = $3
        RETURNING user_id, email, display_name, role, created_at
        "#,
    )
    .bind(new_role)
    .bind(tenant.id)
    .bind(target_user_id)
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;

    let response = UpdateMemberRoleResponse {
        member: Some(TenantMember::from(updated)),
    };
    codec.encode_response(&response)
}

pub async fn remove_member(
    State(state): State<AppState>,
    Extension(AuthenticatedUser(claims)): Extension<AuthenticatedUser>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ConnectError> {
    let codec = ConnectCodec::from_headers(&headers)?;
    let req: RemoveMemberRequest = codec.decode(&body)?;

    let target_user_id = req.user_id.trim();
    if target_user_id.is_empty() {
        return Err(ConnectError::invalid_argument("user_id must not be empty"));
    }

    let tenant =
        db::resolve_and_authorize_tenant(&state.pool, &claims, &req.tenant_id, false).await?;
    require_tenant_admin(&tenant.role)?;

    let mut tx = db::begin_tenant_tx(&state.pool, tenant.id).await?;

    let (caller_role, locked) =
        lock_members_for_change(&mut tx, tenant.id, &claims.sub, target_user_id).await?;

    let Some(target) = locked.iter().find(|m| m.user_id == target_user_id) else {
        return Err(ConnectError::not_found("member not found"));
    };

    if caller_role != "owner" && target.role == "owner" {
        return Err(
            ConnectError::permission_denied("only owners can remove owners")
                .with_reason("owner_role_requires_owner"),
        );
    }

    let owner_count = locked.iter().filter(|m| m.role == "owner").count();
    if target.role == "owner" && owner_count <= 1 {
        return Err(
            ConnectError::aborted("cannot remove the last owner of a tenant")
                .with_reason("last_owner"),
        );
    }

    sqlx::query(
        r#"
        DELETE FROM app.tenant_memberships
        WHERE tenant_id = $1 AND user_id = $2
        "#,
    )
    .bind(tenant.id)
    .bind(target_user_id)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;

    codec.encode_response(&RemoveMemberResponse {})
}
