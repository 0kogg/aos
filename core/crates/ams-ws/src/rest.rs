use aura_common::error::AppError;
use aura_proto::{MessageKind, ServerMsg};
use axum::extract::{Path, Query, State};
use axum::http::header;
use axum::http::HeaderMap;
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::extract::AuthUser;
use crate::models::{validate_message_input, MessageRow, MAX_CONTENT_BYTES};
use crate::state::{enqueue_push, publish_to_conv, AppState};
use crate::ws::ws_handler;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/v1/ams/ws", get(ws_handler))
        .route(
            "/v1/ams/conversations",
            get(list_conversations).post(create_conversation),
        )
        .route("/v1/ams/conversations/:id", get(get_conversation))
        .route("/v1/ams/conversations/:id/members", post(add_member))
        .route(
            "/v1/ams/conversations/:id/members/:user_id",
            delete(remove_member),
        )
        .route(
            "/v1/ams/conversations/:id/messages",
            get(list_messages).post(create_message),
        )
        .route(
            "/v1/ams/messages/:id",
            patch(edit_message).delete(delete_message),
        )
        .route("/v1/ams/messages/:id/read", post(mark_read))
        .route("/v1/ams/push/tokens", post(register_push_token))
        .route(
            "/v1/ams/push/tokens/:device_id",
            delete(unregister_push_token),
        )
        .route("/v1/push/enqueue", post(enqueue_app_push))
}

async fn enqueue_app_push(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, AppError> {
    let expected = format!("Bearer {}", state.push_ingest_secret);
    let supplied = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    if state.push_ingest_secret.is_empty() || supplied != expected {
        return Err(AppError::Unauthorized);
    }
    let job = serde_json::json!({
        "kind": "app",
        "user_id": body.get("user_id").and_then(Value::as_str).unwrap_or(""),
        "client_id": body.get("client_id").and_then(Value::as_str).unwrap_or(""),
        "sender_id": body.get("sender_id").and_then(Value::as_str).unwrap_or(""),
        "title": body.get("title").and_then(Value::as_str).unwrap_or(""),
        "body": body.get("body").and_then(Value::as_str).unwrap_or(""),
        "data": body.get("data").cloned().unwrap_or(Value::Null),
        "ttl": body.get("ttl").and_then(Value::as_u64).unwrap_or(3600),
        "collapse_key": body.get("collapse_key").and_then(Value::as_str).unwrap_or(""),
    });
    let mut conn = state.redis.clone();
    let _: String = redis::cmd("XADD")
        .arg("ams:push")
        .arg("*")
        .arg("data")
        .arg(job.to_string())
        .query_async(&mut conn)
        .await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn healthz() -> Json<Value> {
    Json(json!({ "ok": true, "service": "ams-ws" }))
}

async fn ensure_member(state: &AppState, conv_id: &str, user_id: &str) -> Result<(), AppError> {
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM ams_conversation_members WHERE conversation_id = $1 AND user_id = $2)",
    )
    .bind(conv_id)
    .bind(user_id)
    .fetch_one(&state.db)
    .await?;
    if exists {
        Ok(())
    } else {
        Err(AppError::Forbidden)
    }
}

async fn ensure_owner(state: &AppState, conv_id: &str, user_id: &str) -> Result<(), AppError> {
    let role: Option<String> = sqlx::query_scalar(
        "SELECT role FROM ams_conversation_members WHERE conversation_id = $1 AND user_id = $2",
    )
    .bind(conv_id)
    .bind(user_id)
    .fetch_optional(&state.db)
    .await?;
    match role.as_deref() {
        Some("owner") => Ok(()),
        Some(_) => Err(AppError::Forbidden),
        None => Err(AppError::Forbidden),
    }
}

fn message_json(conv_id: &str, row: &MessageRow) -> Value {
    json!({
        "id": row.id.to_string(),
        "conv_id": conv_id,
        "sender_id": row.sender_id,
        "client_msg_id": row.client_msg_id,
        "kind": row.kind,
        "content_b64": STANDARD.encode(&row.content),
        "attachment_key": row.attachment_key,
        "mime": row.mime,
        "duration_ms": row.duration_ms,
        "timestamp_ms": row.created_at.timestamp_millis(),
    })
}

#[derive(Debug, sqlx::FromRow)]
struct ConversationListRow {
    id: String,
    kind: String,
    name: Option<String>,
    created_by: String,
    created_at: DateTime<Utc>,
    last_read_msg_id: Option<i64>,
}

#[derive(Debug, sqlx::FromRow)]
struct ConversationRow {
    id: String,
    kind: String,
    name: Option<String>,
    created_by: String,
    created_at: DateTime<Utc>,
}

#[derive(Debug, sqlx::FromRow)]
struct MemberRow {
    user_id: String,
    role: String,
    joined_at: DateTime<Utc>,
}

#[derive(Debug, Deserialize)]
struct CreateConversationBody {
    kind: Option<String>,
    name: Option<String>,
    #[serde(default)]
    member_ids: Vec<String>,
}

async fn create_conversation(
    State(state): State<AppState>,
    user: AuthUser,
    Json(body): Json<CreateConversationBody>,
) -> Result<Json<Value>, AppError> {
    let id = uuid::Uuid::new_v4().to_string();
    let kind = body.kind.unwrap_or_else(|| "direct".to_string());
    if kind != "direct" && kind != "group" {
        return Err(AppError::BadRequest("kind must be direct or group".into()));
    }
    if let Some(name) = &body.name {
        if name.chars().count() > 128 {
            return Err(AppError::BadRequest(
                "name must be at most 128 characters".into(),
            ));
        }
    }

    let mut tx = state.db.begin().await?;
    if body.member_ids.len() > 64 {
        return Err(AppError::BadRequest(
            "at most 64 members can be added at once".into(),
        ));
    }
    sqlx::query(
        "INSERT INTO ams_conversations (id, kind, name, created_by) VALUES ($1, $2, $3, $4)",
    )
    .bind(&id)
    .bind(&kind)
    .bind(&body.name)
    .bind(&user.user_id)
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        "INSERT INTO ams_conversation_members (conversation_id, user_id, role)
         VALUES ($1, $2, 'owner')",
    )
    .bind(&id)
    .bind(&user.user_id)
    .execute(&mut *tx)
    .await?;

    for member in &body.member_ids {
        if member == &user.user_id || member.trim().is_empty() {
            continue;
        }
        sqlx::query(
            "INSERT INTO ams_conversation_members (conversation_id, user_id, role)
             VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING",
        )
        .bind(&id)
        .bind(member)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;

    Ok(Json(json!({ "id": id, "kind": kind })))
}

async fn list_conversations(
    State(state): State<AppState>,
    user: AuthUser,
) -> Result<Json<Value>, AppError> {
    let rows: Vec<ConversationListRow> = sqlx::query_as(
        "SELECT c.id, c.kind, c.name, c.created_by, c.created_at, m.last_read_msg_id
         FROM ams_conversations c
         JOIN ams_conversation_members m ON m.conversation_id = c.id
         WHERE m.user_id = $1
         ORDER BY c.created_at DESC
         LIMIT 200",
    )
    .bind(&user.user_id)
    .fetch_all(&state.db)
    .await?;

    let conversations: Vec<Value> = rows
        .into_iter()
        .map(|row| {
            json!({
                "id": row.id,
                "kind": row.kind,
                "name": row.name,
                "created_by": row.created_by,
                "created_at_ms": row.created_at.timestamp_millis(),
                "last_read_msg_id": row.last_read_msg_id,
            })
        })
        .collect();

    Ok(Json(json!({ "conversations": conversations })))
}

async fn get_conversation(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    ensure_member(&state, &id, &user.user_id).await?;

    let row: Option<ConversationRow> = sqlx::query_as(
        "SELECT id, kind, name, created_by, created_at FROM ams_conversations WHERE id = $1",
    )
    .bind(&id)
    .fetch_optional(&state.db)
    .await?;
    let conv = row.ok_or(AppError::NotFound)?;

    let members: Vec<MemberRow> = sqlx::query_as(
        "SELECT user_id, role, joined_at FROM ams_conversation_members
         WHERE conversation_id = $1 ORDER BY joined_at ASC",
    )
    .bind(&conv.id)
    .fetch_all(&state.db)
    .await?;

    let members: Vec<Value> = members
        .into_iter()
        .map(|m| {
            json!({
                "user_id": m.user_id,
                "role": m.role,
                "joined_at_ms": m.joined_at.timestamp_millis(),
            })
        })
        .collect();

    Ok(Json(json!({
        "id": conv.id,
        "kind": conv.kind,
        "name": conv.name,
        "created_by": conv.created_by,
        "created_at_ms": conv.created_at.timestamp_millis(),
        "members": members,
    })))
}

#[derive(Debug, Deserialize)]
struct AddMemberBody {
    user_id: String,
    role: Option<String>,
}

async fn add_member(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Json(body): Json<AddMemberBody>,
) -> Result<Json<Value>, AppError> {
    ensure_owner(&state, &id, &user.user_id).await?;
    if body.user_id.trim().is_empty() || body.user_id.len() > 128 {
        return Err(AppError::BadRequest(
            "user_id must be 1..=128 characters".into(),
        ));
    }
    let role = body.role.unwrap_or_else(|| "member".to_string());
    if role != "member" && role != "owner" {
        return Err(AppError::BadRequest("role must be member or owner".into()));
    }
    sqlx::query(
        "INSERT INTO ams_conversation_members (conversation_id, user_id, role)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    )
    .bind(&id)
    .bind(&body.user_id)
    .bind(&role)
    .execute(&state.db)
    .await?;
    Ok(Json(json!({ "ok": true })))
}

async fn remove_member(
    State(state): State<AppState>,
    user: AuthUser,
    Path((id, target)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    if user.user_id != target {
        ensure_owner(&state, &id, &user.user_id).await?;
    }
    sqlx::query("DELETE FROM ams_conversation_members WHERE conversation_id = $1 AND user_id = $2")
        .bind(&id)
        .bind(&target)
        .execute(&state.db)
        .await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
struct MessagesQuery {
    before: Option<i64>,
    limit: Option<i64>,
}

async fn list_messages(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<MessagesQuery>,
) -> Result<Json<Value>, AppError> {
    ensure_member(&state, &id, &user.user_id).await?;
    let limit = q.limit.unwrap_or(50).clamp(1, 200);

    let mut rows: Vec<MessageRow> = sqlx::query_as(
        "SELECT id, sender_id, client_msg_id, kind, content, attachment_key, mime, duration_ms, created_at
         FROM ams_messages
         WHERE conversation_id = $1 AND deleted_at IS NULL
           AND ($2::bigint IS NULL OR id < $2)
         ORDER BY id DESC LIMIT $3",
    )
    .bind(&id)
    .bind(q.before)
    .bind(limit)
    .fetch_all(&state.db)
    .await?;

    rows.reverse();
    let messages: Vec<Value> = rows.iter().map(|row| message_json(&id, row)).collect();

    Ok(Json(json!({ "messages": messages, "conversation_id": id })))
}

#[derive(Debug, Deserialize)]
struct CreateMessageBody {
    client_msg_id: String,
    kind: Option<String>,
    content_b64: String,
    attachment_key: Option<String>,
    mime: Option<String>,
    duration_ms: Option<u32>,
}

async fn create_message(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Json(body): Json<CreateMessageBody>,
) -> Result<Json<Value>, AppError> {
    ensure_member(&state, &id, &user.user_id).await?;
    let content = STANDARD
        .decode(body.content_b64.as_bytes())
        .map_err(|_| AppError::BadRequest("content_b64 is not valid base64".into()))?;
    validate_message_input(
        &body.client_msg_id,
        &content,
        body.attachment_key.as_deref(),
        body.mime.as_deref(),
    )?;
    let kind = MessageKind::from_code(body.kind.as_deref().unwrap_or("text"));

    let inserted: Option<MessageRow> = sqlx::query_as(
        "INSERT INTO ams_messages
            (conversation_id, sender_id, client_msg_id, kind, content, attachment_key, mime, duration_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (conversation_id, sender_id, client_msg_id) DO NOTHING
         RETURNING id, sender_id, client_msg_id, kind, content, attachment_key, mime, duration_ms, created_at",
    )
    .bind(&id)
    .bind(&user.user_id)
    .bind(&body.client_msg_id)
    .bind(kind.as_str())
    .bind(&content)
    .bind(&body.attachment_key)
    .bind(&body.mime)
    .bind(body.duration_ms.map(|d| d as i32))
    .fetch_optional(&state.db)
    .await?;

    let is_new = inserted.is_some();
    let row = match inserted {
        Some(r) => r,
        None => {
            sqlx::query_as::<_, MessageRow>(
                "SELECT id, sender_id, client_msg_id, kind, content, attachment_key, mime, duration_ms, created_at
                 FROM ams_messages
                 WHERE conversation_id = $1 AND sender_id = $2 AND client_msg_id = $3",
            )
            .bind(&id)
            .bind(&user.user_id)
            .bind(&body.client_msg_id)
            .fetch_one(&state.db)
            .await?
        }
    };

    if is_new {
        let wire = row.clone().into_wire(&id);
        publish_to_conv(
            &state,
            &id,
            &ServerMsg::Messages {
                messages: vec![wire],
            },
        )
        .await?;
        if let Err(e) = enqueue_push(&state, &id, row.id, &user.user_id).await {
            tracing::warn!(error = %e, "failed to enqueue push job");
        }
    }

    Ok(Json(message_json(&id, &row)))
}

#[derive(Debug, Deserialize)]
struct EditMessageBody {
    content_b64: String,
}

async fn edit_message(
    State(state): State<AppState>,
    user: AuthUser,
    Path(mid): Path<i64>,
    Json(body): Json<EditMessageBody>,
) -> Result<Json<Value>, AppError> {
    let content = STANDARD
        .decode(body.content_b64.as_bytes())
        .map_err(|_| AppError::BadRequest("content_b64 is not valid base64".into()))?;
    if content.len() > MAX_CONTENT_BYTES {
        return Err(AppError::BadRequest(format!(
            "content must be at most {MAX_CONTENT_BYTES} bytes"
        )));
    }

    let conv_id: Option<String> = sqlx::query_scalar(
        "UPDATE ams_messages SET content = $1, edited_at = now()
         WHERE id = $2 AND sender_id = $3 AND deleted_at IS NULL
         RETURNING conversation_id",
    )
    .bind(&content)
    .bind(mid)
    .bind(&user.user_id)
    .fetch_optional(&state.db)
    .await?;

    let conv_id = conv_id.ok_or(AppError::NotFound)?;
    let row: MessageRow = sqlx::query_as(
        "SELECT id, sender_id, client_msg_id, kind, content, attachment_key, mime, duration_ms, created_at
         FROM ams_messages WHERE id = $1",
    )
    .bind(mid)
    .fetch_one(&state.db)
    .await?;

    let wire = row.clone().into_wire(&conv_id);
    publish_to_conv(
        &state,
        &conv_id,
        &ServerMsg::MessageEdited { message: wire },
    )
    .await?;

    Ok(Json(message_json(&conv_id, &row)))
}

async fn delete_message(
    State(state): State<AppState>,
    user: AuthUser,
    Path(mid): Path<i64>,
) -> Result<Json<Value>, AppError> {
    let conv_id: Option<String> = sqlx::query_scalar(
        "UPDATE ams_messages SET deleted_at = now()
         WHERE id = $1 AND sender_id = $2 AND deleted_at IS NULL
         RETURNING conversation_id",
    )
    .bind(mid)
    .bind(&user.user_id)
    .fetch_optional(&state.db)
    .await?;

    let conv_id = conv_id.ok_or(AppError::NotFound)?;
    publish_to_conv(
        &state,
        &conv_id,
        &ServerMsg::MessageDeleted {
            conv_id: conv_id.clone(),
            msg_id: mid as u64,
        },
    )
    .await?;

    Ok(Json(json!({ "ok": true, "id": mid.to_string() })))
}

async fn mark_read(
    State(state): State<AppState>,
    user: AuthUser,
    Path(mid): Path<i64>,
) -> Result<Json<Value>, AppError> {
    let row: Option<String> = sqlx::query_scalar(
        "SELECT conversation_id FROM ams_messages WHERE id = $1 AND deleted_at IS NULL",
    )
    .bind(mid)
    .fetch_optional(&state.db)
    .await?;
    let conv_id = row.ok_or(AppError::NotFound)?;
    ensure_member(&state, &conv_id, &user.user_id).await?;

    sqlx::query(
        "INSERT INTO ams_read_receipts (conversation_id, user_id, msg_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (conversation_id, user_id)
         DO UPDATE SET msg_id = EXCLUDED.msg_id, updated_at = now()",
    )
    .bind(&conv_id)
    .bind(&user.user_id)
    .bind(mid.to_string())
    .execute(&state.db)
    .await?;

    sqlx::query(
        "UPDATE ams_conversation_members
         SET last_read_msg_id = GREATEST(COALESCE(last_read_msg_id, 0), $3)
         WHERE conversation_id = $1 AND user_id = $2",
    )
    .bind(&conv_id)
    .bind(&user.user_id)
    .bind(mid)
    .execute(&state.db)
    .await?;

    publish_to_conv(
        &state,
        &conv_id,
        &ServerMsg::Receipts {
            receipts: vec![aura_proto::ReadReceipt {
                conv_id: conv_id.clone(),
                user_id: user.user_id.clone(),
                msg_id: mid.to_string(),
                timestamp_ms: Utc::now().timestamp_millis(),
            }],
        },
    )
    .await?;

    Ok(Json(json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
struct PushTokenBody {
    device_id: String,
    platform: String,
    token: String,
}

async fn register_push_token(
    State(state): State<AppState>,
    user: AuthUser,
    Json(body): Json<PushTokenBody>,
) -> Result<Json<Value>, AppError> {
    if ![
        "android",
        "ios",
        "unifiedpush",
        "aurora-desktop",
        "aurora-web",
    ]
    .contains(&body.platform.as_str())
    {
        return Err(AppError::BadRequest(
            "platform must be android, ios or unifiedpush".into(),
        ));
    }
    if body.device_id.trim().is_empty() || body.token.trim().is_empty() {
        return Err(AppError::BadRequest(
            "device_id and token must not be empty".into(),
        ));
    }
    if body.device_id.len() > 128 || body.token.len() > 4096 {
        return Err(AppError::BadRequest(
            "device_id must be <= 128 chars and token <= 4096 chars".into(),
        ));
    }
    if body.platform == "unifiedpush"
        && (body.token.len() > 1024
            || !body.token.starts_with("https://")
            || body
                .token
                .chars()
                .any(|ch| ch.is_whitespace() || ch.is_control()))
    {
        return Err(AppError::BadRequest(
            "unifiedpush token must be an https:// endpoint URL (<= 1024 chars)".into(),
        ));
    }
    if body.platform.starts_with("aurora-") && body.token != user.user_id {
        return Err(AppError::BadRequest(
            "aurora token must be your user id".into(),
        ));
    }
    sqlx::query(
        "INSERT INTO ams_push_tokens (user_id, device_id, platform, token, active, updated_at)
         VALUES ($1, $2, $3, $4, true, now())
         ON CONFLICT (user_id, device_id, platform)
         DO UPDATE SET token = EXCLUDED.token, active = true, updated_at = now()",
    )
    .bind(&user.user_id)
    .bind(&body.device_id)
    .bind(&body.platform)
    .bind(&body.token)
    .execute(&state.db)
    .await?;
    Ok(Json(json!({ "ok": true })))
}

async fn unregister_push_token(
    State(state): State<AppState>,
    user: AuthUser,
    Path(device_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    sqlx::query(
        "UPDATE ams_push_tokens SET active = false, updated_at = now()
         WHERE user_id = $1 AND device_id = $2",
    )
    .bind(&user.user_id)
    .bind(&device_id)
    .execute(&state.db)
    .await?;
    Ok(Json(json!({ "ok": true })))
}
