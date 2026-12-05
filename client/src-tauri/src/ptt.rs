use crate::state::AppRuntimeState;
use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, AtomicU32, Ordering},
    mpsc::{self, SyncSender, TrySendError},
    Arc, OnceLock,
};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PttStatePayload {
    pub active: bool,
    pub vk_code: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PttKeyCapturedPayload {
    pub vk_code: u32,
    pub label: String,
}

#[derive(Debug, Clone, Copy)]
enum HookEvent {
    PttState { active: bool, vk_code: u32 },
    KeyCaptured { vk_code: u32 },
    KeyCaptureCancelled,
}

struct PttHookContext {
    state: Arc<AppRuntimeState>,
    tx: SyncSender<HookEvent>,
}

static HOOK_CTX: OnceLock<PttHookContext> = OnceLock::new();
static HOOK_THREAD_ID: AtomicU32 = AtomicU32::new(0);
static PTT_PENDING_RELEASE: AtomicBool = AtomicBool::new(false);
static PTT_PENDING_RELEASE_VK: AtomicU32 = AtomicU32::new(0);

#[cfg(windows)]
const WM_REINSTALL_HOOKS: u32 = windows_sys::Win32::UI::WindowsAndMessaging::WM_APP + 10;

/// Преобразует Win32 Virtual-Key код в понятное пользователю название клавиши.
pub fn vk_code_to_label(vk: u32) -> String {
    match vk {
        0x04 => "Mouse3 (Колесо)".into(),
        0x05 => "Mouse4 (Боковая 1)".into(),
        0x06 => "Mouse5 (Боковая 2)".into(),
        0x08 => "Backspace".into(),
        0x09 => "Tab".into(),
        0x0D => "Enter".into(),
        0x13 => "Pause".into(),
        0x14 => "CapsLock".into(),
        0x1B => "Esc".into(),
        0x20 => "Space".into(),
        0x21 => "PageUp".into(),
        0x22 => "PageDown".into(),
        0x23 => "End".into(),
        0x24 => "Home".into(),
        0x2D => "Insert".into(),
        0x2E => "Delete".into(),
        0x30..=0x39 => format!("{}", (vk as u8) as char),
        0x41..=0x5A => format!("{}", (vk as u8) as char),
        0x60..=0x69 => format!("Numpad {}", vk - 0x60),
        0x6A => "Numpad *".into(),
        0x6B => "Numpad +".into(),
        0x6D => "Numpad -".into(),
        0x6E => "Numpad .".into(),
        0x6F => "Numpad /".into(),
        0x70..=0x7B => format!("F{}", vk - 0x6F),
        0xA0 => "Left Shift".into(),
        0xA1 => "Right Shift".into(),
        0xA2 => "Left Ctrl".into(),
        0xA3 => "Right Ctrl".into(),
        0xA4 => "Left Alt".into(),
        0xA5 => "Right Alt".into(),
        0xBA => ";".into(),
        0xBB => "=".into(),
        0xBC => ",".into(),
        0xBD => "-".into(),
        0xBE => ".".into(),
        0xBF => "/".into(),
        0xC0 => "~ (Тильда)".into(),
        0xDB => "[".into(),
        0xDC => "\\".into(),
        0xDD => "]".into(),
        0xDE => "'".into(),
        _ => format!("Key 0x{:02X}", vk),
    }
}

/// Проверяет, подходит ли виртуальный код для назначения на Push-to-Talk.
/// Блокируем левую/правую кнопку мыши и Esc, чтобы пользователь случайно не сломал управление.
#[cfg(windows)]
fn is_bindable_vk(vk: u32) -> bool {
    !matches!(vk, 0x00 | 0x01 | 0x02 | 0x1B | 0x5B | 0x5C)
}

#[cfg(windows)]
fn process_input_edge(vk_code: u32, is_down: bool) {
    let Some(ctx) = HOOK_CTX.get() else {
        return;
    };

    // Режим «Нажмите любую клавишу для назначения PTT» в настройках
    if is_down && ctx.state.is_capturing_key() {
        if vk_code == 0x1B {
            // Esc отменяет захват клавиши и уведомляет UI (Audit 6.3)
            ctx.state.ptt_capturing.store(false, Ordering::Release);
            let _ = ctx.tx.try_send(HookEvent::KeyCaptureCancelled);
            return;
        }
        if is_bindable_vk(vk_code) {
            ctx.state.ptt_capturing.store(false, Ordering::Release);
            ctx.state.ptt_vk_code.store(vk_code, Ordering::Release);
            ctx.state.ptt_pressed.store(false, Ordering::Release);
            let _ = ctx.tx.try_send(HookEvent::KeyCaptured { vk_code });
        }
        return;
    }

    if !ctx.state.is_ptt_enabled() {
        return;
    }

    let target_vk = ctx.state.ptt_vk();
    if vk_code != target_vk {
        return;
    }

    if is_down {
        // Игнорируем автоповтор зажатой клавиши Windows (WM_KEYDOWN каждые 30 мс)
        if !ctx.state.ptt_pressed.swap(true, Ordering::AcqRel) {
            PTT_PENDING_RELEASE.store(false, Ordering::Release);
            let _ = ctx.tx.try_send(HookEvent::PttState {
                active: true,
                vk_code,
            });
        }
    } else if ctx.state.ptt_pressed.swap(false, Ordering::AcqRel) {
        if let Err(TrySendError::Full(_)) = ctx.tx.try_send(HookEvent::PttState {
            active: false,
            vk_code,
        }) {
            // Гарантируем доставку отпускания клавиши, чтобы микрофон не залип открытым
            PTT_PENDING_RELEASE_VK.store(vk_code, Ordering::Release);
            PTT_PENDING_RELEASE.store(true, Ordering::Release);
        }
    }
}

#[cfg(windows)]
unsafe extern "system" fn keyboard_hook_proc(
    code: i32,
    w_param: usize,
    l_param: isize,
) -> isize {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, KBDLLHOOKSTRUCT, WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP,
    };

    if code >= 0 && l_param != 0 {
        let msg = w_param as u32;
        let kb = &*(l_param as *const KBDLLHOOKSTRUCT);
        match msg {
            WM_KEYDOWN | WM_SYSKEYDOWN => process_input_edge(kb.vkCode, true),
            WM_KEYUP | WM_SYSKEYUP => process_input_edge(kb.vkCode, false),
            _ => {}
        }
    }

    // Всегда передаем событие дальше — клавиша никогда не блокируется в играх
    CallNextHookEx(std::ptr::null_mut(), code, w_param, l_param)
}

#[cfg(windows)]
unsafe extern "system" fn mouse_hook_proc(
    code: i32,
    w_param: usize,
    l_param: isize,
) -> isize {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, MSLLHOOKSTRUCT, WM_MBUTTONDOWN, WM_MBUTTONUP, WM_XBUTTONDOWN,
        WM_XBUTTONUP,
    };

    if code >= 0 && l_param != 0 {
        let msg = w_param as u32;
        let ms = &*(l_param as *const MSLLHOOKSTRUCT);
        match msg {
            WM_MBUTTONDOWN => process_input_edge(0x04, true),
            WM_MBUTTONUP => process_input_edge(0x04, false),
            WM_XBUTTONDOWN | WM_XBUTTONUP => {
                let xbutton = (ms.mouseData >> 16) & 0xFFFF;
                let vk = match xbutton {
                    1 => 0x05, // Mouse4 (XBUTTON1)
                    2 => 0x06, // Mouse5 (XBUTTON2)
                    _ => 0,
                };
                if vk != 0 {
                    process_input_edge(vk, msg == WM_XBUTTONDOWN);
                }
            }
            _ => {}
        }
    }

    CallNextHookEx(std::ptr::null_mut(), code, w_param, l_param)
}

/// Принудительно сбрасывает зажатый Push-to-Talk (Win+L, сон, отключение PTT в настройках — Audit 1.5, 6.3).
pub fn force_release_ptt(app: &AppHandle, state: &AppRuntimeState) {
    PTT_PENDING_RELEASE.store(false, Ordering::Release);
    let was_pressed = state.ptt_pressed.swap(false, Ordering::AcqRel);
    let vk_code = state.ptt_vk();
    if was_pressed || !state.is_ptt_enabled() {
        let _ = app.emit_to(
            "main",
            "ptt-state",
            PttStatePayload {
                active: false,
                vk_code,
            },
        );
    }
}

/// Переустанавливает Win32 low-level хуки после пробуждения Windows из сна (Audit 1.5).
pub fn reinstall_hooks_after_resume() {
    #[cfg(windows)]
    {
        let tid = HOOK_THREAD_ID.load(Ordering::Acquire);
        if tid != 0 {
            unsafe {
                let _ = windows_sys::Win32::UI::WindowsAndMessaging::PostThreadMessageW(
                    tid,
                    WM_REINSTALL_HOOKS,
                    0,
                    0,
                );
            }
        }
    }
}

/// Корректно завершает поток Win32-хуков с гарантированным вызовом `UnhookWindowsHookEx` (Audit 1.3).
pub fn shutdown_ptt_listener() {
    #[cfg(windows)]
    {
        let tid = HOOK_THREAD_ID.swap(0, Ordering::AcqRel);
        if tid != 0 {
            unsafe {
                let _ = windows_sys::Win32::UI::WindowsAndMessaging::PostThreadMessageW(
                    tid,
                    windows_sys::Win32::UI::WindowsAndMessaging::WM_QUIT,
                    0,
                    0,
                );
            }
        }
    }
}

/// Запускает выделенный поток Win32 Low-Level Hooks для Push-to-Talk поверх полноэкранных игр.
/// Потребление CPU в ожидании: 0.00% (поток спит в блокирующем вызове GetMessageW).
pub fn start_ptt_listener(app_handle: AppHandle, state: Arc<AppRuntimeState>) {
    let (tx, rx) = mpsc::sync_channel::<HookEvent>(64);

    if HOOK_CTX
        .set(PttHookContext {
            state: Arc::clone(&state),
            tx,
        })
        .is_err()
    {
        return;
    }

    // Поток доставки событий в WebView2 (полностью изолирован от горячего пути Win32-хуков)
    std::thread::Builder::new()
        .name("sparta-ptt-emitter".into())
        .spawn(move || {
            loop {
                if crate::is_app_shutting_down() {
                    return;
                }
                match rx.recv_timeout(Duration::from_millis(100)) {
                    Ok(event) => match event {
                        HookEvent::PttState { active, vk_code } => {
                            let _ = app_handle.emit_to(
                                "main",
                                "ptt-state",
                                PttStatePayload { active, vk_code },
                            );
                        }
                        HookEvent::KeyCaptured { vk_code } => {
                            let _ = app_handle.emit_to(
                                "main",
                                "ptt-key-captured",
                                PttKeyCapturedPayload {
                                    vk_code,
                                    label: vk_code_to_label(vk_code),
                                },
                            );
                        }
                        HookEvent::KeyCaptureCancelled => {
                            let _ = app_handle.emit_to("main", "ptt-key-capture-cancelled", ());
                        }
                    },
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        if PTT_PENDING_RELEASE.swap(false, Ordering::AcqRel) {
                            let vk_code = PTT_PENDING_RELEASE_VK.load(Ordering::Acquire);
                            let _ = app_handle.emit_to(
                                "main",
                                "ptt-state",
                                PttStatePayload {
                                    active: false,
                                    vk_code,
                                },
                            );
                        }
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => return,
                }
            }
        })
        .ok();

    #[cfg(windows)]
    {
        std::thread::Builder::new()
            .name("sparta-win32-hooks".into())
            .spawn(|| unsafe {
                use windows_sys::Win32::System::Threading::GetCurrentThreadId;
                use windows_sys::Win32::UI::WindowsAndMessaging::{
                    GetMessageW, SetWindowsHookExW, UnhookWindowsHookEx, MSG, WH_KEYBOARD_LL,
                    WH_MOUSE_LL,
                };

                HOOK_THREAD_ID.store(GetCurrentThreadId(), Ordering::Release);

                let mut kb_hook = SetWindowsHookExW(
                    WH_KEYBOARD_LL,
                    Some(keyboard_hook_proc),
                    std::ptr::null_mut(),
                    0,
                );
                let mut mouse_hook = SetWindowsHookExW(
                    WH_MOUSE_LL,
                    Some(mouse_hook_proc),
                    std::ptr::null_mut(),
                    0,
                );

                let mut msg: MSG = std::mem::zeroed();
                while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                    if msg.message == WM_REINSTALL_HOOKS {
                        if !kb_hook.is_null() {
                            let _ = UnhookWindowsHookEx(kb_hook);
                        }
                        if !mouse_hook.is_null() {
                            let _ = UnhookWindowsHookEx(mouse_hook);
                        }
                        kb_hook = SetWindowsHookExW(
                            WH_KEYBOARD_LL,
                            Some(keyboard_hook_proc),
                            std::ptr::null_mut(),
                            0,
                        );
                        mouse_hook = SetWindowsHookExW(
                            WH_MOUSE_LL,
                            Some(mouse_hook_proc),
                            std::ptr::null_mut(),
                            0,
                        );
                    }
                }

                if !kb_hook.is_null() {
                    let _ = UnhookWindowsHookEx(kb_hook);
                }
                if !mouse_hook.is_null() {
                    let _ = UnhookWindowsHookEx(mouse_hook);
                }
                HOOK_THREAD_ID.store(0, Ordering::Release);
            })
            .ok();
    }
}
