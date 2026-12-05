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
use std::sync::{atomic::Ordering, Arc};
use storage::{
    PersistedAppConfig, PersistedChatHistory, PersistentAvatarRecord, PersistentAvatarSavePayload,
};
use system_audio::SystemAudioStartInfo;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State, Webview, WindowEvent};
use updater_watch::{BuildRuntimeInfo, ResolvedLatestRelease, UpdateCheckMetadata};

pub fn install_early_crash_logger() {
    storage::install_early_crash_logger();
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MainWindowVisibilityPayload {
    obscured: bool,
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
    state.ptt_pressed.store(false, Ordering::Release);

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
    if !in_call {
        state.streaming.store(false, Ordering::Release);
    }

    if prev_in_call != in_call {
        let streaming = state.streaming.load(Ordering::Acquire);
        performance::apply_runtime_priority(in_call, streaming);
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
) -> Result<SystemAudioStartInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        system_audio::start_system_audio_loopback(app, target_pid)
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
    config: NativeStreamConfig,
    on_frame: Channel<InvokeResponseBody>,
) -> Result<NativeStreamStartInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        native_stream::start_native_screen_stream(config, on_frame)
    })
    .await
    .map_err(|err| format!("Ошибка фонового запуска нативного стрима: {err}"))?
}

#[tauri::command]
fn stop_native_screen_stream() -> bool {
    native_stream::stop_native_screen_stream()
}

#[tauri::command]
fn update_native_stream_config(bitrate_kbps: Option<u32>, fps: Option<u32>) -> bool {
    native_stream::update_native_stream_config(bitrate_kbps, fps)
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

#[tauri::command]
async fn read_desktop_clipboard(
    text_only: Option<bool>,
) -> Result<clipboard::DesktopClipboardContent, String> {
    let only_text = text_only.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || clipboard::read_desktop_clipboard(only_text))
        .await
        .map_err(|err| format!("Ошибка фонового чтения буфера обмена: {err}"))?
}

#[tauri::command]
async fn write_desktop_clipboard_text(text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || clipboard::write_desktop_clipboard_text(&text))
        .await
        .map_err(|err| format!("Ошибка фоновой записи в буфер обмена: {err}"))?
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if trimmed.is_empty()
        || trimmed.len() > 2048
        || trimmed.contains('\r')
        || trimmed.contains('\n')
        || trimmed.contains('\0')
    {
        return Err("Invalid URL".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("https://") && !lower.starts_with("http://") {
        return Err("Only http/https URLs are allowed".to_string());
    }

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
        let target: Vec<u16> = OsStr::new(trimmed)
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
        let _ = trimmed;
        Err("External URL launch is handled natively on this platform".to_string())
    }
}

pub fn run() {
    // Гарантируем установку криптопровайдера rustls (ring) ДО любых HTTP/HTTPS запросов
    // апдейтера и плагинов, исключая панику reqwest `No rustls crypto provider is configured`.
    updater_watch::ensure_rustls_crypto_provider();

    let runtime_state = Arc::new(AppRuntimeState::new());
    let hook_state = Arc::clone(&runtime_state);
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
            let _ = performance::disable_eco_qos_for_process_tree();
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
            game_activity::start_game_activity_monitor(app.handle().clone());
            updater_watch::start_update_watcher(app.handle().clone());
            std::thread::spawn(|| {
                std::thread::sleep(std::time::Duration::from_millis(2500));
                let _ = performance::disable_eco_qos_for_process_tree();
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
                        MainWindowVisibilityPayload { obscured: true },
                    );
                    let is_streaming = close_state.is_streaming();
                    let is_in_call = close_state.is_in_call();
                    if is_streaming || is_in_call {
                        std::thread::spawn(move || {
                            performance::apply_runtime_priority(is_in_call, is_streaming);
                        });
                    } else {
                        performance::trim_working_set();
                        std::thread::spawn(|| {
                            let _ = performance::disable_eco_qos_for_process_tree();
                        });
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
                        MainWindowVisibilityPayload { obscured },
                    );
                    let is_streaming = close_state.is_streaming();
                    let is_in_call = close_state.is_in_call();
                    std::thread::spawn(move || {
                        let _ = performance::disable_eco_qos_for_process_tree();
                        if obscured && is_streaming {
                            performance::apply_runtime_priority(true, true);
                        } else if is_in_call || is_streaming {
                            performance::apply_runtime_priority(is_in_call, is_streaming);
                        }
                    });
                }
                WindowEvent::Resized(_) => {
                    let minimized = window.is_minimized().unwrap_or(false);
                    let visible = window.is_visible().unwrap_or(false);
                    let prev_minimized = resize_was_minimized
                        .swap(minimized, std::sync::atomic::Ordering::AcqRel);
                    close_state
                        .main_window_visible
                        .store(visible && !minimized, Ordering::Release);
                    if minimized != prev_minimized {
                        performance::notify_perf_badge_state_changed();
                    }
                    if minimized {
                        let _ = window.app_handle().emit_to(
                            "main",
                            "main-window-visibility",
                            MainWindowVisibilityPayload { obscured: true },
                        );
                    }
                    if minimized != prev_minimized {
                        let is_streaming = close_state.is_streaming();
                        let is_in_call = close_state.is_in_call();
                        std::thread::spawn(move || {
                            let _ = performance::disable_eco_qos_for_process_tree();
                            if minimized && is_streaming {
                                performance::apply_runtime_priority(true, true);
                            } else if is_in_call || is_streaming {
                                performance::apply_runtime_priority(is_in_call, is_streaming);
                            }
                        });
                    }
                }
                WindowEvent::Destroyed => {
                    let _ = native_stream::stop_native_screen_stream();
                    let _ = system_audio::stop_system_audio_loopback();
                    performance::apply_runtime_priority(false, false);
                    overlay::close_overlay_window(window.app_handle());
                    incoming_call::close_incoming_call_window(window.app_handle());
                }
                _ => {}
            }
        });

    let result = builder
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
        .run(tauri::generate_context!());

    if let Err(err) = result {
        let msg = format!("Tauri runtime error: {err}");
        storage::append_crash_log(&msg);
        diagnostics::log_rust_event("APP", "ERROR", &msg);
    }
}
