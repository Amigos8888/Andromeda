use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex, OnceLock,
};
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GameActivityPayload {
    game: Option<String>,
}

static GAME_ACTIVITY_ENABLED: AtomicBool = AtomicBool::new(true);
static CURRENT_GAME: OnceLock<Mutex<Option<String>>> = OnceLock::new();
#[cfg(windows)]
static STICKY_FOREGROUND_GAME: OnceLock<Mutex<Option<(u32, String, String)>>> = OnceLock::new();

fn current_game_cell() -> &'static Mutex<Option<String>> {
    CURRENT_GAME.get_or_init(|| Mutex::new(None))
}

#[cfg(windows)]
fn sticky_foreground_cell() -> &'static Mutex<Option<(u32, String, String)>> {
    STICKY_FOREGROUND_GAME.get_or_init(|| Mutex::new(None))
}

/// Включает или полностью приостанавливает фоновое сканирование игр (синхронизировано с `showGameActivity`, Audit 6.3).
pub fn set_game_activity_enabled(app: &AppHandle, enabled: bool) {
    GAME_ACTIVITY_ENABLED.store(enabled, Ordering::Release);
    if !enabled {
        let had_game = if let Ok(mut guard) = current_game_cell().lock() {
            guard.take().is_some()
        } else {
            false
        };
        if had_game {
            let _ = app.emit_to(
                "main",
                "game-activity-changed",
                GameActivityPayload { game: None },
            );
        }
    }
}

/// Возвращает название текущей запущенной игры на Windows.
pub fn get_current_game() -> Option<String> {
    if !GAME_ACTIVITY_ENABLED.load(Ordering::Acquire) {
        return None;
    }
    current_game_cell()
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
}

#[cfg(windows)]
fn refresh_and_emit_now(app: &AppHandle) {
    if !GAME_ACTIVITY_ENABLED.load(Ordering::Acquire) {
        return;
    }
    let detected = win_detector::detect_running_game();
    let changed = if let Ok(mut guard) = current_game_cell().lock() {
        if *guard != detected {
            *guard = detected.clone();
            true
        } else {
            false
        }
    } else {
        false
    };
    if changed {
        let _ = app.emit_to(
            "main",
            "game-activity-changed",
            GameActivityPayload { game: detected },
        );
    }
}

/// Запускает лёгкий фоновый мониторинг любых запущенных игр раз в 10 секунд (Windows).
/// Откладывает первое сканирование на 4 секунды, чтобы не конкурировать со стартом окна входа.
#[cfg(windows)]
pub fn start_game_activity_monitor(app_handle: AppHandle) {
    let spawn_res = std::thread::Builder::new()
        .name("andromeda-game-activity".into())
        .spawn(move || {
            for _ in 0..4 {
                if crate::is_app_shutting_down() {
                    return;
                }
                std::thread::sleep(std::time::Duration::from_secs(1));
            }
            loop {
                if crate::is_app_shutting_down() {
                    return;
                }
                if GAME_ACTIVITY_ENABLED.load(Ordering::Acquire) {
                    refresh_and_emit_now(&app_handle);
                }
                for _ in 0..10 {
                    if crate::is_app_shutting_down() {
                        return;
                    }
                    std::thread::sleep(std::time::Duration::from_secs(1));
                }
            }
        });

    if let Err(err) = spawn_res {
        let msg = format!("Game activity monitor warning: {err}");
        crate::storage::append_crash_log(&msg);
        crate::diagnostics::log_rust_event("APP", "WARN", &msg);
    }
}

#[cfg(not(windows))]
pub fn start_game_activity_monitor(_app_handle: AppHandle) {}

#[cfg(windows)]
mod win_detector {
    use super::sticky_foreground_cell;
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::{Mutex, OnceLock};
    use windows_sys::Win32::{
        Foundation::{CloseHandle, BOOL, HWND, LPARAM, RECT, TRUE},
        Graphics::Gdi::{
            GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
        },
        System::{
            ProcessStatus::EnumProcesses,
            Threading::{
                OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_INFORMATION,
                PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ,
            },
        },
        UI::WindowsAndMessaging::{
            EnumWindows, GetForegroundWindow, GetWindowLongW, GetWindowRect, GetWindowTextLengthW,
            GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, GWL_EXSTYLE,
            GWL_STYLE, WS_CAPTION, WS_EX_TOOLWINDOW, WS_POPUP, WS_THICKFRAME,
        },
    };

    #[link(name = "advapi32")]
    extern "system" {
        fn RegGetValueW(
            hkey: isize,
            lp_sub_key: *const u16,
            lp_value: *const u16,
            dw_flags: u32,
            pdw_type: *mut u32,
            pv_data: *mut c_void,
            pcb_data: *mut u32,
        ) -> i32;
    }

    #[link(name = "version")]
    extern "system" {
        fn GetFileVersionInfoSizeW(lptstr_filename: *const u16, lpdw_handle: *mut u32) -> u32;
        fn GetFileVersionInfoW(
            lptstr_filename: *const u16,
            dw_handle: u32,
            dw_len: u32,
            lp_data: *mut c_void,
        ) -> BOOL;
        fn VerQueryValueW(
            p_block: *const c_void,
            lp_sub_block: *const u16,
            lplp_buffer: *mut *mut c_void,
            pu_len: *mut u32,
        ) -> BOOL;
    }

    #[link(name = "psapi")]
    extern "system" {
        fn EnumProcessModulesEx(
            h_process: *mut c_void,
            lph_module: *mut *mut c_void,
            cb: u32,
            lpcb_needed: *mut u32,
            dw_filter_flag: u32,
        ) -> BOOL;
        fn GetModuleBaseNameW(
            h_process: *mut c_void,
            h_module: *mut c_void,
            lp_base_name: *mut u16,
            n_size: u32,
        ) -> u32;
    }

    const HKEY_CURRENT_USER: isize = -2147483647; // 0x80000001
    const RRF_RT_REG_SZ: u32 = 0x0000_0002;
    const RRF_RT_REG_DWORD: u32 = 0x0000_0010;
    const LIST_MODULES_ALL: u32 = 0x03;

    /// Маркеры стандартных директорий игр и лаунчеров (в нижнем регистре).
    const GAME_DIR_MARKERS: &[&str] = &[
        "\\steamapps\\common\\",
        "\\epic games\\",
        "\\gog games\\",
        "\\riot games\\",
        "\\ubisoft game launcher\\games\\",
        "\\ea games\\",
        "\\origin games\\",
        "\\battle.net\\",
        "\\xboxgames\\",
        "\\games\\",
    ];

    /// Белый список неигровых программ (строго исключаем из автодетекта).
    const NON_GAME_EXES: &[&str] = &[
        // Система, оболочка Windows и живые обои (Wallpaper Engine)
        "explorer.exe",
        "searchhost.exe",
        "searchapp.exe",
        "shellexperiencehost.exe",
        "startmenuexperiencehost.exe",
        "lockapp.exe",
        "applicationframehost.exe",
        "taskmgr.exe",
        "dwm.exe",
        "systemsettings.exe",
        "mstsc.exe",
        "cmd.exe",
        "powershell.exe",
        "pwsh.exe",
        "windowsterminal.exe",
        "conhost.exe",
        "mmc.exe",
        "regedit.exe",
        "notepad.exe",
        "notepad++.exe",
        "calc.exe",
        "calculatorapp.exe",
        "snippingtool.exe",
        "screenclippinghost.exe",
        "textinputhost.exe",
        "widgets.exe",
        "wallpaper32.exe",
        "wallpaper64.exe",
        "webwallpaper32.exe",
        "ui32.exe",
        "lively.exe",
        // Браузеры
        "chrome.exe",
        "msedge.exe",
        "msedgewebview2.exe",
        "firefox.exe",
        "opera.exe",
        "opera_gx.exe",
        "brave.exe",
        "vivaldi.exe",
        "yandex.exe",
        "browser.exe",
        "arc.exe",
        "waterfox.exe",
        "librewolf.exe",
        // Мессенджеры и связь
        "andromeda.exe",
        "sparta.exe",
        "discord.exe",
        "discordptb.exe",
        "discordcanary.exe",
        "telegram.exe",
        "whatsapp.exe",
        "viber.exe",
        "skype.exe",
        "slack.exe",
        "teams.exe",
        "ms-teams.exe",
        "zoom.exe",
        "element.exe",
        "signal.exe",
        // Стриминг, запись, медиаплееры
        "obs64.exe",
        "obs32.exe",
        "streamlabs obs.exe",
        "xsplit.core.exe",
        "vlc.exe",
        "mpv.exe",
        "mpc-hc64.exe",
        "mpc-hc.exe",
        "mpc-be64.exe",
        "potplayermini64.exe",
        "potplayermini.exe",
        "wmplayer.exe",
        "video.ui.exe",
        "music.ui.exe",
        "spotify.exe",
        "yandexmusic.exe",
        "itunes.exe",
        "foobar2000.exe",
        "audacity.exe",
        "photos.exe",
        "microsoft.photos.exe",
        // IDE, графика, офис и утилиты
        "code.exe",
        "cursor.exe",
        "windsurf.exe",
        "antigravity.exe",
        "devenv.exe",
        "idea64.exe",
        "clion64.exe",
        "rider64.exe",
        "pycharm64.exe",
        "webstorm64.exe",
        "goland64.exe",
        "rustrover64.exe",
        "sublime_text.exe",
        "photoshop.exe",
        "afterfx.exe",
        "adobe premiere pro.exe",
        "premiere.exe",
        "resolve.exe",
        "blender.exe",
        "figma.exe",
        "winword.exe",
        "excel.exe",
        "powerpnt.exe",
        "onenote.exe",
        "acrobat.exe",
        "acrord32.exe",
        "foxitpdfreader.exe",
        "qbittorrent.exe",
        "utorrent.exe",
        "winrar.exe",
        "7zfm.exe",
        "totalcmd64.exe",
        "everything.exe",
        "msiafterburner.exe",
        "rtss.exe",
        "hwinfo64.exe",
        "cpuz.exe",
        "gpuz.exe",
        "nvidia app.exe",
        "nvcontainer.exe",
        "geforceexperience.exe",
        "radeonsoftware.exe",
        "amdrsserv.exe",
        "lghub.exe",
        "icue.exe",
        "razercentral.exe",
        "armourycrate.exe",
        "duckdns.exe",
        // Сами игровые лаунчеры
        "steam.exe",
        "steamwebhelper.exe",
        "steamservice.exe",
        "gameoverlayui.exe",
        "epicgameslauncher.exe",
        "epicwebhelper.exe",
        "battle.net.exe",
        "agent.exe",
        "galaxyclient.exe",
        "upc.exe",
        "ubisoftconnect.exe",
        "eadesktop.exe",
        "eabackgroundservice.exe",
        "origin.exe",
        "riotclientservices.exe",
        "riotclientux.exe",
        "riotclientuxrender.exe",
        "playnite.desktopapp.exe",
        "xboxpcapp.exe",
        "xboxapp.exe",
        "wgcenter.exe",
        "lesta_gc.exe",
    ];

    /// Steam AppID приложений-утилит (не игр), которые исключаем при чтении RunningAppID.
    const STEAM_NON_GAME_APP_IDS: &[u32] = &[
        431_960, // Wallpaper Engine
        250_820, // SteamVR
        993_090, // Lossless Scaling
        1_025_060, // Soundpad / утилиты
        629_520, // Soundpad
    ];

    /// Подстроки служебных утилит, лаунчеров, античитов и краш-репортеров внутри игровых папок.
    const HELPER_EXE_SUBSTRINGS: &[&str] = &[
        "easyanticheat",
        "eac_",
        "battleye",
        "beservice",
        "bedaisy",
        "vanguard",
        "vgtray",
        "anticheat",
        "crashhandler",
        "unitycrashhandler",
        "crashreporter",
        "crashpad",
        "bugsplat",
        "ue4prereq",
        "ueprereq",
        "vcredist",
        "dxsetup",
        "unins",
        "updater",
        "bootstrapper",
        "cefprocess",
        "webhelper",
        "subprocess",
        "launcher",
        "socialclub",
        "rockstarservice",
        "blizzarderror",
        "igoproxy",
        "link2ea",
        "activationui",
        "redist",
        "installer",
        "patcher",
        "downloader",
        "watchdog",
        "helper",
        "daemon",
        "service",
        "overlay",
        "minidump",
        "dumper",
        "reporttool",
        "cefsharp",
        "qtwebengineprocess",
        "createdump",
        "wallpaper",
    ];

    const GENERIC_METADATA_NAMES: &[&str] = &[
        "game",
        "application",
        "client",
        "launcher",
        "unrealengine",
        "unreal engine",
        "bootstrappackagedgame",
        "unityplayer",
        "unity",
        "godot engine",
        "godot",
        "shootergame",
        "win64-shipping",
        "microsoft",
        "valve",
        "epic games",
        "riot games",
        "ubisoft",
        "electronic arts",
        "window",
        "unrealwindow",
        "main",
        "wallpaper engine",
    ];

    #[derive(Debug, Clone)]
    struct RunningProcess {
        pid: u32,
        full_path: String,
        path_lower: String,
        exe_lower: String,
    }

    fn to_wide_null(s: &str) -> Vec<u16> {
        let mut out: Vec<u16> = s.encode_utf16().collect();
        out.push(0);
        out
    }

    fn read_hkcu_dword(subkey: &str, value_name: &str) -> Option<u32> {
        let sub_w = to_wide_null(subkey);
        let val_w = to_wide_null(value_name);
        let mut data: u32 = 0;
        let mut cb_data = std::mem::size_of::<u32>() as u32;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                sub_w.as_ptr(),
                val_w.as_ptr(),
                RRF_RT_REG_DWORD,
                std::ptr::null_mut(),
                &mut data as *mut u32 as *mut c_void,
                &mut cb_data,
            )
        };
        if status == 0 {
            Some(data)
        } else {
            None
        }
    }

    fn read_hkcu_string(subkey: &str, value_name: &str) -> Option<String> {
        let sub_w = to_wide_null(subkey);
        let val_w = to_wide_null(value_name);
        let mut buf = [0u16; 512];
        let mut cb_data = (buf.len() * std::mem::size_of::<u16>()) as u32;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                sub_w.as_ptr(),
                val_w.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                buf.as_mut_ptr() as *mut c_void,
                &mut cb_data,
            )
        };
        if status != 0 || cb_data < 2 {
            return None;
        }
        let words = (cb_data as usize / 2).min(buf.len());
        let nul_pos = buf[..words].iter().position(|&c| c == 0).unwrap_or(words);
        let text = String::from_utf16_lossy(&buf[..nul_pos]).trim().to_string();
        if text.is_empty() {
            None
        } else {
            Some(text)
        }
    }

    fn is_non_game_exe(exe_lower: &str) -> bool {
        NON_GAME_EXES.contains(&exe_lower)
    }

    fn is_system_path(path_lower: &str) -> bool {
        path_lower.starts_with("c:\\windows\\")
            || path_lower.contains("\\windows\\system32\\")
            || path_lower.contains("\\windows\\syswow64\\")
            || path_lower.contains("\\windows\\systemapps\\")
            || path_lower.contains("\\windows\\immersivecontrolpanel\\")
    }

    fn is_helper_or_anticheat_exe(exe_lower: &str, path_lower: &str) -> bool {
        if is_non_game_exe(exe_lower) || is_system_path(path_lower) {
            return true;
        }
        if HELPER_EXE_SUBSTRINGS
            .iter()
            .any(|needle| exe_lower.contains(needle))
        {
            return true;
        }
        if path_lower.contains("\\_commonredist\\")
            || path_lower.contains("\\redist\\")
            || path_lower.contains("\\easyanticheat\\")
            || path_lower.contains("\\battleye\\")
            || path_lower.contains("\\wallpaper_engine\\")
        {
            return true;
        }
        false
    }

    fn is_generic_name(name: &str) -> bool {
        let lower = name.trim().to_ascii_lowercase();
        if lower.len() < 2 {
            return true;
        }
        if GENERIC_METADATA_NAMES.contains(&lower.as_str()) {
            return true;
        }
        lower.ends_with(".exe")
            || lower.contains("win64-shipping")
            || lower.contains("win32-shipping")
    }

    /// Очищает заголовок окна / имя игры от технических хвостов (`- DirectX 12`, `[64-bit]`, `™`, `®`).
    fn clean_game_title(raw: &str) -> Option<String> {
        let mut s = raw.replace(['™', '®', '©'], "").trim().to_string();

        const SUFFIXES: &[&str] = &[
            " - directx 12",
            " - directx 11",
            " - direct3d 12",
            " - direct3d 11",
            " - vulkan",
            " - opengl",
            " (directx 12)",
            " (directx 11)",
            " (direct3d 12)",
            " (direct3d 11)",
            " (dx12)",
            " (dx11)",
            " (vulkan)",
            " (opengl)",
            " (64-bit)",
            " (32-bit)",
            " [64-bit]",
            " [32-bit]",
            " (x64)",
            " (x86)",
            " - 64-bit",
            " - 32-bit",
            " - dx12",
            " - dx11",
            " - shipping",
        ];

        let mut changed = true;
        while changed {
            changed = false;
            let lower = s.to_ascii_lowercase();
            for suffix in SUFFIXES {
                if lower.ends_with(suffix) && s.len() > suffix.len() {
                    let cut = s.len() - suffix.len();
                    if s.is_char_boundary(cut) {
                        s = s[..cut].trim().to_string();
                        changed = true;
                        break;
                    }
                }
            }
        }

        if let Some(idx) = s.to_ascii_lowercase().rfind(" - build ") {
            if idx >= 3 {
                s = s[..idx].trim().to_string();
            }
        }

        let trimmed = s
            .trim_matches(|c: char| c.is_whitespace() || c == '-' || c == '|')
            .trim();
        if trimmed.len() < 2 || is_generic_name(trimmed) {
            return None;
        }
        Some(trimmed.chars().take(64).collect())
    }

    /// Извлекает строковое поле (`ProductName` / `FileDescription`) из PE-ресурса версии `.exe`.
    fn query_exe_version_string(exe_path: &str, field: &str) -> Option<String> {
        let path_w = to_wide_null(exe_path);
        let mut dummy: u32 = 0;
        let size = unsafe { GetFileVersionInfoSizeW(path_w.as_ptr(), &mut dummy) };
        if size == 0 || size > 4 * 1024 * 1024 {
            return None;
        }

        let mut data = vec![0u8; size as usize];
        let ok = unsafe {
            GetFileVersionInfoW(
                path_w.as_ptr(),
                0,
                size,
                data.as_mut_ptr() as *mut c_void,
            ) != 0
        };
        if !ok {
            return None;
        }

        let mut codepages: Vec<(u16, u16)> = Vec::new();
        let trans_query = to_wide_null("\\VarFileInfo\\Translation");
        let mut trans_ptr: *mut c_void = std::ptr::null_mut();
        let mut trans_len: u32 = 0;
        if unsafe {
            VerQueryValueW(
                data.as_ptr() as *const c_void,
                trans_query.as_ptr(),
                &mut trans_ptr,
                &mut trans_len,
            ) != 0
        } && !trans_ptr.is_null()
            && trans_len >= 4
        {
            let pairs = (trans_len as usize / 4).min(8);
            let slice = unsafe { std::slice::from_raw_parts(trans_ptr as *const u16, pairs * 2) };
            for pair in slice.as_chunks::<2>().0 {
                codepages.push((pair[0], pair[1]));
            }
        }
        codepages.push((0x0409, 0x04B0));
        codepages.push((0x0409, 0x04E4));
        codepages.push((0x0419, 0x04B0));
        codepages.push((0x0000, 0x04B0));

        for (lang, cp) in codepages {
            let sub = format!("\\StringFileInfo\\{lang:04x}{cp:04x}\\{field}");
            let sub_w = to_wide_null(&sub);
            let mut value_ptr: *mut c_void = std::ptr::null_mut();
            let mut value_len: u32 = 0;
            let found = unsafe {
                VerQueryValueW(
                    data.as_ptr() as *const c_void,
                    sub_w.as_ptr(),
                    &mut value_ptr,
                    &mut value_len,
                ) != 0
            };
            if found && !value_ptr.is_null() && value_len > 1 {
                let slice = unsafe {
                    std::slice::from_raw_parts(value_ptr as *const u16, value_len as usize)
                };
                let nul_pos = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
                let text = String::from_utf16_lossy(&slice[..nul_pos]).trim().to_string();
                if let Some(clean) = clean_game_title(&text) {
                    return Some(clean);
                }
            }
        }
        None
    }

    struct GameActivityDiskCache {
        pe_names: HashMap<String, Option<String>>,
        steam_vdf: Option<(PathBuf, Option<std::time::SystemTime>, Vec<PathBuf>)>,
        steam_manifests: HashMap<PathBuf, (Option<std::time::SystemTime>, Option<String>)>,
    }

    static DISK_CACHE: OnceLock<Mutex<GameActivityDiskCache>> = OnceLock::new();

    fn disk_cache() -> &'static Mutex<GameActivityDiskCache> {
        DISK_CACHE.get_or_init(|| {
            Mutex::new(GameActivityDiskCache {
                pe_names: HashMap::new(),
                steam_vdf: None,
                steam_manifests: HashMap::new(),
            })
        })
    }

    fn file_mtime(path: &Path) -> Option<std::time::SystemTime> {
        fs::metadata(path).ok().and_then(|m| m.modified().ok())
    }

    fn query_exe_metadata_name(exe_path: &str) -> Option<String> {
        let key = exe_path.to_ascii_lowercase();
        if let Ok(cache) = disk_cache().lock() {
            if let Some(cached) = cache.pe_names.get(&key) {
                return cached.clone();
            }
        }
        let resolved = query_exe_version_string(exe_path, "ProductName")
            .or_else(|| query_exe_version_string(exe_path, "FileDescription"));
        if let Ok(mut cache) = disk_cache().lock() {
            if cache.pe_names.len() >= 256 {
                cache.pe_names.clear();
            }
            cache.pe_names.insert(key, resolved.clone());
        }
        resolved
    }

    fn clean_exe_stem(exe_lower: &str) -> Option<String> {
        let stem = exe_lower.strip_suffix(".exe").unwrap_or(exe_lower);
        let cleaned = stem
            .trim_end_matches("-win64-shipping")
            .trim_end_matches("-win32-shipping")
            .trim_end_matches("_x64")
            .trim_end_matches("_x86")
            .trim_end_matches("_dx12")
            .trim_end_matches("_dx11")
            .trim_end_matches("_vulkan")
            .replace(['_', '-'], " ");
        let trimmed = cleaned.trim();
        if trimmed.len() < 2 || is_generic_name(trimmed) {
            return None;
        }
        let titled: String = trimmed
            .split_whitespace()
            .map(|word| {
                let mut chars = word.chars();
                match chars.next() {
                    Some(first) => {
                        let up: String = first.to_uppercase().collect();
                        format!("{up}{}", chars.as_str())
                    }
                    None => String::new(),
                }
            })
            .collect::<Vec<_>>()
            .join(" ");
        clean_game_title(&titled)
    }

    fn extract_vdf_values(content: &str, target_key_lower: &str) -> Vec<String> {
        let mut out = Vec::new();
        for line in content.lines() {
            let trimmed = line.trim();
            if !trimmed.starts_with('"') {
                continue;
            }
            let mut tokens: Vec<String> = Vec::new();
            let mut in_quotes = false;
            let mut escaped = false;
            let mut current = String::new();
            for ch in trimmed.chars() {
                if escaped {
                    current.push(ch);
                    escaped = false;
                    continue;
                }
                if ch == '\\' && in_quotes {
                    escaped = true;
                    continue;
                }
                if ch == '"' {
                    if in_quotes {
                        tokens.push(current.clone());
                        current.clear();
                        in_quotes = false;
                    } else {
                        in_quotes = true;
                    }
                } else if in_quotes {
                    current.push(ch);
                }
            }
            if tokens.len() >= 2 && tokens[0].to_ascii_lowercase() == target_key_lower {
                out.push(tokens[1].clone());
            }
        }
        out
    }

    fn read_cached_steam_library_roots(steam_root: &Path) -> Vec<PathBuf> {
        let vdf_path = steam_root.join("steamapps").join("libraryfolders.vdf");
        let mtime = file_mtime(&vdf_path);

        if let Ok(cache) = disk_cache().lock() {
            if let Some((ref cached_path, cached_mtime, ref cached_roots)) = cache.steam_vdf {
                if cached_path == &vdf_path && cached_mtime == mtime {
                    return cached_roots.clone();
                }
            }
        }

        let mut library_roots: Vec<PathBuf> = vec![steam_root.to_path_buf()];
        if let Ok(vdf_text) = fs::read_to_string(&vdf_path) {
            for lib_str in extract_vdf_values(&vdf_text, "path") {
                let normalized = PathBuf::from(lib_str.replace("\\\\", "\\").replace('/', "\\"));
                if !library_roots.iter().any(|existing| existing == &normalized) {
                    library_roots.push(normalized);
                }
            }
        }

        if let Ok(mut cache) = disk_cache().lock() {
            cache.steam_vdf = Some((vdf_path, mtime, library_roots.clone()));
        }
        library_roots
    }

    fn read_cached_steam_manifest_name(manifest_path: &Path) -> Option<String> {
        let mtime = file_mtime(manifest_path)?;
        if let Ok(cache) = disk_cache().lock() {
            if let Some((cached_mtime, ref cached_name)) = cache.steam_manifests.get(manifest_path) {
                if *cached_mtime == Some(mtime) {
                    return cached_name.clone();
                }
            }
        }

        let resolved = fs::read_to_string(manifest_path).ok().and_then(|acf| {
            let game_name = extract_vdf_values(&acf, "name").into_iter().next()?;
            if let Some(clean) = clean_game_title(&game_name) {
                return Some(clean);
            }
            let trimmed = game_name.trim();
            if !trimmed.is_empty() && !is_generic_name(trimmed) {
                Some(trimmed.chars().take(64).collect())
            } else {
                None
            }
        });

        if let Ok(mut cache) = disk_cache().lock() {
            if cache.steam_manifests.len() >= 128 {
                cache.steam_manifests.clear();
            }
            cache
                .steam_manifests
                .insert(manifest_path.to_path_buf(), (Some(mtime), resolved.clone()));
        }
        resolved
    }

    /// Уровень 1: Интеграция со Steam (`HKCU\Software\Valve\Steam\RunningAppID` + кэшированные `libraryfolders.vdf` и `appmanifest_<id>.acf`).
    fn detect_steam_running_game(foreground_title: Option<&str>) -> Option<String> {
        let app_id = read_hkcu_dword("Software\\Valve\\Steam", "RunningAppID")?;
        if app_id == 0 || STEAM_NON_GAME_APP_IDS.contains(&app_id) {
            return None;
        }

        let steam_root = read_hkcu_string("Software\\Valve\\Steam", "SteamPath")
            .map(|p| PathBuf::from(p.replace('/', "\\")))
            .unwrap_or_else(|| PathBuf::from("C:\\Program Files (x86)\\Steam"));

        let library_roots = read_cached_steam_library_roots(&steam_root);
        let manifest_name = format!("appmanifest_{app_id}.acf");
        for root in &library_roots {
            let manifest_path = root.join("steamapps").join(&manifest_name);
            if let Some(name) = read_cached_steam_manifest_name(&manifest_path) {
                return Some(name);
            }
        }

        if let Some(fg) = foreground_title {
            if let Some(clean) = clean_game_title(fg) {
                return Some(clean);
            }
        }

        None
    }

    fn collect_visible_window_titles() -> HashMap<u32, String> {
        unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
            let map = &mut *(lparam as *mut HashMap<u32, String>);
            if IsWindowVisible(hwnd) == 0 {
                return TRUE;
            }
            let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            if (ex_style & WS_EX_TOOLWINDOW) != 0 {
                return TRUE;
            }
            let len = GetWindowTextLengthW(hwnd);
            if len <= 0 || len > 256 {
                return TRUE;
            }
            let mut buf = vec![0u16; (len + 1) as usize];
            let copied = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
            if copied <= 0 {
                return TRUE;
            }
            let title = String::from_utf16_lossy(&buf[..copied as usize])
                .trim()
                .to_string();
            if title.is_empty() || title == "Program Manager" {
                return TRUE;
            }
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if pid != 0 {
                map.entry(pid).or_insert(title);
            }
            TRUE
        }

        let mut map: HashMap<u32, String> = HashMap::new();
        unsafe {
            EnumWindows(Some(callback), &mut map as *mut HashMap<u32, String> as LPARAM);
        }
        map
    }

    fn enumerate_running_processes() -> Vec<RunningProcess> {
        let mut pids = vec![0u32; 2048];
        let mut bytes_returned: u32 = 0;
        let ok = unsafe {
            EnumProcesses(
                pids.as_mut_ptr(),
                (pids.len() * std::mem::size_of::<u32>()) as u32,
                &mut bytes_returned,
            ) != 0
        };
        if !ok || bytes_returned == 0 {
            return Vec::new();
        }

        let count = (bytes_returned as usize / std::mem::size_of::<u32>()).min(pids.len());
        let mut result = Vec::with_capacity(count);
        let mut buf = [0u16; 512];

        for &pid in &pids[..count] {
            if pid == 0 {
                continue;
            }
            let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
            if handle.is_null() {
                continue;
            }
            let mut len = buf.len() as u32;
            let queried = unsafe {
                QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) != 0
            };
            unsafe {
                CloseHandle(handle);
            }
            if !queried || len == 0 {
                continue;
            }
            let full_path = String::from_utf16_lossy(&buf[..len as usize]);
            let path_lower = full_path.to_ascii_lowercase();
            let exe_lower = path_lower
                .rsplit(['\\', '/'])
                .next()
                .unwrap_or(&path_lower)
                .to_string();

            result.push(RunningProcess {
                pid,
                full_path,
                path_lower,
                exe_lower,
            });
        }

        result
    }

    fn extract_game_folder_name(full_path: &str, path_lower: &str) -> Option<String> {
        for marker in GAME_DIR_MARKERS {
            if let Some(pos) = path_lower.find(marker) {
                let start = pos + marker.len();
                if start >= full_path.len() || !full_path.is_char_boundary(start) {
                    continue;
                }
                let rest = &full_path[start..];
                let folder = rest.split(['\\', '/']).next().unwrap_or("").trim();
                if folder.to_ascii_lowercase().ends_with(".exe") {
                    return clean_exe_stem(&folder.to_ascii_lowercase());
                }
                if let Some(clean) = clean_game_title(folder) {
                    return Some(clean);
                }
            }
        }
        None
    }

    fn detect_minecraft_java(
        processes: &[RunningProcess],
        visible_windows: &HashMap<u32, String>,
    ) -> Option<String> {
        for proc in processes {
            if proc.exe_lower != "javaw.exe" && proc.exe_lower != "java.exe" {
                continue;
            }
            if let Some(title) = visible_windows.get(&proc.pid) {
                let lower = title.to_ascii_lowercase();
                if lower.contains("minecraft")
                    || lower.contains("lunar client")
                    || lower.contains("badlion")
                    || lower.contains("feather client")
                {
                    return Some("Minecraft".to_string());
                }
            }
        }
        None
    }

    /// Уровень 2: Сканирование игровых директорий и лаунчеров + PE метаданные / корневая папка игры.
    fn detect_game_in_known_directories(
        processes: &[RunningProcess],
        visible_windows: &HashMap<u32, String>,
        foreground_pid: u32,
    ) -> Option<String> {
        let mut best_candidate: Option<(u8, String)> = None;

        for proc in processes {
            if !GAME_DIR_MARKERS
                .iter()
                .any(|marker| proc.path_lower.contains(marker))
            {
                continue;
            }
            if is_helper_or_anticheat_exe(&proc.exe_lower, &proc.path_lower) {
                continue;
            }

            let priority = if proc.pid == foreground_pid {
                3u8
            } else if visible_windows.contains_key(&proc.pid) {
                2u8
            } else {
                1u8
            };

            let folder_name = extract_game_folder_name(&proc.full_path, &proc.path_lower);
            let meta_name = query_exe_metadata_name(&proc.full_path);
            let window_name = visible_windows
                .get(&proc.pid)
                .and_then(|t| clean_game_title(t));

            let resolved = meta_name
                .or(folder_name)
                .or(window_name)
                .or_else(|| clean_exe_stem(&proc.exe_lower));

            if let Some(name) = resolved {
                let replace = match &best_candidate {
                    None => true,
                    Some((best_prio, _)) => priority > *best_prio,
                };
                if replace {
                    best_candidate = Some((priority, name));
                    if priority == 3 {
                        break;
                    }
                }
            }
        }

        best_candidate.map(|(_, name)| name)
    }

    fn is_window_fullscreen(hwnd: HWND) -> bool {
        let mut rect: RECT = unsafe { std::mem::zeroed() };
        if unsafe { GetWindowRect(hwnd, &mut rect) } == 0 {
            return false;
        }
        let width = rect.right - rect.left;
        let height = rect.bottom - rect.top;
        if width < 640 || height < 480 {
            return false;
        }

        let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
        if monitor.is_null() {
            return false;
        }
        let mut mi: MONITORINFO = unsafe { std::mem::zeroed() };
        mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        if unsafe { GetMonitorInfoW(monitor, &mut mi) } == 0 {
            return false;
        }

        let mon = mi.rcMonitor;
        let covers_monitor = rect.left <= mon.left + 2
            && rect.top <= mon.top + 2
            && rect.right >= mon.right - 2
            && rect.bottom >= mon.bottom - 2;
        if !covers_monitor {
            return false;
        }

        let style = unsafe { GetWindowLongW(hwnd, GWL_STYLE) as u32 };
        let has_caption = (style & WS_CAPTION) == WS_CAPTION;
        let has_thickframe = (style & WS_THICKFRAME) != 0;
        let is_popup = (style & WS_POPUP) != 0;

        is_popup || !has_caption || !has_thickframe
    }

    fn process_has_game_graphics_modules(pid: u32) -> bool {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid) };
        if handle.is_null() {
            return false;
        }

        let mut modules: [*mut c_void; 512] = [std::ptr::null_mut(); 512];
        let mut needed: u32 = 0;
        let ok = unsafe {
            EnumProcessModulesEx(
                handle,
                modules.as_mut_ptr(),
                (modules.len() * std::mem::size_of::<*mut c_void>()) as u32,
                &mut needed,
                LIST_MODULES_ALL,
            ) != 0
        };
        if !ok || needed == 0 {
            unsafe {
                CloseHandle(handle);
            }
            return false;
        }

        let count = (needed as usize / std::mem::size_of::<*mut c_void>()).min(modules.len());
        let mut has_graphics_api = false;
        let mut has_game_engine_hint = false;
        let mut has_non_game_ui_runtime = false;
        let mut name_buf = [0u16; 128];

        for &hmod in &modules[..count] {
            if hmod.is_null() {
                continue;
            }
            let len = unsafe {
                GetModuleBaseNameW(handle, hmod, name_buf.as_mut_ptr(), name_buf.len() as u32)
            };
            if len == 0 {
                continue;
            }
            let dll = String::from_utf16_lossy(&name_buf[..len as usize]).to_ascii_lowercase();

            if dll == "d3d11.dll"
                || dll == "d3d12.dll"
                || dll == "vulkan-1.dll"
                || dll == "opengl32.dll"
            {
                has_graphics_api = true;
            }

            if dll.starts_with("xinput")
                || dll == "dinput8.dll"
                || dll == "unityplayer.dll"
                || dll == "steam_api64.dll"
                || dll == "steam_api.dll"
                || dll.starts_with("eossdk")
                || dll.starts_with("fmod")
                || dll.starts_with("physx")
                || dll == "bink2w64.dll"
                || dll == "sdl2.dll"
                || dll == "openal32.dll"
                || dll == "vulkan-1.dll"
                || dll == "d3d12.dll"
            {
                has_game_engine_hint = true;
            }

            if dll == "libcef.dll"
                || dll == "webview2loader.dll"
                || dll == "qt5core.dll"
                || dll == "qt6core.dll"
                || dll == "wpfgfx_cor3.dll"
                || dll == "wpfgfx_v0400.dll"
                || dll == "node.dll"
            {
                has_non_game_ui_runtime = true;
            }
        }

        unsafe {
            CloseHandle(handle);
        }

        if has_non_game_ui_runtime && !has_game_engine_hint {
            return false;
        }
        has_graphics_api
    }

    fn read_window_title(hwnd: HWND) -> Option<String> {
        let len = unsafe { GetWindowTextLengthW(hwnd) };
        if len <= 0 || len > 256 {
            return None;
        }
        let mut buf = vec![0u16; (len + 1) as usize];
        let copied = unsafe { GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        if copied <= 0 {
            return None;
        }
        let title = String::from_utf16_lossy(&buf[..copied as usize])
            .trim()
            .to_string();
        if title.is_empty() || title == "Program Manager" {
            None
        } else {
            Some(title)
        }
    }

    /// Уровень 3: Полноэкранный детектор и проверка графических API (DX11/DX12/Vulkan/OpenGL).
    fn detect_foreground_graphics_or_fullscreen_game(
        fg_hwnd: HWND,
        fg_pid: u32,
        processes: &[RunningProcess],
    ) -> Option<(u32, String, String)> {
        if fg_hwnd.is_null() || fg_pid == 0 {
            return None;
        }
        if unsafe { IsWindowVisible(fg_hwnd) == 0 || IsIconic(fg_hwnd) != 0 } {
            return None;
        }
        let ex_style = unsafe { GetWindowLongW(fg_hwnd, GWL_EXSTYLE) as u32 };
        if (ex_style & WS_EX_TOOLWINDOW) != 0 {
            return None;
        }

        let proc = processes.iter().find(|p| p.pid == fg_pid)?;
        if is_helper_or_anticheat_exe(&proc.exe_lower, &proc.path_lower) {
            return None;
        }

        let mut rect: RECT = unsafe { std::mem::zeroed() };
        if unsafe { GetWindowRect(fg_hwnd, &mut rect) } == 0 {
            return None;
        }
        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        if w < 320 || h < 240 {
            return None;
        }

        let fullscreen = is_window_fullscreen(fg_hwnd);
        let has_gfx = fullscreen || process_has_game_graphics_modules(fg_pid);
        if !has_gfx {
            return None;
        }

        if proc.exe_lower == "javaw.exe" || proc.exe_lower == "java.exe" {
            let title = read_window_title(fg_hwnd)?;
            let lower = title.to_ascii_lowercase();
            if lower.contains("minecraft")
                || lower.contains("lunar client")
                || lower.contains("badlion")
                || lower.contains("feather client")
            {
                return Some((fg_pid, proc.exe_lower.clone(), "Minecraft".to_string()));
            }
            return None;
        }

        let raw_title = read_window_title(fg_hwnd);
        let resolved_name = raw_title
            .as_deref()
            .and_then(clean_game_title)
            .or_else(|| query_exe_metadata_name(&proc.full_path))
            .or_else(|| {
                Path::new(&proc.full_path)
                    .parent()
                    .and_then(|p| p.file_name())
                    .and_then(|n| n.to_str())
                    .and_then(clean_game_title)
            })
            .or_else(|| clean_exe_stem(&proc.exe_lower))?;

        Some((fg_pid, proc.exe_lower.clone(), resolved_name))
    }

    pub fn detect_running_game() -> Option<String> {
        let processes = enumerate_running_processes();
        let visible_windows = collect_visible_window_titles();

        let fg_hwnd = unsafe { GetForegroundWindow() };
        let mut fg_pid: u32 = 0;
        if !fg_hwnd.is_null() {
            unsafe {
                GetWindowThreadProcessId(fg_hwnd, &mut fg_pid);
            }
        }
        let fg_title = if !fg_hwnd.is_null() {
            let fg_is_non_game = processes
                .iter()
                .find(|p| p.pid == fg_pid)
                .map(|p| is_helper_or_anticheat_exe(&p.exe_lower, &p.path_lower))
                .unwrap_or(true);
            if fg_is_non_game {
                None
            } else {
                read_window_title(fg_hwnd)
            }
        } else {
            None
        };

        // Уровень 1: Интеграция со Steam (RunningAppID -> appmanifest_<AppID>.acf, исключая Wallpaper Engine и утилиты)
        if let Some(steam_game) = detect_steam_running_game(fg_title.as_deref()) {
            return Some(steam_game);
        }

        // Уровень 2: Сканирование стандартных игровых папок и лаунчеров + Minecraft Java
        if let Some(dir_game) =
            detect_game_in_known_directories(&processes, &visible_windows, fg_pid)
        {
            return Some(dir_game);
        }
        if let Some(mc) = detect_minecraft_java(&processes, &visible_windows) {
            return Some(mc);
        }

        // Уровень 3: Полноэкранное окно или DirectX/Vulkan/OpenGL окно (инди-игры и репаки)
        if let Some((pid, exe_lower, title)) =
            detect_foreground_graphics_or_fullscreen_game(fg_hwnd, fg_pid, &processes)
        {
            if let Ok(mut sticky) = sticky_foreground_cell().lock() {
                *sticky = Some((pid, exe_lower, title.clone()));
            }
            return Some(title);
        }

        // Сохраняем статус при Alt+Tab, пока распознанный игровой процесс запущен
        if let Ok(mut sticky) = sticky_foreground_cell().lock() {
            if let Some((saved_pid, saved_exe, saved_title)) = sticky.as_ref() {
                let still_alive = processes
                    .iter()
                    .any(|p| p.pid == *saved_pid && p.exe_lower == *saved_exe);
                if still_alive {
                    return Some(saved_title.clone());
                }
            }
            *sticky = None;
        }

        None
    }
}
