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

#[cfg(all(windows, not(target_os = "android")))]
#[repr(C)]
struct ProcessPowerThrottlingState {
    version: u32,
    control_mask: u32,
    state_mask: u32,
}

#[cfg(all(windows, not(target_os = "android")))]
#[link(name = "kernel32")]
extern "system" {
    fn SetProcessInformation(
        hprocess: windows_sys::Win32::Foundation::HANDLE,
        process_information_class: u32,
        process_information: *const std::ffi::c_void,
        process_information_size: u32,
    ) -> i32;
}

/// Отключает или сбрасывает Windows EcoQoS (PROCESS_POWER_THROTTLING_EXECUTION_SPEED = 0),
/// чтобы планировщик Windows не резал FPS захвата экрана в фоне или при Alt+Tab в игру.
#[cfg(all(windows, not(target_os = "android")))]
fn set_eco_qos_disabled(disable_throttling: bool) -> bool {
    use windows_sys::Win32::System::Threading::GetCurrentProcess;

    const PROCESS_POWER_THROTTLING_CLASS: u32 = 4;
    const PROCESS_POWER_THROTTLING_CURRENT_VERSION: u32 = 1;
    const PROCESS_POWER_THROTTLING_EXECUTION_SPEED: u32 = 0x1;

    let state = ProcessPowerThrottlingState {
        version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        control_mask: if disable_throttling {
            PROCESS_POWER_THROTTLING_EXECUTION_SPEED
        } else {
            0
        },
        state_mask: 0,
    };

    unsafe {
        SetProcessInformation(
            GetCurrentProcess(),
            PROCESS_POWER_THROTTLING_CLASS,
            &state as *const ProcessPowerThrottlingState as *const std::ffi::c_void,
            std::mem::size_of::<ProcessPowerThrottlingState>() as u32,
        ) != 0
    }
}

/// Устанавливает приоритет процесса:
/// - активная демонстрация экрана: HIGH_PRIORITY_CLASS + отключение EcoQoS
/// - активный голосовой звонок: ABOVE_NORMAL_PRIORITY_CLASS + отключение EcoQoS
/// - простой: NORMAL_PRIORITY_CLASS + стандартный режим питания Windows
#[cfg(all(windows, not(target_os = "android")))]
pub fn apply_runtime_priority(in_call: bool, streaming: bool) -> bool {
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, SetPriorityClass, ABOVE_NORMAL_PRIORITY_CLASS, HIGH_PRIORITY_CLASS,
        NORMAL_PRIORITY_CLASS,
    };

    let class = if streaming {
        HIGH_PRIORITY_CLASS
    } else if in_call {
        ABOVE_NORMAL_PRIORITY_CLASS
    } else {
        NORMAL_PRIORITY_CLASS
    };

    let priority_ok = unsafe { SetPriorityClass(GetCurrentProcess(), class) != 0 };
    let qos_ok = set_eco_qos_disabled(streaming || in_call);
    priority_ok || qos_ok
}

#[cfg(not(all(windows, not(target_os = "android"))))]
pub fn apply_runtime_priority(_in_call: bool, _streaming: bool) -> bool {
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
