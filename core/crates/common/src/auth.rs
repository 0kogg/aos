use crate::error::AppError;
use jsonwebtoken::{decode, Algorithm, DecodingKey, Validation};
use serde::{Deserialize, Serialize};

/// JWT claims minted by the AIP (Cloudflare Workers) identity service.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Claims {
    /// user id (ULID)
    pub sub: String,
    /// session id
    pub sid: String,
    /// role: user | dev | admin | moderator
    pub role: String,
    /// access tier: free | gold
    #[serde(default)]
    pub tier: String,
    pub iss: String,
    pub iat: i64,
    pub exp: i64,
}

/// Verify an HS256 token. The shared secret is the same one configured in Workers.
pub fn decode_token(token: &str, secret: &str, issuer: &str) -> Result<Claims, AppError> {
    let mut validation = Validation::new(Algorithm::HS256);
    validation.set_issuer(&[issuer]);
    validation.validate_exp = true;
    validation.leeway = 30;

    let data = decode::<Claims>(
        token,
        &DecodingKey::from_secret(secret.as_bytes()),
        &validation,
    )
    .map_err(|_| AppError::Unauthorized)?;

    let claims = data.claims;
    if claims.sub.trim().is_empty() || claims.sid.trim().is_empty() {
        return Err(AppError::Unauthorized);
    }
    Ok(claims)
}

#[cfg(test)]
mod tests {
    use super::*;
    use jsonwebtoken::{encode, EncodingKey, Header};
    use std::time::{SystemTime, UNIX_EPOCH};

    const SECRET: &str = "test-secret-at-least-32-bytes-long!!";

    fn claims(exp_offset: i64) -> Claims {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_secs() as i64;
        Claims {
            sub: "01JUSER".into(),
            sid: "session-1".into(),
            role: "user".into(),
            tier: "free".into(),
            iss: "aurora".into(),
            iat: now,
            exp: now + exp_offset,
        }
    }

    fn token(claims: &Claims, secret: &str) -> String {
        encode(
            &Header::default(),
            claims,
            &EncodingKey::from_secret(secret.as_bytes()),
        )
        .expect("encode token")
    }

    #[test]
    fn accepts_valid_hs256_token() {
        let token = token(&claims(900), SECRET);
        let decoded = decode_token(&token, SECRET, "aurora").expect("decode");
        assert_eq!(decoded.sub, "01JUSER");
        assert_eq!(decoded.sid, "session-1");
        assert_eq!(decoded.role, "user");
    }

    #[test]
    fn rejects_wrong_secret_issuer_and_expired_tokens() {
        let good = claims(900);
        assert!(decode_token(
            &token(&good, SECRET),
            "wrong-secret-at-least-32-bytes!",
            "aurora"
        )
        .is_err());
        assert!(decode_token(&token(&good, SECRET), SECRET, "other-issuer").is_err());
        let expired = claims(-120);
        assert!(decode_token(&token(&expired, SECRET), SECRET, "aurora").is_err());
        assert!(decode_token("not-a-jwt", SECRET, "aurora").is_err());

        let mut empty_sub = claims(900);
        empty_sub.sub = "  ".into();
        assert!(decode_token(&token(&empty_sub, SECRET), SECRET, "aurora").is_err());
    }
}
