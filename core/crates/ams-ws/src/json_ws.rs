//! JSON WebSocket mode for browser clients. The bincode protocol stays the
//! default for the Minecraft client; pass `?format=json` to use this handler.

use std::collections::HashSet;
use std::time::Duration;

use aura_common::auth::decode_token;
use aura_common::error::AppError;
use aura_proto::{decode, ServerMsg};
use axum::extract::ws::{Message, WebSocket};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use chrono::{DateTime, Utc};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::state::{enqueue_push, publish_to_conv, AppState};

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum JsonClientMsg {
    Auth {
        token: String,
    },
    Conversations,
    Messages {
        conv_id: String,
        before: Option<i64>,
        limit: Option<i64>,
    },
    Send {
        conv_id: String,
        client_msg_id: String,
        content_b64: String,
        kind: Option<String>,
    },
    Typing {
        conv_id: String,
        typing: bool,
    },
    Read {
        conv_id: String,
        msg_id: i64,
    },
    Ping {
        timestamp: u64,
    },
}

fn message_json(row: &crate::models::MessageRow, conv_id: &str) -> Value {
    json!({
        "id": row.id,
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

fn broadcast_json(msg: ServerMsg) -> Value {
    match msg {
        ServerMsg::Messages { messages } => json!({ "type": "messages", "messages": messages }),
        ServerMsg::MessageEdited { message } => {
            json!({ "type": "message_edited", "message": message })
        }
        ServerMsg::MessageDeleted { conv_id, msg_id } => {
            json!({ "type": "message_deleted", "conv_id": conv_id, "msg_id": msg_id })
        }
        ServerMsg::Receipts { receipts } => json!({ "type": "receipts", "receipts": receipts }),
        ServerMsg::Typing {
            conv_id,
            user_id,
            typing,
        } => json!({ "type": "typing", "conv_id": conv_id, "user_id": user_id, "typing": typing }),
        ServerMsg::Presence {
            user_id,
            status,
            last_seen_ms,
        } => json!({
            "type": "presence",
            "user_id": user_id,
            "status": status.as_str(),
            "last_seen_ms": last_seen_ms,
        }),
        ServerMsg::SyncDelta { conversations } => {
            json!({ "type": "sync_delta", "conversations": conversations })
        }
        other => serde_json::to_value(other).unwrap_or_else(|_| json!({ "type": "event" })),
    }
}

#[derive(sqlx::FromRow)]
struct ConversationRow {
    id: String,
    kind: String,
    name: Option<String>,
    created_by: String,
    created_at: DateTime<Utc>,
}

async fn send_json(
    sink: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    value: Value,
) -> anyhow::Result<()> {
    sink.send(Message::Text(value.to_string())).await?;
    Ok(())
}

async fn is_member(state: &AppState, conv_id: &str, user_id: &str) -> Result<bool, AppError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM ams_conversation_members
                       WHERE conversation_id = $1 AND user_id = $2)",
    )
    .bind(conv_id)
    .bind(user_id)
    .fetch_one(&state.db)
    .await?)
}

async fn conv_set(state: &AppState, user_id: &str) -> Result<HashSet<String>, AppError> {
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT conversation_id FROM ams_conversation_members WHERE user_id = $1",
    )
    .bind(user_id)
    .fetch_all(&state.db)
    .await?;
    Ok(ids.into_iter().collect())
}

async fn handle(
    state: &AppState,
    user_id: &str,
    msg: JsonClientMsg,
    conv_ids: &HashSet<String>,
) -> Result<Option<Value>, AppError> {
    match msg {
        JsonClientMsg::Auth { .. } => Ok(None),
        JsonClientMsg::Ping { timestamp } => {
            Ok(Some(json!({ "type": "pong", "timestamp": timestamp })))
        }
        JsonClientMsg::Conversations => {
            let rows: Vec<ConversationRow> = sqlx::query_as(
                "SELECT c.id, c.kind, c.name, c.created_by, c.created_at
                     FROM ams_conversations c
                     JOIN ams_conversation_members m ON m.conversation_id = c.id
                     WHERE m.user_id = $1 ORDER BY c.created_at DESC LIMIT 200",
            )
            .bind(user_id)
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
                    })
                })
                .collect();
            Ok(Some(
                json!({ "type": "conversations", "conversations": conversations }),
            ))
        }
        JsonClientMsg::Messages {
            conv_id,
            before,
            limit,
        } => {
            if !is_member(state, &conv_id, user_id).await? {
                return Err(AppError::Forbidden);
            }
            let limit = limit.unwrap_or(50).clamp(1, 200);
            let mut rows: Vec<crate::models::MessageRow> = sqlx::query_as(
                "SELECT id, sender_id, client_msg_id, kind, content, attachment_key, mime,
                        duration_ms, created_at
                 FROM ams_messages
                 WHERE conversation_id = $1 AND deleted_at IS NULL
                   AND ($2::bigint IS NULL OR id < $2)
                 ORDER BY id DESC LIMIT $3",
            )
            .bind(&conv_id)
            .bind(before)
            .bind(limit)
            .fetch_all(&state.db)
            .await?;
            rows.reverse();
            let messages: Vec<Value> = rows.iter().map(|row| message_json(row, &conv_id)).collect();
            Ok(Some(json!({
                "type": "history",
                "conv_id": conv_id,
                "messages": messages,
            })))
        }
        JsonClientMsg::Send {
            conv_id,
            client_msg_id,
            content_b64,
            kind,
        } => {
            if !is_member(state, &conv_id, user_id).await? {
                return Err(AppError::Forbidden);
            }
            if client_msg_id.trim().is_empty() || client_msg_id.len() > 128 {
                return Err(AppError::BadRequest("client_msg_id must be 1..=128".into()));
            }
            let content = STANDARD
                .decode(content_b64.as_bytes())
                .map_err(|_| AppError::BadRequest("content_b64 is not valid base64".into()))?;
            if content.len() > 1024 * 1024 {
                return Err(AppError::BadRequest("content exceeds 1 MiB".into()));
            }
            let kind = aura_proto::MessageKind::from_code(kind.as_deref().unwrap_or("text"));
            let inserted: Option<crate::models::MessageRow> = sqlx::query_as(
                "INSERT INTO ams_messages
                    (conversation_id, sender_id, client_msg_id, kind, content, attachment_key, mime, duration_ms)
                 VALUES ($1, $2, $3, $4, $5, NULL, NULL, NULL)
                 ON CONFLICT (conversation_id, sender_id, client_msg_id) DO NOTHING
                 RETURNING id, sender_id, client_msg_id, kind, content, attachment_key, mime, duration_ms, created_at",
            )
            .bind(&conv_id)
            .bind(user_id)
            .bind(&client_msg_id)
            .bind(kind.as_str())
            .bind(&content)
            .fetch_optional(&state.db)
            .await?;

            let is_new = inserted.is_some();
            let row =
                match inserted {
                    Some(row) => row,
                    None => sqlx::query_as(
                        "SELECT id, sender_id, client_msg_id, kind, content, attachment_key, mime,
                            duration_ms, created_at
                     FROM ams_messages
                     WHERE conversation_id = $1 AND sender_id = $2 AND client_msg_id = $3",
                    )
                    .bind(&conv_id)
                    .bind(user_id)
                    .bind(&client_msg_id)
                    .fetch_one(&state.db)
                    .await?,
                };
            if is_new {
                let wire = row.clone().into_wire(&conv_id);
                publish_to_conv(
                    state,
                    &conv_id,
                    &ServerMsg::Messages {
                        messages: vec![wire],
                    },
                )
                .await?;
                let _ = enqueue_push(state, &conv_id, row.id, user_id).await;
            }
            Ok(Some(json!({
                "type": "sent",
                "id": row.id,
                "client_msg_id": row.client_msg_id,
                "conv_id": conv_id,
            })))
        }
        JsonClientMsg::Typing { conv_id, typing } => {
            if !conv_ids.contains(&conv_id) {
                return Ok(None);
            }
            publish_to_conv(
                state,
                &conv_id,
                &ServerMsg::Typing {
                    conv_id: conv_id.clone(),
                    user_id: user_id.to_string(),
                    typing,
                },
            )
            .await?;
            Ok(None)
        }
        JsonClientMsg::Read { conv_id, msg_id } => {
            if !is_member(state, &conv_id, user_id).await? {
                return Err(AppError::Forbidden);
            }
            let exists: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM ams_messages
                               WHERE id = $1 AND conversation_id = $2 AND deleted_at IS NULL)",
            )
            .bind(msg_id)
            .bind(&conv_id)
            .fetch_one(&state.db)
            .await?;
            if !exists {
                return Err(AppError::NotFound);
            }
            sqlx::query(
                "INSERT INTO ams_read_receipts (conversation_id, user_id, msg_id)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (conversation_id, user_id)
                 DO UPDATE SET msg_id = EXCLUDED.msg_id, updated_at = now()",
            )
            .bind(&conv_id)
            .bind(user_id)
            .bind(msg_id.to_string())
            .execute(&state.db)
            .await?;
            publish_to_conv(
                state,
                &conv_id,
                &ServerMsg::Receipts {
                    receipts: vec![aura_proto::ReadReceipt {
                        conv_id: conv_id.clone(),
                        user_id: user_id.to_string(),
                        msg_id: msg_id.to_string(),
                        timestamp_ms: Utc::now().timestamp_millis(),
                    }],
                },
            )
            .await?;
            Ok(Some(
                json!({ "type": "read", "conv_id": conv_id, "msg_id": msg_id }),
            ))
        }
    }
}

pub async fn serve(
    socket: WebSocket,
    state: AppState,
    query_token: Option<String>,
) -> anyhow::Result<()> {
    let (mut sink, mut stream) = socket.split();
    let token = match query_token {
        Some(token) => token,
        None => {
            let first = tokio::time::timeout(Duration::from_secs(10), stream.next())
                .await?
                .ok_or_else(|| anyhow::anyhow!("socket closed before auth"))??;
            let text = match first {
                Message::Text(text) => text,
                _ => return Ok(()),
            };
            let msg: JsonClientMsg = serde_json::from_str(&text)?;
            match msg {
                JsonClientMsg::Auth { token } => token,
                _ => return Ok(()),
            }
        }
    };
    let claims = match decode_token(&token, &state.jwt_secret, &state.jwt_issuer) {
        Ok(claims) => claims,
        Err(err) => {
            send_json(
                &mut sink,
                json!({ "type": "auth_error", "message": err.to_string() }),
            )
            .await?;
            return Ok(());
        }
    };
    let user_id = claims.sub;
    let mut conv_ids = conv_set(&state, &user_id).await?;
    send_json(
        &mut sink,
        json!({
            "type": "auth_ok",
            "session_id": claims.sid,
            "user_id": user_id,
            "server_time_ms": Utc::now().timestamp_millis(),
        }),
    )
    .await?;

    let mut rx = state.hub.subscribe();
    let mut pubsub = state.redis_client.get_async_pubsub().await?;
    let user_channel = format!("ams:user:{}", user_id);
    pubsub.subscribe(user_channel.as_str()).await?;
    let mut user_messages = pubsub.on_message();
    let mut refresh = tokio::time::interval(Duration::from_secs(15));
    let mut ping = tokio::time::interval(Duration::from_secs(25));

    loop {
        tokio::select! {
            incoming = stream.next() => {
                let Some(incoming) = incoming else { break };
                let text = match incoming? {
                    Message::Text(text) => text,
                    Message::Ping(_) | Message::Pong(_) => continue,
                    _ => continue,
                };
                let msg: JsonClientMsg = match serde_json::from_str(&text) {
                    Ok(msg) => msg,
                    Err(_) => {
                        send_json(&mut sink, json!({ "type": "error", "message": "invalid frame" })).await?;
                        continue;
                    }
                };
                match handle(&state, &user_id, msg, &conv_ids).await {
                    Ok(Some(reply)) => send_json(&mut sink, reply).await?,
                    Ok(None) => {}
                    Err(err) => {
                        let message = match err {
                            AppError::Internal(_) => "internal error".to_string(),
                            other => other.to_string(),
                        };
                        send_json(&mut sink, json!({ "type": "error", "message": message })).await?;
                    }
                }
            }
            event = rx.recv() => {
                if let Ok(broadcast) = event {
                    if conv_ids.contains(&broadcast.conv_id) {
                        if let Ok(msg) = decode::<ServerMsg>(&broadcast.data) {
                            send_json(&mut sink, broadcast_json(msg)).await?;
                        }
                    }
                }
            }
            Some(event) = user_messages.next() => {
                if let Ok(payload) = event.get_payload::<String>() {
                    sink.send(Message::Text(payload)).await?;
                }
            }
            _ = refresh.tick() => {
                conv_ids = conv_set(&state, &user_id).await?;
            }
            _ = ping.tick() => {
                sink.send(Message::Ping(Vec::new())).await?;
            }
        }
    }
    Ok(())
}
