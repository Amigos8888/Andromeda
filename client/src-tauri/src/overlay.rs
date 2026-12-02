use serde::Deserialize;
#[cfg(not(target_os = "android"))]
use serde::Serialize;
use tauri::AppHandle;

#[cfg(not(target_os = "android"))]
use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
#[cfg(not(target_os = "android"))]
use tauri::{
    Emitter, Manager, Monitor, PhysicalPosition, PhysicalSize, Position, Size, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder,
};

#[cfg(not(target_os = "android"))]
pub const OVERLAY_LABEL: &str = "game-overlay";

#[cfg(not(target_os = "android"))]
static OVERLAY_KEEPALIVE_ACTIVE: AtomicBool = AtomicBool::new(false);
#[cfg(not(target_os = "android"))]
static OVERLAY_KEEPALIVE_THREAD_RUNNING: AtomicBool = AtomicBool::new(false);

fn default_scale_percent() -> u32 {
    100
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(target_os = "android", allow(dead_code))]
pub struct OverlayWindowConfig {
    pub corner: String,
    pub offset_x: i32,
    pub offset_y: i32,
    pub compact: bool,
    #[serde(default = "default_scale_percent")]
    pub scale_percent: u32,
    pub participant_count: usize,
    #[serde(default)]
    pub has_test_banner: bool,
}

#[cfg(not(target_os = "android"))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OverlayMonitorMetrics {
    screen_height: f64,
    physical_height: u32,
    scale_factor: f64,
    resolution_factor: f64,
}

#[cfg(not(target_os = "android"))]
fn resolve_active_monitor(app: &AppHandle, overlay: Option<&WebviewWindow>) -> Option<Monitor> {
    if let Some(main_win) = app.get_webview_window("main") {
        if let Ok(Some(mon)) = main_win.current_monitor() {
            return Some(mon);
        }
    }
    if let Some(ov) = overlay {
        if let Ok(Some(mon)) = ov.primary_monitor() {
            return Some(mon);
        }
        if let Ok(Some(mon)) = ov.current_monitor() {
            return Some(mon);
        }
    }
    app.primary_monitor().ok().flatten()
}

#[cfg(not(target_os = "android"))]
fn compute_monitor_metrics(monitor: &Monitor) -> OverlayMonitorMetrics {
    let scale_factor = monitor.scale_factor().max(1.0);
    let physical_height = monitor.size().height;
    let screen_height = (physical_height as f64) / scale_factor;
    let resolution_factor = (screen_height / 1080.0).clamp(0.85, 1.75);
    OverlayMonitorMetrics {
        screen_height,
        physical_height,
        scale_factor,
        resolution_factor,
    }
}

#[cfg(not(target_os = "android"))]
fn compute_logical_dimensions(
    cfg: Option<&OverlayWindowConfig>,
    resolution_factor: f64,
    max_logical_h: f64,
) -> (f64, f64) {
    let scale_pct = cfg
        .map(|c| {
            if c.scale_percent > 0 {
                c.scale_percent.clamp(80, 130)
            } else if c.compact {
                85
            } else {
                100
            }
        })
        .unwrap_or(100);
    let clamped_res = resolution_factor.clamp(0.85, 1.75);
    let factor = clamped_res * (scale_pct as f64 / 100.0);
    let rows = cfg.map(|c| c.participant_count).unwrap_or(2).clamp(1, 6) as f64;
    let test_banner_h = if cfg.map(|c| c.has_test_banner).unwrap_or(false) {
        (34.0 * factor).ceil()
    } else {
        0.0
    };
    // Запас ширины (352 * factor) гарантирует, что капсула maxWidth=312*factor + тени не обрежутся
    let logical_w = (352.0 * factor).ceil().clamp(240.0, 880.0);
    // Точная высота плашек с учётом масштаба + запас снизу под свечение и отступы
    let row_pitch = (60.0 * factor).ceil();
    let base_padding = (32.0 + 28.0 * factor.max(1.0)).ceil();
    let upper_h = max_logical_h.max(160.0);
    let logical_h = (rows * row_pitch + test_banner_h + base_padding).clamp(112.0, upper_h);
    (logical_w, logical_h)
}

#[cfg(all(windows, not(target_os = "android")))]
fn apply_win32_overlay_styles(overlay: &WebviewWindow) {
    use windows_sys::Win32::{
        Foundation::HWND,
        UI::WindowsAndMessaging::{
            GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, HWND_TOPMOST,
            SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, WS_EX_NOACTIVATE,
            WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT,
        },
    };

    if let Ok(raw_hwnd) = overlay.hwnd() {
        let hwnd = raw_hwnd.0 as HWND;
        if !hwnd.is_null() {
            unsafe {
                let current_ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
                let required_ex =
                    (WS_EX_TOPMOST | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)
                        as isize;
                let next_ex = current_ex | required_ex;
                if next_ex != current_ex {
                    SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next_ex);
                }
                SetWindowPos(
                    hwnd,
                    HWND_TOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
            }
        }
    }
}

#[cfg(not(target_os = "android"))]
fn enforce_click_through_flags(overlay: &WebviewWindow) {
    if let Err(err) = overlay.set_ignore_cursor_events(true) {
        crate::storage::append_crash_log(&format!("Overlay click-through warning: {err}"));
    }
    if let Err(err) = overlay.set_always_on_top(true) {
        crate::storage::append_crash_log(&format!("Overlay always-on-top warning: {err}"));
    }
    let _ = overlay.set_skip_taskbar(true);
    let _ = overlay.set_focusable(false);
    let _ = overlay.set_shadow(false);

    #[cfg(windows)]
    apply_win32_overlay_styles(overlay);
}

#[cfg(not(target_os = "android"))]
fn start_overlay_topmost_keepalive(app: &AppHandle) {
    OVERLAY_KEEPALIVE_ACTIVE.store(true, Ordering::Release);
    if OVERLAY_KEEPALIVE_THREAD_RUNNING.swap(true, Ordering::AcqRel) {
        return;
    }

    let handle = app.clone();
    let spawn_res = std::thread::Builder::new()
        .name("andromeda-overlay-topmost".into())
        .spawn(move || {
            while OVERLAY_KEEPALIVE_ACTIVE.load(Ordering::Acquire) {
                std::thread::sleep(Duration::from_secs(2));
                if !OVERLAY_KEEPALIVE_ACTIVE.load(Ordering::Acquire) {
                    break;
                }
                let Some(overlay) = handle.get_webview_window(OVERLAY_LABEL) else {
                    OVERLAY_KEEPALIVE_ACTIVE.store(false, Ordering::Release);
                    break;
                };
                if overlay.is_visible().unwrap_or(false) {
                    let _ = overlay.set_always_on_top(true);
                    #[cfg(windows)]
                    apply_win32_overlay_styles(&overlay);
                }
            }
            OVERLAY_KEEPALIVE_THREAD_RUNNING.store(false, Ordering::Release);
        });

    if let Err(err) = spawn_res {
        OVERLAY_KEEPALIVE_THREAD_RUNNING.store(false, Ordering::Release);
        crate::storage::append_crash_log(&format!("Overlay keepalive thread warning: {err}"));
    }
}

#[cfg(not(target_os = "android"))]
fn stop_overlay_topmost_keepalive() {
    OVERLAY_KEEPALIVE_ACTIVE.store(false, Ordering::Release);
}

#[cfg(not(target_os = "android"))]
fn apply_overlay_config(app: &AppHandle, overlay: &WebviewWindow, cfg: &OverlayWindowConfig) {
    enforce_click_through_flags(overlay);

    // Используем полные экранные координаты активного монитора (monitor.position() / monitor.size()),
    // а не work_area, чтобы скрытие панели задач в полноэкранной игре не сдвигало оверлей
    let monitor = resolve_active_monitor(app, Some(overlay));

    let Some(monitor) = monitor else {
        let (logical_w, logical_h) = compute_logical_dimensions(Some(cfg), 1.0, 960.0);
        let _ = overlay.set_size(Size::Logical(tauri::LogicalSize::new(logical_w, logical_h)));
        return;
    };

    let metrics = compute_monitor_metrics(&monitor);
    let scale = metrics.scale_factor;
    let mon_pos = monitor.position();
    let mon_size = monitor.size();

    let offset_y_logical = cfg.offset_y.clamp(8, 128) as f64;
    let max_logical_h = (metrics.screen_height - offset_y_logical - 16.0).max(160.0);
    let (logical_w, logical_h) =
        compute_logical_dimensions(Some(cfg), metrics.resolution_factor, max_logical_h);

    let phys_w = (logical_w * scale).ceil().max(160.0) as u32;
    let phys_h = (logical_h * scale).ceil().max(112.0) as u32;
    if let Err(err) = overlay.set_size(Size::Physical(PhysicalSize::new(phys_w, phys_h))) {
        crate::storage::append_crash_log(&format!("Overlay set_size warning: {err}"));
    }

    let margin_x = (cfg.offset_x.clamp(8, 128) as f64 * scale).round() as i32;
    let margin_y = (offset_y_logical * scale).round() as i32;

    let mon_w = mon_size.width as i32;
    let mon_h = mon_size.height as i32;
    let win_w = phys_w as i32;
    let win_h = phys_h as i32;

    let (x, y) = match cfg.corner.as_str() {
        "top-right" => (
            mon_pos.x + (mon_w - win_w - margin_x).max(0),
            mon_pos.y + margin_y,
        ),
        "bottom-left" => (
            mon_pos.x + margin_x,
            mon_pos.y + (mon_h - win_h - margin_y).max(0),
        ),
        "bottom-right" => (
            mon_pos.x + (mon_w - win_w - margin_x).max(0),
            mon_pos.y + (mon_h - win_h - margin_y).max(0),
        ),
        _ => (mon_pos.x + margin_x, mon_pos.y + margin_y),
    };

    if let Err(err) = overlay.set_position(Position::Physical(PhysicalPosition::new(x, y))) {
        crate::storage::append_crash_log(&format!("Overlay set_position warning: {err}"));
    }

    let _ = app.emit_to(OVERLAY_LABEL, "game-overlay-monitor-metrics", metrics);
}

/**
 * Ленивое создание прозрачного click-through окна game-overlay по требованию
 * (только во время активного звонка или 5-сек теста).
 * Копирует точные additionalBrowserArgs главного окна, чтобы WebView2 на Windows
 * разделял общую среду без ошибки ERROR_INVALID_STATE (0x8007139F).
 */
#[cfg(not(target_os = "android"))]
fn ensure_overlay_window(
    app: &AppHandle,
    cfg: Option<&OverlayWindowConfig>,
) -> Result<WebviewWindow, String> {
    if let Some(existing) = app.get_webview_window(OVERLAY_LABEL) {
        return Ok(existing);
    }

    let initial_res_factor = resolve_active_monitor(app, None)
        .map(|m| compute_monitor_metrics(&m).resolution_factor)
        .unwrap_or(1.0);
    let (logical_w, logical_h) = compute_logical_dimensions(cfg, initial_res_factor, 960.0);

    let mut builder = WebviewWindowBuilder::new(
        app,
        OVERLAY_LABEL,
        WebviewUrl::App("index.html#/overlay".into()),
    )
    .title("Andromeda Overlay")
    .inner_size(logical_w, logical_h)
    .position(20.0, 20.0)
    .visible(false)
    .transparent(true)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .shadow(false)
    .resizable(false)
    .focused(false)
    .focusable(false);

    if let Some(args) = app
        .config()
        .app
        .windows
        .first()
        .and_then(|w| w.additional_browser_args.as_deref())
    {
        builder = builder.additional_browser_args(args);
    }

    let overlay = builder
        .build()
        .map_err(|e| format!("Failed to create game-overlay window: {e}"))?;

    enforce_click_through_flags(&overlay);
    Ok(overlay)
}

#[cfg(not(target_os = "android"))]
pub fn configure_overlay(app: &AppHandle, cfg: &OverlayWindowConfig) -> Result<(), String> {
    if let Some(overlay) = app.get_webview_window(OVERLAY_LABEL) {
        apply_overlay_config(app, &overlay, cfg);
    }
    Ok(())
}

#[cfg(target_os = "android")]
pub fn configure_overlay(_app: &AppHandle, _cfg: &OverlayWindowConfig) -> Result<(), String> {
    Ok(())
}

#[cfg(not(target_os = "android"))]
pub fn set_overlay_visible(
    app: &AppHandle,
    visible: bool,
    cfg: Option<OverlayWindowConfig>,
) -> Result<(), String> {
    if visible {
        let overlay = ensure_overlay_window(app, cfg.as_ref())?;
        if let Some(ref config) = cfg {
            apply_overlay_config(app, &overlay, config);
        } else {
            enforce_click_through_flags(&overlay);
        }
        if let Err(err) = overlay.show() {
            crate::storage::append_crash_log(&format!("Overlay show warning: {err}"));
        }
        enforce_click_through_flags(&overlay);
        start_overlay_topmost_keepalive(app);
    } else {
        stop_overlay_topmost_keepalive();
        close_overlay_window(app);
    }
    Ok(())
}

#[cfg(target_os = "android")]
pub fn set_overlay_visible(
    _app: &AppHandle,
    _visible: bool,
    _cfg: Option<OverlayWindowConfig>,
) -> Result<(), String> {
    Ok(())
}

#[cfg(not(target_os = "android"))]
pub fn emit_overlay_state(app: &AppHandle, payload: serde_json::Value) {
    if app.get_webview_window(OVERLAY_LABEL).is_some() {
        if let Err(err) = app.emit_to(OVERLAY_LABEL, "game-overlay-state", payload) {
            crate::storage::append_crash_log(&format!("Overlay state emit warning: {err}"));
        }
    }
}

#[cfg(target_os = "android")]
pub fn emit_overlay_state(_app: &AppHandle, _payload: serde_json::Value) {}

#[cfg(not(target_os = "android"))]
pub fn close_overlay_window(app: &AppHandle) {
    stop_overlay_topmost_keepalive();
    if let Some(overlay) = app.get_webview_window(OVERLAY_LABEL) {
        if overlay.close().is_err() {
            let _ = overlay.destroy();
        }
    }
}

#[cfg(not(target_os = "android"))]
pub fn is_main_window_foreground(app: &AppHandle) -> bool {
    let Some(main_win) = app.get_webview_window("main") else {
        return false;
    };
    let visible = main_win.is_visible().unwrap_or(false);
    let minimized = main_win.is_minimized().unwrap_or(false);
    let focused = main_win.is_focused().unwrap_or(false);
    visible && !minimized && focused
}

#[cfg(target_os = "android")]
pub fn is_main_window_foreground(_app: &AppHandle) -> bool {
    true
}
