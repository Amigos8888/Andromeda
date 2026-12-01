use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessMemoryInfo {
    pub working_set_mb: f64,
    pub peak_working_set_mb: f64,
}

/// Высвобождает неиспользуемые страницы памяти процесса (минимальное ОЗУ в трее).
#[cfg(all(windows, not(target_os = "android")))]
pub fn trim_working_set() -> bool {
    use windows_sys::Win32::System::{
        ProcessStatus::EmptyWorkingSet, Threading::GetCurrentProcess,
    };

    unsafe { EmptyWorkingSet(GetCurrentProcess()) != 0 }
}

#[cfg(not(all(windows, not(target_os = "android"))))]
pub fn trim_working_set() -> bool {
    false
}

/// Устанавливает приоритет процесса: во время активного звонка — ABOVE_NORMAL,
/// чтобы звук и Opus не заикались при 100% загрузке CPU/GPU тяжелыми играми.
#[cfg(all(windows, not(target_os = "android")))]
pub fn set_call_priority(in_call: bool) -> bool {
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, SetPriorityClass, ABOVE_NORMAL_PRIORITY_CLASS,
        NORMAL_PRIORITY_CLASS,
    };

    let class = if in_call {
        ABOVE_NORMAL_PRIORITY_CLASS
    } else {
        NORMAL_PRIORITY_CLASS
    };

    unsafe { SetPriorityClass(GetCurrentProcess(), class) != 0 }
}

#[cfg(not(all(windows, not(target_os = "android"))))]
pub fn set_call_priority(_in_call: bool) -> bool {
    false
}

/// Возвращает текущее потребление физической ОЗУ процессом Rust-оболочки (в МБ).
#[cfg(all(windows, not(target_os = "android")))]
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

#[cfg(not(all(windows, not(target_os = "android"))))]
pub fn query_process_memory() -> ProcessMemoryInfo {
    ProcessMemoryInfo {
        working_set_mb: 0.0,
        peak_working_set_mb: 0.0,
    }
}
