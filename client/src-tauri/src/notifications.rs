use tauri::AppHandle;

#[cfg(windows)]
mod win_toast {
    use serde::Serialize;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::sync::{Mutex, OnceLock};
    use std::thread;
    use tauri::{AppHandle, Emitter};
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            Shell::{
                Shell_NotifyIconW, NIF_ICON, NIF_INFO, NIF_MESSAGE, NIF_TIP, NIIF_INFO,
                NIIF_NOSOUND, NIIF_RESPECT_QUIET_TIME, NIM_ADD, NIM_DELETE, NIM_MODIFY,
                NIN_BALLOONHIDE, NIN_BALLOONTIMEOUT, NIN_BALLOONUSERCLICK, NOTIFYICONDATAW,
            },
            WindowsAndMessaging::{
                CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
                KillTimer, LoadIconW, PostMessageW, PostQuitMessage, RegisterClassExW, SetTimer,
                TranslateMessage, IDI_APPLICATION, MSG, WM_APP, WM_CLOSE, WM_TIMER, WNDCLASSEXW,
            },
        },
    };

    const WM_SHOW_TOAST: u32 = WM_APP + 101;
    const WM_TOAST_CALLBACK: u32 = WM_APP + 102;
    const TIMER_CLEANUP_ID: usize = 1;
    const CLEANUP_TIMEOUT_MS: u32 = 12_000;
    const TOAST_ICON_UID: u32 = 0xA4D2;

    #[derive(Debug, Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct OpenChatPayload {
        channel_key: String,
    }

    struct PendingToast {
        title: String,
        body: String,
        channel_key: String,
        silent: bool,
    }

    struct ToastRuntime {
        hwnd_raw: usize,
    }

    static RUNTIME: OnceLock<ToastRuntime> = OnceLock::new();
    static RUNTIME_INIT_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();
    static PENDING_TOAST: OnceLock<Mutex<Option<PendingToast>>> = OnceLock::new();
    static ACTIVE_CHANNEL_KEY: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    static ICON_ACTIVE: OnceLock<Mutex<bool>> = OnceLock::new();

    fn to_wide_null(text: &str) -> Vec<u16> {
        OsStr::new(text)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn write_utf16_fixed<const N: usize>(dst: &mut [u16; N], text: &str) {
        dst.fill(0);
        if N == 0 {
            return;
        }
        let max_chars = N - 1;
        let units: Vec<u16> = text.encode_utf16().collect();
        if units.len() <= max_chars {
            dst[..units.len()].copy_from_slice(&units);
            return;
        }
        if max_chars <= 1 {
            dst[0] = 0x2026; // …
            return;
        }
        let mut cut = max_chars - 1;
        // Не разрываем суррогатную пару UTF-16 (эмодзи и т.д.)
        if cut > 0 && (0xD800..=0xDBFF).contains(&units[cut - 1]) {
            cut -= 1;
        }
        dst[..cut].copy_from_slice(&units[..cut]);
        dst[cut] = 0x2026; // …
    }

    fn delete_toast_icon(hwnd: HWND) {
        let mut active = match ICON_ACTIVE.get_or_init(|| Mutex::new(false)).lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        if !*active {
            return;
        }
        *active = false;

        unsafe {
            let _ = KillTimer(hwnd, TIMER_CLEANUP_ID);
            let mut nid: NOTIFYICONDATAW = std::mem::zeroed();
            nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
            nid.hWnd = hwnd;
            nid.uID = TOAST_ICON_UID;
            Shell_NotifyIconW(NIM_DELETE, &nid);
        }
    }

    fn present_pending_toast(hwnd: HWND) {
        let toast = {
            let mut slot = match PENDING_TOAST.get_or_init(|| Mutex::new(None)).lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            slot.take()
        };
        let Some(toast) = toast else {
            return;
        };

        if let Ok(mut ch) = ACTIVE_CHANNEL_KEY.get_or_init(|| Mutex::new(None)).lock() {
            *ch = Some(toast.channel_key);
        }

        let already_added = ICON_ACTIVE
            .get_or_init(|| Mutex::new(false))
            .lock()
            .map(|g| *g)
            .unwrap_or(false);

        unsafe {
            let hinst = GetModuleHandleW(std::ptr::null());
            let mut hicon = LoadIconW(hinst, 32512usize as *const u16);
            if hicon.is_null() {
                hicon = LoadIconW(std::ptr::null_mut(), IDI_APPLICATION);
            }

            let mut nid: NOTIFYICONDATAW = std::mem::zeroed();
            nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
            nid.hWnd = hwnd;
            nid.uID = TOAST_ICON_UID;
            nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_INFO;
            nid.uCallbackMessage = WM_TOAST_CALLBACK;
            nid.hIcon = hicon;
            write_utf16_fixed(&mut nid.szTip, "Andromeda");
            write_utf16_fixed(&mut nid.szInfoTitle, &toast.title);
            write_utf16_fixed(&mut nid.szInfo, &toast.body);
            nid.dwInfoFlags = NIIF_INFO | NIIF_RESPECT_QUIET_TIME;
            if toast.silent {
                nid.dwInfoFlags |= NIIF_NOSOUND;
            }

            let ok = if already_added {
                Shell_NotifyIconW(NIM_MODIFY, &nid) != 0
            } else {
                Shell_NotifyIconW(NIM_ADD, &nid) != 0
            };

            if ok {
                if let Ok(mut active) = ICON_ACTIVE.get_or_init(|| Mutex::new(false)).lock() {
                    *active = true;
                }
                let _ = SetTimer(hwnd, TIMER_CLEANUP_ID, CLEANUP_TIMEOUT_MS, None);
            }
        }
    }

    unsafe extern "system" fn toast_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_SHOW_TOAST => {
                present_pending_toast(hwnd);
                0
            }
            WM_TOAST_CALLBACK => {
                let code = (lparam as u32) & 0xFFFF;
                if code == NIN_BALLOONUSERCLICK {
                    let channel_key = ACTIVE_CHANNEL_KEY
                        .get_or_init(|| Mutex::new(None))
                        .lock()
                        .ok()
                        .and_then(|mut g| g.take());
                    delete_toast_icon(hwnd);
                    if let Some(app) = APP_HANDLE.get() {
                        crate::tray::restore_main_window(app);
                        if let Some(ch) = channel_key {
                            let _ = app.emit_to(
                                "main",
                                "notification-open-chat",
                                OpenChatPayload { channel_key: ch },
                            );
                        }
                    }
                } else if code == NIN_BALLOONTIMEOUT || code == NIN_BALLOONHIDE {
                    delete_toast_icon(hwnd);
                }
                0
            }
            WM_TIMER => {
                if wparam == TIMER_CLEANUP_ID {
                    delete_toast_icon(hwnd);
                }
                0
            }
            WM_CLOSE => {
                delete_toast_icon(hwnd);
                let _ = DestroyWindow(hwnd);
                PostQuitMessage(0);
                0
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    fn ensure_runtime(app: &AppHandle) -> Option<&'static ToastRuntime> {
        let _ = APP_HANDLE.set(app.clone());
        if let Some(rt) = RUNTIME.get() {
            return Some(rt);
        }
        // Сериализуем ленивую инициализацию, чтобы два параллельных уведомления не создали 2 окна/иконки (Audit 1.9)
        let _init_guard = RUNTIME_INIT_LOCK
            .get_or_init(|| Mutex::new(()))
            .lock()
            .ok()?;
        if let Some(rt) = RUNTIME.get() {
            return Some(rt);
        }

        let (tx, rx) = std::sync::mpsc::sync_channel::<usize>(1);
        let spawn_res = thread::Builder::new()
            .name("andromeda-win-toast".into())
            .spawn(move || unsafe {
                let hinst = GetModuleHandleW(std::ptr::null());
                let class_name = to_wide_null("AndromedaWinToastMsgClass");

                let wc = WNDCLASSEXW {
                    cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                    style: 0,
                    lpfnWndProc: Some(toast_wnd_proc),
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

                let _ = tx.send(hwnd as usize);
                if hwnd.is_null() {
                    return;
                }

                let mut msg: MSG = std::mem::zeroed();
                while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            });

        if spawn_res.is_err() {
            return None;
        }

        let hwnd_raw = rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .unwrap_or(0);
        if hwnd_raw == 0 {
            return None;
        }

        let _ = RUNTIME.set(ToastRuntime { hwnd_raw });
        RUNTIME.get()
    }

    pub fn show(
        app: &AppHandle,
        title: String,
        body: String,
        channel_key: String,
        silent: bool,
    ) -> bool {
        let Some(rt) = ensure_runtime(app) else {
            return false;
        };
        if let Ok(mut slot) = PENDING_TOAST.get_or_init(|| Mutex::new(None)).lock() {
            *slot = Some(PendingToast {
                title,
                body,
                channel_key,
                silent,
            });
        } else {
            return false;
        }
        unsafe { PostMessageW(rt.hwnd_raw as HWND, WM_SHOW_TOAST, 0, 0) != 0 }
    }

    /// Удаляет иконку уведомлений (`NIM_DELETE`) и завершает скрытое Win32-окно при выходе (Audit 1.3).
    pub fn shutdown() {
        if let Some(rt) = RUNTIME.get() {
            let hwnd = rt.hwnd_raw as HWND;
            if !hwnd.is_null() {
                delete_toast_icon(hwnd);
                unsafe {
                    let _ = PostMessageW(hwnd, WM_CLOSE, 0, 0);
                }
            }
        }
    }
}

#[cfg(windows)]
pub fn shutdown_notifications() {
    win_toast::shutdown();
}

#[cfg(not(windows))]
pub fn shutdown_notifications() {}

#[cfg(windows)]
pub fn show_system_notification(
    app: &AppHandle,
    title: String,
    body: String,
    channel_key: String,
    silent: bool,
) -> bool {
    win_toast::show(app, title, body, channel_key, silent)
}

#[cfg(not(windows))]
pub fn show_system_notification(
    _app: &AppHandle,
    _title: String,
    _body: String,
    _channel_key: String,
    _silent: bool,
) -> bool {
    false
}
