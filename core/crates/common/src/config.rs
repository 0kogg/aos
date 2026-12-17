use std::env;

/// Runtime configuration, sourced from environment variables.
///
/// Services only require the subset they consume: `ams-media` needs MinIO +
/// JWT (and optionally Postgres for metadata), `ams-mls` needs Postgres,
/// `ams-ws` and `ams-push` need all three backends.
#[derive(Debug, Clone)]
pub struct Config {
    pub database_url: Option<String>,
    pub redis_url: Option<String>,
    pub jwt_secret: String,
    pub jwt_issuer: String,
    pub bind_addr: String,
    pub minio_endpoint: Option<String>,
    pub minio_access_key: Option<String>,
    pub minio_secret_key: Option<String>,
    pub minio_bucket: Option<String>,
    pub minio_region: String,
    pub minio_scheme: String,
}

fn opt(key: &str) -> Option<String> {
    env::var(key).ok().filter(|v| !v.is_empty())
}

fn required(key: &str) -> anyhow::Result<String> {
    opt(key).ok_or_else(|| anyhow::anyhow!("missing required environment variable: {key}"))
}

impl Config {
    pub fn from_env() -> anyhow::Result<Self> {
        dotenvy::dotenv().ok();
        let jwt_secret = required("JWT_SECRET")?;
        if jwt_secret.len() < 32 {
            anyhow::bail!("JWT_SECRET must be at least 32 characters");
        }
        Ok(Self {
            database_url: opt("DATABASE_URL"),
            redis_url: opt("REDIS_URL"),
            jwt_secret,
            jwt_issuer: opt("JWT_ISSUER").unwrap_or_else(|| "aurora".to_string()),
            bind_addr: opt("BIND_ADDR").unwrap_or_else(|| "0.0.0.0:8082".to_string()),
            minio_endpoint: opt("MINIO_ENDPOINT"),
            minio_access_key: opt("MINIO_ACCESS_KEY"),
            minio_secret_key: opt("MINIO_SECRET_KEY"),
            minio_bucket: opt("MINIO_BUCKET"),
            minio_region: opt("MINIO_REGION").unwrap_or_else(|| "us-east-1".to_string()),
            minio_scheme: opt("MINIO_SCHEME").unwrap_or_else(|| "http".to_string()),
        })
    }

    pub fn require_database_url(&self) -> anyhow::Result<&str> {
        self.database_url
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("DATABASE_URL is not set"))
    }

    pub fn require_redis_url(&self) -> anyhow::Result<&str> {
        self.redis_url
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("REDIS_URL is not set"))
    }

    pub fn require_minio(&self) -> anyhow::Result<(&str, &str, &str, &str)> {
        let endpoint = self
            .minio_endpoint
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("MINIO_ENDPOINT is not set"))?;
        let access = self
            .minio_access_key
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("MINIO_ACCESS_KEY is not set"))?;
        let secret = self
            .minio_secret_key
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("MINIO_SECRET_KEY is not set"))?;
        let bucket = self
            .minio_bucket
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("MINIO_BUCKET is not set"))?;
        Ok((endpoint, access, secret, bucket))
    }
}
