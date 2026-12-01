use serde::{Deserialize, Serialize};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};

static CRASH_LOG_DIR: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

fn crash_dir_cell() -> &'static Mutex<Option<PathBuf>> {
    CRASH_LOG_DIR.get_or_init(|| Mutex::new(None))
}

fn fallback_appdata_dir() -> Option<PathBuf> {
    if let Some(appdata) = std::env::var_os("APPDATA") {
        return Some(PathBuf::from(appdata).join("Andromeda"));
    }
    std::env::var_os("USERPROFILE")
        .map(|home| PathBuf::from(home).join("AppData").join("Roaming").join("Andromeda"))
}

pub fn resolve_persistent_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .ok()
        .or_else(fallback_appdata_dir)
        .ok_or_else(|| "Unable to resolve app_config_dir".to_string())?;
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create config dir: {e}"))?;
    Ok(dir)
}

pub fn append_crash_log(message: &str) {
    let dir = crash_dir_cell()
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
        .or_else(fallback_appdata_dir);

    let Some(dir) = dir else {
        return;
    };
    if fs::create_dir_all(&dir).is_err() {
        return;
    }

    let path = dir.join("crash.log");
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default();

    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "[unix:{ts}] {message}");
    }
}

pub fn install_early_crash_logger() {
    if let Ok(mut guard) = crash_dir_cell().lock() {
        if guard.is_none() {
            *guard = fallback_appdata_dir();
        }
    }

    std::panic::set_hook(Box::new(|info| {
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "unknown".to_string());
        let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
            (*s).to_string()
        } else if let Some(s) = info.payload().downcast_ref::<String>() {
            s.clone()
        } else {
            "non-string panic payload".to_string()
        };
        append_crash_log(&format!("PANIC at {location}: {payload}"));
    }));
}

pub fn update_crash_logger_dir(app: &AppHandle) {
    if let Ok(dir) = resolve_persistent_dir(app) {
        if let Ok(mut guard) = crash_dir_cell().lock() {
            *guard = Some(dir);
        }
    }
}

// ---------------------------------------------------------------------------
// Компактный Base64 encode/decode без внешних зависимостей (работает offline)
// ---------------------------------------------------------------------------

const B64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(B64_TABLE[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64_TABLE[((n >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(B64_TABLE[(n & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn b64_val(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let mut vals: Vec<u8> = Vec::with_capacity(input.len());
    let mut pad = 0usize;
    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            pad += 1;
            vals.push(0);
        } else if let Some(v) = b64_val(b) {
            vals.push(v);
        } else {
            return Err("Invalid base64 character".to_string());
        }
    }
    if !vals.len().is_multiple_of(4) {
        return Err("Invalid base64 length".to_string());
    }
    let mut out = Vec::with_capacity((vals.len() / 4) * 3);
    for chunk in vals.as_chunks::<4>().0 {
        let n = ((chunk[0] as u32) << 18)
            | ((chunk[1] as u32) << 12)
            | ((chunk[2] as u32) << 6)
            | (chunk[3] as u32);
        out.push(((n >> 16) & 0xff) as u8);
        out.push(((n >> 8) & 0xff) as u8);
        out.push((n & 0xff) as u8);
    }
    if pad > 0 && out.len() >= pad {
        out.truncate(out.len() - pad);
    }
    Ok(out)
}

fn parse_data_url(data_url: &str) -> Option<(String, Vec<u8>)> {
    let rest = data_url.strip_prefix("data:")?;
    let (header, b64) = rest.split_once(";base64,")?;
    let mime = header.trim().to_ascii_lowercase();
    if !mime.starts_with("image/") {
        return None;
    }
    let bytes = base64_decode(b64).ok()?;
    Some((mime, bytes))
}

fn ext_for_mime(mime: &str) -> &'static str {
    let lower = mime.to_ascii_lowercase();
    if lower.contains("gif") {
        "gif"
    } else if lower.contains("webp") {
        "webp"
    } else if lower.contains("png") {
        "png"
    } else {
        "jpg"
    }
}

fn sanitize_pubkey_slug(pubkey: &str) -> String {
    let clean: String = pubkey
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .take(16)
        .collect();
    if clean.is_empty() {
        "default".to_string()
    } else {
        clean.to_ascii_lowercase()
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistentAvatarSavePayload {
    pub pubkey: String,
    pub hosted_url: Option<String>,
    pub data_url: Option<String>,
    pub mime_type: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredAvatarMeta {
    pubkey: String,
    hosted_url: Option<String>,
    file_name: Option<String>,
    mime_type: Option<String>,
    updated_at: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistentAvatarRecord {
    pub pubkey: String,
    pub hosted_url: Option<String>,
    pub data_url: Option<String>,
    pub mime_type: Option<String>,
    pub updated_at: u64,
}

fn remove_old_avatar_files(avatars_dir: &Path, slug: &str) {
    for ext in ["gif", "webp", "png", "jpg"] {
        let candidate = avatars_dir.join(format!("avatar_{slug}.{ext}"));
        if candidate.exists() {
            let _ = fs::remove_file(candidate);
        }
    }
}

pub fn save_persistent_avatar(
    app: &AppHandle,
    payload: PersistentAvatarSavePayload,
) -> Result<PersistentAvatarRecord, String> {
    let base_dir = resolve_persistent_dir(app)?;
    let avatars_dir = base_dir.join("avatars");
    fs::create_dir_all(&avatars_dir)
        .map_err(|e| format!("Failed to create avatars directory: {e}"))?;

    let slug = sanitize_pubkey_slug(&payload.pubkey);
    let mut saved_file_name: Option<String> = None;
    let mut resolved_mime = payload.mime_type.clone();
    let mut returned_data_url = payload.data_url.clone();

    if let Some(ref raw_data_url) = payload.data_url {
        if let Some((mime, bytes)) = parse_data_url(raw_data_url) {
            if bytes.len() <= 4 * 1024 * 1024 {
                remove_old_avatar_files(&avatars_dir, &slug);
                let ext = ext_for_mime(&mime);
                let file_name = format!("avatar_{slug}.{ext}");
                let file_path = avatars_dir.join(&file_name);
                fs::write(&file_path, &bytes)
                    .map_err(|e| format!("Failed to write avatar file: {e}"))?;
                saved_file_name = Some(file_name);
                resolved_mime = Some(mime);
            } else {
                returned_data_url = None;
            }
        }
    }

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or_default();

    let meta = StoredAvatarMeta {
        pubkey: payload.pubkey.clone(),
        hosted_url: payload.hosted_url.clone(),
        file_name: saved_file_name,
        mime_type: resolved_mime.clone(),
        updated_at: now_ms,
    };

    let meta_path = base_dir.join("avatar_meta.json");
    let serialized = serde_json::to_string_pretty(&meta)
        .map_err(|e| format!("Failed to serialize avatar metadata: {e}"))?;
    fs::write(&meta_path, serialized)
        .map_err(|e| format!("Failed to write avatar metadata: {e}"))?;

    Ok(PersistentAvatarRecord {
        pubkey: meta.pubkey,
        hosted_url: meta.hosted_url,
        data_url: returned_data_url,
        mime_type: meta.mime_type,
        updated_at: meta.updated_at,
    })
}

pub fn load_persistent_avatar(
    app: &AppHandle,
    expected_pubkey: Option<String>,
) -> Result<Option<PersistentAvatarRecord>, String> {
    let base_dir = resolve_persistent_dir(app)?;
    let meta_path = base_dir.join("avatar_meta.json");
    if !meta_path.exists() {
        return Ok(None);
    }

    let raw = fs::read_to_string(&meta_path)
        .map_err(|e| format!("Failed to read avatar metadata: {e}"))?;
    let meta: StoredAvatarMeta = match serde_json::from_str(&raw) {
        Ok(m) => m,
        Err(_) => return Ok(None),
    };

    if let Some(ref pk) = expected_pubkey {
        if !pk.is_empty() && !meta.pubkey.eq_ignore_ascii_case(pk) {
            return Ok(None);
        }
    }

    let mut data_url: Option<String> = None;
    if let Some(ref file_name) = meta.file_name {
        let file_path = base_dir.join("avatars").join(file_name);
        if file_path.exists() {
            if let Ok(bytes) = fs::read(&file_path) {
                if !bytes.is_empty() && bytes.len() <= 4 * 1024 * 1024 {
                    let mime = meta
                        .mime_type
                        .clone()
                        .unwrap_or_else(|| "image/webp".to_string());
                    data_url = Some(format!("data:{mime};base64,{}", base64_encode(&bytes)));
                }
            }
        }
    }

    if meta.hosted_url.is_none() && data_url.is_none() {
        return Ok(None);
    }

    Ok(Some(PersistentAvatarRecord {
        pubkey: meta.pubkey,
        hosted_url: meta.hosted_url,
        data_url,
        mime_type: meta.mime_type,
        updated_at: meta.updated_at,
    }))
}

pub fn clear_persistent_avatar(
    app: &AppHandle,
    expected_pubkey: Option<String>,
) -> Result<(), String> {
    let base_dir = resolve_persistent_dir(app)?;
    let meta_path = base_dir.join("avatar_meta.json");
    let avatars_dir = base_dir.join("avatars");

    if meta_path.exists() {
        if let Ok(raw) = fs::read_to_string(&meta_path) {
            if let Ok(meta) = serde_json::from_str::<StoredAvatarMeta>(&raw) {
                if let Some(ref file_name) = meta.file_name {
                    let _ = fs::remove_file(avatars_dir.join(file_name));
                }
                remove_old_avatar_files(&avatars_dir, &sanitize_pubkey_slug(&meta.pubkey));
            }
        }
        let _ = fs::remove_file(&meta_path);
    }

    if let Some(pk) = expected_pubkey {
        if !pk.is_empty() {
            remove_old_avatar_files(&avatars_dir, &sanitize_pubkey_slug(&pk));
        }
    }

    Ok(())
}
