use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureMonitor {
    pub id: String,
    pub hmonitor: isize,
    pub name: String,
    pub width: i32,
    pub height: i32,
    pub is_primary: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureWindow {
    pub hwnd: isize,
    pub pid: u32,
    pub title: String,
    pub process_name: String,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureSourcesResponse {
    pub monitors: Vec<CaptureMonitor>,
    pub windows: Vec<CaptureWindow>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureThumbnailItem {
    pub id: String,
    pub data_url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureThumbnailsResponse {
    pub monitors: Vec<CaptureThumbnailItem>,
    pub windows: Vec<CaptureThumbnailItem>,
}

/// Возвращает список активных мониторов и видимых окон игр/приложений для нативного Rust-захвата.
#[cfg(windows)]
pub fn enumerate_capture_sources() -> CaptureSourcesResponse {
    CaptureSourcesResponse {
        monitors: enumerate_monitors(),
        windows: enumerate_windows(),
    }
}

#[cfg(not(windows))]
pub fn enumerate_capture_sources() -> CaptureSourcesResponse {
    CaptureSourcesResponse {
        monitors: Vec::new(),
        windows: Vec::new(),
    }
}

/// Захватывает лёгкие миниатюры (240×135 PNG) указанных мониторов и окон для превью в `StreamConfigModal` (Audit 12.3).
#[cfg(windows)]
pub fn capture_source_thumbnails(
    hmonitors: Vec<isize>,
    hwnds: Vec<isize>,
) -> CaptureThumbnailsResponse {
    let mut monitors = Vec::with_capacity(hmonitors.len());
    for hm in hmonitors.into_iter().take(6) {
        if let Some(data_url) = capture_monitor_thumbnail(hm) {
            monitors.push(CaptureThumbnailItem {
                id: hm.to_string(),
                data_url,
            });
        }
    }

    let mut windows = Vec::with_capacity(hwnds.len().min(16));
    for hw in hwnds.into_iter().take(16) {
        if let Some(data_url) = capture_window_thumbnail(hw) {
            windows.push(CaptureThumbnailItem {
                id: hw.to_string(),
                data_url,
            });
        }
    }

    CaptureThumbnailsResponse { monitors, windows }
}

#[cfg(not(windows))]
pub fn capture_source_thumbnails(
    _hmonitors: Vec<isize>,
    _hwnds: Vec<isize>,
) -> CaptureThumbnailsResponse {
    CaptureThumbnailsResponse {
        monitors: Vec::new(),
        windows: Vec::new(),
    }
}

#[cfg(windows)]
fn enumerate_monitors() -> Vec<CaptureMonitor> {
    use crate::win_util::wide_slice_to_string;
    use windows::core::BOOL;
    use windows::Win32::Foundation::{LPARAM, RECT};
    use windows::Win32::Graphics::Gdi::{
        EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO, MONITORINFOEXW,
    };

    const MONITORINFOF_PRIMARY: u32 = 1;

    unsafe extern "system" fn callback(
        hmonitor: HMONITOR,
        _hdc: HDC,
        _rect: *mut RECT,
        lparam: LPARAM,
    ) -> BOOL {
        let monitors = &mut *(lparam.0 as *mut Vec<CaptureMonitor>);
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;

        if GetMonitorInfoW(hmonitor, &mut info as *mut MONITORINFOEXW as *mut MONITORINFO).as_bool()
        {
            let rc = info.monitorInfo.rcMonitor;
            let width = (rc.right - rc.left).abs();
            let height = (rc.bottom - rc.top).abs();
            let is_primary = (info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY) != 0;

            let raw_name = wide_slice_to_string(&info.szDevice);
            let index = monitors.len() + 1;
            let display_name = if is_primary {
                format!("Экран {} (Основной)", index)
            } else {
                format!("Экран {}", index)
            };

            monitors.push(CaptureMonitor {
                id: raw_name,
                hmonitor: hmonitor.0 as isize,
                name: display_name,
                width,
                height,
                is_primary,
            });
        }
        BOOL(1)
    }

    let mut monitors: Vec<CaptureMonitor> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            None,
            None,
            Some(callback),
            LPARAM(&mut monitors as *mut Vec<CaptureMonitor> as isize),
        );
    }
    monitors
}

#[cfg(windows)]
fn enumerate_windows() -> Vec<CaptureWindow> {
    use std::ffi::c_void;
    use windows::core::{BOOL, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use windows::Win32::System::Threading::{
        GetCurrentProcessId, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetShellWindow, GetWindowLongW, GetWindowRect, GetWindowTextLengthW,
        GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible, GWL_EXSTYLE, WS_EX_TOOLWINDOW,
    };

    struct EnumState {
        shell_hwnd: HWND,
        self_pid: u32,
        windows: Vec<CaptureWindow>,
    }

    unsafe fn get_process_exe_name(pid: u32) -> String {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return String::new();
        };
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_FORMAT(0),
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
        .is_ok();
        let _ = CloseHandle(handle);
        if !ok || len == 0 {
            return String::new();
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        full.rsplit(['\\', '/']).next().unwrap_or(&full).to_string()
    }

    unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam.0 as *mut EnumState);
        if hwnd == state.shell_hwnd || !IsWindowVisible(hwnd).as_bool() {
            return BOOL(1);
        }

        // Исключаем скрытые служебные и UWP-cloaked окна Windows 10/11
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if (ex_style & WS_EX_TOOLWINDOW.0) != 0 {
            return BOOL(1);
        }

        let mut cloaked: u32 = 0;
        let hr = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut c_void,
            std::mem::size_of::<u32>() as u32,
        );
        if hr.is_ok() && cloaked != 0 {
            return BOOL(1);
        }

        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        // Никогда не предлагаем окно самого процесса Andromeda для захвата
        if pid == state.self_pid {
            return BOOL(1);
        }

        let title_len = GetWindowTextLengthW(hwnd);
        if title_len <= 0 {
            return BOOL(1);
        }

        let mut title_buf = vec![0u16; (title_len + 1) as usize];
        let copied = GetWindowTextW(hwnd, &mut title_buf);
        if copied <= 0 {
            return BOOL(1);
        }
        let title = String::from_utf16_lossy(&title_buf[..copied as usize])
            .trim()
            .to_string();
        if title.is_empty() || title == "Program Manager" {
            return BOOL(1);
        }

        let mut rect = RECT::default();
        if GetWindowRect(hwnd, &mut rect).is_err() {
            return BOOL(1);
        }
        let width = rect.right - rect.left;
        let height = rect.bottom - rect.top;
        if width < 160 || height < 120 {
            return BOOL(1);
        }

        let process_name = if pid != 0 {
            get_process_exe_name(pid)
        } else {
            String::new()
        };

        state.windows.push(CaptureWindow {
            hwnd: hwnd.0 as isize,
            pid,
            title,
            process_name,
            width,
            height,
        });
        BOOL(1)
    }

    let mut state = EnumState {
        shell_hwnd: unsafe { GetShellWindow() },
        self_pid: unsafe { GetCurrentProcessId() },
        windows: Vec::new(),
    };

    unsafe {
        let _ = EnumWindows(
            Some(callback),
            LPARAM(&mut state as *mut EnumState as isize),
        );
    }

    state.windows
}

#[cfg(windows)]
fn encode_bgra_topdown_to_data_url(bgra: &[u8], width: u32, height: u32) -> Option<String> {
    let pixel_count = (width as usize).checked_mul(height as usize)?;
    if bgra.len() < pixel_count.checked_mul(4)? {
        return None;
    }
    let mut rgb = vec![0u8; pixel_count.checked_mul(3)?];
    for i in 0..pixel_count {
        let s = i * 4;
        let d = i * 3;
        rgb[d] = bgra[s + 2];
        rgb[d + 1] = bgra[s + 1];
        rgb[d + 2] = bgra[s];
    }

    let mut png_bytes = Vec::with_capacity(8_192);
    {
        let mut encoder = png::Encoder::new(&mut png_bytes, width, height);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        encoder.set_filter(png::Filter::Sub);
        let mut writer = encoder.write_header().ok()?;
        writer.write_image_data(&rgb).ok()?;
    }
    Some(format!(
        "data:image/png;base64,{}",
        crate::win_util::base64_encode(&png_bytes)
    ))
}

#[cfg(windows)]
fn compute_thumb_dims(src_w: i32, src_h: i32) -> Option<(u32, u32)> {
    if src_w < 32 || src_h < 32 {
        return None;
    }
    const MAX_W: f64 = 240.0;
    const MAX_H: f64 = 135.0;
    let scale = (MAX_W / src_w as f64).min(MAX_H / src_h as f64).min(1.0);
    let w = ((src_w as f64 * scale).round() as u32).clamp(32, 240);
    let h = ((src_h as f64 * scale).round() as u32).clamp(24, 135);
    Some((w, h))
}

#[cfg(windows)]
fn capture_rect_from_dc_to_thumbnail(
    src_dc: windows::Win32::Graphics::Gdi::HDC,
    src_x: i32,
    src_y: i32,
    src_w: i32,
    src_h: i32,
) -> Option<String> {
    use std::ffi::c_void;
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, SelectObject,
        SetBrushOrgEx, SetStretchBltMode, StretchBlt, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
        DIB_RGB_COLORS, HALFTONE, SRCCOPY,
    };

    let (dst_w, dst_h) = compute_thumb_dims(src_w, src_h)?;

    unsafe {
        let mem_dc = CreateCompatibleDC(Some(src_dc));
        if mem_dc.0.is_null() {
            return None;
        }

        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: dst_w as i32,
                biHeight: -(dst_h as i32), // top-down DIB
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };

        let mut bits: *mut c_void = std::ptr::null_mut();
        let Ok(hbmp) = CreateDIBSection(Some(mem_dc), &bmi, DIB_RGB_COLORS, &mut bits, None, 0)
        else {
            let _ = DeleteDC(mem_dc);
            return None;
        };
        if hbmp.0.is_null() || bits.is_null() {
            let _ = DeleteDC(mem_dc);
            return None;
        }

        let prev = SelectObject(mem_dc, hbmp.into());
        let _ = SetStretchBltMode(mem_dc, HALFTONE);
        let _ = SetBrushOrgEx(mem_dc, 0, 0, None);
        let ok = StretchBlt(
            mem_dc,
            0,
            0,
            dst_w as i32,
            dst_h as i32,
            Some(src_dc),
            src_x,
            src_y,
            src_w,
            src_h,
            SRCCOPY,
        )
        .as_bool();

        let data_url = if ok {
            let byte_len = (dst_w as usize) * (dst_h as usize) * 4;
            let slice = std::slice::from_raw_parts(bits as *const u8, byte_len);
            encode_bgra_topdown_to_data_url(slice, dst_w, dst_h)
        } else {
            None
        };

        let _ = SelectObject(mem_dc, prev);
        let _ = DeleteObject(hbmp.into());
        let _ = DeleteDC(mem_dc);
        data_url
    }
}

#[cfg(windows)]
fn capture_monitor_thumbnail(hmonitor_raw: isize) -> Option<String> {
    use std::ffi::c_void;
    use windows::Win32::Graphics::Gdi::{
        GetDC, GetMonitorInfoW, ReleaseDC, HMONITOR, MONITORINFO,
    };

    if hmonitor_raw == 0 {
        return None;
    }
    let hmon = HMONITOR(hmonitor_raw as *mut c_void);
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if !unsafe { GetMonitorInfoW(hmon, &mut info) }.as_bool() {
        return None;
    }
    let rc = info.rcMonitor;
    let w = rc.right - rc.left;
    let h = rc.bottom - rc.top;

    unsafe {
        let screen_dc = GetDC(None);
        if screen_dc.0.is_null() {
            return None;
        }
        let res = capture_rect_from_dc_to_thumbnail(screen_dc, rc.left, rc.top, w, h);
        let _ = ReleaseDC(None, screen_dc);
        res
    }
}

#[cfg(windows)]
fn capture_window_thumbnail(hwnd_raw: isize) -> Option<String> {
    use std::ffi::c_void;
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, ReleaseDC,
        SelectObject,
    };
    use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
    use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsIconic, IsWindow};

    if hwnd_raw == 0 {
        return None;
    }
    let hwnd = HWND(hwnd_raw as *mut c_void);
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() || IsIconic(hwnd).as_bool() {
            return None;
        }
        let mut rect = RECT::default();
        if GetWindowRect(hwnd, &mut rect).is_err() {
            return None;
        }
        let src_w = rect.right - rect.left;
        let src_h = rect.bottom - rect.top;
        if src_w < 64 || src_h < 48 || src_w > 8192 || src_h > 8192 {
            return None;
        }

        let screen_dc = GetDC(None);
        if screen_dc.0.is_null() {
            return None;
        }
        let full_dc = CreateCompatibleDC(Some(screen_dc));
        if full_dc.0.is_null() {
            let _ = ReleaseDC(None, screen_dc);
            return None;
        }
        let full_bmp = CreateCompatibleBitmap(screen_dc, src_w, src_h);
        if full_bmp.0.is_null() {
            let _ = DeleteDC(full_dc);
            let _ = ReleaseDC(None, screen_dc);
            return None;
        }

        let prev = SelectObject(full_dc, full_bmp.into());
        // PW_RENDERFULLCONTENT (0x2) корректно рендерит DWM / Chromium / DirectX-окна
        let printed = PrintWindow(hwnd, full_dc, PRINT_WINDOW_FLAGS(2)).as_bool()
            || PrintWindow(hwnd, full_dc, PRINT_WINDOW_FLAGS(0)).as_bool();
        let data_url = if printed {
            capture_rect_from_dc_to_thumbnail(full_dc, 0, 0, src_w, src_h)
        } else {
            None
        };

        let _ = SelectObject(full_dc, prev);
        let _ = DeleteObject(full_bmp.into());
        let _ = DeleteDC(full_dc);
        let _ = ReleaseDC(None, screen_dc);
        data_url
    }
}
