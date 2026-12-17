//! Minimal S3 client using AWS Signature Version 4 (path-style).
//! Works against MinIO without pulling a full AWS SDK into the binary.

use anyhow::{anyhow, Result};
use chrono::Utc;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

type HmacSha256 = Hmac<Sha256>;

#[derive(Clone)]
pub struct S3Client {
    endpoint: String,
    scheme: String,
    access_key: String,
    secret_key: String,
    region: String,
    bucket: String,
    http: reqwest::Client,
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("hmac accepts any key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn percent_encode_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        let unreserved = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if unreserved {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

fn encode_path(path: &str) -> String {
    path.split('/')
        .map(percent_encode_segment)
        .collect::<Vec<_>>()
        .join("/")
}

impl S3Client {
    pub fn new(
        endpoint: impl Into<String>,
        scheme: impl Into<String>,
        access_key: impl Into<String>,
        secret_key: impl Into<String>,
        region: impl Into<String>,
        bucket: impl Into<String>,
    ) -> Self {
        Self {
            endpoint: endpoint.into(),
            scheme: scheme.into(),
            access_key: access_key.into(),
            secret_key: secret_key.into(),
            region: region.into(),
            bucket: bucket.into(),
            http: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(30))
                .build()
                .unwrap_or_else(|_| reqwest::Client::new()),
        }
    }

    pub fn bucket(&self) -> &str {
        &self.bucket
    }

    /// Best-effort bucket creation (PUT /{bucket} with an empty body).
    pub async fn ensure_bucket(&self) -> Result<()> {
        let path = format!("/{}", self.bucket);
        let response = self
            .request(
                reqwest::Method::PUT,
                &path,
                Some(Vec::new()),
                Some("application/octet-stream"),
            )
            .await?;
        ensure_success(response).await.map(|_| ())
    }

    /// Upload `body` to `key` inside the configured bucket.
    pub async fn put_object(&self, key: &str, body: Vec<u8>, content_type: &str) -> Result<()> {
        let path = format!("/{}/{}", self.bucket, encode_path(key));
        let response = self
            .request(reqwest::Method::PUT, &path, Some(body), Some(content_type))
            .await?;
        ensure_success(response).await.map(|_| ())
    }

    /// Download `key` from the configured bucket. Returns `None` if missing.
    pub async fn get_object(&self, key: &str) -> Result<Option<Vec<u8>>> {
        let path = format!("/{}/{}", self.bucket, encode_path(key));
        let response = self
            .request(reqwest::Method::GET, &path, None, None)
            .await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let response = ensure_success(response).await?;
        let bytes = response.bytes().await?.to_vec();
        Ok(Some(bytes))
    }

    /// Delete `key` from the configured bucket (idempotent).
    pub async fn delete_object(&self, key: &str) -> Result<()> {
        let path = format!("/{}/{}", self.bucket, encode_path(key));
        let response = self
            .request(reqwest::Method::DELETE, &path, None, None)
            .await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(());
        }
        ensure_success(response).await.map(|_| ())
    }

    async fn request(
        &self,
        method: reqwest::Method,
        canonical_path: &str,
        body: Option<Vec<u8>>,
        content_type: Option<&str>,
    ) -> Result<reqwest::Response> {
        let now = Utc::now();
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let date_stamp = now.format("%Y%m%d").to_string();
        let payload_hash = match &body {
            Some(bytes) => sha256_hex(bytes),
            None => sha256_hex(b""),
        };

        let canonical_headers = format!(
            "host:{}\nx-amz-content-sha256:{}\nx-amz-date:{}\n",
            self.endpoint, payload_hash, amz_date
        );
        let signed_headers = "host;x-amz-content-sha256;x-amz-date";

        let canonical_request = format!(
            "{}\n{}\n{}\n{}\n{}\n{}",
            method.as_str(),
            canonical_path,
            "",
            canonical_headers,
            signed_headers,
            payload_hash
        );

        let credential_scope = format!("{}/{}/s3/aws4_request", date_stamp, self.region);
        let string_to_sign = format!(
            "AWS4-HMAC-SHA256\n{}\n{}\n{}",
            amz_date,
            credential_scope,
            sha256_hex(canonical_request.as_bytes())
        );

        let mut secret_prefix = String::from("AWS4");
        secret_prefix.push_str(&self.secret_key);
        let k_date = hmac_sha256(secret_prefix.as_bytes(), date_stamp.as_bytes());
        let k_region = hmac_sha256(&k_date, self.region.as_bytes());
        let k_service = hmac_sha256(&k_region, b"s3");
        let k_signing = hmac_sha256(&k_service, b"aws4_request");
        let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));

        let authorization = format!(
            "AWS4-HMAC-SHA256 Credential={}/{}, SignedHeaders={}, Signature={}",
            self.access_key, credential_scope, signed_headers, signature
        );

        let url = format!("{}://{}{}", self.scheme, self.endpoint, canonical_path);
        let mut req = self
            .http
            .request(method, &url)
            .header("x-amz-date", &amz_date)
            .header("x-amz-content-sha256", &payload_hash)
            .header("Authorization", authorization);
        if let Some(ct) = content_type {
            req = req.header("Content-Type", ct);
        }
        if let Some(bytes) = body {
            req = req.body(bytes);
        }
        Ok(req.send().await?)
    }
}

async fn ensure_success(response: reqwest::Response) -> Result<reqwest::Response> {
    if response.status().is_success() {
        Ok(response)
    } else {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        Err(anyhow!("minio request failed: {} {}", status, text))
    }
}
