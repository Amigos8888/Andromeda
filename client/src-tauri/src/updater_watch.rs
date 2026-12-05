use serde::Serialize;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, ResourceId, Webview};
use tauri_plugin_updater::UpdaterExt;

const UPDATER_USER_AGENT: &str = "Andromeda-Updater";
const GITHUB_REPO_URL: &str = "https://github.com/Amigos8888/Andromeda";
const GITHUB_LATEST_REDIRECT_URL: &str =
    "https://github.com/Amigos8888/Andromeda/releases/latest";
const UNIFIED_OTA_MANIFEST_URL: &str =
    "https://github.com/Amigos8888/Andromeda/releases/latest/download/latest.json";
const GITHUB_RELEASES_API_LATEST_URL: &str =
    "https://api.github.com/repos/Amigos8888/Andromeda/releases/latest";
const INITIAL_WATCHER_DELAY_SECS: u64 = 30;
// INVARIANT: GitHub update watcher poll interval MUST be >= 30 minutes (Audit 11.1).
const WATCHER_POLL_INTERVAL_SECS: u64 = 45 * 60;
const WATCHER_BACKOFF_SECS: [u64; 4] = [300, 900, 2700, 5400];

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
    pub release_url: String,
    pub source: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AppUpdateAvailablePayload {
    version: String,
    notes: Option<String>,
    source: String,
}

pub fn ensure_rustls_crypto_provider() {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
}

pub fn get_build_runtime_info() -> BuildRuntimeInfo {
    let os_version = crate::diagnostics::get_os_version_fast();

    let webview_version = tauri::webview_version()
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    BuildRuntimeInfo {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        tauri_version: tauri::VERSION.to_string(),
        rust_version: option_env!("ANDROMEDA_RUSTC_VERSION")
            .unwrap_or("unknown")
            .to_string(),
        webview_version,
        os: std::env::consts::OS.to_string(),
        os_version,
        arch: std::env::consts::ARCH.to_string(),
    }
}

fn unix_millis_now() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default()
}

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

fn extract_version_from_release_url(url: &str) -> Option<String> {
    let marker = "/releases/tag/";
    let idx = url.find(marker)?;
    let tail = &url[idx + marker.len()..];
    normalize_semver_version(tail)
}

fn build_direct_desktop_url(version: &str) -> String {
    format!("{GITHUB_REPO_URL}/releases/download/v{version}/Andromeda-v{version}-setup.exe")
}

fn build_tag_manifest_url(version: &str) -> String {
    format!("{GITHUB_REPO_URL}/releases/download/v{version}/latest.json")
}

fn build_http_client(
    follow_redirects: bool,
    timeout_secs: u64,
) -> Result<reqwest::Client, String> {
    ensure_rustls_crypto_provider();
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
async fn resolve_latest_tag_via_redirect(timeout_secs: u64, log_errors: bool) -> Option<String> {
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
        _ => match client
            .get(&url)
            .header("User-Agent", UPDATER_USER_AGENT)
            .header("Cache-Control", "no-cache, no-store")
            .header("Pragma", "no-cache")
            .send()
            .await
        {
            Ok(r) => r,
            Err(err) => {
                if log_errors {
                    crate::diagnostics::log_rust_event(
                        "UPDATER",
                        "WARN",
                        &format!("GitHub redirect check failed: {err}"),
                    );
                }
                return None;
            }
        },
    };

    let status_code = resp.status().as_u16();
    if log_errors && (status_code == 403 || status_code == 429) {
        crate::diagnostics::log_rust_event(
            "UPDATER",
            "WARN",
            &format!("GitHub redirect rate-limited: HTTP {status_code}"),
        );
    }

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

async fn fetch_manifest_release(
    manifest_base_url: &str,
    timeout_secs: u64,
    source_label: &str,
) -> Option<ResolvedLatestRelease> {
    let client = build_http_client(true, timeout_secs).ok()?;
    let url = format!("{manifest_base_url}?t={}", unix_millis_now());
    let resp = match client
        .get(&url)
        .header("User-Agent", UPDATER_USER_AGENT)
        .header("Accept", "application/json")
        .header("Cache-Control", "no-cache, no-store")
        .header("Pragma", "no-cache")
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            crate::diagnostics::log_rust_event(
                "UPDATER",
                "WARN",
                &format!("Manifest fetch error ({source_label}): {err}"),
            );
            return None;
        }
    };

    let status_code = resp.status().as_u16();
    if !resp.status().is_success() {
        let level = if status_code == 403 || status_code == 429 {
            "ERROR"
        } else {
            "WARN"
        };
        crate::diagnostics::log_rust_event(
            "UPDATER",
            level,
            &format!("Manifest HTTP {status_code} ({source_label})"),
        );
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

    crate::diagnostics::log_rust_event(
        "UPDATER",
        "INFO",
        &format!("Manifest resolved v{version} via {source_label} (HTTP {status_code})"),
    );

    Some(ResolvedLatestRelease {
        release_url: format!("{GITHUB_REPO_URL}/releases/tag/v{version}"),
        version,
        notes,
        desktop_url,
        source: source_label.to_string(),
    })
}

/// Резервный fallback к GitHub Releases API (вызывается ТОЛЬКО если не сработали ни прямой
/// редирект `/releases/latest`, ни статический `latest.json`), строго с `User-Agent: Andromeda-Updater`.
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
        .map_err(|err| {
            let msg = format!("Network error checking updates: {err}");
            crate::diagnostics::log_rust_event("UPDATER", "ERROR", &msg);
            msg
        })?;

    let status_code = resp.status().as_u16();
    if !resp.status().is_success() {
        let rate_remaining = resp
            .headers()
            .get("x-ratelimit-remaining")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("?");
        let msg = if status_code == 403 || status_code == 429 {
            format!(
                "GitHub API rate limit HTTP {status_code} (x-ratelimit-remaining={rate_remaining})"
            )
        } else {
            format!("GitHub API returned HTTP {status_code}")
        };
        crate::diagnostics::log_rust_event("UPDATER", "ERROR", &msg);
        return Err(msg);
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
            if name.ends_with(".exe") || name.ends_with(".msi") {
                desktop_url = dl.to_string();
            }
        }
    }

    let release_url = json
        .get("html_url")
        .and_then(|v| v.as_str())
        .filter(|s| s.starts_with("https://"))
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("{GITHUB_REPO_URL}/releases/tag/v{version}"));

    crate::diagnostics::log_rust_event(
        "UPDATER",
        "INFO",
        &format!("GitHub API fallback resolved v{version} (HTTP {status_code})"),
    );

    Ok(ResolvedLatestRelease {
        version,
        notes,
        desktop_url,
        release_url,
        source: "github_api_fallback".to_string(),
    })
}

/// Определяет актуальный Windows-релиз без лимитов GitHub API:
/// 1) прямой редирект `/releases/latest` -> извлечение тега `vX.Y.Z` + статический `latest.json`
/// 2) прямой статический манифест `/releases/latest/download/latest.json`
/// 3) резервный fallback на `api.github.com` с заголовком `User-Agent: Andromeda-Updater`.
pub async fn resolve_latest_github_release() -> Result<ResolvedLatestRelease, String> {
    if let Some(tag_version) = resolve_latest_tag_via_redirect(10, true).await {
        let tag_manifest = build_tag_manifest_url(&tag_version);
        if let Some(from_manifest) =
            fetch_manifest_release(&tag_manifest, 10, "redirect_manifest").await
        {
            return Ok(from_manifest);
        }
        return Ok(ResolvedLatestRelease {
            release_url: format!("{GITHUB_REPO_URL}/releases/tag/v{tag_version}"),
            desktop_url: build_direct_desktop_url(&tag_version),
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

pub async fn check_update_nocache(webview: Webview) -> Result<Option<UpdateCheckMetadata>, String> {
    let resolved_tag = resolve_latest_tag_via_redirect(8, true).await;
    let updater = build_nocache_updater(webview.app_handle(), 15, resolved_tag.as_deref())?;
    let maybe_update = updater.check().await.map_err(|err| {
        let msg = format!("Update check failed: {err}");
        crate::diagnostics::log_rust_event("UPDATER", "ERROR", &msg);
        msg
    })?;

    let Some(update) = maybe_update else {
        crate::diagnostics::log_rust_event(
            "UPDATER",
            "INFO",
            &format!(
                "No update available (current v{})",
                env!("CARGO_PKG_VERSION")
            ),
        );
        return Ok(None);
    };

    let formatted_date = update.date.map(|d| d.to_string());
    let current_version = update.current_version.clone();
    let version = update.version.clone();
    let body = update.body.clone();
    let raw_json = update.raw_json.clone();
    let rid: ResourceId = webview.resources_table().add(update);

    crate::diagnostics::log_rust_event(
        "UPDATER",
        "INFO",
        &format!("Update available: v{current_version} -> v{version}"),
    );

    Ok(Some(UpdateCheckMetadata {
        rid,
        current_version,
        version,
        date: formatted_date,
        body,
        raw_json,
    }))
}

enum ConditionalProbeOutcome {
    NotModified,
    Changed {
        tag_version: Option<String>,
        etag: Option<String>,
    },
    RateLimited(u16),
    Error(String),
}

async fn probe_latest_release_conditional(
    last_etag: Option<&str>,
    timeout_secs: u64,
) -> ConditionalProbeOutcome {
    let client = match build_http_client(false, timeout_secs) {
        Ok(c) => c,
        Err(err) => return ConditionalProbeOutcome::Error(err),
    };
    let mut req = client
        .head(GITHUB_LATEST_REDIRECT_URL)
        .header("User-Agent", UPDATER_USER_AGENT);
    if let Some(etag) = last_etag {
        if !etag.trim().is_empty() {
            req = req.header(reqwest::header::IF_NONE_MATCH, etag);
        }
    }
    let resp = match req.send().await {
        Ok(r) => r,
        Err(err) => return ConditionalProbeOutcome::Error(format!("Redirect probe failed: {err}")),
    };
    let status = resp.status().as_u16();
    if status == 304 {
        return ConditionalProbeOutcome::NotModified;
    }
    if status == 403 || status == 429 {
        return ConditionalProbeOutcome::RateLimited(status);
    }
    let next_etag = resp
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);
    let tag_version = resp
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .and_then(extract_version_from_release_url)
        .or_else(|| extract_version_from_release_url(resp.url().as_str()));
    ConditionalProbeOutcome::Changed {
        tag_version,
        etag: next_etag,
    }
}

fn sleep_interruptible(total_secs: u64) -> bool {
    for _ in 0..total_secs {
        if crate::is_app_shutting_down() {
            return false;
        }
        std::thread::sleep(Duration::from_secs(1));
    }
    !crate::is_app_shutting_down()
}

/// Запускает лёгкий фоновый наблюдатель обновлений в Rust-ядре с интервалом 45 мин
/// (`If-None-Match` / `ETag` + `304 Not Modified`, экспоненциальный backoff 5м → 15м → 45м → 90м).
/// При обнаружении новой версии отправляет событие `app:update_available` в окно `"main"`.
pub fn start_update_watcher(app: AppHandle) {
    let _ = std::thread::Builder::new()
        .name("andromeda-update-watcher".to_string())
        .spawn(move || {
            if !sleep_interruptible(INITIAL_WATCHER_DELAY_SECS) {
                return;
            }
            let mut last_notified_version: Option<String> = None;
            let mut cached_etag: Option<String> = None;
            let mut consecutive_failures: u32 = 0;

            loop {
                if crate::is_app_shutting_down() {
                    return;
                }

                let probe = tauri::async_runtime::block_on(probe_latest_release_conditional(
                    cached_etag.as_deref(),
                    10,
                ));

                let sleep_secs = match probe {
                    ConditionalProbeOutcome::NotModified => {
                        consecutive_failures = 0;
                        WATCHER_POLL_INTERVAL_SECS
                    }
                    ConditionalProbeOutcome::RateLimited(code) => {
                        if consecutive_failures == 0 {
                            crate::diagnostics::log_rust_event(
                                "UPDATER",
                                "WARN",
                                &format!("Background update watcher rate-limited (HTTP {code}), backing off"),
                            );
                        }
                        let idx = (consecutive_failures as usize).min(WATCHER_BACKOFF_SECS.len() - 1);
                        consecutive_failures = consecutive_failures.saturating_add(1);
                        WATCHER_BACKOFF_SECS[idx]
                    }
                    ConditionalProbeOutcome::Error(err) => {
                        if consecutive_failures == 0 {
                            crate::diagnostics::log_rust_event(
                                "UPDATER",
                                "WARN",
                                &format!("{err} (backing off 5m->15m->45m->90m)"),
                            );
                        }
                        let idx = (consecutive_failures as usize).min(WATCHER_BACKOFF_SECS.len() - 1);
                        consecutive_failures = consecutive_failures.saturating_add(1);
                        WATCHER_BACKOFF_SECS[idx]
                    }
                    ConditionalProbeOutcome::Changed { tag_version, etag } => {
                        if let Some(next_etag) = etag {
                            cached_etag = Some(next_etag);
                        }
                        let check_res = tauri::async_runtime::block_on(async {
                            let updater =
                                build_nocache_updater(&app, 12, tag_version.as_deref())?;
                            updater
                                .check()
                                .await
                                .map_err(|err| format!("Background update check failed: {err}"))
                        });

                        match check_res {
                            Ok(Some(update)) => {
                                consecutive_failures = 0;
                                let next_ver = update.version.trim().to_string();
                                let already_sent =
                                    last_notified_version.as_deref() == Some(next_ver.as_str());
                                if !next_ver.is_empty() && !already_sent {
                                    last_notified_version = Some(next_ver.clone());
                                    crate::diagnostics::log_rust_event(
                                        "UPDATER",
                                        "INFO",
                                        &format!("Background watcher detected v{next_ver}"),
                                    );
                                    let payload = AppUpdateAvailablePayload {
                                        version: next_ver,
                                        notes: update.body.clone(),
                                        source: "backend_poller".to_string(),
                                    };
                                    let _ = app.emit_to("main", "app:update_available", payload);
                                }
                                WATCHER_POLL_INTERVAL_SECS
                            }
                            Err(err) => {
                                if consecutive_failures == 0 {
                                    crate::diagnostics::log_rust_event(
                                        "UPDATER",
                                        "WARN",
                                        &format!("{err} (backing off 5m->15m->45m->90m)"),
                                    );
                                }
                                let idx = (consecutive_failures as usize)
                                    .min(WATCHER_BACKOFF_SECS.len() - 1);
                                consecutive_failures = consecutive_failures.saturating_add(1);
                                WATCHER_BACKOFF_SECS[idx]
                            }
                            Ok(None) => {
                                consecutive_failures = 0;
                                WATCHER_POLL_INTERVAL_SECS
                            }
                        }
                    }
                };

                if !sleep_interruptible(sleep_secs) {
                    return;
                }
            }
        });
}
