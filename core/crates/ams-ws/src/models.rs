use aura_common::error::AppError;
use aura_proto::{MessageKind, MessagePayload, WireMessage};
use chrono::{DateTime, Utc};

pub const MAX_CLIENT_MSG_ID_LEN: usize = 128;
pub const MAX_CONTENT_BYTES: usize = 1024 * 1024;
pub const MAX_ATTACHMENT_KEY_LEN: usize = 512;
pub const MAX_MIME_LEN: usize = 128;

/// Field limits shared by the REST and WebSocket message paths.
pub fn validate_message_input(
    client_msg_id: &str,
    content: &[u8],
    attachment_key: Option<&str>,
    mime: Option<&str>,
) -> Result<(), AppError> {
    if client_msg_id.trim().is_empty() || client_msg_id.len() > MAX_CLIENT_MSG_ID_LEN {
        return Err(AppError::BadRequest(
            "client_msg_id must be 1..=128 characters".into(),
        ));
    }
    if content.len() > MAX_CONTENT_BYTES {
        return Err(AppError::BadRequest(format!(
            "content must be at most {MAX_CONTENT_BYTES} bytes"
        )));
    }
    if let Some(key) = attachment_key {
        if key.len() > MAX_ATTACHMENT_KEY_LEN {
            return Err(AppError::BadRequest(format!(
                "attachment_key must be at most {MAX_ATTACHMENT_KEY_LEN} characters"
            )));
        }
    }
    if let Some(mime) = mime {
        if mime.len() > MAX_MIME_LEN {
            return Err(AppError::BadRequest(format!(
                "mime must be at most {MAX_MIME_LEN} characters"
            )));
        }
    }
    Ok(())
}

/// A live (non-deleted) message row, shared by REST and WebSocket paths.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct MessageRow {
    pub id: i64,
    pub sender_id: String,
    pub client_msg_id: String,
    pub kind: String,
    pub content: Vec<u8>,
    pub attachment_key: Option<String>,
    pub mime: Option<String>,
    pub duration_ms: Option<i32>,
    pub created_at: DateTime<Utc>,
}

impl MessageRow {
    pub fn into_wire(self, conv_id: &str) -> WireMessage {
        WireMessage {
            id: self.id as u64,
            conv_id: conv_id.to_string(),
            sender_id: self.sender_id,
            client_msg_id: self.client_msg_id,
            timestamp_ms: self.created_at.timestamp_millis(),
            payload: MessagePayload {
                kind: MessageKind::from_code(&self.kind),
                content: self.content,
                attachment_key: self.attachment_key,
                mime: self.mime,
                duration_ms: self.duration_ms.map(|d| d as u32),
            },
        }
    }
}

/// Sync query row: like [`MessageRow`] plus tombstone information.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct SyncRow {
    pub id: i64,
    pub sender_id: String,
    pub client_msg_id: String,
    pub kind: String,
    pub content: Vec<u8>,
    pub attachment_key: Option<String>,
    pub mime: Option<String>,
    pub duration_ms: Option<i32>,
    pub created_at: DateTime<Utc>,
    pub deleted_at: Option<DateTime<Utc>>,
}

impl SyncRow {
    pub fn into_message(self) -> MessageRow {
        MessageRow {
            id: self.id,
            sender_id: self.sender_id,
            client_msg_id: self.client_msg_id,
            kind: self.kind,
            content: self.content,
            attachment_key: self.attachment_key,
            mime: self.mime,
            duration_ms: self.duration_ms,
            created_at: self.created_at,
        }
    }
}
