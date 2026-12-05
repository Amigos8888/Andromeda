use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Position, Size, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder,
};

pub const INCOMING_CALL_LABEL: &str = "incoming-call";

const LOGICAL_WIDTH: f64 = 368.0;
const LOGICAL_HEIGHT: f64 = 164.0;
const MARGIN_LOGICAL: f64 = 18.0;

// INVARIANT: Never hold a std::sync::Mutex across WebviewWindowBuilder::build() or Win32 window calls;
// serialize creation with an atomic flag only (Audit 1.1, 1.9).
static INCOMING_CALL_CREATING: AtomicBool = AtomicBool::new(false);

struct CreatingGuard;

impl Drop for CreatingGuard {
    fn drop(&mut self) {
        INCOMING_CALL_CREATING.store(false, Ordering::Release);
    }
}

#[cfg(windows)]
fn apply_win32_floating_call_styles(win: &WebviewWindow) {
    use windows_sys::Win32::{
        Foundation::HWND,
        UI::WindowsAndMessaging::{
            GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, HWND_TOPMOST,
            SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, WS_EX_NOACTIVATE,
            WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
        },
    };

    // INVARIANT: Incoming call window MUST use WS_EX_NOACTIVATE + SW_SHOWNOACTIVATE so fullscreen games never minimize (Audit 9.2).
    if let Ok(raw_hwnd) = win.hwnd() {
        let hwnd = raw_hwnd.0 as HWND;
        if !hwnd.is_null() {
            unsafe {
                let current_ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
                let required_ex = (WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE) as isize;
                let next_ex = current_ex | required_ex;
                let changed = next_ex != current_ex;
                if changed {
                    SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next_ex);
                }
                let mut flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
                if changed {
                    flags |= SWP_FRAMECHANGED;
                }
                SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, flags);
            }
        }
    }
}

#[cfg(windows)]
fn show_window_no_activate(win: &WebviewWindow) {
    use windows_sys::Win32::{
        Foundation::HWND,
        UI::WindowsAndMessaging::{
            SetWindowPos, ShowWindow, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
            SWP_SHOWWINDOW, SW_SHOWNOACTIVATE,
        },
    };

    if let Ok(raw_hwnd) = win.hwnd() {
        let hwnd = raw_hwnd.0 as HWND;
        if !hwnd.is_null() {
            unsafe {
                ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                SetWindowPos(
                    hwnd,
                    HWND_TOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
                );
            }
            return;
        }
    }
    if let Err(err) = win.show() {
        log_incoming_call_warning(format!("IncomingCall show fallback warning: {err}"));
    }
}

#[cfg(windows)]
fn resolve_active_work_area_win32() -> Option<(i32, i32, i32, i32, f64)> {
    use windows::Win32::Graphics::Gdi::HMONITOR as WinHmonitor;
    use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
    use windows_sys::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

    let fg_hwnd = unsafe { GetForegroundWindow() };
    if fg_hwnd.is_null() {
        return None;
    }
    let hmon = unsafe { MonitorFromWindow(fg_hwnd, MONITOR_DEFAULTTONEAREST) };
    if hmon.is_null() {
        return None;
    }
    let mut info: MONITORINFO = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
    if unsafe { GetMonitorInfoW(hmon, &mut info) } == 0 {
        return None;
    }
    let mut dpi_x: u32 = 96;
    let mut dpi_y: u32 = 96;
    let scale = unsafe {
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
    let w = (info.rcWork.right - info.rcWork.left).max(1);
    let h = (info.rcWork.bottom - info.rcWork.top).max(1);
    Some((info.rcWork.left, info.rcWork.top, w, h, scale))
}

fn log_incoming_call_warning(message: String) {
    crate::storage::append_crash_log(&message);
    crate::diagnostics::log_rust_event("APP", "WARN", &message);
}

fn position_floating_call_window(app: &AppHandle, win: &WebviewWindow) {
    let _ = win.set_always_on_top(true);
    let _ = win.set_skip_taskbar(true);
    let _ = win.set_shadow(false);
    let _ = win.set_focusable(false);

    #[cfg(windows)]
    if let Some((work_x, work_y, work_w, work_h, scale)) = resolve_active_work_area_win32() {
        let phys_w = (LOGICAL_WIDTH * scale).ceil() as u32;
        let phys_h = (LOGICAL_HEIGHT * scale).ceil() as u32;
        let margin = (MARGIN_LOGICAL * scale).round() as i32;
        if let Err(err) = win.set_size(Size::Physical(PhysicalSize::new(phys_w, phys_h))) {
            log_incoming_call_warning(format!("IncomingCall set_size warning: {err}"));
        }
        let x = work_x + (work_w - phys_w as i32 - margin).max(0);
        let y = work_y + (work_h - phys_h as i32 - margin).max(0);
        if let Err(err) = win.set_position(Position::Physical(PhysicalPosition::new(x, y))) {
            log_incoming_call_warning(format!("IncomingCall set_position warning: {err}"));
        }
        apply_win32_floating_call_styles(win);
        return;
    }

    let monitor = app
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| win.current_monitor().ok().flatten());

    let Some(monitor) = monitor else {
        let _ = win.set_size(Size::Logical(tauri::LogicalSize::new(
            LOGICAL_WIDTH,
            LOGICAL_HEIGHT,
        )));
        #[cfg(windows)]
        apply_win32_floating_call_styles(win);
        return;
    };

    let scale = monitor.scale_factor().max(1.0);
    let work = monitor.work_area();
    let phys_w = (LOGICAL_WIDTH * scale).ceil() as u32;
    let phys_h = (LOGICAL_HEIGHT * scale).ceil() as u32;
    let margin = (MARGIN_LOGICAL * scale).round() as i32;

    if let Err(err) = win.set_size(Size::Physical(PhysicalSize::new(phys_w, phys_h))) {
        log_incoming_call_warning(format!("IncomingCall set_size warning: {err}"));
    }

    let x = work.position.x + (work.size.width as i32 - phys_w as i32 - margin).max(0);
    let y = work.position.y + (work.size.height as i32 - phys_h as i32 - margin).max(0);

    if let Err(err) = win.set_position(Position::Physical(PhysicalPosition::new(x, y))) {
        log_incoming_call_warning(format!("IncomingCall set_position warning: {err}"));
    }

    #[cfg(windows)]
    apply_win32_floating_call_styles(win);
}

fn ensure_incoming_call_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    if let Some(existing) = app.get_webview_window(INCOMING_CALL_LABEL) {
        return Ok(existing);
    }

    let mut acquired = false;
    for _ in 0..30 {
        if let Some(existing) = app.get_webview_window(INCOMING_CALL_LABEL) {
            return Ok(existing);
        }
        if INCOMING_CALL_CREATING
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            acquired = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    if !acquired {
        if let Some(existing) = app.get_webview_window(INCOMING_CALL_LABEL) {
            return Ok(existing);
        }
        return Err("incoming-call window creation already in progress".to_string());
    }
    let _creating_guard = CreatingGuard;

    if let Some(existing) = app.get_webview_window(INCOMING_CALL_LABEL) {
        return Ok(existing);
    }

    let mut builder = WebviewWindowBuilder::new(
        app,
        INCOMING_CALL_LABEL,
        WebviewUrl::App("index.html#/incoming-call".into()),
    )
    .title("Andromeda — Входящий вызов")
    .inner_size(LOGICAL_WIDTH, LOGICAL_HEIGHT)
    .position(40.0, 40.0)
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

    let win = match builder.build() {
        Ok(w) => w,
        Err(err) => {
            if let Some(existing) = app.get_webview_window(INCOMING_CALL_LABEL) {
                return Ok(existing);
            }
            return Err(format!("Failed to create incoming-call window: {err}"));
        }
    };

    position_floating_call_window(app, &win);
    Ok(win)
}

pub fn set_incoming_call_window_visible(app: &AppHandle, visible: bool) -> Result<(), String> {
    if crate::is_app_shutting_down() {
        return Ok(());
    }
    if visible {
        let win = ensure_incoming_call_window(app)?;
        position_floating_call_window(app, &win);
        #[cfg(windows)]
        {
            apply_win32_floating_call_styles(&win);
            show_window_no_activate(&win);
        }
        #[cfg(not(windows))]
        if let Err(err) = win.show() {
            log_incoming_call_warning(format!("IncomingCall show warning: {err}"));
        }
    } else {
        close_incoming_call_window(app);
    }
    Ok(())
}

pub fn emit_incoming_call_state(app: &AppHandle, payload: serde_json::Value) {
    if app.get_webview_window(INCOMING_CALL_LABEL).is_some() {
        if let Err(err) = app.emit_to(INCOMING_CALL_LABEL, "incoming-call-state", payload) {
            log_incoming_call_warning(format!("IncomingCall state emit warning: {err}"));
        }
    }
}

pub fn close_incoming_call_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(INCOMING_CALL_LABEL) {
        if win.close().is_err() {
            let _ = win.destroy();
        }
    }
}
