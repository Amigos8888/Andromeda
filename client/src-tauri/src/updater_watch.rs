use serde::Serialize;
use tauri::Webview;

#[cfg(not(target_os = "android"))]
use std::time::{Duration, SystemTime, UNIX_EPOCH};
#[cfg(not(target_os = "android"))]
use tauri::{AppHandle, Emitter, Manager, ResourceId};
#[cfg(not(target_os = "android"))]
use tauri_plugin_updater::UpdaterExt;

#[cfg(not(target_os = "android"))]
const UPDATER_USER_AGENT: &str = "Andromeda-Updater";
#[cfg(not(target_os = "android"))]
const GITHUB_REPO_URL: &str = "https://github.com/Amigos8888/Andromeda";
#[cfg(not(target_os = "android"))]
const GITHUB_LATEST_REDIRECT_URL: &str =
    "https://github.com/Amigos8888/Andromeda/releases/latest";
#[cfg(not(target_os = "android"))]
const UNIFIED_OTA_MANIFEST_URL: &str =
    "https://github.com/Amigos8888/Andromeda/releases/latest/download/latest.json";
#[cfg(not(target_os = "android"))]
const GITHUB_RELEASES_API_LATEST_URL: &str =
    "https://api.github.com/repos/Amigos8888/Andromeda/releases/latest";
#[cfg(not(target_os = "android"))]
const INITIAL_WATCHER_DELAY_SECS: u64 = 5;
#[cfg(not(target_os = "android"))]
const WATCHER_POLL_INTERVAL_SECS: u64 = 25;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildRuntimeInfo {
    pub app_version: String,
    pub tauri_version: String,
    pub rust_version: String,
    pub webview_version: Option<String>,
    pub os: String,
    pub os_version: String,
    pub arch: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckMetadata {
    pub rid: u32,
    pub current_version: String,
    pub version: String,
    pub date: Option<String>,
    pub body: Option<String>,
    pub raw_json: serde_json::Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedLatestRelease {
    pub version: String,
    pub notes: Option<String>,
    pub desktop_url: String,
    pub apk_url: String,
    pub apk_size_bytes: u64,
    pub release_url: String,
    pub source: String,
}

#[cfg(not(target_os = "android"))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AppUpdateAvailablePayload {
    version: String,
    notes: Option<String>,
    source: String,
}

pub fn get_build_runtime_info() -> BuildRuntimeInfo {
    let hw = crate::diagnostics::get_hardware_profile();

    #[cfg(not(target_os = "android"))]
    let webview_version = tauri::webview_version()
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    #[cfg(target_os = "android")]
    let webview_version = None;

    BuildRuntimeInfo {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        tauri_version: tauri::VERSION.to_string(),
        rust_version: option_env!("ANDROMEDA_RUSTC_VERSION")
            .unwrap_or("unknown")
            .to_string(),
        webview_version,
        os: std::env::consts::OS.to_string(),
        os_version: hw.os_version,
        arch: std::env::consts::ARCH.to_string(),
    }
}

#[cfg(not(target_os = "android"))]
fn unix_millis_now() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default()
}

#[cfg(not(target_os = "android"))]
fn normalize_semver_version(raw: &str) -> Option<String> {
    let trimmed = raw
        .trim()
        .trim_start_matches('v')
        .trim_start_matches('V');
    let clean = trimmed
        .split(['?', '#', '/'])
        .next()
        .unwrap_or("")
        .trim();
    let mut parts = clean.split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts.next()?.parse::<u32>().ok()?;
    let patch_raw = parts.next()?;
    let patch_digits: String = patch_raw
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    let patch = patch_digits.parse::<u32>().ok()?;
    Some(format!("{major}.{minor}.{patch}"))
}

#[cfg(not(target_os = "android"))]
fn extract_version_from_release_url(url: &str) -> Option<String> {
    let marker = "/releases/tag/";
    let idx = url.find(marker)?;
    let tail = &url[idx + marker.len()..];
    normalize_semver_version(tail)
}

#[cfg(not(target_os = "android"))]
fn build_direct_desktop_url(version: &str) -> String {
    format!("{GITHUB_REPO_URL}/releases/download/v{version}/Andromeda-v{version}-setup.exe")
}

#[cfg(not(target_os = "android"))]
fn build_direct_apk_url(version: &str) -> String {
    format!("{GITHUB_REPO_URL}/releases/download/v{version}/Andromeda-v{version}.apk")
}

#[cfg(not(target_os = "android"))]
fn build_tag_manifest_url(version: &str) -> String {
    format!("{GITHUB_REPO_URL}/releases/download/v{version}/latest.json")
}

#[cfg(not(target_os = "android"))]
fn build_http_client(
    follow_redirects: bool,
    timeout_secs: u64,
) -> Result<reqwest::Client, String> {
    let policy = if follow_redirects {
        reqwest::redirect::Policy::limited(8)
    } else {
        reqwest::redirect::Policy::none()
    };
    reqwest::Client::builder()
        .user_agent(UPDATER_USER_AGENT)
        .redirect(policy)
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|err| format!("Failed to construct updater HTTP client: {err}"))
}

/// Получает тег последнего релиза через прямой HTTP-редирект `github.com/.../releases/latest`
/// без обращения к лимитированному `api.github.com` (0 квоты, нет HTTP 403).
#[cfg(not(target_os = "android"))]
async fn resolve_latest_tag_via_redirect(timeout_secs: u64) -> Option<String> {
    let client = build_http_client(false, timeout_secs).ok()?;
    let url = format!("{GITHUB_LATEST_REDIRECT_URL}?t={}", unix_millis_now());

    let resp = match client
        .head(&url)
        .header("User-Agent", UPDATER_USER_AGENT)
        .header("Cache-Control", "no-cache, no-store")
        .header("Pragma", "no-cache")
        .send()
        .await
    {
        Ok(r) if r.status().is_redirection() => r,
        _ => client
            .get(&url)
            .header("User-Agent", UPDATER_USER_AGENT)
            .header("Cache-Control", "no-cache, no-store")
            .header("Pragma", "no-cache")
            .send()
            .await
            .ok()?,
    };

    if let Some(loc) = resp
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
    {
        if let Some(ver) = extract_version_from_release_url(loc) {
            return Some(ver);
        }
    }

    extract_version_from_release_url(resp.url().as_str())
}

#[cfg(not(target_os = "android"))]
async fn fetch_manifest_release(
    manifest_base_url: &str,
    timeout_secs: u64,
    source_label: &str,
) -> Option<ResolvedLatestRelease> {
    let client = build_http_client(true, timeout_secs).ok()?;
    let url = format!("{manifest_base_url}?t={}", unix_millis_now());
    let resp = client
        .get(&url)
        .header("User-Agent", UPDATER_USER_AGENT)
        .header("Accept", "application/json")
        .header("Cache-Control", "no-cache, no-store")
        .header("Pragma", "no-cache")
        .send()
        .await
        .ok()?;

    if !resp.status().is_success() {
        return None;
    }

    let json: serde_json::Value = resp.json().await.ok()?;
    let raw_version = json.get("version").and_then(|v| v.as_str())?;
    let version = normalize_semver_version(raw_version)?;
    let notes = json
        .get("notes")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let platforms = json.get("platforms").and_then(|v| v.as_object());
    let desktop_url = platforms
        .and_then(|p| p.get("windows-x86_64"))
        .and_then(|w| w.get("url"))
        .and_then(|u| u.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| s.starts_with("https://"))
        .unwrap_or_else(|| build_direct_desktop_url(&version));

    let android_entry = platforms.and_then(|p| p.get("android-aarch64"));
    let apk_url = android_entry
        .and_then(|a| a.get("url"))
        .and_then(|u| u.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| s.starts_with("https://"))
        .unwrap_or_else(|| build_direct_apk_url(&version));
    let apk_size_bytes = android_entry
        .and_then(|a| a.get("size"))
        .and_then(|s| s.as_u64())
        .unwrap_or(0);

    Some(ResolvedLatestRelease {
        release_url: format!("{GITHUB_REPO_URL}/releases/tag/v{version}"),
        version,
        notes,
        desktop_url,
        apk_url,
        apk_size_bytes,
        source: source_label.to_string(),
    })
}

/// Резервный fallback к GitHub Releases API (вызывается ТОЛЬКО если не сработали ни прямой
/// редирект `/releases/latest`, ни статический `latest.json`), строго с `User-Agent: Andromeda-Updater`.
#[cfg(not(target_os = "android"))]
async fn fetch_release_via_api_fallback(timeout_secs: u64) -> Result<ResolvedLatestRelease, String> {
    let client = build_http_client(true, timeout_secs)?;
    let url = format!("{GITHUB_RELEASES_API_LATEST_URL}?t={}", unix_millis_now());
    let resp = client
        .get(&url)
        .header("User-Agent", UPDATER_USER_AGENT)
        .header("Accept", "application/vnd.github+json")
        .header("Cache-Control", "no-cache, no-store")
        .header("Pragma", "no-cache")
        .send()
        .await
        .map_err(|err| format!("Network error checking updates: {err}"))?;

    if !resp.status().is_success() {
        return Err(format!("GitHub returned HTTP {}", resp.status().as_u16()));
    }

    let json: serde_json::Value = resp
        .json()
        .await
        .map_err(|err| format!("Failed to parse release JSON: {err}"))?;
    let tag_name = json
        .get("tag_name")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Missing tag_name in release response".to_string())?;
    let version = normalize_semver_version(tag_name)
        .ok_or_else(|| format!("Invalid release tag: {tag_name}"))?;
    let notes = json
        .get("body")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let mut desktop_url = build_direct_desktop_url(&version);
    let mut apk_url = build_direct_apk_url(&version);
    let mut apk_size_bytes = 0u64;

    if let Some(assets) = json.get("assets").and_then(|v| v.as_array()) {
        for asset in assets {
            let name = asset
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let dl = asset
                .get("browser_download_url")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !dl.starts_with("https://") {
                continue;
            }
            if name.ends_with(".exe") {
                desktop_url = dl.to_string();
            } else if name.ends_with(".apk") {
                apk_url = dl.to_string();
                apk_size_bytes = asset.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
            }
        }
    }

    let release_url = json
        .get("html_url")
        .and_then(|v| v.as_str())
        .filter(|s| s.starts_with("https://"))
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("{GITHUB_REPO_URL}/releases/tag/v{version}"));

    Ok(ResolvedLatestRelease {
        version,
        notes,
        desktop_url,
        apk_url,
        apk_size_bytes,
        release_url,
        source: "github_api_fallback".to_string(),
    })
}

/// Определяет актуальный релиз без лимитов GitHub API:
/// 1) прямой редирект `/releases/latest` -> извлечение тега `vX.Y.Z` + статический `latest.json`
/// 2) прямой статический манифест `/releases/latest/download/latest.json`
/// 3) резервный fallback на `api.github.com` с заголовком `User-Agent: Andromeda-Updater`.
#[cfg(not(target_os = "android"))]
pub async fn resolve_latest_github_release() -> Result<ResolvedLatestRelease, String> {
    if let Some(tag_version) = resolve_latest_tag_via_redirect(10).await {
        let tag_manifest = build_tag_manifest_url(&tag_version);
        if let Some(from_manifest) =
            fetch_manifest_release(&tag_manifest, 10, "redirect_manifest").await
        {
            return Ok(from_manifest);
        }
        return Ok(ResolvedLatestRelease {
            release_url: format!("{GITHUB_REPO_URL}/releases/tag/v{tag_version}"),
            desktop_url: build_direct_desktop_url(&tag_version),
            apk_url: build_direct_apk_url(&tag_version),
            apk_size_bytes: 0,
            notes: None,
            version: tag_version,
            source: "redirect".to_string(),
        });
    }

    if let Some(from_latest_manifest) =
        fetch_manifest_release(UNIFIED_OTA_MANIFEST_URL, 10, "manifest").await
    {
        return Ok(from_latest_manifest);
    }

    fetch_release_via_api_fallback(10).await
}

#[cfg(target_os = "android")]
pub async fn resolve_latest_github_release() -> Result<ResolvedLatestRelease, String> {
    Err("Handled by native Android updater".to_string())
}

#[cfg(not(target_os = "android"))]
fn build_nocache_endpoints(resolved_tag_version: Option<&str>) -> Result<Vec<tauri::Url>, String> {
    let ts = unix_millis_now();
    let mut endpoints = Vec::new();
    if let Some(ver) = resolved_tag_version {
        let tag_raw = format!("{}?t={ts}", build_tag_manifest_url(ver));
        if let Ok(parsed) = tauri::Url::parse(&tag_raw) {
            endpoints.push(parsed);
        }
    }
    let latest_raw = format!("{UNIFIED_OTA_MANIFEST_URL}?t={ts}");
    let latest_url = tauri::Url::parse(&latest_raw)
        .map_err(|err| format!("Invalid updater endpoint URL: {err}"))?;
    endpoints.push(latest_url);
    Ok(endpoints)
}

#[cfg(not(target_os = "android"))]
fn build_nocache_updater(
    app: &AppHandle,
    timeout_secs: u64,
    resolved_tag_version: Option<&str>,
) -> Result<tauri_plugin_updater::Updater, String> {
    let endpoints = build_nocache_endpoints(resolved_tag_version)?;
    let builder = app
        .updater_builder()
        .endpoints(endpoints)
        .map_err(|err| format!("Failed to configure updater endpoint: {err}"))?
        .header("User-Agent", UPDATER_USER_AGENT)
        .map_err(|err| format!("Failed to set User-Agent header: {err}"))?
        .header("Cache-Control", "no-cache, no-store")
        .map_err(|err| format!("Failed to set Cache-Control header: {err}"))?
        .header("Pragma", "no-cache")
        .map_err(|err| format!("Failed to set Pragma header: {err}"))?
        .timeout(Duration::from_secs(timeout_secs));
    builder
        .build()
        .map_err(|err| format!("Failed to build updater client: {err}"))
}

#[cfg(not(target_os = "android"))]
pub async fn check_update_nocache(webview: Webview) -> Result<Option<UpdateCheckMetadata>, String> {
    let resolved_tag = resolve_latest_tag_via_redirect(8).await;
    let updater = build_nocache_updater(webview.app_handle(), 15, resolved_tag.as_deref())?;
    let maybe_update = updater
        .check()
        .await
        .map_err(|err| format!("Update check failed: {err}"))?;

    let Some(update) = maybe_update else {
        return Ok(None);
    };

    let formatted_date = update.date.map(|d| d.to_string());
    let current_version = update.current_version.clone();
    let version = update.version.clone();
    let body = update.body.clone();
    let raw_json = update.raw_json.clone();
    let rid: ResourceId = webview.resources_table().add(update);

    Ok(Some(UpdateCheckMetadata {
        rid,
        current_version,
        version,
        date: formatted_date,
        body,
        raw_json,
    }))
}

#[cfg(target_os = "android")]
pub async fn check_update_nocache(_webview: Webview) -> Result<Option<UpdateCheckMetadata>, String> {
    Ok(None)
}

/// Запускает лёгкий фоновый наблюдатель обновлений в Rust-ядре (раз в 25 сек)
/// с полным отключением кэша и прямым чтением редиректа/манифеста без лимитов GitHub API.
/// При обнаружении новой версии немедленно отправляет событие `app:update_available` в окно приложения.
#[cfg(not(target_os = "android"))]
pub fn start_update_watcher(app: AppHandle) {
    let _ = std::thread::Builder::new()
        .name("andromeda-update-watcher".to_string())
        .spawn(move || {
            std::thread::sleep(Duration::from_secs(INITIAL_WATCHER_DELAY_SECS));
            let mut last_notified_version: Option<String> = None;

            loop {
                let check_res = tauri::async_runtime::block_on(async {
                    let resolved_tag = resolve_latest_tag_via_redirect(8).await;
                    let updater =
                        build_nocache_updater(&app, 12, resolved_tag.as_deref())?;
                    updater
                        .check()
                        .await
                        .map_err(|err| format!("Background update check failed: {err}"))
                });

                if let Ok(Some(update)) = check_res {
                    let next_ver = update.version.trim().to_string();
                    let already_sent = last_notified_version.as_deref() == Some(next_ver.as_str());
                    if !next_ver.is_empty() && !already_sent {
                        last_notified_version = Some(next_ver.clone());
                        let payload = AppUpdateAvailablePayload {
                            version: next_ver,
                            notes: update.body.clone(),
                            source: "backend_poller".to_string(),
                        };
                        let _ = app.emit_to("main", "app:update_available", payload);
                    }
                }

                std::thread::sleep(Duration::from_secs(WATCHER_POLL_INTERVAL_SECS));
            }
        });
}
