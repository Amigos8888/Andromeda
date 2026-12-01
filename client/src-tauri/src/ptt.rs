#[cfg(not(target_os = "android"))]
use crate::state::AppRuntimeState;
#[cfg(not(target_os = "android"))]
use serde::Serialize;
#[cfg(not(target_os = "android"))]
use std::sync::{
    atomic::Ordering,
    mpsc::{self, SyncSender},
    Arc, OnceLock,
};
#[cfg(not(target_os = "android"))]
use tauri::{AppHandle, Emitter};

#[cfg(not(target_os = "android"))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PttStatePayload {
    pub active: bool,
    pub vk_code: u32,
}

#[cfg(not(target_os = "android"))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PttKeyCapturedPayload {
    pub vk_code: u32,
    pub label: String,
}

#[cfg(not(target_os = "android"))]
#[derive(Debug, Clone, Copy)]
enum HookEvent {
    PttState { active: bool, vk_code: u32 },
    KeyCaptured { vk_code: u32 },
}

#[cfg(not(target_os = "android"))]
struct PttHookContext {
    state: Arc<AppRuntimeState>,
    tx: SyncSender<HookEvent>,
}

#[cfg(not(target_os = "android"))]
static HOOK_CTX: OnceLock<PttHookContext> = OnceLock::new();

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
#[cfg(all(windows, not(target_os = "android")))]
fn is_bindable_vk(vk: u32) -> bool {
    !matches!(vk, 0x00 | 0x01 | 0x02 | 0x1B | 0x5B | 0x5C)
}

#[cfg(all(windows, not(target_os = "android")))]
fn process_input_edge(vk_code: u32, is_down: bool) {
    let Some(ctx) = HOOK_CTX.get() else {
        return;
    };

    // Режим «Нажмите любую клавишу для назначения PTT» в настройках
    if is_down && ctx.state.is_capturing_key() {
        if vk_code == 0x1B {
            // Esc отменяет захват клавиши
            ctx.state.ptt_capturing.store(false, Ordering::Release);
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
            let _ = ctx.tx.try_send(HookEvent::PttState {
                active: true,
                vk_code,
            });
        }
    } else if ctx.state.ptt_pressed.swap(false, Ordering::AcqRel) {
        let _ = ctx.tx.try_send(HookEvent::PttState {
            active: false,
            vk_code,
        });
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

/// Запускает выделенный поток Win32 Low-Level Hooks для Push-to-Talk поверх полноэкранных игр.
/// Потребление CPU в ожидании: 0.00% (поток спит в блокирующем вызове GetMessageW).
#[cfg(not(target_os = "android"))]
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
            while let Ok(event) = rx.recv() {
                match event {
                    HookEvent::PttState { active, vk_code } => {
                        let _ = app_handle.emit(
                            "ptt-state",
                            PttStatePayload { active, vk_code },
                        );
                    }
                    HookEvent::KeyCaptured { vk_code } => {
                        let _ = app_handle.emit(
                            "ptt-key-captured",
                            PttKeyCapturedPayload {
                                vk_code,
                                label: vk_code_to_label(vk_code),
                            },
                        );
                    }
                }
            }
        })
        .ok();

    #[cfg(windows)]
    {
        std::thread::Builder::new()
            .name("sparta-win32-hooks".into())
            .spawn(|| unsafe {
                use windows_sys::Win32::UI::WindowsAndMessaging::{
                    GetMessageW, SetWindowsHookExW, UnhookWindowsHookEx, MSG, WH_KEYBOARD_LL,
                    WH_MOUSE_LL,
                };

                let kb_hook = SetWindowsHookExW(
                    WH_KEYBOARD_LL,
                    Some(keyboard_hook_proc),
                    std::ptr::null_mut(),
                    0,
                );
                let mouse_hook = SetWindowsHookExW(
                    WH_MOUSE_LL,
                    Some(mouse_hook_proc),
                    std::ptr::null_mut(),
                    0,
                );

                let mut msg: MSG = std::mem::zeroed();
                while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                    // Win32 доставляет события LL-хуков автоматически во время ожидания GetMessageW
                }

                if !kb_hook.is_null() {
                    UnhookWindowsHookEx(kb_hook);
                }
                if !mouse_hook.is_null() {
                    UnhookWindowsHookEx(mouse_hook);
                }
            })
            .ok();
    }
}
