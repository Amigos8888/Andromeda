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

#[cfg(windows)]
fn enumerate_monitors() -> Vec<CaptureMonitor> {
    use windows_sys::Win32::{
        Foundation::{BOOL, LPARAM, RECT, TRUE},
        Graphics::Gdi::{
            EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO, MONITORINFOEXW,
        },
    };

    const MONITORINFOF_PRIMARY: u32 = 1;

    unsafe extern "system" fn callback(
        hmonitor: HMONITOR,
        _hdc: HDC,
        _rect: *mut RECT,
        lparam: LPARAM,
    ) -> BOOL {
        let monitors = &mut *(lparam as *mut Vec<CaptureMonitor>);
        let mut info: MONITORINFOEXW = std::mem::zeroed();
        info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;

        if GetMonitorInfoW(hmonitor, &mut info as *mut MONITORINFOEXW as *mut MONITORINFO) != 0 {
            let rc = info.monitorInfo.rcMonitor;
            let width = (rc.right - rc.left).abs();
            let height = (rc.bottom - rc.top).abs();
            let is_primary = (info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY) != 0;

            let nul_pos = info
                .szDevice
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(info.szDevice.len());
            let raw_name = String::from_utf16_lossy(&info.szDevice[..nul_pos]);
            let index = monitors.len() + 1;
            let display_name = if is_primary {
                format!("Экран {} (Основной)", index)
            } else {
                format!("Экран {}", index)
            };

            monitors.push(CaptureMonitor {
                id: raw_name,
                hmonitor: hmonitor as isize,
                name: display_name,
                width,
                height,
                is_primary,
            });
        }
        TRUE
    }

    let mut monitors: Vec<CaptureMonitor> = Vec::new();
    unsafe {
        EnumDisplayMonitors(
            std::ptr::null_mut(),
            std::ptr::null(),
            Some(callback),
            &mut monitors as *mut Vec<CaptureMonitor> as LPARAM,
        );
    }
    monitors
}

#[cfg(windows)]
fn enumerate_windows() -> Vec<CaptureWindow> {
    use std::ffi::c_void;
    use windows_sys::Win32::{
        Foundation::{CloseHandle, BOOL, HWND, LPARAM, RECT, TRUE},
        Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED},
        System::Threading::{
            GetCurrentProcessId, OpenProcess, QueryFullProcessImageNameW,
            PROCESS_QUERY_LIMITED_INFORMATION,
        },
        UI::WindowsAndMessaging::{
            EnumWindows, GetShellWindow, GetWindowLongW, GetWindowRect, GetWindowTextLengthW,
            GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible, GWL_EXSTYLE,
            WS_EX_TOOLWINDOW,
        },
    };

    struct EnumState {
        shell_hwnd: HWND,
        self_pid: u32,
        windows: Vec<CaptureWindow>,
    }

    unsafe fn get_process_exe_name(pid: u32) -> String {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return String::new();
        }
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) != 0;
        CloseHandle(handle);
        if !ok || len == 0 {
            return String::new();
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        full.rsplit(['\\', '/']).next().unwrap_or(&full).to_string()
    }

    unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam as *mut EnumState);
        if hwnd == state.shell_hwnd || IsWindowVisible(hwnd) == 0 {
            return TRUE;
        }

        // Исключаем скрытые служебные и UWP-cloaked окна Windows 10/11
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if (ex_style & WS_EX_TOOLWINDOW) != 0 {
            return TRUE;
        }

        let mut cloaked: u32 = 0;
        let hr = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED as u32,
            &mut cloaked as *mut u32 as *mut c_void,
            std::mem::size_of::<u32>() as u32,
        );
        if hr == 0 && cloaked != 0 {
            return TRUE;
        }

        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        // Никогда не предлагаем окно самого процесса Andromeda для захвата
        if pid == state.self_pid {
            return TRUE;
        }

        let title_len = GetWindowTextLengthW(hwnd);
        if title_len <= 0 {
            return TRUE;
        }

        let mut title_buf = vec![0u16; (title_len + 1) as usize];
        let copied = GetWindowTextW(hwnd, title_buf.as_mut_ptr(), title_buf.len() as i32);
        if copied <= 0 {
            return TRUE;
        }
        let title = String::from_utf16_lossy(&title_buf[..copied as usize])
            .trim()
            .to_string();
        if title.is_empty() || title == "Program Manager" {
            return TRUE;
        }

        let mut rect: RECT = std::mem::zeroed();
        if GetWindowRect(hwnd, &mut rect) == 0 {
            return TRUE;
        }
        let width = rect.right - rect.left;
        let height = rect.bottom - rect.top;
        if width < 160 || height < 120 {
            return TRUE;
        }

        let process_name = if pid != 0 {
            get_process_exe_name(pid)
        } else {
            String::new()
        };

        state.windows.push(CaptureWindow {
            hwnd: hwnd as isize,
            pid,
            title,
            process_name,
            width,
            height,
        });
        TRUE
    }

    let mut state = EnumState {
        shell_hwnd: unsafe { GetShellWindow() },
        self_pid: unsafe { GetCurrentProcessId() },
        windows: Vec::new(),
    };

    unsafe {
        EnumWindows(Some(callback), &mut state as *mut EnumState as LPARAM);
    }

    state.windows
}
