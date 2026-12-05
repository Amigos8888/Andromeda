use serde::Serialize;
use tauri::AppHandle;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemAudioStartInfo {
    pub sample_rate: u32,
    pub channels: u16,
    pub source_sample_rate: u32,
    pub source_channels: u16,
    pub mode: String,
    pub self_pid: u32,
    pub target_pid: Option<u32>,
    pub self_pid_excluded: bool,
    pub excluded_webview2_pids: Vec<u32>,
    pub echo_risk: String,
}

#[cfg(windows)]
mod win_wasapi {
    use super::SystemAudioStartInfo;
    use serde::Serialize;
    use std::mem::{size_of, ManuallyDrop};
    use std::ptr;
    use std::sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{self, SyncSender},
        Arc, Mutex, OnceLock,
    };
    use std::thread::JoinHandle;
    use std::time::Duration;
    use tauri::{AppHandle, Emitter};
    use windows::core::{implement, Interface, Ref, Result as WinResult, GUID};
    use windows::Win32::Media::Audio::{
        eConsole, eRender, ActivateAudioInterfaceAsync, IActivateAudioInterfaceAsyncOperation,
        IActivateAudioInterfaceCompletionHandler, IActivateAudioInterfaceCompletionHandler_Impl,
        IAudioCaptureClient, IAudioClient, IAudioSessionControl2, IAudioSessionManager2,
        IMMDeviceEnumerator, MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY,
        AUDCLNT_BUFFERFLAGS_SILENT,
        AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, AUDCLNT_STREAMFLAGS_LOOPBACK,
        AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, AUDIOCLIENT_ACTIVATION_PARAMS,
        AUDIOCLIENT_ACTIVATION_PARAMS_0, AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS, PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
        PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE, VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
        WAVEFORMATEX, WAVEFORMATEXTENSIBLE,
    };
    use windows::Win32::System::Com::StructuredStorage::{
        PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IAgileObject,
        IAgileObject_Impl, BLOB, CLSCTX_ALL, COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Threading::GetCurrentProcessId;
    use windows::Win32::System::Variant::VT_BLOB;

    const TARGET_SAMPLE_RATE: u32 = 48_000;
    const TARGET_CHANNELS: u16 = 2;
    const CHUNK_FRAMES: usize = 960; // 20 ms @ 48 kHz
    const WAVE_FORMAT_PCM: u16 = 1;
    const WAVE_FORMAT_IEEE_FLOAT: u16 = 3;
    const WAVE_FORMAT_EXTENSIBLE: u16 = 0xFFFE;

    // KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: {00000003-0000-0010-8000-00AA00389B71}
    const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: GUID =
        GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);

    // KSDATAFORMAT_SUBTYPE_PCM: {00000001-0000-0010-8000-00AA00389B71}
    const KSDATAFORMAT_SUBTYPE_PCM: GUID =
        GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71);

    #[derive(Debug, Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct SystemAudioPcmPayload {
        pcm_b64: String,
        frames: usize,
        sample_rate: u32,
        channels: u16,
        capture_underruns: u32,
    }

    struct ActiveLoopbackSession {
        stop_flag: Arc<AtomicBool>,
        capture_underruns: Arc<AtomicU64>,
        join: Option<JoinHandle<()>>,
    }

    static ACTIVE_SESSION: OnceLock<Mutex<Option<ActiveLoopbackSession>>> = OnceLock::new();

    fn session_lock() -> &'static Mutex<Option<ActiveLoopbackSession>> {
        ACTIVE_SESSION.get_or_init(|| Mutex::new(None))
    }

    struct ComGuard {
        initialized: bool,
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.initialized {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    struct CoTaskMemWaveFormat {
        raw: *mut WAVEFORMATEX,
    }

    impl Drop for CoTaskMemWaveFormat {
        fn drop(&mut self) {
            if !self.raw.is_null() {
                unsafe {
                    CoTaskMemFree(Some(self.raw as *const std::ffi::c_void));
                }
            }
        }
    }

    #[implement(IActivateAudioInterfaceCompletionHandler, IAgileObject)]
    struct ActivationHandler {
        tx: Mutex<Option<SyncSender<Result<IAudioClient, String>>>>,
    }

    impl IAgileObject_Impl for ActivationHandler_Impl {}

    impl IActivateAudioInterfaceCompletionHandler_Impl for ActivationHandler_Impl {
        fn ActivateCompleted(
            &self,
            activate_operation: Ref<'_, IActivateAudioInterfaceAsyncOperation>,
        ) -> WinResult<()> {
            let outcome = match activate_operation.as_ref() {
                Some(op) => unsafe {
                    let mut hr_result = windows::core::HRESULT(0);
                    let mut unk = None;
                    match op.GetActivateResult(&mut hr_result, &mut unk) {
                        Ok(()) => {
                            if hr_result.is_err() {
                                Err(format!(
                                    "WASAPI Process Loopback activation failed (hr=0x{:08X})",
                                    hr_result.0 as u32
                                ))
                            } else if let Some(obj) = unk {
                                obj.cast::<IAudioClient>().map_err(|e| {
                                    format!("IAudioClient cast failed: {e}")
                                })
                            } else {
                                Err("WASAPI Process Loopback returned null IAudioClient".to_string())
                            }
                        }
                        Err(e) => Err(format!("GetActivateResult failed: {e}")),
                    }
                },
                None => Err("Null IActivateAudioInterfaceAsyncOperation".to_string()),
            };

            if let Ok(mut slot) = self.tx.lock() {
                if let Some(sender) = slot.take() {
                    let _ = sender.send(outcome);
                }
            }
            Ok(())
        }
    }

    #[derive(Clone, Copy)]
    enum SampleEncoding {
        Float32,
        Pcm16,
        Pcm32,
    }

    fn detect_sample_encoding(wfx_ptr: *const WAVEFORMATEX) -> Option<SampleEncoding> {
        let wfx = unsafe { ptr::read_unaligned(wfx_ptr) };
        let tag = wfx.wFormatTag;
        let bits = wfx.wBitsPerSample;

        if tag == WAVE_FORMAT_IEEE_FLOAT && bits == 32 {
            return Some(SampleEncoding::Float32);
        }
        if tag == WAVE_FORMAT_PCM {
            return match bits {
                16 => Some(SampleEncoding::Pcm16),
                32 => Some(SampleEncoding::Pcm32),
                _ => None,
            };
        }
        if tag == WAVE_FORMAT_EXTENSIBLE && wfx.cbSize >= 22 {
            let ext = unsafe { ptr::read_unaligned(wfx_ptr as *const WAVEFORMATEXTENSIBLE) };
            let sub = ext.SubFormat;
            if sub == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT && bits == 32 {
                return Some(SampleEncoding::Float32);
            }
            if sub == KSDATAFORMAT_SUBTYPE_PCM {
                return match bits {
                    16 => Some(SampleEncoding::Pcm16),
                    32 => Some(SampleEncoding::Pcm32),
                    _ => None,
                };
            }
        }
        None
    }

    fn encode_base64(input: &[u8]) -> String {
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
        let mut i = 0;
        while i < input.len() {
            let b0 = input[i];
            let b1 = if i + 1 < input.len() { input[i + 1] } else { 0 };
            let b2 = if i + 2 < input.len() { input[i + 2] } else { 0 };
            let triple = ((b0 as u32) << 16) | ((b1 as u32) << 8) | (b2 as u32);
            out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
            out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
            if i + 1 < input.len() {
                out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
            } else {
                out.push('=');
            }
            if i + 2 < input.len() {
                out.push(TABLE[(triple & 0x3F) as usize] as char);
            } else {
                out.push('=');
            }
            i += 3;
        }
        out
    }

    fn decode_stereo_frames(
        data: &[u8],
        frames: usize,
        channels: usize,
        encoding: SampleEncoding,
        out_stereo: &mut Vec<f32>,
    ) {
        if channels == 0 || frames == 0 {
            return;
        }
        out_stereo.clear();
        out_stereo.reserve(frames * 2);

        match encoding {
            SampleEncoding::Float32 => {
                let stride = channels * 4;
                for frame_idx in 0..frames {
                    let base = frame_idx * stride;
                    if base + stride > data.len() {
                        break;
                    }
                    let l = f32::from_le_bytes([
                        data[base],
                        data[base + 1],
                        data[base + 2],
                        data[base + 3],
                    ]);
                    let r = if channels >= 2 {
                        f32::from_le_bytes([
                            data[base + 4],
                            data[base + 5],
                            data[base + 6],
                            data[base + 7],
                        ])
                    } else {
                        l
                    };
                    out_stereo.push(l.clamp(-1.0, 1.0));
                    out_stereo.push(r.clamp(-1.0, 1.0));
                }
            }
            SampleEncoding::Pcm16 => {
                let stride = channels * 2;
                for frame_idx in 0..frames {
                    let base = frame_idx * stride;
                    if base + stride > data.len() {
                        break;
                    }
                    let l = i16::from_le_bytes([data[base], data[base + 1]]) as f32 / 32768.0;
                    let r = if channels >= 2 {
                        i16::from_le_bytes([data[base + 2], data[base + 3]]) as f32 / 32768.0
                    } else {
                        l
                    };
                    out_stereo.push(l.clamp(-1.0, 1.0));
                    out_stereo.push(r.clamp(-1.0, 1.0));
                }
            }
            SampleEncoding::Pcm32 => {
                let stride = channels * 4;
                for frame_idx in 0..frames {
                    let base = frame_idx * stride;
                    if base + stride > data.len() {
                        break;
                    }
                    let l = i32::from_le_bytes([
                        data[base],
                        data[base + 1],
                        data[base + 2],
                        data[base + 3],
                    ]) as f32
                        / 2_147_483_648.0;
                    let r = if channels >= 2 {
                        i32::from_le_bytes([
                            data[base + 4],
                            data[base + 5],
                            data[base + 6],
                            data[base + 7],
                        ]) as f32
                            / 2_147_483_648.0
                    } else {
                        l
                    };
                    out_stereo.push(l.clamp(-1.0, 1.0));
                    out_stereo.push(r.clamp(-1.0, 1.0));
                }
            }
        }
    }

    fn append_resampled_i16(
        src_stereo: &[f32],
        src_rate: u32,
        dst_pcm_bytes: &mut Vec<u8>,
    ) {
        let src_frames = src_stereo.len() / 2;
        if src_frames == 0 || src_rate == 0 {
            return;
        }
        if src_rate == TARGET_SAMPLE_RATE {
            for &sample in src_stereo {
                let q = (sample.clamp(-1.0, 1.0) * 32767.0).round() as i16;
                dst_pcm_bytes.extend_from_slice(&q.to_le_bytes());
            }
            return;
        }
        let ratio = (src_rate as f64) / (TARGET_SAMPLE_RATE as f64);
        let out_frames = ((src_frames as f64) / ratio).round().max(1.0) as usize;
        for out_idx in 0..out_frames {
            let pos = (out_idx as f64) * ratio;
            let idx0 = (pos.floor() as usize).min(src_frames.saturating_sub(1));
            let idx1 = (idx0 + 1).min(src_frames.saturating_sub(1));
            let frac = (pos - (idx0 as f64)) as f32;
            let l = src_stereo[idx0 * 2] * (1.0 - frac) + src_stereo[idx1 * 2] * frac;
            let r = src_stereo[idx0 * 2 + 1] * (1.0 - frac) + src_stereo[idx1 * 2 + 1] * frac;
            let ql = (l.clamp(-1.0, 1.0) * 32767.0).round() as i16;
            let qr = (r.clamp(-1.0, 1.0) * 32767.0).round() as i16;
            dst_pcm_bytes.extend_from_slice(&ql.to_le_bytes());
            dst_pcm_bytes.extend_from_slice(&qr.to_le_bytes());
        }
    }

    struct ProcessLoopbackActivation {
        client: IAudioClient,
        mode_label: String,
        bound_pid: Option<u32>,
        excluded_root_pid: Option<u32>,
        excluded_webview2_pids: Vec<u32>,
        echo_risk: String,
    }

    /// Перечисляет PID процессов, имеющих открытую WASAPI render-сессию на устройстве вывода по умолчанию.
    fn query_active_render_session_pids() -> Vec<u32> {
        let mut pids = Vec::new();
        unsafe {
            let Ok(enumerator) =
                CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL)
            else {
                return pids;
            };
            let Ok(device) = enumerator.GetDefaultAudioEndpoint(eRender, eConsole) else {
                return pids;
            };
            let Ok(session_mgr) = device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else {
                return pids;
            };
            let Ok(session_enum) = session_mgr.GetSessionEnumerator() else {
                return pids;
            };
            let count = session_enum.GetCount().unwrap_or(0);
            for idx in 0..count {
                let Ok(ctrl) = session_enum.GetSession(idx) else {
                    continue;
                };
                let Ok(ctrl2) = ctrl.cast::<IAudioSessionControl2>() else {
                    continue;
                };
                if let Ok(pid) = ctrl2.GetProcessId() {
                    if pid != 0 && !pids.contains(&pid) {
                        pids.push(pid);
                    }
                }
            }
        }
        pids.sort_unstable();
        pids
    }

    /// Активирует WASAPI Process Loopback (`VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK`):
    /// - Если передан `target_pid` игры (!= PID Andromeda и не из пула WebView2) — захватывает ТОЛЬКО дерево процессов игры (`INCLUDE`).
    /// - Иначе (захват монитора) — определяет все `msedgewebview2.exe` текущего экземпляра Andromeda
    ///   (включая `AudioService` и активную аудиосессию WebRTC) и исключает пул WebView2 из захвата,
    ///   устраняя эхо голосов собеседников в системном звуке стрима.
    fn activate_process_loopback_client(
        self_pid: u32,
        target_pid: Option<u32>,
    ) -> Result<ProcessLoopbackActivation, String> {
        let wv_tree = crate::performance::collect_andromeda_webview2_tree();

        let (
            process_id,
            loopback_mode,
            mode_label,
            bound_pid,
            excluded_root_pid,
            excluded_webview2_pids,
            echo_risk,
        ) = match target_pid {
            Some(pid) if pid != 0 && pid != self_pid && !wv_tree.all_pids.contains(&pid) => (
                pid,
                PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
                "process_loopback_include".to_string(),
                Some(pid),
                None,
                wv_tree.all_pids,
                "none".to_string(),
            ),
            _ => {
                let active_render_pids = query_active_render_session_pids();
                let active_wv_audio_pids: Vec<u32> = active_render_pids
                    .into_iter()
                    .filter(|pid| wv_tree.all_pids.contains(pid))
                    .collect();

                let exclude_pid = if active_wv_audio_pids.len() == 1 {
                    active_wv_audio_pids[0]
                } else if active_wv_audio_pids.len() > 1 {
                    wv_tree
                        .browser_root_pids
                        .iter()
                        .copied()
                        .find(|&root| {
                            active_wv_audio_pids
                                .iter()
                                .all(|&apid| wv_tree.is_pid_in_subtree(apid, root))
                        })
                        .or_else(|| wv_tree.audio_service_pids.first().copied())
                        .unwrap_or(active_wv_audio_pids[0])
                } else if let Some(&audio_pid) = wv_tree.audio_service_pids.first() {
                    audio_pid
                } else if let Some(&browser_pid) = wv_tree.browser_root_pids.first() {
                    browser_pid
                } else if let Some(&any_wv_pid) = wv_tree.all_pids.first() {
                    any_wv_pid
                } else {
                    self_pid
                };

                let covered_wv_pids = wv_tree.covered_pids_for_root(exclude_pid);
                let is_audio_service = wv_tree.audio_service_pids.contains(&exclude_pid);
                let is_browser_root = wv_tree.browser_root_pids.contains(&exclude_pid);

                let risk = if exclude_pid == self_pid && covered_wv_pids.is_empty() {
                    "high"
                } else if !active_wv_audio_pids.is_empty() {
                    if active_wv_audio_pids
                        .iter()
                        .all(|pid| covered_wv_pids.contains(pid))
                    {
                        "none"
                    } else {
                        "medium"
                    }
                } else if is_audio_service {
                    "none"
                } else if is_browser_root {
                    "low"
                } else {
                    "medium"
                };

                let label = if exclude_pid != self_pid && is_audio_service {
                    "process_loopback_exclude_webview2_audio"
                } else if exclude_pid != self_pid {
                    "process_loopback_exclude_webview2_tree"
                } else {
                    "process_loopback_exclude_self"
                };

                (
                    exclude_pid,
                    PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
                    label.to_string(),
                    None,
                    Some(exclude_pid),
                    covered_wv_pids,
                    risk.to_string(),
                )
            }
        };

        let mut activation_params = AUDIOCLIENT_ACTIVATION_PARAMS {
            ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
                ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                    TargetProcessId: process_id,
                    ProcessLoopbackMode: loopback_mode,
                },
            },
        };

        // Оборачиваем PROPVARIANT в ManuallyDrop, чтобы PropVariantClear не пытался
        // освободить стековый указатель activation_params при выходе из функции.
        let propvar = ManuallyDrop::new(PROPVARIANT {
            Anonymous: PROPVARIANT_0 {
                Anonymous: ManuallyDrop::new(PROPVARIANT_0_0 {
                    vt: VT_BLOB,
                    wReserved1: 0,
                    wReserved2: 0,
                    wReserved3: 0,
                    Anonymous: PROPVARIANT_0_0_0 {
                        blob: BLOB {
                            cbSize: size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
                            pBlobData: &mut activation_params as *mut AUDIOCLIENT_ACTIVATION_PARAMS
                                as *mut u8,
                        },
                    },
                }),
            },
        });

        let (tx, rx) = mpsc::sync_channel::<Result<IAudioClient, String>>(1);
        let handler: IActivateAudioInterfaceCompletionHandler = ActivationHandler {
            tx: Mutex::new(Some(tx)),
        }
        .into();

        let _async_op = unsafe {
            ActivateAudioInterfaceAsync(
                VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
                &IAudioClient::IID,
                Some(&*propvar as *const PROPVARIANT),
                &handler,
            )
            .map_err(|e| format!("ActivateAudioInterfaceAsync failed: {e}"))?
        };

        let client = rx
            .recv_timeout(Duration::from_secs(2))
            .map_err(|_| "Таймаут активации WASAPI Process Loopback".to_string())??;

        Ok(ProcessLoopbackActivation {
            client,
            mode_label,
            bound_pid,
            excluded_root_pid,
            excluded_webview2_pids,
            echo_risk,
        })
    }

    fn activate_default_render_loopback_client() -> Result<(IAudioClient, *mut WAVEFORMATEX), String> {
        unsafe {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                    .map_err(|e| format!("IMMDeviceEnumerator creation failed: {e}"))?;
            let device = enumerator
                .GetDefaultAudioEndpoint(eRender, eConsole)
                .map_err(|e| format!("Default audio render endpoint unavailable: {e}"))?;
            let audio_client: IAudioClient = device
                .Activate(CLSCTX_ALL, None)
                .map_err(|e| format!("IAudioClient activation failed: {e}"))?;
            let mix_fmt = audio_client
                .GetMixFormat()
                .map_err(|e| format!("GetMixFormat failed: {e}"))?;
            Ok((audio_client, mix_fmt))
        }
    }

    pub fn stop() -> bool {
        let existing = session_lock().lock().ok().and_then(|mut g| g.take());
        if let Some(mut session) = existing {
            session.stop_flag.store(true, Ordering::Release);
            if let Some(handle) = session.join.take() {
                let _ = handle.join();
            }
            let underruns = session.capture_underruns.load(Ordering::Relaxed);
            let level = if underruns > 0 { "WARN" } else { "INFO" };
            crate::diagnostics::log_rust_event(
                "RUST-AUDIO",
                level,
                &format!("WASAPI loopback capture stopped (audio_underruns={underruns})"),
            );
            return true;
        }
        false
    }

    pub fn start(
        app: AppHandle,
        target_pid: Option<u32>,
    ) -> Result<SystemAudioStartInfo, String> {
        stop();

        let stop_flag = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop_flag);
        let capture_underruns = Arc::new(AtomicU64::new(0));
        let thread_underruns = Arc::clone(&capture_underruns);
        let (tx, rx) = mpsc::sync_channel::<Result<SystemAudioStartInfo, String>>(1);

        let join = std::thread::Builder::new()
            .name("wasapi-process-loopback".to_string())
            .spawn(move || {
                run_wasapi_loop(app, target_pid, thread_stop, thread_underruns, tx);
            })
            .map_err(|e| format!("Не удалось запустить поток WASAPI loopback: {e}"))?;

        let start_res = rx
            .recv_timeout(Duration::from_secs(4))
            .map_err(|_| "Таймаут инициализации WASAPI Process Loopback".to_string())?;

        match start_res {
            Ok(info) => {
                if let Ok(mut guard) = session_lock().lock() {
                    *guard = Some(ActiveLoopbackSession {
                        stop_flag,
                        capture_underruns,
                        join: Some(join),
                    });
                }
                Ok(info)
            }
            Err(err) => {
                stop_flag.store(true, Ordering::Release);
                let _ = join.join();
                Err(err)
            }
        }
    }

    fn run_wasapi_loop(
        app: AppHandle,
        target_pid: Option<u32>,
        stop_flag: Arc<AtomicBool>,
        capture_underruns: Arc<AtomicU64>,
        ready_tx: SyncSender<Result<SystemAudioStartInfo, String>>,
    ) {
        let co_hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        let _com_guard = ComGuard {
            initialized: co_hr.is_ok(),
        };

        let self_pid = unsafe { GetCurrentProcessId() };

        // 1. Основной путь: Windows 10/11 WASAPI Process Loopback с исключением пула WebView2 / включением игры
        let init_result: Result<
            (IAudioClient, u32, u16, SampleEncoding, SystemAudioStartInfo),
            String,
        > = match activate_process_loopback_client(self_pid, target_pid) {
            Ok(activation) => {
                let ProcessLoopbackActivation {
                    client,
                    mode_label,
                    bound_pid,
                    excluded_root_pid,
                    excluded_webview2_pids,
                    echo_risk,
                } = activation;
                let desired_fmt = WAVEFORMATEX {
                    wFormatTag: WAVE_FORMAT_IEEE_FLOAT,
                    nChannels: TARGET_CHANNELS,
                    nSamplesPerSec: TARGET_SAMPLE_RATE,
                    nAvgBytesPerSec: TARGET_SAMPLE_RATE * (TARGET_CHANNELS as u32) * 4,
                    nBlockAlign: TARGET_CHANNELS * 4,
                    wBitsPerSample: 32,
                    cbSize: 0,
                };
                let flags = AUDCLNT_STREAMFLAGS_LOOPBACK
                    | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                    | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
                let init_hr = unsafe {
                    client.Initialize(
                        AUDCLNT_SHAREMODE_SHARED,
                        flags,
                        200_000, // 20 ms
                        0,
                        &desired_fmt,
                        None,
                    )
                };

                if init_hr.is_ok() {
                    let info = SystemAudioStartInfo {
                        sample_rate: TARGET_SAMPLE_RATE,
                        channels: TARGET_CHANNELS,
                        source_sample_rate: TARGET_SAMPLE_RATE,
                        source_channels: TARGET_CHANNELS,
                        mode: mode_label.clone(),
                        self_pid,
                        target_pid: bound_pid,
                        self_pid_excluded: true,
                        excluded_webview2_pids: excluded_webview2_pids.clone(),
                        echo_risk: echo_risk.clone(),
                    };
                    let log_level = if echo_risk == "high" { "WARN" } else { "INFO" };
                    crate::diagnostics::log_rust_event(
                        "RUST-AUDIO",
                        log_level,
                        &format!(
                            "WASAPI Process Loopback active: mode={} target_pid={:?} exclude_pid={:?} self_pid={} self_pid_excluded=true excluded_webview2_pids={:?} echo_risk={} (echo protection ON)",
                            mode_label,
                            bound_pid,
                            excluded_root_pid,
                            self_pid,
                            excluded_webview2_pids,
                            echo_risk
                        ),
                    );
                    Ok((
                        client,
                        TARGET_SAMPLE_RATE,
                        TARGET_CHANNELS,
                        SampleEncoding::Float32,
                        info,
                    ))
                } else {
                    let reason = format!(
                        "Process Loopback Initialize failed ({:?}), falling back to shared endpoint loopback",
                        init_hr
                    );
                    crate::diagnostics::log_rust_event("RUST-AUDIO", "WARN", &reason);
                    init_shared_fallback(self_pid, target_pid)
                }
            }
            Err(proc_err) => {
                crate::diagnostics::log_rust_event(
                    "RUST-AUDIO",
                    "WARN",
                    &format!(
                        "Process Loopback unavailable ({proc_err}), falling back to default render loopback"
                    ),
                );
                init_shared_fallback(self_pid, target_pid)
            }
        };

        let (audio_client, src_rate, src_channels, encoding, start_info) = match init_result {
            Ok(v) => v,
            Err(e) => {
                crate::diagnostics::log_rust_event(
                    "RUST-AUDIO",
                    "ERROR",
                    &format!("WASAPI loopback init failed: {e}"),
                );
                let _ = ready_tx.send(Err(e));
                return;
            }
        };

        let capture_client: IAudioCaptureClient = match unsafe { audio_client.GetService() } {
            Ok(c) => c,
            Err(e) => {
                let msg = format!("IAudioCaptureClient unavailable: {e}");
                crate::diagnostics::log_rust_event("RUST-AUDIO", "ERROR", &msg);
                let _ = ready_tx.send(Err(msg));
                return;
            }
        };

        if let Err(e) = unsafe { audio_client.Start() } {
            let msg = format!("IAudioClient::Start failed: {e}");
            crate::diagnostics::log_rust_event("RUST-AUDIO", "ERROR", &msg);
            let _ = ready_tx.send(Err(msg));
            return;
        }

        let _ = ready_tx.send(Ok(start_info));

        let mut stereo_buf: Vec<f32> = Vec::with_capacity(4096);
        let mut pending_pcm: Vec<u8> = Vec::with_capacity(CHUNK_FRAMES * 4 * 2);
        let chunk_bytes = CHUNK_FRAMES * (TARGET_CHANNELS as usize) * 2;
        let bytes_per_src_frame = match encoding {
            SampleEncoding::Float32 | SampleEncoding::Pcm32 => (src_channels as usize) * 4,
            SampleEncoding::Pcm16 => (src_channels as usize) * 2,
        };
        let mut pending_capture_underruns: u32 = 0;

        while !stop_flag.load(Ordering::Acquire) {
            let mut processed_any = false;
            loop {
                let next_packet = match unsafe { capture_client.GetNextPacketSize() } {
                    Ok(n) => n,
                    Err(_) => break,
                };
                if next_packet == 0 {
                    break;
                }

                let mut data_ptr: *mut u8 = ptr::null_mut();
                let mut frames_avail: u32 = 0;
                let mut flags: u32 = 0;

                if unsafe {
                    capture_client.GetBuffer(
                        &mut data_ptr,
                        &mut frames_avail,
                        &mut flags,
                        None,
                        None,
                    )
                }
                .is_err()
                {
                    pending_capture_underruns = pending_capture_underruns.saturating_add(1);
                    capture_underruns.fetch_add(1, Ordering::Relaxed);
                    break;
                }

                if (flags & (AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY.0 as u32)) != 0 {
                    pending_capture_underruns = pending_capture_underruns.saturating_add(1);
                    capture_underruns.fetch_add(1, Ordering::Relaxed);
                }

                let frames = frames_avail as usize;
                if frames > 0 {
                    processed_any = true;
                    let is_silent = (flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32)) != 0
                        || data_ptr.is_null();
                    if is_silent {
                        stereo_buf.clear();
                        stereo_buf.resize(frames * 2, 0.0);
                    } else {
                        let byte_len = frames * bytes_per_src_frame;
                        let slice = unsafe { std::slice::from_raw_parts(data_ptr, byte_len) };
                        decode_stereo_frames(
                            slice,
                            frames,
                            src_channels as usize,
                            encoding,
                            &mut stereo_buf,
                        );
                    }
                    append_resampled_i16(&stereo_buf, src_rate, &mut pending_pcm);
                }

                let _ = unsafe { capture_client.ReleaseBuffer(frames_avail) };

                let mut consumed = 0usize;
                while pending_pcm.len().saturating_sub(consumed) >= chunk_bytes {
                    let pcm_b64 = encode_base64(&pending_pcm[consumed..consumed + chunk_bytes]);
                    consumed += chunk_bytes;
                    let payload = SystemAudioPcmPayload {
                        pcm_b64,
                        frames: CHUNK_FRAMES,
                        sample_rate: TARGET_SAMPLE_RATE,
                        channels: TARGET_CHANNELS,
                        capture_underruns: std::mem::take(&mut pending_capture_underruns),
                    };
                    let _ = app.emit_to("main", "system-audio-pcm", payload);
                }
                if consumed > 0 {
                    pending_pcm.drain(..consumed);
                }
            }

            if !processed_any {
                std::thread::sleep(Duration::from_millis(5));
            }
        }

        let _ = unsafe { audio_client.Stop() };
    }

    fn init_shared_fallback(
        self_pid: u32,
        target_pid: Option<u32>,
    ) -> Result<(IAudioClient, u32, u16, SampleEncoding, SystemAudioStartInfo), String> {
        let (audio_client, mix_fmt_raw) = activate_default_render_loopback_client()?;
        let _mix_guard = CoTaskMemWaveFormat { raw: mix_fmt_raw };
        let wfx = unsafe { ptr::read_unaligned(mix_fmt_raw) };
        let src_rate = wfx.nSamplesPerSec;
        let src_channels = wfx.nChannels;
        let tag = wfx.wFormatTag;
        let bits = wfx.wBitsPerSample;
        let encoding = detect_sample_encoding(mix_fmt_raw).ok_or_else(|| {
            format!(
                "Неподдерживаемый формат аудиовыхода (tag={tag}, bits={bits}, ch={src_channels})"
            )
        })?;

        unsafe {
            audio_client
                .Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    AUDCLNT_STREAMFLAGS_LOOPBACK,
                    200_000,
                    0,
                    mix_fmt_raw,
                    None,
                )
                .map_err(|e| format!("IAudioClient::Initialize loopback fallback failed: {e}"))?;
        }

        let info = SystemAudioStartInfo {
            sample_rate: TARGET_SAMPLE_RATE,
            channels: TARGET_CHANNELS,
            source_sample_rate: src_rate,
            source_channels: src_channels,
            mode: "system_loopback_fallback".to_string(),
            self_pid,
            target_pid,
            self_pid_excluded: false,
            excluded_webview2_pids: Vec::new(),
            echo_risk: "high".to_string(),
        };
        crate::diagnostics::log_rust_event(
            "RUST-AUDIO",
            "WARN",
            &format!(
                "WASAPI shared fallback active ({src_rate}Hz {src_channels}ch) self_pid={self_pid} self_pid_excluded=false excluded_webview2_pids=[] echo_risk=high"
            ),
        );

        Ok((audio_client, src_rate, src_channels, encoding, info))
    }
}

#[cfg(windows)]
pub fn start_system_audio_loopback(
    app: AppHandle,
    target_pid: Option<u32>,
) -> Result<SystemAudioStartInfo, String> {
    win_wasapi::start(app, target_pid)
}

#[cfg(windows)]
pub fn stop_system_audio_loopback() -> bool {
    win_wasapi::stop()
}

#[cfg(not(windows))]
pub fn start_system_audio_loopback(
    _app: AppHandle,
    _target_pid: Option<u32>,
) -> Result<SystemAudioStartInfo, String> {
    Err("WASAPI Process Loopback доступен только на Windows".to_string())
}

#[cfg(not(windows))]
pub fn stop_system_audio_loopback() -> bool {
    false
}
