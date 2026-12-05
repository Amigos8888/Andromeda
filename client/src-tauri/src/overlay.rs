use serde::{Deserialize, Serialize};
use std::{
    sync::atomic::{AtomicBool, AtomicU8, Ordering},
    time::Duration,
};
use tauri::{
    AppHandle, Emitter, Manager, Monitor, PhysicalPosition, PhysicalSize, Position, Size,
    WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

pub const OVERLAY_LABEL: &str = "game-overlay";

const STATE_IDLE: u8 = 0;
const STATE_CREATING: u8 = 1;
const STATE_CLOSING: u8 = 2;

static OVERLAY_KEEPALIVE_ACTIVE: AtomicBool = AtomicBool::new(false);
static OVERLAY_KEEPALIVE_THREAD_RUNNING: AtomicBool = AtomicBool::new(false);
// INVARIANT: Never hold a std::sync::Mutex across WebviewWindowBuilder::build() or Win32 calls — prevents AB-BA deadlock with the Win32 UI thread (Audit 1.1).
static OVERLAY_LIFECYCLE_STATE: AtomicU8 = AtomicU8::new(STATE_IDLE);

struct LifecycleStateGuard;

impl Drop for LifecycleStateGuard {
    fn drop(&mut self) {
        OVERLAY_LIFECYCLE_STATE.store(STATE_IDLE, Ordering::Release);
    }
}

fn default_scale_percent() -> u32 {
    100
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OverlayMonitorMetrics {
    screen_height: f64,
    physical_height: u32,
    scale_factor: f64,
    resolution_factor: f64,
}

#[derive(Debug, Clone, Copy)]
struct TargetMonitorRect {
    pos_x: i32,
    pos_y: i32,
    width: u32,
    height: u32,
    scale_factor: f64,
}

#[cfg(windows)]
fn resolve_foreground_monitor_win32(app: &AppHandle) -> Option<TargetMonitorRect> {
    use windows::Win32::Graphics::Gdi::HMONITOR as WinHmonitor;
    use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
    use windows_sys::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowThreadProcessId,
    };

    let self_pid = std::process::id();
    let fg_hwnd = unsafe { GetForegroundWindow() };
    let mut target_hwnd = std::ptr::null_mut();

    // Приоритет: монитор активной игры / стороннего окна (Audit 9.2)
    if !fg_hwnd.is_null() {
        let mut fg_pid: u32 = 0;
        unsafe {
            GetWindowThreadProcessId(fg_hwnd, &mut fg_pid);
        }
        if fg_pid != 0 && fg_pid != self_pid {
            target_hwnd = fg_hwnd;
        }
    }

    if target_hwnd.is_null() {
        if let Some(main_win) = app.get_webview_window("main") {
            if let Ok(raw) = main_win.hwnd() {
                target_hwnd = raw.0 as windows_sys::Win32::Foundation::HWND;
            }
        }
    }

    if target_hwnd.is_null() {
        return None;
    }

    let hmon = unsafe { MonitorFromWindow(target_hwnd, MONITOR_DEFAULTTONEAREST) };
    if hmon.is_null() {
        return None;
    }

    let mut info: MONITORINFO = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
    let ok = unsafe { GetMonitorInfoW(hmon, &mut info) };
    if ok == 0 {
        return None;
    }

    let width = (info.rcMonitor.right - info.rcMonitor.left).max(1) as u32;
    let height = (info.rcMonitor.bottom - info.rcMonitor.top).max(1) as u32;

    let mut dpi_x: u32 = 96;
    let mut dpi_y: u32 = 96;
    let scale_factor = unsafe {
        if GetDpiForMonitor(
            WinHmonitor(hmon),
            MDT_EFFECTIVE_DPI,
            &mut dpi_x,
            &mut dpi_y,
        )
        .is_ok()
            && dpi_x >= 96
        {
            (dpi_x as f64 / 96.0).clamp(1.0, 4.0)
        } else {
            1.0
        }
    };

    Some(TargetMonitorRect {
        pos_x: info.rcMonitor.left,
        pos_y: info.rcMonitor.top,
        width,
        height,
        scale_factor,
    })
}

fn resolve_active_monitor_rect(
    app: &AppHandle,
    overlay: Option<&WebviewWindow>,
) -> Option<TargetMonitorRect> {
    #[cfg(windows)]
    if let Some(rect) = resolve_foreground_monitor_win32(app) {
        return Some(rect);
    }

    let fallback_mon: Option<Monitor> = app
        .get_webview_window("main")
        .and_then(|w| w.current_monitor().ok().flatten())
        .or_else(|| {
            overlay.and_then(|ov| {
                ov.primary_monitor()
                    .ok()
                    .flatten()
                    .or_else(|| ov.current_monitor().ok().flatten())
            })
        })
        .or_else(|| app.primary_monitor().ok().flatten());

    fallback_mon.map(|mon| TargetMonitorRect {
        pos_x: mon.position().x,
        pos_y: mon.position().y,
        width: mon.size().width,
        height: mon.size().height,
        scale_factor: mon.scale_factor().max(1.0),
    })
}

fn compute_monitor_metrics_rect(rect: TargetMonitorRect) -> OverlayMonitorMetrics {
    let scale_factor = rect.scale_factor.max(1.0);
    let physical_height = rect.height;
    let screen_height = (physical_height as f64) / scale_factor;
    let resolution_factor = (screen_height / 1080.0).clamp(0.85, 1.75);
    OverlayMonitorMetrics {
        screen_height,
        physical_height,
        scale_factor,
        resolution_factor,
    }
}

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

#[cfg(windows)]
fn apply_win32_overlay_styles(overlay: &WebviewWindow, force_frame_changed: bool) {
    use windows_sys::Win32::{
        Foundation::HWND,
        UI::WindowsAndMessaging::{
            GetWindow, GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE,
            GW_HWNDPREV, HWND_TOPMOST, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
            WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT,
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
                let style_changed = next_ex != current_ex;
                if style_changed {
                    SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next_ex);
                }

                // В keepalive-цикле не дёргаем DWM через SetWindowPos/SWP_FRAMECHANGED,
                // если стили не менялись и оверлей уже находится на вершине Z-порядка (Audit 2.9).
                let need_z_reassert = if style_changed || force_frame_changed {
                    true
                } else {
                    let is_topmost = (current_ex & (WS_EX_TOPMOST as isize)) != 0;
                    if !is_topmost {
                        true
                    } else {
                        let prev = GetWindow(hwnd, GW_HWNDPREV);
                        !prev.is_null()
                    }
                };

                if need_z_reassert {
                    let mut flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
                    if style_changed || force_frame_changed {
                        flags |= SWP_FRAMECHANGED;
                    }
                    SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, flags);
                }
            }
        }
    }
}

#[cfg(windows)]
fn show_overlay_no_activate(overlay: &WebviewWindow) {
    use windows_sys::Win32::{
        Foundation::HWND,
        UI::WindowsAndMessaging::{ShowWindow, SW_SHOWNOACTIVATE},
    };

    if let Ok(raw_hwnd) = overlay.hwnd() {
        let hwnd = raw_hwnd.0 as HWND;
        if !hwnd.is_null() {
            unsafe {
                ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            }
            return;
        }
    }
    if let Err(err) = overlay.show() {
        log_overlay_warning(format!("Overlay show fallback warning: {err}"));
    }
}

fn log_overlay_warning(message: String) {
    crate::storage::append_crash_log(&message);
    crate::diagnostics::log_rust_event("APP", "WARN", &message);
}

fn enforce_click_through_flags(overlay: &WebviewWindow) {
    if let Err(err) = overlay.set_ignore_cursor_events(true) {
        log_overlay_warning(format!("Overlay click-through warning: {err}"));
    }
    if let Err(err) = overlay.set_always_on_top(true) {
        log_overlay_warning(format!("Overlay always-on-top warning: {err}"));
    }
    let _ = overlay.set_skip_taskbar(true);
    let _ = overlay.set_focusable(false);
    let _ = overlay.set_shadow(false);

    #[cfg(windows)]
    apply_win32_overlay_styles(overlay, true);
}

fn start_overlay_topmost_keepalive(app: &AppHandle) {
    OVERLAY_KEEPALIVE_ACTIVE.store(true, Ordering::Release);
    if OVERLAY_KEEPALIVE_THREAD_RUNNING.swap(true, Ordering::AcqRel) {
        return;
    }

    let handle = app.clone();
    let spawn_res = std::thread::Builder::new()
        .name("andromeda-overlay-topmost".into())
        .spawn(move || {
            while OVERLAY_KEEPALIVE_ACTIVE.load(Ordering::Acquire) && !crate::is_app_shutting_down()
            {
                for _ in 0..8 {
                    if !OVERLAY_KEEPALIVE_ACTIVE.load(Ordering::Acquire)
                        || crate::is_app_shutting_down()
                    {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(250));
                }
                if !OVERLAY_KEEPALIVE_ACTIVE.load(Ordering::Acquire)
                    || crate::is_app_shutting_down()
                {
                    break;
                }
                let Some(overlay) = handle.get_webview_window(OVERLAY_LABEL) else {
                    OVERLAY_KEEPALIVE_ACTIVE.store(false, Ordering::Release);
                    break;
                };
                if overlay.is_visible().unwrap_or(false) {
                    #[cfg(windows)]
                    apply_win32_overlay_styles(&overlay, false);
                    #[cfg(not(windows))]
                    let _ = overlay.set_always_on_top(true);
                }
            }
            OVERLAY_KEEPALIVE_THREAD_RUNNING.store(false, Ordering::Release);
        });

    if let Err(err) = spawn_res {
        OVERLAY_KEEPALIVE_THREAD_RUNNING.store(false, Ordering::Release);
        log_overlay_warning(format!("Overlay keepalive thread warning: {err}"));
    }
}

fn stop_overlay_topmost_keepalive() {
    OVERLAY_KEEPALIVE_ACTIVE.store(false, Ordering::Release);
}

fn apply_overlay_config(app: &AppHandle, overlay: &WebviewWindow, cfg: &OverlayWindowConfig) {
    enforce_click_through_flags(overlay);

    // Используем полные экранные координаты активного монитора с учётом per-monitor DPI (Audit 9.2)
    let rect = resolve_active_monitor_rect(app, Some(overlay));

    let Some(rect) = rect else {
        let (logical_w, logical_h) = compute_logical_dimensions(Some(cfg), 1.0, 960.0);
        let _ = overlay.set_size(Size::Logical(tauri::LogicalSize::new(logical_w, logical_h)));
        return;
    };

    let metrics = compute_monitor_metrics_rect(rect);
    let scale = metrics.scale_factor;

    let offset_y_logical = cfg.offset_y.clamp(8, 128) as f64;
    let max_logical_h = (metrics.screen_height - offset_y_logical - 16.0).max(160.0);
    let (logical_w, logical_h) =
        compute_logical_dimensions(Some(cfg), metrics.resolution_factor, max_logical_h);

    let phys_w = (logical_w * scale).ceil().max(160.0) as u32;
    let phys_h = (logical_h * scale).ceil().max(112.0) as u32;
    if let Err(err) = overlay.set_size(Size::Physical(PhysicalSize::new(phys_w, phys_h))) {
        log_overlay_warning(format!("Overlay set_size warning: {err}"));
    }

    let margin_x = (cfg.offset_x.clamp(8, 128) as f64 * scale).round() as i32;
    let margin_y = (offset_y_logical * scale).round() as i32;

    let mon_w = rect.width as i32;
    let mon_h = rect.height as i32;
    let win_w = phys_w as i32;
    let win_h = phys_h as i32;

    let (x, y) = match cfg.corner.as_str() {
        "top-right" => (
            rect.pos_x + (mon_w - win_w - margin_x).max(0),
            rect.pos_y + margin_y,
        ),
        "bottom-left" => (
            rect.pos_x + margin_x,
            rect.pos_y + (mon_h - win_h - margin_y).max(0),
        ),
        "bottom-right" => (
            rect.pos_x + (mon_w - win_w - margin_x).max(0),
            rect.pos_y + (mon_h - win_h - margin_y).max(0),
        ),
        _ => (rect.pos_x + margin_x, rect.pos_y + margin_y),
    };

    if let Err(err) = overlay.set_position(Position::Physical(PhysicalPosition::new(x, y))) {
        log_overlay_warning(format!("Overlay set_position warning: {err}"));
    }

    let _ = app.emit_to(OVERLAY_LABEL, "game-overlay-monitor-metrics", metrics);
}

fn is_already_exists_error(err: &tauri::Error) -> bool {
    let lower = err.to_string().to_ascii_lowercase();
    lower.contains("already exists") || lower.contains("webview with label")
}

/// Ленивое создание прозрачного click-through окна game-overlay без удержания Mutex (lock-free atomic state machine).
fn ensure_overlay_window(
    app: &AppHandle,
    cfg: Option<&OverlayWindowConfig>,
) -> Result<WebviewWindow, String> {
    if let Some(existing) = app.get_webview_window(OVERLAY_LABEL) {
        enforce_click_through_flags(&existing);
        return Ok(existing);
    }

    // Ждём завершения параллельного создания/закрытия через атомарный state-machine БЕЗ Mutex (Audit 1.1)
    let mut acquired = false;
    for _ in 0..40 {
        if let Some(existing) = app.get_webview_window(OVERLAY_LABEL) {
            enforce_click_through_flags(&existing);
            return Ok(existing);
        }
        if OVERLAY_LIFECYCLE_STATE
            .compare_exchange(
                STATE_IDLE,
                STATE_CREATING,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok()
        {
            acquired = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    if !acquired {
        if let Some(existing) = app.get_webview_window(OVERLAY_LABEL) {
            enforce_click_through_flags(&existing);
            return Ok(existing);
        }
        return Err("game-overlay window transition busy".to_string());
    }
    let _state_guard = LifecycleStateGuard;

    if let Some(existing) = app.get_webview_window(OVERLAY_LABEL) {
        enforce_click_through_flags(&existing);
        return Ok(existing);
    }

    let initial_res_factor = resolve_active_monitor_rect(app, None)
        .map(|r| compute_monitor_metrics_rect(r).resolution_factor)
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

    let overlay = match builder.build() {
        Ok(win) => win,
        Err(err) => {
            if let Some(existing) = app.get_webview_window(OVERLAY_LABEL) {
                enforce_click_through_flags(&existing);
                return Ok(existing);
            }
            if is_already_exists_error(&err) {
                std::thread::sleep(Duration::from_millis(25));
                if let Some(existing) = app.get_webview_window(OVERLAY_LABEL) {
                    enforce_click_through_flags(&existing);
                    return Ok(existing);
                }
            }
            return Err(format!("Failed to create game-overlay window: {err}"));
        }
    };

    enforce_click_through_flags(&overlay);
    Ok(overlay)
}

pub fn configure_overlay(app: &AppHandle, cfg: &OverlayWindowConfig) -> Result<(), String> {
    if OVERLAY_LIFECYCLE_STATE.load(Ordering::Acquire) == STATE_CLOSING {
        return Ok(());
    }
    if let Some(overlay) = app.get_webview_window(OVERLAY_LABEL) {
        apply_overlay_config(app, &overlay, cfg);
    }
    Ok(())
}

pub fn set_overlay_visible(
    app: &AppHandle,
    visible: bool,
    cfg: Option<OverlayWindowConfig>,
) -> Result<(), String> {
    if crate::is_app_shutting_down() {
        stop_overlay_topmost_keepalive();
        return Ok(());
    }

    if visible {
        let overlay = ensure_overlay_window(app, cfg.as_ref())?;
        if let Some(ref config) = cfg {
            apply_overlay_config(app, &overlay, config);
        } else {
            enforce_click_through_flags(&overlay);
        }
        #[cfg(windows)]
        show_overlay_no_activate(&overlay);
        #[cfg(not(windows))]
        if let Err(err) = overlay.show() {
            log_overlay_warning(format!("Overlay show warning: {err}"));
        }
        enforce_click_through_flags(&overlay);
        start_overlay_topmost_keepalive(app);
    } else {
        stop_overlay_topmost_keepalive();
        if let Some(overlay) = app.get_webview_window(OVERLAY_LABEL) {
            if let Err(err) = overlay.hide() {
                log_overlay_warning(format!("Overlay hide warning: {err}"));
            }
            enforce_click_through_flags(&overlay);
        }
    }
    Ok(())
}

pub fn emit_overlay_state(app: &AppHandle, payload: serde_json::Value) {
    if app.get_webview_window(OVERLAY_LABEL).is_some() {
        if let Err(err) = app.emit_to(OVERLAY_LABEL, "game-overlay-state", payload) {
            log_overlay_warning(format!("Overlay state emit warning: {err}"));
        }
    }
}

pub fn close_overlay_window(app: &AppHandle) {
    stop_overlay_topmost_keepalive();
    // Не берём блокирующий Mutex: безопасно закрываем окно даже если вызвано с Win32 UI thread (Audit 1.1)
    let acquired = OVERLAY_LIFECYCLE_STATE
        .compare_exchange(
            STATE_IDLE,
            STATE_CLOSING,
            Ordering::AcqRel,
            Ordering::Acquire,
        )
        .is_ok();
    let _guard = acquired.then_some(LifecycleStateGuard);
    if let Some(overlay) = app.get_webview_window(OVERLAY_LABEL) {
        if overlay.close().is_err() {
            let _ = overlay.destroy();
        }
    }
}

pub fn is_main_window_foreground(app: &AppHandle) -> bool {
    let Some(main_win) = app.get_webview_window("main") else {
        return false;
    };
    let visible = main_win.is_visible().unwrap_or(false);
    let minimized = main_win.is_minimized().unwrap_or(false);
    let focused = main_win.is_focused().unwrap_or(false);
    visible && !minimized && focused
}
