use std::collections::HashSet;
use std::time::Duration;

use aura_common::auth::{decode_token, Claims};
use aura_common::error::AppError;
use aura_proto::*;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::response::IntoResponse;
use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;

use crate::models::{validate_message_input, MessageRow, SyncRow};
use crate::state::{enqueue_push, publish_to_conv, AppState};

#[derive(Debug, Deserialize)]
pub struct WsQuery {
    pub token: Option<String>,
    pub format: Option<String>,
}

pub async fn ws_handler(
    ws: WebSocketUpgrade,
    Query(q): Query<WsQuery>,
    State(state): State<AppState>,
) -> impl IntoResponse {
    // Frames are control/ciphertext payloads, never media blobs (those use ams-media).
    let ws = ws
        .max_message_size(8 * 1024 * 1024)
        .max_frame_size(4 * 1024 * 1024);
    ws.on_upgrade(move |socket| async move {
        if q.format.as_deref() == Some("json") {
            if let Err(e) = crate::json_ws::serve(socket, state, q.token).await {
                tracing::debug!(error = %e, "json ws session ended");
            }
            return;
        }
        if let Err(e) = session(socket, state, q.token).await {
            tracing::debug!(error = %e, "ws session ended");
        }
    })
}

fn to_bytes(msg: Message) -> Option<Vec<u8>> {
    match msg {
        Message::Binary(b) => Some(b),
        Message::Text(t) => Some(t.into_bytes()),
        _ => None,
    }
}

async fn session(
    socket: WebSocket,
    state: AppState,
    query_token: Option<String>,
) -> anyhow::Result<()> {
    let (mut sink, mut stream) = socket.split();

    // Without a query token the first frame must be ClientMsg::Auth. With a
    // query token the handshake is skipped (a duplicate Auth frame is ignored).
    let token = match query_token {
        Some(token) => token,
        None => {
            let first = tokio::time::timeout(Duration::from_secs(10), stream.next())
                .await
                .map_err(|_| anyhow::anyhow!("timed out waiting for auth frame"))?
                .ok_or_else(|| anyhow::anyhow!("socket closed before auth"))??;
            let first =
                to_bytes(first).ok_or_else(|| anyhow::anyhow!("expected binary auth frame"))?;
            match decode::<ClientMsg>(&first) {
                Ok(ClientMsg::Auth { token, .. }) => token,
                _ => {
                    send_msg(
                        &mut sink,
                        &ServerMsg::AuthErr {
                            code: "auth_required".into(),
                            message: "first frame must be ClientMsg::Auth".into(),
                        },
                    )
                    .await?;
                    return Ok(());
                }
            }
        }
    };

    let claims: Claims = match decode_token(&token, &state.jwt_secret, &state.jwt_issuer) {
        Ok(c) => c,
        Err(e) => {
            send_msg(
                &mut sink,
                &ServerMsg::AuthErr {
                    code: "unauthorized".into(),
                    message: e.to_string(),
                },
            )
            .await?;
            return Ok(());
        }
    };

    // Load the conversations this user belongs to (refreshed periodically so
    // removed members stop receiving broadcasts).
    let mut conv_set = load_conv_set(&state, &claims.sub).await?;

    send_msg(
        &mut sink,
        &ServerMsg::AuthOk {
            session_id: claims.sid.clone(),
            server_time_ms: Utc::now().timestamp_millis(),
            protocol: PROTOCOL_VERSION,
        },
    )
    .await?;

    // Presence: online with a short TTL, refreshed on pings.
    set_presence(&state, &claims.sub, PresenceStatus::Online, 90).await;
    for conv in &conv_set {
        let _ = publish_to_conv(
            &state,
            conv,
            &ServerMsg::Presence {
                user_id: claims.sub.clone(),
                status: PresenceStatus::Online,
                last_seen_ms: Utc::now().timestamp_millis(),
            },
        )
        .await;
    }

    let mut rx = state.hub.subscribe();
    let mut ping = tokio::time::interval(Duration::from_secs(25));
    let mut refresh = tokio::time::interval(Duration::from_secs(15));

    loop {
        tokio::select! {
            incoming = stream.next() => {
                let Some(incoming) = incoming else { break };
                let incoming = incoming?;
                let Some(data) = to_bytes(incoming) else { continue };
                let Ok(client_msg) = decode::<ClientMsg>(&data) else {
                    tracing::debug!("dropping undecodable frame");
                    continue;
                };
                match handle_client_msg(&state, &claims, client_msg, &conv_set).await {
                    Ok(Some(reply)) => send_msg(&mut sink, &reply).await?,
                    Ok(None) => {}
                    Err(e) => {
                        let (code, message) = error_payload(&e);
                        let _ = send_msg(&mut sink, &ServerMsg::Error {
                            client_msg_id: None,
                            code: code.into(),
                            message,
                        }).await;
                    }
                }
            }
            evt = rx.recv() => {
                match evt {
                    Ok(b) => {
                        if conv_set.contains(&b.conv_id) {
                            sink.send(Message::Binary(b.data)).await?;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => break,
                }
            }
            _ = refresh.tick() => {
                conv_set = load_conv_set(&state, &claims.sub).await?;
            }
            _ = ping.tick() => {
                let _ = set_presence(&state, &claims.sub, PresenceStatus::Online, 90).await;
                sink.send(Message::Ping(Vec::new())).await?;
            }
        }
    }

    set_presence(&state, &claims.sub, PresenceStatus::Offline, 1).await;
    for conv in &conv_set {
        let _ = publish_to_conv(
            &state,
            conv,
            &ServerMsg::Presence {
                user_id: claims.sub.clone(),
                status: PresenceStatus::Offline,
                last_seen_ms: Utc::now().timestamp_millis(),
            },
        )
        .await;
    }
    Ok(())
}

async fn load_conv_set(state: &AppState, user_id: &str) -> sqlx::Result<HashSet<String>> {
    let conv_ids: Vec<String> = sqlx::query_scalar(
        "SELECT conversation_id FROM ams_conversation_members WHERE user_id = $1",
    )
    .bind(user_id)
    .fetch_all(&state.db)
    .await?;
    Ok(conv_ids.into_iter().collect())
}

async fn is_member(state: &AppState, conv_id: &str, user_id: &str) -> sqlx::Result<bool> {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM ams_conversation_members
                       WHERE conversation_id = $1 AND user_id = $2)",
    )
    .bind(conv_id)
    .bind(user_id)
    .fetch_one(&state.db)
    .await
}

/// Maps errors to client-safe payloads (internal details are logged, not sent).
fn error_payload(err: &AppError) -> (&'static str, String) {
    match err {
        AppError::Unauthorized => ("unauthorized", "unauthorized".into()),
        AppError::Forbidden => ("forbidden", "forbidden".into()),
        AppError::NotFound => ("not_found", "not found".into()),
        AppError::BadRequest(detail) => ("bad_request", format!("bad request: {detail}")),
        AppError::Conflict(detail) => ("conflict", format!("conflict: {detail}")),
        AppError::Internal(detail) => {
            tracing::error!(error = %detail, "ws handler internal error");
            ("internal", "internal error".into())
        }
    }
}

async fn send_msg(
    sink: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    msg: &ServerMsg,
) -> anyhow::Result<()> {
    let bytes = encode(msg)?;
    sink.send(Message::Binary(bytes)).await?;
    Ok(())
}

async fn set_presence(state: &AppState, user_id: &str, status: PresenceStatus, ttl_secs: u64) {
    let mut conn = state.redis.clone();
    let key = format!("presence:{user_id}");
    let _: Result<(), _> = redis::cmd("SET")
        .arg(&key)
        .arg(status.as_str())
        .arg("EX")
        .arg(ttl_secs)
        .query_async(&mut conn)
        .await;
}

async fn handle_client_msg(
    state: &AppState,
    claims: &Claims,
    msg: ClientMsg,
    conv_set: &HashSet<String>,
) -> Result<Option<ServerMsg>, AppError> {
    match msg {
        // Duplicate handshake frames (e.g. query token + Auth frame) are harmless.
        ClientMsg::Auth { .. } => Ok(None),

        ClientMsg::Send {
            conv_id,
            payload,
            client_msg_id,
        } => {
            // Check membership against the database, not the (up to 15s stale)
            // connection cache, so removed members cannot post.
            if !is_member(state, &conv_id, &claims.sub).await? {
                return Err(AppError::Forbidden);
            }
            validate_message_input(
                &client_msg_id,
                &payload.content,
                payload.attachment_key.as_deref(),
                payload.mime.as_deref(),
            )?;
            let inserted: Option<MessageRow> = sqlx::query_as(
                "INSERT INTO ams_messages
                    (conversation_id, sender_id, client_msg_id, kind, content, attachment_key, mime, duration_ms)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                 ON CONFLICT (conversation_id, sender_id, client_msg_id) DO NOTHING
                 RETURNING id, sender_id, client_msg_id, kind, content, attachment_key, mime, duration_ms, created_at",
            )
            .bind(&conv_id)
            .bind(&claims.sub)
            .bind(&client_msg_id)
            .bind(payload.kind.as_str())
            .bind(&payload.content)
            .bind(&payload.attachment_key)
            .bind(&payload.mime)
            .bind(payload.duration_ms.map(|d| d as i32))
            .fetch_optional(&state.db)
            .await?;

            let is_new = inserted.is_some();
            let row = match inserted {
                Some(r) => r,
                None => sqlx::query_as::<_, MessageRow>(
                    "SELECT id, sender_id, client_msg_id, kind, content, attachment_key, mime, duration_ms, created_at
                     FROM ams_messages
                     WHERE conversation_id = $1 AND sender_id = $2 AND client_msg_id = $3",
                )
                .bind(&conv_id)
                .bind(&claims.sub)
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
                if let Err(e) = enqueue_push(state, &conv_id, row.id, &claims.sub).await {
                    tracing::warn!(error = %e, "failed to enqueue push job");
                }
            }

            Ok(None)
        }

        ClientMsg::Read { conv_id, msg_id } => {
            if !is_member(state, &conv_id, &claims.sub).await? {
                return Err(AppError::Forbidden);
            }
            let parsed: i64 = msg_id
                .parse()
                .map_err(|_| AppError::BadRequest("msg_id must be an integer".into()))?;
            let msg_exists: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM ams_messages
                               WHERE id = $1 AND conversation_id = $2 AND deleted_at IS NULL)",
            )
            .bind(parsed)
            .bind(&conv_id)
            .fetch_one(&state.db)
            .await?;
            if !msg_exists {
                return Err(AppError::NotFound);
            }
            sqlx::query(
                "INSERT INTO ams_read_receipts (conversation_id, user_id, msg_id)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (conversation_id, user_id)
                 DO UPDATE SET msg_id = EXCLUDED.msg_id, updated_at = now()",
            )
            .bind(&conv_id)
            .bind(&claims.sub)
            .bind(&msg_id)
            .execute(&state.db)
            .await?;

            sqlx::query(
                "UPDATE ams_conversation_members
                 SET last_read_msg_id = GREATEST(COALESCE(last_read_msg_id, 0), $3)
                 WHERE conversation_id = $1 AND user_id = $2",
            )
            .bind(&conv_id)
            .bind(&claims.sub)
            .bind(parsed)
            .execute(&state.db)
            .await?;

            publish_to_conv(
                state,
                &conv_id,
                &ServerMsg::Receipts {
                    receipts: vec![ReadReceipt {
                        conv_id: conv_id.clone(),
                        user_id: claims.sub.clone(),
                        msg_id,
                        timestamp_ms: Utc::now().timestamp_millis(),
                    }],
                },
            )
            .await?;
            Ok(None)
        }

        ClientMsg::Typing { conv_id, typing } => {
            if !is_member(state, &conv_id, &claims.sub).await? {
                return Ok(None);
            }
            publish_to_conv(
                state,
                &conv_id,
                &ServerMsg::Typing {
                    conv_id: conv_id.clone(),
                    user_id: claims.sub.clone(),
                    typing,
                },
            )
            .await?;
            Ok(None)
        }

        ClientMsg::SyncRequest { conversations } => {
            if conversations.len() > 200 {
                return Err(AppError::BadRequest(
                    "at most 200 conversation cursors per sync request".into(),
                ));
            }
            let mut deltas = Vec::with_capacity(conversations.len());
            for cursor in conversations {
                if !is_member(state, &cursor.conv_id, &claims.sub).await? {
                    continue;
                }
                let rows: Vec<SyncRow> = sqlx::query_as(
                    "SELECT id, sender_id, client_msg_id, kind, content, attachment_key, mime, duration_ms, created_at, deleted_at
                     FROM ams_messages
                     WHERE conversation_id = $1 AND id > $2
                     ORDER BY id ASC LIMIT 500",
                )
                .bind(&cursor.conv_id)
                .bind(cursor.last_seq as i64)
                .fetch_all(&state.db)
                .await?;

                let mut new_messages = Vec::with_capacity(rows.len());
                let mut removed_msg_ids = Vec::new();
                let mut last_seq = cursor.last_seq;
                for row in rows {
                    last_seq = last_seq.max(row.id as u64);
                    if row.deleted_at.is_some() {
                        removed_msg_ids.push(row.id as u64);
                    } else {
                        new_messages.push(row.into_message().into_wire(&cursor.conv_id));
                    }
                }

                deltas.push(ConversationDelta {
                    conv_id: cursor.conv_id,
                    new_messages,
                    removed_msg_ids,
                    last_seq,
                });
            }
            Ok(Some(ServerMsg::SyncDelta {
                conversations: deltas,
            }))
        }

        ClientMsg::Ack { .. } => Ok(None),

        ClientMsg::Presence { status } => {
            set_presence(state, &claims.sub, status, 90).await;
            for conv in conv_set {
                let _ = publish_to_conv(
                    state,
                    conv,
                    &ServerMsg::Presence {
                        user_id: claims.sub.clone(),
                        status,
                        last_seen_ms: Utc::now().timestamp_millis(),
                    },
                )
                .await;
            }
            Ok(None)
        }

        ClientMsg::Ping { timestamp } => Ok(Some(ServerMsg::Pong { timestamp })),
    }
}
