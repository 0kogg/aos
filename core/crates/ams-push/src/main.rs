mod providers;

use aura_common::{config::Config, db, init_tracing, redis_client};
use providers::{PushService, PushTarget};
use redis::aio::ConnectionManager;
use redis::streams::{StreamId, StreamReadOptions, StreamReadReply};
use redis::AsyncCommands;
use serde::Deserialize;
use sqlx::PgPool;

const STREAM: &str = "ams:push";
const GROUP: &str = "pushworkers";

#[derive(Debug, Deserialize)]
struct PushJob {
    conv_id: String,
    message_id: i64,
    sender_id: String,
    #[serde(default)]
    preview: Option<String>,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    init_tracing("ams-push");

    let config = Config::from_env()?;
    let db = db::connect_pg(config.require_database_url()?).await?;
    let redis = redis_client::connect_redis(config.require_redis_url()?).await?;
    let push = PushService::from_env()?;

    let mut conn = redis.clone();
    ensure_group(&mut conn).await?;

    let consumer = std::env::var("PUSH_CONSUMER_NAME").unwrap_or_else(|_| "ams-push-1".to_string());
    tracing::info!(consumer = %consumer, "ams-push worker started");

    loop {
        match read_batch(&mut conn, &consumer).await {
            Ok(entries) => {
                for entry in entries {
                    let data: Option<String> = entry.get("data");
                    let Some(data) = data else { continue };
                    match serde_json::from_str::<PushJob>(&data) {
                        Ok(job) => {
                            if let Err(e) = process_job(&push, &db, &job).await {
                                tracing::warn!(error = %e, "push job failed");
                            }
                        }
                        Err(e) => tracing::warn!(error = %e, "dropping malformed push job"),
                    }
                    acknowledge(&mut conn, &entry.id).await;
                }
            }
            Err(e) => {
                tracing::warn!(error = %e, "xreadgroup failed; retrying");
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            }
        }
    }
}

async fn ensure_group(conn: &mut ConnectionManager) -> anyhow::Result<()> {
    let result: redis::RedisResult<String> = redis::cmd("XGROUP")
        .arg("CREATE")
        .arg(STREAM)
        .arg(GROUP)
        .arg("0")
        .arg("MKSTREAM")
        .query_async(conn)
        .await;
    match result {
        Ok(_) => Ok(()),
        Err(e) if e.to_string().contains("BUSYGROUP") => Ok(()),
        Err(e) => Err(e.into()),
    }
}

async fn read_batch(
    conn: &mut ConnectionManager,
    consumer: &str,
) -> redis::RedisResult<Vec<StreamId>> {
    let opts = StreamReadOptions::default()
        .group(GROUP, consumer)
        .count(100)
        .block(2000);
    let keys = [STREAM];
    let ids = [">"];
    let reply: StreamReadReply = conn.xread_options(&keys, &ids, &opts).await?;
    let mut out = Vec::new();
    for key in reply.keys {
        out.extend(key.ids);
    }
    Ok(out)
}

async fn acknowledge(conn: &mut ConnectionManager, id: &str) {
    let _: redis::RedisResult<i64> = redis::cmd("XACK")
        .arg(STREAM)
        .arg(GROUP)
        .arg(id)
        .query_async(conn)
        .await;
}

async fn process_job(push: &PushService, db: &PgPool, job: &PushJob) -> anyhow::Result<()> {
    let recipients: Vec<(String, String)> = sqlx::query_as(
        "SELECT t.platform, t.token
         FROM ams_push_tokens t
         JOIN ams_conversation_members m ON m.user_id = t.user_id
         WHERE m.conversation_id = $1 AND t.user_id <> $2 AND t.active = true",
    )
    .bind(&job.conv_id)
    .bind(&job.sender_id)
    .fetch_all(db)
    .await?;

    let body = job
        .preview
        .clone()
        .filter(|p| !p.is_empty())
        .unwrap_or_else(|| "New message".to_string());

    for (platform, token) in recipients {
        let target = PushTarget {
            platform,
            token,
            title: "Aurora".to_string(),
            body: body.clone(),
            conv_id: job.conv_id.clone(),
            message_id: job.message_id,
            sender_id: job.sender_id.clone(),
        };
        if let Err(e) = push.send(&target).await {
            tracing::warn!(error = %e, "push send failed");
        }
    }
    Ok(())
}
