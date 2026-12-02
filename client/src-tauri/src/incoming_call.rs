use tauri::AppHandle;

#[cfg(not(target_os = "android"))]
use tauri::{
    Emitter, Manager, PhysicalPosition, PhysicalSize, Position, Size, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

#[cfg(not(target_os = "android"))]
pub const INCOMING_CALL_LABEL: &str = "incoming-call";

#[cfg(not(target_os = "android"))]
const LOGICAL_WIDTH: f64 = 368.0;
#[cfg(not(target_os = "android"))]
const LOGICAL_HEIGHT: f64 = 164.0;
#[cfg(not(target_os = "android"))]
const MARGIN_LOGICAL: f64 = 18.0;

#[cfg(all(windows, not(target_os = "android")))]
fn apply_win32_floating_call_styles(win: &WebviewWindow) {
    use windows_sys::Win32::{
        Foundation::HWND,
        UI::WindowsAndMessaging::{
            GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, HWND_TOPMOST,
            SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, WS_EX_TOOLWINDOW,
            WS_EX_TOPMOST,
        },
    };

    if let Ok(raw_hwnd) = win.hwnd() {
        let hwnd = raw_hwnd.0 as HWND;
        if !hwnd.is_null() {
            unsafe {
                let current_ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
                let required_ex = (WS_EX_TOPMOST | WS_EX_TOOLWINDOW) as isize;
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
fn position_floating_call_window(app: &AppHandle, win: &WebviewWindow) {
    let _ = win.set_always_on_top(true);
    let _ = win.set_skip_taskbar(true);
    let _ = win.set_shadow(false);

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
        crate::storage::append_crash_log(&format!("IncomingCall set_size warning: {err}"));
    }

    let x = work.position.x + (work.size.width as i32 - phys_w as i32 - margin).max(0);
    let y = work.position.y + (work.size.height as i32 - phys_h as i32 - margin).max(0);

    if let Err(err) = win.set_position(Position::Physical(PhysicalPosition::new(x, y))) {
        crate::storage::append_crash_log(&format!("IncomingCall set_position warning: {err}"));
    }

    #[cfg(windows)]
    apply_win32_floating_call_styles(win);
}

/**
 * Ленивое создание компактного плавающего окна входящего вызова поверх всех окон
 * (без добавления в статический "windows" в tauri.conf.json).
 * Копирует additionalBrowserArgs главного окна для разделения среды WebView2 на Windows.
 */
#[cfg(not(target_os = "android"))]
fn ensure_incoming_call_window(app: &AppHandle) -> Result<WebviewWindow, String> {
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
    .focusable(true);

    if let Some(args) = app
        .config()
        .app
        .windows
        .first()
        .and_then(|w| w.additional_browser_args.as_deref())
    {
        builder = builder.additional_browser_args(args);
    }

    let win = builder
        .build()
        .map_err(|e| format!("Failed to create incoming-call window: {e}"))?;

    position_floating_call_window(app, &win);
    Ok(win)
}

#[cfg(not(target_os = "android"))]
pub fn set_incoming_call_window_visible(app: &AppHandle, visible: bool) -> Result<(), String> {
    if visible {
        let win = ensure_incoming_call_window(app)?;
        position_floating_call_window(app, &win);
        if let Err(err) = win.show() {
            crate::storage::append_crash_log(&format!("IncomingCall show warning: {err}"));
        }
        #[cfg(windows)]
        apply_win32_floating_call_styles(&win);
    } else {
        close_incoming_call_window(app);
    }
    Ok(())
}

#[cfg(target_os = "android")]
pub fn set_incoming_call_window_visible(_app: &AppHandle, _visible: bool) -> Result<(), String> {
    Ok(())
}

#[cfg(not(target_os = "android"))]
pub fn emit_incoming_call_state(app: &AppHandle, payload: serde_json::Value) {
    if app.get_webview_window(INCOMING_CALL_LABEL).is_some() {
        if let Err(err) = app.emit_to(INCOMING_CALL_LABEL, "incoming-call-state", payload) {
            crate::storage::append_crash_log(&format!("IncomingCall state emit warning: {err}"));
        }
    }
}

#[cfg(target_os = "android")]
pub fn emit_incoming_call_state(_app: &AppHandle, _payload: serde_json::Value) {}

#[cfg(not(target_os = "android"))]
pub fn close_incoming_call_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(INCOMING_CALL_LABEL) {
        if win.close().is_err() {
            let _ = win.destroy();
        }
    }
}

#[cfg(target_os = "android")]
#[allow(dead_code)]
pub fn close_incoming_call_window(_app: &AppHandle) {}
