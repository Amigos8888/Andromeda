use serde::Serialize;
use std::sync::OnceLock;
use tauri::{
    menu::{MenuBuilder, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Emitter, Manager, Wry,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrayActionPayload {
    action: &'static str,
}

static TRAY_MUTE_ITEM: OnceLock<MenuItem<Wry>> = OnceLock::new();
static TRAY_DEAFEN_ITEM: OnceLock<MenuItem<Wry>> = OnceLock::new();

fn log_tray_warning(message: String) {
    crate::diagnostics::record("APP", "WARN", &message);
}

/// Синхронизирует подписи пунктов меню трея с текущим состоянием микрофона и наушников (Audit 6.3).
pub fn update_tray_audio_labels(muted: bool, deafened: bool) {
    if let Some(item) = TRAY_MUTE_ITEM.get() {
        let label = if muted {
            "Микрофон: выкл (Включить)"
        } else {
            "Микрофон: вкл (Выключить)"
        };
        let _ = item.set_text(label);
    }
    if let Some(item) = TRAY_DEAFEN_ITEM.get() {
        let label = if deafened {
            "Наушники: выкл (Включить)"
        } else {
            "Наушники: вкл (Выключить)"
        };
        let _ = item.set_text(label);
    }
}

pub fn restore_main_window(app: &AppHandle) {
    let mut shown_ok = false;
    if let Some(window) = app.get_webview_window("main") {
        if let Err(err) = window.unminimize() {
            log_tray_warning(format!("Tray restore unminimize warning: {err}"));
        }
        match window.show() {
            Ok(()) => {
                shown_ok = true;
            }
            Err(err) => {
                log_tray_warning(format!("Tray restore show warning: {err}"));
            }
        }
        if let Err(err) = window.set_focus() {
            log_tray_warning(format!("Tray restore focus warning: {err}"));
        }
        #[cfg(windows)]
        if let Some(hwnd) = crate::win_util::hwnd::from_webview(&window) {
            crate::win_util::hwnd::bring_window_to_foreground(hwnd);
        }
    }
    if shown_ok {
        if let Err(err) = app.emit_to(
            "main",
            "main-window-visibility",
            serde_json::json!({
                "obscured": false,
                "focused": true,
                "minimized": false,
                "inTray": false
            }),
        ) {
            log_tray_warning(format!("Tray visibility emit warning: {err}"));
        }
        if let Some(state) = app.try_state::<std::sync::Arc<crate::state::AppRuntimeState>>() {
            state
                .main_window_visible
                .store(true, std::sync::atomic::Ordering::Release);
            let in_call = state.is_in_call();
            let streaming = state.is_streaming();
            if in_call || streaming {
                crate::performance::apply_runtime_priority(in_call, streaming);
            } else {
                crate::performance::request_disable_eco_qos();
            }
        } else {
            crate::performance::request_disable_eco_qos();
        }
        crate::performance::notify_perf_badge_state_changed();
    }
}

pub fn init_tray(app: &App) -> tauri::Result<()> {
    let handle = app.handle();

    let show_item = MenuItem::with_id(handle, "tray_show", "Открыть Andromeda", true, None::<&str>)?;
    let sep_top = PredefinedMenuItem::separator(handle)?;
    let mute_item = MenuItem::with_id(
        handle,
        "tray_toggle_mute",
        "Микрофон: вкл (Выключить)",
        true,
        None::<&str>,
    )?;
    let deafen_item = MenuItem::with_id(
        handle,
        "tray_toggle_deafen",
        "Наушники: вкл (Выключить)",
        true,
        None::<&str>,
    )?;
    let _ = TRAY_MUTE_ITEM.set(mute_item.clone());
    let _ = TRAY_DEAFEN_ITEM.set(deafen_item.clone());
    let sep_mid = PredefinedMenuItem::separator(handle)?;
    let quit_item = MenuItem::with_id(handle, "tray_quit", "Выход", true, None::<&str>)?;

    let menu = MenuBuilder::new(handle)
        .items(&[
            &show_item,
            &sep_top,
            &mute_item,
            &deafen_item,
            &sep_mid,
            &quit_item,
        ])
        .build()?;

    let mut builder = TrayIconBuilder::with_id("sparta-tray")
        .tooltip("Andromeda — P2P Voice & 4K Stream")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app_handle, event| match event.id.as_ref() {
            "tray_show" => restore_main_window(app_handle),
            "tray_toggle_mute" => {
                let _ = app_handle.emit_to(
                    "main",
                    "tray-action",
                    TrayActionPayload {
                        action: "toggle_mute",
                    },
                );
            }
            "tray_toggle_deafen" => {
                let _ = app_handle.emit_to(
                    "main",
                    "tray-action",
                    TrayActionPayload {
                        action: "toggle_deafen",
                    },
                );
            }
            "tray_quit" => {
                // INVARIANT: Always run unified shutdown_all_subsystems before exiting from tray (Audit 1.3).
                crate::shutdown_all_subsystems(app_handle);
                app_handle.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                restore_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder.build(app)?;
    Ok(())
}
