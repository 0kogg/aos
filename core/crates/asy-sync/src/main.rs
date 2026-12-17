//! Aurora Sync Service (ASY) — zero-knowledge encrypted sync and backup.
//!
//! The server stores only opaque client-encrypted records (small items in
//! Postgres) and opaque content-addressed blobs (MinIO). It never sees
//! plaintext or encryption keys.

use std::sync::Arc;

use aura_common::auth::decode_token;
use aura_common::config::Config;
use aura_common::db;
use aura_common::error::AppError;
use aura_common::init_tracing;
use aura_common::s3::S3Client;
use aura_common::security::harden;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, FromRequestParts, Path, Query, State};
use axum::http::header;
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use base64::Engine as _;
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{FromRow, PgPool};

const MAX_BATCH_ITEMS: usize = 100;
const DEFAULT_CHANGE_LIMIT: i64 = 200;
const MAX_CHANGE_LIMIT: i64 = 1000;
const MAX_COLLECTION_LEN: usize = 64;
const MAX_ITEM_ID_LEN: usize = 128;
const DEFAULT_QUOTA_BYTES: u64 = 5 * 1024 * 1024 * 1024;
const DEFAULT_MAX_ITEM_BYTES: u64 = 256 * 1024;
const DEFAULT_MAX_BLOB_BYTES: u64 = 50 * 1024 * 1024;
const DEFAULT_MAX_ITEMS: u64 = 100_000;
const DEFAULT_MAX_BLOBS: u64 = 100_000;
const DEFAULT_MAX_BATCH_BYTES: u64 = 8 * 1024 * 1024;
const DEFAULT_MAX_CHANGE_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Clone)]
struct AppState {
    db: PgPool,
    s3: Arc<S3Client>,
    jwt_secret: String,
    jwt_issuer: String,
    quota_bytes: i64,
    max_item_bytes: usize,
    max_blob_bytes: usize,
    max_items: i64,
    max_blobs: i64,
    max_batch_bytes: usize,
    max_change_bytes: usize,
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

fn env_u64(key: &str, default: u64) -> u64 {
    std::env::var(key)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|v| *v > 0)
        .unwrap_or(default)
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

fn blob_key(user_id: &str, blob_id: &str) -> String {
    format!("sync/{user_id}/{blob_id}")
}

fn validate_collection(value: &str) -> Result<(), AppError> {
    if value.is_empty() || value.len() > MAX_COLLECTION_LEN {
        return Err(AppError::BadRequest(format!(
            "collection must be 1..={MAX_COLLECTION_LEN} chars"
        )));
    }
    if !value
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
    {
        return Err(AppError::BadRequest(
            "collection may only contain lowercase letters, digits, '_' and '-'".into(),
        ));
    }
    Ok(())
}

fn validate_item_id(value: &str) -> Result<(), AppError> {
    if value.is_empty() || value.len() > MAX_ITEM_ID_LEN {
        return Err(AppError::BadRequest(format!(
            "item_id must be 1..={MAX_ITEM_ID_LEN} chars"
        )));
    }
    if !value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
    {
        return Err(AppError::BadRequest(
            "item_id may only contain letters, digits, '.', '_', ':' and '-'".into(),
        ));
    }
    Ok(())
}

fn is_valid_blob_id(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

fn decode_ciphertext(encoded: &str, max_bytes: usize) -> Result<Vec<u8>, AppError> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded.as_bytes())
        .map_err(|_| AppError::BadRequest("ciphertext must be valid base64".into()))?;
    if bytes.len() > max_bytes {
        return Err(AppError::BadRequest(format!(
            "ciphertext exceeds {max_bytes} decoded bytes"
        )));
    }
    Ok(bytes)
}

async fn storage_usage(conn: &mut sqlx::PgConnection, user_id: &str) -> Result<i64, AppError> {
    let item_bytes: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM asy_items
         WHERE user_id = $1 AND NOT deleted",
    )
    .bind(user_id)
    .fetch_one(&mut *conn)
    .await?;
    let blob_bytes: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM asy_blobs WHERE owner_id = $1",
    )
    .bind(user_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(item_bytes + blob_bytes)
}

async fn healthz() -> Json<Value> {
    Json(json!({ "ok": true, "service": "asy-sync" }))
}

async fn status(State(state): State<AppState>, user: AuthUser) -> Result<Json<Value>, AppError> {
    let live: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM asy_items WHERE user_id = $1 AND NOT deleted")
            .bind(&user.user_id)
            .fetch_one(&state.db)
            .await?;
    let tombstones: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM asy_items WHERE user_id = $1 AND deleted")
            .bind(&user.user_id)
            .fetch_one(&state.db)
            .await?;
    let blob_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM asy_blobs WHERE owner_id = $1")
        .bind(&user.user_id)
        .fetch_one(&state.db)
        .await?;
    let item_bytes: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM asy_items
         WHERE user_id = $1 AND NOT deleted",
    )
    .bind(&user.user_id)
    .fetch_one(&state.db)
    .await?;
    let blob_bytes: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM asy_blobs WHERE owner_id = $1",
    )
    .bind(&user.user_id)
    .fetch_one(&state.db)
    .await?;

    Ok(Json(json!({
        "user_id": user.user_id,
        "quota_bytes": state.quota_bytes,
        "storage_bytes": item_bytes + blob_bytes,
        "items": { "live": live, "tombstones": tombstones },
        "blobs": { "count": blob_count, "bytes": blob_bytes },
    })))
}

#[derive(Debug, Deserialize)]
struct ChangesQuery {
    since: Option<i64>,
    limit: Option<i64>,
    collection: Option<String>,
}

#[derive(FromRow)]
struct ItemRow {
    seq: i64,
    collection: String,
    item_id: String,
    revision: i64,
    deleted: bool,
    ciphertext: Option<Vec<u8>>,
    size_bytes: i64,
    updated_at: DateTime<Utc>,
}

async fn get_changes(
    State(state): State<AppState>,
    user: AuthUser,
    Query(query): Query<ChangesQuery>,
) -> Result<Json<Value>, AppError> {
    let since = query.since.unwrap_or(0);
    if since < 0 {
        return Err(AppError::BadRequest("since must be >= 0".into()));
    }
    let limit = query.limit.unwrap_or(DEFAULT_CHANGE_LIMIT);
    if !(1..=MAX_CHANGE_LIMIT).contains(&limit) {
        return Err(AppError::BadRequest(format!(
            "limit must be 1..={MAX_CHANGE_LIMIT}"
        )));
    }
    if let Some(collection) = &query.collection {
        validate_collection(collection)?;
    }

    let fetch_limit = limit + 1;
    let mut rows: Vec<ItemRow> = match &query.collection {
        Some(collection) => {
            sqlx::query_as::<_, ItemRow>(
                "SELECT seq, collection, item_id, revision, deleted, ciphertext,
                        size_bytes, updated_at
                 FROM asy_items
                 WHERE user_id = $1 AND seq > $2 AND collection = $3
                 ORDER BY seq ASC LIMIT $4",
            )
            .bind(&user.user_id)
            .bind(since)
            .bind(collection)
            .bind(fetch_limit)
            .fetch_all(&state.db)
            .await?
        }
        None => {
            sqlx::query_as::<_, ItemRow>(
                "SELECT seq, collection, item_id, revision, deleted, ciphertext,
                        size_bytes, updated_at
                 FROM asy_items
                 WHERE user_id = $1 AND seq > $2
                 ORDER BY seq ASC LIMIT $3",
            )
            .bind(&user.user_id)
            .bind(since)
            .bind(fetch_limit)
            .fetch_all(&state.db)
            .await?
        }
    };

    let mut has_more = rows.len() as i64 > limit;
    if rows.len() as i64 > limit {
        rows.truncate(limit as usize);
    }

    // Cap the page by ciphertext bytes so a large `limit` cannot make the
    // service build a multi-hundred-megabyte response in memory. At least one
    // record is always returned so clients can make progress.
    let mut total_bytes = 0usize;
    let mut included = 0usize;
    for row in &rows {
        let row_bytes = row.ciphertext.as_ref().map_or(0, Vec::len) + 256;
        if included > 0 && total_bytes + row_bytes > state.max_change_bytes {
            has_more = true;
            break;
        }
        total_bytes += row_bytes;
        included += 1;
    }
    rows.truncate(included);

    let next_cursor = rows.last().map(|row| row.seq).unwrap_or(since);
    let changes: Vec<Value> = rows
        .into_iter()
        .map(|row| {
            json!({
                "seq": row.seq,
                "collection": row.collection,
                "item_id": row.item_id,
                "revision": row.revision,
                "deleted": row.deleted,
                "ciphertext": row.ciphertext.map(|bytes| {
                    base64::engine::general_purpose::STANDARD.encode(bytes)
                }),
                "size_bytes": row.size_bytes,
                "updated_at": row.updated_at,
            })
        })
        .collect();

    Ok(Json(json!({
        "changes": changes,
        "next_cursor": next_cursor,
        "has_more": has_more,
    })))
}

#[derive(Debug, Deserialize)]
struct PushItemsBody {
    items: Vec<PushItem>,
}

#[derive(Debug, Deserialize)]
struct PushItem {
    collection: String,
    item_id: String,
    revision: i64,
    #[serde(default)]
    deleted: bool,
    #[serde(default)]
    ciphertext: Option<String>,
}

struct ValidatedItem {
    collection: String,
    item_id: String,
    revision: i64,
    deleted: bool,
    ciphertext: Option<Vec<u8>>,
    size_bytes: i64,
}

fn validate_item(raw: PushItem, max_item_bytes: usize) -> Result<ValidatedItem, AppError> {
    validate_collection(&raw.collection)?;
    validate_item_id(&raw.item_id)?;
    if raw.revision < 0 {
        return Err(AppError::BadRequest("revision must be >= 0".into()));
    }
    let (deleted, ciphertext, size_bytes) = if raw.deleted {
        (true, None, 0i64)
    } else {
        let encoded = raw.ciphertext.as_deref().ok_or_else(|| {
            AppError::BadRequest("ciphertext is required unless deleted is true".into())
        })?;
        let decoded = decode_ciphertext(encoded, max_item_bytes)?;
        if decoded.is_empty() {
            return Err(AppError::BadRequest("ciphertext must not be empty".into()));
        }
        let size = decoded.len() as i64;
        (false, Some(decoded), size)
    };
    Ok(ValidatedItem {
        collection: raw.collection,
        item_id: raw.item_id,
        revision: raw.revision,
        deleted,
        ciphertext,
        size_bytes,
    })
}

async fn push_items(
    State(state): State<AppState>,
    user: AuthUser,
    Json(body): Json<PushItemsBody>,
) -> Result<Json<Value>, AppError> {
    if body.items.is_empty() || body.items.len() > MAX_BATCH_ITEMS {
        return Err(AppError::BadRequest(format!(
            "items must contain 1..={MAX_BATCH_ITEMS} entries"
        )));
    }
    let items = body
        .items
        .into_iter()
        .map(|item| validate_item(item, state.max_item_bytes))
        .collect::<Result<Vec<_>, _>>()?;
    let batch_bytes: usize = items
        .iter()
        .map(|item| item.ciphertext.as_ref().map_or(0, Vec::len))
        .sum();
    if batch_bytes > state.max_batch_bytes {
        return Err(AppError::BadRequest(format!(
            "batch ciphertext exceeds {} bytes",
            state.max_batch_bytes
        )));
    }

    let mut tx = state.db.begin().await?;
    // Serialize quota accounting per user so concurrent pushes cannot race.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(&user.user_id)
        .execute(&mut *tx)
        .await?;

    let mut results = Vec::with_capacity(items.len());
    let mut applied = 0usize;
    let mut stale = 0usize;
    let mut cursor = 0i64;

    for item in items {
        let inserted: Option<(i64,)> = sqlx::query_as(
            "INSERT INTO asy_items
                (user_id, collection, item_id, revision, deleted, ciphertext, size_bytes)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (user_id, collection, item_id) DO UPDATE
             SET revision = EXCLUDED.revision,
                 deleted = EXCLUDED.deleted,
                 ciphertext = EXCLUDED.ciphertext,
                 size_bytes = EXCLUDED.size_bytes,
                 seq = nextval('asy_change_seq'),
                 updated_at = now()
             WHERE EXCLUDED.revision > asy_items.revision
             RETURNING seq",
        )
        .bind(&user.user_id)
        .bind(&item.collection)
        .bind(&item.item_id)
        .bind(item.revision)
        .bind(item.deleted)
        .bind(item.ciphertext.as_deref())
        .bind(item.size_bytes)
        .fetch_optional(&mut *tx)
        .await?;

        if let Some((seq,)) = inserted {
            applied += 1;
            cursor = cursor.max(seq);
            results.push(json!({
                "collection": item.collection,
                "item_id": item.item_id,
                "status": "applied",
                "revision": item.revision,
                "seq": seq,
            }));
        } else {
            stale += 1;
            let current_revision: Option<i64> = sqlx::query_scalar(
                "SELECT revision FROM asy_items
                 WHERE user_id = $1 AND collection = $2 AND item_id = $3",
            )
            .bind(&user.user_id)
            .bind(&item.collection)
            .bind(&item.item_id)
            .fetch_optional(&mut *tx)
            .await?;
            results.push(json!({
                "collection": item.collection,
                "item_id": item.item_id,
                "status": "stale",
                "current_revision": current_revision,
            }));
        }
    }

    let item_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM asy_items WHERE user_id = $1")
        .bind(&user.user_id)
        .fetch_one(&mut *tx)
        .await?;
    if item_count > state.max_items {
        tx.rollback().await?;
        return Err(AppError::BadRequest("item count limit exceeded".into()));
    }

    let usage = storage_usage(&mut tx, &user.user_id).await?;
    if usage > state.quota_bytes {
        tx.rollback().await?;
        return Err(AppError::BadRequest("storage quota exceeded".into()));
    }
    tx.commit().await?;

    Ok(Json(json!({
        "results": results,
        "applied": applied,
        "stale": stale,
        "cursor": cursor,
    })))
}

async fn put_blob(
    State(state): State<AppState>,
    user: AuthUser,
    Path(blob_id): Path<String>,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>), AppError> {
    if !is_valid_blob_id(&blob_id) {
        return Err(AppError::BadRequest(
            "blob_id must be 64 lowercase hex chars (sha256 of ciphertext)".into(),
        ));
    }
    if body.is_empty() {
        return Err(AppError::BadRequest("empty body".into()));
    }
    if body.len() > state.max_blob_bytes {
        return Err(AppError::BadRequest(format!(
            "blob exceeds {} bytes",
            state.max_blob_bytes
        )));
    }
    if sha256_hex(&body) != blob_id {
        return Err(AppError::BadRequest(
            "blob_id does not match sha256 of body".into(),
        ));
    }

    let size = body.len() as i64;
    let key = blob_key(&user.user_id, &blob_id);

    // Reserve the metadata row under a per-user advisory lock so concurrent
    // uploads cannot race past the quota or blob-count limit.
    let mut tx = state.db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(&user.user_id)
        .execute(&mut *tx)
        .await?;
    let existing: Option<i64> =
        sqlx::query_scalar("SELECT size_bytes FROM asy_blobs WHERE owner_id = $1 AND blob_id = $2")
            .bind(&user.user_id)
            .bind(&blob_id)
            .fetch_optional(&mut *tx)
            .await?;
    if let Some(existing_size) = existing {
        tx.commit().await?;
        return Ok((
            StatusCode::OK,
            Json(json!({ "id": blob_id, "size_bytes": existing_size, "existed": true })),
        ));
    }

    let used = storage_usage(&mut tx, &user.user_id).await?;
    if used.saturating_add(size) > state.quota_bytes {
        tx.rollback().await?;
        return Err(AppError::BadRequest("storage quota exceeded".into()));
    }
    let blob_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM asy_blobs WHERE owner_id = $1")
        .bind(&user.user_id)
        .fetch_one(&mut *tx)
        .await?;
    if blob_count >= state.max_blobs {
        tx.rollback().await?;
        return Err(AppError::BadRequest("blob count limit exceeded".into()));
    }
    sqlx::query("INSERT INTO asy_blobs (owner_id, blob_id, size_bytes) VALUES ($1, $2, $3)")
        .bind(&user.user_id)
        .bind(&blob_id)
        .bind(size)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    if let Err(e) = state
        .s3
        .put_object(&key, body.to_vec(), "application/octet-stream")
        .await
    {
        // Roll back the reservation if the object store rejected the write.
        let _ = sqlx::query("DELETE FROM asy_blobs WHERE owner_id = $1 AND blob_id = $2")
            .bind(&user.user_id)
            .bind(&blob_id)
            .execute(&state.db)
            .await;
        return Err(AppError::internal(e));
    }

    Ok((
        StatusCode::CREATED,
        Json(json!({ "id": blob_id, "size_bytes": size, "existed": false })),
    ))
}

async fn get_blob(
    State(state): State<AppState>,
    user: AuthUser,
    Path(blob_id): Path<String>,
) -> Result<(HeaderMap, Vec<u8>), AppError> {
    if !is_valid_blob_id(&blob_id) {
        return Err(AppError::BadRequest("invalid blob_id".into()));
    }
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM asy_blobs WHERE owner_id = $1 AND blob_id = $2)",
    )
    .bind(&user.user_id)
    .bind(&blob_id)
    .fetch_one(&state.db)
    .await?;
    if !exists {
        return Err(AppError::NotFound);
    }
    let key = blob_key(&user.user_id, &blob_id);
    let bytes = state
        .s3
        .get_object(&key)
        .await
        .map_err(AppError::internal)?
        .ok_or(AppError::NotFound)?;

    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    headers.insert(
        "x-content-sha256",
        HeaderValue::from_str(&blob_id).map_err(AppError::internal)?,
    );
    Ok((headers, bytes))
}

async fn delete_blob(
    State(state): State<AppState>,
    user: AuthUser,
    Path(blob_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    if !is_valid_blob_id(&blob_id) {
        return Err(AppError::BadRequest("invalid blob_id".into()));
    }
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM asy_blobs WHERE owner_id = $1 AND blob_id = $2)",
    )
    .bind(&user.user_id)
    .bind(&blob_id)
    .fetch_one(&state.db)
    .await?;
    if !exists {
        return Ok(Json(json!({ "id": blob_id, "deleted": false })));
    }
    let key = blob_key(&user.user_id, &blob_id);
    state
        .s3
        .delete_object(&key)
        .await
        .map_err(AppError::internal)?;
    sqlx::query("DELETE FROM asy_blobs WHERE owner_id = $1 AND blob_id = $2")
        .bind(&user.user_id)
        .bind(&blob_id)
        .execute(&state.db)
        .await?;
    Ok(Json(json!({ "id": blob_id, "deleted": true })))
}

#[derive(FromRow)]
struct BlobRow {
    blob_id: String,
    size_bytes: i64,
    created_at: DateTime<Utc>,
}

async fn list_blobs(
    State(state): State<AppState>,
    user: AuthUser,
) -> Result<Json<Value>, AppError> {
    let rows: Vec<BlobRow> = sqlx::query_as(
        "SELECT blob_id, size_bytes, created_at FROM asy_blobs
         WHERE owner_id = $1 ORDER BY created_at ASC",
    )
    .bind(&user.user_id)
    .fetch_all(&state.db)
    .await?;
    let blobs: Vec<Value> = rows
        .into_iter()
        .map(|row| {
            json!({
                "id": row.blob_id,
                "size_bytes": row.size_bytes,
                "created_at": row.created_at,
            })
        })
        .collect();
    Ok(Json(json!({ "blobs": blobs })))
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    init_tracing("asy-sync");

    let config = Config::from_env()?;
    let database_url = config.require_database_url()?;
    let (endpoint, access, secret, bucket) = config.require_minio()?;
    let db = db::connect_pg(database_url).await?;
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

    let quota_bytes = env_u64("ASY_QUOTA_BYTES", DEFAULT_QUOTA_BYTES).min(i64::MAX as u64) as i64;
    let max_item_bytes = env_u64("ASY_MAX_ITEM_BYTES", DEFAULT_MAX_ITEM_BYTES) as usize;
    let max_blob_bytes = env_u64("ASY_MAX_BLOB_BYTES", DEFAULT_MAX_BLOB_BYTES) as usize;
    let max_items = env_u64("ASY_MAX_ITEMS", DEFAULT_MAX_ITEMS).min(i64::MAX as u64) as i64;
    let max_blobs = env_u64("ASY_MAX_BLOBS", DEFAULT_MAX_BLOBS).min(i64::MAX as u64) as i64;
    let max_batch_bytes = env_u64("ASY_MAX_BATCH_BYTES", DEFAULT_MAX_BATCH_BYTES) as usize;
    let max_change_bytes = env_u64("ASY_MAX_CHANGE_BYTES", DEFAULT_MAX_CHANGE_BYTES) as usize;

    let state = AppState {
        db,
        s3: Arc::new(s3),
        jwt_secret: config.jwt_secret.clone(),
        jwt_issuer: config.jwt_issuer.clone(),
        quota_bytes,
        max_item_bytes,
        max_blob_bytes,
        max_items,
        max_blobs,
        max_batch_bytes,
        max_change_bytes,
    };

    let batch_body = max_item_bytes
        .saturating_mul(MAX_BATCH_ITEMS)
        .max(max_batch_bytes)
        .saturating_mul(4)
        .div_ceil(3)
        .saturating_add(64 * 1024);
    let body_limit = max_blob_bytes.max(batch_body);

    let app = harden(
        Router::new()
            .route("/healthz", get(healthz))
            .route("/v1/asy/status", get(status))
            .route("/v1/asy/changes", get(get_changes))
            .route("/v1/asy/items", post(push_items))
            .route("/v1/asy/blobs", get(list_blobs))
            .route(
                "/v1/asy/blobs/:blob_id",
                put(put_blob).get(get_blob).delete(delete_blob),
            )
            .layer(DefaultBodyLimit::max(body_limit))
            .with_state(state),
    );

    let listener = tokio::net::TcpListener::bind(&config.bind_addr).await?;
    tracing::info!(addr = %config.bind_addr, "asy-sync listening");
    axum::serve(listener, app).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_collection_and_item_id() {
        assert!(validate_collection("photos").is_ok());
        assert!(validate_collection("call-log_2").is_ok());
        assert!(validate_collection("").is_err());
        assert!(validate_collection("Photos").is_err());
        assert!(validate_collection("a/b").is_err());
        assert!(validate_collection(&"a".repeat(MAX_COLLECTION_LEN + 1)).is_err());

        assert!(validate_item_id("01JABC:42-_.x").is_ok());
        assert!(validate_item_id("").is_err());
        assert!(validate_item_id("has space").is_err());
        assert!(validate_item_id(&"x".repeat(MAX_ITEM_ID_LEN + 1)).is_err());
    }

    #[test]
    fn blob_id_must_be_lowercase_sha256_hex() {
        let body = b"opaque ciphertext";
        let id = sha256_hex(body);
        assert!(is_valid_blob_id(&id));
        assert!(!is_valid_blob_id(&id.to_uppercase()));
        assert!(!is_valid_blob_id(&id[..63]));
        assert!(!is_valid_blob_id("zzzz"));
    }

    #[test]
    fn ciphertext_must_be_valid_base64_within_limit() {
        let encoded = base64::engine::general_purpose::STANDARD.encode(b"hello");
        assert_eq!(decode_ciphertext(&encoded, 16).unwrap(), b"hello");
        assert!(decode_ciphertext(&encoded, 4).is_err());
        assert!(decode_ciphertext("not base64!!", 16).is_err());
    }

    #[test]
    fn validates_push_items_and_tombstones() {
        let live = validate_item(
            PushItem {
                collection: "notes".into(),
                item_id: "n1".into(),
                revision: 2,
                deleted: false,
                ciphertext: Some(base64::engine::general_purpose::STANDARD.encode(b"ct")),
            },
            16,
        )
        .expect("valid live item");
        assert!(!live.deleted);
        assert_eq!(live.size_bytes, 2);
        assert_eq!(live.ciphertext.as_deref(), Some(&b"ct"[..]));

        let tombstone = validate_item(
            PushItem {
                collection: "notes".into(),
                item_id: "n1".into(),
                revision: 3,
                deleted: true,
                ciphertext: None,
            },
            16,
        )
        .expect("valid tombstone");
        assert!(tombstone.deleted);
        assert!(tombstone.ciphertext.is_none());
        assert_eq!(tombstone.size_bytes, 0);

        assert!(validate_item(
            PushItem {
                collection: "notes".into(),
                item_id: "n1".into(),
                revision: -1,
                deleted: true,
                ciphertext: None,
            },
            16,
        )
        .is_err());
        assert!(validate_item(
            PushItem {
                collection: "notes".into(),
                item_id: "n1".into(),
                revision: 1,
                deleted: false,
                ciphertext: None,
            },
            16,
        )
        .is_err());
    }
}
