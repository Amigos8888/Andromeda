use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicIsize, Ordering},
        Mutex, OnceLock,
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};

static CRASH_LOG_DIR: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
static CONFIG_IO_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static HISTORY_IO_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
// Предварительно открытый Win32 HANDLE для crash.log — позволяет писать из panic-хука и SEH
// полностью без мьютексов и аллокаций (Audit 1.2).
static CRASH_LOG_WIN32_HANDLE: AtomicIsize = AtomicIsize::new(0);

const MAX_CRASH_LOG_BYTES: u64 = 512 * 1024;
const CRASH_LOG_KEEP_TAIL_BYTES: usize = 256 * 1024;
const DPAPI_PREFIX: &str = "dpapi:v1:";
const DPAPI_ENTROPY: &[u8] = b"andromeda-sparta-dpapi-v1";

fn crash_dir_cell() -> &'static Mutex<Option<PathBuf>> {
    CRASH_LOG_DIR.get_or_init(|| Mutex::new(None))
}

fn config_io_mutex() -> &'static Mutex<()> {
    CONFIG_IO_LOCK.get_or_init(|| Mutex::new(()))
}

fn history_io_mutex() -> &'static Mutex<()> {
    HISTORY_IO_LOCK.get_or_init(|| Mutex::new(()))
}

fn fallback_appdata_dir() -> Option<PathBuf> {
    if let Some(appdata) = std::env::var_os("APPDATA") {
        return Some(PathBuf::from(appdata).join("app.sparta.messenger"));
    }
    std::env::var_os("USERPROFILE").map(|home| {
        PathBuf::from(home)
            .join("AppData")
            .join("Roaming")
            .join("app.sparta.messenger")
    })
}

/// Основная постоянная директория данных приложения (`app_data_dir()`):
/// Windows: `%APPDATA%\app.sparta.messenger` (вне папки установки и кэша WebView2).
pub fn resolve_persistent_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .ok()
        .or_else(|| app.path().app_config_dir().ok())
        .or_else(fallback_appdata_dir)
        .ok_or_else(|| "Unable to resolve app_data_dir".to_string())?;
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create app_data_dir: {e}"))?;
    Ok(dir)
}

/// Устаревшая директория `app_config_dir()` (для бесшовной миграции со старых версий <= v1.2.1).
fn resolve_legacy_config_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok()
}

/// Атомарная запись файла через временный `.tmp` с `sync_all()` и безопасной заменой цели.
pub fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create parent directory: {e}"))?;
    }

    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("data");
    let tmp_path = path.with_file_name(format!("{file_name}.tmp"));

    {
        let mut tmp_file = File::create(&tmp_path)
            .map_err(|e| format!("Failed to create temp file {}: {e}", tmp_path.display()))?;
        tmp_file
            .write_all(bytes)
            .map_err(|e| format!("Failed to write temp file {}: {e}", tmp_path.display()))?;
        tmp_file
            .sync_all()
            .map_err(|e| format!("Failed to sync temp file {}: {e}", tmp_path.display()))?;
    }

    replace_file_atomically(&tmp_path, path)
}

#[cfg(windows)]
fn replace_file_atomically(src: &Path, dst: &Path) -> Result<(), String> {
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(
            lp_existing_file_name: *const u16,
            lp_new_file_name: *const u16,
            dw_flags: u32,
        ) -> i32;
    }

    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;

    let mut src_w: Vec<u16> = src.as_os_str().to_string_lossy().encode_utf16().collect();
    src_w.push(0);
    let mut dst_w: Vec<u16> = dst.as_os_str().to_string_lossy().encode_utf16().collect();
    dst_w.push(0);

    let ok = unsafe {
        MoveFileExW(
            src_w.as_ptr(),
            dst_w.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        ) != 0
    };
    if ok {
        Ok(())
    } else {
        let err = std::io::Error::last_os_error();
        let _ = fs::remove_file(src);
        Err(format!(
            "Failed to atomically replace {} with {}: {err}",
            dst.display(),
            src.display()
        ))
    }
}

#[cfg(not(windows))]
fn replace_file_atomically(src: &Path, dst: &Path) -> Result<(), String> {
    fs::rename(src, dst).map_err(|e| {
        let _ = fs::remove_file(src);
        format!(
            "Failed to atomically rename {} to {}: {e}",
            src.display(),
            dst.display()
        )
    })
}

#[cfg(windows)]
fn reopen_lockfree_crash_handle(dir: &Path) {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateFileW(
            lp_file_name: *const u16,
            dw_desired_access: u32,
            dw_share_mode: u32,
            lp_security_attributes: *const std::ffi::c_void,
            dw_creation_disposition: u32,
            dw_flags_and_attributes: u32,
            h_template_file: HANDLE,
        ) -> HANDLE;
    }

    const FILE_APPEND_DATA: u32 = 0x0004;
    const FILE_SHARE_ALL: u32 = 0x0001 | 0x0002 | 0x0004;
    const OPEN_ALWAYS: u32 = 4;
    const FILE_ATTRIBUTE_NORMAL: u32 = 0x80;

    if fs::create_dir_all(dir).is_err() {
        return;
    }
    let path = dir.join("crash.log");
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            FILE_APPEND_DATA,
            FILE_SHARE_ALL,
            std::ptr::null(),
            OPEN_ALWAYS,
            FILE_ATTRIBUTE_NORMAL,
            std::ptr::null_mut(),
        )
    };
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return;
    }
    let prev = CRASH_LOG_WIN32_HANDLE.swap(handle as isize, Ordering::AcqRel);
    if prev != 0 && prev != INVALID_HANDLE_VALUE as isize {
        unsafe {
            let _ = CloseHandle(prev as HANDLE);
        }
    }
}

#[cfg(not(windows))]
fn reopen_lockfree_crash_handle(_dir: &Path) {}

/// Полностью lock-free и без-аллокационная запись в заранее открытый Win32 HANDLE `crash.log`.
/// Безопасна внутри panic-хука и Windows SEH `SetUnhandledExceptionFilter`.
#[cfg(windows)]
pub fn write_crash_log_lockfree(bytes: &[u8]) -> bool {
    use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE};

    #[link(name = "kernel32")]
    extern "system" {
        fn WriteFile(
            h_file: HANDLE,
            lp_buffer: *const u8,
            n_number_of_bytes_to_write: u32,
            lp_number_of_bytes_written: *mut u32,
            lp_overlapped: *mut std::ffi::c_void,
        ) -> i32;
    }

    let raw = CRASH_LOG_WIN32_HANDLE.load(Ordering::Acquire);
    if raw == 0 || raw == INVALID_HANDLE_VALUE as isize || bytes.is_empty() {
        return false;
    }
    let len = bytes.len().min(u32::MAX as usize) as u32;
    let mut written: u32 = 0;
    unsafe {
        WriteFile(
            raw as HANDLE,
            bytes.as_ptr(),
            len,
            &mut written,
            std::ptr::null_mut(),
        ) != 0
    }
}

#[cfg(not(windows))]
pub fn write_crash_log_lockfree(_bytes: &[u8]) -> bool {
    false
}

fn trim_crash_log_if_oversized(path: &Path) {
    let Ok(meta) = fs::metadata(path) else {
        return;
    };
    if meta.len() <= MAX_CRASH_LOG_BYTES {
        return;
    }
    if let Ok(content) = fs::read(path) {
        if content.len() > CRASH_LOG_KEEP_TAIL_BYTES {
            let start = content.len() - CRASH_LOG_KEEP_TAIL_BYTES;
            let aligned_start = content[start..]
                .iter()
                .position(|&b| b == b'\n')
                .map(|off| start + off + 1)
                .unwrap_or(start);
            let _ = atomic_write_bytes(path, &content[aligned_start..]);
            if let Some(parent) = path.parent() {
                reopen_lockfree_crash_handle(parent);
            }
        }
    }
}

/// Архивирует `crash.log` предыдущей версии в `crash-prev-version.log` при смене версии приложения
/// вместо удаления, сохраняя доказательства краша перед обновлением (Audit 7.4).
pub fn archive_crash_log_for_prev_version(dir: &Path) {
    let crash_path = dir.join("crash.log");
    let Ok(meta) = fs::metadata(&crash_path) else {
        return;
    };
    if !meta.is_file() {
        return;
    }
    if meta.len() == 0 {
        let _ = fs::remove_file(&crash_path);
        reopen_lockfree_crash_handle(dir);
        return;
    }

    let archived_path = dir.join("crash-prev-version.log");
    let _ = fs::remove_file(&archived_path);
    if fs::rename(&crash_path, &archived_path).is_err()
        && fs::copy(&crash_path, &archived_path).is_ok()
    {
        let _ = fs::write(&crash_path, b"");
    }
    reopen_lockfree_crash_handle(dir);
}

// INVARIANT: crash.log is reserved strictly for panic/SEH crashes — normal warnings go to diagnostics::record (Audit 7.5).
fn append_crash_log(message: &str) {
    let scrubbed = crate::diagnostics::scrub_sensitive_secrets(message);
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default();
    let line = format!(
        "[v:{}][unix:{ts}] {scrubbed}\n",
        env!("CARGO_PKG_VERSION")
    );

    // INVARIANT: Never block on CRASH_LOG_DIR mutex; fall back to lock-free HANDLE (Audit 1.2).
    let dir = match crash_dir_cell().try_lock() {
        Ok(guard) => guard.clone().or_else(fallback_appdata_dir),
        Err(_) => {
            let _ = write_crash_log_lockfree(line.as_bytes());
            return;
        }
    };

    let Some(dir) = dir else {
        let _ = write_crash_log_lockfree(line.as_bytes());
        return;
    };
    if fs::create_dir_all(&dir).is_err() {
        let _ = write_crash_log_lockfree(line.as_bytes());
        return;
    }

    let path = dir.join("crash.log");
    trim_crash_log_if_oversized(&path);
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = file.write_all(line.as_bytes());
    } else {
        let _ = write_crash_log_lockfree(line.as_bytes());
    }
}

pub fn install_early_crash_logger() {
    let init_dir = fallback_appdata_dir();
    if let Ok(mut guard) = crash_dir_cell().lock() {
        if guard.is_none() {
            *guard = init_dir.clone();
        }
    }
    if let Some(ref dir) = init_dir {
        reopen_lockfree_crash_handle(dir);
    }

    // INVARIANT: Panic hook MUST be lock-free / try_lock() only to prevent self-deadlock before abort (Audit 1.2).
    std::panic::set_hook(Box::new(|info| {
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "unknown".to_string());
        let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
            (*s).to_string()
        } else if let Some(s) = info.payload().downcast_ref::<String>() {
            s.clone()
        } else {
            "non-string panic payload".to_string()
        };
        let safe_loc = crate::diagnostics::scrub_sensitive_secrets(&location);
        let safe_payload = crate::diagnostics::scrub_sensitive_secrets(&payload);
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or_default();
        let line = format!(
            "[v:{}][unix:{ts}] PANIC at {safe_loc}: {safe_payload}\n",
            env!("CARGO_PKG_VERSION")
        );
        if !write_crash_log_lockfree(line.as_bytes()) {
            append_crash_log(&format!("PANIC at {safe_loc}: {safe_payload}"));
        }
        crate::diagnostics::append_rust_panic_event(&safe_loc, &safe_payload);
    }));
}

#[cfg(windows)]
unsafe extern "system" fn seh_unhandled_exception_filter(
    exception_info: *const windows::Win32::System::Diagnostics::Debug::EXCEPTION_POINTERS,
) -> i32 {
    const EXCEPTION_CONTINUE_SEARCH: i32 = 0;

    // Полностью стек-буферное форматирование без heap-аллокаций и мьютексов (async-signal-safe).
    let (code, addr) = if !exception_info.is_null() {
        let rec = (*exception_info).ExceptionRecord;
        if !rec.is_null() {
            ((*rec).ExceptionCode.0 as u32, (*rec).ExceptionAddress as usize)
        } else {
            (0u32, 0usize)
        }
    } else {
        (0u32, 0usize)
    };

    let mut buf = [0u8; 160];
    let mut pos = 0usize;

    let push_bytes = |dst: &mut [u8], idx: &mut usize, src: &[u8]| {
        for &b in src {
            if *idx < dst.len() {
                dst[*idx] = b;
                *idx += 1;
            }
        }
    };
    let push_hex_u64 = |dst: &mut [u8], idx: &mut usize, val: u64, digits: usize| {
        const HEX: &[u8; 16] = b"0123456789ABCDEF";
        let mut shift = digits.saturating_mul(4);
        while shift >= 4 {
            shift -= 4;
            let nib = ((val >> shift) & 0xF) as usize;
            if *idx < dst.len() {
                dst[*idx] = HEX[nib];
                *idx += 1;
            }
        }
    };

    push_bytes(&mut buf, &mut pos, b"[v:");
    push_bytes(&mut buf, &mut pos, env!("CARGO_PKG_VERSION").as_bytes());
    push_bytes(&mut buf, &mut pos, b"] NATIVE_SEH_CRASH code=0x");
    push_hex_u64(&mut buf, &mut pos, code as u64, 8);
    push_bytes(&mut buf, &mut pos, b" addr=0x");
    push_hex_u64(&mut buf, &mut pos, addr as u64, 16);
    push_bytes(&mut buf, &mut pos, b"\r\n");

    let _ = write_crash_log_lockfree(&buf[..pos]);
    EXCEPTION_CONTINUE_SEARCH
}

/// Устанавливает Windows SEH-обработчик (`SetUnhandledExceptionFilter`) для фиксации
/// нативных крэшей FFI/DXGI/NVENC/COM в `crash.log` без аллокаций и мьютексов (Audit 1.2).
#[cfg(windows)]
pub fn install_windows_seh_handler() {
    use windows::Win32::System::Diagnostics::Debug::SetUnhandledExceptionFilter;
    unsafe {
        let _ = SetUnhandledExceptionFilter(Some(seh_unhandled_exception_filter));
    }
}

#[cfg(not(windows))]
pub fn install_windows_seh_handler() {}

pub fn update_crash_logger_dir(app: &AppHandle) {
    if let Ok(dir) = resolve_persistent_dir(app) {
        reopen_lockfree_crash_handle(&dir);
        if let Ok(mut guard) = crash_dir_cell().lock() {
            *guard = Some(dir);
        }
    }
}

// ---------------------------------------------------------------------------
// Шифрование секретов (nostrSecretKeyHex, turnCredential) через Windows DPAPI
// (CryptProtectData / CryptUnprotectData, привязка к текущему пользователю Windows)
// ---------------------------------------------------------------------------

// INVARIANT: nostrSecretKeyHex, nsec, and turnCredential MUST only be persisted encrypted via Windows DPAPI (Audit 10.2).
#[cfg(windows)]
fn dpapi_encrypt_secret(plaintext: &str) -> Result<String, String> {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    if plaintext.is_empty() {
        return Ok(String::new());
    }
    let mut in_bytes = plaintext.as_bytes().to_vec();
    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(in_bytes.len())
            .map_err(|_| "DPAPI plaintext too large".to_string())?,
        pbData: in_bytes.as_mut_ptr(),
    };
    let mut entropy_bytes = DPAPI_ENTROPY.to_vec();
    let entropy_blob = CRYPT_INTEGER_BLOB {
        cbData: entropy_bytes.len() as u32,
        pbData: entropy_bytes.as_mut_ptr(),
    };
    let mut out_blob = CRYPT_INTEGER_BLOB::default();

    let res = unsafe {
        CryptProtectData(
            &in_blob,
            windows::core::PCWSTR::null(),
            Some(&entropy_blob),
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };

    for b in &mut in_bytes {
        unsafe {
            std::ptr::write_volatile(b, 0);
        }
    }

    res.map_err(|e| format!("DPAPI CryptProtectData failed: {e}"))?;
    if out_blob.pbData.is_null() || out_blob.cbData == 0 {
        return Err("DPAPI CryptProtectData returned empty buffer".to_string());
    }
    let encrypted_slice =
        unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) };
    let encoded = format!("{DPAPI_PREFIX}{}", base64_encode(encrypted_slice));
    unsafe {
        let _ = LocalFree(Some(HLOCAL(out_blob.pbData as *mut std::ffi::c_void)));
    }
    Ok(encoded)
}

#[cfg(windows)]
fn dpapi_decrypt_secret(encoded: &str) -> Result<String, String> {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let b64 = encoded
        .strip_prefix(DPAPI_PREFIX)
        .ok_or_else(|| "Unsupported DPAPI secret prefix".to_string())?;
    let mut cipher_bytes = base64_decode(b64)?;
    if cipher_bytes.is_empty() {
        return Ok(String::new());
    }
    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(cipher_bytes.len())
            .map_err(|_| "DPAPI ciphertext too large".to_string())?,
        pbData: cipher_bytes.as_mut_ptr(),
    };
    let mut entropy_bytes = DPAPI_ENTROPY.to_vec();
    let entropy_blob = CRYPT_INTEGER_BLOB {
        cbData: entropy_bytes.len() as u32,
        pbData: entropy_bytes.as_mut_ptr(),
    };
    let mut out_blob = CRYPT_INTEGER_BLOB::default();

    unsafe {
        CryptUnprotectData(
            &in_blob,
            None,
            Some(&entropy_blob),
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    }
    .map_err(|e| format!("DPAPI CryptUnprotectData failed: {e}"))?;

    if out_blob.pbData.is_null() {
        return Err("DPAPI CryptUnprotectData returned null buffer".to_string());
    }
    let plain_slice =
        unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) };
    let plain_vec = plain_slice.to_vec();
    // Затираем буфер ОС перед освобождением
    unsafe {
        std::ptr::write_bytes(out_blob.pbData, 0, out_blob.cbData as usize);
        let _ = LocalFree(Some(HLOCAL(out_blob.pbData as *mut std::ffi::c_void)));
    }
    String::from_utf8(plain_vec).map_err(|_| "DPAPI decrypted secret is not valid UTF-8".to_string())
}

#[cfg(not(windows))]
fn dpapi_encrypt_secret(plaintext: &str) -> Result<String, String> {
    if plaintext.is_empty() {
        return Ok(String::new());
    }
    Ok(format!("plain:v1:{}", base64_encode(plaintext.as_bytes())))
}

#[cfg(not(windows))]
fn dpapi_decrypt_secret(encoded: &str) -> Result<String, String> {
    let b64 = encoded
        .strip_prefix("plain:v1:")
        .ok_or_else(|| "Unsupported secret prefix".to_string())?;
    let bytes = base64_decode(b64)?;
    String::from_utf8(bytes).map_err(|_| "Decoded secret is not valid UTF-8".to_string())
}

/// Защищает все секреты в `PersistedAppConfig` перед записью на диск:
/// - шифрует открытые `profile.nostrSecretKeyHex` и `networkSettings.turnCredential` через DPAPI;
/// - удаляет любые открытые поля `nostrSecretKeyHex`, `nsec` и `turnCredential` из JSON на диске.
///
/// Возвращает `Ok(true)`, если были обнаружены и смигрированы открытые секреты.
fn protect_config_secrets_for_disk(cfg: &mut PersistedAppConfig) -> Result<bool, String> {
    let mut migrated = false;

    if let Some(ref mut prof_val) = cfg.profile {
        if let Some(prof_map) = prof_val.as_object_mut() {
            let plain_hex = prof_map
                .remove("nostrSecretKeyHex")
                .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty());
            if prof_map.remove("nsec").is_some() {
                migrated = true;
            }
            if let Some(secret_hex) = plain_hex {
                let encrypted = dpapi_encrypt_secret(&secret_hex)?;
                prof_map.insert(
                    "nostrSecretKeyDpapi".to_string(),
                    serde_json::Value::String(encrypted),
                );
                migrated = true;
            }
        }
    }

    if let Some(net_map) = cfg.network_settings.as_object_mut() {
        if let Some(raw_cred_val) = net_map.remove("turnCredential") {
            migrated = true;
            match raw_cred_val.as_str().map(str::trim) {
                Some(cred) if !cred.is_empty() => {
                    let encrypted = dpapi_encrypt_secret(cred)?;
                    net_map.insert(
                        "turnCredentialDpapi".to_string(),
                        serde_json::Value::String(encrypted),
                    );
                }
                Some(_) | None => {
                    net_map.remove("turnCredentialDpapi");
                }
            }
        }
        if matches!(
            net_map.get("turnCredentialDpapi"),
            Some(serde_json::Value::Null)
        ) {
            net_map.remove("turnCredentialDpapi");
        }
    }

    Ok(migrated)
}

/// Расшифровывает DPAPI-секреты исключительно в оперативной памяти для передачи во фронтенд.
fn unprotect_config_secrets_for_runtime(cfg: &mut PersistedAppConfig) {
    if let Some(ref mut prof_val) = cfg.profile {
        if let Some(prof_map) = prof_val.as_object_mut() {
            if let Some(dpapi_val) = prof_map
                .remove("nostrSecretKeyDpapi")
                .and_then(|v| v.as_str().map(ToString::to_string))
            {
                match dpapi_decrypt_secret(&dpapi_val) {
                    Ok(secret_hex) if !secret_hex.is_empty() => {
                        prof_map.insert(
                            "nostrSecretKeyHex".to_string(),
                            serde_json::Value::String(secret_hex),
                        );
                    }
                    Ok(_) => {}
                    Err(err) => {
                        crate::diagnostics::log_rust_event(
                            "APP",
                            "ERROR",
                            &format!("Failed to decrypt profile secret via DPAPI: {err}"),
                        );
                    }
                }
            }
        }
    }

    if let Some(net_map) = cfg.network_settings.as_object_mut() {
        if let Some(dpapi_val) = net_map
            .remove("turnCredentialDpapi")
            .and_then(|v| v.as_str().map(ToString::to_string))
        {
            match dpapi_decrypt_secret(&dpapi_val) {
                Ok(cred) => {
                    net_map.insert(
                        "turnCredential".to_string(),
                        serde_json::Value::String(cred),
                    );
                }
                Err(err) => {
                    crate::diagnostics::log_rust_event(
                        "APP",
                        "WARN",
                        &format!("Failed to decrypt TURN credential via DPAPI: {err}"),
                    );
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Постоянный конфиг аккаунта, ключей, друзей и всех настроек в app_data_dir()
// с безопасным deep merge, #[serde(default)] и атомарной записью через .tmp
// ---------------------------------------------------------------------------

const CURRENT_CONFIG_SCHEMA_VERSION: u32 = 5;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PersistedAppConfig {
    pub schema_version: u32,
    pub updated_at: u64,
    pub profile: Option<serde_json::Value>,
    pub friends: Vec<serde_json::Value>,
    pub friend_edges: serde_json::Value,
    pub pending_friend_actions: Vec<serde_json::Value>,
    pub audio_settings: serde_json::Value,
    pub network_settings: serde_json::Value,
    pub stream_config: serde_json::Value,
    pub stream_volume: Option<u32>,
    pub peer_volumes: serde_json::Value,
    pub self_status: Option<String>,
    pub overlay_settings: serde_json::Value,
    pub show_game_activity: Option<bool>,
    pub show_perf_badge: Option<bool>,
}

impl Default for PersistedAppConfig {
    fn default() -> Self {
        Self {
            schema_version: CURRENT_CONFIG_SCHEMA_VERSION,
            updated_at: 0,
            profile: None,
            friends: Vec::new(),
            friend_edges: serde_json::json!({}),
            pending_friend_actions: Vec::new(),
            audio_settings: serde_json::json!({}),
            network_settings: serde_json::json!({}),
            stream_config: serde_json::json!({}),
            stream_volume: None,
            peer_volumes: serde_json::json!({}),
            self_status: None,
            overlay_settings: serde_json::json!({}),
            show_game_activity: None,
            show_perf_badge: None,
        }
    }
}

/// Рекурсивное безопасное слияние JSON-объектов (deep merge):
/// сохраняет все существующие поля, не затирая новые и пользовательские ключи.
fn deep_merge_json(target: &mut serde_json::Value, patch: serde_json::Value) {
    match (target, patch) {
        (serde_json::Value::Object(t_map), serde_json::Value::Object(p_map)) => {
            for (k, v) in p_map {
                if let Some(existing) = t_map.get_mut(&k) {
                    if existing.is_object() && v.is_object() {
                        deep_merge_json(existing, v);
                    } else {
                        *existing = v;
                    }
                } else {
                    t_map.insert(k, v);
                }
            }
        }
        (slot, next) => {
            *slot = next;
        }
    }
}

fn value_as_u32(v: &serde_json::Value) -> Option<u32> {
    if let Some(n) = v.as_u64() {
        u32::try_from(n).ok()
    } else if let Some(f) = v.as_f64() {
        if f.is_finite() && f >= 0.0 && f <= (u32::MAX as f64) {
            Some(f.round() as u32)
        } else {
            None
        }
    } else {
        None
    }
}

fn value_as_u64(v: &serde_json::Value) -> Option<u64> {
    if let Some(n) = v.as_u64() {
        Some(n)
    } else if let Some(f) = v.as_f64() {
        if f.is_finite() && f >= 0.0 {
            Some(f.round() as u64)
        } else {
            None
        }
    } else {
        None
    }
}

fn is_valid_profile_value(val: &serde_json::Value) -> bool {
    let Some(obj) = val.as_object() else {
        return false;
    };
    let has_user_id = obj
        .get("userId")
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    let has_nick = obj
        .get("nickname")
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    has_user_id && has_nick
}

fn parse_resilient_config(raw: &str) -> Option<PersistedAppConfig> {
    let root: serde_json::Value = serde_json::from_str(raw).ok()?;
    if let Ok(cfg) = serde_json::from_value::<PersistedAppConfig>(root.clone()) {
        return Some(cfg);
    }

    // Отказоустойчивый пополевой разбор конфига со старых версий v1.x,
    // если одно из второстепенных полей имело null или несовместимый тип.
    let map = root.as_object()?;
    let mut cfg = PersistedAppConfig {
        schema_version: map
            .get("schemaVersion")
            .and_then(value_as_u32)
            .unwrap_or(1),
        updated_at: map.get("updatedAt").and_then(value_as_u64).unwrap_or(0),
        ..PersistedAppConfig::default()
    };

    if let Some(prof) = map.get("profile") {
        if is_valid_profile_value(prof) {
            cfg.profile = Some(prof.clone());
        }
    }
    if let Some(arr) = map.get("friends").and_then(|v| v.as_array()) {
        cfg.friends = arr.iter().filter(|v| v.is_object()).cloned().collect();
    }
    if let Some(edges) = map.get("friendEdges") {
        if edges.is_object() {
            cfg.friend_edges = edges.clone();
        }
    }
    if let Some(arr) = map.get("pendingFriendActions").and_then(|v| v.as_array()) {
        cfg.pending_friend_actions = arr.iter().filter(|v| v.is_object()).cloned().collect();
    }
    if let Some(obj) = map.get("audioSettings") {
        if obj.is_object() {
            cfg.audio_settings = obj.clone();
        }
    }
    if let Some(obj) = map.get("networkSettings") {
        if obj.is_object() {
            cfg.network_settings = obj.clone();
        }
    }
    if let Some(obj) = map.get("streamConfig") {
        if obj.is_object() {
            cfg.stream_config = obj.clone();
        }
    }
    if let Some(vol) = map.get("streamVolume").and_then(value_as_u32) {
        cfg.stream_volume = Some(vol.min(200));
    }
    if let Some(obj) = map.get("peerVolumes") {
        if obj.is_object() {
            cfg.peer_volumes = obj.clone();
        }
    }
    if let Some(st) = map.get("selfStatus").and_then(|v| v.as_str()) {
        cfg.self_status = Some(st.to_string());
    }
    if let Some(obj) = map.get("overlaySettings") {
        if obj.is_object() {
            cfg.overlay_settings = obj.clone();
        }
    }
    if let Some(flag) = map.get("showGameActivity").and_then(|v| v.as_bool()) {
        cfg.show_game_activity = Some(flag);
    }
    if let Some(flag) = map.get("showPerfBadge").and_then(|v| v.as_bool()) {
        cfg.show_perf_badge = Some(flag);
    }

    Some(cfg)
}

/// Безопасная миграция и очистка несовместимых полей от v1.x / v2.0.0 при переходе на v2.0.1+:
/// полностью сохраняет валидный профиль (ключи nsec/npub), друзей и настройки,
/// очищая устаревшие значения кодировщиков, невалидные хэндлы окон/мониторов и битые типы.
fn sanitize_and_migrate_config(cfg: &mut PersistedAppConfig) -> bool {
    let mut changed = false;

    if let Some(ref prof) = cfg.profile {
        if !is_valid_profile_value(prof) {
            cfg.profile = None;
            changed = true;
        }
    }

    let orig_friends_len = cfg.friends.len();
    cfg.friends.retain(|entry| {
        entry
            .as_object()
            .and_then(|o| o.get("userId"))
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
    });
    if cfg.friends.len() != orig_friends_len {
        changed = true;
    }

    if !cfg.friend_edges.is_object() {
        cfg.friend_edges = serde_json::json!({});
        changed = true;
    }
    let orig_pending_len = cfg.pending_friend_actions.len();
    cfg.pending_friend_actions.retain(|entry| entry.is_object());
    if cfg.pending_friend_actions.len() != orig_pending_len {
        changed = true;
    }
    if !cfg.audio_settings.is_object() {
        cfg.audio_settings = serde_json::json!({});
        changed = true;
    }
    if !cfg.network_settings.is_object() {
        cfg.network_settings = serde_json::json!({});
        changed = true;
    }
    if !cfg.peer_volumes.is_object() {
        cfg.peer_volumes = serde_json::json!({});
        changed = true;
    }
    if !cfg.overlay_settings.is_object() {
        cfg.overlay_settings = serde_json::json!({});
        changed = true;
    }

    if !cfg.stream_config.is_object() {
        cfg.stream_config = serde_json::json!({});
        changed = true;
    }

    if let Some(stream_map) = cfg.stream_config.as_object_mut() {
        // Ремаппинг устаревших кодировщиков v1.x (gpu_h264 / gpu_av1_vp9 / cpu_vp8) в нативные профили v2
        if let Some(enc) = stream_map.get("encoder").and_then(|v| v.as_str()) {
            let mapped = match enc {
                "auto" | "nvenc" | "amf" | "qsv" | "software" => None,
                "cpu_vp8" => Some("software"),
                _ => Some("auto"),
            };
            if let Some(next_enc) = mapped {
                stream_map.insert(
                    "encoder".to_string(),
                    serde_json::Value::String(next_enc.to_string()),
                );
                changed = true;
            }
        }

        // Ограничиваем битрейт v1.x (до 35 Мбит/с) в безопасный диапазон нативного энкодера (2..20)
        if let Some(br) = stream_map.get("bitrateMbps").and_then(|v| v.as_f64()) {
            if !br.is_finite() || !(2.0..=20.0).contains(&br) {
                let clamped = if br.is_finite() {
                    br.clamp(2.0, 20.0)
                } else {
                    15.0
                };
                if let Some(num) = serde_json::Number::from_f64(clamped) {
                    stream_map.insert("bitrateMbps".to_string(), serde_json::Value::Number(num));
                    changed = true;
                }
            }
        }

        // Очищаем устаревшие поля v1.x и неактуальные хэндлы окон/процессов при апгрейде схемы
        if cfg.schema_version < CURRENT_CONFIG_SCHEMA_VERSION {
            for obsolete_key in [
                "hwnd",
                "hmonitor",
                "targetPid",
                "displaySurface",
                "systemAudioFallback",
                "browserCapture",
            ] {
                if stream_map.remove(obsolete_key).is_some() {
                    changed = true;
                }
            }
        }
    }

    if cfg.schema_version < CURRENT_CONFIG_SCHEMA_VERSION {
        cfg.schema_version = CURRENT_CONFIG_SCHEMA_VERSION;
        changed = true;
    }

    changed
}

fn read_config_from_path(path: &Path) -> Option<PersistedAppConfig> {
    if !path.exists() {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    parse_resilient_config(&raw)
}

fn quarantine_corrupt_config(primary_dir: &Path, path: &Path) {
    if !path.exists() {
        return;
    }
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default();
    let corrupt_path = primary_dir.join(format!("config.corrupt.{ts}.json"));
    let _ = fs::rename(path, &corrupt_path);
    crate::diagnostics::log_rust_event(
        "APP",
        "WARN",
        &format!(
            "Quarantined unreadable config.json to {}",
            corrupt_path.file_name().and_then(|n| n.to_str()).unwrap_or("config.corrupt.json")
        ),
    );
}

pub fn load_persistent_app_config(
    app: &AppHandle,
) -> Result<Option<PersistedAppConfig>, String> {
    let _guard = config_io_mutex()
        .lock()
        .map_err(|_| "Config lock poisoned".to_string())?;

    let primary_dir = resolve_persistent_dir(app)?;
    let primary_path = primary_dir.join("config.json");
    let backup_path = primary_dir.join("config.json.bak");
    let legacy_v1_bak = primary_dir.join("config.json.v1.bak");

    if let Some(mut cfg) = read_config_from_path(&primary_path) {
        let was_legacy = cfg.schema_version < CURRENT_CONFIG_SCHEMA_VERSION;
        let schema_changed = sanitize_and_migrate_config(&mut cfg);
        let secrets_migrated = protect_config_secrets_for_disk(&mut cfg)?;
        if schema_changed || secrets_migrated {
            if let Ok(bytes) = serde_json::to_vec_pretty(&cfg) {
                let _ = atomic_write_bytes(&primary_path, &bytes);
                if cfg.profile.is_some() {
                    let _ = atomic_write_bytes(&backup_path, &bytes);
                }
            }
            if secrets_migrated {
                // Удаляем старый v1 бэкап, чтобы на диске не оставались открытые ключи
                if legacy_v1_bak.exists() {
                    let _ = fs::remove_file(&legacy_v1_bak);
                }
                crate::diagnostics::log_rust_event(
                    "APP",
                    "INFO",
                    "Auto-migrated plaintext secrets in config.json to Windows DPAPI",
                );
            } else if was_legacy {
                crate::diagnostics::log_rust_event(
                    "APP",
                    "INFO",
                    &format!(
                        "Migrated config.json to schema v{} (profile_preserved={})",
                        CURRENT_CONFIG_SCHEMA_VERSION,
                        cfg.profile.is_some()
                    ),
                );
            }
        }
        unprotect_config_secrets_for_runtime(&mut cfg);
        return Ok(Some(cfg));
    }

    // Если config.json существует, но полностью повреждён — убираем в карантин до восстановления из .bak (Audit 1.9)
    if primary_path.exists() {
        quarantine_corrupt_config(&primary_dir, &primary_path);
    }

    // Резервное восстановление из config.json.bak при сбое питания/перезаписи
    if let Some(mut cfg) = read_config_from_path(&backup_path) {
        let _ = sanitize_and_migrate_config(&mut cfg);
        let secrets_migrated = protect_config_secrets_for_disk(&mut cfg)?;
        if let Ok(bytes) = serde_json::to_vec_pretty(&cfg) {
            let _ = atomic_write_bytes(&primary_path, &bytes);
            if secrets_migrated {
                let _ = atomic_write_bytes(&backup_path, &bytes);
            }
        }
        unprotect_config_secrets_for_runtime(&mut cfg);
        return Ok(Some(cfg));
    }

    // Безопасная миграция с legacy app_config_dir(), если файл был создан старой версией
    if let Some(legacy_dir) = resolve_legacy_config_dir(app) {
        if legacy_dir != primary_dir {
            let legacy_path = legacy_dir.join("config.json");
            if let Some(mut cfg) = read_config_from_path(&legacy_path) {
                let _ = sanitize_and_migrate_config(&mut cfg);
                let _ = protect_config_secrets_for_disk(&mut cfg)?;
                if let Ok(bytes) = serde_json::to_vec_pretty(&cfg) {
                    let _ = atomic_write_bytes(&primary_path, &bytes);
                    if cfg.profile.is_some() {
                        let _ = atomic_write_bytes(&backup_path, &bytes);
                    }
                }
                unprotect_config_secrets_for_runtime(&mut cfg);
                return Ok(Some(cfg));
            }
        }
    }

    Ok(None)
}

pub fn save_persistent_app_config(
    app: &AppHandle,
    mut incoming: serde_json::Value,
) -> Result<(), String> {
    let _guard = config_io_mutex()
        .lock()
        .map_err(|_| "Config lock poisoned".to_string())?;

    // INVARIANT: Refuse non-object root patches to prevent wiping config.json (Audit 1.9).
    if !incoming.is_object() {
        return Err("Config update payload must be a JSON object".to_string());
    }

    let primary_dir = resolve_persistent_dir(app)?;
    let config_path = primary_dir.join("config.json");
    let backup_path = primary_dir.join("config.json.bak");
    let legacy_v1_bak = primary_dir.join("config.json.v1.bak");

    let primary_existing = read_config_from_path(&config_path);
    if primary_existing.is_none() && config_path.exists() {
        // Не стираем битый config.json молча — сначала сохраняем его в карантин (Audit 1.9)
        quarantine_corrupt_config(&primary_dir, &config_path);
    }

    let mut existing = primary_existing
        .or_else(|| read_config_from_path(&backup_path))
        .unwrap_or_default();
    let _ = protect_config_secrets_for_disk(&mut existing)?;

    // INVARIANT: Never wipe existing profile with null unless explicitLogout == true (Audit 1.9).
    let explicit_logout = incoming
        .as_object()
        .and_then(|map| map.get("explicitLogout"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if let Some(map) = incoming.as_object_mut() {
        map.remove("explicitLogout");
        if !explicit_logout && existing.profile.is_some() {
            match map.get("profile") {
                Some(serde_json::Value::Null) => {
                    map.remove("profile");
                }
                Some(val) if !is_valid_profile_value(val) => {
                    map.remove("profile");
                }
                _ => {}
            }
        }

        // Шифруем входящие секреты через DPAPI до слияния, чтобы не сохранять открытый текст
        if let Some(prof_map) = map.get_mut("profile").and_then(|v| v.as_object_mut()) {
            let plain_hex = prof_map
                .remove("nostrSecretKeyHex")
                .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty());
            prof_map.remove("nsec");
            if let Some(secret_hex) = plain_hex {
                let encrypted = dpapi_encrypt_secret(&secret_hex)?;
                prof_map.insert(
                    "nostrSecretKeyDpapi".to_string(),
                    serde_json::Value::String(encrypted),
                );
            }
        }

        if let Some(net_map) = map
            .get_mut("networkSettings")
            .and_then(|v| v.as_object_mut())
        {
            if let Some(raw_cred) = net_map.remove("turnCredential") {
                match raw_cred.as_str().map(str::trim) {
                    Some(cred) if !cred.is_empty() => {
                        let encrypted = dpapi_encrypt_secret(cred)?;
                        net_map.insert(
                            "turnCredentialDpapi".to_string(),
                            serde_json::Value::String(encrypted),
                        );
                    }
                    _ => {
                        net_map.insert("turnCredentialDpapi".to_string(), serde_json::Value::Null);
                    }
                }
            }
        }
    }

    // Перед заменой рабочего конфига сохраняем предыдущий валидный DPAPI-снимок в config.json.bak
    if !explicit_logout && existing.profile.is_some() {
        if let Ok(prev_safe_bytes) = serde_json::to_vec_pretty(&existing) {
            let _ = atomic_write_bytes(&backup_path, &prev_safe_bytes);
        }
    }

    let mut merged_val = serde_json::to_value(existing)
        .map_err(|e| format!("Failed to serialize base config: {e}"))?;

    deep_merge_json(&mut merged_val, incoming);

    let mut final_cfg: PersistedAppConfig = serde_json::from_value(merged_val.clone())
        .ok()
        .or_else(|| parse_resilient_config(&merged_val.to_string()))
        .ok_or_else(|| "Failed to construct merged config".to_string())?;
    let _ = sanitize_and_migrate_config(&mut final_cfg);
    let _ = protect_config_secrets_for_disk(&mut final_cfg)?;
    if explicit_logout {
        final_cfg.profile = None;
    }
    final_cfg.schema_version = CURRENT_CONFIG_SCHEMA_VERSION;
    final_cfg.updated_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or_default();

    let bytes = serde_json::to_vec_pretty(&final_cfg)
        .map_err(|e| format!("Failed to encode config.json: {e}"))?;
    atomic_write_bytes(&config_path, &bytes)?;

    if explicit_logout {
        // INVARIANT: On explicit logout remove backup snapshots so no protected/legacy key remains on disk (Audit 10.2).
        let _ = fs::remove_file(&backup_path);
        let _ = fs::remove_file(&legacy_v1_bak);
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// Постоянная история чатов и журнал звонков в app_data_dir()/history_<prefix>.json
// с атомарной записью (.tmp + sync_all + MoveFileExW / rename) и .bak резервом
// ---------------------------------------------------------------------------

const CURRENT_HISTORY_SCHEMA_VERSION: u32 = 1;
const MAX_HISTORY_SYNCED_IDS: usize = 2_000;
const MAX_HISTORY_CALL_LOGS: usize = 300;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PersistedChatHistory {
    pub schema_version: u32,
    pub updated_at: u64,
    pub messages_by_channel: serde_json::Value,
    pub call_logs: Vec<serde_json::Value>,
    pub synced_event_ids: Vec<String>,
    pub last_synced_sec: u64,
}

impl Default for PersistedChatHistory {
    fn default() -> Self {
        Self {
            schema_version: CURRENT_HISTORY_SCHEMA_VERSION,
            updated_at: 0,
            messages_by_channel: serde_json::json!({}),
            call_logs: Vec::new(),
            synced_event_ids: Vec::new(),
            last_synced_sec: 0,
        }
    }
}

fn resolve_history_pubkey_prefix(pubkey: &str) -> Result<String, String> {
    let clean: String = pubkey
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .take(16)
        .collect();
    if clean.len() < 8 {
        return Err("Invalid pubkey prefix for history storage".to_string());
    }
    Ok(clean.to_ascii_lowercase())
}

fn normalize_history_record(mut record: PersistedChatHistory) -> PersistedChatHistory {
    if !record.messages_by_channel.is_object() {
        record.messages_by_channel = serde_json::json!({});
    }
    if record.call_logs.len() > MAX_HISTORY_CALL_LOGS {
        record.call_logs.truncate(MAX_HISTORY_CALL_LOGS);
    }
    if record.synced_event_ids.len() > MAX_HISTORY_SYNCED_IDS {
        let drop_count = record.synced_event_ids.len() - MAX_HISTORY_SYNCED_IDS;
        record.synced_event_ids.drain(0..drop_count);
    }
    record
}

fn parse_history_value_safely(incoming: serde_json::Value) -> PersistedChatHistory {
    if let Ok(parsed) = serde_json::from_value::<PersistedChatHistory>(incoming.clone()) {
        return normalize_history_record(parsed);
    }

    let mut out = PersistedChatHistory::default();
    if let Some(map) = incoming.as_object() {
        if let Some(msgs) = map.get("messagesByChannel") {
            if msgs.is_object() {
                out.messages_by_channel = msgs.clone();
            }
        }
        if let Some(logs) = map.get("callLogs").and_then(|v| v.as_array()) {
            out.call_logs = logs.iter().take(MAX_HISTORY_CALL_LOGS).cloned().collect();
        }
        if let Some(ids) = map.get("syncedEventIds").and_then(|v| v.as_array()) {
            out.synced_event_ids = ids
                .iter()
                .filter_map(|v| v.as_str().map(ToString::to_string))
                .collect();
        }
        if let Some(last_sec) = map.get("lastSyncedSec") {
            if let Some(u) = last_sec.as_u64() {
                out.last_synced_sec = u;
            } else if let Some(f) = last_sec.as_f64() {
                if f.is_finite() && f > 0.0 {
                    out.last_synced_sec = f.floor() as u64;
                }
            }
        }
    }
    normalize_history_record(out)
}

fn read_history_from_path(path: &Path) -> Option<PersistedChatHistory> {
    if !path.exists() {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    if raw.trim().is_empty() {
        return None;
    }
    let parsed = serde_json::from_str::<PersistedChatHistory>(&raw).ok()?;
    Some(normalize_history_record(parsed))
}

pub fn load_persistent_history(
    app: &AppHandle,
    pubkey: String,
) -> Result<Option<PersistedChatHistory>, String> {
    let _guard = history_io_mutex()
        .lock()
        .map_err(|_| "History lock poisoned".to_string())?;

    let prefix = resolve_history_pubkey_prefix(&pubkey)?;
    let primary_dir = resolve_persistent_dir(app)?;
    let primary_path = primary_dir.join(format!("history_{prefix}.json"));

    if let Some(history) = read_history_from_path(&primary_path) {
        return Ok(Some(history));
    }

    let backup_path = primary_dir.join(format!("history_{prefix}.json.bak"));
    if let Some(mut history) = read_history_from_path(&backup_path) {
        history.schema_version = CURRENT_HISTORY_SCHEMA_VERSION;
        if let Ok(bytes) = serde_json::to_vec(&history) {
            let _ = atomic_write_bytes(&primary_path, &bytes);
        }
        return Ok(Some(history));
    }

    Ok(None)
}

pub fn save_persistent_history(
    app: &AppHandle,
    pubkey: String,
    incoming: serde_json::Value,
) -> Result<(), String> {
    let _guard = history_io_mutex()
        .lock()
        .map_err(|_| "History lock poisoned".to_string())?;

    let prefix = resolve_history_pubkey_prefix(&pubkey)?;
    let primary_dir = resolve_persistent_dir(app)?;
    let history_path = primary_dir.join(format!("history_{prefix}.json"));
    let backup_path = primary_dir.join(format!("history_{prefix}.json.bak"));

    if history_path.exists() {
        if let Ok(prev_bytes) = fs::read(&history_path) {
            if !prev_bytes.is_empty() {
                let _ = atomic_write_bytes(&backup_path, &prev_bytes);
            }
        }
    }

    let mut final_history = parse_history_value_safely(incoming);
    final_history.schema_version = CURRENT_HISTORY_SCHEMA_VERSION;
    final_history.updated_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or_default();

    let bytes = serde_json::to_vec(&final_history)
        .map_err(|e| format!("Failed to encode history_{prefix}.json: {e}"))?;
    atomic_write_bytes(&history_path, &bytes)
}

// ---------------------------------------------------------------------------
// Компактный Base64 encode/decode без внешних зависимостей (работает offline)
// ---------------------------------------------------------------------------

const B64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(B64_TABLE[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64_TABLE[((n >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(B64_TABLE[(n & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn b64_val(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let mut vals: Vec<u8> = Vec::with_capacity(input.len());
    let mut pad = 0usize;
    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            pad += 1;
            vals.push(0);
        } else if let Some(v) = b64_val(b) {
            vals.push(v);
        } else {
            return Err("Invalid base64 character".to_string());
        }
    }
    if !vals.len().is_multiple_of(4) {
        return Err("Invalid base64 length".to_string());
    }
    let mut out = Vec::with_capacity((vals.len() / 4) * 3);
    for chunk in vals.as_chunks::<4>().0 {
        let n = ((chunk[0] as u32) << 18)
            | ((chunk[1] as u32) << 12)
            | ((chunk[2] as u32) << 6)
            | (chunk[3] as u32);
        out.push(((n >> 16) & 0xff) as u8);
        out.push(((n >> 8) & 0xff) as u8);
        out.push((n & 0xff) as u8);
    }
    if pad > 0 && out.len() >= pad {
        out.truncate(out.len() - pad);
    }
    Ok(out)
}

fn parse_data_url(data_url: &str) -> Option<(String, Vec<u8>)> {
    let rest = data_url.strip_prefix("data:")?;
    let (header, b64) = rest.split_once(";base64,")?;
    let mime = header.trim().to_ascii_lowercase();
    if !mime.starts_with("image/") {
        return None;
    }
    let bytes = base64_decode(b64).ok()?;
    Some((mime, bytes))
}

fn ext_for_mime(mime: &str) -> &'static str {
    let lower = mime.to_ascii_lowercase();
    if lower.contains("gif") {
        "gif"
    } else if lower.contains("webp") {
        "webp"
    } else if lower.contains("png") {
        "png"
    } else {
        "jpg"
    }
}

fn sanitize_pubkey_slug(pubkey: &str) -> String {
    let clean: String = pubkey
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .take(16)
        .collect();
    if clean.is_empty() {
        "default".to_string()
    } else {
        clean.to_ascii_lowercase()
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistentAvatarSavePayload {
    pub pubkey: String,
    pub hosted_url: Option<String>,
    pub data_url: Option<String>,
    pub mime_type: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct StoredAvatarMeta {
    pubkey: String,
    hosted_url: Option<String>,
    file_name: Option<String>,
    mime_type: Option<String>,
    updated_at: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistentAvatarRecord {
    pub pubkey: String,
    pub hosted_url: Option<String>,
    pub data_url: Option<String>,
    pub mime_type: Option<String>,
    pub updated_at: u64,
}

fn remove_old_avatar_files(avatars_dir: &Path, slug: &str) {
    for ext in ["gif", "webp", "png", "jpg"] {
        let candidate = avatars_dir.join(format!("avatar_{slug}.{ext}"));
        if candidate.exists() {
            let _ = fs::remove_file(candidate);
        }
    }
}

pub fn save_persistent_avatar(
    app: &AppHandle,
    payload: PersistentAvatarSavePayload,
) -> Result<PersistentAvatarRecord, String> {
    let base_dir = resolve_persistent_dir(app)?;
    let avatars_dir = base_dir.join("avatars");
    fs::create_dir_all(&avatars_dir)
        .map_err(|e| format!("Failed to create avatars directory: {e}"))?;

    let slug = sanitize_pubkey_slug(&payload.pubkey);
    let mut saved_file_name: Option<String> = None;
    let mut resolved_mime = payload.mime_type.clone();
    let mut returned_data_url = payload.data_url.clone();

    if let Some(ref raw_data_url) = payload.data_url {
        if let Some((mime, bytes)) = parse_data_url(raw_data_url) {
            if bytes.len() <= 4 * 1024 * 1024 {
                remove_old_avatar_files(&avatars_dir, &slug);
                let ext = ext_for_mime(&mime);
                let file_name = format!("avatar_{slug}.{ext}");
                let file_path = avatars_dir.join(&file_name);
                atomic_write_bytes(&file_path, &bytes)?;
                saved_file_name = Some(file_name);
                resolved_mime = Some(mime);
            } else {
                returned_data_url = None;
            }
        }
    }

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or_default();

    let meta = StoredAvatarMeta {
        pubkey: payload.pubkey.clone(),
        hosted_url: payload.hosted_url.clone(),
        file_name: saved_file_name,
        mime_type: resolved_mime.clone(),
        updated_at: now_ms,
    };

    let meta_path = base_dir.join("avatar_meta.json");
    let serialized = serde_json::to_vec_pretty(&meta)
        .map_err(|e| format!("Failed to serialize avatar metadata: {e}"))?;
    atomic_write_bytes(&meta_path, &serialized)?;

    Ok(PersistentAvatarRecord {
        pubkey: meta.pubkey,
        hosted_url: meta.hosted_url,
        data_url: returned_data_url,
        mime_type: meta.mime_type,
        updated_at: meta.updated_at,
    })
}

fn load_avatar_from_dir(
    base_dir: &Path,
    expected_pubkey: Option<&str>,
) -> Option<PersistentAvatarRecord> {
    let meta_path = base_dir.join("avatar_meta.json");
    if !meta_path.exists() {
        return None;
    }

    let raw = fs::read_to_string(&meta_path).ok()?;
    let meta: StoredAvatarMeta = serde_json::from_str(&raw).ok()?;

    if let Some(pk) = expected_pubkey {
        if !pk.is_empty() && !meta.pubkey.eq_ignore_ascii_case(pk) {
            return None;
        }
    }

    let mut data_url: Option<String> = None;
    if let Some(ref file_name) = meta.file_name {
        let file_path = base_dir.join("avatars").join(file_name);
        if file_path.exists() {
            if let Ok(bytes) = fs::read(&file_path) {
                if !bytes.is_empty() && bytes.len() <= 4 * 1024 * 1024 {
                    let mime = meta
                        .mime_type
                        .clone()
                        .unwrap_or_else(|| "image/webp".to_string());
                    data_url = Some(format!("data:{mime};base64,{}", base64_encode(&bytes)));
                }
            }
        }
    }

    if meta.hosted_url.is_none() && data_url.is_none() {
        return None;
    }

    Some(PersistentAvatarRecord {
        pubkey: meta.pubkey,
        hosted_url: meta.hosted_url,
        data_url,
        mime_type: meta.mime_type,
        updated_at: meta.updated_at,
    })
}

pub fn load_persistent_avatar(
    app: &AppHandle,
    expected_pubkey: Option<String>,
) -> Result<Option<PersistentAvatarRecord>, String> {
    let base_dir = resolve_persistent_dir(app)?;
    if let Some(rec) = load_avatar_from_dir(&base_dir, expected_pubkey.as_deref()) {
        return Ok(Some(rec));
    }

    // Безопасная миграция со старых версий (<= v1.2.1), хранивших аватар в app_config_dir()
    if let Some(legacy_dir) = resolve_legacy_config_dir(app) {
        if legacy_dir != base_dir {
            if let Some(rec) = load_avatar_from_dir(&legacy_dir, expected_pubkey.as_deref()) {
                let _ = save_persistent_avatar(
                    app,
                    PersistentAvatarSavePayload {
                        pubkey: rec.pubkey.clone(),
                        hosted_url: rec.hosted_url.clone(),
                        data_url: rec.data_url.clone(),
                        mime_type: rec.mime_type.clone(),
                    },
                );
                return Ok(Some(rec));
            }
        }
    }

    Ok(None)
}

fn clear_avatar_in_dir(base_dir: &Path, expected_pubkey: Option<&str>) {
    let meta_path = base_dir.join("avatar_meta.json");
    let avatars_dir = base_dir.join("avatars");

    if meta_path.exists() {
        if let Ok(raw) = fs::read_to_string(&meta_path) {
            if let Ok(meta) = serde_json::from_str::<StoredAvatarMeta>(&raw) {
                if let Some(ref file_name) = meta.file_name {
                    let _ = fs::remove_file(avatars_dir.join(file_name));
                }
                remove_old_avatar_files(&avatars_dir, &sanitize_pubkey_slug(&meta.pubkey));
            }
        }
        let _ = fs::remove_file(&meta_path);
    }

    if let Some(pk) = expected_pubkey {
        if !pk.is_empty() {
            remove_old_avatar_files(&avatars_dir, &sanitize_pubkey_slug(pk));
        }
    }
}

pub fn clear_persistent_avatar(
    app: &AppHandle,
    expected_pubkey: Option<String>,
) -> Result<(), String> {
    let base_dir = resolve_persistent_dir(app)?;
    clear_avatar_in_dir(&base_dir, expected_pubkey.as_deref());

    if let Some(legacy_dir) = resolve_legacy_config_dir(app) {
        if legacy_dir != base_dir {
            clear_avatar_in_dir(&legacy_dir, expected_pubkey.as_deref());
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpapi_roundtrip_and_plaintext_migration() {
        let secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let turn_cred = "super-secret-turn-token-42";

        let mut cfg = PersistedAppConfig {
            profile: Some(serde_json::json!({
                "userId": "Hero#1234",
                "nickname": "Hero",
                "nostrSecretKeyHex": secret,
                "nostrPubkey": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            })),
            network_settings: serde_json::json!({
                "turnEnabled": true,
                "turnUsername": "user1",
                "turnCredential": turn_cred
            }),
            ..PersistedAppConfig::default()
        };

        let migrated = match protect_config_secrets_for_disk(&mut cfg) {
            Ok(v) => v,
            Err(err) => {
                assert!(err.is_empty(), "DPAPI protect failed: {err}");
                false
            }
        };
        assert!(migrated);

        let disk_json = serde_json::to_string(&cfg).unwrap_or_default();
        assert!(!disk_json.contains(secret));
        assert!(!disk_json.contains(turn_cred));
        assert!(!disk_json.contains("nostrSecretKeyHex"));
        assert!(!disk_json.contains("\"turnCredential\""));
        assert!(disk_json.contains("nostrSecretKeyDpapi"));
        assert!(disk_json.contains("turnCredentialDpapi"));

        unprotect_config_secrets_for_runtime(&mut cfg);
        assert_eq!(
            cfg.profile
                .as_ref()
                .and_then(|p| p.get("nostrSecretKeyHex"))
                .and_then(|v| v.as_str()),
            Some(secret)
        );
        assert_eq!(
            cfg.network_settings
                .get("turnCredential")
                .and_then(|v| v.as_str()),
            Some(turn_cred)
        );
    }
}
