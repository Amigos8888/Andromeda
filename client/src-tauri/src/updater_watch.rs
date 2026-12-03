use serde::Serialize;
use tauri::Webview;

#[cfg(not(target_os = "android"))]
use std::time::{Duration, SystemTime, UNIX_EPOCH};
#[cfg(not(target_os = "android"))]
use tauri::{AppHandle, Emitter, Manager, ResourceId};
#[cfg(not(target_os = "android"))]
use tauri_plugin_updater::UpdaterExt;

#[cfg(not(target_os = "android"))]
const UNIFIED_OTA_MANIFEST_URL: &str =
    "https://github.com/Amigos8888/Andromeda/releases/latest/download/latest.json";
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
fn build_nocache_manifest_url() -> Result<tauri::Url, String> {
    let raw = format!("{UNIFIED_OTA_MANIFEST_URL}?t={}", unix_millis_now());
    tauri::Url::parse(&raw).map_err(|err| format!("Invalid updater endpoint URL: {err}"))
}

#[cfg(not(target_os = "android"))]
fn build_nocache_updater(app: &AppHandle, timeout_secs: u64) -> Result<tauri_plugin_updater::Updater, String> {
    let endpoint = build_nocache_manifest_url()?;
    let builder = app
        .updater_builder()
        .endpoints(vec![endpoint])
        .map_err(|err| format!("Failed to configure updater endpoint: {err}"))?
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
    let updater = build_nocache_updater(webview.app_handle(), 15)?;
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
/// с полным отключением кэша (`Cache-Control: no-cache, no-store`, `Pragma: no-cache`, `?t=...`).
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
                    let updater = build_nocache_updater(&app, 12)?;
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
