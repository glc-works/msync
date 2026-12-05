//! MSync Native Desktop (Tauri v2) backend.
//!
//! Provides:
//! 1. `msync_native_fetch` — CORS-free HTTP(S) client for Suwayomi, Komga, WebDAV, GLC Drive, and S3/R2
//!    (strictly allowing only `http://` and `https://` schemes).
//! 2. `msync_compact_downloads` — direct crash-safe Mihon loose-folder -> `.cbz` compaction on disk
//!    with `ComicInfo.xml` + `msync.json`.
//! 3. `msync_pair_downloads_dir` — recursive local download scanner & pairing against `CanonicalWork`s.

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use msync_canon::{CanonicalWork, ChapterNumberNormalizer};
use msync_migrate::{
    compact_loose_folder_to_cbz, scan_and_pair_downloads_dir, ChapterArchiveMeta, PairedDownload,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

const IMAGE_EXTS: &[&str] = &["jpg", "jpeg", "png", "webp", "gif", "avif", "bmp"];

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
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactSummary {
    pub compacted_chapters: usize,
    pub deleted_source_folders: bool,
    pub archives: Vec<String>,
}

const MAX_REQUEST_BODY_BYTES: usize = 32 * 1024 * 1024;
const MAX_RESPONSE_BODY_BYTES: usize = 64 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;

fn validate_http_url(url: &str) -> Result<(), String> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://")) {
        return Err("Only http:// and https:// URLs are permitted".into());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("URL must not contain control characters".into());
    }
    Ok(())
}

fn validate_header(name: &str, value: &str) -> Result<(), String> {
    if name.trim().is_empty()
        || name.chars().any(|c| c.is_control() || c == ':' || c.is_whitespace())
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
    validate_http_url(&req.url)?;
    let method = reqwest::Method::from_bytes(req.method.trim().to_ascii_uppercase().as_bytes())
        .map_err(|e| format!("Invalid HTTP method: {e}"))?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::limited(MAX_REDIRECTS))
        .build()
        .map_err(|e| e.to_string())?;

    let mut builder = client.request(method, req.url.trim());
    for (k, v) in &req.headers {
        validate_header(k, v)?;
        builder = builder.header(k.as_str(), v.as_str());
    }
    if let Some(ref b64) = req.body_base64 {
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
        builder = builder.body(raw);
    }

    let mut resp = builder.send().await.map_err(|e| e.to_string())?;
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
    Ok(NativeFetchResponse {
        status,
        content_type,
        body_base64: BASE64.encode(bytes),
    })
}

fn is_image_file(path: &Path) -> bool {
    path.is_file()
        && path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|ext| IMAGE_EXTS.contains(&ext.to_ascii_lowercase().as_str()))
}

fn collect_loose_dirs(dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    let entries = fs::read_dir(dir).map_err(|e| format!("read_dir {}: {e}", dir.display()))?;
    let mut has_images = false;
    let mut subdirs = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let file_type = entry.file_type().map_err(|e| e.to_string())?;
        // Never follow symlinks during recursive download directory traversal.
        if file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        if file_type.is_dir() {
            subdirs.push(path);
        } else if file_type.is_file() && is_image_file(&path) {
            has_images = true;
        }
    }
    if has_images {
        out.push(dir.to_path_buf());
    }
    subdirs.sort();
    for sub in subdirs {
        collect_loose_dirs(&sub, out)?;
    }
    Ok(())
}

#[tauri::command]
fn msync_compact_downloads(root_dir: String, delete_source: bool) -> Result<CompactSummary, String> {
    let root = Path::new(&root_dir);
    if !root.is_dir() {
        return Err(format!("Directory does not exist: {root_dir}"));
    }
    let mut chapter_dirs = Vec::new();
    collect_loose_dirs(root, &mut chapter_dirs)?;
    let mut archives = Vec::new();

    for dir in chapter_dirs {
        let chapter_title = dir
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("Chapter")
            .to_string();
        let series_title = dir
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str())
            .map(ToString::to_string);
        let parsed = ChapterNumberNormalizer::parse(&chapter_title, None);
        let mut target_cbz = dir.clone();
        target_cbz.set_file_name(format!("{chapter_title}.cbz"));
        if target_cbz.exists() {
            continue;
        }
        let meta = ChapterArchiveMeta {
            work_id: None,
            series_title,
            chapter_title: Some(chapter_title),
            chapter_number: parsed.number,
            source_id: None,
            chapter_url: None,
            canonical_tags: Vec::new(),
        };
        let res = compact_loose_folder_to_cbz(&dir, &target_cbz, Some(&meta), delete_source)
            .map_err(|e| e.to_string())?;
        archives.push(res.cbz_path.display().to_string());
    }

    Ok(CompactSummary {
        compacted_chapters: archives.len(),
        deleted_source_folders: delete_source,
        archives,
    })
}

#[tauri::command]
fn msync_pair_downloads_dir(
    root_dir: String,
    works_json: String,
) -> Result<Vec<PairedDownload>, String> {
    let works: Vec<CanonicalWork> =
        serde_json::from_str(&works_json).map_err(|e| format!("Invalid works JSON: {e}"))?;
    scan_and_pair_downloads_dir(Path::new(&root_dir), &works).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            msync_native_fetch,
            msync_compact_downloads,
            msync_pair_downloads_dir,
        ])
        .run(tauri::generate_context!())
        .expect("error while running MSync Desktop");
}
