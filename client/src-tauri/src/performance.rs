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
    use super::AndromedaWebView2Tree;
    use std::collections::{HashMap, HashSet};
    use std::mem::size_of;
    use std::sync::atomic::{AtomicBool, Ordering};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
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
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *mut u16,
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
        fn GetProcessInformation(
            hprocess: HANDLE,
            process_information_class: u32,
            process_information: *mut std::ffi::c_void,
            process_information_size: u32,
        ) -> i32;
        fn SetThreadExecutionState(es_flags: u32) -> u32;
        fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> HANDLE;
        fn Process32FirstW(h_snapshot: HANDLE, lppe: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(h_snapshot: HANDLE, lppe: *mut ProcessEntry32W) -> i32;
        fn GetSystemTimes(
            lp_idle_time: *mut FileTime,
            lp_kernel_time: *mut FileTime,
            lp_user_time: *mut FileTime,
        ) -> i32;
        fn GetProcessTimes(
            h_process: HANDLE,
            lp_creation_time: *mut FileTime,
            lp_exit_time: *mut FileTime,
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

    pub(super) struct SnapshotProcess {
        pub pid: u32,
        pub parent_pid: u32,
        pub exe_name: String,
    }

    pub(super) fn snapshot_all_processes() -> Vec<SnapshotProcess> {
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snapshot.is_null() || snapshot == INVALID_HANDLE_VALUE {
            return Vec::new();
        }

        let mut list = Vec::with_capacity(256);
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
                list.push(SnapshotProcess {
                    pid: entry.th32_process_id,
                    parent_pid: entry.th32_parent_process_id,
                    exe_name,
                });
                if unsafe { Process32NextW(snapshot, &mut entry) == 0 } {
                    break;
                }
            }
        }

        unsafe {
            let _ = CloseHandle(snapshot);
        }
        list
    }

    /// Читает командную строку процесса через `NtQueryInformationProcess(ProcessCommandLineInformation)`
    /// (требует только `PROCESS_QUERY_LIMITED_INFORMATION`, работает для всех дочерних WebView2).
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

    fn current_exe_basename_lower() -> String {
        std::env::current_exe()
            .ok()
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_ascii_lowercase()))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "sparta.exe".to_string())
    }

    /// Определяет все процессы `msedgewebview2.exe`, принадлежащие текущему экземпляру Andromeda
    /// (как прямые потомки в дереве процессов `sparta.exe`, так и связанные процессы пула WebView2,
    /// привязанные к нашему исполняемому файлу или профилю `app.sparta.messenger`).
    pub fn collect_andromeda_webview2_tree_from_snapshot(
        procs: &[SnapshotProcess],
    ) -> AndromedaWebView2Tree {
        let self_pid = unsafe { GetCurrentProcessId() };
        let self_exe = current_exe_basename_lower();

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
        let mut queue: Vec<u32> = vec![self_pid];
        let mut wv_pids: HashSet<u32> = HashSet::new();
        visited.insert(self_pid);

        // 1. Обход прямого дерева потомков текущего sparta.exe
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

        // 2. Поиск отвязанных / переродительских процессов пула WebView2 нашего экземпляра
        let mut extra_roots: Vec<u32> = Vec::new();
        for p in procs {
            if !p.exe_name.eq_ignore_ascii_case("msedgewebview2.exe") || wv_pids.contains(&p.pid) {
                continue;
            }
            if let Some(cmd) = query_process_command_line(p.pid) {
                let lower = cmd.to_ascii_lowercase();
                let matches_self = lower.contains("app.sparta.messenger")
                    || lower.contains(&format!("--webview-exe-name={self_exe}"))
                    || lower.contains(&format!("--webview-exe-name=\"{self_exe}\""));
                if matches_self {
                    extra_roots.push(p.pid);
                }
            }
        }

        for root in extra_roots {
            if visited.insert(root) {
                wv_pids.insert(root);
                queue.push(root);
            } else {
                wv_pids.insert(root);
            }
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

            if let Some(cmd) = query_process_command_line(pid) {
                let lower = cmd.to_ascii_lowercase();
                if lower.contains("audio.mojom.audioservice")
                    || (lower.contains("--type=utility") && lower.contains("audioservice"))
                {
                    audio_service_pids.push(pid);
                } else if lower.contains("--type=gpu-process") {
                    gpu_process_pids.push(pid);
                } else if !lower.contains("--type=") || lower.contains("--embedded-browser-webview")
                {
                    browser_root_pids.push(pid);
                }
            } else if parent_pid == self_pid || !wv_pids.contains(&parent_pid) {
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

    const WEBVIEW2_TREE_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(5);
    const SHARED_GPU_CACHE_TTL: std::time::Duration = std::time::Duration::from_millis(900);
    const ACCESS_DENIED_NEGATIVE_TTL: std::time::Duration = std::time::Duration::from_secs(60);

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

    pub fn query_webview2_descendants_working_set_bytes() -> (u64, u32) {
        use windows_sys::Win32::System::{
            ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS},
            Threading::PROCESS_VM_READ,
        };

        let wv_tree = collect_andromeda_webview2_tree();
        let mut total_bytes: u64 = 0;
        let mut count: u32 = 0;

        for pid in wv_tree.all_pids {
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

    pub(super) fn parse_pdh_gpu_instance_name(name: &str) -> Option<(u32, String)> {
        let lower = name.trim().to_ascii_lowercase();
        let rest = lower.strip_prefix("pid_")?;
        let sep = rest.find('_')?;
        let pid = rest[..sep].parse::<u32>().ok()?;
        let engine_key = rest[sep + 1..].trim();
        if engine_key.is_empty() {
            return None;
        }
        Some((pid, engine_key.to_string()))
    }

    #[derive(Clone)]
    struct PdhGpuSample {
        sys_gpu_pct: f64,
        /// `pid -> (engine_key -> utilization_pct)`
        by_pid_engine: HashMap<u32, HashMap<String, f64>>,
    }

    impl PdhGpuSample {
        fn empty() -> Self {
            Self {
                sys_gpu_pct: 0.0,
                by_pid_engine: HashMap::new(),
            }
        }

        fn gpu_pct_for_pid(&self, pid: u32) -> f64 {
            let Some(engines) = self.by_pid_engine.get(&pid) else {
                return 0.0;
            };
            engines
                .values()
                .copied()
                .fold(0.0f64, f64::max)
                .clamp(0.0, 100.0)
        }

        fn gpu_pct_for_pids(&self, pids: &[u32]) -> f64 {
            if pids.is_empty() {
                return 0.0;
            }
            let mut per_engine: HashMap<&str, f64> = HashMap::new();
            for &pid in pids {
                if let Some(engines) = self.by_pid_engine.get(&pid) {
                    for (eng, &val) in engines {
                        *per_engine.entry(eng.as_str()).or_insert(0.0) += val;
                    }
                }
            }
            per_engine
                .values()
                .copied()
                .fold(0.0f64, f64::max)
                .clamp(0.0, 100.0)
        }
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

            let mut by_pid_engine: HashMap<u32, HashMap<String, f64>> = HashMap::new();
            let mut sys_by_engine: HashMap<String, f64> = HashMap::new();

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
                if let Some((pid, engine_key)) = parse_pdh_gpu_instance_name(&name) {
                    *sys_by_engine.entry(engine_key.clone()).or_insert(0.0) += clamped;
                    let pid_engines = by_pid_engine.entry(pid).or_default();
                    let entry = pid_engines.entry(engine_key).or_insert(0.0);
                    *entry = (*entry + clamped).min(100.0);
                }
            }

            let sys_gpu_pct = sys_by_engine
                .values()
                .copied()
                .fold(0.0f64, f64::max)
                .clamp(0.0, 100.0);

            PdhGpuSample {
                sys_gpu_pct,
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

    struct RawProcStats {
        creation_100ns: u64,
        cpu_100ns: u64,
        ram_mb: f64,
        eco_qos: bool,
    }

    fn query_raw_proc_stats(pid: u32, check_eco_qos: bool) -> Option<RawProcStats> {
        use windows_sys::Win32::System::ProcessStatus::{
            GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
        };

        let self_pid = unsafe { GetCurrentProcessId() };
        let (handle, owned) = if pid == self_pid {
            (unsafe { GetCurrentProcess() }, false)
        } else {
            let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
            if h.is_null() {
                return None;
            }
            (h, true)
        };

        let mut creation = FileTime::default();
        let mut exit_ft = FileTime::default();
        let mut kernel = FileTime::default();
        let mut user = FileTime::default();
        let times_ok = unsafe {
            GetProcessTimes(handle, &mut creation, &mut exit_ft, &mut kernel, &mut user) != 0
        };

        let mut mem: PROCESS_MEMORY_COUNTERS = unsafe { std::mem::zeroed() };
        mem.cb = size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
        let mem_ok = unsafe {
            GetProcessMemoryInfo(handle, &mut mem, size_of::<PROCESS_MEMORY_COUNTERS>() as u32) != 0
        };

        let eco_qos = if check_eco_qos {
            is_handle_eco_qos(handle)
        } else {
            false
        };

        if owned {
            unsafe {
                let _ = CloseHandle(handle);
            }
        }

        const BYTES_PER_MB: f64 = 1024.0 * 1024.0;
        Some(RawProcStats {
            creation_100ns: if times_ok { creation.to_u64() } else { 0 },
            cpu_100ns: if times_ok {
                kernel.to_u64().saturating_add(user.to_u64())
            } else {
                0
            },
            ram_mb: if mem_ok {
                (mem.WorkingSetSize as f64) / BYTES_PER_MB
            } else {
                0.0
            },
            eco_qos,
        })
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
                if let Some(raw) = query_raw_proc_stats(p.pid, false) {
                    if raw.creation_100ns > 0 {
                        prev_proc_cpu.insert(p.pid, (raw.creation_100ns, raw.cpu_100ns));
                    }
                }
            }
            // Прогреваем единый кэшируемый PDH GPU сэмплер (Audit 2.4)
            let _ = sample_shared_gpu_full();
            Self {
                prev_sys_times,
                prev_proc_cpu,
            }
        }

        pub fn sample(&mut self) -> super::SystemLoadSnapshot {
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
            let procs = snapshot_all_processes();
            let self_pid = unsafe { GetCurrentProcessId() };
            let wv_tree = collect_andromeda_webview2_tree_from_snapshot(&procs);
            store_cached_webview2_tree(&wv_tree);
            let wv_pid_set: HashSet<u32> = wv_tree.all_pids.iter().copied().collect();

            let mut next_proc_cpu: HashMap<u32, (u64, u64)> = HashMap::with_capacity(procs.len());
            let mut per_pid_metrics: HashMap<u32, (f64, f64, f64, bool)> =
                HashMap::with_capacity(procs.len());

            // Агрегация всех приложений ОС по имени EXE для Топ-5
            struct ExeAccum {
                display_name: String,
                primary_pid: u32,
                primary_score: f64,
                cpu_pct: f64,
                ram_mb: f64,
                pids: Vec<u32>,
            }
            let mut by_exe: HashMap<String, ExeAccum> = HashMap::new();

            for p in &procs {
                if p.pid == 0 {
                    continue;
                }
                let is_andromeda_proc = p.pid == self_pid || wv_pid_set.contains(&p.pid);
                let Some(raw) = query_raw_proc_stats(p.pid, is_andromeda_proc) else {
                    continue;
                };
                if raw.creation_100ns > 0 {
                    next_proc_cpu.insert(p.pid, (raw.creation_100ns, raw.cpu_100ns));
                }

                let cpu_pct = if sys_total_delta > 0 && raw.creation_100ns > 0 {
                    match self.prev_proc_cpu.get(&p.pid) {
                        Some(&(prev_create, prev_cpu)) if prev_create == raw.creation_100ns => {
                            let delta = raw.cpu_100ns.saturating_sub(prev_cpu);
                            ((delta as f64 / sys_total_delta as f64) * 100.0).clamp(0.0, 100.0)
                        }
                        _ => 0.0,
                    }
                } else {
                    0.0
                };
                let gpu_pct = gpu_sample.gpu_pct_for_pid(p.pid);
                per_pid_metrics.insert(p.pid, (cpu_pct, gpu_pct, raw.ram_mb, raw.eco_qos));

                let exe_lower = p.exe_name.to_ascii_lowercase();
                if exe_lower.is_empty()
                    || exe_lower == "system idle process"
                    || exe_lower == "memory compression"
                {
                    continue;
                }
                let proc_score = cpu_pct * 1.2 + gpu_pct * 1.2 + (raw.ram_mb / 1024.0) * 5.0;
                let entry = by_exe.entry(exe_lower).or_insert_with(|| ExeAccum {
                    display_name: p.exe_name.clone(),
                    primary_pid: p.pid,
                    primary_score: -1.0,
                    cpu_pct: 0.0,
                    ram_mb: 0.0,
                    pids: Vec::new(),
                });
                entry.cpu_pct = (entry.cpu_pct + cpu_pct).min(100.0);
                entry.ram_mb += raw.ram_mb;
                entry.pids.push(p.pid);
                if proc_score > entry.primary_score {
                    entry.primary_score = proc_score;
                    entry.primary_pid = p.pid;
                }
            }

            self.prev_proc_cpu = next_proc_cpu;

            // 1. Главный процесс Andromeda
            let (app_cpu_pct, app_gpu_pct, app_ram_mb, app_eco_qos) = per_pid_metrics
                .get(&self_pid)
                .copied()
                .unwrap_or((0.0, 0.0, 0.0, false));

            // 2. Суммарно все дочерние msedgewebview2.exe нашего экземпляра Andromeda
            let mut webview2_cpu_pct = 0.0f64;
            let mut webview2_ram_mb = 0.0f64;
            let mut webview2_eco_qos = false;
            for &pid in &wv_tree.all_pids {
                if let Some(&(cpu, _gpu, ram, eco)) = per_pid_metrics.get(&pid) {
                    webview2_cpu_pct += cpu;
                    webview2_ram_mb += ram;
                    if eco {
                        webview2_eco_qos = true;
                    }
                }
            }
            webview2_cpu_pct = webview2_cpu_pct.clamp(0.0, 100.0);
            let webview2_gpu_pct = gpu_sample.gpu_pct_for_pids(&wv_tree.all_pids);
            let webview2_count = wv_tree.all_pids.len() as u32;

            // 3. Отдельно GPU-подпроцесс WebView2 (`--type=gpu-process` или самый нагруженный по GPU)
            let wv2_gpu_pid = wv_tree
                .gpu_process_pids
                .iter()
                .copied()
                .max_by(|a, b| {
                    let ga = per_pid_metrics.get(a).map(|m| m.1).unwrap_or(0.0);
                    let gb = per_pid_metrics.get(b).map(|m| m.1).unwrap_or(0.0);
                    ga.total_cmp(&gb)
                })
                .or_else(|| {
                    wv_tree.all_pids.iter().copied().max_by(|a, b| {
                        let ga = per_pid_metrics.get(a).map(|m| m.1).unwrap_or(0.0);
                        let gb = per_pid_metrics.get(b).map(|m| m.1).unwrap_or(0.0);
                        ga.total_cmp(&gb)
                    })
                });
            let webview2_gpu_proc = wv2_gpu_pid.map(|pid| {
                let (cpu, gpu, ram, _) = per_pid_metrics
                    .get(&pid)
                    .copied()
                    .unwrap_or((0.0, 0.0, 0.0, false));
                super::WebView2GpuProcessLoad {
                    pid,
                    cpu_pct: cpu,
                    gpu_pct: gpu,
                    ram_mb: ram,
                }
            });

            // 4. Топ-5 ресурсоёмких приложений по EXE
            let mut top_apps: Vec<(f64, super::TopProcessLoad)> = by_exe
                .into_values()
                .map(|acc| {
                    let gpu_pct = gpu_sample.gpu_pct_for_pids(&acc.pids);
                    let score = acc.cpu_pct * 1.2 + gpu_pct * 1.2 + (acc.ram_mb / 1024.0) * 5.0;
                    (
                        score,
                        super::TopProcessLoad {
                            exe_name: acc.display_name,
                            pid: acc.primary_pid,
                            cpu_pct: acc.cpu_pct,
                            gpu_pct,
                            ram_mb: acc.ram_mb,
                        },
                    )
                })
                .collect();
            top_apps.sort_by(|a, b| b.0.total_cmp(&a.0));
            let top_processes: Vec<super::TopProcessLoad> = top_apps
                .into_iter()
                .take(5)
                .map(|(_, item)| item)
                .collect();

            super::SystemLoadSnapshot {
                sys_cpu_pct,
                sys_gpu_pct: gpu_sample.sys_gpu_pct,
                sys_ram_used_mb,
                sys_ram_total_mb,
                sys_ram_free_mb,
                app_cpu_pct,
                app_gpu_pct,
                app_ram_mb,
                app_eco_qos,
                webview2_cpu_pct,
                webview2_gpu_pct,
                webview2_ram_mb,
                webview2_count,
                webview2_eco_qos,
                webview2_gpu_proc,
                webview2_frontend: super::get_fresh_webview2_frontend_metrics(),
                top_processes,
            }
        }
    }

    /// Лёгкий 1-секундный трекер потребления ресурсов строго самой Andromeda
    /// (`sparta.exe` + её дочерние процессы `msedgewebview2.exe`, без влияния игр и сторонних приложений).
    /// Использует единый кэшируемый PDH GPU сэмплер и 60-секундный negative cache на ACCESS_DENIED PID (Audit 2.4).
    pub struct AppOnlyPerfTracker {
        self_pid: u32,
        cached_pids: Vec<u32>,
        last_tree_refresh: Option<std::time::Instant>,
        denied_pids: HashMap<u32, std::time::Instant>,
        prev_sys_times: Option<(u64, u64, u64)>,
        prev_proc_cpu: HashMap<u32, (u64, u64)>,
    }

    impl AppOnlyPerfTracker {
        pub fn new() -> Self {
            Self {
                self_pid: unsafe { GetCurrentProcessId() },
                cached_pids: Vec::with_capacity(12),
                last_tree_refresh: None,
                denied_pids: HashMap::new(),
                prev_sys_times: None,
                prev_proc_cpu: HashMap::with_capacity(12),
            }
        }

        pub fn pause(&mut self) {
            self.prev_sys_times = None;
            self.prev_proc_cpu.clear();
            self.denied_pids.clear();
            self.last_tree_refresh = None;
            close_shared_gpu_if_idle();
        }

        fn ensure_app_pids(&mut self) {
            let need_refresh = self
                .last_tree_refresh
                .map(|t| t.elapsed() >= WEBVIEW2_TREE_CACHE_TTL)
                .unwrap_or(true);
            if !need_refresh && !self.cached_pids.is_empty() {
                return;
            }
            let now = std::time::Instant::now();
            self.denied_pids
                .retain(|_, &mut ts| now.duration_since(ts) < ACCESS_DENIED_NEGATIVE_TTL);
            let wv_tree = collect_andromeda_webview2_tree_cached(false);
            self.cached_pids.clear();
            self.cached_pids.push(self.self_pid);
            for pid in wv_tree.all_pids {
                if pid != 0 && pid != self.self_pid && !self.cached_pids.contains(&pid) {
                    self.cached_pids.push(pid);
                }
            }
            self.last_tree_refresh = Some(now);
        }

        pub fn prime(&mut self) {
            self.ensure_app_pids();
            self.prev_sys_times = query_system_cpu_ticks();
            self.prev_proc_cpu.clear();
            for &pid in &self.cached_pids {
                if let Some(raw) = query_raw_proc_stats(pid, false) {
                    if raw.creation_100ns > 0 {
                        self.prev_proc_cpu
                            .insert(pid, (raw.creation_100ns, raw.cpu_100ns));
                    }
                }
            }
            let _ = sample_shared_gpu_for_pids(&self.cached_pids);
        }

        pub fn sample(&mut self) -> super::AppPerfStatsPayload {
            self.ensure_app_pids();

            let cur_sys_times = query_system_cpu_ticks();
            let sys_total_delta = match (self.prev_sys_times, cur_sys_times) {
                (Some((_pi, pk, pu)), Some((_ci, ck, cu))) => {
                    ck.saturating_sub(pk).saturating_add(cu.saturating_sub(pu))
                }
                _ => 0,
            };
            self.prev_sys_times = cur_sys_times;

            let mut total_cpu_pct = 0.0f64;
            let mut total_ram_mb = 0.0f64;
            let mut next_proc_cpu: HashMap<u32, (u64, u64)> =
                HashMap::with_capacity(self.cached_pids.len());
            let now = std::time::Instant::now();

            for &pid in &self.cached_pids {
                if pid != self.self_pid {
                    if let Some(&denied_at) = self.denied_pids.get(&pid) {
                        if now.duration_since(denied_at) < ACCESS_DENIED_NEGATIVE_TTL {
                            continue;
                        }
                    }
                }
                let Some(raw) = query_raw_proc_stats(pid, false) else {
                    if pid != self.self_pid {
                        // Не сбрасываем last_tree_refresh на каждом тике — кэшируем недоступный PID на 60 с (Audit 2.4)
                        self.denied_pids.insert(pid, now);
                    }
                    continue;
                };
                total_ram_mb += raw.ram_mb;
                if raw.creation_100ns > 0 {
                    next_proc_cpu.insert(pid, (raw.creation_100ns, raw.cpu_100ns));
                    if sys_total_delta > 0 {
                        if let Some(&(prev_create, prev_cpu)) = self.prev_proc_cpu.get(&pid) {
                            if prev_create == raw.creation_100ns {
                                let delta = raw.cpu_100ns.saturating_sub(prev_cpu);
                                total_cpu_pct += ((delta as f64 / sys_total_delta as f64) * 100.0)
                                    .clamp(0.0, 100.0);
                            }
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

#[derive(Debug, Clone)]
pub struct TopProcessLoad {
    pub exe_name: String,
    pub pid: u32,
    pub cpu_pct: f64,
    pub gpu_pct: f64,
    pub ram_mb: f64,
}

#[derive(Debug, Clone)]
pub struct WebView2GpuProcessLoad {
    pub pid: u32,
    pub cpu_pct: f64,
    pub gpu_pct: f64,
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
    pub sys_ram_used_mb: u64,
    pub sys_ram_total_mb: u64,
    pub sys_ram_free_mb: u64,
    pub app_cpu_pct: f64,
    pub app_gpu_pct: f64,
    pub app_ram_mb: f64,
    pub app_eco_qos: bool,
    pub webview2_cpu_pct: f64,
    pub webview2_gpu_pct: f64,
    pub webview2_ram_mb: f64,
    pub webview2_count: u32,
    pub webview2_eco_qos: bool,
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
                format!(
                    "{}(pid={} cpu_pct={:.1}% gpu_pct={:.1}% ram_mb={:.0})",
                    p.exe_name, p.pid, p.cpu_pct, p.gpu_pct, p.ram_mb
                )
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
                "pid={} cpu_pct={:.1}% gpu_pct={:.1}% ram_mb={:.1}",
                g.pid, g.cpu_pct, g.gpu_pct, g.ram_mb
            ),
            None => "none".to_string(),
        };
        let wv2_frontend_part = self.format_webview2_frontend_part(trigger);
        format!(
            "trigger={} | sys_cpu_pct={:.1}% sys_gpu_pct={:.1}% sys_ram={}/{}MB sys_ram_free_mb={} | app_cpu_pct={:.1}% app_gpu_pct={:.1}% app_ram_mb={:.1} eco_qos={} | webview2_count={} webview2_cpu_pct={:.1}% webview2_gpu_pct={:.1}% webview2_ram_mb={:.1} webview2_eco_qos={}{} | webview2_gpu_proc=[{}] | top5=[{}]",
            trigger,
            self.sys_cpu_pct,
            self.sys_gpu_pct,
            self.sys_ram_used_mb,
            self.sys_ram_total_mb,
            self.sys_ram_free_mb,
            self.app_cpu_pct,
            self.app_gpu_pct,
            self.app_ram_mb,
            self.app_eco_qos,
            self.webview2_count,
            self.webview2_cpu_pct,
            self.webview2_gpu_pct,
            self.webview2_ram_mb,
            self.webview2_eco_qos,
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
                        "{}(pid={} cpu={:.1}% gpu={:.1}% ram={:.0}MB)",
                        p.exe_name, p.pid, p.cpu_pct, p.gpu_pct, p.ram_mb
                    )
                })
                .collect::<Vec<_>>()
                .join(",")
        };
        format!(
            "sys_cpu={:.1}% sys_gpu={:.1}% sys_ram_free={}MB app_cpu={:.1}% app_ram={:.1}MB eco_qos={} wv2_cpu={:.1}% wv2_gpu={:.1}% wv2_ram={:.1}MB top=[{}]",
            self.sys_cpu_pct,
            self.sys_gpu_pct,
            self.sys_ram_free_mb,
            self.app_cpu_pct,
            self.app_ram_mb,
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

#[cfg(test)]
mod tests {
    use super::{
        SystemLoadSnapshot, TopProcessLoad, WebView2FrontendMetrics, WebView2GpuProcessLoad,
    };

    #[test]
    fn system_load_snapshot_thresholds_and_formatting() {
        let snap = SystemLoadSnapshot {
            sys_cpu_pct: 88.5,
            sys_gpu_pct: 91.2,
            sys_ram_used_mb: 15000,
            sys_ram_total_mb: 16384,
            sys_ram_free_mb: 1384,
            app_cpu_pct: 1.5,
            app_gpu_pct: 0.2,
            app_ram_mb: 64.0,
            app_eco_qos: false,
            webview2_cpu_pct: 27.4,
            webview2_gpu_pct: 49.0,
            webview2_ram_mb: 340.5,
            webview2_count: 5,
            webview2_eco_qos: true,
            webview2_gpu_proc: Some(WebView2GpuProcessLoad {
                pid: 4242,
                cpu_pct: 8.1,
                gpu_pct: 49.0,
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
                ram_mb: 4200.0,
            }],
        };

        assert!(snap.is_system_bottleneck());
        assert!(snap.is_webview2_high_load());
        assert!(snap.is_eco_qos_active());

        let line = snap.format_perf_log_line("periodic_call_10s");
        assert!(line.contains("sys_cpu_pct=88.5%"));
        assert!(line.contains("sys_gpu_pct=91.2%"));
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
        assert!(err_attach.contains("cs2.exe(pid=9001"));
    }

    #[cfg(windows)]
    #[test]
    fn pdh_instance_parser_and_live_tracker_work() {
        let parsed = super::win_perf::parse_pdh_gpu_instance_name(
            "pid_14820_luid_0x00000000_0x0000F234_phys_0_eng_0_engtype_3D",
        );
        assert_eq!(
            parsed,
            Some((
                14820,
                "luid_0x00000000_0x0000f234_phys_0_eng_0_engtype_3d".to_string()
            ))
        );
        assert_eq!(super::win_perf::parse_pdh_gpu_instance_name("invalid"), None);

        let mut tracker = super::win_perf::SystemLoadTracker::new();
        std::thread::sleep(std::time::Duration::from_millis(80));
        let snap = tracker.sample();
        assert!(snap.sys_ram_total_mb > 0);
        assert!(snap.app_ram_mb > 0.0);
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
