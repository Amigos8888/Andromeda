#[cfg(all(not(debug_assertions), dev))]
compile_error!(
    "Release sparta.exe must be built via `npm run tauri build` so ../dist is embedded instead of devUrl localhost"
);

mod capture;
mod performance;
mod ptt;
mod state;
mod tray;

use capture::CaptureSourcesResponse;
use performance::ProcessMemoryInfo;
use serde::Serialize;
use state::AppRuntimeState;
use std::sync::{atomic::Ordering, Arc};
use tauri::{AppHandle, State, WindowEvent};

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

    if prev_in_call != in_call {
        performance::set_call_priority(in_call);
        if !in_call {
            performance::trim_working_set();
        }
    }
}

#[tauri::command]
fn list_capture_sources() -> CaptureSourcesResponse {
    capture::enumerate_capture_sources()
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let runtime_state = Arc::new(AppRuntimeState::new());
    let hook_state = Arc::clone(&runtime_state);
    let close_state = Arc::clone(&runtime_state);

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            tray::restore_main_window(app);
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(runtime_state)
        .setup(move |app| {
            tray::init_tray(app)?;
            ptt::start_ptt_listener(app.handle().clone(), Arc::clone(&hook_state));
            Ok(())
        })
        .on_window_event(move |window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // Сворачиваем в системный трей вместо закрытия, чтобы оставаться на связи
                api.prevent_close();
                let _ = window.hide();
                if !close_state.is_in_call() {
                    performance::trim_working_set();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            set_ptt_config,
            start_ptt_key_capture,
            cancel_ptt_key_capture,
            update_call_runtime_state,
            list_capture_sources,
            get_process_memory_mb,
            optimize_memory,
            focus_main_window,
        ])
        .run(tauri::generate_context!())
        .expect("Failed to launch Andromeda desktop application");
}
