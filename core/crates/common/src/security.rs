//! Shared HTTP response hardening for the core services.

use axum::http::{HeaderName, HeaderValue};
use axum::response::Response;
use axum::Router;

/// Adds baseline security headers to every response of a fully built router
/// (`Router<()>` after `.with_state(...)`). Existing headers are preserved.
pub fn harden(router: Router) -> Router {
    router.layer(axum::middleware::map_response(add_security_headers))
}

async fn add_security_headers(mut response: Response) -> Response {
    let headers = response.headers_mut();
    for (name, value) in [
        ("x-content-type-options", "nosniff"),
        ("x-frame-options", "DENY"),
        ("referrer-policy", "no-referrer"),
        (
            "permissions-policy",
            "geolocation=(), microphone=(), camera=()",
        ),
        (
            "strict-transport-security",
            "max-age=31536000; includeSubDomains",
        ),
    ] {
        let name = HeaderName::from_static(name);
        if !headers.contains_key(&name) {
            headers.insert(name, HeaderValue::from_static(value));
        }
    }
    response
}
