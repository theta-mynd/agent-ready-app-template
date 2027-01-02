pub mod auth;
pub mod cli;
pub mod config;
pub mod connect;
pub mod db;
pub mod env_file;
pub mod proto;
pub mod service;
// arat:module:api-mods

use std::sync::Arc;

use axum::extract::{DefaultBodyLimit, Request};
use axum::middleware;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Serialize;
use sqlx::PgPool;
use tower_http::trace::TraceLayer;
use tracing::field::Empty;
use tracing::Span;

use crate::auth::JwtVerifier;

pub const SERVICE_NAME: &str = "agent-ready-app-api";
const MAX_REQUEST_BODY_BYTES: usize = 1024 * 1024;

#[derive(Clone)]
pub struct AppState {
    pub pool: PgPool,
    pub jwt_verifier: Arc<JwtVerifier>,
    pub auto_create_personal_tenant: bool,
    // arat:module:api-state-fields
}

/// What a crate outside this one adds to the app. See "Domain crates" in README.md.
#[derive(Default)]
pub struct Domain {
    /// RPC routes. `build_router` puts them behind the same user-token check as its own routes.
    pub routes: Router<AppState>,
    // arat:module:api-domain-fields
}

#[derive(Serialize)]
struct HealthResponse {
    status: &'static str,
    service: &'static str,
}

async fn healthz() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        service: SERVICE_NAME,
    })
}

/// Every log line of a request carries this span, so a database error that a handler passes on with
/// `?` still names the RPC, user and tenant. `ERROR` keeps the span under every `RUST_LOG` level.
fn request_span(request: &Request) -> Span {
    tracing::error_span!(
        "request",
        method = %request.method(),
        path = request.uri().path(),
        user_id = Empty,
        tenant_id = Empty,
    )
}

pub fn build_router(state: AppState, domains: Vec<Domain>) -> Router {
    let domain_routes = domains
        .into_iter()
        .fold(Router::new(), |routes, domain| routes.merge(domain.routes));
    let rpc_routes = Router::new()
        .route(
            "/tenant.v1.TenantService/EnsurePersonalTenant",
            post(service::tenant::ensure_personal_tenant),
        )
        .route(
            "/tenant.v1.TenantService/ListTenants",
            post(service::tenant::list_tenants),
        )
        .route(
            "/tenant.v1.TenantService/GetActiveTenant",
            post(service::tenant::get_active_tenant),
        )
        .route(
            "/tenant.v1.TenantService/ListMembers",
            post(service::tenant::list_members),
        )
        .route(
            "/tenant.v1.TenantService/InviteMember",
            post(service::tenant::invite_member),
        )
        .route(
            "/tenant.v1.TenantService/RevokeInvitation",
            post(service::tenant::revoke_invitation),
        )
        .route(
            "/tenant.v1.TenantService/UpdateMemberRole",
            post(service::tenant::update_member_role),
        )
        .route(
            "/tenant.v1.TenantService/RemoveMember",
            post(service::tenant::remove_member),
        )
        .route(
            "/todo.v1.TodoService/ListTodos",
            post(service::todo::list_todos),
        )
        .route(
            "/todo.v1.TodoService/CreateTodo",
            post(service::todo::create_todo),
        )
        .route(
            "/todo.v1.TodoService/UpdateTodo",
            post(service::todo::update_todo),
        )
        .route(
            "/todo.v1.TodoService/ToggleTodo",
            post(service::todo::toggle_todo),
        )
        .route(
            "/todo.v1.TodoService/DeleteTodo",
            post(service::todo::delete_todo),
        )
        // arat:module:api-rpc-routes
        .merge(domain_routes)
        .layer(middleware::from_fn_with_state(
            state.jwt_verifier.clone(),
            auth::require_user_token,
        ));

    Router::new()
        .route("/healthz", get(healthz))
        .merge(rpc_routes)
        .with_state(state)
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BODY_BYTES))
        .layer(TraceLayer::new_for_http().make_span_with(request_span))
}
