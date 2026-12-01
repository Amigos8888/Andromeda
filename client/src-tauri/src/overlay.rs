use serde::Deserialize;
use tauri::AppHandle;

#[cfg(not(target_os = "android"))]
use tauri::{
    Emitter, Manager, PhysicalPosition, PhysicalSize, Position, Size, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

#[cfg(not(target_os = "android"))]
pub const OVERLAY_LABEL: &str = "game-overlay";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(target_os = "android", allow(dead_code))]
pub struct OverlayWindowConfig {
    pub corner: String,
    pub offset_x: i32,
    pub offset_y: i32,
    pub compact: bool,
    pub participant_count: usize,
}

#[cfg(not(target_os = "android"))]
fn compute_logical_dimensions(cfg: Option<&OverlayWindowConfig>) -> (f64, f64) {
    let compact = cfg.map(|c| c.compact).unwrap_or(false);
    let rows = cfg.map(|c| c.participant_count).unwrap_or(2).clamp(1, 6) as f64;
    let logical_w = if compact { 264.0 } else { 316.0 };
    let logical_h = if compact {
        (rows * 46.0 + 36.0).clamp(96.0, 360.0)
    } else {
        (rows * 58.0 + 40.0).clamp(112.0, 440.0)
    };
    (logical_w, logical_h)
}

#[cfg(not(target_os = "android"))]
fn enforce_click_through_flags(overlay: &WebviewWindow) {
    let _ = overlay.set_ignore_cursor_events(true);
    let _ = overlay.set_always_on_top(true);
    let _ = overlay.set_skip_taskbar(true);
    let _ = overlay.set_focusable(false);
    let _ = overlay.set_shadow(false);
}

#[cfg(not(target_os = "android"))]
fn apply_overlay_config(overlay: &WebviewWindow, cfg: &OverlayWindowConfig) {
    enforce_click_through_flags(overlay);

    let (logical_w, logical_h) = compute_logical_dimensions(Some(cfg));

    let monitor = overlay
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| overlay.current_monitor().ok().flatten());

    let Some(monitor) = monitor else {
        // Если монитор не определился — безопасно задаём логический размер без паники
        let _ = overlay.set_size(Size::Logical(tauri::LogicalSize::new(logical_w, logical_h)));
        return;
    };

    let scale = monitor.scale_factor().max(1.0);
    let mon_pos = monitor.position();
    let mon_size = monitor.size();

    let phys_w = (logical_w * scale).round().max(120.0) as u32;
    let phys_h = (logical_h * scale).round().max(80.0) as u32;
    let _ = overlay.set_size(Size::Physical(PhysicalSize::new(phys_w, phys_h)));

    let margin_x = (cfg.offset_x.clamp(8, 128) as f64 * scale).round() as i32;
    let margin_y = (cfg.offset_y.clamp(8, 128) as f64 * scale).round() as i32;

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
        // "top-left" по умолчанию
        _ => (mon_pos.x + margin_x, mon_pos.y + margin_y),
    };

    let _ = overlay.set_position(Position::Physical(PhysicalPosition::new(x, y)));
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

    let (logical_w, logical_h) = compute_logical_dimensions(cfg);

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
        apply_overlay_config(&overlay, cfg);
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
            apply_overlay_config(&overlay, config);
        } else {
            enforce_click_through_flags(&overlay);
        }
        let _ = overlay.show();
        enforce_click_through_flags(&overlay);
    } else {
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
        let _ = app.emit_to(OVERLAY_LABEL, "game-overlay-state", payload);
    }
}

#[cfg(target_os = "android")]
pub fn emit_overlay_state(_app: &AppHandle, _payload: serde_json::Value) {}

#[cfg(not(target_os = "android"))]
pub fn close_overlay_window(app: &AppHandle) {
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
