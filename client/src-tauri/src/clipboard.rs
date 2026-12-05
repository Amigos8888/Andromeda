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

#[cfg(windows)]
mod win_clipboard {
    use super::{ClipboardAvailability, DesktopClipboardContent};
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::OnceLock;
    use std::thread;
    use std::time::Duration;
    use windows_sys::Win32::Foundation::{GetLastError, GlobalFree, HWND};
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, GetClipboardData, GetClipboardSequenceNumber,
        IsClipboardFormatAvailable, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE,
    };

    const CF_TEXT: u32 = 1;
    const CF_DIB: u32 = 8;
    const CF_UNICODETEXT: u32 = 13;
    const CF_DIBV5: u32 = 17;
    const BI_RGB: u32 = 0;
    const BI_BITFIELDS: u32 = 3;
    // Повышенный лимит 64 МБ для 4K/5K/Ultrawide скриншотов CF_DIB до сжатия в PNG (Audit 2.8)
    const MAX_CLIPBOARD_IMAGE_BYTES: usize = 64 * 1024 * 1024;
    const MAX_CLIPBOARD_PNG_DIMENSION: usize = 16_384;
    const MAX_CLIPBOARD_TEXT_UTF16_UNITS: usize = 512 * 1024;
    const MAX_CLIPBOARD_WRITE_UTF16_UNITS: usize = 2 * 1024 * 1024;
    const SENSITIVE_CLIPBOARD_TTL_SECS: u64 = 45;

    static PNG_FORMAT_ID: OnceLock<u32> = OnceLock::new();
    static EXCLUDE_MONITOR_FORMAT_ID: OnceLock<u32> = OnceLock::new();
    static CLIPBOARD_HISTORY_FORMAT_ID: OnceLock<u32> = OnceLock::new();
    static CLOUD_CLIPBOARD_FORMAT_ID: OnceLock<u32> = OnceLock::new();
    static SENSITIVE_CLEAR_GEN: AtomicU64 = AtomicU64::new(0);

    fn register_format_wide(name: &str) -> u32 {
        let wide: Vec<u16> = OsStr::new(name)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        unsafe { RegisterClipboardFormatW(wide.as_ptr()) }
    }

    fn png_clipboard_format() -> u32 {
        *PNG_FORMAT_ID.get_or_init(|| register_format_wide("PNG"))
    }

    fn exclude_monitor_format() -> u32 {
        *EXCLUDE_MONITOR_FORMAT_ID
            .get_or_init(|| register_format_wide("ExcludeClipboardContentFromMonitorProcessing"))
    }

    fn clipboard_history_format() -> u32 {
        *CLIPBOARD_HISTORY_FORMAT_ID
            .get_or_init(|| register_format_wide("CanIncludeInClipboardHistory"))
    }

    fn cloud_clipboard_format() -> u32 {
        *CLOUD_CLIPBOARD_FORMAT_ID
            .get_or_init(|| register_format_wide("CanUploadClipboardContentToCloud"))
    }

    struct ClipboardGuard;

    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }

    // INVARIANT: Pass a valid process HWND into OpenClipboard so EmptyClipboard owns the clipboard properly (Audit 9.3).
    fn open_clipboard_with_retry(owner_hwnd: Option<isize>) -> Result<ClipboardGuard, String> {
        let hwnd = owner_hwnd
            .filter(|&raw| raw != 0)
            .map(|raw| raw as HWND)
            .unwrap_or(std::ptr::null_mut());
        let mut last_err = 0u32;
        for attempt in 0..8 {
            let ok = unsafe { OpenClipboard(hwnd) != 0 };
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

    fn set_clipboard_dword_format(format: u32, value: u32) {
        if format == 0 {
            return;
        }
        let hmem = unsafe { GlobalAlloc(GMEM_MOVEABLE, std::mem::size_of::<u32>()) };
        if hmem.is_null() {
            return;
        }
        let ptr = unsafe { GlobalLock(hmem) };
        if ptr.is_null() {
            unsafe {
                let _ = GlobalFree(hmem);
            }
            return;
        }
        unsafe {
            std::ptr::copy_nonoverlapping(
                value.to_le_bytes().as_ptr(),
                ptr as *mut u8,
                std::mem::size_of::<u32>(),
            );
            let _ = GlobalUnlock(hmem);
        }
        let set_res = unsafe { SetClipboardData(format, hmem) };
        if set_res.is_null() {
            unsafe {
                let _ = GlobalFree(hmem);
            }
        }
    }

    fn schedule_sensitive_clipboard_clear(expected_seq: u32, owner_hwnd: Option<isize>) {
        let my_gen = SENSITIVE_CLEAR_GEN
            .fetch_add(1, Ordering::AcqRel)
            .wrapping_add(1);
        let _ = thread::Builder::new()
            .name("andromeda-clipboard-clear".into())
            .spawn(move || {
                let steps = SENSITIVE_CLIPBOARD_TTL_SECS * 2;
                for _ in 0..steps {
                    thread::sleep(Duration::from_millis(500));
                    if SENSITIVE_CLEAR_GEN.load(Ordering::Acquire) != my_gen
                        || crate::is_app_shutting_down()
                    {
                        return;
                    }
                    let cur_seq = unsafe { GetClipboardSequenceNumber() };
                    if cur_seq != expected_seq {
                        return;
                    }
                }
                if SENSITIVE_CLEAR_GEN.load(Ordering::Acquire) != my_gen {
                    return;
                }
                let cur_seq = unsafe { GetClipboardSequenceNumber() };
                if cur_seq != expected_seq {
                    return;
                }
                if let Ok(_guard) = open_clipboard_with_retry(owner_hwnd) {
                    let seq_inside = unsafe { GetClipboardSequenceNumber() };
                    if seq_inside == expected_seq {
                        unsafe {
                            let _ = EmptyClipboard();
                        }
                    }
                }
            });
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

    fn read_i32_le(buf: &[u8], offset: usize) -> Option<i32> {
        let slice = buf.get(offset..offset + 4)?;
        let arr: [u8; 4] = slice.try_into().ok()?;
        Some(i32::from_le_bytes(arr))
    }

    #[inline(always)]
    fn extract_masked_channel(word: u32, mask: u32) -> u8 {
        if mask == 0 {
            return 0;
        }
        let shift = mask.trailing_zeros();
        let max_val = mask >> shift;
        if max_val == 0 {
            return 0;
        }
        let raw = (word & mask) >> shift;
        if max_val == 255 {
            raw as u8
        } else {
            ((raw as u64 * 255 + (max_val as u64 / 2)) / (max_val as u64)) as u8
        }
    }

    /// Конвертирует Windows `CF_DIB` / `CF_DIBV5` (24/32 bpp, BI_RGB / BI_BITFIELDS) напрямую в PNG
    /// на стороне Rust, устраняя 160 МБ пик сырого BMP+Base64 при копировании 4K-скриншотов (Audit 2.8).
    pub(super) fn encode_dib_to_png(dib: &[u8]) -> Option<Vec<u8>> {
        if dib.len() < 40 {
            return None;
        }
        let header_size = read_u32_le(dib, 0)? as usize;
        if header_size < 40 || header_size > dib.len() {
            return None;
        }
        let raw_w = read_i32_le(dib, 4)?;
        let raw_h = read_i32_le(dib, 8)?;
        if raw_w <= 0 || raw_h == 0 {
            return None;
        }
        let width = raw_w as usize;
        let top_down = raw_h < 0;
        let height = raw_h.unsigned_abs() as usize;
        if width > MAX_CLIPBOARD_PNG_DIMENSION || height > MAX_CLIPBOARD_PNG_DIMENSION {
            return None;
        }

        let bit_count = read_u16_le(dib, 14)?;
        let compression = read_u32_le(dib, 16)?;
        let clr_used = read_u32_le(dib, 32)? as usize;

        if !matches!(bit_count, 24 | 32) {
            return None;
        }
        if compression != BI_RGB && !(bit_count == 32 && compression == BI_BITFIELDS) {
            return None;
        }

        let (r_mask, g_mask, b_mask, a_mask, mask_extra_bytes) =
            if bit_count == 32 && compression == BI_BITFIELDS {
                let (mask_off, extra) = if header_size == 40 {
                    (40usize, 12usize)
                } else if header_size >= 52 {
                    (40usize, 0usize)
                } else {
                    return None;
                };
                let rm = read_u32_le(dib, mask_off)?;
                let gm = read_u32_le(dib, mask_off + 4)?;
                let bm = read_u32_le(dib, mask_off + 8)?;
                let am = if header_size >= 56 {
                    read_u32_le(dib, 52).unwrap_or(0)
                } else {
                    0
                };
                (rm, gm, bm, am, extra)
            } else {
                (0x00FF_0000u32, 0x0000_FF00u32, 0x0000_00FFu32, 0xFF00_0000u32, 0usize)
            };

        let pixel_offset = header_size
            .checked_add(mask_extra_bytes)?
            .checked_add(clr_used.saturating_mul(4))?;
        let row_bytes = width.checked_mul((bit_count / 8) as usize)?;
        let row_stride = (row_bytes + 3) & !3;
        let total_pixel_bytes = row_stride.checked_mul(height)?;
        if pixel_offset.checked_add(total_pixel_bytes)? > dib.len() {
            return None;
        }
        let pixels = &dib[pixel_offset..pixel_offset + total_pixel_bytes];

        let standard_bgra32 = bit_count == 32
            && r_mask == 0x00FF_0000
            && g_mask == 0x0000_FF00
            && b_mask == 0x0000_00FF;

        // В Windows CF_DIB скриншотах альфа-канал часто заполнен 0x00 (непрозрачный экран);
        // кодируем как RGBA только при наличии смешанной альфы, иначе — компактный RGB.
        let use_alpha = if bit_count == 32 && a_mask != 0 {
            let mut saw_zero = false;
            let mut saw_nonzero = false;
            let mut saw_partial = false;
            let step = (width * height / 4096).max(1);
            let mut idx = 0usize;
            while idx < width * height {
                let py = idx / width;
                let px = idx % width;
                let off = py * row_stride + px * 4;
                let a = if standard_bgra32 {
                    pixels[off + 3]
                } else {
                    let word = u32::from_le_bytes([
                        pixels[off],
                        pixels[off + 1],
                        pixels[off + 2],
                        pixels[off + 3],
                    ]);
                    extract_masked_channel(word, a_mask)
                };
                if a == 0 {
                    saw_zero = true;
                } else if a == 255 {
                    saw_nonzero = true;
                } else {
                    saw_partial = true;
                    break;
                }
                if saw_zero && saw_nonzero {
                    break;
                }
                idx += step;
            }
            saw_partial || (saw_zero && saw_nonzero)
        } else {
            false
        };

        let out_bpp = if use_alpha { 4usize } else { 3usize };
        let mut raw_img = vec![0u8; width.checked_mul(height)?.checked_mul(out_bpp)?];

        for dst_y in 0..height {
            let src_y = if top_down { dst_y } else { height - 1 - dst_y };
            let src_row = &pixels[src_y * row_stride..src_y * row_stride + row_bytes];
            let dst_row = &mut raw_img[dst_y * width * out_bpp..(dst_y + 1) * width * out_bpp];

            if bit_count == 24 {
                for x in 0..width {
                    let s = x * 3;
                    let d = x * 3;
                    dst_row[d] = src_row[s + 2];
                    dst_row[d + 1] = src_row[s + 1];
                    dst_row[d + 2] = src_row[s];
                }
            } else if standard_bgra32 {
                if use_alpha {
                    for x in 0..width {
                        let s = x * 4;
                        let d = x * 4;
                        dst_row[d] = src_row[s + 2];
                        dst_row[d + 1] = src_row[s + 1];
                        dst_row[d + 2] = src_row[s];
                        dst_row[d + 3] = src_row[s + 3];
                    }
                } else {
                    for x in 0..width {
                        let s = x * 4;
                        let d = x * 3;
                        dst_row[d] = src_row[s + 2];
                        dst_row[d + 1] = src_row[s + 1];
                        dst_row[d + 2] = src_row[s];
                    }
                }
            } else {
                for x in 0..width {
                    let s = x * 4;
                    let word = u32::from_le_bytes([
                        src_row[s],
                        src_row[s + 1],
                        src_row[s + 2],
                        src_row[s + 3],
                    ]);
                    let d = x * out_bpp;
                    dst_row[d] = extract_masked_channel(word, r_mask);
                    dst_row[d + 1] = extract_masked_channel(word, g_mask);
                    dst_row[d + 2] = extract_masked_channel(word, b_mask);
                    if use_alpha {
                        dst_row[d + 3] = extract_masked_channel(word, a_mask);
                    }
                }
            }
        }

        let mut png_out = Vec::with_capacity((raw_img.len() / 6).max(4096));
        {
            let mut encoder = png::Encoder::new(&mut png_out, width as u32, height as u32);
            encoder.set_color(if use_alpha {
                png::ColorType::Rgba
            } else {
                png::ColorType::Rgb
            });
            encoder.set_depth(png::BitDepth::Eight);
            encoder.set_compression(png::Compression::Fast);
            encoder.set_filter(png::Filter::Sub);
            let mut writer = encoder.write_header().ok()?;
            writer.write_image_data(&raw_img).ok()?;
        }
        Some(png_out)
    }

    /// Оборачивает Windows `CF_DIB` / `CF_DIBV5` в стандартный 14-байтный `BITMAPFILEHEADER` (`image/bmp`)
    /// как резервный путь для экзотических палитровых DIB.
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

    pub fn read_desktop_clipboard(
        text_only: bool,
        owner_hwnd: Option<isize>,
    ) -> Result<DesktopClipboardContent, String> {
        let _guard = open_clipboard_with_retry(owner_hwnd)?;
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
        // Кодируем напрямую в PNG на стороне Rust, избегая 160 МБ пика BMP+Base64 (Audit 2.8).
        for dib_fmt in [CF_DIBV5, CF_DIB] {
            if unsafe { IsClipboardFormatAvailable(dib_fmt) != 0 } {
                match read_clipboard_bytes(dib_fmt, MAX_CLIPBOARD_IMAGE_BYTES) {
                    Ok(dib_bytes) => {
                        if let Some(png_bytes) = encode_dib_to_png(&dib_bytes) {
                            return Ok(DesktopClipboardContent {
                                kind: "image".to_string(),
                                text: text_opt,
                                image_base64: Some(base64_encode(&png_bytes)),
                                mime_type: Some("image/png".to_string()),
                                file_name: Some("screenshot.png".to_string()),
                            });
                        }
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

    pub fn write_desktop_clipboard_text(
        text: &str,
        sensitive: bool,
        owner_hwnd: Option<isize>,
    ) -> Result<(), String> {
        let mut utf16: Vec<u16> = text.encode_utf16().collect();
        if utf16.len() > MAX_CLIPBOARD_WRITE_UTF16_UNITS {
            return Err("Clipboard text exceeds maximum supported size".to_string());
        }
        utf16.push(0);
        let byte_len = utf16
            .len()
            .checked_mul(std::mem::size_of::<u16>())
            .ok_or_else(|| "Clipboard buffer size overflow".to_string())?;

        let seq_after_write = {
            let _guard = open_clipboard_with_retry(owner_hwnd)?;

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

            // INVARIANT: Sensitive secrets (nsec) MUST set ExcludeClipboardContentFromMonitorProcessing
            // and CanIncludeInClipboardHistory = 0 and auto-clear after 45s (Audit 10.5).
            if sensitive {
                set_clipboard_dword_format(exclude_monitor_format(), 0);
                set_clipboard_dword_format(clipboard_history_format(), 0);
                set_clipboard_dword_format(cloud_clipboard_format(), 0);
            }

            // Затираем временный буфер UTF-16 с секретом в памяти
            if sensitive {
                for unit in &mut utf16 {
                    unsafe {
                        std::ptr::write_volatile(unit, 0);
                    }
                }
            }

            unsafe { GetClipboardSequenceNumber() }
        };

        if sensitive {
            schedule_sensitive_clipboard_clear(seq_after_write, owner_hwnd);
        } else {
            // Обычное копирование отменяет ранее запланированную очистку секрета
            SENSITIVE_CLEAR_GEN.fetch_add(1, Ordering::AcqRel);
        }

        // После успешного SetClipboardData памятью владеет система — GlobalFree вызывать нельзя.
        Ok(())
    }
}

pub fn check_clipboard_availability() -> ClipboardAvailability {
    #[cfg(windows)]
    {
        win_clipboard::check_clipboard_availability()
    }

    #[cfg(not(windows))]
    {
        ClipboardAvailability {
            has_text: false,
            has_image: false,
        }
    }
}

pub fn read_desktop_clipboard(
    text_only: bool,
    owner_hwnd: Option<isize>,
) -> Result<DesktopClipboardContent, String> {
    #[cfg(windows)]
    {
        win_clipboard::read_desktop_clipboard(text_only, owner_hwnd)
    }

    #[cfg(not(windows))]
    {
        let _ = (text_only, owner_hwnd);
        Ok(DesktopClipboardContent::empty())
    }
}

pub fn write_desktop_clipboard_text(
    text: &str,
    sensitive: bool,
    owner_hwnd: Option<isize>,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        win_clipboard::write_desktop_clipboard_text(text, sensitive, owner_hwnd)
    }

    #[cfg(not(windows))]
    {
        let _ = (text, sensitive, owner_hwnd);
        Err("Native desktop clipboard write is only supported on Windows".to_string())
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::win_clipboard::encode_dib_to_png;

    #[test]
    fn encodes_32bpp_and_24bpp_dib_to_valid_png() {
        // 2x2 32bpp bottom-up BITMAPINFOHEADER
        let mut dib32 = vec![0u8; 40 + 2 * 2 * 4];
        dib32[0..4].copy_from_slice(&40u32.to_le_bytes());
        dib32[4..8].copy_from_slice(&2i32.to_le_bytes());
        dib32[8..12].copy_from_slice(&2i32.to_le_bytes());
        dib32[12..14].copy_from_slice(&1u16.to_le_bytes());
        dib32[14..16].copy_from_slice(&32u16.to_le_bytes());
        // Pixel BGRA = (10, 20, 30, 0)
        for px in dib32[40..].as_chunks_mut::<4>().0 {
            px.copy_from_slice(&[10, 20, 30, 0]);
        }
        let png32 = encode_dib_to_png(&dib32);
        assert!(png32.as_ref().is_some_and(|b| b.starts_with(b"\x89PNG\r\n\x1a\n")));

        // 2x2 24bpp top-down BITMAPINFOHEADER (row stride = 8 bytes)
        let mut dib24 = vec![0u8; 40 + 8 * 2];
        dib24[0..4].copy_from_slice(&40u32.to_le_bytes());
        dib24[4..8].copy_from_slice(&2i32.to_le_bytes());
        dib24[8..12].copy_from_slice(&(-2i32).to_le_bytes());
        dib24[12..14].copy_from_slice(&1u16.to_le_bytes());
        dib24[14..16].copy_from_slice(&24u16.to_le_bytes());
        let png24 = encode_dib_to_png(&dib24);
        assert!(png24.as_ref().is_some_and(|b| b.starts_with(b"\x89PNG\r\n\x1a\n")));
    }
}
