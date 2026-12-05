#[cfg(all(not(debug_assertions), dev))]
compile_error!(
    "Release sparta.exe must be built via `npm run tauri build` so ../dist is embedded instead of devUrl localhost"
);

mod capture;
mod clipboard;
mod diagnostics;
mod game_activity;
mod incoming_call;
mod native_stream;
mod notifications;
mod overlay;
mod performance;
mod ptt;
mod state;
mod storage;
mod system_audio;
mod system_events;
mod tray;
mod updater_watch;

use capture::CaptureSourcesResponse;
use diagnostics::HardwareProfileInfo;
use native_stream::{
    NativeStreamConfig, NativeStreamStartInfo, NetworkFeedbackPayload, VideoEncoderInfo,
};
use overlay::OverlayWindowConfig;
use performance::{ProcessMemoryInfo, WebView2FrontendMetrics};
use serde::Serialize;
use state::AppRuntimeState;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use storage::{
    PersistedAppConfig, PersistedChatHistory, PersistentAvatarRecord, PersistentAvatarSavePayload,
};
use system_audio::SystemAudioStartInfo;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, Webview, WindowEvent};
use updater_watch::{BuildRuntimeInfo, ResolvedLatestRelease, UpdateCheckMetadata};

static APP_SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);

pub fn is_app_shutting_down() -> bool {
    APP_SHUTTING_DOWN.load(Ordering::Acquire)
}

pub fn install_early_crash_logger() {
    storage::install_early_crash_logger();
}

pub fn install_windows_seh_handler() {
    storage::install_windows_seh_handler();
}

/// Единая идемпотентная остановка всех нативных подсистем при выходе из трея или закрытии приложения.
/// INVARIANT: Must be invoked on tray_quit and app exit (stream, WASAPI, Win32 hooks, NIM_DELETE, timeEndPeriod, diagnostics flush, Audit 1.3).
pub fn shutdown_all_subsystems(app: &AppHandle) {
    if APP_SHUTTING_DOWN.swap(true, Ordering::AcqRel) {
        return;
    }
    let _ = native_stream::stop_native_screen_stream();
    let _ = system_audio::stop_system_audio_loopback();
    overlay::close_overlay_window(app);
    incoming_call::close_incoming_call_window(app);
    ptt::shutdown_ptt_listener();
    notifications::shutdown_notifications();
    system_events::shutdown_system_events();
    performance::shutdown_power_worker();
    diagnostics::flush();
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MainWindowVisibilityPayload {
    obscured: bool,
    focused: bool,
    minimized: bool,
    in_tray: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PttConfigResponse {
    enabled: bool,
    vk_code: u32,
    label: String,
}

#[tauri::command]
fn set_ptt_config(
    app: AppHandle,
    state: State<'_, Arc<AppRuntimeState>>,
    enabled: bool,
    vk_code: u32,
) -> PttConfigResponse {
    let resolved_vk = if vk_code == 0 {
        state::DEFAULT_PTT_VK
    } else {
        vk_code
    };
    state.ptt_enabled.store(enabled, Ordering::Release);
    state.ptt_vk_code.store(resolved_vk, Ordering::Release);
    if !enabled {
        ptt::force_release_ptt(&app, &state);
    } else {
        state.ptt_pressed.store(false, Ordering::Release);
    }

    PttConfigResponse {
        enabled,
        vk_code: resolved_vk,
        label: ptt::vk_code_to_label(resolved_vk),
    }
}

#[tauri::command]
fn start_ptt_key_capture(state: State<'_, Arc<AppRuntimeState>>) {
    state.ptt_capturing.store(true, Ordering::Release);
}

#[tauri::command]
fn cancel_ptt_key_capture(state: State<'_, Arc<AppRuntimeState>>) {
    state.ptt_capturing.store(false, Ordering::Release);
}

#[tauri::command]
fn update_call_runtime_state(
    state: State<'_, Arc<AppRuntimeState>>,
    in_call: bool,
    muted: bool,
    deafened: bool,
) {
    let prev_in_call = state.in_call.swap(in_call, Ordering::AcqRel);
    state.muted.store(muted, Ordering::Release);
    state.deafened.store(deafened, Ordering::Release);
    tray::update_tray_audio_labels(muted, deafened);
    if !in_call {
        state.streaming.store(false, Ordering::Release);
    }

    if prev_in_call != in_call {
        let streaming = state.streaming.load(Ordering::Acquire);
        if !in_call && !streaming && !state.is_main_window_visible() {
            performance::request_enable_tray_eco_qos();
        } else {
            performance::apply_runtime_priority(in_call, streaming);
        }
        if !in_call {
            performance::update_webview2_frontend_metrics(None);
            performance::trim_working_set();
        }
    }
}

#[tauri::command]
fn report_webview2_perf_metrics(metrics: Option<WebView2FrontendMetrics>) {
    performance::update_webview2_frontend_metrics(metrics);
}

#[tauri::command]
fn set_perf_badge_enabled(state: State<'_, Arc<AppRuntimeState>>, enabled: bool) {
    state.perf_badge_enabled.store(enabled, Ordering::Release);
    performance::notify_perf_badge_state_changed();
}

#[tauri::command]
fn set_screen_share_priority(state: State<'_, Arc<AppRuntimeState>>, streaming: bool) -> bool {
    state.streaming.store(streaming, Ordering::Release);
    let in_call = state.in_call.load(Ordering::Acquire);
    performance::apply_runtime_priority(in_call, streaming)
}

#[tauri::command]
async fn list_capture_sources() -> CaptureSourcesResponse {
    tauri::async_runtime::spawn_blocking(capture::enumerate_capture_sources)
        .await
        .unwrap_or(CaptureSourcesResponse {
            monitors: Vec::new(),
            windows: Vec::new(),
        })
}

#[tauri::command]
fn get_process_memory_mb() -> ProcessMemoryInfo {
    performance::query_process_memory()
}

#[tauri::command]
fn optimize_memory() -> bool {
    performance::trim_working_set()
}

#[tauri::command]
fn focus_main_window(app: AppHandle) {
    tray::restore_main_window(&app);
}

#[tauri::command]
fn configure_game_overlay(app: AppHandle, config: OverlayWindowConfig) -> Result<(), String> {
    overlay::configure_overlay(&app, &config)
}

#[tauri::command]
async fn set_game_overlay_visible(
    app: AppHandle,
    visible: bool,
    config: Option<OverlayWindowConfig>,
) -> Result<(), String> {
    overlay::set_overlay_visible(&app, visible, config)
}

#[tauri::command]
fn emit_game_overlay_state(app: AppHandle, payload: serde_json::Value) {
    overlay::emit_overlay_state(&app, payload);
}

#[tauri::command]
async fn close_game_overlay(app: AppHandle) {
    overlay::close_overlay_window(&app);
}

#[tauri::command]
async fn set_incoming_call_window_visible(app: AppHandle, visible: bool) -> Result<(), String> {
    incoming_call::set_incoming_call_window_visible(&app, visible)
}

#[tauri::command]
fn emit_incoming_call_state(app: AppHandle, payload: serde_json::Value) {
    incoming_call::emit_incoming_call_state(&app, payload);
}

#[tauri::command]
fn show_system_notification(
    app: AppHandle,
    title: String,
    body: String,
    channel_key: String,
    silent: bool,
) -> bool {
    notifications::show_system_notification(&app, title, body, channel_key, silent)
}

#[tauri::command]
fn is_main_window_foreground(app: AppHandle) -> bool {
    overlay::is_main_window_foreground(&app)
}

#[tauri::command]
fn save_persistent_avatar(
    app: AppHandle,
    payload: PersistentAvatarSavePayload,
) -> Result<PersistentAvatarRecord, String> {
    storage::save_persistent_avatar(&app, payload)
}

#[tauri::command]
fn load_persistent_avatar(
    app: AppHandle,
    pubkey: Option<String>,
) -> Result<Option<PersistentAvatarRecord>, String> {
    storage::load_persistent_avatar(&app, pubkey)
}

#[tauri::command]
fn clear_persistent_avatar(app: AppHandle, pubkey: Option<String>) -> Result<(), String> {
    storage::clear_persistent_avatar(&app, pubkey)
}

#[tauri::command]
async fn load_persistent_app_config(app: AppHandle) -> Result<Option<PersistedAppConfig>, String> {
    tauri::async_runtime::spawn_blocking(move || storage::load_persistent_app_config(&app))
        .await
        .map_err(|err| format!("Ошибка фонового чтения конфига: {err}"))?
}

#[tauri::command]
async fn save_persistent_app_config(
    app: AppHandle,
    config: serde_json::Value,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || storage::save_persistent_app_config(&app, config))
        .await
        .map_err(|err| format!("Ошибка фонового сохранения конфига: {err}"))?
}

#[tauri::command]
async fn load_persistent_history(
    app: AppHandle,
    pubkey: String,
) -> Result<Option<PersistedChatHistory>, String> {
    tauri::async_runtime::spawn_blocking(move || storage::load_persistent_history(&app, pubkey))
        .await
        .map_err(|err| format!("Ошибка фонового чтения истории: {err}"))?
}

#[tauri::command]
async fn save_persistent_history(
    app: AppHandle,
    pubkey: String,
    history: serde_json::Value,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        storage::save_persistent_history(&app, pubkey, history)
    })
    .await
    .map_err(|err| format!("Ошибка фонового сохранения истории: {err}"))?
}

#[tauri::command]
fn get_current_game() -> Option<String> {
    game_activity::get_current_game()
}

#[tauri::command]
fn set_game_activity_enabled(app: AppHandle, enabled: bool) {
    game_activity::set_game_activity_enabled(&app, enabled);
}

#[tauri::command]
async fn get_hardware_profile() -> HardwareProfileInfo {
    tauri::async_runtime::spawn_blocking(diagnostics::get_hardware_profile_light)
        .await
        .unwrap_or_else(|_| diagnostics::get_hardware_profile_light())
}

#[tauri::command]
async fn get_build_runtime_info() -> BuildRuntimeInfo {
    tauri::async_runtime::spawn_blocking(updater_watch::get_build_runtime_info)
        .await
        .unwrap_or_else(|_| updater_watch::get_build_runtime_info())
}

#[tauri::command]
async fn check_update_nocache(webview: Webview) -> Result<Option<UpdateCheckMetadata>, String> {
    updater_watch::check_update_nocache(webview).await
}

#[tauri::command]
async fn resolve_latest_github_release() -> Result<ResolvedLatestRelease, String> {
    updater_watch::resolve_latest_github_release().await
}

#[tauri::command]
async fn append_black_box_log(
    app: AppHandle,
    tag: String,
    level: String,
    message: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        diagnostics::append_black_box_log(&app, tag, level, message)
    })
    .await
    .map_err(|err| format!("Ошибка фоновой записи чёрного ящика: {err}"))?
}

#[tauri::command]
async fn get_black_box_report() -> String {
    tauri::async_runtime::spawn_blocking(diagnostics::get_black_box_report)
        .await
        .unwrap_or_else(|_| String::new())
}

#[tauri::command]
async fn export_black_box_txt(
    app: AppHandle,
    frontend_report: Option<String>,
) -> Result<String, String> {
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        diagnostics::export_black_box_txt(&app_clone, frontend_report)
    })
    .await
    .map_err(|err| format!("Ошибка сохранения отчёта чёрного ящика (.txt): {err}"))?
}

#[tauri::command]
async fn export_black_box_zip(
    app: AppHandle,
    label: Option<String>,
    frontend_report: Option<String>,
) -> Result<String, String> {
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        diagnostics::export_black_box_zip(&app_clone, label, frontend_report)
    })
    .await
    .map_err(|err| format!("Ошибка фоновой упаковки чёрного ящика: {err}"))?
}

#[tauri::command]
async fn start_system_audio_loopback(
    app: AppHandle,
    target_pid: Option<u32>,
    on_pcm: Channel<InvokeResponseBody>,
) -> Result<SystemAudioStartInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        system_audio::start_system_audio_loopback(app, target_pid, on_pcm)
    })
    .await
    .map_err(|err| format!("Ошибка фонового запуска WASAPI loopback: {err}"))?
}

#[tauri::command]
fn stop_system_audio_loopback() -> bool {
    system_audio::stop_system_audio_loopback()
}

#[tauri::command]
async fn start_native_screen_stream(
    app: AppHandle,
    state: State<'_, Arc<AppRuntimeState>>,
    config: NativeStreamConfig,
    on_frame: Channel<InvokeResponseBody>,
) -> Result<NativeStreamStartInfo, String> {
    let runtime_state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        native_stream::start_native_screen_stream(app, runtime_state, config, on_frame)
    })
    .await
    .map_err(|err| format!("Ошибка фонового запуска нативного стрима: {err}"))?
}

#[tauri::command]
fn stop_native_screen_stream() -> bool {
    native_stream::stop_native_screen_stream()
}

#[tauri::command]
fn update_native_stream_config(
    bitrate_kbps: Option<u32>,
    fps: Option<u32>,
    width: Option<u32>,
    height: Option<u32>,
) -> bool {
    native_stream::update_native_stream_config(bitrate_kbps, fps, width, height)
}

#[tauri::command]
fn update_native_stream_network_feedback(feedback: NetworkFeedbackPayload) -> u32 {
    native_stream::update_native_stream_network_feedback(feedback)
}

#[tauri::command]
fn force_native_stream_keyframe() -> bool {
    native_stream::force_native_stream_keyframe()
}

#[tauri::command]
async fn list_available_video_encoders() -> Vec<VideoEncoderInfo> {
    tauri::async_runtime::spawn_blocking(native_stream::list_available_video_encoders)
        .await
        .unwrap_or_default()
}

#[tauri::command]
async fn check_desktop_clipboard() -> clipboard::ClipboardAvailability {
    tauri::async_runtime::spawn_blocking(clipboard::check_clipboard_availability)
        .await
        .unwrap_or(clipboard::ClipboardAvailability {
            has_text: false,
            has_image: false,
        })
}

#[cfg(windows)]
fn main_window_hwnd_raw(app: &AppHandle) -> Option<isize> {
    app.get_webview_window("main")
        .and_then(|w| w.hwnd().ok())
        .map(|h| h.0 as isize)
        .filter(|&v| v != 0)
}

#[cfg(not(windows))]
fn main_window_hwnd_raw(_app: &AppHandle) -> Option<isize> {
    None
}

#[tauri::command]
async fn read_desktop_clipboard(
    app: AppHandle,
    text_only: Option<bool>,
) -> Result<clipboard::DesktopClipboardContent, String> {
    let only_text = text_only.unwrap_or(false);
    let owner_hwnd = main_window_hwnd_raw(&app);
    tauri::async_runtime::spawn_blocking(move || {
        clipboard::read_desktop_clipboard(only_text, owner_hwnd)
    })
    .await
    .map_err(|err| format!("Ошибка фонового чтения буфера обмена: {err}"))?
}

#[tauri::command]
async fn write_desktop_clipboard_text(
    app: AppHandle,
    text: String,
    sensitive: Option<bool>,
) -> Result<(), String> {
    let is_sensitive = sensitive.unwrap_or(false);
    let owner_hwnd = main_window_hwnd_raw(&app);
    tauri::async_runtime::spawn_blocking(move || {
        clipboard::write_desktop_clipboard_text(&text, is_sensitive, owner_hwnd)
    })
    .await
    .map_err(|err| format!("Ошибка фоновой записи в буфер обмена: {err}"))?
}

fn validate_external_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("Invalid URL length".to_string());
    }
    if trimmed.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(c, '"' | '\'' | '\\' | '<' | '>' | '`')
    }) {
        return Err("URL contains forbidden characters".to_string());
    }
    let parsed = tauri::Url::parse(trimmed).map_err(|_| "Malformed URL".to_string())?;
    let scheme = parsed.scheme();
    if scheme != "https" && scheme != "http" {
        return Err("Only http/https URLs are allowed".to_string());
    }
    if parsed.host_str().map(str::trim).unwrap_or("").is_empty() {
        return Err("URL must contain a valid host".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("URLs with embedded credentials are not allowed".to_string());
    }
    Ok(parsed.to_string())
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let safe_url = validate_external_url(&url)?;

    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let verb: Vec<u16> = OsStr::new("open")
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let target: Vec<u16> = OsStr::new(&safe_url)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let rc = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                target.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if (rc as isize) <= 32 {
            return Err("Failed to launch default browser".to_string());
        }
        Ok(())
    }

    #[cfg(not(windows))]
    {
        let _ = safe_url;
        Err("External URL launch is handled natively on this platform".to_string())
    }
}

pub fn run() {
    // Гарантируем установку криптопровайдера rustls (ring) ДО любых HTTP/HTTPS запросов
    // апдейтера и плагинов, исключая панику reqwest `No rustls crypto provider is configured`.
    updater_watch::ensure_rustls_crypto_provider();

    let runtime_state = Arc::new(AppRuntimeState::new());
    let hook_state = Arc::clone(&runtime_state);
    let sys_events_state = Arc::clone(&runtime_state);
    let mem_state = Arc::clone(&runtime_state);
    let perf_state = Arc::clone(&runtime_state);
    let badge_state = Arc::clone(&runtime_state);
    let close_state = Arc::clone(&runtime_state);
    let was_minimized = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let resize_was_minimized = Arc::clone(&was_minimized);

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            tray::restore_main_window(app);
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(move |app| {
            storage::update_crash_logger_dir(app.handle());
            diagnostics::update_diagnostics_dir_cache(app.handle());
            performance::request_disable_eco_qos();
            diagnostics::start_memory_telemetry_monitor(Arc::clone(&mem_state));
            performance::start_system_load_monitor(Arc::clone(&perf_state));
            performance::start_app_perf_badge_ticker(
                app.handle().clone(),
                Arc::clone(&badge_state),
            );
            if let Err(err) = tray::init_tray(app) {
                let msg = format!("Tray init warning: {err}");
                storage::append_crash_log(&msg);
                diagnostics::log_rust_event("APP", "WARN", &msg);
            }
            ptt::start_ptt_listener(app.handle().clone(), Arc::clone(&hook_state));
            system_events::start_system_events_listener(
                app.handle().clone(),
                Arc::clone(&sys_events_state),
            );
            game_activity::start_game_activity_monitor(app.handle().clone());
            updater_watch::start_update_watcher(app.handle().clone());
            std::thread::spawn(|| {
                std::thread::sleep(std::time::Duration::from_millis(2500));
                if !is_app_shutting_down() {
                    performance::request_disable_eco_qos();
                }
            });
            Ok(())
        })
        .on_window_event(move |window, event| {
            if window.label() != "main" {
                return;
            }

            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    close_state
                        .main_window_visible
                        .store(false, Ordering::Release);
                    performance::notify_perf_badge_state_changed();
                    if let Err(err) = window.hide() {
                        let msg = format!("Window hide warning: {err}");
                        storage::append_crash_log(&msg);
                        diagnostics::log_rust_event("APP", "WARN", &msg);
                    }
                    let _ = window.app_handle().emit_to(
                        "main",
                        "main-window-visibility",
                        MainWindowVisibilityPayload {
                            obscured: true,
                            focused: false,
                            minimized: false,
                            in_tray: true,
                        },
                    );
                    let is_streaming = close_state.is_streaming();
                    let is_in_call = close_state.is_in_call();
                    if is_streaming || is_in_call {
                        performance::apply_runtime_priority(is_in_call, is_streaming);
                    } else {
                        // В трее вне звонка/стрима включаем Windows EcoQoS (Audit 2.5)
                        performance::request_enable_tray_eco_qos();
                    }
                }
                WindowEvent::Focused(focused) => {
                    let minimized = window.is_minimized().unwrap_or(false);
                    let visible = window.is_visible().unwrap_or(false);
                    let obscured = !focused || minimized || !visible;
                    close_state
                        .main_window_visible
                        .store(visible && !minimized, Ordering::Release);
                    performance::notify_perf_badge_state_changed();
                    let _ = window.app_handle().emit_to(
                        "main",
                        "main-window-visibility",
                        MainWindowVisibilityPayload {
                            obscured,
                            focused: *focused,
                            minimized,
                            in_tray: !visible,
                        },
                    );
                    let is_streaming = close_state.is_streaming();
                    let is_in_call = close_state.is_in_call();
                    if obscured && is_streaming {
                        performance::apply_runtime_priority(true, true);
                    } else if is_in_call || is_streaming {
                        performance::apply_runtime_priority(is_in_call, is_streaming);
                    } else if !visible {
                        performance::request_enable_tray_eco_qos();
                    } else {
                        performance::request_disable_eco_qos();
                    }
                }
                WindowEvent::Resized(_) => {
                    let minimized = window.is_minimized().unwrap_or(false);
                    let visible = window.is_visible().unwrap_or(false);
                    let focused = window.is_focused().unwrap_or(false);
                    let prev_minimized = resize_was_minimized
                        .swap(minimized, std::sync::atomic::Ordering::AcqRel);
                    close_state
                        .main_window_visible
                        .store(visible && !minimized, Ordering::Release);
                    if minimized != prev_minimized {
                        performance::notify_perf_badge_state_changed();
                        let obscured = minimized || !visible || !focused;
                        let _ = window.app_handle().emit_to(
                            "main",
                            "main-window-visibility",
                            MainWindowVisibilityPayload {
                                obscured,
                                focused,
                                minimized,
                                in_tray: !visible,
                            },
                        );
                        let is_streaming = close_state.is_streaming();
                        let is_in_call = close_state.is_in_call();
                        if minimized && is_streaming {
                            performance::apply_runtime_priority(true, true);
                        } else if is_in_call || is_streaming {
                            performance::apply_runtime_priority(is_in_call, is_streaming);
                        } else if !visible || minimized {
                            performance::request_enable_tray_eco_qos();
                        } else {
                            performance::request_disable_eco_qos();
                        }
                    }
                }
                WindowEvent::Destroyed => {
                    shutdown_all_subsystems(window.app_handle());
                }
                _ => {}
            }
        });

    let app_res = builder
        .manage(runtime_state)
        .invoke_handler(tauri::generate_handler![
            set_ptt_config,
            start_ptt_key_capture,
            cancel_ptt_key_capture,
            update_call_runtime_state,
            report_webview2_perf_metrics,
            set_perf_badge_enabled,
            set_screen_share_priority,
            list_capture_sources,
            get_process_memory_mb,
            optimize_memory,
            focus_main_window,
            configure_game_overlay,
            set_game_overlay_visible,
            emit_game_overlay_state,
            close_game_overlay,
            set_incoming_call_window_visible,
            emit_incoming_call_state,
            show_system_notification,
            is_main_window_foreground,
            save_persistent_avatar,
            load_persistent_avatar,
            clear_persistent_avatar,
            load_persistent_app_config,
            save_persistent_app_config,
            load_persistent_history,
            save_persistent_history,
            get_current_game,
            set_game_activity_enabled,
            get_hardware_profile,
            get_build_runtime_info,
            check_update_nocache,
            resolve_latest_github_release,
            append_black_box_log,
            get_black_box_report,
            export_black_box_txt,
            export_black_box_zip,
            start_system_audio_loopback,
            stop_system_audio_loopback,
            start_native_screen_stream,
            stop_native_screen_stream,
            update_native_stream_config,
            update_native_stream_network_feedback,
            force_native_stream_keyframe,
            list_available_video_encoders,
            check_desktop_clipboard,
            read_desktop_clipboard,
            write_desktop_clipboard_text,
            open_external_url,
        ])
        .build(tauri::generate_context!());

    match app_res {
        Ok(app) => {
            app.run(|app_handle, event| {
                if matches!(event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
                    shutdown_all_subsystems(app_handle);
                }
            });
        }
        Err(err) => {
            let msg = format!("Tauri runtime error: {err}");
            storage::append_crash_log(&msg);
            diagnostics::log_rust_event("APP", "ERROR", &msg);
        }
    }
}

#[cfg(test)]
mod url_validation_tests {
    use super::validate_external_url;

    #[test]
    fn validates_safe_external_urls_and_rejects_injections() {
        assert!(validate_external_url("https://github.com/Amigos8888/Andromeda").is_ok());
        assert!(validate_external_url("http://example.com/path?a=1&b=2").is_ok());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("file:///C:/Windows/calc.exe").is_err());
        assert!(validate_external_url("https://example.com/\" --flag").is_err());
        assert!(validate_external_url("https://user:pass@example.com/").is_err());
        assert!(validate_external_url("https://example.com/a\\b").is_err());
        assert!(validate_external_url("https://example.com/<script>").is_err());
    }
}
