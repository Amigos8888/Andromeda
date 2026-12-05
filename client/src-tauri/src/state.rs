use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, Ordering};

/// Дефолтная клавиша Push-to-Talk: 'V' (Win32 VK_V = 0x56)
pub const DEFAULT_PTT_VK: u32 = 0x56;

/// Цель захвата клавиши в настройках (0 = нет, 1 = PTT, 2 = Toggle Mute, 3 = Toggle Deafen)
pub const CAPTURE_TARGET_NONE: u8 = 0;
pub const CAPTURE_TARGET_PTT: u8 = 1;
pub const CAPTURE_TARGET_MUTE: u8 = 2;
pub const CAPTURE_TARGET_DEAFEN: u8 = 3;

/// Битовая маска модификаторов глобальных хоткеев
pub const MOD_CTRL: u8 = 1 << 0;
pub const MOD_ALT: u8 = 1 << 1;
pub const MOD_SHIFT: u8 = 1 << 2;

/// Потокобезопасное lock-free состояние нативного бэкенда.
/// Читается напрямую из низкоуровневых Win32-хуков за ~наносекунды без блокировок.
pub struct AppRuntimeState {
    pub ptt_enabled: AtomicBool,
    pub ptt_vk_code: AtomicU32,
    pub ptt_pressed: AtomicBool,
    pub capture_target: AtomicU8,
    pub mute_hotkey_vk: AtomicU32,
    pub mute_hotkey_mods: AtomicU8,
    pub deafen_hotkey_vk: AtomicU32,
    pub deafen_hotkey_mods: AtomicU8,
    pub uipi_blocked: AtomicBool,
    pub in_call: AtomicBool,
    pub streaming: AtomicBool,
    pub muted: AtomicBool,
    pub deafened: AtomicBool,
    pub perf_badge_enabled: AtomicBool,
    pub main_window_visible: AtomicBool,
}

impl AppRuntimeState {
    pub fn new() -> Self {
        Self {
            ptt_enabled: AtomicBool::new(false),
            ptt_vk_code: AtomicU32::new(DEFAULT_PTT_VK),
            ptt_pressed: AtomicBool::new(false),
            capture_target: AtomicU8::new(CAPTURE_TARGET_NONE),
            mute_hotkey_vk: AtomicU32::new(0),
            mute_hotkey_mods: AtomicU8::new(0),
            deafen_hotkey_vk: AtomicU32::new(0),
            deafen_hotkey_mods: AtomicU8::new(0),
            uipi_blocked: AtomicBool::new(false),
            in_call: AtomicBool::new(false),
            streaming: AtomicBool::new(false),
            muted: AtomicBool::new(false),
            deafened: AtomicBool::new(false),
            perf_badge_enabled: AtomicBool::new(true),
            main_window_visible: AtomicBool::new(true),
        }
    }

    pub fn is_ptt_enabled(&self) -> bool {
        self.ptt_enabled.load(Ordering::Acquire)
    }

    pub fn ptt_vk(&self) -> u32 {
        self.ptt_vk_code.load(Ordering::Acquire)
    }

    pub fn current_capture_target(&self) -> u8 {
        self.capture_target.load(Ordering::Acquire)
    }

    pub fn is_capturing_key(&self) -> bool {
        self.current_capture_target() != CAPTURE_TARGET_NONE
    }

    pub fn is_in_call(&self) -> bool {
        self.in_call.load(Ordering::Acquire)
    }

    pub fn is_streaming(&self) -> bool {
        self.streaming.load(Ordering::Acquire)
    }

    pub fn is_perf_badge_enabled(&self) -> bool {
        self.perf_badge_enabled.load(Ordering::Acquire)
    }

    pub fn is_main_window_visible(&self) -> bool {
        self.main_window_visible.load(Ordering::Acquire)
    }

    pub fn has_any_global_hotkey(&self) -> bool {
        self.mute_hotkey_vk.load(Ordering::Acquire) != 0
            || self.deafen_hotkey_vk.load(Ordering::Acquire) != 0
    }
}

impl Default for AppRuntimeState {
    fn default() -> Self {
        Self::new()
    }
}
