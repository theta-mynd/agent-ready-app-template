//! Routes that another crate adds to the app. To the library, this test is one, like a domain crate.

use axum::body::{Body, Bytes};
use axum::extract::{Extension, State};
use axum::http::{header, Method, Request, StatusCode};
use axum::routing::post;
use axum::Json;
use serde_json::{json, Value};
use tower::ServiceExt;

use agent_ready_app_api::auth::{AuthenticatedUser, USER_TOKEN_HEADER};
use agent_ready_app_api::connect::{ConnectError, CONTENT_TYPE_JSON};
use agent_ready_app_api::{AppState, Domain};

use api_test_support::{logged, TestApp, TestUser};

const ORDERS: &str = "/orders.v1.OrderService/GetOrder";
const STOCK: &str = "/stock.v1.StockService/GetStock";

async fn caller(
    State(state): State<AppState>,
    Extension(AuthenticatedUser(claims)): Extension<AuthenticatedUser>,
    _body: Bytes,
) -> Result<Json<Value>, ConnectError> {
    sqlx::query("SELECT 1").execute(&state.pool).await?;
    Ok(Json(json!({ "userId": claims.sub })))
}

fn domain(path: &str) -> Domain {
    let mut domain = Domain::default();
    domain.routes = domain.routes.route(path, post(caller));
    domain
}

#[tokio::test]
async fn domain_routes_need_a_user_token() {
    let app = TestApp::with_domains(vec![domain(ORDERS), domain(STOCK)]).await;
    let user = TestUser::new("user-domain", "domain@example.com");

    for path in [ORDERS, STOCK] {
        let (status, body) = app.call_unauthenticated(path, json!({})).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{path}");
        assert_eq!(body["code"], "unauthenticated", "{path}");

        let (status, body) = app.call(path, &user, json!({})).await;
        assert_eq!(status, StatusCode::OK, "{path}");
        assert_eq!(body["userId"], "user-domain", "{path}");
    }
}

#[tokio::test]
async fn domain_routes_have_the_body_limit_of_the_app() {
    let app = TestApp::with_domains(vec![domain(ORDERS)]).await;
    let user = TestUser::new("user-domain", "domain@example.com");

    for (bytes, expected) in [
        (1024 * 1024, StatusCode::OK),
        (1024 * 1024 + 1, StatusCode::PAYLOAD_TOO_LARGE),
    ] {
        let request = Request::builder()
            .method(Method::POST)
            .uri(ORDERS)
            .header(header::CONTENT_TYPE, CONTENT_TYPE_JSON)
            .header(USER_TOKEN_HEADER, app.mint_token(&user))
            .body(Body::from(vec![b' '; bytes]))
            .unwrap();
        let response = app.router.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), expected, "{bytes} bytes");
    }
}

#[tokio::test]
async fn domain_routes_log_the_request_and_its_caller() {
    let app = TestApp::with_domains(vec![domain(ORDERS)]).await;
    let user = TestUser::new("user-domain", "domain@example.com");
    app.pool.close().await;

    let ((status, body), log) = logged(app.call(ORDERS, &user, json!({}))).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body["code"], "unavailable");
    assert!(
        log.contains(ORDERS) && log.contains("user-domain"),
        "expected request context in the log, got: {log}"
    );
}
