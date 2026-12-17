//! AMS MLS key directory + group membership service.
//!
//! The server is a *blind directory*: it stores public keys, group membership,
//! epoch counters, and per-device wrapped group keys. It never sees private
//! keys, plaintext, or unwrapped group keys. Group keys are wrapped client-side
//! for each member device; the server only relays the wrapped blobs.

use aura_common::auth::decode_token;
use aura_common::config::Config;
use aura_common::db;
use aura_common::error::AppError;
use aura_common::init_tracing;
use axum::extract::{FromRequestParts, Path, State};
use axum::http::header;
use axum::http::request::Parts;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::PgPool;

#[derive(Clone)]
struct AppState {
    db: PgPool,
    jwt_secret: String,
    jwt_issuer: String,
}

struct AuthUser {
    user_id: String,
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
        })
    }
}

async fn healthz() -> Json<Value> {
    Json(json!({ "ok": true, "service": "ams-mls" }))
}

async fn ensure_group_member(
    state: &AppState,
    group_id: &str,
    user_id: &str,
) -> Result<(), AppError> {
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM ams_mls_group_members WHERE group_id = $1 AND user_id = $2)",
    )
    .bind(group_id)
    .bind(user_id)
    .fetch_one(&state.db)
    .await?;
    if exists {
        Ok(())
    } else {
        Err(AppError::Forbidden)
    }
}

async fn ensure_group_creator(
    state: &AppState,
    group_id: &str,
    user_id: &str,
) -> Result<(), AppError> {
    let created_by: Option<String> =
        sqlx::query_scalar("SELECT created_by FROM ams_mls_groups WHERE id = $1")
            .bind(group_id)
            .fetch_optional(&state.db)
            .await?;
    match created_by.as_deref() {
        Some(owner) if owner == user_id => Ok(()),
        Some(_) => Err(AppError::Forbidden),
        None => Err(AppError::NotFound),
    }
}

fn validate_field(value: &str, field: &str, max_len: usize) -> Result<(), AppError> {
    if value.is_empty() || value.len() > max_len {
        return Err(AppError::BadRequest(format!(
            "{field} must be 1..={max_len} chars"
        )));
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
struct RegisterKeyBody {
    device_id: String,
    x25519_pub: String,
    ed25519_pub: Option<String>,
}

async fn register_key(
    State(state): State<AppState>,
    user: AuthUser,
    Json(body): Json<RegisterKeyBody>,
) -> Result<Json<Value>, AppError> {
    validate_field(&body.device_id, "device_id", 128)?;
    validate_field(&body.x25519_pub, "x25519_pub", 256)?;
    if let Some(ed) = &body.ed25519_pub {
        validate_field(ed, "ed25519_pub", 256)?;
    }
    sqlx::query(
        "INSERT INTO ams_mls_keys (user_id, device_id, x25519_pub, ed25519_pub)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, device_id)
         DO UPDATE SET x25519_pub = EXCLUDED.x25519_pub,
                       ed25519_pub = EXCLUDED.ed25519_pub,
                       created_at = now()",
    )
    .bind(&user.user_id)
    .bind(&body.device_id)
    .bind(&body.x25519_pub)
    .bind(&body.ed25519_pub)
    .execute(&state.db)
    .await?;
    Ok(Json(json!({ "ok": true })))
}

async fn list_keys(
    State(state): State<AppState>,
    _user: AuthUser,
    Path(user_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let rows: Vec<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT device_id, x25519_pub, ed25519_pub FROM ams_mls_keys WHERE user_id = $1 ORDER BY created_at ASC",
    )
    .bind(&user_id)
    .fetch_all(&state.db)
    .await?;
    let keys: Vec<Value> = rows
        .into_iter()
        .map(|(device_id, x25519_pub, ed25519_pub)| {
            json!({
                "device_id": device_id,
                "x25519_pub": x25519_pub,
                "ed25519_pub": ed25519_pub,
            })
        })
        .collect();
    Ok(Json(json!({ "user_id": user_id, "devices": keys })))
}

#[derive(Debug, Deserialize)]
struct Member {
    user_id: String,
    device_id: String,
}

#[derive(Debug, Deserialize)]
struct CreateGroupBody {
    id: Option<String>,
    members: Vec<Member>,
}

async fn create_group(
    State(state): State<AppState>,
    user: AuthUser,
    Json(body): Json<CreateGroupBody>,
) -> Result<Json<Value>, AppError> {
    if body.members.is_empty() {
        return Err(AppError::BadRequest("members must not be empty".into()));
    }
    if body.members.len() > 500 {
        return Err(AppError::BadRequest("at most 500 members per group".into()));
    }
    if !body.members.iter().any(|m| m.user_id == user.user_id) {
        return Err(AppError::BadRequest(
            "creator must be included in members".into(),
        ));
    }
    let group_id = body.id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    validate_field(&group_id, "id", 128)?;
    for member in &body.members {
        validate_field(&member.user_id, "user_id", 128)?;
        validate_field(&member.device_id, "device_id", 128)?;
    }

    let mut tx = state.db.begin().await?;
    let inserted = sqlx::query(
        "INSERT INTO ams_mls_groups (id, created_by, epoch) VALUES ($1, $2, 0)
         ON CONFLICT (id) DO NOTHING",
    )
    .bind(&group_id)
    .bind(&user.user_id)
    .execute(&mut *tx)
    .await?;
    if inserted.rows_affected() == 0 {
        return Err(AppError::Conflict("group id already exists".into()));
    }

    for member in &body.members {
        sqlx::query(
            "INSERT INTO ams_mls_group_members (group_id, user_id, device_id)
             VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        )
        .bind(&group_id)
        .bind(&member.user_id)
        .bind(&member.device_id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;

    Ok(Json(
        json!({ "id": group_id, "epoch": 0, "created_by": user.user_id }),
    ))
}

async fn get_group(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    ensure_group_member(&state, &id, &user.user_id).await?;

    let group: Option<(String, i64, chrono::DateTime<chrono::Utc>)> =
        sqlx::query_as("SELECT created_by, epoch, created_at FROM ams_mls_groups WHERE id = $1")
            .bind(&id)
            .fetch_optional(&state.db)
            .await?;
    let (created_by, epoch, created_at) = group.ok_or(AppError::NotFound)?;

    let members: Vec<(String, String, chrono::DateTime<chrono::Utc>)> = sqlx::query_as(
        "SELECT user_id, device_id, added_at FROM ams_mls_group_members
         WHERE group_id = $1 ORDER BY added_at ASC",
    )
    .bind(&id)
    .fetch_all(&state.db)
    .await?;

    let members: Vec<Value> = members
        .into_iter()
        .map(|(user_id, device_id, added_at)| {
            json!({
                "user_id": user_id,
                "device_id": device_id,
                "added_at_ms": added_at.timestamp_millis(),
            })
        })
        .collect();

    Ok(Json(json!({
        "id": id,
        "created_by": created_by,
        "epoch": epoch,
        "created_at_ms": created_at.timestamp_millis(),
        "members": members,
    })))
}

async fn bump_epoch(state: &AppState, group_id: &str) -> Result<i64, AppError> {
    let epoch: Option<i64> = sqlx::query_scalar(
        "UPDATE ams_mls_groups SET epoch = epoch + 1 WHERE id = $1 RETURNING epoch",
    )
    .bind(group_id)
    .fetch_optional(&state.db)
    .await?;
    epoch.ok_or(AppError::NotFound)
}

#[derive(Debug, Deserialize)]
struct StoreKeyBody {
    device_id: String,
    epoch: i64,
    wrapped_key: String,
}

async fn store_key(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Json(body): Json<StoreKeyBody>,
) -> Result<Json<Value>, AppError> {
    validate_field(&body.device_id, "device_id", 128)?;
    validate_field(&body.wrapped_key, "wrapped_key", 4096)?;

    // A member may only store the wrapped key for their own device.
    let current_epoch: Option<i64> =
        sqlx::query_scalar("SELECT epoch FROM ams_mls_groups WHERE id = $1")
            .bind(&id)
            .fetch_optional(&state.db)
            .await?;
    let current_epoch = current_epoch.ok_or(AppError::NotFound)?;
    if body.epoch != current_epoch {
        return Err(AppError::Conflict(format!(
            "epoch mismatch: group is at {current_epoch}"
        )));
    }

    let result = sqlx::query(
        "UPDATE ams_mls_group_members SET wrapped_key = $4
         WHERE group_id = $1 AND device_id = $2 AND user_id = $3",
    )
    .bind(&id)
    .bind(&body.device_id)
    .bind(&user.user_id)
    .bind(&body.wrapped_key)
    .execute(&state.db)
    .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound);
    }

    Ok(Json(json!({ "ok": true, "epoch": current_epoch })))
}

async fn get_key(
    State(state): State<AppState>,
    user: AuthUser,
    Path((id, device_id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    // Only the device's owner may fetch its wrapped key.
    let row: Option<(Option<String>, i64)> = sqlx::query_as(
        "SELECT m.wrapped_key, g.epoch
         FROM ams_mls_group_members m
         JOIN ams_mls_groups g ON g.id = m.group_id
         WHERE m.group_id = $1 AND m.device_id = $2 AND m.user_id = $3",
    )
    .bind(&id)
    .bind(&device_id)
    .bind(&user.user_id)
    .fetch_optional(&state.db)
    .await?;

    let (wrapped_key, epoch) = row.ok_or(AppError::NotFound)?;
    Ok(Json(json!({
        "group_id": id,
        "device_id": device_id,
        "epoch": epoch,
        "wrapped_key": wrapped_key,
    })))
}

#[derive(Debug, Deserialize)]
struct AddMemberBody {
    user_id: String,
    device_id: String,
}

async fn add_member(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Json(body): Json<AddMemberBody>,
) -> Result<Json<Value>, AppError> {
    ensure_group_creator(&state, &id, &user.user_id).await?;
    validate_field(&body.user_id, "user_id", 128)?;
    validate_field(&body.device_id, "device_id", 128)?;

    let inserted = sqlx::query(
        "INSERT INTO ams_mls_group_members (group_id, user_id, device_id)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    )
    .bind(&id)
    .bind(&body.user_id)
    .bind(&body.device_id)
    .execute(&state.db)
    .await?;

    if inserted.rows_affected() == 0 {
        let epoch: i64 = sqlx::query_scalar("SELECT epoch FROM ams_mls_groups WHERE id = $1")
            .bind(&id)
            .fetch_one(&state.db)
            .await?;
        return Ok(Json(
            json!({ "ok": true, "epoch": epoch, "unchanged": true }),
        ));
    }

    let epoch = bump_epoch(&state, &id).await?;
    Ok(Json(json!({ "ok": true, "epoch": epoch })))
}

async fn remove_member(
    State(state): State<AppState>,
    user: AuthUser,
    Path((id, device_id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    ensure_group_creator(&state, &id, &user.user_id).await?;

    let deleted =
        sqlx::query("DELETE FROM ams_mls_group_members WHERE group_id = $1 AND device_id = $2")
            .bind(&id)
            .bind(&device_id)
            .execute(&state.db)
            .await?;
    if deleted.rows_affected() == 0 {
        return Err(AppError::NotFound);
    }

    let epoch = bump_epoch(&state, &id).await?;
    Ok(Json(json!({ "ok": true, "epoch": epoch })))
}

async fn rotate(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    ensure_group_creator(&state, &id, &user.user_id).await?;
    let epoch = bump_epoch(&state, &id).await?;
    Ok(Json(json!({ "ok": true, "epoch": epoch })))
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    init_tracing("ams-mls");

    let config = Config::from_env()?;
    let db = db::connect_pg(config.require_database_url()?).await?;
    let state = AppState {
        db,
        jwt_secret: config.jwt_secret.clone(),
        jwt_issuer: config.jwt_issuer.clone(),
    };

    let app = aura_common::security::harden(
        Router::new()
            .route("/healthz", get(healthz))
            .route("/v1/mls/keys", post(register_key))
            .route("/v1/mls/keys/:user_id", get(list_keys))
            .route("/v1/mls/groups", post(create_group))
            .route("/v1/mls/groups/:id", get(get_group))
            .route("/v1/mls/groups/:id/keys", post(store_key))
            .route("/v1/mls/groups/:id/keys/:device_id", get(get_key))
            .route("/v1/mls/groups/:id/members", post(add_member))
            .route(
                "/v1/mls/groups/:id/members/:device_id",
                delete(remove_member),
            )
            .route("/v1/mls/groups/:id/rotate", post(rotate))
            .with_state(state),
    );

    let listener = tokio::net::TcpListener::bind(&config.bind_addr).await?;
    tracing::info!(addr = %config.bind_addr, "ams-mls listening");
    axum::serve(listener, app).await?;
    Ok(())
}
