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
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
        RegisterClipboardFormatW,
    };
    use windows_sys::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

    const CF_DIB: u32 = 8;
    const CF_UNICODETEXT: u32 = 13;
    const CF_DIBV5: u32 = 17;
    const BI_BITFIELDS: u32 = 3;
    const MAX_CLIPBOARD_IMAGE_BYTES: usize = 32 * 1024 * 1024;
    const MAX_CLIPBOARD_TEXT_UTF16_UNITS: usize = 512 * 1024;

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

    fn open_clipboard_with_retry() -> Option<ClipboardGuard> {
        for attempt in 0..4 {
            let ok = unsafe { OpenClipboard(std::ptr::null_mut()) != 0 };
            if ok {
                return Some(ClipboardGuard);
            }
            if attempt < 3 {
                thread::sleep(Duration::from_millis(8));
            }
        }
        None
    }

    fn read_clipboard_bytes(format: u32, max_bytes: usize) -> Option<Vec<u8>> {
        let handle = unsafe { GetClipboardData(format) };
        if handle.is_null() {
            return None;
        }
        let size = unsafe { GlobalSize(handle) };
        if size == 0 || size > max_bytes {
            return None;
        }
        let ptr = unsafe { GlobalLock(handle) };
        if ptr.is_null() {
            return None;
        }
        let bytes = unsafe { std::slice::from_raw_parts(ptr as *const u8, size).to_vec() };
        unsafe {
            let _ = GlobalUnlock(handle);
        }
        Some(bytes)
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

        let pixel_offset = 14usize.checked_add(header_size)?.checked_add(color_table_bytes)?;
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
        let has_text = unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT) != 0 };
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

    pub fn read_desktop_clipboard() -> DesktopClipboardContent {
        let Some(_guard) = open_clipboard_with_retry() else {
            return DesktopClipboardContent::empty();
        };

        // 1. Оригинальный PNG (браузеры, Discord, Telegram, графические редакторы)
        let png_fmt = png_clipboard_format();
        if png_fmt != 0 && unsafe { IsClipboardFormatAvailable(png_fmt) != 0 } {
            if let Some(png_bytes) = read_clipboard_bytes(png_fmt, MAX_CLIPBOARD_IMAGE_BYTES) {
                if png_bytes.len() >= 8 && &png_bytes[..4] == b"\x89PNG" {
                    return DesktopClipboardContent {
                        kind: "image".to_string(),
                        text: None,
                        image_base64: Some(base64_encode(&png_bytes)),
                        mime_type: Some("image/png".to_string()),
                        file_name: Some("screenshot.png".to_string()),
                    };
                }
            }
        }

        // 2. Скриншоты Windows (Win+Shift+S, PrintScreen, Ножницы -> CF_DIB / CF_DIBV5)
        for dib_fmt in [CF_DIB, CF_DIBV5] {
            if unsafe { IsClipboardFormatAvailable(dib_fmt) != 0 } {
                if let Some(dib_bytes) = read_clipboard_bytes(dib_fmt, MAX_CLIPBOARD_IMAGE_BYTES) {
                    if let Some(bmp_bytes) = wrap_dib_as_bmp(&dib_bytes) {
                        return DesktopClipboardContent {
                            kind: "image".to_string(),
                            text: None,
                            image_base64: Some(base64_encode(&bmp_bytes)),
                            mime_type: Some("image/bmp".to_string()),
                            file_name: Some("screenshot.bmp".to_string()),
                        };
                    }
                }
            }
        }

        // 3. Обычный текст UTF-16LE (CF_UNICODETEXT)
        if unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT) != 0 } {
            let handle = unsafe { GetClipboardData(CF_UNICODETEXT) };
            if !handle.is_null() {
                let size_bytes = unsafe { GlobalSize(handle) };
                let max_units = (size_bytes / 2).min(MAX_CLIPBOARD_TEXT_UTF16_UNITS);
                if max_units > 0 {
                    let ptr = unsafe { GlobalLock(handle) };
                    if !ptr.is_null() {
                        let units =
                            unsafe { std::slice::from_raw_parts(ptr as *const u16, max_units) };
                        let nul_pos = units.iter().position(|&u| u == 0).unwrap_or(units.len());
                        let text = String::from_utf16_lossy(&units[..nul_pos]);
                        unsafe {
                            let _ = GlobalUnlock(handle);
                        }
                        if !text.is_empty() {
                            return DesktopClipboardContent {
                                kind: "text".to_string(),
                                text: Some(text),
                                image_base64: None,
                                mime_type: None,
                                file_name: None,
                            };
                        }
                    }
                }
            }
        }

        DesktopClipboardContent::empty()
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

pub fn read_desktop_clipboard() -> DesktopClipboardContent {
    #[cfg(all(windows, not(target_os = "android")))]
    {
        win_clipboard::read_desktop_clipboard()
    }

    #[cfg(not(all(windows, not(target_os = "android"))))]
    {
        DesktopClipboardContent::empty()
    }
}
