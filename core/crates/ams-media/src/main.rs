mod processor;

use std::sync::Arc;

use aura_common::auth::decode_token;
use aura_common::config::Config;
use aura_common::error::AppError;
use aura_common::s3::S3Client;
use aura_common::security::harden;
use aura_common::{db, init_tracing};

const FREE_IMAGE_LIMIT: i64 = 150;
const GOLD_IMAGE_LIMIT: i64 = 300;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, FromRequestParts, State};
use axum::http::header;
use axum::http::request::Parts;
use axum::http::HeaderMap;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use sqlx::PgPool;
use uuid::Uuid;

#[derive(Clone)]
struct AppState {
    s3: Arc<S3Client>,
    /// Optional: when set, uploads are membership-checked and recorded in
    /// `ams_media`. Without it the service runs statelessly (local dev).
    db: Option<PgPool>,
    jwt_secret: String,
    jwt_issuer: String,
}

struct AuthUser {
    user_id: String,
    tier: String,
}

#[axum::async_trait]
impl FromRequestParts<AppState> for AuthUser {
    type Rejection = AppError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let value = parts
            .headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .ok_or(AppError::Unauthorized)?;
        let token = value
            .strip_prefix("Bearer ")
            .ok_or(AppError::Unauthorized)?;
        let claims = decode_token(token, &state.jwt_secret, &state.jwt_issuer)?;
        Ok(Self {
            user_id: claims.sub,
            tier: claims.tier,
        })
    }
}

async fn healthz() -> Json<Value> {
    Json(json!({ "ok": true, "service": "ams-media" }))
}

async fn process_upload(
    State(state): State<AppState>,
    user: AuthUser,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, AppError> {
    if body.is_empty() {
        return Err(AppError::BadRequest("empty body".into()));
    }

    // Image counts, not bytes, are the per-user allowance. Gold doubles it.
    if let Some(db) = state.db.as_ref() {
        let limit = if user.tier == "gold" {
            GOLD_IMAGE_LIMIT
        } else {
            FREE_IMAGE_LIMIT
        };
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM ams_media WHERE owner_id = $1")
            .bind(&user.user_id)
            .fetch_one(db)
            .await?;
        if count >= limit {
            return Err(AppError::Conflict(format!(
                "image limit reached: {count}/{limit} (tier {})",
                user.tier
            )));
        }
    }

    let conv_header = headers
        .get("x-conv-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let conv_safe: String = conv_header
        .unwrap_or("misc")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    let conv_safe = if conv_safe.is_empty() {
        "misc".to_string()
    } else {
        conv_safe
    };

    if let (Some(conv_id), Some(db)) = (conv_header, state.db.as_ref()) {
        let is_member: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM ams_conversation_members
                           WHERE conversation_id = $1 AND user_id = $2)",
        )
        .bind(conv_id)
        .bind(&user.user_id)
        .fetch_one(db)
        .await?;
        if !is_member {
            return Err(AppError::Forbidden);
        }
    }

    let variants = processor::process(&body)
        .map_err(|e| AppError::BadRequest(format!("invalid image: {e}")))?;

    let media_id = Uuid::new_v4().to_string();
    let base_key = format!("media/{conv_safe}/{media_id}");
    let thumb_key = format!("{base_key}/thumb.webp");
    let preview_key = format!("{base_key}/preview.webp");
    let full_key = format!("{base_key}/full.webp");

    state
        .s3
        .put_object(&thumb_key, variants.thumb.clone(), "image/webp")
        .await
        .map_err(AppError::internal)?;
    state
        .s3
        .put_object(&preview_key, variants.preview.clone(), "image/webp")
        .await
        .map_err(AppError::internal)?;
    state
        .s3
        .put_object(&full_key, variants.full.clone(), "image/webp")
        .await
        .map_err(AppError::internal)?;

    if let Some(db) = state.db.as_ref() {
        sqlx::query(
            "INSERT INTO ams_media
                (id, owner_id, conversation_id, bucket, object_key, thumb_key, preview_key,
                 mime, width, height, size_bytes)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
        )
        .bind(&media_id)
        .bind(&user.user_id)
        .bind(conv_header)
        .bind(state.s3.bucket())
        .bind(&full_key)
        .bind(&thumb_key)
        .bind(&preview_key)
        .bind("image/webp")
        .bind(variants.width as i32)
        .bind(variants.height as i32)
        .bind(variants.full.len() as i64)
        .execute(db)
        .await
        .map_err(AppError::internal)?;
    }

    Ok(Json(json!({
        "id": media_id,
        "owner_id": user.user_id,
        "bucket": state.s3.bucket(),
        "width": variants.width,
        "height": variants.height,
        "mime": "image/webp",
        "variants": {
            "thumb": { "key": thumb_key, "bytes": variants.thumb.len() },
            "preview": { "key": preview_key, "bytes": variants.preview.len() },
            "full": { "key": full_key, "bytes": variants.full.len() },
        }
    })))
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    init_tracing("ams-media");

    let config = Config::from_env()?;
    let (endpoint, access, secret, bucket) = config.require_minio()?;
    let db = match config.database_url.as_deref() {
        Some(url) => Some(db::connect_pg(url).await?),
        None => {
            tracing::warn!("DATABASE_URL not set; media metadata will not be persisted");
            None
        }
    };
    let s3 = S3Client::new(
        endpoint,
        config.minio_scheme.clone(),
        access,
        secret,
        config.minio_region.clone(),
        bucket,
    );
    if let Err(e) = s3.ensure_bucket().await {
        tracing::warn!(error = %e, "ensure_bucket failed (bucket may already exist)");
    }

    let state = AppState {
        s3: Arc::new(s3),
        db,
        jwt_secret: config.jwt_secret.clone(),
        jwt_issuer: config.jwt_issuer.clone(),
    };

    let app = harden(
        Router::new()
            .route("/healthz", get(healthz))
            .route("/v1/ams/media/process", post(process_upload))
            .layer(DefaultBodyLimit::max(20 * 1024 * 1024))
            .with_state(state),
    );

    let listener = tokio::net::TcpListener::bind(&config.bind_addr).await?;
    tracing::info!(addr = %config.bind_addr, "ams-media listening");
    axum::serve(listener, app).await?;
    Ok(())
}
