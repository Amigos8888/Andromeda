use serde::Serialize;

#[derive(Debug, Clone, Copy, Serialize)]
pub struct AppPerfStatsPayload {
    pub cpu_pct: u32,
    pub gpu_pct: u32,
    pub ram_mb: u32,
}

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

/// Дерево и роли процессов `msedgewebview2.exe`, принадлежащих текущему экземпляру Andromeda.
#[derive(Debug, Clone, Default)]
pub struct AndromedaWebView2Tree {
    /// Все PID `msedgewebview2.exe`, связанные с текущим экземпляром Andromeda.
    pub all_pids: Vec<u32>,
    /// Корневые browser-процессы WebView2 (родители пула).
    pub browser_root_pids: Vec<u32>,
    /// Подпроцессы WebView2 AudioService (`audio.mojom.AudioService`), воспроизводящие WebRTC-аудио.
    pub audio_service_pids: Vec<u32>,
    /// GPU-подпроцессы WebView2 (`--type=gpu-process`).
    pub gpu_process_pids: Vec<u32>,
    /// Карта parent_pid для всех найденных WebView2 процессов (для проверки покрытия поддерева).
    pub parent_by_pid: std::collections::HashMap<u32, u32>,
}

impl AndromedaWebView2Tree {
    /// Возвращает все PID `msedgewebview2.exe`, которые покрывает исключение дерева от `root_pid`.
    pub fn covered_pids_for_root(&self, root_pid: u32) -> Vec<u32> {
        let mut covered: Vec<u32> = Vec::new();
        for &pid in &self.all_pids {
            if self.is_pid_in_subtree(pid, root_pid) {
                covered.push(pid);
            }
        }
        covered
    }

    /// Проверяет, совпадает ли `pid` с `root_pid` или является его потомком по цепочке `parent_by_pid`.
    pub fn is_pid_in_subtree(&self, pid: u32, root_pid: u32) -> bool {
        if pid == root_pid {
            return true;
        }
        let mut cur = pid;
        for _ in 0..16 {
            match self.parent_by_pid.get(&cur) {
                Some(&parent) if parent == root_pid => return true,
                Some(&parent) if parent != 0 && parent != cur => cur = parent,
                _ => break,
            }
        }
        false
    }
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
    use super::{
        compute_culprit_score, format_luid_hex, AndromedaWebView2Tree, GpuAdapterLoad,
        GpuEngineBreakdown, ProcessResourceCounters,
    };
    use std::collections::{HashMap, HashSet};
    use std::mem::size_of;
    use std::sync::atomic::{AtomicBool, Ordering};
    use windows::core::Interface;
    use windows::Win32::Foundation::HANDLE as WinHandle;
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIAdapter3, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE,
        DXGI_MEMORY_SEGMENT_GROUP_LOCAL, DXGI_QUERY_VIDEO_MEMORY_INFO,
    };
    use windows::Win32::System::Threading::{GetGuiResources, GR_GDIOBJECTS, GR_USEROBJECTS};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, GetCurrentProcessId, GetPriorityClass, OpenProcess, SetPriorityClass,
        ABOVE_NORMAL_PRIORITY_CLASS, BELOW_NORMAL_PRIORITY_CLASS, HIGH_PRIORITY_CLASS,
        IDLE_PRIORITY_CLASS, NORMAL_PRIORITY_CLASS, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_SET_INFORMATION,
    };

    const PROCESS_POWER_THROTTLING_CLASS: u32 = 4;
    const PROCESS_POWER_THROTTLING_CURRENT_VERSION: u32 = 1;
    const PROCESS_POWER_THROTTLING_EXECUTION_SPEED: u32 = 0x1;
    const PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION: u32 = 0x4;
    const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;

    const SYSTEM_PROCESS_INFORMATION_CLASS: u32 = 5;
    const STATUS_INFO_LENGTH_MISMATCH: i32 = 0xC000_0004u32 as i32;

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
    #[derive(Clone, Copy)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *mut u16,
    }

    #[repr(C)]
    pub(super) struct SystemProcessInformation {
        next_entry_offset: u32,
        number_of_threads: u32,
        working_set_private_size: i64,
        hard_fault_count: u32,
        number_of_threads_high_watermark: u32,
        cycle_time: u64,
        create_time: i64,
        user_time: i64,
        kernel_time: i64,
        image_name: UnicodeString,
        base_priority: i32,
        unique_process_id: usize,
        inherited_from_unique_process_id: usize,
        handle_count: u32,
        session_id: u32,
        unique_process_key: usize,
        peak_virtual_size: usize,
        virtual_size: usize,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
        private_page_count: usize,
        read_operation_count: i64,
        write_operation_count: i64,
        other_operation_count: i64,
        read_transfer_count: i64,
        write_transfer_count: i64,
        other_transfer_count: i64,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn SetProcessInformation(
            hprocess: HANDLE,
            process_information_class: u32,
            process_information: *const std::ffi::c_void,
            process_information_size: u32,
        ) -> i32;
        fn GetProcessInformation(
            hprocess: HANDLE,
            process_information_class: u32,
            process_information: *mut std::ffi::c_void,
            process_information_size: u32,
        ) -> i32;
        fn SetThreadExecutionState(es_flags: u32) -> u32;
        fn GetSystemTimes(
            lp_idle_time: *mut FileTime,
            lp_kernel_time: *mut FileTime,
            lp_user_time: *mut FileTime,
        ) -> i32;
        fn GlobalMemoryStatusEx(lp_buffer: *mut MemoryStatusEx) -> i32;
    }

    #[link(name = "pdh")]
    extern "system" {
        fn PdhOpenQueryW(
            sz_data_source: *const u16,
            dw_user_data: usize,
            ph_query: *mut isize,
        ) -> u32;
        fn PdhAddEnglishCounterW(
            h_query: isize,
            sz_full_counter_path: *const u16,
            dw_user_data: usize,
            ph_counter: *mut isize,
        ) -> u32;
        fn PdhCollectQueryData(h_query: isize) -> u32;
        fn PdhGetFormattedCounterArrayW(
            h_counter: isize,
            dw_format: u32,
            lpdw_buffer_size: *mut u32,
            lpdw_item_count: *mut u32,
            item_buffer: *mut std::ffi::c_void,
        ) -> u32;
        fn PdhCloseQuery(h_query: isize) -> u32;
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct FileTime {
        dw_low_date_time: u32,
        dw_high_date_time: u32,
    }

    impl FileTime {
        fn to_u64(self) -> u64 {
            ((self.dw_high_date_time as u64) << 32) | (self.dw_low_date_time as u64)
        }
    }

    #[repr(C)]
    struct MemoryStatusEx {
        dw_length: u32,
        dw_memory_load: u32,
        ull_total_phys: u64,
        ull_avail_phys: u64,
        ull_total_page_file: u64,
        ull_avail_page_file: u64,
        ull_total_virtual: u64,
        ull_avail_virtual: u64,
        ull_avail_extended_virtual: u64,
    }

    const PDH_FMT_DOUBLE: u32 = 0x0000_0200;
    const PDH_MORE_DATA: u32 = 0x8000_07D2;
    const PDH_CSTATUS_VALID_DATA: u32 = 0x0000_0000;
    const PDH_CSTATUS_NEW_DATA: u32 = 0x0000_0001;

    #[repr(C)]
    struct PdhFmtCounterValueDouble {
        c_status: u32,
        _pad: u32,
        double_value: f64,
    }

    #[repr(C)]
    struct PdhFmtCounterValueItemW {
        sz_name: *mut u16,
        fmt_value: PdhFmtCounterValueDouble,
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtQuerySystemInformation(
            system_information_class: u32,
            system_information: *mut std::ffi::c_void,
            system_information_length: u32,
            return_length: *mut u32,
        ) -> i32;
        fn NtQueryInformationProcess(
            process_handle: HANDLE,
            process_information_class: u32,
            process_information: *mut std::ffi::c_void,
            process_information_length: u32,
            return_length: *mut u32,
        ) -> i32;
    }

    #[link(name = "winmm")]
    extern "system" {
        fn timeBeginPeriod(u_period: u32) -> u32;
        fn timeEndPeriod(u_period: u32) -> u32;
    }

    #[derive(Clone)]
    pub(super) struct SnapshotProcess {
        pub pid: u32,
        pub parent_pid: u32,
        pub exe_name: String,
        pub creation_100ns: u64,
        pub cpu_100ns: u64,
        pub private_ws_bytes: u64,
        pub peak_ws_bytes: u64,
        pub handles: u32,
        pub threads: u32,
    }

    /// Единый системный вызов `NtQuerySystemInformation(SystemProcessInformation)` без `OpenProcess`:
    /// видит 100% процессов Windows (SYSTEM, античиты, PPL, игры от Администратора),
    /// сразу возвращает CPU-время, `PrivateWorkingSet`, `HandleCount` и `NumberOfThreads`.
    // INVARIANT: Enumerate all Windows processes via single NtQuerySystemInformation(SystemProcessInformation) syscall — zero per-process OpenProcess loops so SYSTEM/PPL/Admin processes are visible (Audit 7.3).
    pub(super) fn snapshot_all_processes() -> Vec<SnapshotProcess> {
        const INITIAL_U64_LEN: usize = 32_768; // 256 КБ
        const MAX_BUF_BYTES: usize = 32 * 1024 * 1024; // 32 МБ верхний предел

        let mut buf: Vec<u64> = vec![0u64; INITIAL_U64_LEN];
        let mut return_len: u32 = 0;

        for _ in 0..8 {
            let buf_bytes = (buf.len() * size_of::<u64>()).min(u32::MAX as usize) as u32;
            let status = unsafe {
                NtQuerySystemInformation(
                    SYSTEM_PROCESS_INFORMATION_CLASS,
                    buf.as_mut_ptr() as *mut std::ffi::c_void,
                    buf_bytes,
                    &mut return_len,
                )
            };
            if status >= 0 {
                let valid_bytes = if return_len > 0 && (return_len as usize) <= buf.len() * size_of::<u64>() {
                    return_len as usize
                } else {
                    buf.len() * size_of::<u64>()
                };
                return parse_system_process_buffer(&buf, valid_bytes);
            }
            if status != STATUS_INFO_LENGTH_MISMATCH {
                return Vec::new();
            }
            let target_bytes = (return_len as usize)
                .max(buf.len() * size_of::<u64>() * 2)
                .saturating_add(65_536);
            if target_bytes > MAX_BUF_BYTES {
                return Vec::new();
            }
            let next_u64_len = target_bytes.div_ceil(size_of::<u64>());
            buf.resize(next_u64_len, 0u64);
        }

        Vec::new()
    }

    fn parse_system_process_buffer(buf: &[u64], valid_bytes: usize) -> Vec<SnapshotProcess> {
        let mut list = Vec::with_capacity(320);
        let base_ptr = buf.as_ptr() as *const u8;
        let buf_start = base_ptr as usize;
        let max_bytes = valid_bytes.min(std::mem::size_of_val(buf));
        let buf_end = buf_start.saturating_add(max_bytes);
        let spi_size = size_of::<SystemProcessInformation>();

        let mut offset = 0usize;
        for _ in 0..65_536 {
            if offset.saturating_add(spi_size) > max_bytes {
                break;
            }
            // INVARIANT: Verify slice bounds and read SystemProcessInformation/UTF-16 via read_unaligned to prevent UB (Audit 1.10).
            let info = unsafe {
                std::ptr::read_unaligned(base_ptr.add(offset) as *const SystemProcessInformation)
            };

            let pid = info.unique_process_id as u32;
            let parent_pid = info.inherited_from_unique_process_id as u32;

            let mut exe_name = if !info.image_name.buffer.is_null() && info.image_name.length >= 2 {
                let str_start = info.image_name.buffer as usize;
                let str_bytes = info.image_name.length as usize;
                let str_end = str_start.saturating_add(str_bytes);
                if str_start >= buf_start
                    && str_end <= buf_end
                    && str_bytes.is_multiple_of(2)
                {
                    let unit_count = (str_bytes / 2).min(260);
                    let mut units = Vec::with_capacity(unit_count);
                    for i in 0..unit_count {
                        let ch = unsafe { std::ptr::read_unaligned(info.image_name.buffer.add(i)) };
                        if ch == 0 {
                            break;
                        }
                        units.push(ch);
                    }
                    String::from_utf16_lossy(&units).trim().to_string()
                } else {
                    String::new()
                }
            } else {
                String::new()
            };

            if exe_name.is_empty() {
                if pid == 0 {
                    exe_name = "System Idle Process".to_string();
                } else if pid == 4 {
                    exe_name = "System".to_string();
                }
            }

            let creation_100ns = info.create_time.max(0) as u64;
            let kernel_100ns = info.kernel_time.max(0) as u64;
            let user_100ns = info.user_time.max(0) as u64;
            let cpu_100ns = kernel_100ns.saturating_add(user_100ns);

            // PrivateWorkingSet (`WorkingSetPrivateSize`) вместо суммирования разделяемых DLL (`WorkingSetSize`, Audit 7.3).
            let private_ws_bytes = if info.working_set_private_size > 0 {
                info.working_set_private_size as u64
            } else if info.private_page_count > 0 {
                info.private_page_count as u64
            } else {
                info.working_set_size as u64
            };

            list.push(SnapshotProcess {
                pid,
                parent_pid,
                exe_name,
                creation_100ns,
                cpu_100ns,
                private_ws_bytes,
                peak_ws_bytes: info.peak_working_set_size as u64,
                handles: info.handle_count,
                threads: info.number_of_threads,
            });

            if info.next_entry_offset == 0 {
                break;
            }
            let step = info.next_entry_offset as usize;
            if step < spi_size {
                break;
            }
            let Some(next_off) = offset.checked_add(step) else {
                break;
            };
            offset = next_off;
        }

        list
    }

    /// Читает командную строку процесса через `NtQueryInformationProcess(ProcessCommandLineInformation)`
    /// (вызывается исключительно для собственных дочерних WebView2-процессов текущей Sparta).
    pub(super) fn query_process_command_line(pid: u32) -> Option<String> {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            return None;
        }

        let mut buf: Vec<u64> = vec![0u64; 512]; // 4096 байт, выровнено по 8 байт
        let mut return_len: u32 = 0;
        let mut status = unsafe {
            NtQueryInformationProcess(
                handle,
                PROCESS_COMMAND_LINE_INFORMATION,
                buf.as_mut_ptr() as *mut std::ffi::c_void,
                (buf.len() * size_of::<u64>()) as u32,
                &mut return_len,
            )
        };

        if status < 0 && return_len > 0 && return_len <= 65_536 {
            let needed_u64 = (return_len as usize).div_ceil(size_of::<u64>()).max(64);
            buf.resize(needed_u64, 0u64);
            status = unsafe {
                NtQueryInformationProcess(
                    handle,
                    PROCESS_COMMAND_LINE_INFORMATION,
                    buf.as_mut_ptr() as *mut std::ffi::c_void,
                    (buf.len() * size_of::<u64>()) as u32,
                    &mut return_len,
                )
            };
        }

        unsafe {
            let _ = CloseHandle(handle);
        }

        if status < 0 || buf.len() * size_of::<u64>() < size_of::<UnicodeString>() {
            return None;
        }

        let us = unsafe { std::ptr::read(buf.as_ptr() as *const UnicodeString) };
        if us.buffer.is_null() || us.length == 0 {
            return None;
        }

        let buf_start = buf.as_ptr() as usize;
        let buf_end = buf_start.saturating_add(buf.len() * size_of::<u64>());
        let str_start = us.buffer as usize;
        let str_bytes = us.length as usize;
        let str_end = str_start.saturating_add(str_bytes);
        // INVARIANT: Verify slice bounds and read UTF-16 via read_unaligned to prevent UB (Audit 1.10).
        if str_start < buf_start
            || str_end > buf_end
            || str_bytes < 2
            || !str_bytes.is_multiple_of(2)
        {
            return None;
        }

        let unit_count = str_bytes / 2;
        let mut utf16_units = Vec::with_capacity(unit_count);
        for i in 0..unit_count {
            let unit = unsafe { std::ptr::read_unaligned(us.buffer.add(i)) };
            utf16_units.push(unit);
        }
        let cmd = String::from_utf16_lossy(&utf16_units).trim().to_string();
        if cmd.is_empty() {
            None
        } else {
            Some(cmd)
        }
    }

    /// Определяет все процессы `msedgewebview2.exe`, принадлежащие строго дереву родительских PID
    /// текущего экземпляра `sparta.exe` (исключая смешивание с чужими WebView2-приложениями, Audit 7.3).
    // INVARIANT: Filter msedgewebview2.exe strictly by parent-PID descendant tree of current sparta.exe — never mix foreign WebView2 processes (Audit 7.3).
    pub(super) fn collect_webview2_tree_for_root_pid(
        procs: &[SnapshotProcess],
        root_pid: u32,
        classify_roles: bool,
    ) -> AndromedaWebView2Tree {
        let mut children_by_parent: HashMap<u32, Vec<(u32, &str)>> = HashMap::new();
        let mut parent_map: HashMap<u32, u32> = HashMap::new();
        for p in procs {
            parent_map.insert(p.pid, p.parent_pid);
            children_by_parent
                .entry(p.parent_pid)
                .or_default()
                .push((p.pid, p.exe_name.as_str()));
        }

        let mut visited: HashSet<u32> = HashSet::new();
        let mut queue: Vec<u32> = vec![root_pid];
        let mut wv_pids: HashSet<u32> = HashSet::new();
        visited.insert(root_pid);

        // Строгий обход дерева потомков текущего sparta.exe по parent_pid
        while let Some(parent_pid) = queue.pop() {
            if let Some(kids) = children_by_parent.get(&parent_pid) {
                for &(kid_pid, exe_name) in kids {
                    if visited.insert(kid_pid) {
                        if exe_name.eq_ignore_ascii_case("msedgewebview2.exe") {
                            wv_pids.insert(kid_pid);
                        }
                        queue.push(kid_pid);
                    }
                }
            }
        }

        let mut all_pids: Vec<u32> = wv_pids.iter().copied().collect();
        all_pids.sort_unstable();

        let mut browser_root_pids = Vec::new();
        let mut audio_service_pids = Vec::new();
        let mut gpu_process_pids = Vec::new();
        let mut parent_by_pid = HashMap::with_capacity(all_pids.len());

        for &pid in &all_pids {
            let parent_pid = parent_map.get(&pid).copied().unwrap_or(0);
            parent_by_pid.insert(pid, parent_pid);

            if classify_roles {
                if let Some(cmd) = query_process_command_line(pid) {
                    let lower = cmd.to_ascii_lowercase();
                    if lower.contains("audio.mojom.audioservice")
                        || (lower.contains("--type=utility") && lower.contains("audioservice"))
                    {
                        audio_service_pids.push(pid);
                    } else if lower.contains("--type=gpu-process") {
                        gpu_process_pids.push(pid);
                    } else if !lower.contains("--type=")
                        || lower.contains("--embedded-browser-webview")
                    {
                        browser_root_pids.push(pid);
                    }
                    continue;
                }
            }
            if parent_pid == root_pid || !wv_pids.contains(&parent_pid) {
                browser_root_pids.push(pid);
            }
        }

        AndromedaWebView2Tree {
            all_pids,
            browser_root_pids,
            audio_service_pids,
            gpu_process_pids,
            parent_by_pid,
        }
    }

    pub fn collect_andromeda_webview2_tree_from_snapshot(
        procs: &[SnapshotProcess],
    ) -> AndromedaWebView2Tree {
        let self_pid = unsafe { GetCurrentProcessId() };
        collect_webview2_tree_for_root_pid(procs, self_pid, true)
    }

    const WEBVIEW2_TREE_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(5);
    const SHARED_GPU_CACHE_TTL: std::time::Duration = std::time::Duration::from_millis(900);

    struct SharedTelemetryState {
        pdh_gpu: PdhGpuSampler,
        last_gpu_sample: Option<(std::time::Instant, PdhGpuSample)>,
        cached_wv_tree: Option<(std::time::Instant, AndromedaWebView2Tree)>,
    }

    static SHARED_TELEMETRY: std::sync::OnceLock<std::sync::Mutex<SharedTelemetryState>> =
        std::sync::OnceLock::new();

    fn shared_telemetry() -> &'static std::sync::Mutex<SharedTelemetryState> {
        SHARED_TELEMETRY.get_or_init(|| {
            std::sync::Mutex::new(SharedTelemetryState {
                pdh_gpu: PdhGpuSampler::new(),
                last_gpu_sample: None,
                cached_wv_tree: None,
            })
        })
    }

    fn store_cached_webview2_tree(tree: &AndromedaWebView2Tree) {
        if let Ok(mut guard) = shared_telemetry().lock() {
            guard.cached_wv_tree = Some((std::time::Instant::now(), tree.clone()));
        }
    }

    pub fn collect_andromeda_webview2_tree_cached(force_refresh: bool) -> AndromedaWebView2Tree {
        if !force_refresh {
            if let Ok(guard) = shared_telemetry().lock() {
                if let Some((at, ref tree)) = guard.cached_wv_tree {
                    if at.elapsed() < WEBVIEW2_TREE_CACHE_TTL {
                        return tree.clone();
                    }
                }
            }
        }
        let procs = snapshot_all_processes();
        let tree = collect_andromeda_webview2_tree_from_snapshot(&procs);
        store_cached_webview2_tree(&tree);
        tree
    }

    pub fn collect_andromeda_webview2_tree() -> AndromedaWebView2Tree {
        collect_andromeda_webview2_tree_cached(false)
    }

    fn sample_shared_gpu_full() -> PdhGpuSample {
        let Ok(mut guard) = shared_telemetry().lock() else {
            return PdhGpuSample::empty();
        };
        if let Some((at, ref cached)) = guard.last_gpu_sample {
            if at.elapsed() < SHARED_GPU_CACHE_TTL {
                return cached.clone();
            }
        }
        let sample = guard.pdh_gpu.sample();
        guard.last_gpu_sample = Some((std::time::Instant::now(), sample.clone()));
        sample
    }

    fn sample_shared_gpu_for_pids(target_pids: &[u32]) -> f64 {
        if target_pids.is_empty() {
            return 0.0;
        }
        let Ok(mut guard) = shared_telemetry().lock() else {
            return 0.0;
        };
        if let Some((at, ref cached)) = guard.last_gpu_sample {
            if at.elapsed() < SHARED_GPU_CACHE_TTL {
                return cached.gpu_pct_for_pids(target_pids);
            }
        }
        // Используем единый PdhGpuSampler, обновляя кэш сразу и для системного монитора, и для бейджа (Audit 2.4)
        let sample = guard.pdh_gpu.sample();
        let pct = sample.gpu_pct_for_pids(target_pids);
        guard.last_gpu_sample = Some((std::time::Instant::now(), sample));
        pct
    }

    fn close_shared_gpu_if_idle() {
        if let Ok(mut guard) = shared_telemetry().lock() {
            guard.pdh_gpu.close();
            guard.last_gpu_sample = None;
        }
    }

    /// Режим энергосбережения Windows EcoQoS (`PROCESS_POWER_THROTTLING_EXECUTION_SPEED`, Audit 2.5):
    /// - `DisableEcoQos`: активный звонок/стрим или передний план — защита от троттлинга CPU и таймеров;
    /// - `EnableTrayEcoQos`: простой в трее вне звонка — включаем EcoQoS (E-cores) для минимального расхода батареи/CPU.
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum PowerThrottleMode {
        DisableEcoQos,
        EnableTrayEcoQos,
    }

    fn set_power_throttling_for_handle(handle: HANDLE, mode: PowerThrottleMode) -> bool {
        let (control_mask, state_mask) = match mode {
            PowerThrottleMode::DisableEcoQos => (
                PROCESS_POWER_THROTTLING_EXECUTION_SPEED
                    | PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION,
                0,
            ),
            PowerThrottleMode::EnableTrayEcoQos => (
                PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
                PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
            ),
        };
        let state = ProcessPowerThrottlingState {
            version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            control_mask,
            state_mask,
        };

        let ok_full = unsafe {
            SetProcessInformation(
                handle,
                PROCESS_POWER_THROTTLING_CLASS,
                &state as *const ProcessPowerThrottlingState as *const std::ffi::c_void,
                size_of::<ProcessPowerThrottlingState>() as u32,
            ) != 0
        };
        if ok_full || mode == PowerThrottleMode::EnableTrayEcoQos {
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

    fn collect_all_andromeda_child_pids() -> Vec<u32> {
        let procs = snapshot_all_processes();
        let root_pid = unsafe { GetCurrentProcessId() };
        let wv_tree = collect_andromeda_webview2_tree_from_snapshot(&procs);
        let mut combined: HashSet<u32> = wv_tree.all_pids.into_iter().collect();

        let mut children_by_parent: HashMap<u32, Vec<u32>> = HashMap::new();
        for p in &procs {
            children_by_parent
                .entry(p.parent_pid)
                .or_default()
                .push(p.pid);
        }
        let mut visited: HashSet<u32> = HashSet::new();
        let mut queue = vec![root_pid];
        visited.insert(root_pid);
        while let Some(parent) = queue.pop() {
            if let Some(kids) = children_by_parent.get(&parent) {
                for &kid in kids {
                    if visited.insert(kid) {
                        combined.insert(kid);
                        queue.push(kid);
                    }
                }
            }
        }
        combined.remove(&root_pid);
        let mut list: Vec<u32> = combined.into_iter().collect();
        list.sort_unstable();
        list
    }

    /// Возвращает `(private_ws_bytes, peak_ws_bytes)` текущего процесса `sparta.exe` через `NtQuerySystemInformation`.
    pub fn query_self_private_ws_bytes() -> (u64, u64) {
        let self_pid = unsafe { GetCurrentProcessId() };
        let procs = snapshot_all_processes();
        for p in procs {
            if p.pid == self_pid {
                return (p.private_ws_bytes, p.peak_ws_bytes);
            }
        }
        (0, 0)
    }

    /// Возвращает `(app_private_ws_bytes, webview2_private_ws_bytes, webview2_count)` за 1 системный вызов
    /// `NtQuerySystemInformation` с учётом `PrivateWorkingSet` и строгой фильтрацией WebView2 по дереву PID (Audit 7.3).
    pub fn query_process_tree_private_ws_bytes() -> (u64, u64, u32) {
        let self_pid = unsafe { GetCurrentProcessId() };
        let procs = snapshot_all_processes();
        let wv_tree = collect_webview2_tree_for_root_pid(&procs, self_pid, false);
        let wv_set: HashSet<u32> = wv_tree.all_pids.iter().copied().collect();

        let mut app_bytes: u64 = 0;
        let mut wv_bytes: u64 = 0;
        let mut wv_count: u32 = 0;

        for p in &procs {
            if p.pid == self_pid {
                app_bytes = p.private_ws_bytes;
            } else if wv_set.contains(&p.pid) {
                wv_bytes = wv_bytes.saturating_add(p.private_ws_bytes);
                wv_count = wv_count.saturating_add(1);
            }
        }

        (app_bytes, wv_bytes, wv_count)
    }

    fn apply_to_webview_descendants(priority_class: u32, mode: PowerThrottleMode) {
        let pids = collect_all_andromeda_child_pids();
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
            let _ = set_power_throttling_for_handle(handle, mode);
            unsafe {
                let _ = CloseHandle(handle);
            }
        }
    }

    /// Отключает Windows Efficiency Mode (EcoQoS) и `IGNORE_TIMER_RESOLUTION` для главного процесса
    /// `sparta.exe` и всего связанного дерева `msedgewebview2.exe`, не понижая повышенный приоритет звонка/стрима.
    pub fn disable_eco_qos_for_process_tree() -> usize {
        let mut touched = 0usize;
        let self_handle = unsafe { GetCurrentProcess() };
        let self_prio = unsafe { GetPriorityClass(self_handle) };
        if self_prio == IDLE_PRIORITY_CLASS || self_prio == BELOW_NORMAL_PRIORITY_CLASS {
            let _ = unsafe { SetPriorityClass(self_handle, NORMAL_PRIORITY_CLASS) };
        }
        if set_power_throttling_for_handle(self_handle, PowerThrottleMode::DisableEcoQos) {
            touched += 1;
        }

        let pids = collect_all_andromeda_child_pids();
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
            let prio = unsafe { GetPriorityClass(handle) };
            if prio == IDLE_PRIORITY_CLASS || prio == BELOW_NORMAL_PRIORITY_CLASS {
                let _ = unsafe { SetPriorityClass(handle, NORMAL_PRIORITY_CLASS) };
            }
            if set_power_throttling_for_handle(handle, PowerThrottleMode::DisableEcoQos) {
                touched += 1;
            }
            unsafe {
                let _ = CloseHandle(handle);
            }
        }
        touched
    }

    /// Включает Windows Efficiency Mode (EcoQoS) для `sparta.exe` и дочерних `msedgewebview2.exe`
    /// в режиме простоя в трее вне звонка/стрима (Audit 2.5).
    fn enable_tray_eco_qos_for_process_tree() -> usize {
        let mut touched = 0usize;
        let self_handle = unsafe { GetCurrentProcess() };
        let _ = unsafe { SetPriorityClass(self_handle, NORMAL_PRIORITY_CLASS) };
        if set_power_throttling_for_handle(self_handle, PowerThrottleMode::EnableTrayEcoQos) {
            touched += 1;
        }
        let pids = collect_all_andromeda_child_pids();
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
            let _ = unsafe { SetPriorityClass(handle, NORMAL_PRIORITY_CLASS) };
            if set_power_throttling_for_handle(handle, PowerThrottleMode::EnableTrayEcoQos) {
                touched += 1;
            }
            unsafe {
                let _ = CloseHandle(handle);
            }
        }
        set_high_res_timer(false);
        touched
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

    enum PowerCommand {
        ApplyPriority { in_call: bool, streaming: bool },
        DisableEcoQos,
        EnableTrayEcoQos,
        Shutdown,
    }

    static POWER_WORKER_TX: std::sync::OnceLock<std::sync::mpsc::Sender<PowerCommand>> =
        std::sync::OnceLock::new();

    fn execute_runtime_priority_on_worker(in_call: bool, streaming: bool) {
        let class = if streaming {
            HIGH_PRIORITY_CLASS
        } else if in_call {
            ABOVE_NORMAL_PRIORITY_CLASS
        } else {
            NORMAL_PRIORITY_CLASS
        };

        let self_handle = unsafe { GetCurrentProcess() };
        let _ = unsafe { SetPriorityClass(self_handle, class) };
        let mode = PowerThrottleMode::DisableEcoQos;
        let _ = set_power_throttling_for_handle(self_handle, mode);

        apply_to_webview_descendants(class, mode);
        set_high_res_timer(streaming);

        // INVARIANT: SetThreadExecutionState is per-thread on Windows and MUST run on this single long-lived thread (Audit 1.4).
        unsafe {
            let exec_flags = if streaming || in_call {
                ES_CONTINUOUS | ES_SYSTEM_REQUIRED
            } else {
                ES_CONTINUOUS
            };
            let _ = SetThreadExecutionState(exec_flags);
        }
    }

    fn power_worker_sender() -> Option<&'static std::sync::mpsc::Sender<PowerCommand>> {
        if let Some(tx) = POWER_WORKER_TX.get() {
            return Some(tx);
        }
        let (tx, rx) = std::sync::mpsc::channel::<PowerCommand>();
        if POWER_WORKER_TX.set(tx).is_err() {
            return POWER_WORKER_TX.get();
        }
        let _ = std::thread::Builder::new()
            .name("andromeda-power-worker".to_string())
            .spawn(move || {
                use std::time::{Duration, Instant};

                const ECO_DEBOUNCE: Duration = Duration::from_millis(1_000);
                let mut last_prio: Option<(bool, bool)> = None;
                let mut last_tray_eco = false;
                let mut last_scan_at: Option<Instant> = None;

                while let Ok(first_cmd) = rx.recv() {
                    let mut pending_prio: Option<(bool, bool)> = None;
                    let mut want_eco_disable = false;
                    let mut want_tray_eco_enable = false;
                    let mut shutdown = false;

                    let mut consume = |cmd: PowerCommand| match cmd {
                        PowerCommand::ApplyPriority { in_call, streaming } => {
                            pending_prio = Some((in_call, streaming));
                            want_tray_eco_enable = false;
                        }
                        PowerCommand::DisableEcoQos => {
                            want_eco_disable = true;
                            want_tray_eco_enable = false;
                        }
                        PowerCommand::EnableTrayEcoQos => {
                            want_tray_eco_enable = true;
                            want_eco_disable = false;
                        }
                        PowerCommand::Shutdown => {
                            shutdown = true;
                        }
                    };

                    consume(first_cmd);
                    while let Ok(next_cmd) = rx.try_recv() {
                        consume(next_cmd);
                    }

                    if shutdown {
                        set_high_res_timer(false);
                        unsafe {
                            let _ = SetThreadExecutionState(ES_CONTINUOUS);
                        }
                        return;
                    }

                    if let Some((in_call, streaming)) = pending_prio {
                        let state_changed =
                            last_prio != Some((in_call, streaming)) || last_tray_eco;
                        let debounced_ok = last_scan_at
                            .map(|t| t.elapsed() >= ECO_DEBOUNCE)
                            .unwrap_or(true);
                        if state_changed || debounced_ok {
                            execute_runtime_priority_on_worker(in_call, streaming);
                            last_prio = Some((in_call, streaming));
                            last_tray_eco = false;
                            last_scan_at = Some(Instant::now());
                        }
                    } else if want_tray_eco_enable {
                        if !last_tray_eco {
                            let _ = enable_tray_eco_qos_for_process_tree();
                            last_tray_eco = true;
                            last_prio = Some((false, false));
                            last_scan_at = Some(Instant::now());
                        }
                    } else if want_eco_disable {
                        let debounced_ok = last_tray_eco
                            || last_scan_at
                                .map(|t| t.elapsed() >= ECO_DEBOUNCE)
                                .unwrap_or(true);
                        if debounced_ok {
                            let _ = disable_eco_qos_for_process_tree();
                            last_tray_eco = false;
                            last_scan_at = Some(Instant::now());
                        }
                    }
                }
            });
        POWER_WORKER_TX.get()
    }

    pub fn apply_runtime_priority(in_call: bool, streaming: bool) -> bool {
        if let Some(tx) = power_worker_sender() {
            return tx
                .send(PowerCommand::ApplyPriority { in_call, streaming })
                .is_ok();
        }
        false
    }

    pub fn request_disable_eco_qos() {
        if let Some(tx) = power_worker_sender() {
            let _ = tx.send(PowerCommand::DisableEcoQos);
        }
    }

    pub fn request_enable_tray_eco_qos() {
        if let Some(tx) = power_worker_sender() {
            let _ = tx.send(PowerCommand::EnableTrayEcoQos);
        }
    }

    pub fn shutdown_power_worker() {
        set_high_res_timer(false);
        if let Some(tx) = POWER_WORKER_TX.get() {
            let _ = tx.send(PowerCommand::Shutdown);
        }
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
    pub(super) enum GpuEngineKind {
        ThreeD,
        Encode,
        Decode,
        Copy,
        Other,
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub(super) struct ParsedPdhGpuInstance {
        pub pid: u32,
        pub luid: u64,
        pub engine_key: String,
        pub kind: GpuEngineKind,
    }

    fn parse_luid_from_engine_key(engine_key: &str) -> u64 {
        let Some(pos) = engine_key.find("luid_") else {
            return 0;
        };
        let rest = &engine_key[pos + 5..];
        let mut parts = rest.split('_');
        let Some(high_str) = parts.next() else {
            return 0;
        };
        let Some(low_str) = parts.next() else {
            return 0;
        };
        let high = u32::from_str_radix(high_str.trim_start_matches("0x"), 16).unwrap_or(0);
        let low = u32::from_str_radix(low_str.trim_start_matches("0x"), 16).unwrap_or(0);
        ((high as u64) << 32) | (low as u64)
    }

    fn classify_gpu_engine_kind(engine_key: &str) -> GpuEngineKind {
        let Some(pos) = engine_key.find("engtype_") else {
            return GpuEngineKind::Other;
        };
        let eng_type = engine_key[pos + 8..].trim();
        if eng_type == "3d" || eng_type == "highpriority3d" {
            GpuEngineKind::ThreeD
        } else if eng_type.starts_with("videoencode") || eng_type == "encode" {
            GpuEngineKind::Encode
        } else if eng_type.starts_with("videodecode") || eng_type == "decode" {
            GpuEngineKind::Decode
        } else if eng_type.starts_with("copy") {
            GpuEngineKind::Copy
        } else {
            GpuEngineKind::Other
        }
    }

    pub(super) fn parse_pdh_gpu_instance_details(name: &str) -> Option<ParsedPdhGpuInstance> {
        let lower = name.trim().to_ascii_lowercase();
        let rest = lower.strip_prefix("pid_")?;
        let sep = rest.find('_')?;
        let pid = rest[..sep].parse::<u32>().ok()?;
        let engine_key = rest[sep + 1..].trim();
        if engine_key.is_empty() {
            return None;
        }
        let luid = parse_luid_from_engine_key(engine_key);
        let kind = classify_gpu_engine_kind(engine_key);
        Some(ParsedPdhGpuInstance {
            pid,
            luid,
            engine_key: engine_key.to_string(),
            kind,
        })
    }

    #[cfg(test)]
    pub(super) fn parse_pdh_gpu_instance_name(name: &str) -> Option<(u32, String)> {
        parse_pdh_gpu_instance_details(name).map(|p| (p.pid, p.engine_key))
    }

    #[derive(Clone, Copy)]
    struct PdhEngineEntry {
        luid: u64,
        kind: GpuEngineKind,
        pct: f64,
    }

    fn aggregate_engine_entries<'a>(
        entries: impl Iterator<Item = (&'a str, PdhEngineEntry)>,
    ) -> (GpuEngineBreakdown, HashMap<u64, GpuEngineBreakdown>) {
        // 1. Суммируем загрузку разных PID на одном и том же физическом движке (`engine_key`), зажимая до 100%
        let mut by_engine: HashMap<&'a str, PdhEngineEntry> = HashMap::new();
        for (eng_key, item) in entries {
            by_engine
                .entry(eng_key)
                .and_modify(|acc| {
                    acc.pct = (acc.pct + item.pct).clamp(0.0, 100.0);
                })
                .or_insert(PdhEngineEntry {
                    luid: item.luid,
                    kind: item.kind,
                    pct: item.pct.clamp(0.0, 100.0),
                });
        }

        // 2. Агрегируем по LUID адаптера, разделяя 3D / VideoEncode / VideoDecode / Copy (Audit 7.3)
        let mut by_luid: HashMap<u64, GpuEngineBreakdown> = HashMap::new();
        for item in by_engine.values() {
            let slot = by_luid.entry(item.luid).or_insert(GpuEngineBreakdown {
                primary_luid: if item.luid != 0 { Some(item.luid) } else { None },
                ..GpuEngineBreakdown::default()
            });
            slot.gpu_pct = slot.gpu_pct.max(item.pct);
            match item.kind {
                GpuEngineKind::ThreeD => slot.gpu_3d_pct = slot.gpu_3d_pct.max(item.pct),
                GpuEngineKind::Encode => slot.gpu_encode_pct = slot.gpu_encode_pct.max(item.pct),
                GpuEngineKind::Decode => slot.gpu_decode_pct = slot.gpu_decode_pct.max(item.pct),
                GpuEngineKind::Copy => slot.gpu_copy_pct = slot.gpu_copy_pct.max(item.pct),
                GpuEngineKind::Other => {}
            }
        }

        // 3. Сводная нагрузка по системе/группе PID + LUID наиболее нагруженного адаптера
        let mut overall = GpuEngineBreakdown::default();
        let mut best_luid_load = -1.0f64;
        for (&luid, br) in &by_luid {
            overall.gpu_pct = overall.gpu_pct.max(br.gpu_pct);
            overall.gpu_3d_pct = overall.gpu_3d_pct.max(br.gpu_3d_pct);
            overall.gpu_encode_pct = overall.gpu_encode_pct.max(br.gpu_encode_pct);
            overall.gpu_decode_pct = overall.gpu_decode_pct.max(br.gpu_decode_pct);
            overall.gpu_copy_pct = overall.gpu_copy_pct.max(br.gpu_copy_pct);
            if luid != 0 && br.gpu_pct > best_luid_load {
                best_luid_load = br.gpu_pct;
                overall.primary_luid = Some(luid);
            }
        }

        (overall, by_luid)
    }

    #[derive(Clone)]
    struct PdhGpuSample {
        sys_breakdown: GpuEngineBreakdown,
        sys_by_luid: HashMap<u64, GpuEngineBreakdown>,
        /// `pid -> (engine_key -> (luid, kind, utilization_pct))`
        by_pid_engine: HashMap<u32, HashMap<String, PdhEngineEntry>>,
    }

    impl PdhGpuSample {
        fn empty() -> Self {
            Self {
                sys_breakdown: GpuEngineBreakdown::default(),
                sys_by_luid: HashMap::new(),
                by_pid_engine: HashMap::new(),
            }
        }

        fn gpu_breakdown_for_pid(&self, pid: u32) -> GpuEngineBreakdown {
            let Some(engines) = self.by_pid_engine.get(&pid) else {
                return GpuEngineBreakdown::default();
            };
            aggregate_engine_entries(engines.iter().map(|(k, v)| (k.as_str(), *v))).0
        }

        fn gpu_breakdown_for_pids(&self, pids: &[u32]) -> GpuEngineBreakdown {
            if pids.is_empty() {
                return GpuEngineBreakdown::default();
            }
            let iter = pids.iter().flat_map(|pid| {
                self.by_pid_engine
                    .get(pid)
                    .into_iter()
                    .flat_map(|engines| engines.iter().map(|(k, v)| (k.as_str(), *v)))
            });
            aggregate_engine_entries(iter).0
        }

        fn gpu_pct_for_pids(&self, pids: &[u32]) -> f64 {
            self.gpu_breakdown_for_pids(pids).gpu_pct
        }
    }

    #[derive(Clone)]
    pub(super) struct DxgiAdapterVramInfo {
        name: String,
        vram_used_mb: f64,
        vram_budget_mb: f64,
    }

    /// Опрашивает `IDXGIAdapter3::QueryVideoMemoryInfo` для каждого аппаратного видеоадаптера с привязкой к LUID (Audit 7.3).
    pub(super) fn query_dxgi_vram_by_luid() -> HashMap<u64, DxgiAdapterVramInfo> {
        const BYTES_PER_MB: f64 = 1024.0 * 1024.0;
        let mut out = HashMap::new();
        let Ok(factory) = (unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }) else {
            return out;
        };

        for idx in 0..16u32 {
            let Ok(adapter1) = (unsafe { factory.EnumAdapters1(idx) }) else {
                break;
            };
            let Ok(desc) = (unsafe { adapter1.GetDesc1() }) else {
                continue;
            };
            if (desc.Flags & (DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32)) != 0 {
                continue;
            }
            let luid = ((desc.AdapterLuid.HighPart as u32 as u64) << 32)
                | (desc.AdapterLuid.LowPart as u64);
            let nul_pos = desc
                .Description
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(desc.Description.len());
            let name = String::from_utf16_lossy(&desc.Description[..nul_pos])
                .trim()
                .to_string();

            let Ok(adapter3) = adapter1.cast::<IDXGIAdapter3>() else {
                continue;
            };
            let mut mem_info = DXGI_QUERY_VIDEO_MEMORY_INFO::default();
            if unsafe {
                adapter3.QueryVideoMemoryInfo(0, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, &mut mem_info)
            }
            .is_ok()
            {
                out.insert(
                    luid,
                    DxgiAdapterVramInfo {
                        name,
                        vram_used_mb: ((mem_info.CurrentUsage as f64 / BYTES_PER_MB) * 10.0)
                            .round()
                            / 10.0,
                        vram_budget_mb: ((mem_info.Budget as f64 / BYTES_PER_MB) * 10.0).round()
                            / 10.0,
                    },
                );
            }
        }
        out
    }

    /// Без аллокаций извлекает `pid` из UTF-16 имени PDH-счётчика вида `pid_<num>_luid_...`.
    #[cfg(test)]
    pub(super) fn parse_pdh_pid_prefix_utf16(slice: &[u16]) -> Option<u32> {
        if slice.len() < 6 {
            return None;
        }
        // "pid_" без учёта регистра
        let b0 = slice[0] | 0x20;
        let b1 = slice[1] | 0x20;
        let b2 = slice[2] | 0x20;
        if b0 != b'p' as u16 || b1 != b'i' as u16 || b2 != b'd' as u16 || slice[3] != b'_' as u16 {
            return None;
        }
        let mut pid: u32 = 0;
        for (digits, &ch) in slice[4..].iter().enumerate() {
            if ch == b'_' as u16 {
                return if digits > 0 { Some(pid) } else { None };
            }
            if !(b'0' as u16..=b'9' as u16).contains(&ch) {
                return None;
            }
            pid = pid.checked_mul(10)?.checked_add((ch - b'0' as u16) as u32)?;
        }
        None
    }

    /// Безопасно читает NUL-терминированную UTF-16 строку из PDH-буфера со строгой проверкой границ и `read_unaligned` (Audit 1.10).
    fn read_bounded_pdh_utf16(ptr: *const u16, buf_start: usize, buf_end: usize) -> Option<Vec<u16>> {
        if ptr.is_null() {
            return None;
        }
        let addr = ptr as usize;
        if addr < buf_start || addr >= buf_end {
            return None;
        }
        let max_units = ((buf_end - addr) / size_of::<u16>()).min(512);
        if max_units == 0 {
            return None;
        }
        let mut units = Vec::with_capacity(max_units.min(128));
        for i in 0..max_units {
            let ch = unsafe { std::ptr::read_unaligned(ptr.add(i)) };
            if ch == 0 {
                break;
            }
            units.push(ch);
        }
        if units.is_empty() {
            None
        } else {
            Some(units)
        }
    }

    struct PdhGpuSampler {
        query: isize,
        counter: isize,
        primed: bool,
        raw_buf: Vec<u64>,
    }

    impl PdhGpuSampler {
        fn new() -> Self {
            let mut sampler = Self {
                query: 0,
                counter: 0,
                primed: false,
                raw_buf: Vec::new(),
            };
            sampler.ensure_open();
            sampler
        }

        fn ensure_open(&mut self) -> bool {
            if self.query != 0 && self.counter != 0 {
                return true;
            }
            self.close();

            let mut query: isize = 0;
            let open_status = unsafe { PdhOpenQueryW(std::ptr::null(), 0, &mut query) };
            if open_status != 0 || query == 0 {
                return false;
            }

            let path: Vec<u16> = "\\GPU Engine(*)\\Utilization Percentage"
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect();
            let mut counter: isize = 0;
            let add_status =
                unsafe { PdhAddEnglishCounterW(query, path.as_ptr(), 0, &mut counter) };
            if add_status != 0 || counter == 0 {
                unsafe {
                    let _ = PdhCloseQuery(query);
                }
                return false;
            }

            let collect_status = unsafe { PdhCollectQueryData(query) };
            self.query = query;
            self.counter = counter;
            self.primed = collect_status == 0;
            true
        }

        fn close(&mut self) {
            if self.query != 0 {
                unsafe {
                    let _ = PdhCloseQuery(self.query);
                }
                self.query = 0;
                self.counter = 0;
                self.primed = false;
            }
        }

        fn sample(&mut self) -> PdhGpuSample {
            if !self.ensure_open() {
                return PdhGpuSample::empty();
            }

            let status = unsafe { PdhCollectQueryData(self.query) };
            if status != 0 {
                self.close();
                return PdhGpuSample::empty();
            }
            if !self.primed {
                self.primed = true;
                return PdhGpuSample::empty();
            }

            let mut buf_size: u32 = 0;
            let mut item_count: u32 = 0;
            let probe = unsafe {
                PdhGetFormattedCounterArrayW(
                    self.counter,
                    PDH_FMT_DOUBLE,
                    &mut buf_size,
                    &mut item_count,
                    std::ptr::null_mut(),
                )
            };
            if probe != PDH_MORE_DATA || buf_size == 0 || buf_size > 16 * 1024 * 1024 {
                return PdhGpuSample::empty();
            }

            let u64_len = (buf_size as usize).div_ceil(size_of::<u64>()).max(4);
            if self.raw_buf.len() < u64_len {
                self.raw_buf.resize(u64_len, 0);
            }
            let fetch = unsafe {
                PdhGetFormattedCounterArrayW(
                    self.counter,
                    PDH_FMT_DOUBLE,
                    &mut buf_size,
                    &mut item_count,
                    self.raw_buf.as_mut_ptr() as *mut std::ffi::c_void,
                )
            };
            if fetch != 0 || item_count == 0 {
                return PdhGpuSample::empty();
            }

            let buf_bytes = self.raw_buf.len() * size_of::<u64>();
            let item_align = std::mem::align_of::<PdhFmtCounterValueItemW>();
            if (buf_size as usize) > buf_bytes
                || !(self.raw_buf.as_ptr() as usize).is_multiple_of(item_align)
            {
                return PdhGpuSample::empty();
            }
            let buf_start = self.raw_buf.as_ptr() as usize;
            let buf_end = buf_start.saturating_add(buf_bytes);
            let max_items = (buf_size as usize) / size_of::<PdhFmtCounterValueItemW>();
            let count = (item_count as usize).min(max_items);
            let items = unsafe {
                std::slice::from_raw_parts(
                    self.raw_buf.as_ptr() as *const PdhFmtCounterValueItemW,
                    count,
                )
            };

            let mut by_pid_engine: HashMap<u32, HashMap<String, PdhEngineEntry>> = HashMap::new();
            let mut sys_by_engine: HashMap<String, PdhEngineEntry> = HashMap::new();

            for item in items {
                let c_status = item.fmt_value.c_status;
                if c_status != PDH_CSTATUS_VALID_DATA && c_status != PDH_CSTATUS_NEW_DATA {
                    continue;
                }
                let val = item.fmt_value.double_value;
                if !val.is_finite() || val <= 0.0 || item.sz_name.is_null() {
                    continue;
                }
                let clamped = val.clamp(0.0, 100.0);

                // Читаем NUL-терминированное UTF-16 имя экземпляра в пределах выделенного буфера (Audit 1.10)
                let Some(name_units) = read_bounded_pdh_utf16(item.sz_name, buf_start, buf_end)
                else {
                    continue;
                };
                let name = String::from_utf16_lossy(&name_units);
                if let Some(parsed) = parse_pdh_gpu_instance_details(&name) {
                    sys_by_engine
                        .entry(parsed.engine_key.clone())
                        .and_modify(|e| e.pct = (e.pct + clamped).min(100.0))
                        .or_insert(PdhEngineEntry {
                            luid: parsed.luid,
                            kind: parsed.kind,
                            pct: clamped,
                        });
                    let pid_engines = by_pid_engine.entry(parsed.pid).or_default();
                    pid_engines
                        .entry(parsed.engine_key)
                        .and_modify(|e| e.pct = (e.pct + clamped).min(100.0))
                        .or_insert(PdhEngineEntry {
                            luid: parsed.luid,
                            kind: parsed.kind,
                            pct: clamped,
                        });
                }
            }

            let (sys_breakdown, sys_by_luid) =
                aggregate_engine_entries(sys_by_engine.iter().map(|(k, v)| (k.as_str(), *v)));

            PdhGpuSample {
                sys_breakdown,
                sys_by_luid,
                by_pid_engine,
            }
        }
    }

    impl Drop for PdhGpuSampler {
        fn drop(&mut self) {
            self.close();
        }
    }

    fn query_system_cpu_ticks() -> Option<(u64, u64, u64)> {
        let mut idle = FileTime::default();
        let mut kernel = FileTime::default();
        let mut user = FileTime::default();
        let ok = unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) != 0 };
        if ok {
            Some((idle.to_u64(), kernel.to_u64(), user.to_u64()))
        } else {
            None
        }
    }

    fn query_system_memory_mb() -> (u64, u64, u64) {
        let mut status: MemoryStatusEx = unsafe { std::mem::zeroed() };
        status.dw_length = size_of::<MemoryStatusEx>() as u32;
        if unsafe { GlobalMemoryStatusEx(&mut status) == 0 } {
            return (0, 0, 0);
        }
        const BYTES_PER_MB: u64 = 1024 * 1024;
        let total_mb = status.ull_total_phys / BYTES_PER_MB;
        let free_mb = status.ull_avail_phys / BYTES_PER_MB;
        let used_mb = total_mb.saturating_sub(free_mb);
        (used_mb, total_mb, free_mb)
    }

    fn is_handle_eco_qos(handle: HANDLE) -> bool {
        let mut state = ProcessPowerThrottlingState {
            version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            control_mask: 0,
            state_mask: 0,
        };
        let ok = unsafe {
            GetProcessInformation(
                handle,
                PROCESS_POWER_THROTTLING_CLASS,
                &mut state as *mut ProcessPowerThrottlingState as *mut std::ffi::c_void,
                size_of::<ProcessPowerThrottlingState>() as u32,
            ) != 0
        };
        if ok && (state.state_mask & PROCESS_POWER_THROTTLING_EXECUTION_SPEED) != 0 {
            return true;
        }
        unsafe { GetPriorityClass(handle) == IDLE_PRIORITY_CLASS }
    }

    /// Опрашивает `eco_qos`, `gdi_objs` и `user_objs` исключительно для собственных процессов Andromeda
    /// (`sparta.exe` и её ~5 дочерних `msedgewebview2.exe`, никогда не вызывается для чужих процессов ОС).
    fn query_own_proc_eco_and_gui(pid: u32, self_pid: u32) -> (bool, u32, u32) {
        let (handle, owned) = if pid == self_pid {
            (unsafe { GetCurrentProcess() }, false)
        } else {
            let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
            if h.is_null() {
                return (false, 0, 0);
            }
            (h, true)
        };

        let eco_qos = is_handle_eco_qos(handle);
        let win_handle = WinHandle(handle);
        let gdi_objs = unsafe { GetGuiResources(win_handle, GR_GDIOBJECTS) };
        let user_objs = unsafe { GetGuiResources(win_handle, GR_USEROBJECTS) };

        if owned {
            unsafe {
                let _ = CloseHandle(handle);
            }
        }
        (eco_qos, gdi_objs, user_objs)
    }

    pub struct SystemLoadTracker {
        prev_sys_times: Option<(u64, u64, u64)>,
        prev_proc_cpu: HashMap<u32, (u64, u64)>,
    }

    impl SystemLoadTracker {
        pub fn new() -> Self {
            let prev_sys_times = query_system_cpu_ticks();
            let procs = snapshot_all_processes();
            let mut prev_proc_cpu = HashMap::with_capacity(procs.len());
            for p in &procs {
                if p.pid == 0 {
                    continue;
                }
                prev_proc_cpu.insert(p.pid, (p.creation_100ns, p.cpu_100ns));
            }
            // Прогреваем единый кэшируемый PDH GPU сэмплер (Audit 2.4)
            let _ = sample_shared_gpu_full();
            Self {
                prev_sys_times,
                prev_proc_cpu,
            }
        }

        pub fn sample(&mut self) -> super::SystemLoadSnapshot {
            const BYTES_PER_MB: f64 = 1024.0 * 1024.0;

            let cur_sys_times = query_system_cpu_ticks();
            let (sys_cpu_pct, sys_total_delta) = match (self.prev_sys_times, cur_sys_times) {
                (Some((pi, pk, pu)), Some((ci, ck, cu))) => {
                    let idle_d = ci.saturating_sub(pi);
                    let kern_d = ck.saturating_sub(pk);
                    let user_d = cu.saturating_sub(pu);
                    let total_d = kern_d.saturating_add(user_d);
                    let busy_d = total_d.saturating_sub(idle_d);
                    let pct = if total_d > 0 {
                        ((busy_d as f64 / total_d as f64) * 100.0).clamp(0.0, 100.0)
                    } else {
                        0.0
                    };
                    (pct, total_d)
                }
                _ => (0.0, 0),
            };
            self.prev_sys_times = cur_sys_times;

            let (sys_ram_used_mb, sys_ram_total_mb, sys_ram_free_mb) = query_system_memory_mb();
            let gpu_sample = sample_shared_gpu_full();
            let dxgi_vram_map = query_dxgi_vram_by_luid();

            // Единый syscall NtQuerySystemInformation(SystemProcessInformation) для 100% процессов ОС (Audit 7.3)
            let procs = snapshot_all_processes();
            let self_pid = unsafe { GetCurrentProcessId() };
            let wv_tree = collect_andromeda_webview2_tree_from_snapshot(&procs);
            store_cached_webview2_tree(&wv_tree);
            let wv_pid_set: HashSet<u32> = wv_tree.all_pids.iter().copied().collect();

            struct ProcMetrics {
                cpu_pct: f64,
                gpu: GpuEngineBreakdown,
                ram_mb: f64,
                handles: u32,
                threads: u32,
            }

            let mut next_proc_cpu: HashMap<u32, (u64, u64)> = HashMap::with_capacity(procs.len());
            let mut per_pid_metrics: HashMap<u32, ProcMetrics> = HashMap::with_capacity(procs.len());

            // Агрегация всех приложений ОС по EXE для Топ-5 CPU/GPU-виновников (без смешивания чужих WebView2)
            struct ExeAccum {
                display_name: String,
                primary_pid: u32,
                primary_score: f64,
                cpu_pct: f64,
                ram_mb: f64,
                handles: u32,
                threads: u32,
                pids: Vec<u32>,
            }
            let mut by_exe: HashMap<String, ExeAccum> = HashMap::new();

            for p in &procs {
                if p.pid == 0 {
                    continue;
                }
                next_proc_cpu.insert(p.pid, (p.creation_100ns, p.cpu_100ns));

                let cpu_pct = if sys_total_delta > 0 {
                    match self.prev_proc_cpu.get(&p.pid) {
                        Some(&(prev_create, prev_cpu)) if prev_create == p.creation_100ns => {
                            let delta = p.cpu_100ns.saturating_sub(prev_cpu);
                            ((delta as f64 / sys_total_delta as f64) * 100.0).clamp(0.0, 100.0)
                        }
                        _ => 0.0,
                    }
                } else {
                    0.0
                };
                let gpu = gpu_sample.gpu_breakdown_for_pid(p.pid);
                let ram_mb = (p.private_ws_bytes as f64) / BYTES_PER_MB;

                per_pid_metrics.insert(
                    p.pid,
                    ProcMetrics {
                        cpu_pct,
                        gpu,
                        ram_mb,
                        handles: p.handles,
                        threads: p.threads,
                    },
                );

                let exe_lower = p.exe_name.to_ascii_lowercase();
                if exe_lower.is_empty()
                    || exe_lower == "system idle process"
                    || exe_lower == "memory compression"
                {
                    continue;
                }

                // Изолируем собственные процессы msedgewebview2.exe текущей Sparta от чужих WebView2 Windows (Audit 7.3)
                let (group_key, display_name) = if exe_lower == "msedgewebview2.exe" {
                    if wv_pid_set.contains(&p.pid) {
                        (
                            "msedgewebview2.exe[sparta]".to_string(),
                            "msedgewebview2.exe[sparta]".to_string(),
                        )
                    } else {
                        (
                            "msedgewebview2.exe[other]".to_string(),
                            "msedgewebview2.exe[other]".to_string(),
                        )
                    }
                } else {
                    (exe_lower, p.exe_name.clone())
                };

                // INVARIANT: Rank CPU/GPU culprit processes purely by CPU+GPU load with zero RAM weight (Audit 7.3).
                let proc_score = compute_culprit_score(cpu_pct, gpu.gpu_pct);
                let entry = by_exe.entry(group_key).or_insert_with(|| ExeAccum {
                    display_name,
                    primary_pid: p.pid,
                    primary_score: -1.0,
                    cpu_pct: 0.0,
                    ram_mb: 0.0,
                    handles: 0,
                    threads: 0,
                    pids: Vec::new(),
                });
                entry.cpu_pct = (entry.cpu_pct + cpu_pct).min(100.0);
                entry.ram_mb += ram_mb;
                entry.handles = entry.handles.saturating_add(p.handles);
                entry.threads = entry.threads.saturating_add(p.threads);
                entry.pids.push(p.pid);
                if proc_score > entry.primary_score {
                    entry.primary_score = proc_score;
                    entry.primary_pid = p.pid;
                }
            }

            self.prev_proc_cpu = next_proc_cpu;

            // 1. Главный процесс Andromeda (`sparta.exe`) + счётчики утечек ОС (`handles`, `threads`, `gdi_objs`, `user_objs`)
            let (app_eco_qos, app_gdi_objs, app_user_objs) =
                query_own_proc_eco_and_gui(self_pid, self_pid);
            let (app_cpu_pct, app_gpu, app_ram_mb, app_handles, app_threads) = per_pid_metrics
                .get(&self_pid)
                .map(|m| (m.cpu_pct, m.gpu, m.ram_mb, m.handles, m.threads))
                .unwrap_or((0.0, GpuEngineBreakdown::default(), 0.0, 0, 0));
            let app_resources = ProcessResourceCounters {
                handles: app_handles,
                threads: app_threads,
                gdi_objs: app_gdi_objs,
                user_objs: app_user_objs,
            };

            // 2. Суммарно все строгие дочерние msedgewebview2.exe текущей Sparta (`PrivateWorkingSet` + утечки ОС)
            let mut webview2_cpu_pct = 0.0f64;
            let mut webview2_ram_mb = 0.0f64;
            let mut webview2_eco_qos = false;
            let mut webview2_resources = ProcessResourceCounters::default();
            for &pid in &wv_tree.all_pids {
                if let Some(m) = per_pid_metrics.get(&pid) {
                    webview2_cpu_pct += m.cpu_pct;
                    webview2_ram_mb += m.ram_mb;
                    webview2_resources.handles = webview2_resources.handles.saturating_add(m.handles);
                    webview2_resources.threads = webview2_resources.threads.saturating_add(m.threads);
                }
                let (eco, gdi, user) = query_own_proc_eco_and_gui(pid, self_pid);
                if eco {
                    webview2_eco_qos = true;
                }
                webview2_resources.gdi_objs = webview2_resources.gdi_objs.saturating_add(gdi);
                webview2_resources.user_objs = webview2_resources.user_objs.saturating_add(user);
            }
            webview2_cpu_pct = webview2_cpu_pct.clamp(0.0, 100.0);
            let webview2_gpu = gpu_sample.gpu_breakdown_for_pids(&wv_tree.all_pids);
            let webview2_count = wv_tree.all_pids.len() as u32;

            // 3. Отдельно GPU-подпроцесс WebView2 (`--type=gpu-process` или самый нагруженный по GPU)
            let wv2_gpu_pid = wv_tree
                .gpu_process_pids
                .iter()
                .copied()
                .max_by(|a, b| {
                    let ga = per_pid_metrics.get(a).map(|m| m.gpu.gpu_pct).unwrap_or(0.0);
                    let gb = per_pid_metrics.get(b).map(|m| m.gpu.gpu_pct).unwrap_or(0.0);
                    ga.total_cmp(&gb)
                })
                .or_else(|| {
                    wv_tree.all_pids.iter().copied().max_by(|a, b| {
                        let ga = per_pid_metrics.get(a).map(|m| m.gpu.gpu_pct).unwrap_or(0.0);
                        let gb = per_pid_metrics.get(b).map(|m| m.gpu.gpu_pct).unwrap_or(0.0);
                        ga.total_cmp(&gb)
                    })
                });
            let webview2_gpu_proc = wv2_gpu_pid.map(|pid| {
                let (cpu, gpu, ram) = per_pid_metrics
                    .get(&pid)
                    .map(|m| (m.cpu_pct, m.gpu, m.ram_mb))
                    .unwrap_or((0.0, GpuEngineBreakdown::default(), 0.0));
                super::WebView2GpuProcessLoad {
                    pid,
                    cpu_pct: cpu,
                    gpu_pct: gpu.gpu_pct,
                    gpu_3d_pct: gpu.gpu_3d_pct,
                    gpu_encode_pct: gpu.gpu_encode_pct,
                    gpu_decode_pct: gpu.gpu_decode_pct,
                    gpu_copy_pct: gpu.gpu_copy_pct,
                    ram_mb: ram,
                }
            });

            // 4. Агрегация видеоадаптеров по LUID (PDH движки + DXGI QueryVideoMemoryInfo VRAM)
            let mut all_luids: HashSet<u64> = gpu_sample.sys_by_luid.keys().copied().collect();
            all_luids.extend(dxgi_vram_map.keys().copied());
            all_luids.remove(&0);
            let mut gpu_adapters: Vec<GpuAdapterLoad> = all_luids
                .into_iter()
                .map(|luid| {
                    let br = gpu_sample
                        .sys_by_luid
                        .get(&luid)
                        .copied()
                        .unwrap_or_default();
                    let vram = dxgi_vram_map.get(&luid);
                    GpuAdapterLoad {
                        luid,
                        luid_hex: format_luid_hex(luid),
                        name: vram.map(|v| v.name.clone()).unwrap_or_default(),
                        gpu_pct: br.gpu_pct,
                        gpu_3d_pct: br.gpu_3d_pct,
                        gpu_encode_pct: br.gpu_encode_pct,
                        gpu_decode_pct: br.gpu_decode_pct,
                        gpu_copy_pct: br.gpu_copy_pct,
                        vram_used_mb: vram.map(|v| v.vram_used_mb).unwrap_or(0.0),
                        vram_budget_mb: vram.map(|v| v.vram_budget_mb).unwrap_or(0.0),
                    }
                })
                .collect();
            gpu_adapters.sort_by(|a, b| {
                b.gpu_pct
                    .total_cmp(&a.gpu_pct)
                    .then_with(|| b.vram_used_mb.total_cmp(&a.vram_used_mb))
                    .then_with(|| a.luid.cmp(&b.luid))
            });

            let vram_used_mb = gpu_sample
                .sys_breakdown
                .primary_luid
                .and_then(|luid| dxgi_vram_map.get(&luid).map(|v| v.vram_used_mb))
                .or_else(|| gpu_adapters.first().map(|a| a.vram_used_mb))
                .unwrap_or(0.0);

            // 5. Топ-5 CPU/GPU-виновников по EXE (без RAM-коэффициента, Audit 7.3)
            let mut top_apps: Vec<(f64, super::TopProcessLoad)> = by_exe
                .into_values()
                .map(|acc| {
                    let gpu = gpu_sample.gpu_breakdown_for_pids(&acc.pids);
                    let score = compute_culprit_score(acc.cpu_pct, gpu.gpu_pct);
                    (
                        score,
                        super::TopProcessLoad {
                            exe_name: acc.display_name,
                            pid: acc.primary_pid,
                            cpu_pct: acc.cpu_pct,
                            gpu_pct: gpu.gpu_pct,
                            gpu_3d_pct: gpu.gpu_3d_pct,
                            gpu_encode_pct: gpu.gpu_encode_pct,
                            gpu_decode_pct: gpu.gpu_decode_pct,
                            gpu_copy_pct: gpu.gpu_copy_pct,
                            gpu_luid: gpu.primary_luid,
                            ram_mb: acc.ram_mb,
                            handles: acc.handles,
                            threads: acc.threads,
                        },
                    )
                })
                .collect();
            top_apps.sort_by(|a, b| {
                b.0.total_cmp(&a.0)
                    .then_with(|| b.1.cpu_pct.total_cmp(&a.1.cpu_pct))
                    .then_with(|| b.1.gpu_pct.total_cmp(&a.1.gpu_pct))
                    .then_with(|| a.1.pid.cmp(&b.1.pid))
            });
            let top_processes: Vec<super::TopProcessLoad> = top_apps
                .into_iter()
                .take(5)
                .map(|(_, item)| item)
                .collect();

            super::SystemLoadSnapshot {
                sys_cpu_pct,
                sys_gpu_pct: gpu_sample.sys_breakdown.gpu_pct,
                sys_gpu_3d_pct: gpu_sample.sys_breakdown.gpu_3d_pct,
                sys_gpu_encode_pct: gpu_sample.sys_breakdown.gpu_encode_pct,
                sys_gpu_decode_pct: gpu_sample.sys_breakdown.gpu_decode_pct,
                sys_gpu_copy_pct: gpu_sample.sys_breakdown.gpu_copy_pct,
                sys_gpu_luid: gpu_sample.sys_breakdown.primary_luid,
                vram_used_mb,
                gpu_adapters,
                sys_ram_used_mb,
                sys_ram_total_mb,
                sys_ram_free_mb,
                app_cpu_pct,
                app_gpu_pct: app_gpu.gpu_pct,
                app_gpu_3d_pct: app_gpu.gpu_3d_pct,
                app_gpu_encode_pct: app_gpu.gpu_encode_pct,
                app_gpu_decode_pct: app_gpu.gpu_decode_pct,
                app_gpu_copy_pct: app_gpu.gpu_copy_pct,
                app_ram_mb,
                app_eco_qos,
                app_resources,
                webview2_cpu_pct,
                webview2_gpu_pct: webview2_gpu.gpu_pct,
                webview2_gpu_3d_pct: webview2_gpu.gpu_3d_pct,
                webview2_gpu_encode_pct: webview2_gpu.gpu_encode_pct,
                webview2_gpu_decode_pct: webview2_gpu.gpu_decode_pct,
                webview2_gpu_copy_pct: webview2_gpu.gpu_copy_pct,
                webview2_ram_mb,
                webview2_count,
                webview2_eco_qos,
                webview2_resources,
                webview2_gpu_proc,
                webview2_frontend: super::get_fresh_webview2_frontend_metrics(),
                top_processes,
            }
        }
    }

    /// Лёгкий 1-секундный трекер потребления ресурсов строго самой Andromeda
    /// (`sparta.exe` + её строгие дочерние процессы `msedgewebview2.exe`, `PrivateWorkingSet`).
    /// Использует единый syscall `NtQuerySystemInformation` и кэшируемый PDH GPU сэмплер (Audit 2.4, 7.3).
    pub struct AppOnlyPerfTracker {
        self_pid: u32,
        cached_pids: Vec<u32>,
        prev_sys_times: Option<(u64, u64, u64)>,
        prev_proc_cpu: HashMap<u32, (u64, u64)>,
    }

    impl AppOnlyPerfTracker {
        pub fn new() -> Self {
            Self {
                self_pid: unsafe { GetCurrentProcessId() },
                cached_pids: Vec::with_capacity(12),
                prev_sys_times: None,
                prev_proc_cpu: HashMap::with_capacity(12),
            }
        }

        pub fn pause(&mut self) {
            self.prev_sys_times = None;
            self.prev_proc_cpu.clear();
            self.cached_pids.clear();
            close_shared_gpu_if_idle();
        }

        fn update_app_pids_from_snapshot(&mut self, procs: &[SnapshotProcess]) {
            let wv_tree = collect_webview2_tree_for_root_pid(procs, self.self_pid, false);
            self.cached_pids.clear();
            self.cached_pids.push(self.self_pid);
            for pid in wv_tree.all_pids {
                if pid != 0 && pid != self.self_pid && !self.cached_pids.contains(&pid) {
                    self.cached_pids.push(pid);
                }
            }
        }

        pub fn prime(&mut self) {
            let procs = snapshot_all_processes();
            self.update_app_pids_from_snapshot(&procs);
            self.prev_sys_times = query_system_cpu_ticks();
            self.prev_proc_cpu.clear();
            let pid_set: HashSet<u32> = self.cached_pids.iter().copied().collect();
            for p in &procs {
                if pid_set.contains(&p.pid) {
                    self.prev_proc_cpu.insert(p.pid, (p.creation_100ns, p.cpu_100ns));
                }
            }
            let _ = sample_shared_gpu_for_pids(&self.cached_pids);
        }

        pub fn sample(&mut self) -> super::AppPerfStatsPayload {
            const BYTES_PER_MB: f64 = 1024.0 * 1024.0;

            let procs = snapshot_all_processes();
            self.update_app_pids_from_snapshot(&procs);

            let cur_sys_times = query_system_cpu_ticks();
            let sys_total_delta = match (self.prev_sys_times, cur_sys_times) {
                (Some((_pi, pk, pu)), Some((_ci, ck, cu))) => {
                    ck.saturating_sub(pk).saturating_add(cu.saturating_sub(pu))
                }
                _ => 0,
            };
            self.prev_sys_times = cur_sys_times;

            let pid_set: HashSet<u32> = self.cached_pids.iter().copied().collect();
            let mut total_cpu_pct = 0.0f64;
            let mut total_ram_mb = 0.0f64;
            let mut next_proc_cpu: HashMap<u32, (u64, u64)> =
                HashMap::with_capacity(self.cached_pids.len());

            for p in &procs {
                if !pid_set.contains(&p.pid) {
                    continue;
                }
                total_ram_mb += (p.private_ws_bytes as f64) / BYTES_PER_MB;
                next_proc_cpu.insert(p.pid, (p.creation_100ns, p.cpu_100ns));
                if sys_total_delta > 0 {
                    if let Some(&(prev_create, prev_cpu)) = self.prev_proc_cpu.get(&p.pid) {
                        if prev_create == p.creation_100ns {
                            let delta = p.cpu_100ns.saturating_sub(prev_cpu);
                            total_cpu_pct += ((delta as f64 / sys_total_delta as f64) * 100.0)
                                .clamp(0.0, 100.0);
                        }
                    }
                }
            }
            self.prev_proc_cpu = next_proc_cpu;

            let gpu_pct = sample_shared_gpu_for_pids(&self.cached_pids);

            super::AppPerfStatsPayload {
                cpu_pct: total_cpu_pct.clamp(0.0, 100.0).round() as u32,
                gpu_pct: gpu_pct.clamp(0.0, 100.0).round() as u32,
                ram_mb: total_ram_mb.max(0.0).round() as u32,
            }
        }
    }
}

/// Чистая формула рейтинга CPU/GPU-виновников без перекоса на объём RAM (Audit 7.3).
pub fn compute_culprit_score(cpu_pct: f64, gpu_pct: f64) -> f64 {
    let c = if cpu_pct.is_finite() { cpu_pct.max(0.0) } else { 0.0 };
    let g = if gpu_pct.is_finite() { gpu_pct.max(0.0) } else { 0.0 };
    c + g
}

pub fn format_luid_hex(luid: u64) -> String {
    let high = (luid >> 32) as u32;
    let low = luid as u32;
    format!("0x{high:08x}_{low:08x}")
}

#[derive(Debug, Clone, Copy, Default)]
pub struct GpuEngineBreakdown {
    pub gpu_pct: f64,
    pub gpu_3d_pct: f64,
    pub gpu_encode_pct: f64,
    pub gpu_decode_pct: f64,
    pub gpu_copy_pct: f64,
    pub primary_luid: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct GpuAdapterLoad {
    pub luid: u64,
    pub luid_hex: String,
    pub name: String,
    pub gpu_pct: f64,
    pub gpu_3d_pct: f64,
    pub gpu_encode_pct: f64,
    pub gpu_decode_pct: f64,
    pub gpu_copy_pct: f64,
    pub vram_used_mb: f64,
    pub vram_budget_mb: f64,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct ProcessResourceCounters {
    pub handles: u32,
    pub threads: u32,
    pub gdi_objs: u32,
    pub user_objs: u32,
}

#[derive(Debug, Clone)]
pub struct TopProcessLoad {
    pub exe_name: String,
    pub pid: u32,
    pub cpu_pct: f64,
    pub gpu_pct: f64,
    pub gpu_3d_pct: f64,
    pub gpu_encode_pct: f64,
    pub gpu_decode_pct: f64,
    pub gpu_copy_pct: f64,
    pub gpu_luid: Option<u64>,
    pub ram_mb: f64,
    pub handles: u32,
    pub threads: u32,
}

#[derive(Debug, Clone)]
pub struct WebView2GpuProcessLoad {
    pub pid: u32,
    pub cpu_pct: f64,
    pub gpu_pct: f64,
    pub gpu_3d_pct: f64,
    pub gpu_encode_pct: f64,
    pub gpu_decode_pct: f64,
    pub gpu_copy_pct: f64,
    pub ram_mb: f64,
}

#[derive(Debug, Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebView2FrontendMetrics {
    pub dom_nodes: u32,
    pub js_heap_mb: Option<f64>,
    pub ui_fps: f64,
}

#[derive(Debug, Clone)]
pub struct SystemLoadSnapshot {
    pub sys_cpu_pct: f64,
    pub sys_gpu_pct: f64,
    pub sys_gpu_3d_pct: f64,
    pub sys_gpu_encode_pct: f64,
    pub sys_gpu_decode_pct: f64,
    pub sys_gpu_copy_pct: f64,
    pub sys_gpu_luid: Option<u64>,
    pub vram_used_mb: f64,
    pub gpu_adapters: Vec<GpuAdapterLoad>,
    pub sys_ram_used_mb: u64,
    pub sys_ram_total_mb: u64,
    pub sys_ram_free_mb: u64,
    pub app_cpu_pct: f64,
    pub app_gpu_pct: f64,
    pub app_gpu_3d_pct: f64,
    pub app_gpu_encode_pct: f64,
    pub app_gpu_decode_pct: f64,
    pub app_gpu_copy_pct: f64,
    pub app_ram_mb: f64,
    pub app_eco_qos: bool,
    pub app_resources: ProcessResourceCounters,
    pub webview2_cpu_pct: f64,
    pub webview2_gpu_pct: f64,
    pub webview2_gpu_3d_pct: f64,
    pub webview2_gpu_encode_pct: f64,
    pub webview2_gpu_decode_pct: f64,
    pub webview2_gpu_copy_pct: f64,
    pub webview2_ram_mb: f64,
    pub webview2_count: u32,
    pub webview2_eco_qos: bool,
    pub webview2_resources: ProcessResourceCounters,
    pub webview2_gpu_proc: Option<WebView2GpuProcessLoad>,
    pub webview2_frontend: Option<WebView2FrontendMetrics>,
    pub top_processes: Vec<TopProcessLoad>,
}

impl SystemLoadSnapshot {
    pub fn is_system_bottleneck(&self) -> bool {
        self.sys_cpu_pct > 85.0
            || self.sys_gpu_pct > 90.0
            || (self.sys_ram_total_mb > 0 && self.sys_ram_free_mb < 1536)
    }

    pub fn is_webview2_high_load(&self) -> bool {
        self.webview2_gpu_pct > 45.0 || self.webview2_cpu_pct > 25.0
    }

    pub fn is_eco_qos_active(&self) -> bool {
        self.app_eco_qos || self.webview2_eco_qos
    }

    pub fn format_top_processes(&self) -> String {
        if self.top_processes.is_empty() {
            return "none".to_string();
        }
        self.top_processes
            .iter()
            .map(|p| {
                let luid_part = p
                    .gpu_luid
                    .map(|l| format!(" luid={}", format_luid_hex(l)))
                    .unwrap_or_default();
                format!(
                    "{}(pid={} cpu_pct={:.1}% gpu_pct={:.1}% gpu_3d_pct={:.1}% gpu_encode_pct={:.1}% gpu_decode_pct={:.1}% gpu_copy_pct={:.1}%{} ram_mb={:.0} handles={} threads={})",
                    p.exe_name,
                    p.pid,
                    p.cpu_pct,
                    p.gpu_pct,
                    p.gpu_3d_pct,
                    p.gpu_encode_pct,
                    p.gpu_decode_pct,
                    p.gpu_copy_pct,
                    luid_part,
                    p.ram_mb,
                    p.handles,
                    p.threads
                )
            })
            .collect::<Vec<_>>()
            .join(", ")
    }

    fn format_gpu_adapters(&self) -> String {
        if self.gpu_adapters.is_empty() {
            return "none".to_string();
        }
        self.gpu_adapters
            .iter()
            .map(|a| {
                if a.name.is_empty() {
                    format!(
                        "luid={} 3d={:.1}% enc={:.1}% dec={:.1}% copy={:.1}% vram_used_mb={:.1}/{:.0}",
                        a.luid_hex,
                        a.gpu_3d_pct,
                        a.gpu_encode_pct,
                        a.gpu_decode_pct,
                        a.gpu_copy_pct,
                        a.vram_used_mb,
                        a.vram_budget_mb
                    )
                } else {
                    format!(
                        "{}(luid={} 3d={:.1}% enc={:.1}% dec={:.1}% copy={:.1}% vram_used_mb={:.1}/{:.0})",
                        a.name,
                        a.luid_hex,
                        a.gpu_3d_pct,
                        a.gpu_encode_pct,
                        a.gpu_decode_pct,
                        a.gpu_copy_pct,
                        a.vram_used_mb,
                        a.vram_budget_mb
                    )
                }
            })
            .collect::<Vec<_>>()
            .join(", ")
    }

    fn format_webview2_frontend_part(&self, trigger: &str) -> String {
        if let Some(fe) = self.webview2_frontend {
            let js_heap = match fe.js_heap_mb {
                Some(mb) => format!("{mb:.1}"),
                None => "n/a".to_string(),
            };
            format!(
                " dom_nodes={} js_heap_mb={} ui_fps={:.1}",
                fe.dom_nodes, js_heap, fe.ui_fps
            )
        } else if trigger == "periodic_call_10s" || trigger == "periodic_stream_10s" {
            " dom_nodes=n/a js_heap_mb=n/a ui_fps=n/a".to_string()
        } else {
            String::new()
        }
    }

    pub fn format_perf_log_line(&self, trigger: &str) -> String {
        let wv2_gpu_part = match &self.webview2_gpu_proc {
            Some(g) => format!(
                "pid={} cpu_pct={:.1}% gpu_pct={:.1}% gpu_3d_pct={:.1}% gpu_encode_pct={:.1}% gpu_decode_pct={:.1}% gpu_copy_pct={:.1}% ram_mb={:.1}",
                g.pid,
                g.cpu_pct,
                g.gpu_pct,
                g.gpu_3d_pct,
                g.gpu_encode_pct,
                g.gpu_decode_pct,
                g.gpu_copy_pct,
                g.ram_mb
            ),
            None => "none".to_string(),
        };
        let sys_luid = self
            .sys_gpu_luid
            .map(format_luid_hex)
            .unwrap_or_else(|| "none".to_string());
        let wv2_frontend_part = self.format_webview2_frontend_part(trigger);
        format!(
            "trigger={} | sys_cpu_pct={:.1}% sys_gpu_pct={:.1}% gpu_3d_pct={:.1}% gpu_encode_pct={:.1}% gpu_decode_pct={:.1}% gpu_copy_pct={:.1}% gpu_luid={} vram_used_mb={:.1} sys_ram={}/{}MB sys_ram_free_mb={} | gpu_adapters=[{}] | app_cpu_pct={:.1}% app_gpu_pct={:.1}% app_gpu_3d={:.1}% app_gpu_enc={:.1}% app_gpu_dec={:.1}% app_gpu_copy={:.1}% app_ram_mb={:.1} eco_qos={} handles={} threads={} gdi_objs={} user_objs={} | webview2_count={} webview2_cpu_pct={:.1}% webview2_gpu_pct={:.1}% webview2_gpu_3d={:.1}% webview2_gpu_enc={:.1}% webview2_gpu_dec={:.1}% webview2_gpu_copy={:.1}% webview2_ram_mb={:.1} webview2_eco_qos={} wv2_handles={} wv2_threads={} wv2_gdi_objs={} wv2_user_objs={}{} | webview2_gpu_proc=[{}] | top5=[{}]",
            trigger,
            self.sys_cpu_pct,
            self.sys_gpu_pct,
            self.sys_gpu_3d_pct,
            self.sys_gpu_encode_pct,
            self.sys_gpu_decode_pct,
            self.sys_gpu_copy_pct,
            sys_luid,
            self.vram_used_mb,
            self.sys_ram_used_mb,
            self.sys_ram_total_mb,
            self.sys_ram_free_mb,
            self.format_gpu_adapters(),
            self.app_cpu_pct,
            self.app_gpu_pct,
            self.app_gpu_3d_pct,
            self.app_gpu_encode_pct,
            self.app_gpu_decode_pct,
            self.app_gpu_copy_pct,
            self.app_ram_mb,
            self.app_eco_qos,
            self.app_resources.handles,
            self.app_resources.threads,
            self.app_resources.gdi_objs,
            self.app_resources.user_objs,
            self.webview2_count,
            self.webview2_cpu_pct,
            self.webview2_gpu_pct,
            self.webview2_gpu_3d_pct,
            self.webview2_gpu_encode_pct,
            self.webview2_gpu_decode_pct,
            self.webview2_gpu_copy_pct,
            self.webview2_ram_mb,
            self.webview2_eco_qos,
            self.webview2_resources.handles,
            self.webview2_resources.threads,
            self.webview2_resources.gdi_objs,
            self.webview2_resources.user_objs,
            wv2_frontend_part,
            wv2_gpu_part,
            self.format_top_processes()
        )
    }

    pub fn format_error_attachment(&self) -> String {
        let top3 = if self.top_processes.is_empty() {
            "none".to_string()
        } else {
            self.top_processes
                .iter()
                .take(3)
                .map(|p| {
                    format!(
                        "{}(pid={} cpu={:.1}% gpu={:.1}%[3d={:.0}/enc={:.0}/dec={:.0}] ram={:.0}MB)",
                        p.exe_name,
                        p.pid,
                        p.cpu_pct,
                        p.gpu_pct,
                        p.gpu_3d_pct,
                        p.gpu_encode_pct,
                        p.gpu_decode_pct,
                        p.ram_mb
                    )
                })
                .collect::<Vec<_>>()
                .join(",")
        };
        format!(
            "sys_cpu={:.1}% sys_gpu={:.1}%[3d={:.0}/enc={:.0}/dec={:.0}/copy={:.0}] vram={:.0}MB sys_ram_free={}MB app_cpu={:.1}% app_ram={:.1}MB handles={} threads={} gdi={} user={} eco_qos={} wv2_cpu={:.1}% wv2_gpu={:.1}% wv2_ram={:.1}MB top=[{}]",
            self.sys_cpu_pct,
            self.sys_gpu_pct,
            self.sys_gpu_3d_pct,
            self.sys_gpu_encode_pct,
            self.sys_gpu_decode_pct,
            self.sys_gpu_copy_pct,
            self.vram_used_mb,
            self.sys_ram_free_mb,
            self.app_cpu_pct,
            self.app_ram_mb,
            self.app_resources.handles,
            self.app_resources.threads,
            self.app_resources.gdi_objs,
            self.app_resources.user_objs,
            self.is_eco_qos_active(),
            self.webview2_cpu_pct,
            self.webview2_gpu_pct,
            self.webview2_ram_mb,
            top3
        )
    }
}

struct CachedSystemLoad {
    error_attachment: String,
    high_load: bool,
}

struct PerfTriggerState {
    pending_reason: Option<String>,
    last_immediate_at: Option<std::time::Instant>,
}

static LATEST_SYSTEM_LOAD: std::sync::OnceLock<std::sync::Mutex<Option<CachedSystemLoad>>> =
    std::sync::OnceLock::new();
static LATEST_WEBVIEW2_FRONTEND: std::sync::OnceLock<
    std::sync::Mutex<Option<(WebView2FrontendMetrics, std::time::Instant)>>,
> = std::sync::OnceLock::new();
static PERF_TRIGGER: std::sync::OnceLock<
    std::sync::Arc<(std::sync::Mutex<PerfTriggerState>, std::sync::Condvar)>,
> = std::sync::OnceLock::new();
static PERF_MONITOR_STARTED: std::sync::OnceLock<()> = std::sync::OnceLock::new();

const WEBVIEW2_FRONTEND_METRICS_TTL: std::time::Duration = std::time::Duration::from_secs(25);

fn latest_system_load_lock() -> &'static std::sync::Mutex<Option<CachedSystemLoad>> {
    LATEST_SYSTEM_LOAD.get_or_init(|| std::sync::Mutex::new(None))
}

fn latest_webview2_frontend_lock(
) -> &'static std::sync::Mutex<Option<(WebView2FrontendMetrics, std::time::Instant)>> {
    LATEST_WEBVIEW2_FRONTEND.get_or_init(|| std::sync::Mutex::new(None))
}

/// Обновляет (или очищает) последние метрики WebView2 (`dom_nodes`, `js_heap_mb`, `ui_fps`),
/// переданные фронтендом за 10-секундный интервал активного звонка/стрима.
pub fn update_webview2_frontend_metrics(metrics: Option<WebView2FrontendMetrics>) {
    let Ok(mut guard) = latest_webview2_frontend_lock().lock() else {
        return;
    };
    *guard = metrics.map(|mut m| {
        m.js_heap_mb = m
            .js_heap_mb
            .filter(|v| v.is_finite() && *v >= 0.0)
            .map(|v| (v * 10.0).round() / 10.0);
        m.ui_fps = if m.ui_fps.is_finite() && m.ui_fps >= 0.0 {
            (m.ui_fps * 10.0).round() / 10.0
        } else {
            0.0
        };
        (m, std::time::Instant::now())
    });
}

/// Возвращает актуальные метрики WebView2, если они обновлялись в пределах TTL (25 с).
pub fn get_fresh_webview2_frontend_metrics() -> Option<WebView2FrontendMetrics> {
    let guard = latest_webview2_frontend_lock().lock().ok()?;
    let (metrics, updated_at) = (*guard)?;
    if updated_at.elapsed() <= WEBVIEW2_FRONTEND_METRICS_TTL {
        Some(metrics)
    } else {
        None
    }
}

fn perf_trigger_pair() -> &'static std::sync::Arc<(std::sync::Mutex<PerfTriggerState>, std::sync::Condvar)> {
    PERF_TRIGGER.get_or_init(|| {
        std::sync::Arc::new((
            std::sync::Mutex::new(PerfTriggerState {
                pending_reason: None,
                last_immediate_at: None,
            }),
            std::sync::Condvar::new(),
        ))
    })
}

/// Возвращает краткую сводку последнего снимка `SystemLoadTracker` для прикрепления к записям `ERROR`.
pub fn get_latest_system_load_summary() -> Option<String> {
    latest_system_load_lock()
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|c| c.error_attachment.clone()))
}

/// Возвращает `true`, если система испытывает высокую нагрузку по CPU/GPU/RAM (используется для авто-ограничения 2K стрима).
pub fn is_system_under_high_load() -> bool {
    latest_system_load_lock()
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|c| c.high_load))
        .unwrap_or(false)
}

/// Немедленно запрашивает внеочередной снимок `[PERF]` (при `ERROR` или `reset_request_idr`, с троттлингом 2 с).
pub fn trigger_immediate_perf_snapshot(reason: &str) {
    let pair = perf_trigger_pair();
    let Ok(mut state) = pair.0.lock() else {
        return;
    };
    let now = std::time::Instant::now();
    if let Some(last) = state.last_immediate_at {
        if now.duration_since(last) < std::time::Duration::from_secs(2) {
            return;
        }
    }
    state.last_immediate_at = Some(now);
    state.pending_reason = Some(reason.to_string());
    pair.1.notify_one();
}

/// Запускает фоновый системный монитор нагрузки (`[PERF]`) и периодическую 15-секундную
/// анти-EcoQoS защиту дерева процессов во время активного звонка/стрима.
#[cfg(windows)]
pub fn start_system_load_monitor(state: std::sync::Arc<crate::state::AppRuntimeState>) {
    if PERF_MONITOR_STARTED.set(()).is_err() {
        return;
    }

    let trigger_pair = std::sync::Arc::clone(perf_trigger_pair());
    let _ = std::thread::Builder::new()
        .name("andromeda-perf-monitor".to_string())
        .spawn(move || {
            use std::time::{Duration, Instant};

            const ACTIVE_PERF_INTERVAL: Duration = Duration::from_secs(10);
            const IDLE_PERF_INTERVAL: Duration = Duration::from_secs(30);
            const ACTIVE_ECO_QOS_INTERVAL: Duration = Duration::from_secs(15);
            const WARN_ALERT_COOLDOWN: Duration = Duration::from_secs(30);

            let mut tracker = win_perf::SystemLoadTracker::new();
            std::thread::sleep(Duration::from_millis(600));

            let initial = tracker.sample();
            if let Ok(mut cache) = latest_system_load_lock().lock() {
                *cache = Some(CachedSystemLoad {
                    error_attachment: initial.format_error_attachment(),
                    high_load: initial.is_system_bottleneck() || initial.is_webview2_high_load(),
                });
            }
            crate::diagnostics::log_rust_event(
                "PERF",
                "INFO",
                &initial.format_perf_log_line("startup"),
            );

            let mut last_perf_at = Instant::now();
            let mut last_eco_qos_at = Instant::now();
            let mut last_eco_warn_at: Option<Instant> = None;
            let mut last_wv2_warn_at: Option<Instant> = None;
            let mut last_sys_warn_at: Option<Instant> = None;

            loop {
                if crate::is_app_shutting_down() {
                    return;
                }
                if RESUME_BASELINE_RESET.swap(false, std::sync::atomic::Ordering::AcqRel) {
                    tracker = win_perf::SystemLoadTracker::new();
                    last_perf_at = Instant::now();
                }
                let in_call = state.is_in_call();
                let streaming = state.is_streaming();
                let active = in_call || streaming;
                let window_visible = state.is_main_window_visible();
                let perf_interval = if active {
                    ACTIVE_PERF_INTERVAL
                } else if window_visible {
                    IDLE_PERF_INTERVAL
                } else {
                    // В трее вне звонка снижаем фоновые снимки до 1 раз в 120 с (Audit 2.4)
                    Duration::from_secs(120)
                };

                let until_perf = perf_interval.saturating_sub(last_perf_at.elapsed());
                let until_eco = if active {
                    ACTIVE_ECO_QOS_INTERVAL.saturating_sub(last_eco_qos_at.elapsed())
                } else {
                    until_perf
                };
                let wait_dur = until_perf.min(until_eco);

                let immediate_reason: Option<String> = match trigger_pair.0.lock() {
                    Ok(mut guard) => {
                        if let Some(reason) = guard.pending_reason.take() {
                            Some(reason)
                        } else if !wait_dur.is_zero() {
                            match trigger_pair.1.wait_timeout(guard, wait_dur) {
                                Ok((mut woken, _)) => woken.pending_reason.take(),
                                Err(poisoned) => poisoned.into_inner().0.pending_reason.take(),
                            }
                        } else {
                            None
                        }
                    }
                    Err(_) => {
                        std::thread::sleep(Duration::from_secs(1));
                        None
                    }
                };

                let now = Instant::now();
                let in_call = state.is_in_call();
                let streaming = state.is_streaming();
                let active = in_call || streaming;

                if active && now.duration_since(last_eco_qos_at) >= ACTIVE_ECO_QOS_INTERVAL {
                    let _ = disable_eco_qos_for_process_tree();
                    last_eco_qos_at = now;
                }

                let active_interval = if active {
                    ACTIVE_PERF_INTERVAL
                } else {
                    IDLE_PERF_INTERVAL
                };
                let periodic_due = now.duration_since(last_perf_at) >= active_interval;

                if immediate_reason.is_none() && !periodic_due {
                    continue;
                }

                let trigger_label = match immediate_reason {
                    Some(reason) => reason,
                    None if streaming => "periodic_stream_10s".to_string(),
                    None if in_call => "periodic_call_10s".to_string(),
                    None => "periodic_idle_30s".to_string(),
                };

                let snap = tracker.sample();
                last_perf_at = Instant::now();

                if let Ok(mut cache) = latest_system_load_lock().lock() {
                    *cache = Some(CachedSystemLoad {
                        error_attachment: snap.format_error_attachment(),
                        high_load: snap.is_system_bottleneck() || snap.is_webview2_high_load(),
                    });
                }

                crate::diagnostics::log_rust_event(
                    "PERF",
                    "INFO",
                    &snap.format_perf_log_line(&trigger_label),
                );

                // Автодиагностика узких мест во время звонка или стрима (с 30с дедупликацией)
                if active {
                    let alert_now = Instant::now();
                    if snap.is_eco_qos_active() {
                        let _ = disable_eco_qos_for_process_tree();
                        last_eco_qos_at = alert_now;
                        let should_warn = last_eco_warn_at
                            .map(|t| alert_now.duration_since(t) >= WARN_ALERT_COOLDOWN)
                            .unwrap_or(true);
                        if should_warn {
                            last_eco_warn_at = Some(alert_now);
                            crate::diagnostics::log_rust_event(
                                "PERF",
                                "WARN",
                                &format!(
                                    "EFFICIENCY_MODE_ACTIVE: app_eco_qos={} webview2_eco_qos={} — re-applied disable_eco_qos_for_process_tree",
                                    snap.app_eco_qos, snap.webview2_eco_qos
                                ),
                            );
                        }
                    }

                    if snap.is_webview2_high_load() {
                        let should_warn = last_wv2_warn_at
                            .map(|t| alert_now.duration_since(t) >= WARN_ALERT_COOLDOWN)
                            .unwrap_or(true);
                        if should_warn {
                            last_wv2_warn_at = Some(alert_now);
                            let gpu_pid = snap.webview2_gpu_proc.as_ref().map(|g| g.pid).unwrap_or(0);
                            let fe_part = snap.format_webview2_frontend_part(&trigger_label);
                            crate::diagnostics::log_rust_event(
                                "PERF",
                                "WARN",
                                &format!(
                                    "ANDROMEDA_WEBVIEW2_HIGH_LOAD: webview2_cpu_pct={:.1}% webview2_gpu_pct={:.1}% webview2_ram_mb={:.1} webview2_count={} webview2_gpu_pid={}{}",
                                    snap.webview2_cpu_pct,
                                    snap.webview2_gpu_pct,
                                    snap.webview2_ram_mb,
                                    snap.webview2_count,
                                    gpu_pid,
                                    fe_part
                                ),
                            );
                        }
                    }

                    if snap.is_system_bottleneck() {
                        let should_warn = last_sys_warn_at
                            .map(|t| alert_now.duration_since(t) >= WARN_ALERT_COOLDOWN)
                            .unwrap_or(true);
                        if should_warn {
                            last_sys_warn_at = Some(alert_now);
                            crate::diagnostics::log_rust_event(
                                "PERF",
                                "WARN",
                                &format!(
                                    "SYSTEM_RESOURCE_BOTTLENECK: sys_cpu_pct={:.1}% sys_gpu_pct={:.1}% sys_ram_free_mb={} top5=[{}]",
                                    snap.sys_cpu_pct,
                                    snap.sys_gpu_pct,
                                    snap.sys_ram_free_mb,
                                    snap.format_top_processes()
                                ),
                            );
                        }
                    }
                }
            }
        });
}

#[cfg(not(windows))]
pub fn start_system_load_monitor(_state: std::sync::Arc<crate::state::AppRuntimeState>) {}

static RESUME_BASELINE_RESET: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
static BADGE_RESUME_BASELINE_RESET: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Сбрасывает накопленные счётчики CPU/GPU после пробуждения ПК из сна, чтобы не было ложного 100% всплеска (Audit 1.5).
pub fn reset_baseline_after_resume() {
    RESUME_BASELINE_RESET.store(true, std::sync::atomic::Ordering::Release);
    BADGE_RESUME_BASELINE_RESET.store(true, std::sync::atomic::Ordering::Release);
    notify_perf_badge_state_changed();
}

static PERF_BADGE_WAKE: std::sync::OnceLock<
    std::sync::Arc<(std::sync::Mutex<u64>, std::sync::Condvar)>,
> = std::sync::OnceLock::new();
static PERF_BADGE_STARTED: std::sync::OnceLock<()> = std::sync::OnceLock::new();

fn perf_badge_wake_pair() -> &'static std::sync::Arc<(std::sync::Mutex<u64>, std::sync::Condvar)> {
    PERF_BADGE_WAKE.get_or_init(|| {
        std::sync::Arc::new((std::sync::Mutex::new(0u64), std::sync::Condvar::new()))
    })
}

/// Мгновенно пробуждает 1-секундный тикер индикатора нагрузки при показе окна или включении тумблера.
pub fn notify_perf_badge_state_changed() {
    let pair = perf_badge_wake_pair();
    if let Ok(mut seq) = pair.0.lock() {
        *seq = seq.wrapping_add(1);
        pair.1.notify_one();
    }
}

/// Запускает лёгкий 1-секундный фоновый тикер, отправляющий событие `app-perf-stats`
/// строго при видимом (не свёрнутом в трей) главном окне и включённой настройке индикатора.
#[cfg(windows)]
pub fn start_app_perf_badge_ticker(
    app: tauri::AppHandle,
    state: std::sync::Arc<crate::state::AppRuntimeState>,
) {
    use tauri::{Emitter, Manager};

    if PERF_BADGE_STARTED.set(()).is_err() {
        return;
    }

    let wake_pair = std::sync::Arc::clone(perf_badge_wake_pair());
    let _ = std::thread::Builder::new()
        .name("andromeda-app-perf-badge".to_string())
        .spawn(move || {
            use std::time::{Duration, Instant};

            const TICK_INTERVAL: Duration = Duration::from_millis(1000);
            const RESUME_PRIME_WAIT: Duration = Duration::from_millis(350);

            let mut tracker = win_perf::AppOnlyPerfTracker::new();
            let mut active = false;
            let mut last_seq = 0u64;

            let wait_for = |dur: Option<Duration>, seen_seq: &mut u64| {
                match wake_pair.0.lock() {
                    Ok(guard) => {
                        if *guard != *seen_seq {
                            *seen_seq = *guard;
                            return;
                        }
                        match dur {
                            Some(timeout) if !timeout.is_zero() => {
                                match wake_pair.1.wait_timeout(guard, timeout) {
                                    Ok((woken, _)) => {
                                        *seen_seq = *woken;
                                    }
                                    Err(poisoned) => {
                                        *seen_seq = *poisoned.into_inner().0;
                                    }
                                }
                            }
                            None => match wake_pair.1.wait(guard) {
                                Ok(woken) => {
                                    *seen_seq = *woken;
                                }
                                Err(poisoned) => {
                                    *seen_seq = *poisoned.into_inner();
                                }
                            },
                            _ => {}
                        }
                    }
                    Err(_) => {
                        std::thread::sleep(dur.unwrap_or(Duration::from_secs(5)));
                    }
                }
            };

            loop {
                if crate::is_app_shutting_down() {
                    tracker.pause();
                    return;
                }
                if BADGE_RESUME_BASELINE_RESET.swap(false, std::sync::atomic::Ordering::AcqRel) {
                    tracker.pause();
                    active = false;
                }
                let enabled = state.is_perf_badge_enabled();
                let window_visible = if enabled {
                    let live_vis = app
                        .get_webview_window("main")
                        .map(|w| {
                            w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false)
                        })
                        .unwrap_or(false);
                    state
                        .main_window_visible
                        .store(live_vis, std::sync::atomic::Ordering::Release);
                    live_vis
                } else {
                    false
                };

                if !enabled || !window_visible {
                    if active {
                        tracker.pause();
                        active = false;
                    }
                    // Спим на Condvar без периодических пробуждений до показа окна / включения бейджа (Audit 2.4)
                    wait_for(None, &mut last_seq);
                    continue;
                }

                if !active {
                    tracker.prime();
                    active = true;
                    wait_for(Some(RESUME_PRIME_WAIT), &mut last_seq);
                    if !state.is_perf_badge_enabled() || !state.is_main_window_visible() {
                        continue;
                    }
                }

                let tick_start = Instant::now();
                let payload = tracker.sample();
                let _ = app.emit_to("main", "app-perf-stats", payload);

                let remaining = TICK_INTERVAL.saturating_sub(tick_start.elapsed());
                wait_for(Some(remaining), &mut last_seq);
            }
        });
}

#[cfg(not(windows))]
pub fn start_app_perf_badge_ticker(
    _app: tauri::AppHandle,
    _state: std::sync::Arc<crate::state::AppRuntimeState>,
) {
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

/// Защищает главный процесс `sparta.exe` и всё дерево `msedgewebview2.exe`
/// от Windows 11 Efficiency Mode (EcoQoS) и деградации таймеров.
#[cfg(windows)]
pub fn disable_eco_qos_for_process_tree() -> usize {
    win_perf::disable_eco_qos_for_process_tree()
}

#[cfg(not(windows))]
pub fn disable_eco_qos_for_process_tree() -> usize {
    0
}

#[cfg(windows)]
pub fn request_disable_eco_qos() {
    win_perf::request_disable_eco_qos();
}

#[cfg(not(windows))]
pub fn request_disable_eco_qos() {}

#[cfg(windows)]
pub fn request_enable_tray_eco_qos() {
    win_perf::request_enable_tray_eco_qos();
}

#[cfg(not(windows))]
pub fn request_enable_tray_eco_qos() {}

#[cfg(windows)]
pub fn shutdown_power_worker() {
    win_perf::shutdown_power_worker();
    notify_perf_badge_state_changed();
    let pair = perf_trigger_pair();
    pair.1.notify_all();
}

#[cfg(not(windows))]
pub fn shutdown_power_worker() {}

/// Возвращает дерево и роли процессов `msedgewebview2.exe` текущего экземпляра Andromeda.
#[cfg(windows)]
pub fn collect_andromeda_webview2_tree() -> AndromedaWebView2Tree {
    win_perf::collect_andromeda_webview2_tree()
}

#[cfg(not(windows))]
pub fn collect_andromeda_webview2_tree() -> AndromedaWebView2Tree {
    AndromedaWebView2Tree::default()
}

/// Возвращает текущее потребление приватной физической ОЗУ (`PrivateWorkingSet`) процессом Rust-оболочки (в МБ).
#[cfg(windows)]
pub fn query_process_memory() -> ProcessMemoryInfo {
    const BYTES_PER_MB: f64 = 1024.0 * 1024.0;
    let (private_ws_bytes, peak_ws_bytes) = win_perf::query_self_private_ws_bytes();
    ProcessMemoryInfo {
        working_set_mb: ((private_ws_bytes as f64 / BYTES_PER_MB) * 10.0).round() / 10.0,
        peak_working_set_mb: ((peak_ws_bytes as f64 / BYTES_PER_MB) * 10.0).round() / 10.0,
    }
}

#[cfg(not(windows))]
pub fn query_process_memory() -> ProcessMemoryInfo {
    ProcessMemoryInfo {
        working_set_mb: 0.0,
        peak_working_set_mb: 0.0,
    }
}

/// Возвращает суммарный `PrivateWorkingSet` процесса `sparta.exe` и строгих дочерних `msedgewebview2.exe` (в МБ, Audit 7.3).
#[cfg(windows)]
pub fn query_process_tree_memory() -> ProcessTreeMemoryInfo {
    const BYTES_PER_MB: f64 = 1024.0 * 1024.0;
    let (app_bytes, webview2_bytes, webview2_processes) =
        win_perf::query_process_tree_private_ws_bytes();
    let total_bytes = app_bytes.saturating_add(webview2_bytes);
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

#[cfg(test)]
mod tests {
    use super::{
        compute_culprit_score, format_luid_hex, GpuAdapterLoad, ProcessResourceCounters,
        SystemLoadSnapshot, TopProcessLoad, WebView2FrontendMetrics, WebView2GpuProcessLoad,
    };

    #[test]
    fn culprit_score_excludes_ram_weight() {
        // Простаивающий Chrome с 8 ГБ RAM (0.5% CPU, 0% GPU) НЕ должен вытеснять активный CPU/GPU-процесс (12% CPU, 0% GPU)
        let idle_browser = compute_culprit_score(0.5, 0.0);
        let active_game = compute_culprit_score(12.0, 0.0);
        let active_encoder = compute_culprit_score(1.0, 35.0);
        assert!(active_game > idle_browser);
        assert!(active_encoder > active_game);
    }

    #[test]
    fn system_load_snapshot_thresholds_and_formatting() {
        let snap = SystemLoadSnapshot {
            sys_cpu_pct: 88.5,
            sys_gpu_pct: 91.2,
            sys_gpu_3d_pct: 91.2,
            sys_gpu_encode_pct: 24.5,
            sys_gpu_decode_pct: 6.0,
            sys_gpu_copy_pct: 11.3,
            sys_gpu_luid: Some(0x0000_0000_0000_F234),
            vram_used_mb: 512.5,
            gpu_adapters: vec![GpuAdapterLoad {
                luid: 0x0000_0000_0000_F234,
                luid_hex: format_luid_hex(0x0000_0000_0000_F234),
                name: "RTX 4080".to_string(),
                gpu_pct: 91.2,
                gpu_3d_pct: 91.2,
                gpu_encode_pct: 24.5,
                gpu_decode_pct: 6.0,
                gpu_copy_pct: 11.3,
                vram_used_mb: 512.5,
                vram_budget_mb: 14800.0,
            }],
            sys_ram_used_mb: 15000,
            sys_ram_total_mb: 16384,
            sys_ram_free_mb: 1384,
            app_cpu_pct: 1.5,
            app_gpu_pct: 24.5,
            app_gpu_3d_pct: 0.2,
            app_gpu_encode_pct: 24.5,
            app_gpu_decode_pct: 0.0,
            app_gpu_copy_pct: 1.4,
            app_ram_mb: 64.0,
            app_eco_qos: false,
            app_resources: ProcessResourceCounters {
                handles: 410,
                threads: 22,
                gdi_objs: 38,
                user_objs: 21,
            },
            webview2_cpu_pct: 27.4,
            webview2_gpu_pct: 49.0,
            webview2_gpu_3d_pct: 49.0,
            webview2_gpu_encode_pct: 0.0,
            webview2_gpu_decode_pct: 6.0,
            webview2_gpu_copy_pct: 2.0,
            webview2_ram_mb: 340.5,
            webview2_count: 5,
            webview2_eco_qos: true,
            webview2_resources: ProcessResourceCounters {
                handles: 1205,
                threads: 74,
                gdi_objs: 60,
                user_objs: 35,
            },
            webview2_gpu_proc: Some(WebView2GpuProcessLoad {
                pid: 4242,
                cpu_pct: 8.1,
                gpu_pct: 49.0,
                gpu_3d_pct: 49.0,
                gpu_encode_pct: 0.0,
                gpu_decode_pct: 6.0,
                gpu_copy_pct: 2.0,
                ram_mb: 110.0,
            }),
            webview2_frontend: Some(WebView2FrontendMetrics {
                dom_nodes: 412,
                js_heap_mb: Some(54.3),
                ui_fps: 60.0,
            }),
            top_processes: vec![TopProcessLoad {
                exe_name: "cs2.exe".to_string(),
                pid: 9001,
                cpu_pct: 45.2,
                gpu_pct: 52.0,
                gpu_3d_pct: 52.0,
                gpu_encode_pct: 0.0,
                gpu_decode_pct: 0.0,
                gpu_copy_pct: 4.1,
                gpu_luid: Some(0x0000_0000_0000_F234),
                ram_mb: 4200.0,
                handles: 980,
                threads: 64,
            }],
        };

        assert!(snap.is_system_bottleneck());
        assert!(snap.is_webview2_high_load());
        assert!(snap.is_eco_qos_active());

        let line = snap.format_perf_log_line("periodic_call_10s");
        assert!(line.contains("sys_cpu_pct=88.5%"));
        assert!(line.contains("sys_gpu_pct=91.2%"));
        assert!(line.contains("gpu_3d_pct=91.2%"));
        assert!(line.contains("gpu_encode_pct=24.5%"));
        assert!(line.contains("gpu_decode_pct=6.0%"));
        assert!(line.contains("gpu_copy_pct=11.3%"));
        assert!(line.contains("gpu_luid=0x00000000_0000f234"));
        assert!(line.contains("vram_used_mb=512.5"));
        assert!(line.contains("handles=410 threads=22 gdi_objs=38 user_objs=21"));
        assert!(line.contains("wv2_handles=1205 wv2_threads=74 wv2_gdi_objs=60 wv2_user_objs=35"));
        assert!(line.contains("sys_ram_free_mb=1384"));
        assert!(line.contains("webview2_count=5"));
        assert!(line.contains("dom_nodes=412"));
        assert!(line.contains("js_heap_mb=54.3"));
        assert!(line.contains("ui_fps=60.0"));
        assert!(line.contains("webview2_gpu_proc=[pid=4242"));
        assert!(line.contains("cs2.exe(pid=9001"));

        let mut snap_no_heap = snap.clone();
        snap_no_heap.webview2_frontend = Some(WebView2FrontendMetrics {
            dom_nodes: 320,
            js_heap_mb: None,
            ui_fps: 16.5,
        });
        let stream_line = snap_no_heap.format_perf_log_line("periodic_stream_10s");
        assert!(stream_line.contains("dom_nodes=320 js_heap_mb=n/a ui_fps=16.5"));

        let err_attach = snap.format_error_attachment();
        assert!(err_attach.contains("sys_cpu=88.5%"));
        assert!(err_attach.contains("eco_qos=true"));
        assert!(err_attach.contains("handles=410"));
        assert!(err_attach.contains("cs2.exe(pid=9001"));
    }

    #[cfg(windows)]
    #[test]
    fn strict_webview2_parent_tree_excludes_foreign_webview2() {
        use super::win_perf::{collect_webview2_tree_for_root_pid, SnapshotProcess};

        let mk = |pid: u32, parent_pid: u32, exe: &str| SnapshotProcess {
            pid,
            parent_pid,
            exe_name: exe.to_string(),
            creation_100ns: 1,
            cpu_100ns: 1,
            private_ws_bytes: 1024 * 1024,
            peak_ws_bytes: 1024 * 1024,
            handles: 10,
            threads: 2,
        };
        let procs = vec![
            mk(100, 1, "sparta.exe"),
            mk(101, 100, "msedgewebview2.exe"),
            mk(102, 101, "msedgewebview2.exe"),
            mk(900, 1, "Widgets.exe"),
            mk(901, 900, "msedgewebview2.exe"),
            mk(902, 901, "msedgewebview2.exe"),
        ];

        let tree = collect_webview2_tree_for_root_pid(&procs, 100, false);
        assert_eq!(tree.all_pids, vec![101, 102]);
        assert!(!tree.all_pids.contains(&901));
        assert!(!tree.all_pids.contains(&902));
    }

    #[cfg(windows)]
    #[test]
    fn pdh_instance_parser_nt_snapshot_dxgi_vram_and_live_tracker_work() {
        #[cfg(target_pointer_width = "64")]
        assert_eq!(
            std::mem::size_of::<super::win_perf::SystemProcessInformation>(),
            256
        );

        let parsed_3d = super::win_perf::parse_pdh_gpu_instance_details(
            "pid_14820_luid_0x00000000_0x0000F234_phys_0_eng_0_engtype_3D",
        )
        .expect("parse 3D");
        assert_eq!(parsed_3d.pid, 14820);
        assert_eq!(parsed_3d.luid, 0x0000_0000_0000_F234);
        assert_eq!(parsed_3d.kind, super::win_perf::GpuEngineKind::ThreeD);

        let parsed_enc = super::win_perf::parse_pdh_gpu_instance_details(
            "pid_14820_luid_0x00000000_0x0000F234_phys_0_eng_2_engtype_VideoEncode",
        )
        .expect("parse Encode");
        assert_eq!(parsed_enc.kind, super::win_perf::GpuEngineKind::Encode);

        let parsed_dec = super::win_perf::parse_pdh_gpu_instance_details(
            "pid_14820_luid_0x00000000_0x0000F234_phys_0_eng_1_engtype_VideoDecode",
        )
        .expect("parse Decode");
        assert_eq!(parsed_dec.kind, super::win_perf::GpuEngineKind::Decode);

        let parsed_copy = super::win_perf::parse_pdh_gpu_instance_details(
            "pid_14820_luid_0x00000000_0x0000F234_phys_0_eng_3_engtype_Copy",
        )
        .expect("parse Copy");
        assert_eq!(parsed_copy.kind, super::win_perf::GpuEngineKind::Copy);

        assert_eq!(super::win_perf::parse_pdh_gpu_instance_name("invalid"), None);

        // Проверяем NtQuerySystemInformation(SystemProcessInformation): видим собственный PID и SYSTEM PID 4
        let procs = super::win_perf::snapshot_all_processes();
        let self_pid = std::process::id();
        let self_proc = procs
            .iter()
            .find(|p| p.pid == self_pid)
            .expect("current process must be in NtQuerySystemInformation snapshot");
        assert!(self_proc.private_ws_bytes > 0);
        assert!(self_proc.handles > 0);
        assert!(self_proc.threads > 0);
        assert!(
            procs.iter().any(|p| p.pid == 4),
            "SYSTEM (PID 4) must be visible via NtQuerySystemInformation"
        );

        // Проверяем DXGI IDXGIAdapter3::QueryVideoMemoryInfo (не падает и возвращает карту адаптеров)
        let _vram = super::win_perf::query_dxgi_vram_by_luid();

        let mut tracker = super::win_perf::SystemLoadTracker::new();
        std::thread::sleep(std::time::Duration::from_millis(80));
        let snap = tracker.sample();
        assert!(snap.sys_ram_total_mb > 0);
        assert!(snap.app_ram_mb > 0.0);
        assert!(snap.app_resources.handles > 0);
        assert!(snap.app_resources.threads > 0);
        assert!(!snap.top_processes.is_empty());

        let utf16_name: Vec<u16> =
            "pid_14820_luid_0x00000000_0x0000F234_phys_0_eng_0_engtype_3D"
                .encode_utf16()
                .collect();
        assert_eq!(
            super::win_perf::parse_pdh_pid_prefix_utf16(&utf16_name),
            Some(14820)
        );
        let invalid_utf16: Vec<u16> = "bad_prefix".encode_utf16().collect();
        assert_eq!(
            super::win_perf::parse_pdh_pid_prefix_utf16(&invalid_utf16),
            None
        );

        let mut app_tracker = super::win_perf::AppOnlyPerfTracker::new();
        app_tracker.prime();
        std::thread::sleep(std::time::Duration::from_millis(60));
        let app_sample = app_tracker.sample();
        assert!(app_sample.ram_mb > 0);
        assert!(app_sample.cpu_pct <= 100);
        assert!(app_sample.gpu_pct <= 100);
        app_tracker.pause();
    }
}
