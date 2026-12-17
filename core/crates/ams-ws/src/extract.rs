use axum::extract::FromRequestParts;
use axum::http::header;
use axum::http::request::Parts;

use aura_common::auth::decode_token;
use aura_common::error::AppError;

use crate::state::AppState;

/// Authenticated caller extracted from `Authorization: Bearer <jwt>`.
pub struct AuthUser {
    pub user_id: String,
}

#[axum::async_trait]
impl FromRequestParts<AppState> for AuthUser {
    type Rejection = AppError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let header_value = parts
            .headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .ok_or(AppError::Unauthorized)?;
        let token = header_value
            .strip_prefix("Bearer ")
            .ok_or(AppError::Unauthorized)?;
        let claims = decode_token(token, &state.jwt_secret, &state.jwt_issuer)?;
        Ok(Self {
            user_id: claims.sub,
        })
    }
}
