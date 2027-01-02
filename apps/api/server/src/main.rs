use std::env;
use std::net::SocketAddr;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use sqlx::migrate::Migrator;
use sqlx::postgres::PgPoolOptions;
use tokio::net::TcpListener;
use tracing_subscriber::EnvFilter;

use agent_ready_app_api::auth::JwtVerifier;
use agent_ready_app_api::cli::{parse_cli_args, CliMode, CreateTenantArgs};
use agent_ready_app_api::config::AppConfig;
use agent_ready_app_api::{build_router, db, env_file, AppState, Domain, SERVICE_NAME};

/// SQL migrations embedded at compile time from `apps/api/migrations/`.
static MIGRATOR: Migrator = sqlx::migrate!("../migrations");

/// What the domain crates add to the app, one entry for each crate (README.md, "Domain crates").
#[rustfmt::skip] // Keeps one crate per line, so that branches that each add a crate merge easily.
fn domains() -> Vec<Domain> {
    vec![
    ]
}

fn init_tracing() {
    let filter = env_file::env_or_dotenv("RUST_LOG")
        .filter(|raw| !raw.trim().is_empty())
        .and_then(|raw| EnvFilter::try_new(raw).ok())
        .unwrap_or_else(|| EnvFilter::new("info"));
    tracing_subscriber::fmt()
        .json()
        .with_env_filter(filter)
        .with_current_span(false)
        .flatten_event(true)
        .init();
}

#[tokio::main]
async fn main() -> ExitCode {
    init_tracing();

    let mode = match parse_cli_args(env::args().skip(1)) {
        Ok(mode) => mode,
        Err(message) => {
            tracing::error!(error = %message, "invalid CLI arguments");
            return ExitCode::FAILURE;
        }
    };

    match mode {
        CliMode::MigrateOnly => match run_migrate_only().await {
            Ok(()) => ExitCode::SUCCESS,
            Err(err) => {
                tracing::error!(error = %err, "database migration failed");
                ExitCode::FAILURE
            }
        },
        CliMode::CreateTenant(args) => match run_create_tenant(args).await {
            Ok(()) => ExitCode::SUCCESS,
            Err(err) => {
                tracing::error!(error = %err, "failed to create organization tenant");
                ExitCode::FAILURE
            }
        },
        CliMode::Serve => match run_server().await {
            Ok(()) => ExitCode::SUCCESS,
            Err(err) => {
                tracing::error!(error = %err, "api server terminated with error");
                ExitCode::FAILURE
            }
        },
    }
}

async fn run_migrate_only() -> Result<(), Box<dyn std::error::Error>> {
    let database_url = AppConfig::database_url_from_env()?;
    tracing::info!(
        service = SERVICE_NAME,
        "connecting to PostgreSQL for migrations"
    );

    let pool = PgPoolOptions::new()
        .max_connections(5)
        .acquire_timeout(Duration::from_secs(30))
        .connect(&database_url)
        .await?;

    MIGRATOR.run(&pool).await?;
    pool.close().await;

    tracing::info!(
        service = SERVICE_NAME,
        "database migrations completed successfully"
    );
    Ok(())
}

async fn run_create_tenant(args: CreateTenantArgs) -> Result<(), Box<dyn std::error::Error>> {
    let database_url = AppConfig::database_url_from_env()?;
    tracing::info!(
        service = SERVICE_NAME,
        "connecting to PostgreSQL to create organization tenant"
    );

    let pool = PgPoolOptions::new()
        .max_connections(2)
        .acquire_timeout(Duration::from_secs(30))
        .connect(&database_url)
        .await?;

    let created =
        db::create_organization_tenant(&pool, &args.name, &args.owner_email, args.slug.as_deref())
            .await?;
    pool.close().await;

    tracing::info!(
        service = SERVICE_NAME,
        tenant_id = %created.id,
        name = %created.name,
        slug = %created.slug,
        owner_email = %created.owner_email,
        invitation_id = %created.invitation_id,
        "created organization tenant with pending owner invitation"
    );
    Ok(())
}

async fn run_server() -> Result<(), Box<dyn std::error::Error>> {
    let config = AppConfig::from_env()?;

    let pool = PgPoolOptions::new()
        .max_connections(config.database_max_connections)
        .acquire_timeout(db::ACQUIRE_TIMEOUT)
        .connect(&config.database_url)
        .await?;

    let domains = domains();

    // arat:module:api-server-setup

    let state = AppState {
        pool,
        jwt_verifier: Arc::new(JwtVerifier::new(&config.internal_api_jwt_secret)?),
        auto_create_personal_tenant: config.auto_create_personal_tenant,
        // arat:module:api-state-init
    };

    // arat:module:api-background-tasks

    let app = build_router(state, domains);
    let addr = SocketAddr::from(([0, 0, 0, 0], config.port));
    let listener = TcpListener::bind(addr).await?;

    tracing::info!(
        service = SERVICE_NAME,
        %addr,
        "listening for Connect RPC requests"
    );

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;

    tracing::info!(service = SERVICE_NAME, "graceful shutdown complete");
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                let _ = signal.recv().await;
            }
            Err(err) => {
                tracing::warn!(error = %err, "failed to install SIGTERM handler");
                std::future::pending::<()>().await;
            }
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}
