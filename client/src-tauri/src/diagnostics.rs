use serde::Serialize;
use std::{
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
    pub app_version: String,
}

const MAX_SESSION_FILES: usize = 5;
const MAX_TOTAL_DIAGNOSTICS_BYTES: u64 = 15 * 1024 * 1024;
const VERSION_MARKER_FILE: &str = "last_logged_version.txt";
#[cfg(windows)]
const DEV_DIAGNOSTICS_DIR: &str = r"d:\sparta\diagnostics";
#[cfg(windows)]
const DEV_REPO_MARKER: &str = r"d:\sparta\AGENTS.md";

static SESSION_FILENAME: OnceLock<String> = OnceLock::new();
static WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static DIAGNOSTICS_DIR_CACHE: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
static VERSION_SYNC_DONE: OnceLock<()> = OnceLock::new();

fn current_app_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

fn write_mutex() -> &'static Mutex<()> {
    WRITE_LOCK.get_or_init(|| Mutex::new(()))
}

fn diagnostics_dir_cache() -> &'static Mutex<Option<PathBuf>> {
    DIAGNOSTICS_DIR_CACHE.get_or_init(|| Mutex::new(None))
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

/// Сверяет версию текущей сборки с `last_logged_version.txt` в папке логов.
/// - Совпадают -> ничего не удаляет (сохраняет историю при обычных перезапусках).
/// - Не совпадают (обновление/откат/первый запуск) -> полностью очищает старые `.jsonl`
///   и обновляет маркер текущей версии. Возвращает `true`, если была выполнена очистка.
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
        #[cfg(target_os = "android")]
        {
            let mut extra_dirs: Vec<PathBuf> = Vec::new();
            if let Ok(data_dir) = app.path().app_data_dir() {
                extra_dirs.push(data_dir.join("files").join("diagnostics"));
                extra_dirs.push(data_dir.join("diagnostics"));
            }
            if let Ok(log_dir) = app.path().app_log_dir() {
                extra_dirs.push(log_dir.join("diagnostics"));
            }
            if let Ok(cache_dir) = app.path().app_cache_dir() {
                let cache_diag = cache_dir.join("diagnostics");
                purge_files_with_extension(&cache_diag, "zip");
                extra_dirs.push(cache_diag);
            }
            for candidate in extra_dirs {
                if candidate != primary_dir && candidate.is_dir() {
                    purge_files_with_extension(&candidate, "jsonl");
                }
            }
        }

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
}

/// Записывает панику Rust-бэкенда напрямую в текущий `session-*.jsonl` «чёрного ящика».
pub fn append_rust_panic_event(location: &str, payload: &str) {
    let safe_loc = scrub_sensitive_nsec(location);
    let safe_msg = scrub_sensitive_nsec(payload);
    let entry = serde_json::json!({
        "type": "RUST_PANIC",
        "ANOMALY": true,
        "ts_unix": unix_seconds_now(),
        "v": env!("CARGO_PKG_VERSION"),
        "os": std::env::consts::OS,
        "location": safe_loc,
        "message": safe_msg,
    });
    let Ok(line) = serde_json::to_string(&entry) else {
        return;
    };
    let file_name = session_file_name();

    if let Ok(_guard) = write_mutex().try_lock() {
        let cached_dir = diagnostics_dir_cache()
            .lock()
            .ok()
            .and_then(|g| g.clone());
        if let Some(primary_dir) = cached_dir {
            let _ = append_line_to_dir(&primary_dir, file_name, &line);
        }
        if let Some(dev_dir) = resolve_dev_mirror_dir() {
            let _ = append_line_to_dir(&dev_dir, file_name, &line);
        }
    }
}

fn unix_seconds_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
}

/// Преобразует UNIX-время (UTC) в компактную строку YYYYMMDD-HHMMSS без внешних крейтов.
fn format_utc_stamp(unix_secs: u64) -> String {
    let days = (unix_secs / 86_400) as i64;
    let secs_of_day = unix_secs % 86_400;
    let hh = secs_of_day / 3_600;
    let mm = (secs_of_day % 3_600) / 60;
    let ss = secs_of_day % 60;

    // Алгоритм Ховарда Хиннанта (civil_from_days)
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

fn session_file_name() -> &'static str {
    SESSION_FILENAME.get_or_init(|| {
        let stamp = format_utc_stamp(unix_seconds_now());
        let pid = std::process::id();
        format!("session-{stamp}-{pid}.jsonl")
    })
}

#[cfg(all(windows, not(target_os = "android")))]
mod win_hw {
    use std::ffi::c_void;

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

        // Windows 11 сохраняет "Windows 10" в ProductName реестра при сборке >= 22000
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
}

pub fn get_hardware_profile() -> HardwareProfileInfo {
    let cpu_cores = std::thread::available_parallelism()
        .map(|n| n.get() as u32)
        .unwrap_or(0);

    #[cfg(all(windows, not(target_os = "android")))]
    {
        HardwareProfileInfo {
            os: "windows".to_string(),
            os_version: win_hw::query_os_version(),
            cpu_model: win_hw::query_cpu_model(),
            cpu_cores,
            ram_total_mb: win_hw::query_ram_total_mb(),
            gpu_adapters: win_hw::query_gpu_adapters(),
            app_version: env!("CARGO_PKG_VERSION").to_string(),
        }
    }

    #[cfg(not(all(windows, not(target_os = "android"))))]
    {
        HardwareProfileInfo {
            os: std::env::consts::OS.to_string(),
            os_version: std::env::consts::ARCH.to_string(),
            cpu_model: "unknown".to_string(),
            cpu_cores,
            ram_total_mb: 0,
            gpu_adapters: Vec::new(),
            app_version: env!("CARGO_PKG_VERSION").to_string(),
        }
    }
}

#[cfg(target_os = "android")]
fn resolve_android_files_diagnostics_dir(app: &AppHandle) -> Option<PathBuf> {
    let data_dir = app
        .path()
        .app_data_dir()
        .ok()
        .or_else(|| app.path().app_config_dir().ok())?;
    let files_dir = if data_dir.file_name().and_then(|n| n.to_str()) == Some("files") {
        data_dir
    } else {
        data_dir.join("files")
    };
    let dir = files_dir.join("diagnostics");
    if fs::create_dir_all(&dir).is_ok() {
        Some(dir)
    } else {
        None
    }
}

fn resolve_primary_diagnostics_dir(app: &AppHandle) -> Result<PathBuf, String> {
    #[cfg(target_os = "android")]
    {
        if let Some(dir) = resolve_android_files_diagnostics_dir(app) {
            return Ok(dir);
        }
    }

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

fn scrub_sensitive_nsec(input: &str) -> String {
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
            if j - i >= 25 {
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

fn prune_diagnostics_dir(dir: &Path, keep_file_name: &str) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };

    // Ротируем только сессионные логи WebView/Rust (`session-*.jsonl`), не затрагивая
    // нативные Android-логи (`android-native-*.jsonl`), у которых своя независимая ротация 5 × 15 МБ.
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

    // Старые файлы сначала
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
    let safe_line = scrub_sensitive_nsec(&raw_line);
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

        // Local File Header (PK\x03\x04)
        archive.extend_from_slice(&0x0403_4B50u32.to_le_bytes());
        archive.extend_from_slice(&20u16.to_le_bytes()); // version needed: 2.0
        archive.extend_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 filename flag
        archive.extend_from_slice(&0u16.to_le_bytes()); // compression: 0 (store)
        archive.extend_from_slice(&0u16.to_le_bytes()); // mod time
        archive.extend_from_slice(&0u16.to_le_bytes()); // mod date
        archive.extend_from_slice(&crc.to_le_bytes());
        archive.extend_from_slice(&size.to_le_bytes());
        archive.extend_from_slice(&size.to_le_bytes());
        archive.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        archive.extend_from_slice(&0u16.to_le_bytes()); // extra len
        archive.extend_from_slice(name_bytes);
        archive.extend_from_slice(data);

        // Central Directory Header (PK\x01\x02)
        central_dir.extend_from_slice(&0x0201_4B50u32.to_le_bytes());
        central_dir.extend_from_slice(&20u16.to_le_bytes()); // version made by
        central_dir.extend_from_slice(&20u16.to_le_bytes()); // version needed
        central_dir.extend_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 flag
        central_dir.extend_from_slice(&0u16.to_le_bytes()); // store
        central_dir.extend_from_slice(&0u16.to_le_bytes());
        central_dir.extend_from_slice(&0u16.to_le_bytes());
        central_dir.extend_from_slice(&crc.to_le_bytes());
        central_dir.extend_from_slice(&size.to_le_bytes());
        central_dir.extend_from_slice(&size.to_le_bytes());
        central_dir.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        central_dir.extend_from_slice(&0u16.to_le_bytes()); // extra len
        central_dir.extend_from_slice(&0u16.to_le_bytes()); // comment len
        central_dir.extend_from_slice(&0u16.to_le_bytes()); // disk start
        central_dir.extend_from_slice(&0u16.to_le_bytes()); // internal attrs
        central_dir.extend_from_slice(&0u32.to_le_bytes()); // external attrs
        central_dir.extend_from_slice(&local_offset.to_le_bytes());
        central_dir.extend_from_slice(name_bytes);
    }

    let cd_offset = archive.len() as u32;
    let cd_size = central_dir.len() as u32;
    let count = files.len() as u16;
    archive.extend_from_slice(&central_dir);

    // End of Central Directory (PK\x05\x06)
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
    let fallback = std::env::consts::OS.to_string();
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
    #[cfg(target_os = "android")]
    {
        let dir = app
            .path()
            .app_cache_dir()
            .ok()
            .or_else(|| app.path().app_data_dir().ok())
            .ok_or_else(|| "Не удалось определить папку кэша Android".to_string())?
            .join("diagnostics");
        fs::create_dir_all(&dir)
            .map_err(|e| format!("Не удалось создать папку экспорта Android: {e}"))?;
        Ok(dir)
    }

    #[cfg(not(target_os = "android"))]
    {
        app.path()
            .desktop_dir()
            .ok()
            .or_else(|| {
                std::env::var_os("USERPROFILE").map(|home| PathBuf::from(home).join("Desktop"))
            })
            .ok_or_else(|| "Не удалось определить папку Рабочего стола".to_string())
    }
}

/// Фильтрует строки JSONL строго по тегу текущей версии (`"v": "<expected_version>"`),
/// сохраняя скраббинг секретов `nsec`.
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
            let safe = scrub_sensitive_nsec(trimmed);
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
            filtered.push_str(&scrub_sensitive_nsec(line));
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

#[cfg(target_os = "android")]
fn prune_old_exported_zips(export_dir: &Path, keep_zip_name: &str) {
    const MAX_EXPORTED_ZIPS: usize = 3;
    let Ok(entries) = fs::read_dir(export_dir) else {
        return;
    };
    let mut zips: Vec<(PathBuf, SystemTime)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("zip") {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                zips.push((path, meta.modified().unwrap_or(UNIX_EPOCH)));
            }
        }
    }
    zips.sort_by_key(|(_, modified)| *modified);
    let mut remaining = zips.len();
    for (path, _) in zips {
        let is_current = path
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n == keep_zip_name)
            .unwrap_or(false);
        if is_current {
            continue;
        }
        if remaining > MAX_EXPORTED_ZIPS {
            if fs::remove_file(&path).is_ok() {
                remaining = remaining.saturating_sub(1);
            }
        } else {
            break;
        }
    }
}

pub fn export_black_box_zip(app: &AppHandle, label: Option<String>) -> Result<String, String> {
    let primary_dir = resolve_primary_diagnostics_dir(app)?;
    let expected_version = current_app_version();
    let mut entries: Vec<(String, Vec<u8>)> = Vec::new();

    {
        let _guard = write_mutex()
            .lock()
            .map_err(|_| "Diagnostics write lock poisoned".to_string())?;

        ensure_version_sync_locked(app, &primary_dir);
        collect_jsonl_from_dir(&primary_dir, expected_version, &mut entries);

        // На Android дополнительно проверяем все возможные директории (filesDir/diagnostics,
        // app_data_dir/diagnostics, app_log_dir/diagnostics, app_cache_dir/diagnostics),
        // чтобы нативные Kotlin-логи и логи WebView текущей версии гарантированно попадали в архив.
        #[cfg(target_os = "android")]
        {
            let mut extra_dirs: Vec<PathBuf> = Vec::new();
            if let Ok(data_dir) = app.path().app_data_dir() {
                extra_dirs.push(data_dir.join("files").join("diagnostics"));
                extra_dirs.push(data_dir.join("diagnostics"));
            }
            if let Ok(log_dir) = app.path().app_log_dir() {
                extra_dirs.push(log_dir.join("diagnostics"));
            }
            if let Ok(cache_dir) = app.path().app_cache_dir() {
                extra_dirs.push(cache_dir.join("diagnostics"));
            }
            for candidate in extra_dirs {
                if candidate != primary_dir && candidate.is_dir() {
                    collect_jsonl_from_dir(&candidate, expected_version, &mut entries);
                }
            }
        }

        if entries.is_empty() {
            if let Some(dev_dir) = resolve_dev_mirror_dir() {
                collect_jsonl_from_dir(&dev_dir, expected_version, &mut entries);
            }
        }
    }

    // Прикладываем crash.log только с записями текущей версии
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

    // Если логов ещё не было, прикладываем свежий паспорт железа
    if entries.is_empty() {
        let hw = get_hardware_profile();
        if let Ok(json) = serde_json::to_vec_pretty(&hw) {
            entries.push(("hardware_profile.json".to_string(), json));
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

    #[cfg(target_os = "android")]
    prune_old_exported_zips(&export_dir, &zip_name);

    #[cfg(windows)]
    {
        let select_arg = format!("/select,{}", zip_path.display());
        if let Err(err) = std::process::Command::new("explorer.exe")
            .arg(select_arg)
            .spawn()
        {
            crate::storage::append_crash_log(&format!(
                "Explorer reveal warning for BlackBox zip: {err}"
            ));
        }
    }

    Ok(zip_path.display().to_string())
}
