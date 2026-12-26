//! Komikumo Native Desktop (Tauri v2) backend.
//!
//! Provides `msync_native_fetch` — a CORS-free HTTP(S) client for Suwayomi, Komga, WebDAV,
//! GLC Drive, S3/R2, and BYOR source plugins with pooled TLS/HTTP2 connections and redirect SSRF protection.

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::sync::{Arc, OnceLock};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeFetchRequest {
    pub url: String,
    pub method: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub body_base64: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeFetchResponse {
    pub status: u16,
    pub content_type: String,
    pub body_base64: String,
    pub headers: HashMap<String, String>,
}

const MAX_REQUEST_BODY_BYTES: usize = 32 * 1024 * 1024;
const MAX_RESPONSE_BODY_BYTES: usize = 64 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;

static PUBLIC_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
static LAN_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn normalize_host(host: &str) -> String {
    host.trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, _, _] = v4.octets();
            a == 0
                || v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
                || (a == 100 && (64..=127).contains(&b))
                || (a == 198 && (b == 18 || b == 19))
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_private_ip(IpAddr::V4(v4));
            }
            let seg0 = v6.segments()[0];
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (seg0 & 0xfe00) == 0xfc00
                || (seg0 & 0xffc0) == 0xfe80
        }
    }
}

fn is_private_host(host: &str) -> bool {
    let lower = normalize_host(host);
    if lower.is_empty()
        || lower == "localhost"
        || lower.ends_with(".localhost")
        || lower.ends_with(".local")
        || lower.ends_with(".internal")
        || lower.ends_with(".home.arpa")
    {
        return true;
    }
    if let Ok(ip) = lower.parse::<IpAddr>() {
        return is_private_ip(ip);
    }
    false
}

async fn resolve_host_addrs(host: String) -> Result<Vec<SocketAddr>, std::io::Error> {
    tauri::async_runtime::spawn_blocking(move || {
        (host.as_str(), 0u16)
            .to_socket_addrs()
            .map(|iter| iter.collect::<Vec<_>>())
    })
    .await
    .map_err(|e| std::io::Error::other(e.to_string()))?
}

struct PublicOnlyResolver;

impl reqwest::dns::Resolve for PublicOnlyResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let target_host = normalize_host(name.as_str());
        Box::pin(async move {
            if is_private_host(&target_host) {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    format!("Blocked connection to private host: {target_host}"),
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            let addrs = resolve_host_addrs(target_host)
                .await
                .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?;
            if addrs.is_empty() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "DNS resolution returned no addresses",
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            if addrs.iter().any(|addr| is_private_ip(addr.ip())) {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "Blocked connection to DNS alias resolving to private/loopback address",
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

fn public_http_client() -> &'static reqwest::Client {
    PUBLIC_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(60))
            .redirect(reqwest::redirect::Policy::none())
            .dns_resolver(Arc::new(PublicOnlyResolver))
            .build()
            .expect("failed to initialize pooled public HTTP client")
    })
}

fn lan_http_client() -> &'static reqwest::Client {
    LAN_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(60))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("failed to initialize pooled LAN HTTP client")
    })
}

fn validate_http_url(url: &str) -> Result<reqwest::Url, String> {
    let trimmed = url.trim();
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("URL must not contain control characters".into());
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|e| format!("Invalid URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Only http:// and https:// URLs are permitted".into());
    }
    Ok(parsed)
}

fn validate_header(name: &str, value: &str) -> Result<(), String> {
    if name.trim().is_empty()
        || name
            .chars()
            .any(|c| c.is_control() || c == ':' || c.is_whitespace())
    {
        return Err(format!("Invalid HTTP header name: {name}"));
    }
    if value.chars().any(|c| c == '\r' || c == '\n' || c == '\0') {
        return Err(format!("Invalid HTTP header value for {name}"));
    }
    Ok(())
}

#[tauri::command]
async fn msync_native_fetch(req: NativeFetchRequest) -> Result<NativeFetchResponse, String> {
    let initial_url = validate_http_url(&req.url)?;
    let initial_host = normalize_host(
        initial_url
            .host_str()
            .ok_or_else(|| "URL is missing a host".to_string())?,
    );

    // Resolve non-LAN hostnames upfront so explicitly configured split-horizon LAN domains remain
    // reachable, while public endpoints use the pooled PublicOnlyResolver client to block private redirects.
    let initial_was_public = if is_private_host(&initial_host) {
        false
    } else {
        let initial_addrs = resolve_host_addrs(initial_host.clone())
            .await
            .map_err(|e| format!("DNS resolution failed for {initial_host}: {e}"))?;
        !initial_addrs.is_empty() && initial_addrs.iter().all(|a| !is_private_ip(a.ip()))
    };

    let mut current_method =
        reqwest::Method::from_bytes(req.method.trim().to_ascii_uppercase().as_bytes())
            .map_err(|e| format!("Invalid HTTP method: {e}"))?;

    let mut validated_headers: Vec<(String, String)> = Vec::with_capacity(req.headers.len());
    for (k, v) in &req.headers {
        validate_header(k, v)?;
        validated_headers.push((k.clone(), v.clone()));
    }

    let mut current_body: Option<Vec<u8>> = if let Some(ref b64) = req.body_base64 {
        let raw = BASE64
            .decode(b64.trim())
            .map_err(|e| format!("Invalid body base64: {e}"))?;
        if raw.len() > MAX_REQUEST_BODY_BYTES {
            return Err(format!(
                "Request body exceeds limit ({} bytes > {} bytes)",
                raw.len(),
                MAX_REQUEST_BODY_BYTES
            ));
        }
        Some(raw)
    } else {
        None
    };

    let client = if initial_was_public {
        public_http_client()
    } else {
        lan_http_client()
    };

    let initial_origin = initial_url.origin().ascii_serialization();
    let mut current_url = initial_url;
    let mut final_resp = None;

    for hop in 0..=MAX_REDIRECTS {
        let same_origin = current_url.origin().ascii_serialization() == initial_origin;
        let mut builder = client.request(current_method.clone(), current_url.clone());
        for (k, v) in &validated_headers {
            if !same_origin
                && (k.eq_ignore_ascii_case("authorization") || k.eq_ignore_ascii_case("cookie"))
            {
                continue;
            }
            builder = builder.header(k.as_str(), v.as_str());
        }
        if let Some(ref body) = current_body {
            builder = builder.body(body.clone());
        }

        let resp = builder.send().await.map_err(|e| e.to_string())?;
        if resp.status().is_redirection() {
            if let Some(loc_val) = resp.headers().get(reqwest::header::LOCATION) {
                if hop == MAX_REDIRECTS {
                    return Err("Too many redirects".into());
                }
                let loc_str = loc_val
                    .to_str()
                    .map_err(|_| "Invalid redirect Location header".to_string())?;
                let next_url = current_url
                    .join(loc_str.trim())
                    .map_err(|e| format!("Invalid redirect URL: {e}"))?;
                if !matches!(next_url.scheme(), "http" | "https") {
                    return Err("Blocked redirect to non-HTTP(S) scheme".into());
                }
                if current_url.scheme() == "https" && next_url.scheme() != "https" {
                    return Err("Blocked HTTPS-to-HTTP redirect downgrade".into());
                }
                if initial_was_public && next_url.host_str().is_none_or(is_private_host) {
                    return Err(
                        "Blocked redirect from public host to private/loopback address".into(),
                    );
                }
                let code = resp.status().as_u16();
                if matches!(code, 301 | 302 | 303)
                    && current_method != reqwest::Method::GET
                    && current_method != reqwest::Method::HEAD
                {
                    current_method = reqwest::Method::GET;
                    current_body = None;
                }
                current_url = next_url;
                continue;
            }
        }
        final_resp = Some(resp);
        break;
    }

    let mut resp = final_resp.ok_or_else(|| "Too many redirects".to_string())?;
    let status = resp.status().as_u16();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();
    if let Some(len) = resp.content_length() {
        if len as usize > MAX_RESPONSE_BODY_BYTES {
            return Err(format!(
                "Response exceeds limit ({len} bytes > {MAX_RESPONSE_BODY_BYTES} bytes)"
            ));
        }
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        if bytes.len().saturating_add(chunk.len()) > MAX_RESPONSE_BODY_BYTES {
            return Err(format!(
                "Response stream exceeded limit ({MAX_RESPONSE_BODY_BYTES} bytes)"
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    let mut resp_headers = HashMap::new();
    for name in [
        "content-type",
        "retry-after",
        "etag",
        "cache-control",
        "location",
        "content-length",
        "last-modified",
    ] {
        if let Some(val) = resp.headers().get(name).and_then(|v| v.to_str().ok()) {
            resp_headers.insert(name.to_string(), val.to_string());
        }
    }
    resp_headers
        .entry("content-type".to_string())
        .or_insert_with(|| content_type.clone());
    Ok(NativeFetchResponse {
        status,
        content_type,
        body_base64: BASE64.encode(bytes),
        headers: resp_headers,
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![msync_native_fetch])
        .run(tauri::generate_context!())
        .expect("error while running Komikumo Desktop");
}
