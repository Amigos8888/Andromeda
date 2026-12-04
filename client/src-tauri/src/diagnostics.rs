use serde::Serialize;
use std::{
    collections::VecDeque,
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareProfileInfo {
    pub os: String,
    pub os_version: String,
    pub cpu_model: String,
    pub cpu_cores: u32,
    pub ram_total_mb: u64,
    pub gpu_adapters: Vec<String>,
    pub audio_outputs: Vec<String>,
    pub audio_inputs: Vec<String>,
    pub app_version: String,
}

#[derive(Debug, Clone)]
struct RingEntry {
    ts_ms: u64,
    last_ts_ms: u64,
    tag: String,
    level: String,
    message: String,
    count: u32,
}

const MAX_SESSION_FILES: usize = 5;
const MAX_TOTAL_DIAGNOSTICS_BYTES: u64 = 15 * 1024 * 1024;
const RING_WINDOW_MS: u64 = 15 * 60 * 1_000; // 15 минут
const RING_MAX_ENTRIES: usize = 4_000;
const DEDUP_WINDOW_MS: u64 = 5_000; // 5 секунд (xN)
const VERSION_MARKER_FILE: &str = "last_logged_version.txt";

#[cfg(windows)]
const DEV_DIAGNOSTICS_DIR: &str = r"d:\sparta\diagnostics";
#[cfg(windows)]
const DEV_REPO_MARKER: &str = r"d:\sparta\AGENTS.md";

static SESSION_FILENAME: OnceLock<String> = OnceLock::new();
static WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static DIAGNOSTICS_DIR_CACHE: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
static VERSION_SYNC_DONE: OnceLock<()> = OnceLock::new();
static STARTUP_SNAPSHOT_LOGGED: OnceLock<()> = OnceLock::new();
static RING_BUFFER: OnceLock<Mutex<VecDeque<RingEntry>>> = OnceLock::new();
static STATIC_HW_CACHE: OnceLock<HardwareProfileInfo> = OnceLock::new();

fn current_app_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

fn write_mutex() -> &'static Mutex<()> {
    WRITE_LOCK.get_or_init(|| Mutex::new(()))
}

fn diagnostics_dir_cache() -> &'static Mutex<Option<PathBuf>> {
    DIAGNOSTICS_DIR_CACHE.get_or_init(|| Mutex::new(None))
}

fn ring_buffer() -> &'static Mutex<VecDeque<RingEntry>> {
    RING_BUFFER.get_or_init(|| Mutex::new(VecDeque::with_capacity(512)))
}

fn unix_seconds_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
}

fn unix_millis_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or_default()
}

/// Преобразует UNIX-время (UTC) в компактную строку YYYYMMDD-HHMMSS без внешних крейтов.
fn format_utc_stamp(unix_secs: u64) -> String {
    let days = (unix_secs / 86_400) as i64;
    let secs_of_day = unix_secs % 86_400;
    let hh = secs_of_day / 3_600;
    let mm = (secs_of_day % 3_600) / 60;
    let ss = secs_of_day % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };

    format!("{year:04}{m:02}{d:02}-{hh:02}{mm:02}{ss:02}")
}

fn format_utc_hms_ms(ts_ms: u64) -> String {
    let secs = ts_ms / 1_000;
    let ms = ts_ms % 1_000;
    let sod = secs % 86_400;
    let hh = sod / 3_600;
    let mm = (sod % 3_600) / 60;
    let ss = sod % 60;
    format!("{hh:02}:{mm:02}:{ss:02}.{ms:03}")
}

fn session_file_name() -> &'static str {
    SESSION_FILENAME.get_or_init(|| {
        let stamp = format_utc_stamp(unix_seconds_now());
        let pid = std::process::id();
        format!("session-{stamp}-{pid}.jsonl")
    })
}

fn normalize_tag(raw: &str) -> String {
    match raw.trim().to_ascii_uppercase().as_str() {
        "APP" => "APP".to_string(),
        "UPDATER" => "UPDATER".to_string(),
        "VOICE" => "VOICE".to_string(),
        "NOSTR" => "NOSTR".to_string(),
        "FRIENDS" => "FRIENDS".to_string(),
        "RUST-CAPTURE" | "RUST_CAPTURE" => "RUST-CAPTURE".to_string(),
        "RUST-AUDIO" | "RUST_AUDIO" => "RUST-AUDIO".to_string(),
        "WEBRTC-NET" | "WEBRTC_NET" => "WEBRTC-NET".to_string(),
        _ => "APP".to_string(),
    }
}

fn normalize_level(raw: &str) -> String {
    match raw.trim().to_ascii_uppercase().as_str() {
        "ERROR" | "ERR" | "FATAL" => "ERROR".to_string(),
        "WARN" | "WARNING" => "WARN".to_string(),
        _ => "INFO".to_string(),
    }
}

/// Автоматически маскирует приватные ключи `nsec1...`, hex-секреты, TURN-пароли и токены.
pub fn scrub_sensitive_secrets(input: &str) -> String {
    let mut text = scrub_nsec_bech32(input);
    for key in [
        "nostrSecretKeyHex",
        "secretKeyHex",
        "turnCredential",
        "credential",
        "password",
        "authorization",
        "Authorization",
    ] {
        text = redact_kv_field(&text, key);
    }
    text
}

fn scrub_nsec_bech32(input: &str) -> String {
    if !input.contains("nsec1") && !input.contains("NSEC1") {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if i + 5 <= bytes.len() && bytes[i..i + 5].eq_ignore_ascii_case(b"nsec1") {
            let mut j = i + 5;
            while j < bytes.len() && bytes[j].is_ascii_alphanumeric() {
                j += 1;
            }
            if j - i >= 20 {
                out.push_str("[REDACTED_NSEC]");
                i = j;
                continue;
            }
        }
        if let Some(ch) = input[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn redact_kv_field(input: &str, key: &str) -> String {
    if !input.contains(key) {
        return input.to_string();
    }
    let mut result = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find(key) {
        let end_key = pos + key.len();
        result.push_str(&rest[..end_key]);
        rest = &rest[end_key..];

        // Ищем разделитель `":"` или `=`
        let trimmed = rest.trim_start_matches(['"', '\'', ' ']);
        let consumed_ws = rest.len() - trimmed.len();
        if trimmed.starts_with(':') || trimmed.starts_with('=') {
            result.push_str(&rest[..consumed_ws + 1]);
            rest = &trimmed[1..];
            let val_trimmed = rest.trim_start_matches(' ');
            let ws2 = rest.len() - val_trimmed.len();
            result.push_str(&rest[..ws2]);
            rest = val_trimmed;

            if let Some(after_quote) = rest.strip_prefix('"') {
                if let Some(close_q) = after_quote.find('"') {
                    result.push_str("\"[REDACTED]\"");
                    rest = &after_quote[close_q + 1..];
                    continue;
                }
            } else {
                let tok_end = rest
                    .find(|c: char| c.is_whitespace() || matches!(c, ',' | '}' | ']' | '&' | ';'))
                    .unwrap_or(rest.len());
                if tok_end > 0 {
                    result.push_str("[REDACTED]");
                    rest = &rest[tok_end..];
                    continue;
                }
            }
        }
    }
    result.push_str(rest);
    result
}

fn push_ring_entry(tag: String, level: String, message: String, ts_ms: u64) -> Option<String> {
    let safe_msg = scrub_sensitive_secrets(message.trim());
    if safe_msg.is_empty() {
        return None;
    }

    let Ok(mut buf) = ring_buffer().lock() else {
        return None;
    };

    // Удаляем записи старше 15 минут
    let cutoff = ts_ms.saturating_sub(RING_WINDOW_MS);
    while let Some(front) = buf.front() {
        if front.last_ts_ms < cutoff || buf.len() >= RING_MAX_ENTRIES {
            buf.pop_front();
        } else {
            break;
        }
    }

    // Дедупликация повторяющихся записей в пределах 5 секунд -> (xN)
    for existing in buf.iter_mut().rev().take(16) {
        if ts_ms.saturating_sub(existing.last_ts_ms) > DEDUP_WINDOW_MS {
            break;
        }
        if existing.tag == tag && existing.level == level && existing.message == safe_msg {
            existing.count = existing.count.saturating_add(1);
            existing.last_ts_ms = ts_ms;
            return None; // Схлопнуто в существующую строку
        }
    }

    buf.push_back(RingEntry {
        ts_ms,
        last_ts_ms: ts_ms,
        tag: tag.clone(),
        level: level.clone(),
        message: safe_msg.clone(),
        count: 1,
    });

    let json = serde_json::json!({
        "v": current_app_version(),
        "ts_ms": ts_ms,
        "tag": tag,
        "level": level,
        "msg": safe_msg,
    });
    serde_json::to_string(&json).ok()
}

/// Записывает событие из любого Rust-модуля (`[APP]`, `[UPDATER]`, `[RUST-CAPTURE]`, `[RUST-AUDIO]`)
/// в единый 15-минутный кольцевой буфер с 5-секундной дедупликацией и в сессионный JSONL.
pub fn log_rust_event(tag: &str, level: &str, message: &str) {
    let norm_tag = normalize_tag(tag);
    let norm_level = normalize_level(level);
    let ts_ms = unix_millis_now();
    let Some(jsonl_line) = push_ring_entry(norm_tag, norm_level, message.to_string(), ts_ms) else {
        return;
    };

    let file_name = session_file_name();
    if let Ok(_guard) = write_mutex().try_lock() {
        let cached_dir = diagnostics_dir_cache()
            .lock()
            .ok()
            .and_then(|g| g.clone());
        if let Some(primary_dir) = cached_dir {
            let _ = append_line_to_dir(&primary_dir, file_name, &jsonl_line);
        }
        if let Some(dev_dir) = resolve_dev_mirror_dir() {
            let _ = append_line_to_dir(&dev_dir, file_name, &jsonl_line);
        }
    }
}

/// Единоразовый лёгкий снимок окружения при старте приложения в `[APP]`.
/// Выполняется в фоновом потоке и НЕ инициализирует WASAPI/COM при старте окна.
pub fn log_startup_environment_once() {
    if STARTUP_SNAPSHOT_LOGGED.set(()).is_err() {
        return;
    }
    let hw = get_hardware_profile_light();
    let gpus = if hw.gpu_adapters.is_empty() {
        "none".to_string()
    } else {
        hw.gpu_adapters.join(" | ")
    };
    log_rust_event(
        "APP",
        "INFO",
        &format!(
            "Startup snapshot: Andromeda v{} | OS={} | CPU={} ({} cores) | RAM={}MB | GPU=[{}] | Audio=deferred_until_use",
            hw.app_version, hw.os_version, hw.cpu_model, hw.cpu_cores, hw.ram_total_mb, gpus
        ),
    );
}

/// Записывает панику Rust-бэкенда напрямую в Чёрный ящик v2 (`[APP]`).
pub fn append_rust_panic_event(location: &str, payload: &str) {
    let safe_loc = scrub_sensitive_secrets(location);
    let safe_msg = scrub_sensitive_secrets(payload);
    log_rust_event(
        "APP",
        "ERROR",
        &format!("RUST_PANIC at {safe_loc}: {safe_msg}"),
    );
}

pub fn append_black_box_log(
    app: &AppHandle,
    tag: String,
    level: String,
    message: String,
) -> Result<(), String> {
    let norm_tag = normalize_tag(&tag);
    let norm_level = normalize_level(&level);
    let ts_ms = unix_millis_now();
    let Some(jsonl_line) = push_ring_entry(norm_tag, norm_level, message, ts_ms) else {
        return Ok(());
    };

    let file_name = session_file_name();
    let _guard = write_mutex()
        .lock()
        .map_err(|_| "Diagnostics write lock poisoned".to_string())?;
    let primary_dir = resolve_primary_diagnostics_dir(app)?;
    ensure_version_sync_locked(app, &primary_dir);
    append_line_to_dir(&primary_dir, file_name, &jsonl_line)?;
    if let Some(dev_dir) = resolve_dev_mirror_dir() {
        if dev_dir != primary_dir {
            let _ = append_line_to_dir(&dev_dir, file_name, &jsonl_line);
        }
    }
    Ok(())
}

/// Возвращает хронологический отчёт Чёрного ящика v2 за последние 15 минут с очисткой секретов.
pub fn get_black_box_report() -> String {
    let hw = get_hardware_profile();
    let now_ms = unix_millis_now();
    let cutoff = now_ms.saturating_sub(RING_WINDOW_MS);

    let mut out = String::with_capacity(8192);
    out.push_str(&format!(
        "=== Andromeda Black Box v2 Report (v{}) ===\n",
        hw.app_version
    ));
    out.push_str(&format!("Generated (UTC): {}\n", format_utc_stamp(now_ms / 1_000)));
    out.push_str(&format!("OS: {}\n", hw.os_version));
    out.push_str(&format!(
        "CPU: {} ({} cores) | RAM: {} MB\n",
        hw.cpu_model, hw.cpu_cores, hw.ram_total_mb
    ));
    out.push_str(&format!(
        "GPU: {}\n",
        if hw.gpu_adapters.is_empty() {
            "N/A".to_string()
        } else {
            hw.gpu_adapters.join(" | ")
        }
    ));
    out.push_str(&format!(
        "Audio Outputs: {}\n",
        if hw.audio_outputs.is_empty() {
            "N/A".to_string()
        } else {
            hw.audio_outputs.join(", ")
        }
    ));
    out.push_str(&format!(
        "Audio Inputs: {}\n",
        if hw.audio_inputs.is_empty() {
            "N/A".to_string()
        } else {
            hw.audio_inputs.join(", ")
        }
    ));
    out.push_str("------------------------------------------------------------\n");

    if let Ok(buf) = ring_buffer().lock() {
        for entry in buf.iter() {
            if entry.last_ts_ms < cutoff {
                continue;
            }
            let ts = format_utc_hms_ms(entry.ts_ms);
            if entry.count > 1 {
                out.push_str(&format!(
                    "{} [{}] [{}] {} (x{})\n",
                    ts, entry.tag, entry.level, entry.message, entry.count
                ));
            } else {
                out.push_str(&format!(
                    "{} [{}] [{}] {}\n",
                    ts, entry.tag, entry.level, entry.message
                ));
            }
        }
    }

    scrub_sensitive_secrets(&out)
}

fn purge_files_with_extension(dir: &Path, ext: &str) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() && path.extension().and_then(|e| e.to_str()) == Some(ext) {
            let _ = fs::remove_file(&path);
        }
    }
}

fn sync_dir_version_marker(dir: &Path, expected_version: &str) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let marker_path = dir.join(VERSION_MARKER_FILE);
    let stored = fs::read_to_string(&marker_path)
        .ok()
        .map(|s| s.trim().to_string());
    if stored.as_deref() == Some(expected_version) {
        return false;
    }

    purge_files_with_extension(dir, "jsonl");
    if crate::storage::atomic_write_bytes(&marker_path, expected_version.as_bytes()).is_err() {
        let _ = fs::write(&marker_path, expected_version.as_bytes());
    }
    true
}

fn ensure_version_sync_locked(app: &AppHandle, primary_dir: &Path) {
    if VERSION_SYNC_DONE.get().is_some() {
        return;
    }
    let current_ver = current_app_version();

    let primary_purged = sync_dir_version_marker(primary_dir, current_ver);
    if primary_purged {
        if let Ok(cfg_dir) = crate::storage::resolve_persistent_dir(app) {
            let crash_path = cfg_dir.join("crash.log");
            if crash_path.is_file() {
                let _ = fs::remove_file(&crash_path);
            }
        }
    }

    if let Some(dev_dir) = resolve_dev_mirror_dir() {
        if dev_dir != primary_dir {
            let _ = sync_dir_version_marker(&dev_dir, current_ver);
        }
    }

    let _ = VERSION_SYNC_DONE.set(());
}

pub fn update_diagnostics_dir_cache(app: &AppHandle) {
    if let Ok(dir) = resolve_primary_diagnostics_dir(app) {
        if let Ok(_guard) = write_mutex().lock() {
            ensure_version_sync_locked(app, &dir);
        }
        if let Ok(mut guard) = diagnostics_dir_cache().lock() {
            *guard = Some(dir);
        }
    }
    let _ = std::thread::Builder::new()
        .name("andromeda-startup-diag".to_string())
        .spawn(|| {
            std::thread::sleep(std::time::Duration::from_millis(900));
            log_startup_environment_once();
        });
}

#[cfg(windows)]
mod win_hw {
    use std::ffi::c_void;
    use windows::Win32::Media::Audio::{
        eCapture, eRender, IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
    };
    use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED, STGM_READ,
    };
    use windows::Win32::Foundation::PROPERTYKEY;

    // PKEY_Device_FriendlyName: {a45c254e-df1c-4efd-8020-67d146a850e0}, 14
    const PKEY_DEVICE_FRIENDLY_NAME: PROPERTYKEY = PROPERTYKEY {
        fmtid: windows::core::GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0),
        pid: 14,
    };

    #[repr(C)]
    struct MemoryStatusEx {
        dw_length: u32,
        dw_memory_load: u32,
        ull_total_phys: u64,
        ull_avail_phys: u64,
        ull_total_page_file: u64,
        ull_avail_page_file: u64,
        ull_total_virtual: u64,
        ull_avail_virtual: u64,
        ull_avail_extended_virtual: u64,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalMemoryStatusEx(lpbuffer: *mut MemoryStatusEx) -> i32;
    }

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

    const HKEY_LOCAL_MACHINE: isize = -2147483646; // 0x80000002
    const RRF_RT_REG_SZ: u32 = 0x0000_0002;

    fn read_hklm_string(subkey: &str, value_name: &str) -> Option<String> {
        let mut sub_w: Vec<u16> = subkey.encode_utf16().collect();
        sub_w.push(0);
        let mut val_w: Vec<u16> = value_name.encode_utf16().collect();
        val_w.push(0);

        let mut buf = [0u16; 256];
        let mut cb_data = (buf.len() * std::mem::size_of::<u16>()) as u32;

        let status = unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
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
        let text = String::from_utf16_lossy(&buf[..nul_pos])
            .trim()
            .to_string();
        if text.is_empty() {
            None
        } else {
            Some(text)
        }
    }

    pub fn query_ram_total_mb() -> u64 {
        let mut status: MemoryStatusEx = unsafe { std::mem::zeroed() };
        status.dw_length = std::mem::size_of::<MemoryStatusEx>() as u32;
        let ok = unsafe { GlobalMemoryStatusEx(&mut status) != 0 };
        if ok {
            status.ull_total_phys / (1024 * 1024)
        } else {
            0
        }
    }

    pub fn query_cpu_model() -> String {
        read_hklm_string(
            r"HARDWARE\DESCRIPTION\System\CentralProcessor\0",
            "ProcessorNameString",
        )
        .or_else(|| std::env::var("PROCESSOR_IDENTIFIER").ok())
        .unwrap_or_else(|| "Unknown CPU".to_string())
    }

    pub fn query_os_version() -> String {
        let mut product = read_hklm_string(
            r"SOFTWARE\Microsoft\Windows NT\CurrentVersion",
            "ProductName",
        )
        .unwrap_or_else(|| "Windows".to_string());
        let display_ver = read_hklm_string(
            r"SOFTWARE\Microsoft\Windows NT\CurrentVersion",
            "DisplayVersion",
        );
        let build = read_hklm_string(
            r"SOFTWARE\Microsoft\Windows NT\CurrentVersion",
            "CurrentBuildNumber",
        );

        if let Some(ref b) = build {
            if b.parse::<u32>().unwrap_or(0) >= 22_000 && product.contains("Windows 10") {
                product = product.replacen("Windows 10", "Windows 11", 1);
            }
        }

        let mut parts = vec![product];
        if let Some(dv) = display_ver {
            parts.push(dv);
        }
        if let Some(b) = build {
            parts.push(format!("Build {b}"));
        }
        parts.join(" ")
    }

    pub fn query_gpu_adapters() -> Vec<String> {
        use windows_sys::Win32::Graphics::Gdi::{EnumDisplayDevicesW, DISPLAY_DEVICEW};

        let mut adapters: Vec<String> = Vec::new();
        for idx in 0..16u32 {
            let mut dev: DISPLAY_DEVICEW = unsafe { std::mem::zeroed() };
            dev.cb = std::mem::size_of::<DISPLAY_DEVICEW>() as u32;
            let ok = unsafe { EnumDisplayDevicesW(std::ptr::null(), idx, &mut dev, 0) != 0 };
            if !ok {
                break;
            }
            let nul_pos = dev
                .DeviceString
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(dev.DeviceString.len());
            let name = String::from_utf16_lossy(&dev.DeviceString[..nul_pos])
                .trim()
                .to_string();
            if !name.is_empty() && !adapters.contains(&name) {
                adapters.push(name);
            }
        }
        adapters
    }

    pub fn query_active_audio_devices() -> (Vec<String>, Vec<String>) {
        let co_ok = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
        let mut outputs = Vec::new();
        let mut inputs = Vec::new();

        if let Ok(enumerator) =
            unsafe { CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL) }
        {
            for (flow, target) in [(eRender, &mut outputs), (eCapture, &mut inputs)] {
                if let Ok(collection) =
                    unsafe { enumerator.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE) }
                {
                    let count = unsafe { collection.GetCount() }.unwrap_or(0);
                    for idx in 0..count.min(12) {
                        let Ok(device) = (unsafe { collection.Item(idx) }) else {
                            continue;
                        };
                        let Ok(store) = (unsafe { device.OpenPropertyStore(STGM_READ) }) else {
                            continue;
                        };
                        if let Ok(pv) = unsafe { store.GetValue(&PKEY_DEVICE_FRIENDLY_NAME) } {
                            if let Ok(pwstr) = unsafe { PropVariantToStringAlloc(&pv) } {
                                if !pwstr.is_null() {
                                    let name = unsafe { pwstr.to_string() }.unwrap_or_default();
                                    unsafe { CoTaskMemFree(Some(pwstr.0 as *const c_void)) };
                                    let trimmed = name.trim().to_string();
                                    if !trimmed.is_empty() && !target.contains(&trimmed) {
                                        target.push(trimmed);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        if co_ok {
            unsafe { CoUninitialize() };
        }
        (outputs, inputs)
    }
}

/// Лёгкий кэшированный профиль железа (ОС, CPU, ОЗУ, GPU) без инициализации WASAPI/COM.
pub fn get_hardware_profile_light() -> HardwareProfileInfo {
    STATIC_HW_CACHE
        .get_or_init(|| {
            let cpu_cores = std::thread::available_parallelism()
                .map(|n| n.get() as u32)
                .unwrap_or(0);

            #[cfg(windows)]
            {
                HardwareProfileInfo {
                    os: "windows".to_string(),
                    os_version: win_hw::query_os_version(),
                    cpu_model: win_hw::query_cpu_model(),
                    cpu_cores,
                    ram_total_mb: win_hw::query_ram_total_mb(),
                    gpu_adapters: win_hw::query_gpu_adapters(),
                    audio_outputs: Vec::new(),
                    audio_inputs: Vec::new(),
                    app_version: env!("CARGO_PKG_VERSION").to_string(),
                }
            }

            #[cfg(not(windows))]
            {
                HardwareProfileInfo {
                    os: std::env::consts::OS.to_string(),
                    os_version: std::env::consts::ARCH.to_string(),
                    cpu_model: "unknown".to_string(),
                    cpu_cores,
                    ram_total_mb: 0,
                    gpu_adapters: Vec::new(),
                    audio_outputs: Vec::new(),
                    audio_inputs: Vec::new(),
                    app_version: env!("CARGO_PKG_VERSION").to_string(),
                }
            }
        })
        .clone()
}

pub fn get_os_version_fast() -> String {
    get_hardware_profile_light().os_version
}

/// Полный профиль железа (включая активные WASAPI-аудиоустройства).
/// Вызывается строго лениво в фоновом потоке при экспорте отчёта Чёрного ящика,
/// никогда не блокирует старт окна и экран входа.
pub fn get_hardware_profile() -> HardwareProfileInfo {
    let mut profile = get_hardware_profile_light();
    #[cfg(windows)]
    {
        let (audio_outputs, audio_inputs) = win_hw::query_active_audio_devices();
        profile.audio_outputs = audio_outputs;
        profile.audio_inputs = audio_inputs;
    }
    profile
}

fn resolve_primary_diagnostics_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_log_dir()
        .ok()
        .or_else(|| app.path().app_data_dir().ok())
        .or_else(|| app.path().app_config_dir().ok())
        .or_else(|| {
            std::env::var_os("LOCALAPPDATA")
                .map(|p| PathBuf::from(p).join("Andromeda").join("logs"))
        })
        .ok_or_else(|| "Unable to resolve diagnostics log directory".to_string())?;
    let dir = base.join("diagnostics");
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create diagnostics dir: {e}"))?;
    Ok(dir)
}

#[cfg(windows)]
fn resolve_dev_mirror_dir() -> Option<PathBuf> {
    let dir = PathBuf::from(DEV_DIAGNOSTICS_DIR);
    if dir.exists() {
        return Some(dir);
    }
    if Path::new(DEV_REPO_MARKER).exists() && fs::create_dir_all(&dir).is_ok() {
        return Some(dir);
    }
    None
}

#[cfg(not(windows))]
fn resolve_dev_mirror_dir() -> Option<PathBuf> {
    None
}

fn prune_diagnostics_dir(dir: &Path, keep_file_name: &str) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };

    let mut files: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let is_session_log = path
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.starts_with("session-"))
            .unwrap_or(false);
        if !is_session_log {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                let modified = meta.modified().unwrap_or(UNIX_EPOCH);
                files.push((path, meta.len(), modified));
            }
        }
    }

    files.sort_by_key(|(_, _, modified)| *modified);

    let mut total_bytes: u64 = files.iter().map(|(_, sz, _)| *sz).sum();
    let mut remaining_count = files.len();

    for (path, size, _) in files {
        let is_current = path
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n == keep_file_name)
            .unwrap_or(false);
        if is_current {
            continue;
        }
        if remaining_count > MAX_SESSION_FILES || total_bytes > MAX_TOTAL_DIAGNOSTICS_BYTES {
            if fs::remove_file(&path).is_ok() {
                remaining_count = remaining_count.saturating_sub(1);
                total_bytes = total_bytes.saturating_sub(size);
            }
        } else {
            break;
        }
    }
}

fn append_line_to_dir(dir: &Path, file_name: &str, line: &str) -> Result<(), String> {
    let path = dir.join(file_name);
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("Failed to open diagnostic log: {e}"))?;
    writeln!(file, "{line}").map_err(|e| format!("Failed to write diagnostic line: {e}"))?;
    prune_diagnostics_dir(dir, file_name);
    Ok(())
}

pub fn append_diagnostic_event(app: &AppHandle, entry: serde_json::Value) -> Result<(), String> {
    let raw_line =
        serde_json::to_string(&entry).map_err(|e| format!("Failed to serialize log entry: {e}"))?;
    let safe_line = scrub_sensitive_secrets(&raw_line);
    let file_name = session_file_name();

    let _guard = write_mutex()
        .lock()
        .map_err(|_| "Diagnostics write lock poisoned".to_string())?;

    let primary_dir = resolve_primary_diagnostics_dir(app)?;
    ensure_version_sync_locked(app, &primary_dir);
    append_line_to_dir(&primary_dir, file_name, &safe_line)?;

    if let Some(dev_dir) = resolve_dev_mirror_dir() {
        if dev_dir != primary_dir {
            let _ = append_line_to_dir(&dev_dir, file_name, &safe_line);
        }
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// Минимальный стандартный ZIP-архиватор (PKZIP Store + CRC-32, без внешних крейтов)
// ---------------------------------------------------------------------------

fn crc32_ieee(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

fn build_standard_zip(files: &[(String, Vec<u8>)]) -> Vec<u8> {
    let mut archive: Vec<u8> = Vec::new();
    let mut central_dir: Vec<u8> = Vec::new();

    for (name, data) in files {
        let name_bytes = name.as_bytes();
        let crc = crc32_ieee(data);
        let size = data.len() as u32;
        let local_offset = archive.len() as u32;

        archive.extend_from_slice(&0x0403_4B50u32.to_le_bytes());
        archive.extend_from_slice(&20u16.to_le_bytes());
        archive.extend_from_slice(&0x0800u16.to_le_bytes());
        archive.extend_from_slice(&0u16.to_le_bytes());
        archive.extend_from_slice(&0u16.to_le_bytes());
        archive.extend_from_slice(&0u16.to_le_bytes());
        archive.extend_from_slice(&crc.to_le_bytes());
        archive.extend_from_slice(&size.to_le_bytes());
        archive.extend_from_slice(&size.to_le_bytes());
        archive.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        archive.extend_from_slice(&0u16.to_le_bytes());
        archive.extend_from_slice(name_bytes);
        archive.extend_from_slice(data);

        central_dir.extend_from_slice(&0x0201_4B50u32.to_le_bytes());
        central_dir.extend_from_slice(&20u16.to_le_bytes());
        central_dir.extend_from_slice(&20u16.to_le_bytes());
        central_dir.extend_from_slice(&0x0800u16.to_le_bytes());
        central_dir.extend_from_slice(&0u16.to_le_bytes());
        central_dir.extend_from_slice(&0u16.to_le_bytes());
        central_dir.extend_from_slice(&0u16.to_le_bytes());
        central_dir.extend_from_slice(&crc.to_le_bytes());
        central_dir.extend_from_slice(&size.to_le_bytes());
        central_dir.extend_from_slice(&size.to_le_bytes());
        central_dir.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        central_dir.extend_from_slice(&0u16.to_le_bytes());
        central_dir.extend_from_slice(&0u16.to_le_bytes());
        central_dir.extend_from_slice(&0u16.to_le_bytes());
        central_dir.extend_from_slice(&0u16.to_le_bytes());
        central_dir.extend_from_slice(&0u32.to_le_bytes());
        central_dir.extend_from_slice(&local_offset.to_le_bytes());
        central_dir.extend_from_slice(name_bytes);
    }

    let cd_offset = archive.len() as u32;
    let cd_size = central_dir.len() as u32;
    let count = files.len() as u16;
    archive.extend_from_slice(&central_dir);

    archive.extend_from_slice(&0x0605_4B50u32.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&count.to_le_bytes());
    archive.extend_from_slice(&count.to_le_bytes());
    archive.extend_from_slice(&cd_size.to_le_bytes());
    archive.extend_from_slice(&cd_offset.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());

    archive
}

fn sanitize_zip_label(raw: Option<String>) -> String {
    let fallback = "windows".to_string();
    let Some(s) = raw else {
        return fallback;
    };
    let clean: String = s
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(20)
        .collect();
    if clean.is_empty() {
        fallback
    } else {
        clean
    }
}

fn resolve_export_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .desktop_dir()
        .ok()
        .or_else(|| {
            std::env::var_os("USERPROFILE").map(|home| PathBuf::from(home).join("Desktop"))
        })
        .ok_or_else(|| "Не удалось определить папку Рабочего стола".to_string())
}

fn filter_jsonl_bytes_by_version(raw: &[u8], expected_version: &str) -> Vec<u8> {
    let text = String::from_utf8_lossy(raw);
    let mut filtered = String::with_capacity(text.len());
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let matches_version = serde_json::from_str::<serde_json::Value>(trimmed)
            .ok()
            .and_then(|val| {
                val.get("v")
                    .and_then(|v| v.as_str())
                    .map(|ver| ver == expected_version)
            })
            .unwrap_or(false);
        if matches_version {
            let safe = scrub_sensitive_secrets(trimmed);
            filtered.push_str(&safe);
            filtered.push('\n');
        }
    }
    filtered.into_bytes()
}

fn filter_crash_log_by_version(raw: &[u8], expected_version: &str) -> Vec<u8> {
    let tag = format!("[v:{expected_version}]");
    let text = String::from_utf8_lossy(raw);
    let mut filtered = String::new();
    for line in text.lines() {
        if line.contains(&tag) {
            filtered.push_str(&scrub_sensitive_secrets(line));
            filtered.push('\n');
        }
    }
    filtered.into_bytes()
}

fn collect_jsonl_from_dir(
    dir: &Path,
    expected_version: &str,
    entries: &mut Vec<(String, Vec<u8>)>,
) {
    if let Ok(read_dir) = fs::read_dir(dir) {
        for item in read_dir.flatten() {
            let path = item.path();
            let is_jsonl = path.extension().and_then(|e| e.to_str()) == Some("jsonl");
            if !is_jsonl {
                continue;
            }
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                if entries.iter().any(|(existing, _)| existing == name) {
                    continue;
                }
                if let Ok(bytes) = fs::read(&path) {
                    let filtered = filter_jsonl_bytes_by_version(&bytes, expected_version);
                    if !filtered.is_empty() {
                        entries.push((name.to_string(), filtered));
                    }
                }
            }
        }
    }
}

fn reveal_file_in_explorer(path: &Path) {
    #[cfg(windows)]
    {
        let select_arg = format!("/select,{}", path.display());
        if let Err(err) = std::process::Command::new("explorer.exe")
            .arg(select_arg)
            .spawn()
        {
            crate::storage::append_crash_log(&format!(
                "Explorer reveal warning for BlackBox export: {err}"
            ));
        }
    }
    #[cfg(not(windows))]
    {
        let _ = path;
    }
}

/// Сохраняет текстовый отчёт Чёрного ящика v2 (.txt, UTF-8 без BOM) на Рабочий стол.
pub fn export_black_box_txt(
    app: &AppHandle,
    frontend_report: Option<String>,
) -> Result<String, String> {
    let report = match frontend_report {
        Some(text) if !text.trim().is_empty() => scrub_sensitive_secrets(&text),
        _ => get_black_box_report(),
    };

    let export_dir = resolve_export_dir(app)?;
    fs::create_dir_all(&export_dir)
        .map_err(|e| format!("Не удалось открыть папку экспорта: {e}"))?;

    let stamp = format_utc_stamp(unix_seconds_now());
    let file_name = format!("Andromeda-BlackBox-v{}-{stamp}.txt", current_app_version());
    let file_path = export_dir.join(&file_name);

    fs::write(&file_path, report.as_bytes())
        .map_err(|e| format!("Не удалось сохранить отчёт чёрного ящика (.txt): {e}"))?;

    reveal_file_in_explorer(&file_path);
    Ok(file_path.display().to_string())
}

pub fn export_black_box_zip(
    app: &AppHandle,
    label: Option<String>,
    frontend_report: Option<String>,
) -> Result<String, String> {
    let primary_dir = resolve_primary_diagnostics_dir(app)?;
    let expected_version = current_app_version();
    let mut entries: Vec<(String, Vec<u8>)> = Vec::new();

    let report_txt = match frontend_report {
        Some(text) if !text.trim().is_empty() => scrub_sensitive_secrets(&text),
        _ => get_black_box_report(),
    };
    entries.push(("blackbox-report.txt".to_string(), report_txt.into_bytes()));

    {
        let _guard = write_mutex()
            .lock()
            .map_err(|_| "Diagnostics write lock poisoned".to_string())?;

        ensure_version_sync_locked(app, &primary_dir);
        collect_jsonl_from_dir(&primary_dir, expected_version, &mut entries);

        if entries.len() <= 1 {
            if let Some(dev_dir) = resolve_dev_mirror_dir() {
                collect_jsonl_from_dir(&dev_dir, expected_version, &mut entries);
            }
        }
    }

    if let Ok(cfg_dir) = crate::storage::resolve_persistent_dir(app) {
        let crash_path = cfg_dir.join("crash.log");
        if crash_path.exists() {
            if let Ok(bytes) = fs::read(&crash_path) {
                let filtered_crash = filter_crash_log_by_version(&bytes, expected_version);
                if !filtered_crash.is_empty() {
                    entries.push(("crash.log".to_string(), filtered_crash));
                }
            }
        }
    }

    entries.sort_by(|(a, _), (b, _)| a.cmp(b));

    let zip_bytes = build_standard_zip(&entries);
    let export_dir = resolve_export_dir(app)?;
    fs::create_dir_all(&export_dir)
        .map_err(|e| format!("Не удалось открыть папку экспорта: {e}"))?;

    let safe_label = sanitize_zip_label(label);
    let stamp = format_utc_stamp(unix_seconds_now());
    let zip_name = format!("Andromeda-BlackBox-{safe_label}-{stamp}.zip");
    let zip_path = export_dir.join(&zip_name);

    fs::write(&zip_path, &zip_bytes)
        .map_err(|e| format!("Не удалось записать архив чёрного ящика: {e}"))?;

    reveal_file_in_explorer(&zip_path);
    Ok(zip_path.display().to_string())
}
