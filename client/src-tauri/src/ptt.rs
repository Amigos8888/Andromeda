use crate::state::{
    AppRuntimeState, CAPTURE_TARGET_DEAFEN, CAPTURE_TARGET_MUTE, CAPTURE_TARGET_NONE,
    CAPTURE_TARGET_PTT, MOD_ALT, MOD_CTRL, MOD_SHIFT,
};
use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, AtomicU32, Ordering},
    mpsc::{self, SyncSender, TrySendError},
    Arc, OnceLock,
};
use std::time::{Duration, Instant};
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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalHotkeyCapturedPayload {
    pub target: &'static str,
    pub vk_code: u32,
    pub modifiers: u8,
    pub label: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalHotkeyTriggeredPayload {
    pub action: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PttUipiWarningPayload {
    pub blocked: bool,
}

#[derive(Debug, Clone, Copy)]
enum HookEvent {
    PttState { active: bool, vk_code: u32 },
    PttKeyCaptured { vk_code: u32 },
    HotkeyCaptured { target: u8, vk_code: u32, modifiers: u8 },
    KeyCaptureCancelled { target: u8 },
    HotkeyTriggered { action: &'static str },
}

struct PttHookContext {
    state: Arc<AppRuntimeState>,
    tx: SyncSender<HookEvent>,
}

static HOOK_CTX: OnceLock<PttHookContext> = OnceLock::new();
static HOOK_THREAD_ID: AtomicU32 = AtomicU32::new(0);
static PTT_PENDING_RELEASE: AtomicBool = AtomicBool::new(false);
static PTT_PENDING_RELEASE_VK: AtomicU32 = AtomicU32::new(0);
static MUTE_KEY_HELD: AtomicBool = AtomicBool::new(false);
static DEAFEN_KEY_HELD: AtomicBool = AtomicBool::new(false);

#[cfg(windows)]
const WM_SYNC_HOOKS: u32 = windows::Win32::UI::WindowsAndMessaging::WM_APP + 10;
#[cfg(windows)]
const WM_REINSTALL_HOOKS: u32 = windows::Win32::UI::WindowsAndMessaging::WM_APP + 11;

pub fn is_mouse_vk(vk: u32) -> bool {
    matches!(vk, 0x04..=0x06)
}

fn is_modifier_vk(vk: u32) -> bool {
    matches!(vk, 0x10 | 0x11 | 0x12 | 0xA0 | 0xA1 | 0xA2 | 0xA3 | 0xA4 | 0xA5)
}

/// Преобразует Win32 Virtual-Key код в понятное пользователю название клавиши.
pub fn vk_code_to_label(vk: u32) -> String {
    match vk {
        0x00 => "Не назначено".into(),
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

/// Форматирует комбинацию модификаторов и клавиши для отображения в UI (например, `Ctrl + Shift + M`).
pub fn format_hotkey_label(vk: u32, modifiers: u8) -> String {
    if vk == 0 {
        return "Не назначено".into();
    }
    let mut parts: Vec<String> = Vec::with_capacity(4);
    if (modifiers & MOD_CTRL) != 0 {
        parts.push("Ctrl".into());
    }
    if (modifiers & MOD_ALT) != 0 {
        parts.push("Alt".into());
    }
    if (modifiers & MOD_SHIFT) != 0 {
        parts.push("Shift".into());
    }
    parts.push(vk_code_to_label(vk));
    parts.join(" + ")
}

/// Проверяет, подходит ли виртуальный код для назначения.
/// Блокируем левую/правую кнопку мыши, Win и Esc, чтобы пользователь случайно не сломал управление.
#[cfg(windows)]
fn is_bindable_vk(vk: u32) -> bool {
    !matches!(vk, 0x00 | 0x01 | 0x02 | 0x1B | 0x5B | 0x5C)
}

#[cfg(windows)]
fn current_modifier_mask() -> u8 {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_CONTROL, VK_MENU, VK_SHIFT,
    };
    let mut mask = 0u8;
    unsafe {
        if (GetAsyncKeyState(VK_CONTROL.0 as i32) as u16 & 0x8000) != 0 {
            mask |= MOD_CTRL;
        }
        if (GetAsyncKeyState(VK_MENU.0 as i32) as u16 & 0x8000) != 0 {
            mask |= MOD_ALT;
        }
        if (GetAsyncKeyState(VK_SHIFT.0 as i32) as u16 & 0x8000) != 0 {
            mask |= MOD_SHIFT;
        }
    }
    mask
}

/// Определяет, какие низкоуровневые хуки реально нужны сейчас (Audit 9.1):
/// - `WH_KEYBOARD_LL` ставится ТОЛЬКО при включённом PTT, наличии глобального хоткея Mute/Deafen или в режиме захвата клавиши.
/// - `WH_MOUSE_LL` ставится ТОЛЬКО в режиме захвата клавиши либо когда забиндена кнопка мыши (Mouse3/Mouse4/Mouse5).
fn compute_required_hooks(state: &AppRuntimeState) -> (bool, bool) {
    let capturing = state.is_capturing_key();
    if capturing {
        return (true, true);
    }

    let ptt_on = state.is_ptt_enabled();
    let ptt_vk = state.ptt_vk();
    let mute_vk = state.mute_hotkey_vk.load(Ordering::Acquire);
    let deafen_vk = state.deafen_hotkey_vk.load(Ordering::Acquire);

    let need_kb = (ptt_on && !is_mouse_vk(ptt_vk))
        || (mute_vk != 0 && !is_mouse_vk(mute_vk))
        || (deafen_vk != 0 && !is_mouse_vk(deafen_vk))
        // Если назначен mouse-хоткей с модификатором клавиатуры, GetAsyncKeyState всё равно читает модификаторы без WH_KEYBOARD_LL
        ;
    let need_mouse =
        (ptt_on && is_mouse_vk(ptt_vk)) || is_mouse_vk(mute_vk) || is_mouse_vk(deafen_vk);

    (need_kb, need_mouse)
}

#[cfg(windows)]
fn process_input_edge(vk_code: u32, is_down: bool) {
    let Some(ctx) = HOOK_CTX.get() else {
        return;
    };

    // 1. Режим захвата клавиши в настройках (PTT / Mute / Deafen)
    let capture_target = ctx.state.current_capture_target();
    if is_down && capture_target != CAPTURE_TARGET_NONE {
        if vk_code == 0x1B {
            ctx.state
                .capture_target
                .store(CAPTURE_TARGET_NONE, Ordering::Release);
            let _ = ctx
                .tx
                .try_send(HookEvent::KeyCaptureCancelled { target: capture_target });
            sync_hooks();
            return;
        }

        if capture_target == CAPTURE_TARGET_PTT {
            if is_bindable_vk(vk_code) {
                ctx.state
                    .capture_target
                    .store(CAPTURE_TARGET_NONE, Ordering::Release);
                ctx.state.ptt_vk_code.store(vk_code, Ordering::Release);
                ctx.state.ptt_pressed.store(false, Ordering::Release);
                let _ = ctx.tx.try_send(HookEvent::PttKeyCaptured { vk_code });
                sync_hooks();
            }
            return;
        }

        // Для глобальных хоткеев Mute/Deafen ждём основную (не-модификаторную) клавишу + текущие Ctrl/Alt/Shift
        if !is_modifier_vk(vk_code) && is_bindable_vk(vk_code) {
            let mods = current_modifier_mask();
            ctx.state
                .capture_target
                .store(CAPTURE_TARGET_NONE, Ordering::Release);
            if capture_target == CAPTURE_TARGET_MUTE {
                ctx.state.mute_hotkey_vk.store(vk_code, Ordering::Release);
                ctx.state.mute_hotkey_mods.store(mods, Ordering::Release);
            } else if capture_target == CAPTURE_TARGET_DEAFEN {
                ctx.state.deafen_hotkey_vk.store(vk_code, Ordering::Release);
                ctx.state.deafen_hotkey_mods.store(mods, Ordering::Release);
            }
            let _ = ctx.tx.try_send(HookEvent::HotkeyCaptured {
                target: capture_target,
                vk_code,
                modifiers: mods,
            });
            sync_hooks();
        }
        return;
    }

    // 2. Глобальный хоткей Toggle Mute (Audit 12.2)
    let mute_vk = ctx.state.mute_hotkey_vk.load(Ordering::Acquire);
    if mute_vk != 0 && vk_code == mute_vk {
        if is_down {
            let expected_mods = ctx.state.mute_hotkey_mods.load(Ordering::Acquire);
            if current_modifier_mask() == expected_mods && !MUTE_KEY_HELD.swap(true, Ordering::AcqRel)
            {
                let _ = ctx.tx.try_send(HookEvent::HotkeyTriggered {
                    action: "toggle_mute",
                });
            }
        } else {
            MUTE_KEY_HELD.store(false, Ordering::Release);
        }
    }

    // 3. Глобальный хоткей Toggle Deafen (Audit 12.2)
    let deafen_vk = ctx.state.deafen_hotkey_vk.load(Ordering::Acquire);
    if deafen_vk != 0 && vk_code == deafen_vk {
        if is_down {
            let expected_mods = ctx.state.deafen_hotkey_mods.load(Ordering::Acquire);
            if current_modifier_mask() == expected_mods
                && !DEAFEN_KEY_HELD.swap(true, Ordering::AcqRel)
            {
                let _ = ctx.tx.try_send(HookEvent::HotkeyTriggered {
                    action: "toggle_deafen",
                });
            }
        } else {
            DEAFEN_KEY_HELD.store(false, Ordering::Release);
        }
    }

    // 4. Push-to-Talk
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
    w_param: windows::Win32::Foundation::WPARAM,
    l_param: windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, KBDLLHOOKSTRUCT, WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP,
    };

    if code >= 0 && l_param.0 != 0 {
        let msg = w_param.0 as u32;
        let kb = &*(l_param.0 as *const KBDLLHOOKSTRUCT);
        match msg {
            WM_KEYDOWN | WM_SYSKEYDOWN => process_input_edge(kb.vkCode, true),
            WM_KEYUP | WM_SYSKEYUP => process_input_edge(kb.vkCode, false),
            _ => {}
        }
    }

    // Всегда передаём событие дальше — клавиша никогда не блокируется в играх
    CallNextHookEx(None, code, w_param, l_param)
}

#[cfg(windows)]
unsafe extern "system" fn mouse_hook_proc(
    code: i32,
    w_param: windows::Win32::Foundation::WPARAM,
    l_param: windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, MSLLHOOKSTRUCT, WM_MBUTTONDOWN, WM_MBUTTONUP, WM_XBUTTONDOWN,
        WM_XBUTTONUP,
    };

    if code >= 0 && l_param.0 != 0 {
        let msg = w_param.0 as u32;
        let ms = &*(l_param.0 as *const MSLLHOOKSTRUCT);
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

    CallNextHookEx(None, code, w_param, l_param)
}

/// Синхронизирует активные Win32-хуки с текущими настройками PTT/хоткеев (устанавливает или снимает их на лету, Audit 9.1).
pub fn sync_hooks() {
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::{LPARAM, WPARAM};
        use windows::Win32::UI::WindowsAndMessaging::PostThreadMessageW;

        let tid = HOOK_THREAD_ID.load(Ordering::Acquire);
        if tid != 0 {
            unsafe {
                let _ = PostThreadMessageW(tid, WM_SYNC_HOOKS, WPARAM(0), LPARAM(0));
            }
        }
    }
}

/// Принудительно сбрасывает зажатый Push-to-Talk (Win+L, сон, отключение PTT в настройках — Audit 1.5, 6.3).
pub fn force_release_ptt(app: &AppHandle, state: &AppRuntimeState) {
    PTT_PENDING_RELEASE.store(false, Ordering::Release);
    MUTE_KEY_HELD.store(false, Ordering::Release);
    DEAFEN_KEY_HELD.store(false, Ordering::Release);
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

/// Переустанавливает нужные Win32 low-level хуки после пробуждения Windows из сна (Audit 1.5, 9.1).
pub fn reinstall_hooks_after_resume() {
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::{LPARAM, WPARAM};
        use windows::Win32::UI::WindowsAndMessaging::PostThreadMessageW;

        let tid = HOOK_THREAD_ID.load(Ordering::Acquire);
        if tid != 0 {
            unsafe {
                let _ = PostThreadMessageW(tid, WM_REINSTALL_HOOKS, WPARAM(0), LPARAM(0));
            }
        }
    }
}

/// Корректно завершает поток Win32-хуков с гарантированным вызовом `UnhookWindowsHookEx` (Audit 1.3).
pub fn shutdown_ptt_listener() {
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::{LPARAM, WPARAM};
        use windows::Win32::UI::WindowsAndMessaging::{PostThreadMessageW, WM_QUIT};

        let tid = HOOK_THREAD_ID.swap(0, Ordering::AcqRel);
        if tid != 0 {
            unsafe {
                let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
            }
        }
    }
}

/// Запускает выделенный поток условных Win32 Low-Level Hooks (PTT + глобальные хоткеи Mute/Deafen)
/// и детектор UIPI для игр, запущенных от имени Администратора (Audit 9.1, 12.2).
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

    let emitter_state = Arc::clone(&state);
    // Поток доставки событий в WebView2 + периодический лёгкий UIPI-детектор во время звонка
    std::thread::Builder::new()
        .name("sparta-ptt-emitter".into())
        .spawn(move || {
            let mut last_uipi_check = Instant::now();
            loop {
                if crate::is_app_shutting_down() {
                    return;
                }
                match rx.recv_timeout(Duration::from_millis(120)) {
                    Ok(event) => match event {
                        HookEvent::PttState { active, vk_code } => {
                            let _ = app_handle.emit_to(
                                "main",
                                "ptt-state",
                                PttStatePayload { active, vk_code },
                            );
                        }
                        HookEvent::PttKeyCaptured { vk_code } => {
                            let _ = app_handle.emit_to(
                                "main",
                                "ptt-key-captured",
                                PttKeyCapturedPayload {
                                    vk_code,
                                    label: vk_code_to_label(vk_code),
                                },
                            );
                        }
                        HookEvent::HotkeyCaptured {
                            target,
                            vk_code,
                            modifiers,
                        } => {
                            let target_name = if target == CAPTURE_TARGET_MUTE {
                                "mute"
                            } else {
                                "deafen"
                            };
                            let _ = app_handle.emit_to(
                                "main",
                                "hotkey-captured",
                                GlobalHotkeyCapturedPayload {
                                    target: target_name,
                                    vk_code,
                                    modifiers,
                                    label: format_hotkey_label(vk_code, modifiers),
                                },
                            );
                        }
                        HookEvent::KeyCaptureCancelled { target } => {
                            if target == CAPTURE_TARGET_PTT {
                                let _ = app_handle.emit_to("main", "ptt-key-capture-cancelled", ());
                            } else {
                                let _ = app_handle.emit_to("main", "hotkey-capture-cancelled", ());
                            }
                        }
                        HookEvent::HotkeyTriggered { action } => {
                            let _ = app_handle.emit_to(
                                "main",
                                "global-hotkey-triggered",
                                GlobalHotkeyTriggeredPayload { action },
                            );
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

                // Детектор UIPI: проверяем только в звонке при включённом PTT или глобальных хоткеях (раз в 2.5 с)
                #[cfg(windows)]
                if last_uipi_check.elapsed() >= Duration::from_millis(2_500) {
                    last_uipi_check = Instant::now();
                    let hooks_active =
                        emitter_state.is_ptt_enabled() || emitter_state.has_any_global_hotkey();
                    let blocked = if emitter_state.is_in_call() && hooks_active {
                        let (is_blocked, _fg_pid) =
                            crate::win_util::hwnd::detect_foreground_uipi_mismatch();
                        is_blocked
                    } else {
                        false
                    };
                    let prev = emitter_state.uipi_blocked.swap(blocked, Ordering::AcqRel);
                    if prev != blocked {
                        if blocked {
                            crate::diagnostics::record(
                                "VOICE",
                                "WARN",
                                "UIPI integrity level mismatch detected: foreground window is elevated (Admin), low-level PTT/hotkeys may be blocked",
                            );
                        }
                        let _ = app_handle.emit_to(
                            "main",
                            "ptt-uipi-warning",
                            PttUipiWarningPayload { blocked },
                        );
                    }
                }
            }
        })
        .ok();

    #[cfg(windows)]
    {
        let hook_state = Arc::clone(&state);
        std::thread::Builder::new()
            .name("sparta-win32-hooks".into())
            .spawn(move || unsafe {
                use windows::Win32::System::Threading::GetCurrentThreadId;
                use windows::Win32::UI::WindowsAndMessaging::{
                    GetMessageW, PeekMessageW, SetWindowsHookExW, UnhookWindowsHookEx, HHOOK, MSG,
                    PM_NOREMOVE, WH_KEYBOARD_LL, WH_MOUSE_LL,
                };

                // Создаём очередь сообщений потока ДО публикации TID, чтобы первый PostThreadMessageW не потерялся
                let mut msg = MSG::default();
                let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE);
                HOOK_THREAD_ID.store(GetCurrentThreadId(), Ordering::Release);

                let mut kb_hook: Option<HHOOK> = None;
                let mut mouse_hook: Option<HHOOK> = None;

                let apply_hooks =
                    |kb: &mut Option<HHOOK>, ms: &mut Option<HHOOK>, force_reinstall: bool| {
                        let (want_kb, want_ms) = compute_required_hooks(&hook_state);

                        if force_reinstall || !want_kb {
                            if let Some(h) = kb.take() {
                                let _ = UnhookWindowsHookEx(h);
                            }
                        }
                        if want_kb && kb.is_none() {
                            if let Ok(h) =
                                SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook_proc), None, 0)
                            {
                                *kb = Some(h);
                            }
                        }

                        if force_reinstall || !want_ms {
                            if let Some(h) = ms.take() {
                                let _ = UnhookWindowsHookEx(h);
                            }
                        }
                        if want_ms && ms.is_none() {
                            if let Ok(h) =
                                SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook_proc), None, 0)
                            {
                                *ms = Some(h);
                            }
                        }
                    };

                // Устанавливаем только реально требуемые при старте хуки (по умолчанию 0 хуков -> 0 Гц нагрузка на мышь!)
                apply_hooks(&mut kb_hook, &mut mouse_hook, false);

                while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                    if msg.message == WM_SYNC_HOOKS {
                        apply_hooks(&mut kb_hook, &mut mouse_hook, false);
                    } else if msg.message == WM_REINSTALL_HOOKS {
                        apply_hooks(&mut kb_hook, &mut mouse_hook, true);
                    }
                }

                if let Some(h) = kb_hook.take() {
                    let _ = UnhookWindowsHookEx(h);
                }
                if let Some(h) = mouse_hook.take() {
                    let _ = UnhookWindowsHookEx(h);
                }
                HOOK_THREAD_ID.store(0, Ordering::Release);
            })
            .ok();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn conditional_hooks_disabled_by_default() {
        let state = AppRuntimeState::new();
        assert_eq!(compute_required_hooks(&state), (false, false));
    }

    #[test]
    fn conditional_hooks_keyboard_vs_mouse_ptt() {
        let state = AppRuntimeState::new();
        state.ptt_enabled.store(true, Ordering::Release);
        state.ptt_vk_code.store(0x56, Ordering::Release); // V
        assert_eq!(compute_required_hooks(&state), (true, false));

        state.ptt_vk_code.store(0x05, Ordering::Release); // Mouse4
        assert_eq!(compute_required_hooks(&state), (false, true));
    }

    #[test]
    fn format_hotkey_label_with_modifiers() {
        assert_eq!(format_hotkey_label(0x4D, MOD_CTRL | MOD_SHIFT), "Ctrl + Shift + M");
        assert_eq!(format_hotkey_label(0, 0), "Не назначено");
    }
}
