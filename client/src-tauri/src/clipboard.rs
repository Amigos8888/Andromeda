use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardAvailability {
    pub has_text: bool,
    pub has_image: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopClipboardContent {
    pub kind: String,
    pub text: Option<String>,
    pub image_base64: Option<String>,
    pub mime_type: Option<String>,
    pub file_name: Option<String>,
}

impl DesktopClipboardContent {
    fn empty() -> Self {
        Self {
            kind: "empty".to_string(),
            text: None,
            image_base64: None,
            mime_type: None,
            file_name: None,
        }
    }
}

#[cfg(all(windows, not(target_os = "android")))]
mod win_clipboard {
    use super::{ClipboardAvailability, DesktopClipboardContent};
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::sync::OnceLock;
    use std::thread;
    use std::time::Duration;
    use windows_sys::Win32::Foundation::{GetLastError, GlobalFree};
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable,
        OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE,
    };

    const CF_TEXT: u32 = 1;
    const CF_DIB: u32 = 8;
    const CF_UNICODETEXT: u32 = 13;
    const CF_DIBV5: u32 = 17;
    const BI_BITFIELDS: u32 = 3;
    const MAX_CLIPBOARD_IMAGE_BYTES: usize = 32 * 1024 * 1024;
    const MAX_CLIPBOARD_TEXT_UTF16_UNITS: usize = 512 * 1024;
    const MAX_CLIPBOARD_WRITE_UTF16_UNITS: usize = 2 * 1024 * 1024;

    static PNG_FORMAT_ID: OnceLock<u32> = OnceLock::new();

    fn png_clipboard_format() -> u32 {
        *PNG_FORMAT_ID.get_or_init(|| {
            let name: Vec<u16> = OsStr::new("PNG")
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            unsafe { RegisterClipboardFormatW(name.as_ptr()) }
        })
    }

    struct ClipboardGuard;

    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }

    fn open_clipboard_with_retry() -> Result<ClipboardGuard, String> {
        let mut last_err = 0u32;
        for attempt in 0..8 {
            let ok = unsafe { OpenClipboard(std::ptr::null_mut()) != 0 };
            if ok {
                return Ok(ClipboardGuard);
            }
            last_err = unsafe { GetLastError() };
            if attempt < 7 {
                thread::sleep(Duration::from_millis(15));
            }
        }
        Err(format!("Win32 OpenClipboard failed (code={last_err})"))
    }

    fn read_clipboard_bytes(format: u32, max_bytes: usize) -> Result<Vec<u8>, String> {
        let handle = unsafe { GetClipboardData(format) };
        if handle.is_null() {
            let code = unsafe { GetLastError() };
            return Err(format!(
                "Win32 GetClipboardData(format={format}) failed (code={code})"
            ));
        }
        let size = unsafe { GlobalSize(handle) };
        if size == 0 {
            return Err(format!("Win32 clipboard payload empty (format={format})"));
        }
        if size > max_bytes {
            return Err(format!(
                "Win32 clipboard payload exceeds limit ({size} > {max_bytes} bytes)"
            ));
        }
        let ptr = unsafe { GlobalLock(handle) };
        if ptr.is_null() {
            let code = unsafe { GetLastError() };
            return Err(format!(
                "Win32 GlobalLock(format={format}) failed (code={code})"
            ));
        }
        let bytes = unsafe { std::slice::from_raw_parts(ptr as *const u8, size).to_vec() };
        unsafe {
            let _ = GlobalUnlock(handle);
        }
        Ok(bytes)
    }

    fn read_u16_le(buf: &[u8], offset: usize) -> Option<u16> {
        let slice = buf.get(offset..offset + 2)?;
        let arr: [u8; 2] = slice.try_into().ok()?;
        Some(u16::from_le_bytes(arr))
    }

    fn read_u32_le(buf: &[u8], offset: usize) -> Option<u32> {
        let slice = buf.get(offset..offset + 4)?;
        let arr: [u8; 4] = slice.try_into().ok()?;
        Some(u32::from_le_bytes(arr))
    }

    /// Оборачивает Windows `CF_DIB` / `CF_DIBV5` в стандартный 14-байтный `BITMAPFILEHEADER` (`image/bmp`),
    /// который затем конвертируется в компактный lossless PNG на стороне WebView.
    fn wrap_dib_as_bmp(dib: &[u8]) -> Option<Vec<u8>> {
        if dib.len() < 40 {
            return None;
        }
        let header_size = read_u32_le(dib, 0)? as usize;
        if header_size < 40 || header_size > dib.len() {
            return None;
        }
        let bit_count = read_u16_le(dib, 14)?;
        let compression = read_u32_le(dib, 16)?;
        let clr_used = read_u32_le(dib, 32)? as usize;

        let color_table_bytes = if header_size == 40 && compression == BI_BITFIELDS {
            12usize
        } else if bit_count <= 8 {
            let entries = if clr_used > 0 {
                clr_used
            } else {
                1usize << (bit_count as usize)
            };
            entries.saturating_mul(4)
        } else {
            clr_used.saturating_mul(4)
        };

        let pixel_offset = 14usize
            .checked_add(header_size)?
            .checked_add(color_table_bytes)?;
        let total_size = 14usize.checked_add(dib.len())?;
        if pixel_offset > total_size || total_size > u32::MAX as usize {
            return None;
        }

        let mut bmp = Vec::with_capacity(total_size);
        bmp.extend_from_slice(b"BM");
        bmp.extend_from_slice(&(total_size as u32).to_le_bytes());
        bmp.extend_from_slice(&0u32.to_le_bytes());
        bmp.extend_from_slice(&(pixel_offset as u32).to_le_bytes());
        bmp.extend_from_slice(dib);
        Some(bmp)
    }

    fn base64_encode(input: &[u8]) -> String {
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
        let mut i = 0;
        while i + 3 <= input.len() {
            let n = ((input[i] as u32) << 16)
                | ((input[i + 1] as u32) << 8)
                | (input[i + 2] as u32);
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

    pub fn check_clipboard_availability() -> ClipboardAvailability {
        let png_fmt = png_clipboard_format();
        let has_text = unsafe {
            IsClipboardFormatAvailable(CF_UNICODETEXT) != 0
                || IsClipboardFormatAvailable(CF_TEXT) != 0
        };
        let has_image = unsafe {
            (png_fmt != 0 && IsClipboardFormatAvailable(png_fmt) != 0)
                || IsClipboardFormatAvailable(CF_DIB) != 0
                || IsClipboardFormatAvailable(CF_DIBV5) != 0
        };
        ClipboardAvailability {
            has_text,
            has_image,
        }
    }

    fn read_clipboard_unicode_text() -> Result<Option<String>, String> {
        if unsafe {
            IsClipboardFormatAvailable(CF_UNICODETEXT) == 0
                && IsClipboardFormatAvailable(CF_TEXT) == 0
        } {
            return Ok(None);
        }
        let handle = unsafe { GetClipboardData(CF_UNICODETEXT) };
        if handle.is_null() {
            let code = unsafe { GetLastError() };
            return Err(format!(
                "Win32 GetClipboardData(CF_UNICODETEXT) failed (code={code})"
            ));
        }
        let size_bytes = unsafe { GlobalSize(handle) };
        let max_units = (size_bytes / 2).min(MAX_CLIPBOARD_TEXT_UTF16_UNITS);
        if max_units == 0 {
            return Ok(None);
        }
        let ptr = unsafe { GlobalLock(handle) };
        if ptr.is_null() {
            let code = unsafe { GetLastError() };
            return Err(format!(
                "Win32 GlobalLock(CF_UNICODETEXT) failed (code={code})"
            ));
        }
        let units = unsafe { std::slice::from_raw_parts(ptr as *const u16, max_units) };
        let nul_pos = units.iter().position(|&u| u == 0).unwrap_or(units.len());
        let text = String::from_utf16_lossy(&units[..nul_pos]);
        unsafe {
            let _ = GlobalUnlock(handle);
        }
        if text.is_empty() {
            Ok(None)
        } else {
            Ok(Some(text))
        }
    }

    pub fn read_desktop_clipboard(text_only: bool) -> Result<DesktopClipboardContent, String> {
        let _guard = open_clipboard_with_retry()?;
        let mut last_read_error: Option<String> = None;

        // Извлекаем текст заранее (если он присутствует одновременно с картинкой,
        // readClipboardText всё равно получит текст без потери данных).
        let text_opt = match read_clipboard_unicode_text() {
            Ok(val) => val,
            Err(err) => {
                last_read_error = Some(err);
                None
            }
        };

        // Для текстовых полей (DesktopInputContextMenu, вход по nsec, добавление друзей)
        // никогда не читаем и не кодируем в base64 многомегабайтные скриншоты CF_DIB / PNG.
        if text_only {
            if let Some(text) = text_opt {
                return Ok(DesktopClipboardContent {
                    kind: "text".to_string(),
                    text: Some(text),
                    image_base64: None,
                    mime_type: None,
                    file_name: None,
                });
            }
            if let Some(err) = last_read_error {
                return Err(err);
            }
            return Ok(DesktopClipboardContent::empty());
        }

        // 1. Оригинальный PNG (браузеры, Discord, Telegram, графические редакторы)
        let png_fmt = png_clipboard_format();
        if png_fmt != 0 && unsafe { IsClipboardFormatAvailable(png_fmt) != 0 } {
            match read_clipboard_bytes(png_fmt, MAX_CLIPBOARD_IMAGE_BYTES) {
                Ok(png_bytes) if png_bytes.len() >= 8 && &png_bytes[..4] == b"\x89PNG" => {
                    return Ok(DesktopClipboardContent {
                        kind: "image".to_string(),
                        text: text_opt,
                        image_base64: Some(base64_encode(&png_bytes)),
                        mime_type: Some("image/png".to_string()),
                        file_name: Some("screenshot.png".to_string()),
                    });
                }
                Ok(_) => {}
                Err(err) => {
                    last_read_error = Some(err);
                }
            }
        }

        // 2. Скриншоты Windows (Win+Shift+S, PrintScreen, Ножницы -> CF_DIB / CF_DIBV5)
        for dib_fmt in [CF_DIB, CF_DIBV5] {
            if unsafe { IsClipboardFormatAvailable(dib_fmt) != 0 } {
                match read_clipboard_bytes(dib_fmt, MAX_CLIPBOARD_IMAGE_BYTES) {
                    Ok(dib_bytes) => {
                        if let Some(bmp_bytes) = wrap_dib_as_bmp(&dib_bytes) {
                            return Ok(DesktopClipboardContent {
                                kind: "image".to_string(),
                                text: text_opt,
                                image_base64: Some(base64_encode(&bmp_bytes)),
                                mime_type: Some("image/bmp".to_string()),
                                file_name: Some("screenshot.bmp".to_string()),
                            });
                        }
                        last_read_error = Some(format!(
                            "Win32 DIB header invalid (format={dib_fmt}, bytes={})",
                            dib_bytes.len()
                        ));
                    }
                    Err(err) => {
                        last_read_error = Some(err);
                    }
                }
            }
        }

        // 3. Обычный текст UTF-16LE (CF_UNICODETEXT; Windows автоматически синтезирует из CF_TEXT)
        if let Some(text) = text_opt {
            return Ok(DesktopClipboardContent {
                kind: "text".to_string(),
                text: Some(text),
                image_base64: None,
                mime_type: None,
                file_name: None,
            });
        }

        if let Some(err) = last_read_error {
            return Err(err);
        }
        Ok(DesktopClipboardContent::empty())
    }

    pub fn write_desktop_clipboard_text(text: &str) -> Result<(), String> {
        let mut utf16: Vec<u16> = text.encode_utf16().collect();
        if utf16.len() > MAX_CLIPBOARD_WRITE_UTF16_UNITS {
            return Err("Clipboard text exceeds maximum supported size".to_string());
        }
        utf16.push(0);
        let byte_len = utf16
            .len()
            .checked_mul(std::mem::size_of::<u16>())
            .ok_or_else(|| "Clipboard buffer size overflow".to_string())?;

        let _guard = open_clipboard_with_retry()?;

        if unsafe { EmptyClipboard() == 0 } {
            let code = unsafe { GetLastError() };
            return Err(format!("Win32 EmptyClipboard failed (code={code})"));
        }

        let hmem = unsafe { GlobalAlloc(GMEM_MOVEABLE, byte_len) };
        if hmem.is_null() {
            let code = unsafe { GetLastError() };
            return Err(format!("Win32 GlobalAlloc failed (code={code})"));
        }

        let ptr = unsafe { GlobalLock(hmem) };
        if ptr.is_null() {
            let code = unsafe { GetLastError() };
            unsafe {
                let _ = GlobalFree(hmem);
            }
            return Err(format!("Win32 GlobalLock failed (code={code})"));
        }

        unsafe {
            std::ptr::copy_nonoverlapping(utf16.as_ptr(), ptr as *mut u16, utf16.len());
            let _ = GlobalUnlock(hmem);
        }

        let set_res = unsafe { SetClipboardData(CF_UNICODETEXT, hmem) };
        if set_res.is_null() {
            let code = unsafe { GetLastError() };
            unsafe {
                let _ = GlobalFree(hmem);
            }
            return Err(format!(
                "Win32 SetClipboardData(CF_UNICODETEXT) failed (code={code})"
            ));
        }

        // После успешного SetClipboardData памятью владеет система — GlobalFree вызывать нельзя.
        Ok(())
    }
}

pub fn check_clipboard_availability() -> ClipboardAvailability {
    #[cfg(all(windows, not(target_os = "android")))]
    {
        win_clipboard::check_clipboard_availability()
    }

    #[cfg(not(all(windows, not(target_os = "android"))))]
    {
        ClipboardAvailability {
            has_text: false,
            has_image: false,
        }
    }
}

pub fn read_desktop_clipboard(text_only: bool) -> Result<DesktopClipboardContent, String> {
    #[cfg(all(windows, not(target_os = "android")))]
    {
        win_clipboard::read_desktop_clipboard(text_only)
    }

    #[cfg(not(all(windows, not(target_os = "android"))))]
    {
        let _ = text_only;
        Ok(DesktopClipboardContent::empty())
    }
}

pub fn write_desktop_clipboard_text(text: &str) -> Result<(), String> {
    #[cfg(all(windows, not(target_os = "android")))]
    {
        win_clipboard::write_desktop_clipboard_text(text)
    }

    #[cfg(not(all(windows, not(target_os = "android"))))]
    {
        let _ = text;
        Err("Native desktop clipboard write is only supported on Windows".to_string())
    }
}
