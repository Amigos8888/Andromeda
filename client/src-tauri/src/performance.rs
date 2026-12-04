use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessMemoryInfo {
    pub working_set_mb: f64,
    pub peak_working_set_mb: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessTreeMemoryInfo {
    pub app_mb: f64,
    pub webview2_mb: f64,
    pub total_mb: f64,
    pub webview2_processes: u32,
}

/// Высвобождает неиспользуемые страницы памяти процесса (минимальное ОЗУ в трее).
#[cfg(windows)]
pub fn trim_working_set() -> bool {
    use windows_sys::Win32::System::{
        ProcessStatus::EmptyWorkingSet, Threading::GetCurrentProcess,
    };

    unsafe { EmptyWorkingSet(GetCurrentProcess()) != 0 }
}

#[cfg(not(windows))]
pub fn trim_working_set() -> bool {
    false
}

#[cfg(windows)]
mod win_perf {
    use std::collections::{HashMap, HashSet};
    use std::mem::size_of;
    use std::sync::atomic::{AtomicBool, Ordering};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, GetCurrentProcessId, OpenProcess, SetPriorityClass,
        ABOVE_NORMAL_PRIORITY_CLASS, HIGH_PRIORITY_CLASS, NORMAL_PRIORITY_CLASS,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_INFORMATION,
    };

    const PROCESS_POWER_THROTTLING_CLASS: u32 = 4;
    const PROCESS_POWER_THROTTLING_CURRENT_VERSION: u32 = 1;
    const PROCESS_POWER_THROTTLING_EXECUTION_SPEED: u32 = 0x1;
    const PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION: u32 = 0x4;

    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    const ES_CONTINUOUS: u32 = 0x8000_0000;
    const ES_SYSTEM_REQUIRED: u32 = 0x0000_0001;

    static HIGH_RES_TIMER_ACTIVE: AtomicBool = AtomicBool::new(false);

    #[repr(C)]
    struct ProcessPowerThrottlingState {
        version: u32,
        control_mask: u32,
        state_mask: u32,
    }

    #[repr(C)]
    struct ProcessEntry32W {
        dw_size: u32,
        cnt_usage: u32,
        th32_process_id: u32,
        th32_default_heap_id: usize,
        th32_module_id: u32,
        cnt_threads: u32,
        th32_parent_process_id: u32,
        pc_pri_class_base: i32,
        dw_flags: u32,
        sz_exe_file: [u16; 260],
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn SetProcessInformation(
            hprocess: HANDLE,
            process_information_class: u32,
            process_information: *const std::ffi::c_void,
            process_information_size: u32,
        ) -> i32;
        fn SetThreadExecutionState(es_flags: u32) -> u32;
        fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> HANDLE;
        fn Process32FirstW(h_snapshot: HANDLE, lppe: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(h_snapshot: HANDLE, lppe: *mut ProcessEntry32W) -> i32;
    }

    #[link(name = "winmm")]
    extern "system" {
        fn timeBeginPeriod(u_period: u32) -> u32;
        fn timeEndPeriod(u_period: u32) -> u32;
    }

    /// Отключает Windows EcoQoS (`EXECUTION_SPEED`) и троттлинг точности таймеров в фоне
    /// (`IGNORE_TIMER_RESOLUTION`) для конкретного процесса.
    fn set_power_throttling_for_handle(handle: HANDLE, disable_throttling: bool) -> bool {
        let mask =
            PROCESS_POWER_THROTTLING_EXECUTION_SPEED | PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION;
        let state = ProcessPowerThrottlingState {
            version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            control_mask: if disable_throttling { mask } else { 0 },
            state_mask: 0,
        };

        let ok_full = unsafe {
            SetProcessInformation(
                handle,
                PROCESS_POWER_THROTTLING_CLASS,
                &state as *const ProcessPowerThrottlingState as *const std::ffi::c_void,
                size_of::<ProcessPowerThrottlingState>() as u32,
            ) != 0
        };
        if ok_full || !disable_throttling {
            return ok_full;
        }

        // На более ранних сборках Windows 10 флаг IGNORE_TIMER_RESOLUTION может не поддерживаться —
        // применяем базовое отключение EcoQoS (EXECUTION_SPEED).
        let fallback_state = ProcessPowerThrottlingState {
            version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            control_mask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
            state_mask: 0,
        };
        unsafe {
            SetProcessInformation(
                handle,
                PROCESS_POWER_THROTTLING_CLASS,
                &fallback_state as *const ProcessPowerThrottlingState as *const std::ffi::c_void,
                size_of::<ProcessPowerThrottlingState>() as u32,
            ) != 0
        }
    }

    /// Собирает PID и имена исполняемых файлов всех дочерних процессов
    /// (включая ветку `msedgewebview2.exe`: browser -> GPU / Renderer / Network)
    /// внутри дерева текущего процесса.
    fn collect_descendant_processes(root_pid: u32) -> Vec<(u32, String)> {
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snapshot.is_null() || snapshot == INVALID_HANDLE_VALUE {
            return Vec::new();
        }

        let mut children_by_parent: HashMap<u32, Vec<(u32, String)>> = HashMap::new();
        let mut entry: ProcessEntry32W = unsafe { std::mem::zeroed() };
        entry.dw_size = size_of::<ProcessEntry32W>() as u32;

        if unsafe { Process32FirstW(snapshot, &mut entry) != 0 } {
            loop {
                let nul_pos = entry
                    .sz_exe_file
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.sz_exe_file.len());
                let exe_name = String::from_utf16_lossy(&entry.sz_exe_file[..nul_pos])
                    .trim()
                    .to_string();
                children_by_parent
                    .entry(entry.th32_parent_process_id)
                    .or_default()
                    .push((entry.th32_process_id, exe_name));
                if unsafe { Process32NextW(snapshot, &mut entry) == 0 } {
                    break;
                }
            }
        }

        unsafe {
            let _ = CloseHandle(snapshot);
        }

        let mut visited: HashSet<u32> = HashSet::new();
        let mut queue: Vec<u32> = vec![root_pid];
        let mut descendants: Vec<(u32, String)> = Vec::new();
        visited.insert(root_pid);

        while let Some(parent_pid) = queue.pop() {
            if let Some(kids) = children_by_parent.get(&parent_pid) {
                for (kid_pid, exe_name) in kids {
                    if visited.insert(*kid_pid) {
                        descendants.push((*kid_pid, exe_name.clone()));
                        queue.push(*kid_pid);
                    }
                }
            }
        }

        descendants
    }

    fn collect_descendant_pids(root_pid: u32) -> Vec<u32> {
        collect_descendant_processes(root_pid)
            .into_iter()
            .map(|(pid, _)| pid)
            .collect()
    }

    pub fn query_webview2_descendants_working_set_bytes() -> (u64, u32) {
        use windows_sys::Win32::System::{
            ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS},
            Threading::PROCESS_VM_READ,
        };

        let root_pid = unsafe { GetCurrentProcessId() };
        let descendants = collect_descendant_processes(root_pid);
        let mut total_bytes: u64 = 0;
        let mut count: u32 = 0;

        for (pid, exe_name) in descendants {
            if !exe_name.eq_ignore_ascii_case("msedgewebview2.exe") {
                continue;
            }
            let mut handle = unsafe {
                OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid)
            };
            if handle.is_null() {
                handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
            }
            if handle.is_null() {
                continue;
            }
            let mut counters: PROCESS_MEMORY_COUNTERS = unsafe { std::mem::zeroed() };
            counters.cb = size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
            let ok = unsafe {
                GetProcessMemoryInfo(
                    handle,
                    &mut counters,
                    size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
                ) != 0
            };
            unsafe {
                let _ = CloseHandle(handle);
            }
            if ok {
                total_bytes = total_bytes.saturating_add(counters.WorkingSetSize as u64);
                count = count.saturating_add(1);
            }
        }

        (total_bytes, count)
    }

    fn apply_to_webview_descendants(priority_class: u32, disable_throttling: bool) {
        let root_pid = unsafe { GetCurrentProcessId() };
        let pids = collect_descendant_pids(root_pid);
        for pid in pids {
            let handle = unsafe {
                OpenProcess(
                    PROCESS_SET_INFORMATION | PROCESS_QUERY_LIMITED_INFORMATION,
                    0,
                    pid,
                )
            };
            if handle.is_null() {
                continue;
            }
            let _ = unsafe { SetPriorityClass(handle, priority_class) };
            let _ = set_power_throttling_for_handle(handle, disable_throttling);
            unsafe {
                let _ = CloseHandle(handle);
            }
        }
    }

    fn set_high_res_timer(enabled: bool) {
        if enabled {
            if !HIGH_RES_TIMER_ACTIVE.swap(true, Ordering::AcqRel) {
                unsafe {
                    let _ = timeBeginPeriod(1);
                }
            }
        } else if HIGH_RES_TIMER_ACTIVE.swap(false, Ordering::AcqRel) {
            unsafe {
                let _ = timeEndPeriod(1);
            }
        }
    }

    pub fn disable_webview_background_throttling() {
        let _ = set_power_throttling_for_handle(unsafe { GetCurrentProcess() }, true);
        apply_to_webview_descendants(NORMAL_PRIORITY_CLASS, true);
    }

    pub fn apply_runtime_priority(in_call: bool, streaming: bool) -> bool {
        let class = if streaming {
            HIGH_PRIORITY_CLASS
        } else if in_call {
            ABOVE_NORMAL_PRIORITY_CLASS
        } else {
            NORMAL_PRIORITY_CLASS
        };

        let self_handle = unsafe { GetCurrentProcess() };
        let priority_ok = unsafe { SetPriorityClass(self_handle, class) != 0 };
        // Даже в режиме простоя в трее оставляем выключенным IGNORE_TIMER_RESOLUTION/EcoQoS,
        // чтобы Windows 11 не усыпляла таймеры WebView2 и WebSocket-соединения Nostr.
        let disable_throttling = true;
        let qos_ok = set_power_throttling_for_handle(self_handle, disable_throttling);

        apply_to_webview_descendants(class, disable_throttling);
        set_high_res_timer(streaming);

        unsafe {
            let exec_flags = if streaming || in_call {
                ES_CONTINUOUS | ES_SYSTEM_REQUIRED
            } else {
                ES_CONTINUOUS
            };
            let _ = SetThreadExecutionState(exec_flags);
        }

        priority_ok || qos_ok
    }
}

/// Устанавливает приоритет процесса и дочернего дерева WebView2 (`msedgewebview2.exe`):
/// - активная демонстрация экрана: HIGH_PRIORITY_CLASS + 1 мс таймер Windows + анти-EcoQoS
/// - активный голосовой звонок: ABOVE_NORMAL_PRIORITY_CLASS + анти-EcoQoS
/// - простой в трее: NORMAL_PRIORITY_CLASS с защитой таймеров от троттлинга
#[cfg(windows)]
pub fn apply_runtime_priority(in_call: bool, streaming: bool) -> bool {
    win_perf::apply_runtime_priority(in_call, streaming)
}

#[cfg(not(windows))]
pub fn apply_runtime_priority(_in_call: bool, _streaming: bool) -> bool {
    false
}

/// Защищает дочерние процессы WebView2 от Windows 11 EcoQoS и деградации таймеров в трее.
#[cfg(windows)]
pub fn disable_webview_background_throttling() {
    win_perf::disable_webview_background_throttling();
}

#[cfg(not(windows))]
#[allow(dead_code)]
pub fn disable_webview_background_throttling() {}

/// Возвращает текущее потребление физической ОЗУ процессом Rust-оболочки (в МБ).
#[cfg(windows)]
pub fn query_process_memory() -> ProcessMemoryInfo {
    use std::mem::size_of;
    use windows_sys::Win32::System::{
        ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS},
        Threading::GetCurrentProcess,
    };

    let mut counters: PROCESS_MEMORY_COUNTERS = unsafe { std::mem::zeroed() };
    counters.cb = size_of::<PROCESS_MEMORY_COUNTERS>() as u32;

    let ok = unsafe {
        GetProcessMemoryInfo(
            GetCurrentProcess(),
            &mut counters,
            size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
        ) != 0
    };

    if !ok {
        return ProcessMemoryInfo {
            working_set_mb: 0.0,
            peak_working_set_mb: 0.0,
        };
    }

    const BYTES_PER_MB: f64 = 1024.0 * 1024.0;
    ProcessMemoryInfo {
        working_set_mb: ((counters.WorkingSetSize as f64 / BYTES_PER_MB) * 10.0).round() / 10.0,
        peak_working_set_mb: ((counters.PeakWorkingSetSize as f64 / BYTES_PER_MB) * 10.0).round()
            / 10.0,
    }
}

#[cfg(not(windows))]
pub fn query_process_memory() -> ProcessMemoryInfo {
    ProcessMemoryInfo {
        working_set_mb: 0.0,
        peak_working_set_mb: 0.0,
    }
}

/// Возвращает суммарный Working Set процесса `sparta.exe` и всех дочерних `msedgewebview2.exe` (в МБ).
#[cfg(windows)]
pub fn query_process_tree_memory() -> ProcessTreeMemoryInfo {
    use std::mem::size_of;
    use windows_sys::Win32::System::{
        ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS},
        Threading::GetCurrentProcess,
    };

    let mut counters: PROCESS_MEMORY_COUNTERS = unsafe { std::mem::zeroed() };
    counters.cb = size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
    let app_bytes: u64 = if unsafe {
        GetProcessMemoryInfo(
            GetCurrentProcess(),
            &mut counters,
            size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
        ) != 0
    } {
        counters.WorkingSetSize as u64
    } else {
        0
    };

    let (webview2_bytes, webview2_processes) = win_perf::query_webview2_descendants_working_set_bytes();
    let total_bytes = app_bytes.saturating_add(webview2_bytes);

    const BYTES_PER_MB: f64 = 1024.0 * 1024.0;
    ProcessTreeMemoryInfo {
        app_mb: ((app_bytes as f64 / BYTES_PER_MB) * 10.0).round() / 10.0,
        webview2_mb: ((webview2_bytes as f64 / BYTES_PER_MB) * 10.0).round() / 10.0,
        total_mb: ((total_bytes as f64 / BYTES_PER_MB) * 10.0).round() / 10.0,
        webview2_processes,
    }
}

#[cfg(not(windows))]
pub fn query_process_tree_memory() -> ProcessTreeMemoryInfo {
    ProcessTreeMemoryInfo {
        app_mb: 0.0,
        webview2_mb: 0.0,
        total_mb: 0.0,
        webview2_processes: 0,
    }
}
