mod common;

use std::time::Duration;

use axum::http::StatusCode;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use base64::Engine as _;
use prost::Message;
use serde_json::{json, Value};
use uuid::Uuid;

use agent_ready_app_api::connect::ERROR_REASON_TYPE;
use agent_ready_app_api::db::{self, CreateTenantError};
use agent_ready_app_api::proto::common::v1::ErrorReason;

use common::{error_reason, TestApp, TestUser};

fn assert_error_reason(body: &Value, expected_reason: &str) {
    assert_eq!(
        error_reason(body).as_deref(),
        Some(expected_reason),
        "unexpected error reason in {body}"
    );
}

#[test]
fn error_reason_helper_scans_details_and_handles_missing_or_invalid() {
    let encoded_reason = STANDARD_NO_PAD.encode(
        ErrorReason {
            reason: "period_closed".to_string(),
        }
        .encode_to_vec(),
    );
    let encoded_whitespace = STANDARD_NO_PAD.encode(
        ErrorReason {
            reason: "   ".to_string(),
        }
        .encode_to_vec(),
    );

    let single = json!({
        "code": "aborted",
        "details": [{ "type": ERROR_REASON_TYPE, "value": encoded_reason }]
    });
    assert_eq!(error_reason(&single).as_deref(), Some("period_closed"));

    // A non-ErrorReason detail before ErrorReason must not shadow it.
    let multiple = json!({
        "code": "aborted",
        "details": [
            { "type": "example.v1.OtherDetail", "value": "AAAA" },
            { "type": ERROR_REASON_TYPE, "value": encoded_reason }
        ]
    });
    assert_eq!(error_reason(&multiple).as_deref(), Some("period_closed"));

    assert_eq!(error_reason(&json!({ "code": "not_found" })), None);
    assert_eq!(error_reason(&json!({ "details": [] })), None);
    assert_eq!(
        error_reason(&json!({
            "details": [{ "type": "example.v1.OtherDetail", "value": encoded_reason }]
        })),
        None
    );
    assert_eq!(
        error_reason(&json!({
            "details": [{ "type": ERROR_REASON_TYPE, "value": "!!!not-base64!!!" }]
        })),
        None
    );
    assert_eq!(
        error_reason(&json!({
            "details": [{ "type": ERROR_REASON_TYPE, "value": encoded_whitespace }]
        })),
        None
    );
}

#[tokio::test]
async fn organization_tenant_cli_and_invitation_acceptance_flow() {
    let app = TestApp::new().await;
    let auth_pool = app.connect_auth().await;

    let created =
        db::create_organization_tenant(&app.admin, "Acme Corp", "Alice@Example.com", None)
            .await
            .expect("create org tenant with pending owner invitation");
    assert_eq!(created.name, "Acme Corp");
    assert_eq!(created.owner_email, "alice@example.com");
    assert!(created.slug.starts_with("acme-corp-"));

    // Duplicate custom slug must return SlugAlreadyExists.
    let dup_err = db::create_organization_tenant(
        &app.admin,
        "Second Acme",
        "other@example.com",
        Some(&created.slug),
    )
    .await
    .unwrap_err();
    assert!(
        matches!(dup_err, CreateTenantError::SlugAlreadyExists(ref slug) if slug == &created.slug),
        "expected SlugAlreadyExists, got {dup_err:?}"
    );

    // RLS on app.tenant_invitations: app_user without GUC sees 0 rows.
    let visible_without_guc: (i64,) = sqlx::query_as("SELECT count(*) FROM app.tenant_invitations")
        .fetch_one(&app.pool)
        .await
        .expect("query tenant_invitations without tenant GUC");
    assert_eq!(visible_without_guc.0, 0);

    // auth_user cannot access app.tenant_invitations.
    let auth_err = sqlx::query("SELECT id FROM app.tenant_invitations LIMIT 1")
        .fetch_optional(&auth_pool)
        .await;
    assert!(
        auth_err.is_err(),
        "auth_user must NOT have access to app.tenant_invitations"
    );

    let run_suffix = Uuid::new_v4().simple().to_string();
    let alice_id = format!("alice-{run_suffix}");

    // Unverified Alice must NOT consume the pending invitation.
    let alice_unverified = TestUser::new(&alice_id, "alice@example.com")
        .with_name("Alice")
        .with_email_verified(false);
    let (status, list_unverified) = app
        .call(
            "/tenant.v1.TenantService/ListTenants",
            &alice_unverified,
            json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        list_unverified["tenants"]
            .as_array()
            .map(Vec::len)
            .unwrap_or(0),
        0
    );

    let remaining_invites: (i64,) =
        sqlx::query_as("SELECT count(*) FROM app.tenant_invitations WHERE id = $1")
            .bind(created.invitation_id)
            .fetch_one(&app.admin)
            .await
            .unwrap();
    assert_eq!(remaining_invites.0, 1);

    // Verified Alice accepts the invitation on ListTenants and becomes owner.
    let alice = TestUser::new(&alice_id, "alice@example.com").with_name("Alice Example");
    let (status, list_verified) = app
        .call("/tenant.v1.TenantService/ListTenants", &alice, json!({}))
        .await;
    assert_eq!(status, StatusCode::OK);
    let tenants = list_verified["tenants"].as_array().expect("tenants array");
    assert_eq!(tenants.len(), 1);
    assert_eq!(tenants[0]["id"], created.id.to_string());
    assert_eq!(tenants[0]["name"], "Acme Corp");
    assert_eq!(tenants[0]["role"], "TENANT_ROLE_OWNER");
    assert!(!tenants[0]["isPersonal"].as_bool().unwrap_or(false));

    let remaining_after: (i64,) =
        sqlx::query_as("SELECT count(*) FROM app.tenant_invitations WHERE id = $1")
            .bind(created.invitation_id)
            .fetch_one(&app.admin)
            .await
            .unwrap();
    assert_eq!(remaining_after.0, 0);

    let (status, members_body) = app
        .call(
            "/tenant.v1.TenantService/ListMembers",
            &alice,
            json!({"tenantId": created.id.to_string()}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let members = members_body["members"].as_array().expect("members array");
    assert_eq!(members.len(), 1);
    assert_eq!(members[0]["userId"], alice_id);
    assert_eq!(members[0]["email"], "alice@example.com");
    assert_eq!(members[0]["displayName"], "Alice Example");
    assert_eq!(members[0]["role"], "TENANT_ROLE_OWNER");
    assert_eq!(
        members_body["invitations"]
            .as_array()
            .map(Vec::len)
            .unwrap_or(0),
        0
    );
}

#[tokio::test]
async fn member_management_rbac_and_last_owner_protection() {
    let app = TestApp::new().await;
    let suffix = Uuid::new_v4().simple().to_string();

    let alice_id = format!("alice-{suffix}");
    let bob_id = format!("bob-{suffix}");
    let carol_id = format!("carol-{suffix}");
    let eve_id = format!("eve-{suffix}");

    let alice = TestUser::new(&alice_id, "alice@example.com").with_name("Alice");
    let bob = TestUser::new(&bob_id, "bob@example.com").with_name("Bob");
    let carol = TestUser::new(&carol_id, "carol@example.com").with_name("Carol");
    let eve = TestUser::new(&eve_id, "eve@example.com").with_name("Eve");

    // Create Tenant A (owned by Alice) and Tenant B (owned by Eve).
    let tenant_a = db::create_organization_tenant(
        &app.admin,
        "Tenant A",
        "alice@example.com",
        Some(&format!("tenant-a-{}", &suffix[..8])),
    )
    .await
    .unwrap();
    let tenant_a_id = tenant_a.id.to_string();

    let tenant_b = db::create_organization_tenant(
        &app.admin,
        "Tenant B",
        "eve@example.com",
        Some(&format!("tenant-b-{}", &suffix[..8])),
    )
    .await
    .unwrap();
    let tenant_b_id = tenant_b.id.to_string();

    // Alice and Eve accept their owner invitations.
    let (s, _) = app
        .call("/tenant.v1.TenantService/ListTenants", &alice, json!({}))
        .await;
    assert_eq!(s, StatusCode::OK);
    let (s, _) = app
        .call("/tenant.v1.TenantService/ListTenants", &eve, json!({}))
        .await;
    assert_eq!(s, StatusCode::OK);

    // Alice invites Bob (admin) and Carol (member).
    let (s, bob_inv) = app
        .call(
            "/tenant.v1.TenantService/InviteMember",
            &alice,
            json!({"tenantId": tenant_a_id, "email": "Bob@Example.com", "role": "TENANT_ROLE_ADMIN"}),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(bob_inv["invitation"]["email"], "bob@example.com");
    assert_eq!(bob_inv["invitation"]["role"], "TENANT_ROLE_ADMIN");

    let (s, carol_inv) = app
        .call(
            "/tenant.v1.TenantService/InviteMember",
            &alice,
            json!({"tenantId": tenant_a_id, "email": "carol@example.com", "role": "TENANT_ROLE_MEMBER"}),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let carol_inv_id = carol_inv["invitation"]["id"].as_str().unwrap().to_string();

    // Duplicate invitation must return 409 already_exists / already_invited.
    let (s, err) = app
        .call(
            "/tenant.v1.TenantService/InviteMember",
            &alice,
            json!({"tenantId": tenant_a_id, "email": "bob@example.com", "role": "TENANT_ROLE_MEMBER"}),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(err["code"], "already_exists");
    assert_error_reason(&err, "already_invited");

    // Cross-tenant isolation: Eve cannot manage Tenant A or revoke Tenant A's invitation using Tenant B.
    let (s, _) = app
        .call(
            "/tenant.v1.TenantService/ListMembers",
            &eve,
            json!({"tenantId": tenant_a_id}),
        )
        .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let (s, _) = app
        .call(
            "/tenant.v1.TenantService/RevokeInvitation",
            &eve,
            json!({"tenantId": tenant_b_id, "invitationId": carol_inv_id}),
        )
        .await;
    assert_eq!(s, StatusCode::NOT_FOUND);

    // Bob and Carol accept their invitations.
    let (s, _) = app
        .call("/tenant.v1.TenantService/ListTenants", &bob, json!({}))
        .await;
    assert_eq!(s, StatusCode::OK);
    let (s, _) = app
        .call("/tenant.v1.TenantService/ListTenants", &carol, json!({}))
        .await;
    assert_eq!(s, StatusCode::OK);

    // Inviting an existing member must return 409 already_exists / already_member.
    let (s, err) = app
        .call(
            "/tenant.v1.TenantService/InviteMember",
            &alice,
            json!({"tenantId": tenant_a_id, "email": "carol@example.com", "role": "TENANT_ROLE_MEMBER"}),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(err["code"], "already_exists");
    assert_error_reason(&err, "already_member");

    // Member Carol is rejected on all 5 member management RPCs.
    for (path, payload) in [
        (
            "/tenant.v1.TenantService/ListMembers",
            json!({"tenantId": tenant_a_id}),
        ),
        (
            "/tenant.v1.TenantService/InviteMember",
            json!({"tenantId": tenant_a_id, "email": "dave@example.com", "role": "TENANT_ROLE_MEMBER"}),
        ),
        (
            "/tenant.v1.TenantService/RevokeInvitation",
            json!({"tenantId": tenant_a_id, "invitationId": Uuid::new_v4().to_string()}),
        ),
        (
            "/tenant.v1.TenantService/UpdateMemberRole",
            json!({"tenantId": tenant_a_id, "userId": bob_id, "role": "TENANT_ROLE_MEMBER"}),
        ),
        (
            "/tenant.v1.TenantService/RemoveMember",
            json!({"tenantId": tenant_a_id, "userId": bob_id}),
        ),
    ] {
        let (status, err) = app.call(path, &carol, payload).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "Carol must be denied on {path}"
        );
        assert_eq!(err["code"], "permission_denied");
    }

    // Alice creates an owner invitation that Admin Bob must not be able to revoke.
    let (s, owner_inv) = app
        .call(
            "/tenant.v1.TenantService/InviteMember",
            &alice,
            json!({"tenantId": tenant_a_id, "email": "founder2@example.com", "role": "TENANT_ROLE_OWNER"}),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let owner_inv_id = owner_inv["invitation"]["id"].as_str().unwrap().to_string();

    // Admin Bob cannot invite owners, promote to owner, demote/remove owners, or revoke owner invites.
    let (s, err) = app
        .call(
            "/tenant.v1.TenantService/InviteMember",
            &bob,
            json!({"tenantId": tenant_a_id, "email": "newowner@example.com", "role": "TENANT_ROLE_OWNER"}),
        )
        .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert_error_reason(&err, "owner_role_requires_owner");

    let (s, err) = app
        .call(
            "/tenant.v1.TenantService/UpdateMemberRole",
            &bob,
            json!({"tenantId": tenant_a_id, "userId": carol_id, "role": "TENANT_ROLE_OWNER"}),
        )
        .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert_error_reason(&err, "owner_role_requires_owner");

    let (s, err) = app
        .call(
            "/tenant.v1.TenantService/UpdateMemberRole",
            &bob,
            json!({"tenantId": tenant_a_id, "userId": alice_id, "role": "TENANT_ROLE_ADMIN"}),
        )
        .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert_error_reason(&err, "owner_role_requires_owner");

    let (s, err) = app
        .call(
            "/tenant.v1.TenantService/RemoveMember",
            &bob,
            json!({"tenantId": tenant_a_id, "userId": alice_id}),
        )
        .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert_error_reason(&err, "owner_role_requires_owner");

    let (s, err) = app
        .call(
            "/tenant.v1.TenantService/RevokeInvitation",
            &bob,
            json!({"tenantId": tenant_a_id, "invitationId": owner_inv_id}),
        )
        .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert_error_reason(&err, "owner_role_requires_owner");

    // Admin Bob CAN list members, invite/revoke a member invite, change member<->admin, and remove member.
    let (s, _) = app
        .call(
            "/tenant.v1.TenantService/ListMembers",
            &bob,
            json!({"tenantId": tenant_a_id}),
        )
        .await;
    assert_eq!(s, StatusCode::OK);

    let (s, dave_inv) = app
        .call(
            "/tenant.v1.TenantService/InviteMember",
            &bob,
            json!({"tenantId": tenant_a_id, "email": "dave@example.com", "role": "TENANT_ROLE_MEMBER"}),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let dave_inv_id = dave_inv["invitation"]["id"].as_str().unwrap().to_string();

    let (s, _) = app
        .call(
            "/tenant.v1.TenantService/RevokeInvitation",
            &bob,
            json!({"tenantId": tenant_a_id, "invitationId": dave_inv_id}),
        )
        .await;
    assert_eq!(s, StatusCode::OK);

    let (s, promoted_carol) = app
        .call(
            "/tenant.v1.TenantService/UpdateMemberRole",
            &bob,
            json!({"tenantId": tenant_a_id, "userId": carol_id, "role": "TENANT_ROLE_ADMIN"}),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(promoted_carol["member"]["role"], "TENANT_ROLE_ADMIN");

    let (s, _) = app
        .call(
            "/tenant.v1.TenantService/RemoveMember",
            &bob,
            json!({"tenantId": tenant_a_id, "userId": carol_id}),
        )
        .await;
    assert_eq!(s, StatusCode::OK);

    // Last-owner protection: Alice cannot demote or remove herself while she is the only owner.
    let (s, err) = app
        .call(
            "/tenant.v1.TenantService/UpdateMemberRole",
            &alice,
            json!({"tenantId": tenant_a_id, "userId": alice_id, "role": "TENANT_ROLE_ADMIN"}),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(err["code"], "aborted");
    assert_error_reason(&err, "last_owner");

    let (s, err) = app
        .call(
            "/tenant.v1.TenantService/RemoveMember",
            &alice,
            json!({"tenantId": tenant_a_id, "userId": alice_id}),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(err["code"], "aborted");
    assert_error_reason(&err, "last_owner");

    // Promote Bob to owner -> now Alice can remove herself, leaving Bob as the sole owner.
    let (s, promoted_bob) = app
        .call(
            "/tenant.v1.TenantService/UpdateMemberRole",
            &alice,
            json!({"tenantId": tenant_a_id, "userId": bob_id, "role": "TENANT_ROLE_OWNER"}),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(promoted_bob["member"]["role"], "TENANT_ROLE_OWNER");

    let (s, _) = app
        .call(
            "/tenant.v1.TenantService/RemoveMember",
            &alice,
            json!({"tenantId": tenant_a_id, "userId": alice_id}),
        )
        .await;
    assert_eq!(s, StatusCode::OK);

    // Now Bob is the last owner and cannot demote or remove himself.
    let (s, err) = app
        .call(
            "/tenant.v1.TenantService/UpdateMemberRole",
            &bob,
            json!({"tenantId": tenant_a_id, "userId": bob_id, "role": "TENANT_ROLE_MEMBER"}),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_error_reason(&err, "last_owner");

    let (s, err) = app
        .call(
            "/tenant.v1.TenantService/RemoveMember",
            &bob,
            json!({"tenantId": tenant_a_id, "userId": bob_id}),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_error_reason(&err, "last_owner");
}

#[tokio::test]
async fn auto_create_personal_tenant_disabled() {
    let app = TestApp::new_with_auto_create_personal_tenant(false).await;
    let suffix = Uuid::new_v4().simple().to_string();
    let user =
        TestUser::new(format!("org-only-{suffix}"), "newcomer@example.com").with_name("Newcomer");

    // EnsurePersonalTenant is denied.
    let (status, err) = app
        .call(
            "/tenant.v1.TenantService/EnsurePersonalTenant",
            &user,
            json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(err["code"], "permission_denied");
    assert_error_reason(&err, "personal_tenant_disabled");

    // GetActiveTenant and ListTodos return not_found / no_tenant.
    let (status, err) = app
        .call("/tenant.v1.TenantService/GetActiveTenant", &user, json!({}))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(err["code"], "not_found");
    assert_error_reason(&err, "no_tenant");

    let (status, err) = app
        .call("/todo.v1.TodoService/ListTodos", &user, json!({}))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(err["code"], "not_found");
    assert_error_reason(&err, "no_tenant");

    // ListTenants returns empty and no tenant row was created.
    let (status, list_body) = app
        .call("/tenant.v1.TenantService/ListTenants", &user, json!({}))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        list_body["tenants"].as_array().map(Vec::len).unwrap_or(0),
        0
    );

    let tenant_count: (i64,) = sqlx::query_as("SELECT count(*) FROM app.tenants")
        .fetch_one(&app.admin)
        .await
        .unwrap();
    assert_eq!(tenant_count.0, 0);

    // Once invited via organization tenant creation, GetActiveTenant and TODOs work.
    let org =
        db::create_organization_tenant(&app.admin, "Org Workspace", "newcomer@example.com", None)
            .await
            .unwrap();

    let (status, active_body) = app
        .call("/tenant.v1.TenantService/GetActiveTenant", &user, json!({}))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(active_body["tenant"]["id"], org.id.to_string());
    assert_eq!(active_body["tenant"]["role"], "TENANT_ROLE_OWNER");

    let (status, create_todo) = app
        .call(
            "/todo.v1.TodoService/CreateTodo",
            &user,
            json!({"tenantId": org.id.to_string(), "title": "Onboard team"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(create_todo["todo"]["title"], "Onboard team");

    let (status, list_todos) = app
        .call(
            "/todo.v1.TodoService/ListTodos",
            &user,
            json!({"tenantId": org.id.to_string()}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list_todos["todos"].as_array().map(Vec::len).unwrap_or(0), 1);
}

#[tokio::test]
async fn personal_tenant_refuses_invitations() {
    let app = TestApp::new().await;
    let alice = TestUser::new("alice", "alice@example.com").with_name("Alice");
    let bob = TestUser::new("bob", "bob@example.com").with_name("Bob");

    let (s, alice_personal) = app
        .call(
            "/tenant.v1.TenantService/EnsurePersonalTenant",
            &alice,
            json!({}),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let alice_tenant_id = &alice_personal["tenant"]["id"];

    let (s, err) = app
        .call(
            "/tenant.v1.TenantService/InviteMember",
            &alice,
            json!({"tenantId": alice_tenant_id, "email": "bob@example.com", "role": "TENANT_ROLE_MEMBER"}),
        )
        .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert_eq!(err["code"], "permission_denied");
    assert_error_reason(&err, "personal_tenant");

    // Bob signs in for the first time and works in his own personal tenant, not in Alice's.
    let (s, _) = app
        .call("/tenant.v1.TenantService/ListTenants", &bob, json!({}))
        .await;
    assert_eq!(s, StatusCode::OK);
    let (s, bob_personal) = app
        .call(
            "/tenant.v1.TenantService/EnsurePersonalTenant",
            &bob,
            json!({}),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(bob_personal["created"], true);
    assert_eq!(bob_personal["tenant"]["role"], "TENANT_ROLE_OWNER");
    assert_ne!(&bob_personal["tenant"]["id"], alice_tenant_id);
}

#[tokio::test]
async fn member_changes_use_the_callers_role_after_waiting_for_the_lock() {
    let app = TestApp::new().await;
    // With a verified email, the profile backfill would already wait for Bob's row, before his role
    // is read, and the test would pass without the check that it is about.
    let bob = TestUser::new("bob", "bob@example.com").with_email_verified(false);

    for (concurrent_change, path, payload) in [
        (
            "DELETE FROM app.tenant_memberships WHERE tenant_id = $1 AND user_id = 'bob'",
            "/tenant.v1.TenantService/UpdateMemberRole",
            json!({"userId": "alice", "role": "TENANT_ROLE_MEMBER"}),
        ),
        (
            "UPDATE app.tenant_memberships SET role = 'member' WHERE tenant_id = $1 AND user_id = 'bob'",
            "/tenant.v1.TenantService/RemoveMember",
            json!({"userId": "alice"}),
        ),
    ] {
        let org = db::create_organization_tenant(&app.admin, "Org", "first@example.com", None)
            .await
            .unwrap();
        for owner in ["alice", "bob", "carol"] {
            sqlx::query(
                "INSERT INTO app.tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, 'owner')",
            )
            .bind(org.id)
            .bind(owner)
            .execute(&app.admin)
            .await
            .unwrap();
        }
        let mut payload = payload;
        payload["tenantId"] = json!(org.id.to_string());

        // Bob is still an owner when his request starts, and no longer when it gets the row locks.
        let mut tx = app.admin.begin().await.unwrap();
        sqlx::query(concurrent_change)
            .bind(org.id)
            .execute(&mut *tx)
            .await
            .unwrap();
        let commit_once_bob_waits = async {
            for _ in 0..500 {
                let waiting: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock')",
                )
                .fetch_one(&app.admin)
                .await
                .unwrap();
                if waiting {
                    tx.commit().await.unwrap();
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            panic!("{path} did not wait for the concurrent change");
        };
        let ((status, err), ()) = tokio::join!(app.call(path, &bob, payload), commit_once_bob_waits);
        assert_eq!(status, StatusCode::FORBIDDEN, "{path}: {err}");
        assert_eq!(err["code"], "permission_denied");

        let alice_role: String = sqlx::query_scalar(
            "SELECT role FROM app.tenant_memberships WHERE tenant_id = $1 AND user_id = 'alice'",
        )
        .bind(org.id)
        .fetch_one(&app.admin)
        .await
        .unwrap();
        assert_eq!(alice_role, "owner");
    }
}
