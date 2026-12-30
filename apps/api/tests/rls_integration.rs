mod common;

use axum::http::StatusCode;
use prost::Message;
use serde_json::json;
use uuid::Uuid;

use agent_ready_app_api::proto::tenant::v1::{
    EnsurePersonalTenantRequest, EnsurePersonalTenantResponse, ListTenantsRequest,
    ListTenantsResponse, TenantRole,
};
use agent_ready_app_api::proto::todo::v1::{
    CreateTodoRequest, CreateTodoResponse, DeleteTodoRequest, ListTodosRequest, ListTodosResponse,
    ToggleTodoRequest, ToggleTodoResponse, UpdateTodoRequest, UpdateTodoResponse,
};

use common::{logged, TestApp, TestUser};

#[tokio::test]
async fn postgres_rls_and_connect_rpc_end_to_end() {
    let app = TestApp::new().await;

    // 1. Verify schema separation between `auth_user` and `app_user`.
    let auth_pool = app.connect_auth().await;

    let auth_table_count: (i64,) = sqlx::query_as(
        r#"
        SELECT count(*)
        FROM information_schema.tables
        WHERE table_schema = 'auth'
          AND table_name IN ('user', 'session', 'account', 'verification')
        "#,
    )
    .fetch_one(&auth_pool)
    .await
    .expect("query auth schema tables as auth_user");
    assert_eq!(auth_table_count.0, 4, "all 4 Better Auth tables must exist");

    // Confirm app_user is strictly non-superuser and NOBYPASSRLS.
    let role_flags: (bool, bool) =
        sqlx::query_as("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user")
            .fetch_one(&app.pool)
            .await
            .expect("inspect current_user role flags");
    assert!(!role_flags.0, "app_user must NOT be superuser");
    assert!(!role_flags.1, "app_user must have NOBYPASSRLS");

    // Confirm app_user cannot read auth."user".
    let cross_schema_err = sqlx::query("SELECT id FROM auth.\"user\" LIMIT 1")
        .fetch_optional(&app.pool)
        .await;
    assert!(
        cross_schema_err.is_err(),
        "app_user must NOT have access to auth schema"
    );

    // 2. Unauthenticated `/healthz` succeeds; RPC endpoints reject missing token.
    let (status, health_json) = app.get_healthz().await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        health_json,
        json!({"status": "ok", "service": "agent-ready-app-api"})
    );

    let (status, err_json) = app
        .call_unauthenticated("/tenant.v1.TenantService/ListTenants", json!({}))
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(err_json["code"], "unauthenticated");

    // 3. Create two distinct users for isolation checks.
    let run_suffix = Uuid::new_v4().simple().to_string();
    let user_a_id = format!("user-a-{run_suffix}");
    let user_a = TestUser::new(&user_a_id, "alice@example.com").with_name("Alice");
    let user_b = TestUser::new(format!("user-b-{run_suffix}"), "bob@example.com").with_name("Bob");

    // 4. EnsurePersonalTenant is idempotent for User A (Connect JSON) and User B (Connect Protobuf).
    let (status, body_a1) = app
        .call(
            "/tenant.v1.TenantService/EnsurePersonalTenant",
            &user_a,
            json!({"displayName": "Alice Workspace"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body_a1["created"], true);
    assert_eq!(body_a1["tenant"]["name"], "Alice Workspace");
    assert_eq!(body_a1["tenant"]["role"], "TENANT_ROLE_OWNER");
    assert_eq!(body_a1["tenant"]["isPersonal"], true);
    let tenant_a_id = body_a1["tenant"]["id"].as_str().unwrap().to_string();

    // Second call must be idempotent (`created` omitted or false, same tenant ID).
    let (status, body_a2) = app
        .call(
            "/tenant.v1.TenantService/EnsurePersonalTenant",
            &user_a,
            json!({"displayName": "Should Not Overwrite"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!body_a2["created"].as_bool().unwrap_or(false));
    assert_eq!(body_a2["tenant"]["id"].as_str().unwrap(), tenant_a_id);

    // User B calls EnsurePersonalTenant using Connect binary protobuf (`application/proto`).
    let (status, raw_b1) = app
        .call_proto(
            "/tenant.v1.TenantService/EnsurePersonalTenant",
            &user_b,
            &EnsurePersonalTenantRequest {
                display_name: "Bob Workspace".to_string(),
            },
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let resp_b1 = EnsurePersonalTenantResponse::decode(raw_b1.as_slice()).unwrap();
    assert!(resp_b1.created);
    let tenant_b = resp_b1.tenant.expect("tenant B present");
    assert_eq!(tenant_b.role, TenantRole::Owner as i32);
    assert!(tenant_b.is_personal);
    let tenant_b_id = tenant_b.id;
    assert_ne!(tenant_a_id, tenant_b_id);

    // ListTenants via Protobuf returns only User A's tenant.
    let (status, raw_list_a) = app
        .call_proto(
            "/tenant.v1.TenantService/ListTenants",
            &user_a,
            &ListTenantsRequest {},
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let list_a = ListTenantsResponse::decode(raw_list_a.as_slice()).unwrap();
    assert_eq!(list_a.tenants.len(), 1);
    assert_eq!(list_a.tenants[0].id, tenant_a_id);

    // GetActiveTenant rejects unauthorized tenant_id with 403 permission_denied.
    let (status, err_json) = app
        .call(
            "/tenant.v1.TenantService/GetActiveTenant",
            &user_a,
            json!({"tenantId": tenant_b_id}),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(err_json["code"], "permission_denied");

    // 5. User A creates a TODO in Tenant A (Connect JSON); User B creates a TODO in Tenant B (Connect Proto).
    let (status, create_a_json) = app
        .call(
            "/todo.v1.TodoService/CreateTodo",
            &user_a,
            json!({"tenantId": tenant_a_id, "title": "Tenant A secret task"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let todo_a_id = create_a_json["todo"]["id"].as_str().unwrap().to_string();
    assert_eq!(create_a_json["todo"]["tenantId"], tenant_a_id);
    assert_eq!(create_a_json["todo"]["createdByUserId"], user_a_id);
    assert_eq!(create_a_json["todo"]["title"], "Tenant A secret task");

    let (status, raw_create_b) = app
        .call_proto(
            "/todo.v1.TodoService/CreateTodo",
            &user_b,
            &CreateTodoRequest {
                tenant_id: tenant_b_id.clone(),
                title: "Tenant B secret task".to_string(),
            },
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let todo_b = CreateTodoResponse::decode(raw_create_b.as_slice())
        .unwrap()
        .todo
        .expect("todo B present");
    let todo_b_id = todo_b.id;

    // 6. User A updates & toggles Tenant A's TODO cleanly.
    let (status, raw_update_a) = app
        .call_proto(
            "/todo.v1.TodoService/UpdateTodo",
            &user_a,
            &UpdateTodoRequest {
                tenant_id: tenant_a_id.clone(),
                id: todo_a_id.clone(),
                title: "Tenant A updated task".to_string(),
            },
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let updated_a = UpdateTodoResponse::decode(raw_update_a.as_slice())
        .unwrap()
        .todo
        .unwrap();
    assert_eq!(updated_a.title, "Tenant A updated task");

    let (status, raw_toggle_a) = app
        .call_proto(
            "/todo.v1.TodoService/ToggleTodo",
            &user_a,
            &ToggleTodoRequest {
                tenant_id: tenant_a_id.clone(),
                id: todo_a_id.clone(),
                completed: true,
            },
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let toggled_a = ToggleTodoResponse::decode(raw_toggle_a.as_slice())
        .unwrap()
        .todo
        .unwrap();
    assert!(toggled_a.completed);

    // 7. Cross-tenant RPC attacks MUST fail.
    for (path, payload) in [
        (
            "/todo.v1.TodoService/ListTodos",
            json!({"tenantId": tenant_b_id}),
        ),
        (
            "/todo.v1.TodoService/UpdateTodo",
            json!({"tenantId": tenant_b_id, "id": todo_b_id, "title": "hijacked"}),
        ),
        (
            "/todo.v1.TodoService/ToggleTodo",
            json!({"tenantId": tenant_b_id, "id": todo_b_id, "completed": true}),
        ),
        (
            "/todo.v1.TodoService/DeleteTodo",
            json!({"tenantId": tenant_b_id, "id": todo_b_id}),
        ),
    ] {
        let (status, body) = app.call(path, &user_a, payload).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "expected 403 for cross-tenant {path}"
        );
        assert_eq!(body["code"], "permission_denied");
    }

    for (path, payload) in [
        (
            "/todo.v1.TodoService/UpdateTodo",
            json!({"tenantId": tenant_a_id, "id": todo_b_id, "title": "hijacked"}),
        ),
        (
            "/todo.v1.TodoService/ToggleTodo",
            json!({"tenantId": tenant_a_id, "id": todo_b_id, "completed": true}),
        ),
        (
            "/todo.v1.TodoService/DeleteTodo",
            json!({"tenantId": tenant_a_id, "id": todo_b_id}),
        ),
    ] {
        let (status, body) = app.call(path, &user_a, payload).await;
        assert_eq!(
            status,
            StatusCode::NOT_FOUND,
            "expected 404 when targeting another tenant's todo via {path}"
        );
        assert_eq!(body["code"], "not_found");
    }

    // 8. DIRECT RAW SQL RLS PROOF as `app_user` (`NOBYPASSRLS`):
    let todos_without_ctx: (i64,) = sqlx::query_as("SELECT count(*) FROM app.todos")
        .fetch_one(&app.pool)
        .await
        .expect("raw SELECT app.todos without tenant context");
    assert_eq!(
        todos_without_ctx.0, 0,
        "FORCE RLS must return 0 rows from app.todos when app.current_tenant_id is unset"
    );

    let tenants_without_ctx: (i64,) = sqlx::query_as("SELECT count(*) FROM app.tenants")
        .fetch_one(&app.pool)
        .await
        .expect("raw SELECT app.tenants without tenant context");
    assert_eq!(
        tenants_without_ctx.0, 0,
        "FORCE RLS must return 0 rows from app.tenants when app.current_tenant_id is unset"
    );

    let memberships_without_ctx: (i64,) =
        sqlx::query_as("SELECT count(*) FROM app.tenant_memberships")
            .fetch_one(&app.pool)
            .await
            .expect("raw SELECT app.tenant_memberships without tenant context");
    assert_eq!(
        memberships_without_ctx.0, 0,
        "FORCE RLS must return 0 rows from app.tenant_memberships when app.current_tenant_id is unset"
    );

    let todo_b_uuid = Uuid::parse_str(&todo_b_id).unwrap();
    let tenant_a_uuid = Uuid::parse_str(&tenant_a_id).unwrap();
    let mut tx = app.pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.current_tenant_id', $1, true)")
        .bind(&tenant_a_id)
        .execute(&mut *tx)
        .await
        .unwrap();

    let visible_tenant_ids: Vec<(Uuid,)> = sqlx::query_as("SELECT tenant_id FROM app.todos")
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    assert_eq!(visible_tenant_ids.len(), 1);
    assert_eq!(visible_tenant_ids[0].0, tenant_a_uuid);

    let update_b_res =
        sqlx::query("UPDATE app.todos SET title = 'rls-bypass-attempt' WHERE id = $1")
            .bind(todo_b_uuid)
            .execute(&mut *tx)
            .await
            .unwrap();
    assert_eq!(
        update_b_res.rows_affected(),
        0,
        "RLS must prevent updating Tenant B's row under Tenant A context"
    );

    let delete_b_res = sqlx::query("DELETE FROM app.todos WHERE id = $1")
        .bind(todo_b_uuid)
        .execute(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        delete_b_res.rows_affected(),
        0,
        "RLS must prevent deleting Tenant B's row under Tenant A context"
    );
    tx.commit().await.unwrap();

    // Verify Tenant B's TODO is completely untouched via User B's ListTodos.
    let (status, raw_list_b) = app
        .call_proto(
            "/todo.v1.TodoService/ListTodos",
            &user_b,
            &ListTodosRequest {
                tenant_id: tenant_b_id.clone(),
                page_size: 0,
            },
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let list_b = ListTodosResponse::decode(raw_list_b.as_slice()).unwrap();
    assert_eq!(list_b.todos.len(), 1);
    assert_eq!(list_b.todos[0].id, todo_b_id);
    assert_eq!(list_b.todos[0].title, "Tenant B secret task");
    assert!(!list_b.todos[0].completed);

    // 9. Clean up User A's TODO via DeleteTodo (Proto) and confirm empty list.
    let (status, _) = app
        .call_proto(
            "/todo.v1.TodoService/DeleteTodo",
            &user_a,
            &DeleteTodoRequest {
                tenant_id: tenant_a_id.clone(),
                id: todo_a_id,
            },
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    let (status, list_a_after) = app
        .call(
            "/todo.v1.TodoService/ListTodos",
            &user_a,
            json!({"tenantId": tenant_a_id}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        list_a_after["todos"]
            .as_array()
            .map(|arr| arr.is_empty())
            .unwrap_or(true),
        "Tenant A todos should be empty after delete"
    );

    // Confirm pooled connection has NO leaked app.current_tenant_id after tx commit.
    let leaked_setting: (Option<String>,) =
        sqlx::query_as("SELECT nullif(current_setting('app.current_tenant_id', true), '')")
            .fetch_one(&app.pool)
            .await
            .unwrap();
    assert_eq!(
        leaked_setting.0, None,
        "transaction-local app.current_tenant_id must not leak onto pooled connections"
    );

    auth_pool.close().await;
}

#[tokio::test]
async fn get_active_tenant_and_todos_use_claims_tid_and_auto_bootstrap() {
    let app = TestApp::new().await;

    // Fresh user calling GetActiveTenant with empty tenantId auto-bootstraps personal tenant.
    let user_id = format!("user-auto-{}", Uuid::new_v4().simple());
    let user = TestUser::new(&user_id, "auto@example.com").with_name("Auto User");

    let (status, active_body) = app
        .call("/tenant.v1.TenantService/GetActiveTenant", &user, json!({}))
        .await;
    assert_eq!(status, StatusCode::OK);
    let tenant_id = active_body["tenant"]["id"].as_str().unwrap().to_string();
    assert_eq!(active_body["tenant"]["isPersonal"], true);

    // Token carrying `tid` allows omitting `tenantId` in TodoService requests.
    let user_with_tid = user.clone().with_tenant(&tenant_id);
    let (status, create_body) = app
        .call(
            "/todo.v1.TodoService/CreateTodo",
            &user_with_tid,
            json!({"title": "Via claims.tid"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(create_body["todo"]["tenantId"], tenant_id);

    // Token carrying an unauthorized `tid` must fail with 403 permission_denied.
    let random_tenant = Uuid::new_v4().to_string();
    let bad_tid_user = user.with_tenant(random_tenant);
    let (status, err_body) = app
        .call("/todo.v1.TodoService/ListTodos", &bad_tid_user, json!({}))
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(err_body["code"], "permission_denied");
}

#[tokio::test]
async fn get_active_tenant_rejects_invalid_uuid_and_empty_title() {
    let app = TestApp::new().await;
    let user = TestUser::new("user-validation", "val@example.com");

    let (status, body) = app
        .call(
            "/tenant.v1.TenantService/GetActiveTenant",
            &user,
            json!({"tenantId": "not-a-uuid"}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "invalid_argument");

    let (status, body) = app
        .call(
            "/todo.v1.TodoService/CreateTodo",
            &user,
            json!({"title": "   "}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "invalid_argument");
}

#[tokio::test]
async fn test_app_starts_empty_and_isolated_on_pool_close() {
    let app = TestApp::new().await;

    let tenant_count: (i64,) = sqlx::query_as("SELECT count(*) FROM app.tenants")
        .fetch_one(&app.admin)
        .await
        .expect("count tenants as admin");
    let todo_count: (i64,) = sqlx::query_as("SELECT count(*) FROM app.todos")
        .fetch_one(&app.admin)
        .await
        .expect("count todos as admin");
    assert_eq!(tenant_count.0, 0);
    assert_eq!(todo_count.0, 0);

    // Closing `app.pool` simulates a database outage for this test only.
    app.pool.close().await;
    let user = TestUser::new("user-outage", "outage@example.com");
    let ((status, body), log) =
        logged(app.call("/tenant.v1.TenantService/ListTenants", &user, json!({}))).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body["code"], "unavailable");
    assert!(
        log.contains("database unavailable"),
        "expected unavailable log to be captured, got: {log}"
    );
    // The log line names the failed RPC and its caller, because handlers only use `?`.
    assert!(
        log.contains("/tenant.v1.TenantService/ListTenants") && log.contains("user-outage"),
        "expected request context in the log, got: {log}"
    );
}
