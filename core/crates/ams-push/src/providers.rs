use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, Result};
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use reqwest::Client;
use serde::Serialize;
use serde_json::{json, Value};

fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// One notification to deliver to a single device token.
#[derive(Debug, Clone)]
pub struct PushTarget {
    pub platform: String,
    pub token: String,
    pub title: String,
    pub body: String,
    pub conv_id: String,
    pub message_id: i64,
    pub sender_id: String,
    pub data: Option<serde_json::Value>,
}

#[derive(Default)]
struct FcmState {
    access_token: Option<String>,
    expires_at: i64,
}

struct Fcm {
    project_id: String,
    client_email: String,
    private_key: String,
    token_uri: String,
    state: Mutex<FcmState>,
}

#[derive(Default)]
struct ApnsState {
    jwt: Option<String>,
    expires_at: i64,
}

struct Apns {
    team_id: String,
    key_id: String,
    key_pem: String,
    topic: String,
    base_url: String,
    state: Mutex<ApnsState>,
}

pub struct PushService {
    http: Client,
    fcm: Option<Fcm>,
    apns: Option<Apns>,
    redis: redis::aio::ConnectionManager,
}

#[derive(Serialize)]
struct FcmClaims {
    iss: String,
    scope: String,
    aud: String,
    iat: i64,
    exp: i64,
}

#[derive(Serialize)]
struct ApnsClaims {
    iss: String,
    iat: i64,
}

impl PushService {
    /// Build the provider set from environment variables. Providers that are not
    /// configured are simply skipped (the others still work).
    pub fn from_env(redis: redis::aio::ConnectionManager) -> Result<Self> {
        let http = Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .build()?;

        let fcm = Self::load_fcm()?;
        let apns = Self::load_apns()?;

        Ok(Self {
            http,
            fcm,
            apns,
            redis,
        })
    }

    fn load_fcm() -> Result<Option<Fcm>> {
        let raw = match (
            std::env::var("FCM_SERVICE_ACCOUNT_JSON").ok(),
            std::env::var("FCM_SERVICE_ACCOUNT_FILE").ok(),
        ) {
            (Some(json), _) if !json.is_empty() => json,
            (_, Some(path)) if !path.is_empty() => std::fs::read_to_string(&path)?,
            _ => return Ok(None),
        };
        let value: Value = serde_json::from_str(&raw)?;
        let project_id = std::env::var("FCM_PROJECT_ID")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| {
                value
                    .get("project_id")
                    .and_then(|v| v.as_str())
                    .map(String::from)
            })
            .ok_or_else(|| anyhow!("FCM project id missing"))?;
        let client_email = value
            .get("client_email")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("FCM client_email missing"))?
            .to_string();
        let private_key = value
            .get("private_key")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("FCM private_key missing"))?
            .to_string();
        let token_uri = value
            .get("token_uri")
            .and_then(|v| v.as_str())
            .unwrap_or("https://oauth2.googleapis.com/token")
            .to_string();
        Ok(Some(Fcm {
            project_id,
            client_email,
            private_key,
            token_uri,
            state: Mutex::new(FcmState::default()),
        }))
    }

    fn load_apns() -> Result<Option<Apns>> {
        let (team_id, key_id, topic) = match (
            std::env::var("APNS_TEAM_ID").ok(),
            std::env::var("APNS_KEY_ID").ok(),
            std::env::var("APNS_TOPIC").ok(),
        ) {
            (Some(t), Some(k), Some(topic)) if !t.is_empty() && !k.is_empty() => (t, k, topic),
            _ => return Ok(None),
        };
        let key_pem = match (
            std::env::var("APNS_KEY_PEM").ok(),
            std::env::var("APNS_KEY_FILE").ok(),
        ) {
            (Some(pem), _) if !pem.is_empty() => pem,
            (_, Some(path)) if !path.is_empty() => std::fs::read_to_string(&path)?,
            _ => return Ok(None),
        };
        let base_url = match std::env::var("APNS_ENV").as_deref() {
            Ok("development") => "https://api.sandbox.push.apple.com",
            _ => "https://api.push.apple.com",
        }
        .to_string();
        Ok(Some(Apns {
            team_id,
            key_id,
            key_pem,
            topic,
            base_url,
            state: Mutex::new(ApnsState::default()),
        }))
    }

    pub async fn send(&self, target: &PushTarget) -> Result<()> {
        match target.platform.as_str() {
            "android" => match &self.fcm {
                Some(fcm) => self.send_fcm(fcm, target).await,
                None => {
                    tracing::debug!("FCM not configured; dropping android push");
                    Ok(())
                }
            },
            "ios" => match &self.apns {
                Some(apns) => self.send_apns(apns, target).await,
                None => {
                    tracing::debug!("APNs not configured; dropping ios push");
                    Ok(())
                }
            },
            "unifiedpush" => self.send_unifiedpush(target).await,
            "aurora-desktop" | "aurora-web" => self.send_user_notification(target).await,
            other => {
                tracing::warn!(platform = other, "no push provider for platform; dropping");
                Ok(())
            }
        }
    }

    async fn fcm_access_token(&self, fcm: &Fcm) -> Result<String> {
        {
            let state = fcm.state.lock().unwrap();
            if let Some(token) = &state.access_token {
                if state.expires_at > unix_now() + 60 {
                    return Ok(token.clone());
                }
            }
        }

        let now = unix_now();
        let claims = FcmClaims {
            iss: fcm.client_email.clone(),
            scope: "https://www.googleapis.com/auth/firebase.messaging".into(),
            aud: fcm.token_uri.clone(),
            iat: now,
            exp: now + 3600,
        };
        let encoding_key = EncodingKey::from_rsa_pem(fcm.private_key.as_bytes())?;
        let assertion = encode(&Header::new(Algorithm::RS256), &claims, &encoding_key)?;
        tracing::debug!(assertion_len = assertion.len(), "prepared fcm jwt");

        let response = self
            .http
            .post(&fcm.token_uri)
            .form(&[
                ("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer"),
                ("assertion", assertion.as_str()),
            ])
            .send()
            .await?;
        let status = response.status();
        let body: Value = response.json().await?;
        if !status.is_success() {
            return Err(anyhow!("FCM token exchange failed: {} {}", status, body));
        }
        let token = body
            .get("access_token")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("FCM token missing in response"))?
            .to_string();
        let expires_in = body
            .get("expires_in")
            .and_then(|v| v.as_i64())
            .unwrap_or(3600);

        let mut state = fcm.state.lock().unwrap();
        state.access_token = Some(token.clone());
        state.expires_at = now + expires_in;
        Ok(token)
    }

    async fn send_fcm(&self, fcm: &Fcm, target: &PushTarget) -> Result<()> {
        let access_token = self.fcm_access_token(fcm).await?;
        let url = format!(
            "https://fcm.googleapis.com/v1/projects/{}/messages:send",
            fcm.project_id
        );
        let payload = json!({
            "message": {
                "token": target.token,
                "notification": { "title": target.title, "body": target.body },
                "data": {
                    "type": "message",
                    "conv_id": target.conv_id,
                    "message_id": target.message_id.to_string(),
                    "sender_id": target.sender_id,
                },
                "android": { "priority": "HIGH" }
            }
        });
        let response = self
            .http
            .post(&url)
            .bearer_auth(access_token)
            .json(&payload)
            .send()
            .await?;
        if response.status().is_success() {
            return Ok(());
        }
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        // Token invalid / unregistered: surface as a non-fatal error.
        if status.as_u16() == 404 || status.as_u16() == 400 {
            return Err(anyhow!("FCM rejected token: {} {}", status, text));
        }
        Err(anyhow!("FCM send failed: {} {}", status, text))
    }

    async fn apns_jwt(&self, apns: &Apns) -> Result<String> {
        {
            let state = apns.state.lock().unwrap();
            if let Some(jwt) = &state.jwt {
                if state.expires_at > unix_now() + 60 {
                    return Ok(jwt.clone());
                }
            }
        }
        let now = unix_now();
        let claims = ApnsClaims {
            iss: apns.team_id.clone(),
            iat: now,
        };
        let mut header = Header::new(Algorithm::ES256);
        header.kid = Some(apns.key_id.clone());
        let encoding_key = EncodingKey::from_ec_pem(apns.key_pem.as_bytes())?;
        let jwt = encode(&header, &claims, &encoding_key)?;

        let mut state = apns.state.lock().unwrap();
        state.jwt = Some(jwt.clone());
        state.expires_at = now + 3000;
        Ok(jwt)
    }

    async fn send_apns(&self, apns: &Apns, target: &PushTarget) -> Result<()> {
        let jwt = self.apns_jwt(apns).await?;
        let url = format!("{}/3/device/{}", apns.base_url, target.token);
        let payload = json!({
            "aps": {
                "alert": { "title": target.title, "body": target.body },
                "sound": "default"
            },
            "conv_id": target.conv_id,
            "message_id": target.message_id.to_string(),
            "sender_id": target.sender_id,
        });
        let response = self
            .http
            .post(&url)
            .header("authorization", format!("bearer {jwt}"))
            .header("apns-topic", &apns.topic)
            .header("apns-push-type", "alert")
            .json(&payload)
            .send()
            .await?;
        if response.status().is_success() {
            return Ok(());
        }
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        Err(anyhow!("APNs send failed: {} {}", status, text))
    }

    async fn send_user_notification(&self, target: &PushTarget) -> Result<()> {
        let payload = serde_json::json!({
            "type": "notification",
            "title": target.title,
            "body": target.body,
            "app_id": target.conv_id,
            "sender_id": target.sender_id,
            "data": target.data,
        });
        let mut conn = self.redis.clone();
        let _: i64 = redis::cmd("PUBLISH")
            .arg(format!("ams:user:{}", target.token))
            .arg(payload.to_string())
            .query_async(&mut conn)
            .await?;
        Ok(())
    }

    async fn send_unifiedpush(&self, target: &PushTarget) -> Result<()> {
        let url = validate_unifiedpush_url(&target.token)?;
        let addr = resolve_public_target(&url).await?;
        let host = url
            .host_str()
            .ok_or_else(|| anyhow!("unifiedpush url missing host"))?
            .to_string();
        // Pin the checked address, refuse redirects, and use a short timeout so
        // a registered endpoint cannot pivot SSRF into the Docker/host network.
        let client = Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::none())
            .resolve(&host, addr)
            .build()?;
        let payload = json!({
            "title": target.title,
            "body": target.body,
            "conv_id": target.conv_id,
            "message_id": target.message_id.to_string(),
            "sender_id": target.sender_id,
        });
        let response = client.post(url).json(&payload).send().await?;
        if !response.status().is_success() {
            let status = response.status();
            return Err(anyhow!("UnifiedPush POST failed: {}", status));
        }
        Ok(())
    }
}

fn validate_unifiedpush_url(raw: &str) -> Result<reqwest::Url> {
    if raw.len() > 1024 {
        return Err(anyhow!("unifiedpush endpoint url too long"));
    }
    let url = reqwest::Url::parse(raw).map_err(|_| anyhow!("invalid unifiedpush endpoint url"))?;
    if url.scheme() != "https" {
        return Err(anyhow!("unifiedpush endpoint must use https"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(anyhow!("unifiedpush endpoint must not embed credentials"));
    }
    if url.host_str().is_none() {
        return Err(anyhow!("unifiedpush endpoint missing host"));
    }
    Ok(url)
}

async fn resolve_public_target(url: &reqwest::Url) -> Result<std::net::SocketAddr> {
    let host = url
        .host_str()
        .ok_or_else(|| anyhow!("unifiedpush url missing host"))?;
    let port = url
        .port_or_known_default()
        .ok_or_else(|| anyhow!("unifiedpush url missing port"))?;
    let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host, port)).await?.collect();
    if addrs.is_empty() {
        return Err(anyhow!("unifiedpush host did not resolve"));
    }
    if addrs.iter().any(|addr| !is_public_ip(addr.ip())) {
        return Err(anyhow!(
            "unifiedpush endpoint resolves to a non-public address"
        ));
    }
    Ok(addrs[0])
}

/// Rejects loopback, private, link-local, CGNAT, multicast and other
/// non-global addresses so push endpoints cannot target internal services.
pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_ipv4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public_ipv4(v4);
            }
            let seg = v6.segments();
            if v6.is_unspecified() || v6.is_loopback() || v6.is_multicast() {
                return false;
            }
            // fc00::/7 unique-local, fe80::/10 link-local, 2001:db8::/32 docs.
            if (seg[0] & 0xfe00) == 0xfc00
                || (seg[0] & 0xffc0) == 0xfe80
                || (seg[0] == 0x2001 && seg[1] == 0x0db8)
            {
                return false;
            }
            true
        }
    }
}

fn is_public_ipv4(ip: std::net::Ipv4Addr) -> bool {
    let o = ip.octets();
    if ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_unspecified()
        || ip.is_multicast()
        || o[0] == 0
        || o[0] >= 240
        || (o[0] == 100 && (o[1] & 0xc0) == 64) // 100.64.0.0/10 CGNAT
        || (o[0] == 192 && o[1] == 0 && o[2] == 0) // 192.0.0.0/24 IETF
        || (o[0] == 198 && (o[1] & 0xfe) == 18)
    // 198.18.0.0/15 benchmarking
    {
        return false;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(raw: &str) -> IpAddr {
        raw.parse().expect("test ip")
    }

    #[test]
    fn blocks_internal_addresses() {
        for raw in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.5",
            "192.168.1.10",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "255.255.255.255",
            "224.0.0.1",
            "::1",
            "::",
            "fc00::1",
            "fd12:3456::1",
            "fe80::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
        ] {
            assert!(!is_public_ip(ip(raw)), "expected {raw} to be blocked");
        }
    }

    #[test]
    fn allows_public_addresses() {
        for raw in [
            "1.1.1.1",
            "8.8.8.8",
            "93.184.216.34",
            "2606:4700:4700::1111",
        ] {
            assert!(is_public_ip(ip(raw)), "expected {raw} to be public");
        }
    }

    #[test]
    fn unifiedpush_url_validation() {
        assert!(validate_unifiedpush_url("https://push.example.com/up/abc").is_ok());
        assert!(validate_unifiedpush_url("http://push.example.com/up/abc").is_err());
        assert!(validate_unifiedpush_url("https://user:pass@push.example.com/x").is_err());
        assert!(validate_unifiedpush_url("ftp://push.example.com/x").is_err());
        assert!(validate_unifiedpush_url("not a url").is_err());
        assert!(
            validate_unifiedpush_url(&format!("https://a.example/{}", "x".repeat(1100))).is_err()
        );
    }
}
