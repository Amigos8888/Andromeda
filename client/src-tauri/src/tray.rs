use serde::Serialize;
use tauri::{
    menu::{MenuBuilder, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Emitter, Manager,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrayActionPayload {
    action: &'static str,
}

fn log_tray_warning(message: String) {
    crate::storage::append_crash_log(&message);
    crate::diagnostics::log_rust_event("APP", "WARN", &message);
}

pub fn restore_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if let Err(err) = window.unminimize() {
            log_tray_warning(format!("Tray restore unminimize warning: {err}"));
        }
        if let Err(err) = window.show() {
            log_tray_warning(format!("Tray restore show warning: {err}"));
        }
        if let Err(err) = window.set_focus() {
            log_tray_warning(format!("Tray restore focus warning: {err}"));
        }
    }
    if let Err(err) = app.emit_to(
        "main",
        "main-window-visibility",
        serde_json::json!({ "obscured": false }),
    ) {
        log_tray_warning(format!("Tray visibility emit warning: {err}"));
    }
    if let Some(state) = app.try_state::<std::sync::Arc<crate::state::AppRuntimeState>>() {
        state
            .main_window_visible
            .store(true, std::sync::atomic::Ordering::Release);
    }
    crate::performance::notify_perf_badge_state_changed();
}

pub fn init_tray(app: &App) -> tauri::Result<()> {
    let handle = app.handle();

    let show_item = MenuItem::with_id(handle, "tray_show", "Открыть Andromeda", true, None::<&str>)?;
    let sep_top = PredefinedMenuItem::separator(handle)?;
    let mute_item = MenuItem::with_id(
        handle,
        "tray_toggle_mute",
        "Микрофон (Вкл / Выкл)",
        true,
        None::<&str>,
    )?;
    let deafen_item = MenuItem::with_id(
        handle,
        "tray_toggle_deafen",
        "Наушники (Вкл / Выкл)",
        true,
        None::<&str>,
    )?;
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
                let _ = app_handle.emit(
                    "tray-action",
                    TrayActionPayload {
                        action: "toggle_mute",
                    },
                );
            }
            "tray_toggle_deafen" => {
                let _ = app_handle.emit(
                    "tray-action",
                    TrayActionPayload {
                        action: "toggle_deafen",
                    },
                );
            }
            "tray_quit" => {
                crate::overlay::close_overlay_window(app_handle);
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
