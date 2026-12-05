use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

/// Дефолтная клавиша Push-to-Talk: 'V' (Win32 VK_V = 0x56)
pub const DEFAULT_PTT_VK: u32 = 0x56;

/// Потокобезопасное lock-free состояние нативного бэкенда.
/// Читается напрямую из низкоуровневых Win32-хуков за ~наносекунды без блокировок.
pub struct AppRuntimeState {
    pub ptt_enabled: AtomicBool,
    pub ptt_vk_code: AtomicU32,
    pub ptt_pressed: AtomicBool,
    pub ptt_capturing: AtomicBool,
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
            ptt_capturing: AtomicBool::new(false),
            in_call: AtomicBool::new(false),
            streaming: AtomicBool::new(false),
            muted: AtomicBool::new(false),
            deafened: AtomicBool::new(false),
            perf_badge_enabled: AtomicBool::new(true),
            main_window_visible: AtomicBool::new(true),
        }
    }

    pub fn is_ptt_enabled(&self) -> bool {
        self.ptt_enabled.load(Ordering::Relaxed)
    }

    pub fn ptt_vk(&self) -> u32 {
        self.ptt_vk_code.load(Ordering::Relaxed)
    }

    pub fn is_capturing_key(&self) -> bool {
        self.ptt_capturing.load(Ordering::Acquire)
    }

    pub fn is_in_call(&self) -> bool {
        self.in_call.load(Ordering::Relaxed)
    }

    pub fn is_streaming(&self) -> bool {
        self.streaming.load(Ordering::Relaxed)
    }

    pub fn is_perf_badge_enabled(&self) -> bool {
        self.perf_badge_enabled.load(Ordering::Acquire)
    }

    pub fn is_main_window_visible(&self) -> bool {
        self.main_window_visible.load(Ordering::Acquire)
    }
}

impl Default for AppRuntimeState {
    fn default() -> Self {
        Self::new()
    }
}
