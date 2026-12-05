use crate::state::AppRuntimeState;
use std::sync::Arc;
use tauri::AppHandle;

#[cfg(windows)]
mod win_sys_events {
    use crate::state::AppRuntimeState;
    use serde::Serialize;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::sync::{
        atomic::{AtomicU64, AtomicUsize, Ordering},
        Arc, OnceLock,
    };
    use std::time::{SystemTime, UNIX_EPOCH};
    use tauri::{AppHandle, Emitter};
    use windows::Win32::Foundation::HWND as WinHwnd;
    use windows::Win32::System::RemoteDesktop::{
        WTSRegisterSessionNotification, WTSUnRegisterSessionNotification, NOTIFY_FOR_THIS_SESSION,
    };
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        System::LibraryLoader::GetModuleHandleW,
        UI::WindowsAndMessaging::{
            CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
            PostMessageW, PostQuitMessage, RegisterClassExW, TranslateMessage, MSG, WM_CLOSE,
            WNDCLASSEXW,
        },
    };

    const WM_WTSSESSION_CHANGE: u32 = 0x02B1;
    const WTS_SESSION_LOCK: usize = 0x7;
    const WTS_SESSION_UNLOCK: usize = 0x8;

    const WM_POWERBROADCAST: u32 = 0x0218;
    const PBT_APMSUSPEND: usize = 0x4;
    const PBT_APMRESUMESUSPEND: usize = 0x7;
    const PBT_APMRESUMEAUTOMATIC: usize = 0x12;

    #[derive(Debug, Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct SystemPowerEventPayload {
        kind: &'static str,
    }

    struct SysEventsCtx {
        app: AppHandle,
        state: Arc<AppRuntimeState>,
    }

    static CTX: OnceLock<SysEventsCtx> = OnceLock::new();
    static SYS_EVENTS_HWND: AtomicUsize = AtomicUsize::new(0);
    static LAST_RESUME_EVENT_MS: AtomicU64 = AtomicU64::new(0);

    fn now_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
            .unwrap_or(0)
    }

    fn to_wide_null(text: &str) -> Vec<u16> {
        OsStr::new(text)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn handle_lock_or_suspend(kind: &'static str) {
        let Some(ctx) = CTX.get() else {
            return;
        };
        crate::diagnostics::log_rust_event(
            "APP",
            "INFO",
            &format!("Windows session/power pause event: {kind}"),
        );
        // INVARIANT: On Win+L or Windows sleep, immediately release PTT and pause native stream (Audit 1.5).
        crate::ptt::force_release_ptt(&ctx.app, &ctx.state);
        crate::native_stream::set_system_paused(true);
        let _ = ctx
            .app
            .emit_to("main", "system-power-event", SystemPowerEventPayload { kind });
    }

    fn handle_unlock_or_resume(kind: &'static str) {
        let Some(ctx) = CTX.get() else {
            return;
        };
        // Дедупликация двойного пробуждения PBT_APMRESUMEAUTOMATIC + PBT_APMRESUMESUSPEND в пределах 2 сек
        if kind == "resume" {
            let now = now_ms();
            let prev = LAST_RESUME_EVENT_MS.swap(now, Ordering::AcqRel);
            if now.saturating_sub(prev) < 2_000 {
                return;
            }
        }
        crate::diagnostics::log_rust_event(
            "APP",
            "INFO",
            &format!("Windows session/power resume event: {kind}"),
        );
        crate::native_stream::set_system_paused(false);
        crate::performance::reset_baseline_after_resume();
        crate::ptt::reinstall_hooks_after_resume();
        let _ = ctx
            .app
            .emit_to("main", "system-power-event", SystemPowerEventPayload { kind });
    }

    unsafe extern "system" fn sys_events_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_WTSSESSION_CHANGE => {
                match wparam {
                    WTS_SESSION_LOCK => handle_lock_or_suspend("lock"),
                    WTS_SESSION_UNLOCK => handle_unlock_or_resume("unlock"),
                    _ => {}
                }
                0
            }
            WM_POWERBROADCAST => {
                match wparam {
                    PBT_APMSUSPEND => handle_lock_or_suspend("suspend"),
                    PBT_APMRESUMEAUTOMATIC | PBT_APMRESUMESUSPEND => {
                        handle_unlock_or_resume("resume");
                    }
                    _ => {}
                }
                1
            }
            WM_CLOSE => {
                let _ = WTSUnRegisterSessionNotification(WinHwnd(hwnd));
                let _ = DestroyWindow(hwnd);
                PostQuitMessage(0);
                0
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    pub fn start(app: AppHandle, state: Arc<AppRuntimeState>) {
        if CTX.set(SysEventsCtx { app, state }).is_err() {
            return;
        }
        let _ = std::thread::Builder::new()
            .name("andromeda-sys-events".to_string())
            .spawn(move || unsafe {
                let hinst = GetModuleHandleW(std::ptr::null());
                let class_name = to_wide_null("AndromedaSysEventsWindowClass");

                let wc = WNDCLASSEXW {
                    cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                    style: 0,
                    lpfnWndProc: Some(sys_events_wnd_proc),
                    cbClsExtra: 0,
                    cbWndExtra: 0,
                    hInstance: hinst,
                    hIcon: std::ptr::null_mut(),
                    hCursor: std::ptr::null_mut(),
                    hbrBackground: std::ptr::null_mut(),
                    lpszMenuName: std::ptr::null(),
                    lpszClassName: class_name.as_ptr(),
                    hIconSm: std::ptr::null_mut(),
                };
                RegisterClassExW(&wc);

                // Скрытое top-level окно (hWndParent = NULL), чтобы принимать оба системных события:
                // WM_WTSSESSION_CHANGE (через WTSRegisterSessionNotification) и broadcast WM_POWERBROADCAST.
                let hwnd = CreateWindowExW(
                    0,
                    class_name.as_ptr(),
                    class_name.as_ptr(),
                    0,
                    0,
                    0,
                    0,
                    0,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    hinst,
                    std::ptr::null(),
                );
                if hwnd.is_null() {
                    return;
                }

                SYS_EVENTS_HWND.store(hwnd as usize, Ordering::Release);
                if let Err(err) =
                    WTSRegisterSessionNotification(WinHwnd(hwnd), NOTIFY_FOR_THIS_SESSION)
                {
                    crate::diagnostics::log_rust_event(
                        "APP",
                        "WARN",
                        &format!("WTSRegisterSessionNotification warning: {err}"),
                    );
                }

                let mut msg: MSG = std::mem::zeroed();
                while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }

                let _ = WTSUnRegisterSessionNotification(WinHwnd(hwnd));
                SYS_EVENTS_HWND.store(0, Ordering::Release);
            });
    }

    pub fn shutdown() {
        let raw = SYS_EVENTS_HWND.swap(0, Ordering::AcqRel);
        if raw != 0 {
            let hwnd = raw as HWND;
            unsafe {
                let _ = PostMessageW(hwnd, WM_CLOSE, 0, 0);
            }
        }
    }
}

/// Запускает фоновый слушатель событий блокировки Windows (`Win+L`) и сна/пробуждения (`WM_POWERBROADCAST`, Audit 1.5).
#[cfg(windows)]
pub fn start_system_events_listener(app: AppHandle, state: Arc<AppRuntimeState>) {
    win_sys_events::start(app, state);
}

#[cfg(not(windows))]
pub fn start_system_events_listener(_app: AppHandle, _state: Arc<AppRuntimeState>) {}

#[cfg(windows)]
pub fn shutdown_system_events() {
    win_sys_events::shutdown();
}

#[cfg(not(windows))]
pub fn shutdown_system_events() {}
