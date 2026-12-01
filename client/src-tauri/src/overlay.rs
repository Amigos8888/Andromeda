use serde::Deserialize;
use tauri::{App, AppHandle, Manager, PhysicalPosition, PhysicalSize, Position, Size, WebviewWindow};

pub const OVERLAY_LABEL: &str = "game-overlay";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayWindowConfig {
    pub corner: String,
    pub offset_x: i32,
    pub offset_y: i32,
    pub compact: bool,
    pub participant_count: usize,
}

fn enforce_click_through_flags(overlay: &WebviewWindow) {
    let _ = overlay.set_ignore_cursor_events(true);
    let _ = overlay.set_always_on_top(true);
    let _ = overlay.set_skip_taskbar(true);
    let _ = overlay.set_focusable(false);
    let _ = overlay.set_shadow(false);
}

pub fn init_overlay_window(app: &App) {
    if let Some(overlay) = app.get_webview_window(OVERLAY_LABEL) {
        enforce_click_through_flags(&overlay);
        let _ = overlay.hide();
    }
}

pub fn apply_overlay_config(overlay: &WebviewWindow, cfg: &OverlayWindowConfig) {
    enforce_click_through_flags(overlay);

    let monitor = overlay
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| overlay.current_monitor().ok().flatten());

    let Some(monitor) = monitor else {
        return;
    };

    let scale = monitor.scale_factor().max(1.0);
    let mon_pos = monitor.position();
    let mon_size = monitor.size();

    let rows = cfg.participant_count.clamp(1, 6) as f64;
    let logical_w = if cfg.compact { 264.0 } else { 316.0 };
    let logical_h = if cfg.compact {
        (rows * 46.0 + 36.0).clamp(96.0, 360.0)
    } else {
        (rows * 58.0 + 40.0).clamp(112.0, 440.0)
    };

    let phys_w = (logical_w * scale).round() as u32;
    let phys_h = (logical_h * scale).round() as u32;
    let _ = overlay.set_size(Size::Physical(PhysicalSize::new(phys_w, phys_h)));

    let margin_x = (cfg.offset_x.clamp(8, 128) as f64 * scale).round() as i32;
    let margin_y = (cfg.offset_y.clamp(8, 128) as f64 * scale).round() as i32;

    let mon_w = mon_size.width as i32;
    let mon_h = mon_size.height as i32;
    let win_w = phys_w as i32;
    let win_h = phys_h as i32;

    let (x, y) = match cfg.corner.as_str() {
        "top-right" => (mon_pos.x + (mon_w - win_w - margin_x).max(0), mon_pos.y + margin_y),
        "bottom-left" => (mon_pos.x + margin_x, mon_pos.y + (mon_h - win_h - margin_y).max(0)),
        "bottom-right" => (
            mon_pos.x + (mon_w - win_w - margin_x).max(0),
            mon_pos.y + (mon_h - win_h - margin_y).max(0),
        ),
        // "top-left" по умолчанию
        _ => (mon_pos.x + margin_x, mon_pos.y + margin_y),
    };

    let _ = overlay.set_position(Position::Physical(PhysicalPosition::new(x, y)));
}

pub fn configure_overlay(app: &AppHandle, cfg: &OverlayWindowConfig) {
    if let Some(overlay) = app.get_webview_window(OVERLAY_LABEL) {
        apply_overlay_config(&overlay, cfg);
    }
}

pub fn set_overlay_visible(app: &AppHandle, visible: bool, cfg: Option<OverlayWindowConfig>) {
    let Some(overlay) = app.get_webview_window(OVERLAY_LABEL) else {
        return;
    };

    if visible {
        if let Some(ref config) = cfg {
            apply_overlay_config(&overlay, config);
        } else {
            enforce_click_through_flags(&overlay);
        }
        let _ = overlay.show();
        // Повторно фиксируем click-through и always-on-top после показа окна в Windows
        enforce_click_through_flags(&overlay);
    } else {
        let _ = overlay.hide();
    }
}

pub fn close_overlay_window(app: &AppHandle) {
    if let Some(overlay) = app.get_webview_window(OVERLAY_LABEL) {
        let _ = overlay.destroy();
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
