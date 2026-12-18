use aura_common::error::AppError;
use redis::aio::ConnectionManager;
use sqlx::PgPool;
use tokio::sync::broadcast;

/// A message fanned out to local WebSocket tasks. `conv_id` lets each socket
/// filter against the conversations it is a member of.
#[derive(Debug, Clone)]
pub struct Broadcast {
    pub conv_id: String,
    pub data: Vec<u8>,
}

#[derive(Clone)]
pub struct Hub {
    tx: broadcast::Sender<Broadcast>,
}

impl Hub {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(4096);
        Self { tx }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Broadcast> {
        self.tx.subscribe()
    }

    pub fn publish(&self, conv_id: String, data: Vec<u8>) {
        let _ = self.tx.send(Broadcast { conv_id, data });
    }
}

#[derive(Clone)]
pub struct AppState {
    pub db: PgPool,
    pub redis: ConnectionManager,
    pub redis_client: redis::Client,
    pub jwt_secret: String,
    pub jwt_issuer: String,
    pub push_ingest_secret: String,
    pub hub: Hub,
}

/// Publish a `ServerMsg` to every node watching `ams:conv:<conv_id>`.
pub async fn publish_to_conv(
    state: &AppState,
    conv_id: &str,
    msg: &aura_proto::ServerMsg,
) -> Result<(), AppError> {
    let bytes = aura_proto::encode(msg).map_err(AppError::internal)?;
    let mut conn = state.redis.clone();
    let channel = format!("ams:conv:{conv_id}");
    let _: i64 = redis::cmd("PUBLISH")
        .arg(channel)
        .arg(bytes)
        .query_async(&mut conn)
        .await?;
    Ok(())
}

/// Best-effort enqueue of a push notification job on the `ams:push` stream.
pub async fn enqueue_push(
    state: &AppState,
    conv_id: &str,
    message_id: i64,
    sender_id: &str,
) -> Result<(), AppError> {
    let mut conn = state.redis.clone();
    let job = serde_json::json!({
        "conv_id": conv_id,
        "message_id": message_id,
        "sender_id": sender_id,
        "preview": "New message",
    });
    let _: String = redis::cmd("XADD")
        .arg("ams:push")
        .arg("*")
        .arg("data")
        .arg(job.to_string())
        .query_async(&mut conn)
        .await?;
    Ok(())
}

/// Background task: subscribe to Redis and fan out to local sockets.
pub async fn run_subscriber(state: AppState) {
    loop {
        match subscribe_loop(&state).await {
            Ok(_) => tracing::warn!("redis subscriber exited; reconnecting"),
            Err(e) => tracing::error!(error = %e, "redis subscriber error"),
        }
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    }
}

async fn subscribe_loop(state: &AppState) -> anyhow::Result<()> {
    use futures_util::StreamExt;
    let mut pubsub = state.redis_client.get_async_pubsub().await?;
    pubsub.psubscribe("ams:conv:*").await?;
    let mut stream = pubsub.on_message();
    while let Some(msg) = stream.next().await {
        let channel = msg.get_channel_name().to_string();
        let conv_id = channel
            .strip_prefix("ams:conv:")
            .unwrap_or(&channel)
            .to_string();
        let payload: Vec<u8> = msg.get_payload_bytes().to_vec();
        state.hub.publish(conv_id, payload);
    }
    Ok(())
}
