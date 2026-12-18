mod extract;
mod json_ws;
mod models;
mod rest;
mod state;
mod ws;

use aura_common::{config::Config, db, init_tracing, redis_client};
use state::{run_subscriber, AppState, Hub};
use tokio::net::TcpListener;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    init_tracing("ams-ws");

    let config = Config::from_env()?;
    let db = db::connect_pg(config.require_database_url()?).await?;
    let redis_url = config.require_redis_url()?;
    let redis = redis_client::connect_redis(redis_url).await?;
    let redis_client = redis::Client::open(redis_url)?;

    let state = AppState {
        db,
        redis,
        redis_client,
        jwt_secret: config.jwt_secret.clone(),
        jwt_issuer: config.jwt_issuer.clone(),
        push_ingest_secret: std::env::var("PUSH_INGEST_SECRET").unwrap_or_default(),
        hub: Hub::new(),
    };

    tokio::spawn(run_subscriber(state.clone()));

    let app = aura_common::security::harden(rest::router().with_state(state));
    let listener = TcpListener::bind(&config.bind_addr).await?;
    tracing::info!(addr = %config.bind_addr, "ams-ws listening");

    axum::serve(listener, app).await?;
    Ok(())
}
