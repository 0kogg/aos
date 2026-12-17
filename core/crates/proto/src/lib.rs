//! Shared AMS wire protocol (binary, bincode-encoded).
//!
//! Every WebSocket frame is a single bincode-serialized [`ClientMsg`] (client → server)
//! or [`ServerMsg`] (server → client). No JSON on the hot path.

use bincode::Options;
use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u16 = 1;

/// Upper bound on one serialized WebSocket frame (also enforced by the server).
pub const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClientCaps {
    pub media: bool,
    pub mls: bool,
    pub max_frame: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum MessageKind {
    Text,
    Image,
    File,
    Audio,
    System,
    Reply,
}

impl MessageKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            MessageKind::Text => "text",
            MessageKind::Image => "image",
            MessageKind::File => "file",
            MessageKind::Audio => "audio",
            MessageKind::System => "system",
            MessageKind::Reply => "reply",
        }
    }

    pub fn from_code(s: &str) -> Self {
        match s {
            "image" => MessageKind::Image,
            "file" => MessageKind::File,
            "audio" => MessageKind::Audio,
            "system" => MessageKind::System,
            "reply" => MessageKind::Reply,
            _ => MessageKind::Text,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MessagePayload {
    pub kind: MessageKind,
    /// Opaque bytes: plaintext for unencrypted chats, MLS ciphertext for E2E chats.
    pub content: Vec<u8>,
    pub attachment_key: Option<String>,
    pub mime: Option<String>,
    pub duration_ms: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncCursor {
    pub conv_id: String,
    pub last_seq: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PresenceStatus {
    Online,
    Away,
    Busy,
    Offline,
}

impl PresenceStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            PresenceStatus::Online => "online",
            PresenceStatus::Away => "away",
            PresenceStatus::Busy => "busy",
            PresenceStatus::Offline => "offline",
        }
    }

    pub fn from_code(s: &str) -> Self {
        match s {
            "online" => PresenceStatus::Online,
            "away" => PresenceStatus::Away,
            "busy" => PresenceStatus::Busy,
            _ => PresenceStatus::Offline,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ClientMsg {
    Auth {
        token: String,
        device_id: String,
        capabilities: ClientCaps,
    },
    Send {
        conv_id: String,
        payload: MessagePayload,
        client_msg_id: String,
    },
    Read {
        conv_id: String,
        msg_id: String,
    },
    Typing {
        conv_id: String,
        typing: bool,
    },
    SyncRequest {
        conversations: Vec<SyncCursor>,
    },
    Ack {
        server_msg_ids: Vec<u64>,
    },
    Presence {
        status: PresenceStatus,
    },
    Ping {
        timestamp: u64,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WireMessage {
    pub id: u64,
    pub conv_id: String,
    pub sender_id: String,
    pub client_msg_id: String,
    pub timestamp_ms: i64,
    pub payload: MessagePayload,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadReceipt {
    pub conv_id: String,
    pub user_id: String,
    pub msg_id: String,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationDelta {
    pub conv_id: String,
    pub new_messages: Vec<WireMessage>,
    pub removed_msg_ids: Vec<u64>,
    pub last_seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ServerMsg {
    AuthOk {
        session_id: String,
        server_time_ms: i64,
        protocol: u16,
    },
    AuthErr {
        code: String,
        message: String,
    },
    Messages {
        messages: Vec<WireMessage>,
    },
    MessageEdited {
        message: WireMessage,
    },
    MessageDeleted {
        conv_id: String,
        msg_id: u64,
    },
    Receipts {
        receipts: Vec<ReadReceipt>,
    },
    Typing {
        conv_id: String,
        user_id: String,
        typing: bool,
    },
    SyncDelta {
        conversations: Vec<ConversationDelta>,
    },
    Presence {
        user_id: String,
        status: PresenceStatus,
        last_seen_ms: i64,
    },
    Error {
        client_msg_id: Option<String>,
        code: String,
        message: String,
    },
    Pong {
        timestamp: u64,
    },
}

pub fn encode<T: Serialize>(value: &T) -> Result<Vec<u8>, bincode::Error> {
    bincode::DefaultOptions::new()
        .with_fixint_encoding()
        .with_little_endian()
        .with_limit(MAX_FRAME_BYTES as u64)
        .serialize(value)
}

pub fn decode<'a, T: Deserialize<'a>>(bytes: &'a [u8]) -> Result<T, bincode::Error> {
    bincode::DefaultOptions::new()
        .with_fixint_encoding()
        .with_little_endian()
        .with_limit(MAX_FRAME_BYTES as u64)
        .reject_trailing_bytes()
        .deserialize(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text_payload(text: &str) -> MessagePayload {
        MessagePayload {
            kind: MessageKind::Text,
            content: text.as_bytes().to_vec(),
            attachment_key: None,
            mime: Some("text/plain".into()),
            duration_ms: None,
        }
    }

    #[test]
    fn client_send_roundtrip() {
        let msg = ClientMsg::Send {
            conv_id: "conv-1".into(),
            payload: text_payload("hello aurora"),
            client_msg_id: "c-1".into(),
        };
        let bytes = encode(&msg).expect("encode");
        let decoded: ClientMsg = decode(&bytes).expect("decode");
        match decoded {
            ClientMsg::Send {
                conv_id,
                payload,
                client_msg_id,
            } => {
                assert_eq!(conv_id, "conv-1");
                assert_eq!(client_msg_id, "c-1");
                assert_eq!(payload.kind, MessageKind::Text);
                assert_eq!(payload.content, b"hello aurora");
                assert_eq!(payload.mime.as_deref(), Some("text/plain"));
            }
            other => panic!("unexpected variant: {other:?}"),
        }
    }

    #[test]
    fn server_sync_delta_roundtrip() {
        let wire = WireMessage {
            id: 42,
            conv_id: "conv-1".into(),
            sender_id: "user-a".into(),
            client_msg_id: "c-1".into(),
            timestamp_ms: 1_700_000_000_000,
            payload: text_payload("ciphertext"),
        };
        let msg = ServerMsg::SyncDelta {
            conversations: vec![ConversationDelta {
                conv_id: "conv-1".into(),
                new_messages: vec![wire],
                removed_msg_ids: vec![7, 11],
                last_seq: 42,
            }],
        };
        let bytes = encode(&msg).expect("encode");
        let decoded: ServerMsg = decode(&bytes).expect("decode");
        match decoded {
            ServerMsg::SyncDelta { conversations } => {
                assert_eq!(conversations.len(), 1);
                let delta = &conversations[0];
                assert_eq!(delta.last_seq, 42);
                assert_eq!(delta.removed_msg_ids, vec![7, 11]);
                assert_eq!(delta.new_messages[0].id, 42);
                assert_eq!(delta.new_messages[0].timestamp_ms, 1_700_000_000_000);
            }
            other => panic!("unexpected variant: {other:?}"),
        }
    }

    #[test]
    fn server_edit_and_delete_roundtrip() {
        let edited = ServerMsg::MessageEdited {
            message: WireMessage {
                id: 5,
                conv_id: "c".into(),
                sender_id: "u".into(),
                client_msg_id: "k".into(),
                timestamp_ms: 1,
                payload: text_payload("edited"),
            },
        };
        let decoded: ServerMsg = decode(&encode(&edited).expect("encode")).expect("decode");
        assert!(matches!(decoded, ServerMsg::MessageEdited { message } if message.id == 5));

        let deleted = ServerMsg::MessageDeleted {
            conv_id: "c".into(),
            msg_id: 5,
        };
        let decoded: ServerMsg = decode(&encode(&deleted).expect("encode")).expect("decode");
        assert!(matches!(
            decoded,
            ServerMsg::MessageDeleted { msg_id: 5, .. }
        ));
    }

    #[test]
    fn ping_pong_and_presence_roundtrip() {
        let ping = ClientMsg::Ping { timestamp: 123 };
        let decoded: ClientMsg = decode(&encode(&ping).expect("encode")).expect("decode");
        assert!(matches!(decoded, ClientMsg::Ping { timestamp: 123 }));

        let pong = ServerMsg::Pong { timestamp: 123 };
        let decoded: ServerMsg = decode(&encode(&pong).expect("encode")).expect("decode");
        assert!(matches!(decoded, ServerMsg::Pong { timestamp: 123 }));
    }

    #[test]
    fn decode_rejects_trailing_bytes_and_empty_input() {
        let mut bytes = encode(&ClientMsg::Ping { timestamp: 1 }).expect("encode");
        bytes.push(0);
        assert!(decode::<ClientMsg>(&bytes).is_err());
        assert!(decode::<ClientMsg>(&[]).is_err());
    }

    #[test]
    fn decode_rejects_oversized_length_prefix() {
        // MessagePayload with a bogus Vec length of u64::MAX after the enum tag.
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&u64::MAX.to_le_bytes());
        assert!(decode::<MessagePayload>(&bytes).is_err());
    }

    #[test]
    fn encode_rejects_frames_over_limit() {
        let msg = ClientMsg::Send {
            conv_id: "c".into(),
            payload: MessagePayload {
                kind: MessageKind::Image,
                content: vec![0u8; MAX_FRAME_BYTES + 1],
                attachment_key: None,
                mime: None,
                duration_ms: None,
            },
            client_msg_id: "k".into(),
        };
        assert!(encode(&msg).is_err());
    }
}
