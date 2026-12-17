pub mod auth;
pub mod config;
pub mod db;
pub mod error;
pub mod redis_client;
pub mod s3;
pub mod security;
pub mod telemetry;

pub use auth::{decode_token, Claims};
pub use config::Config;
pub use error::AppError;

/// Initialize tracing once per process.
pub fn init_tracing(service: &str) {
    use tracing_subscriber::{fmt, EnvFilter};
    let filter =
        EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info,sqlx=warn"));
    let _ = fmt().with_env_filter(filter).with_target(true).try_init();
    tracing::info!(service, "tracing initialized");
}
