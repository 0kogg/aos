use redis::aio::ConnectionManager;

/// Connect to Redis and return a cloneable connection manager.
pub async fn connect_redis(url: &str) -> anyhow::Result<ConnectionManager> {
    let client = redis::Client::open(url)?;
    let manager = ConnectionManager::new(client).await?;
    Ok(manager)
}
