//! Общие Win32-утилиты, UTF-16, реестр, память, Base64, UTC-время, lock-free I/O и HWND-хелперы.
//! Консолидирует дублировавшуюся системную логику на базе `windows 0.62` (Audit 8.2, 9.1, 9.5).

use std::time::{SystemTime, UNIX_EPOCH};

/// Возвращает текущее UNIX-время в секундах (UTC).
pub fn unix_seconds_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
}

/// Возвращает текущее UNIX-время в миллисекундах (UTC).
pub fn unix_millis_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or_default()
}

/// Преобразует UNIX-время (UTC) в компактную строку `YYYYMMDD-HHMMSS`.
pub fn format_utc_stamp(unix_secs: u64) -> String {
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

/// Преобразует UNIX-время в миллисекундах (UTC) в `HH:MM:SS.mmm`.
pub fn format_utc_hms_ms(ts_ms: u64) -> String {
    let secs = ts_ms / 1_000;
    let ms = ts_ms % 1_000;
    let sod = secs % 86_400;
    let hh = sod / 3_600;
    let mm = (sod % 3_600) / 60;
    let ss = sod % 60;
    format!("{hh:02}:{mm:02}:{ss:02}.{ms:03}")
}

/// Единая реализация Base64-кодирования (RFC 4648) для аватаров, буфера обмена, DPAPI и превью.
pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut i = 0usize;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | (input[i + 2] as u32);
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        out.push(TABLE[(n & 0x3F) as usize] as char);
        i += 3;
    }
    let rem = input.len() - i;
    if rem == 1 {
        let n = (input[i] as u32) << 16;
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rem == 2 {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        out.push('=');
    }
    out
}

/// Единая реализация Base64-декодирования (RFC 4648, игнорирует пробелы и переводы строк).
pub fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    fn decode_char(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }

    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if !cleaned.len().is_multiple_of(4) {
        return Err("Invalid base64 payload length".to_string());
    }

    let mut out = Vec::with_capacity((cleaned.len() / 4) * 3);
    for chunk in cleaned.as_chunks::<4>().0 {
        let a = decode_char(chunk[0]).ok_or_else(|| "Invalid base64 character".to_string())?;
        let b = decode_char(chunk[1]).ok_or_else(|| "Invalid base64 character".to_string())?;
        out.push((a << 2) | (b >> 4));

        if chunk[2] != b'=' {
            let c = decode_char(chunk[2]).ok_or_else(|| "Invalid base64 character".to_string())?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d =
                    decode_char(chunk[3]).ok_or_else(|| "Invalid base64 character".to_string())?;
                out.push((c << 6) | d);
            }
        }
    }

    Ok(out)
}

/// Преобразует Rust-строку в null-terminated UTF-16LE буфер для Win32 API (`*W`).
pub fn to_wide_null(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Преобразует `OsStr` (путь файла Windows) в null-terminated UTF-16LE буфер.
#[cfg(windows)]
pub fn os_str_to_wide_null(s: &std::ffi::OsStr) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    s.encode_wide().chain(std::iter::once(0)).collect()
}

/// Декодирует null-terminated UTF-16 срез в `String` (до первого `0`).
pub fn wide_slice_to_string(buf: &[u16]) -> String {
    let nul_pos = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..nul_pos])
}

#[derive(Debug, Clone, Copy, Default)]
pub struct SystemMemoryMb {
    pub total_mb: u64,
    pub avail_mb: u64,
    pub used_mb: u64,
}

#[cfg(windows)]
pub fn query_system_memory_mb() -> Option<SystemMemoryMb> {
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    let mut status = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    if unsafe { GlobalMemoryStatusEx(&mut status) }.is_err() {
        return None;
    }
    const BYTES_PER_MB: u64 = 1024 * 1024;
    let total_mb = status.ullTotalPhys / BYTES_PER_MB;
    let avail_mb = status.ullAvailPhys / BYTES_PER_MB;
    let used_mb = total_mb.saturating_sub(avail_mb);
    Some(SystemMemoryMb {
        total_mb,
        avail_mb,
        used_mb,
    })
}

#[cfg(not(windows))]
pub fn query_system_memory_mb() -> Option<SystemMemoryMb> {
    None
}

#[cfg(windows)]
pub mod registry {
    use super::{to_wide_null, wide_slice_to_string};
    use std::ffi::c_void;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::ERROR_FILE_NOT_FOUND;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegGetValueW, RegOpenKeyExW, RegSetValueExW,
        HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE,
        REG_SZ, RRF_RT_REG_DWORD, RRF_RT_REG_SZ,
    };

    pub fn read_dword(root: HKEY, subkey: &str, value_name: &str) -> Option<u32> {
        let sub_w = to_wide_null(subkey);
        let val_w = to_wide_null(value_name);
        let mut data: u32 = 0;
        let mut cb_data = std::mem::size_of::<u32>() as u32;
        let err = unsafe {
            RegGetValueW(
                root,
                PCWSTR(sub_w.as_ptr()),
                PCWSTR(val_w.as_ptr()),
                RRF_RT_REG_DWORD,
                None,
                Some(&mut data as *mut u32 as *mut c_void),
                Some(&mut cb_data),
            )
        };
        if err.is_ok() {
            Some(data)
        } else {
            None
        }
    }

    pub fn read_string(root: HKEY, subkey: &str, value_name: &str) -> Option<String> {
        let sub_w = to_wide_null(subkey);
        let val_w = to_wide_null(value_name);
        let mut buf = [0u16; 1024];
        let mut cb_data = (buf.len() * std::mem::size_of::<u16>()) as u32;
        let err = unsafe {
            RegGetValueW(
                root,
                PCWSTR(sub_w.as_ptr()),
                PCWSTR(val_w.as_ptr()),
                RRF_RT_REG_SZ,
                None,
                Some(buf.as_mut_ptr() as *mut c_void),
                Some(&mut cb_data),
            )
        };
        if err.is_err() || cb_data < 2 {
            return None;
        }
        let words = (cb_data as usize / 2).min(buf.len());
        let text = wide_slice_to_string(&buf[..words]).trim().to_string();
        if text.is_empty() {
            None
        } else {
            Some(text)
        }
    }

    pub fn read_hklm_dword(subkey: &str, value_name: &str) -> Option<u32> {
        read_dword(HKEY_LOCAL_MACHINE, subkey, value_name)
    }

    pub fn read_hklm_string(subkey: &str, value_name: &str) -> Option<String> {
        read_string(HKEY_LOCAL_MACHINE, subkey, value_name)
    }

    pub fn read_hkcu_dword(subkey: &str, value_name: &str) -> Option<u32> {
        read_dword(HKEY_CURRENT_USER, subkey, value_name)
    }

    pub fn read_hkcu_string(subkey: &str, value_name: &str) -> Option<String> {
        read_string(HKEY_CURRENT_USER, subkey, value_name)
    }

    pub fn write_hkcu_string(subkey: &str, value_name: &str, value: &str) -> Result<(), String> {
        let sub_w = to_wide_null(subkey);
        let val_w = to_wide_null(value_name);
        let data_w = to_wide_null(value);
        let mut hkey = HKEY::default();
        let open_err = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(sub_w.as_ptr()),
                None,
                None,
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE,
                None,
                &mut hkey,
                None,
            )
        };
        if open_err.is_err() {
            return Err(format!("RegCreateKeyExW failed: {:?}", open_err));
        }
        let byte_slice = unsafe {
            std::slice::from_raw_parts(
                data_w.as_ptr() as *const u8,
                data_w.len() * std::mem::size_of::<u16>(),
            )
        };
        let set_err =
            unsafe { RegSetValueExW(hkey, PCWSTR(val_w.as_ptr()), None, REG_SZ, Some(byte_slice)) };
        unsafe {
            let _ = RegCloseKey(hkey);
        }
        if set_err.is_err() {
            return Err(format!("RegSetValueExW failed: {:?}", set_err));
        }
        Ok(())
    }

    pub fn delete_hkcu_value(subkey: &str, value_name: &str) -> Result<(), String> {
        let sub_w = to_wide_null(subkey);
        let val_w = to_wide_null(value_name);
        let mut hkey = HKEY::default();
        let open_err = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(sub_w.as_ptr()),
                None,
                KEY_SET_VALUE,
                &mut hkey,
            )
        };
        if open_err == ERROR_FILE_NOT_FOUND {
            return Ok(());
        }
        if open_err.is_err() {
            return Err(format!("RegOpenKeyExW failed: {:?}", open_err));
        }
        let del_err = unsafe { RegDeleteValueW(hkey, PCWSTR(val_w.as_ptr())) };
        unsafe {
            let _ = RegCloseKey(hkey);
        }
        if del_err.is_ok() || del_err == ERROR_FILE_NOT_FOUND {
            Ok(())
        } else {
            Err(format!("RegDeleteValueW failed: {:?}", del_err))
        }
    }
}

#[cfg(windows)]
pub mod fs_win {
    use super::os_str_to_wide_null;
    use std::path::Path;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, MoveFileExW, WriteFile, FILE_APPEND_DATA, FILE_ATTRIBUTE_NORMAL,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, MOVEFILE_REPLACE_EXISTING,
        MOVEFILE_WRITE_THROUGH, OPEN_ALWAYS,
    };

    /// Атомарно заменяет файл `dst` файлом `src` через Win32 `MoveFileExW`.
    pub fn replace_file_atomically(src: &Path, dst: &Path) -> Result<(), String> {
        let src_w = os_str_to_wide_null(src.as_os_str());
        let dst_w = os_str_to_wide_null(dst.as_os_str());
        let res = unsafe {
            MoveFileExW(
                PCWSTR(src_w.as_ptr()),
                PCWSTR(dst_w.as_ptr()),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if res.is_ok() {
            Ok(())
        } else {
            let err = std::io::Error::last_os_error();
            let _ = std::fs::remove_file(src);
            Err(format!(
                "Failed to atomically replace {} with {}: {err}",
                dst.display(),
                src.display()
            ))
        }
    }

    /// Открывает файл в режиме `FILE_APPEND_DATA` для lock-free записи в panic-хуке и SEH.
    pub fn open_append_handle(path: &Path) -> Option<isize> {
        let wide = os_str_to_wide_null(path.as_os_str());
        let handle = unsafe {
            CreateFileW(
                PCWSTR(wide.as_ptr()),
                FILE_APPEND_DATA.0,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                None,
                OPEN_ALWAYS,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )
        }
        .ok()?;
        if handle.is_invalid() || handle.0.is_null() {
            return None;
        }
        Some(handle.0 as isize)
    }

    /// Безопасно закрывает ранее открытый raw Win32 `HANDLE`.
    pub fn close_raw_handle(raw: isize) {
        if raw != 0 && raw != INVALID_HANDLE_VALUE.0 as isize {
            unsafe {
                let _ = CloseHandle(HANDLE(raw as *mut std::ffi::c_void));
            }
        }
    }

    /// Lock-free и без-аллокационная запись в заранее открытый raw `HANDLE` (`WriteFile`).
    pub fn write_raw_handle_lockfree(raw: isize, bytes: &[u8]) -> bool {
        if raw == 0 || raw == INVALID_HANDLE_VALUE.0 as isize || bytes.is_empty() {
            return false;
        }
        let mut written: u32 = 0;
        let len = bytes.len().min(u32::MAX as usize);
        unsafe {
            WriteFile(
                HANDLE(raw as *mut std::ffi::c_void),
                Some(&bytes[..len]),
                Some(&mut written),
                None,
            )
            .is_ok()
        }
    }
}

#[cfg(windows)]
pub mod hwnd {
    use std::ffi::c_void;
    use tauri::WebviewWindow;
    use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND};
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::Security::{
        GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel,
        TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
    };
    use windows::Win32::System::Threading::{
        AttachThreadInput, GetCurrentProcess, GetCurrentThreadId, OpenProcess, OpenProcessToken,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
    use windows::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, BringWindowToTop, GetForegroundWindow, GetWindow,
        GetWindowLongPtrW, GetWindowThreadProcessId, IsIconic, SetForegroundWindow,
        SetWindowLongPtrW, SetWindowPos, ShowWindow, ASFW_ANY, GWL_EXSTYLE, GW_HWNDPREV,
        HWND_TOPMOST, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW,
        SW_RESTORE, SW_SHOWNOACTIVATE, WS_EX_TOPMOST,
    };

    #[derive(Debug, Clone, Copy)]
    pub struct MonitorArea {
        pub monitor_left: i32,
        pub monitor_top: i32,
        pub monitor_width: i32,
        pub monitor_height: i32,
        pub work_left: i32,
        pub work_top: i32,
        pub work_width: i32,
        pub work_height: i32,
        pub scale_factor: f64,
    }

    pub fn from_webview(win: &WebviewWindow) -> Option<HWND> {
        let raw = win.hwnd().ok()?;
        if raw.0.is_null() {
            return None;
        }
        Some(HWND(raw.0))
    }

    pub fn resolve_monitor_for_hwnd(hwnd: HWND) -> Option<MonitorArea> {
        if hwnd.0.is_null() {
            return None;
        }
        let hmon = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
        if hmon.0.is_null() {
            return None;
        }
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !unsafe { GetMonitorInfoW(hmon, &mut info) }.as_bool() {
            return None;
        }
        let mut dpi_x: u32 = 96;
        let mut dpi_y: u32 = 96;
        let scale_factor = unsafe {
            if GetDpiForMonitor(hmon, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y).is_ok()
                && dpi_x >= 96
            {
                (dpi_x as f64 / 96.0).clamp(1.0, 4.0)
            } else {
                1.0
            }
        };
        Some(MonitorArea {
            monitor_left: info.rcMonitor.left,
            monitor_top: info.rcMonitor.top,
            monitor_width: (info.rcMonitor.right - info.rcMonitor.left).max(1),
            monitor_height: (info.rcMonitor.bottom - info.rcMonitor.top).max(1),
            work_left: info.rcWork.left,
            work_top: info.rcWork.top,
            work_width: (info.rcWork.right - info.rcWork.left).max(1),
            work_height: (info.rcWork.bottom - info.rcWork.top).max(1),
            scale_factor,
        })
    }

    /// Выставляет расширенные Win32-стили плавающего окна (`WS_EX_TOPMOST | WS_EX_NOACTIVATE | ...`)
    /// и при необходимости аккуратно переподтверждает Z-порядок без лишнего `SWP_FRAMECHANGED`.
    pub fn apply_floating_ex_style(
        hwnd: HWND,
        required_ex: u32,
        force_frame_changed: bool,
        skip_z_if_already_topmost: bool,
    ) {
        if hwnd.0.is_null() {
            return;
        }
        unsafe {
            let current_ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let next_ex = current_ex | (required_ex as isize);
            let style_changed = next_ex != current_ex;
            if style_changed {
                let _ = SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next_ex);
            }

            let need_z_reassert = if style_changed || force_frame_changed || !skip_z_if_already_topmost
            {
                true
            } else {
                let is_topmost = (current_ex & (WS_EX_TOPMOST.0 as isize)) != 0;
                if !is_topmost {
                    true
                } else {
                    GetWindow(hwnd, GW_HWNDPREV)
                        .map(|prev| !prev.0.is_null())
                        .unwrap_or(false)
                }
            };

            if need_z_reassert {
                let mut flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
                if style_changed || force_frame_changed {
                    flags |= SWP_FRAMECHANGED;
                }
                let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, flags);
            }
        }
    }

    /// Показывает окно через `SW_SHOWNOACTIVATE` без перехвата фокуса у полноэкранных игр.
    pub fn show_no_activate(hwnd: HWND, assert_topmost: bool) {
        if hwnd.0.is_null() {
            return;
        }
        unsafe {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            if assert_topmost {
                let _ = SetWindowPos(
                    hwnd,
                    Some(HWND_TOPMOST),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
                );
            }
        }
    }

    /// Корректно выводит главное окно из трея на передний план, обходя Windows Foreground Lock Timeout (Audit 9.5).
    pub fn bring_window_to_foreground(hwnd: HWND) {
        if hwnd.0.is_null() {
            return;
        }
        unsafe {
            if IsIconic(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_RESTORE);
            }
            let _ = AllowSetForegroundWindow(ASFW_ANY);
            if SetForegroundWindow(hwnd).as_bool() {
                let _ = BringWindowToTop(hwnd);
                return;
            }

            let fg_hwnd = GetForegroundWindow();
            let fg_tid = if !fg_hwnd.0.is_null() {
                GetWindowThreadProcessId(fg_hwnd, None)
            } else {
                0
            };
            let cur_tid = GetCurrentThreadId();
            let attached = fg_tid != 0 && fg_tid != cur_tid && AttachThreadInput(fg_tid, cur_tid, true).as_bool();
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
            if attached {
                let _ = AttachThreadInput(fg_tid, cur_tid, false);
            }
        }
    }

    fn query_token_integrity_rid(process_handle: HANDLE) -> Option<u32> {
        let mut token = HANDLE::default();
        unsafe {
            OpenProcessToken(process_handle, TOKEN_QUERY, &mut token).ok()?;
        }
        let mut needed: u32 = 0;
        let _ = unsafe { GetTokenInformation(token, TokenIntegrityLevel, None, 0, &mut needed) };
        if needed < std::mem::size_of::<TOKEN_MANDATORY_LABEL>() as u32 || needed > 4096 {
            unsafe {
                let _ = CloseHandle(token);
            }
            return None;
        }
        let mut buf: Vec<u64> = vec![0u64; (needed as usize).div_ceil(8)];
        let ok = unsafe {
            GetTokenInformation(
                token,
                TokenIntegrityLevel,
                Some(buf.as_mut_ptr() as *mut c_void),
                (buf.len() * 8) as u32,
                &mut needed,
            )
            .is_ok()
        };
        unsafe {
            let _ = CloseHandle(token);
        }
        if !ok {
            return None;
        }
        let label = unsafe { &*(buf.as_ptr() as *const TOKEN_MANDATORY_LABEL) };
        if label.Label.Sid.0.is_null() {
            return None;
        }
        let count_ptr = unsafe { GetSidSubAuthorityCount(label.Label.Sid) };
        if count_ptr.is_null() {
            return None;
        }
        let count = unsafe { *count_ptr };
        if count == 0 {
            return None;
        }
        let rid_ptr = unsafe { GetSidSubAuthority(label.Label.Sid, (count - 1) as u32) };
        if rid_ptr.is_null() {
            return None;
        }
        Some(unsafe { *rid_ptr })
    }

    /// Возвращает Windows Integrity Level RID (например, 0x2000 = Medium, 0x3000 = High/Admin) для текущего процесса.
    pub fn self_integrity_rid() -> Option<u32> {
        query_token_integrity_rid(unsafe { GetCurrentProcess() })
    }

    /// Детектор несоответствия Integrity Level (UIPI): возвращает `(blocked, fg_pid)`, если активное окно
    /// принадлежит процессу с более высоким уровнем привилегий (например, игра от Администратора, Audit 9.1).
    pub fn detect_foreground_uipi_mismatch() -> (bool, u32) {
        let fg_hwnd = unsafe { GetForegroundWindow() };
        if fg_hwnd.0.is_null() {
            return (false, 0);
        }
        let mut fg_pid: u32 = 0;
        unsafe {
            GetWindowThreadProcessId(fg_hwnd, Some(&mut fg_pid));
        }
        let self_pid = std::process::id();
        if fg_pid == 0 || fg_pid == self_pid {
            return (false, 0);
        }

        let Some(self_rid) = self_integrity_rid() else {
            return (false, fg_pid);
        };
        // Если сама Andromeda уже запущена от Администратора (High >= 0x3000), UIPI не блокирует игры.
        if self_rid >= 0x3000 {
            return (false, fg_pid);
        }

        match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, fg_pid) } {
            Ok(handle) => {
                let target_rid = query_token_integrity_rid(handle);
                unsafe {
                    let _ = CloseHandle(handle);
                }
                match target_rid {
                    // У процесса выше Integrity Level (обычно High = 0x3000 / System = 0x4000) -> UIPI блокирует хуки.
                    Some(rid) => (rid > self_rid, fg_pid),
                    // OpenProcess прошёл, но OpenProcessToken(TOKEN_QUERY) отказал (ACCESS_DENIED на повышенном токене).
                    None => (true, fg_pid),
                }
            }
            // OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION) отказал для чужого интерактивного окна — вероятно, повышенный/PPL процесс.
            Err(_) => (true, fg_pid),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_roundtrip_all_padding_cases() {
        for input in [
            b"".as_slice(),
            b"a",
            b"ab",
            b"abc",
            b"Andromeda-v4.1.0-Win32",
            &[0u8, 1, 2, 254, 255],
        ] {
            let enc = base64_encode(input);
            assert_eq!(base64_decode(&enc).as_deref(), Ok(input));
        }
    }

    #[test]
    fn utc_formatting_known_epoch() {
        assert_eq!(format_utc_stamp(0), "19700101-000000");
        assert_eq!(format_utc_hms_ms(3_661_042), "01:01:01.042");
    }

    #[test]
    fn wide_string_roundtrip() {
        let w = to_wide_null("Andromeda Тест");
        assert_eq!(w.last().copied(), Some(0));
        assert_eq!(wide_slice_to_string(&w), "Andromeda Тест");
    }
}
