use serde::Serialize;
use tauri::{
    ipc::{Channel, InvokeResponseBody},
    AppHandle,
};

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
    use std::f64::consts::PI;
    use std::mem::{size_of, ManuallyDrop};
    use std::ptr;
    use std::sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{self, SyncSender},
        Arc, Mutex, OnceLock,
    };
    use std::thread::JoinHandle;
    use std::time::{Duration, Instant};
    use tauri::ipc::{Channel, InvokeResponseBody};
    use tauri::{AppHandle, Emitter};
    use windows::core::{implement, Interface, Ref, Result as WinResult, GUID, HRESULT};
    use windows::Win32::Media::Audio::{
        eConsole, eRender, ActivateAudioInterfaceAsync, IActivateAudioInterfaceAsyncOperation,
        IActivateAudioInterfaceCompletionHandler, IActivateAudioInterfaceCompletionHandler_Impl,
        IAudioCaptureClient, IAudioClient, IAudioSessionControl2, IAudioSessionManager2,
        IMMDeviceEnumerator, MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY,
        AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
        AUDCLNT_STREAMFLAGS_LOOPBACK, AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
        AUDIOCLIENT_ACTIVATION_PARAMS, AUDIOCLIENT_ACTIVATION_PARAMS_0,
        AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK, AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS,
        PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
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
    const PCM_PACKET_MAGIC: [u8; 4] = *b"ANDA";
    const PCM_PACKET_HEADER_LEN: usize = 16;
    const WAVE_FORMAT_PCM: u16 = 1;
    const WAVE_FORMAT_IEEE_FLOAT: u16 = 3;
    const WAVE_FORMAT_EXTENSIBLE: u16 = 0xFFFE;
    const RECONNECT_MAX_ATTEMPTS: usize = 5;
    const EXCLUDE_PID_REFRESH_INTERVAL: Duration = Duration::from_secs(4);

    // WASAPI device invalidation / service stop HRESULTs (Audit 1.7)
    const HR_AUDCLNT_E_DEVICE_INVALIDATED: HRESULT = HRESULT(0x8889_0004u32 as i32);
    const HR_AUDCLNT_E_ENDPOINT_CREATE_FAILED: HRESULT = HRESULT(0x8889_000Fu32 as i32);
    const HR_AUDCLNT_E_SERVICE_NOT_RUNNING: HRESULT = HRESULT(0x8889_0010u32 as i32);

    // Windows WAVEFORMATEXTENSIBLE speaker channel mask bits
    const SPEAKER_FRONT_LEFT: u32 = 0x0000_0001;
    const SPEAKER_FRONT_RIGHT: u32 = 0x0000_0002;
    const SPEAKER_FRONT_CENTER: u32 = 0x0000_0004;
    const SPEAKER_LOW_FREQUENCY: u32 = 0x0000_0008;
    const SPEAKER_BACK_LEFT: u32 = 0x0000_0010;
    const SPEAKER_BACK_RIGHT: u32 = 0x0000_0020;
    const SPEAKER_FRONT_LEFT_OF_CENTER: u32 = 0x0000_0040;
    const SPEAKER_FRONT_RIGHT_OF_CENTER: u32 = 0x0000_0080;
    const SPEAKER_BACK_CENTER: u32 = 0x0000_0100;
    const SPEAKER_SIDE_LEFT: u32 = 0x0000_0200;
    const SPEAKER_SIDE_RIGHT: u32 = 0x0000_0400;

    // KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: {00000003-0000-0010-8000-00AA00389B71}
    const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: GUID =
        GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);

    // KSDATAFORMAT_SUBTYPE_PCM: {00000001-0000-0010-8000-00AA00389B71}
    const KSDATAFORMAT_SUBTYPE_PCM: GUID =
        GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71);

    #[derive(Debug, Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct SystemAudioErrorPayload {
        reason: String,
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
                    let mut hr_result = HRESULT(0);
                    let mut unk = None;
                    match op.GetActivateResult(&mut hr_result, &mut unk) {
                        Ok(()) => {
                            if hr_result.is_err() {
                                Err(format!(
                                    "WASAPI Process Loopback activation failed (hr=0x{:08X})",
                                    hr_result.0 as u32
                                ))
                            } else if let Some(obj) = unk {
                                obj.cast::<IAudioClient>()
                                    .map_err(|e| format!("IAudioClient cast failed: {e}"))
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

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(super) enum SampleEncoding {
        Float32,
        Pcm16,
        Pcm24Packed,
        Pcm24In32,
        Pcm32,
    }

    impl SampleEncoding {
        fn bytes_per_sample(self) -> usize {
            match self {
                Self::Float32 | Self::Pcm24In32 | Self::Pcm32 => 4,
                Self::Pcm24Packed => 3,
                Self::Pcm16 => 2,
            }
        }
    }

    fn detect_sample_encoding_and_mask(wfx_ptr: *const WAVEFORMATEX) -> Option<(SampleEncoding, u32)> {
        let wfx = unsafe { ptr::read_unaligned(wfx_ptr) };
        let tag = wfx.wFormatTag;
        let bits = wfx.wBitsPerSample;

        if tag == WAVE_FORMAT_IEEE_FLOAT && bits == 32 {
            return Some((SampleEncoding::Float32, 0));
        }
        if tag == WAVE_FORMAT_PCM {
            let enc = match bits {
                16 => SampleEncoding::Pcm16,
                24 => SampleEncoding::Pcm24Packed,
                32 => SampleEncoding::Pcm32,
                _ => return None,
            };
            return Some((enc, 0));
        }
        if tag == WAVE_FORMAT_EXTENSIBLE && wfx.cbSize >= 22 {
            let ext = unsafe { ptr::read_unaligned(wfx_ptr as *const WAVEFORMATEXTENSIBLE) };
            let sub = ext.SubFormat;
            let mask = ext.dwChannelMask;
            let valid_bits = unsafe { ext.Samples.wValidBitsPerSample };
            if sub == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT && bits == 32 {
                return Some((SampleEncoding::Float32, mask));
            }
            if sub == KSDATAFORMAT_SUBTYPE_PCM {
                let enc = match bits {
                    16 => SampleEncoding::Pcm16,
                    24 => SampleEncoding::Pcm24Packed,
                    32 if valid_bits == 24 => SampleEncoding::Pcm24In32,
                    32 => SampleEncoding::Pcm32,
                    _ => return None,
                };
                return Some((enc, mask));
            }
        }
        None
    }

    /// Строит матрицу ITU-R BS.775 downmix `(gain_l, gain_r)` для каждого входного канала (Audit 4.4).
    /// Сохраняет центральный канал диалогов (`0.707 * C`), боковые (`0.707 * SL/SR`) и тыловые (`0.5 * BL/BR`).
    pub(super) fn build_downmix_matrix(channels: usize, channel_mask: u32) -> Vec<(f32, f32)> {
        const SQRT_HALF: f32 = std::f32::consts::FRAC_1_SQRT_2; // 0.70710678 (-3 dB)
        if channels == 0 {
            return Vec::new();
        }
        if channels == 1 {
            return vec![(1.0, 1.0)];
        }
        if channels == 2 && (channel_mask == 0 || channel_mask == (SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT)) {
            return vec![(1.0, 0.0), (0.0, 1.0)];
        }

        let effective_mask = if channel_mask != 0 && (channel_mask.count_ones() as usize) >= channels {
            channel_mask
        } else {
            match channels {
                3 => SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT | SPEAKER_FRONT_CENTER,
                4 => SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT | SPEAKER_BACK_LEFT | SPEAKER_BACK_RIGHT,
                5 => {
                    SPEAKER_FRONT_LEFT
                        | SPEAKER_FRONT_RIGHT
                        | SPEAKER_FRONT_CENTER
                        | SPEAKER_BACK_LEFT
                        | SPEAKER_BACK_RIGHT
                }
                6 => {
                    SPEAKER_FRONT_LEFT
                        | SPEAKER_FRONT_RIGHT
                        | SPEAKER_FRONT_CENTER
                        | SPEAKER_LOW_FREQUENCY
                        | SPEAKER_BACK_LEFT
                        | SPEAKER_BACK_RIGHT
                }
                8 => {
                    SPEAKER_FRONT_LEFT
                        | SPEAKER_FRONT_RIGHT
                        | SPEAKER_FRONT_CENTER
                        | SPEAKER_LOW_FREQUENCY
                        | SPEAKER_BACK_LEFT
                        | SPEAKER_BACK_RIGHT
                        | SPEAKER_SIDE_LEFT
                        | SPEAKER_SIDE_RIGHT
                }
                _ => 0,
            }
        };

        if effective_mask == 0 {
            let mut weights = Vec::with_capacity(channels);
            for idx in 0..channels {
                weights.push(match idx {
                    0 => (1.0, 0.0),
                    1 => (0.0, 1.0),
                    2 => (SQRT_HALF, SQRT_HALF),
                    3 => (0.25, 0.25),
                    4 => (0.5, 0.0),
                    5 => (0.0, 0.5),
                    6 => (SQRT_HALF, 0.0),
                    7 => (0.0, SQRT_HALF),
                    _ => (0.35, 0.35),
                });
            }
            return weights;
        }

        let has_side = (effective_mask & (SPEAKER_SIDE_LEFT | SPEAKER_SIDE_RIGHT)) != 0;
        let back_gain = if has_side { 0.5 } else { SQRT_HALF };

        let mut weights = Vec::with_capacity(channels);
        for bit_idx in 0..32u32 {
            let bit = 1u32 << bit_idx;
            if (effective_mask & bit) == 0 {
                continue;
            }
            let pair = match bit {
                SPEAKER_FRONT_LEFT => (1.0, 0.0),
                SPEAKER_FRONT_RIGHT => (0.0, 1.0),
                SPEAKER_FRONT_CENTER => (SQRT_HALF, SQRT_HALF),
                SPEAKER_LOW_FREQUENCY => (0.25, 0.25),
                SPEAKER_BACK_LEFT => (back_gain, 0.0),
                SPEAKER_BACK_RIGHT => (0.0, back_gain),
                SPEAKER_FRONT_LEFT_OF_CENTER => (SQRT_HALF, 0.25),
                SPEAKER_FRONT_RIGHT_OF_CENTER => (0.25, SQRT_HALF),
                SPEAKER_BACK_CENTER => (0.5, 0.5),
                SPEAKER_SIDE_LEFT => (SQRT_HALF, 0.0),
                SPEAKER_SIDE_RIGHT => (0.0, SQRT_HALF),
                _ => (0.35, 0.35),
            };
            weights.push(pair);
            if weights.len() == channels {
                break;
            }
        }
        while weights.len() < channels {
            weights.push((0.35, 0.35));
        }
        weights
    }

    #[inline(always)]
    fn soft_clip(x: f32) -> f32 {
        let ax = x.abs();
        if ax <= 0.9 {
            x
        } else {
            let excess = (ax - 0.9) / 0.1;
            x.signum() * (0.9 + 0.1 * excess.tanh())
        }
    }

    #[inline(always)]
    fn read_sample_f32(data: &[u8], offset: usize, encoding: SampleEncoding) -> f32 {
        match encoding {
            SampleEncoding::Float32 => f32::from_le_bytes([
                data[offset],
                data[offset + 1],
                data[offset + 2],
                data[offset + 3],
            ]),
            SampleEncoding::Pcm16 => {
                i16::from_le_bytes([data[offset], data[offset + 1]]) as f32 / 32_768.0
            }
            SampleEncoding::Pcm24Packed => {
                let b0 = data[offset] as i32;
                let b1 = (data[offset + 1] as i32) << 8;
                let b2 = (data[offset + 2] as i8 as i32) << 16;
                (b0 | b1 | b2) as f32 / 8_388_608.0
            }
            SampleEncoding::Pcm24In32 => {
                // В WASAPI 24-in-32 сэмплы выровнены по старшим битам 32-битного контейнера (MSB-aligned)
                let raw = i32::from_le_bytes([
                    data[offset],
                    data[offset + 1],
                    data[offset + 2],
                    data[offset + 3],
                ]);
                (raw >> 8) as f32 / 8_388_608.0
            }
            SampleEncoding::Pcm32 => {
                i32::from_le_bytes([
                    data[offset],
                    data[offset + 1],
                    data[offset + 2],
                    data[offset + 3],
                ]) as f32
                    / 2_147_483_648.0
            }
        }
    }

    pub(super) fn decode_stereo_frames(
        data: &[u8],
        frames: usize,
        channels: usize,
        encoding: SampleEncoding,
        downmix: &[(f32, f32)],
        out_stereo: &mut Vec<f32>,
    ) {
        if channels == 0 || frames == 0 {
            return;
        }
        out_stereo.clear();
        out_stereo.reserve(frames * 2);

        let bps = encoding.bytes_per_sample();
        let stride = channels * bps;
        let fast_stereo = channels == 2 && downmix.len() == 2 && downmix[0] == (1.0, 0.0) && downmix[1] == (0.0, 1.0);

        for frame_idx in 0..frames {
            let base = frame_idx * stride;
            if base + stride > data.len() {
                break;
            }
            if fast_stereo {
                let l = read_sample_f32(data, base, encoding);
                let r = read_sample_f32(data, base + bps, encoding);
                out_stereo.push(l.clamp(-1.0, 1.0));
                out_stereo.push(r.clamp(-1.0, 1.0));
            } else {
                let mut sum_l = 0.0f32;
                let mut sum_r = 0.0f32;
                for (ch, &(gl, gr)) in downmix.iter().enumerate().take(channels) {
                    let s = read_sample_f32(data, base + ch * bps, encoding);
                    sum_l += s * gl;
                    sum_r += s * gr;
                }
                out_stereo.push(soft_clip(sum_l).clamp(-1.0, 1.0));
                out_stereo.push(soft_clip(sum_r).clamp(-1.0, 1.0));
            }
        }
    }

    /// 2-полюсный ФНЧ Баттерворта (biquad) для антиалиасинга при даунсэмплинге (96/192 кГц -> 48 кГц).
    struct StereoBiquadLowpass {
        b0: f64,
        b1: f64,
        b2: f64,
        a1: f64,
        a2: f64,
        z1_l: f64,
        z2_l: f64,
        z1_r: f64,
        z2_r: f64,
    }

    impl StereoBiquadLowpass {
        fn new(src_rate: u32, cutoff_hz: f64) -> Self {
            let fs = (src_rate.max(1) as f64).max(cutoff_hz * 2.1);
            let omega = 2.0 * PI * (cutoff_hz / fs);
            let sin_w = omega.sin();
            let cos_w = omega.cos();
            let q = std::f64::consts::FRAC_1_SQRT_2; // Butterworth Q = 0.7071
            let alpha = sin_w / (2.0 * q);
            let a0 = 1.0 + alpha;
            Self {
                b0: ((1.0 - cos_w) * 0.5) / a0,
                b1: (1.0 - cos_w) / a0,
                b2: ((1.0 - cos_w) * 0.5) / a0,
                a1: (-2.0 * cos_w) / a0,
                a2: (1.0 - alpha) / a0,
                z1_l: 0.0,
                z2_l: 0.0,
                z1_r: 0.0,
                z2_r: 0.0,
            }
        }

        #[inline(always)]
        fn process(&mut self, in_l: f32, in_r: f32) -> (f32, f32) {
            let xl = in_l as f64;
            let yl = self.b0 * xl + self.z1_l;
            self.z1_l = self.b1 * xl - self.a1 * yl + self.z2_l;
            self.z2_l = self.b2 * xl - self.a2 * yl;

            let xr = in_r as f64;
            let yr = self.b0 * xr + self.z1_r;
            self.z1_r = self.b1 * xr - self.a1 * yr + self.z2_r;
            self.z2_r = self.b2 * xr - self.a2 * yr;

            (yl as f32, yr as f32)
        }
    }

    /// Непрерывный ресэмплер с сохранением дробной фазы между пакетами,
    /// антиалиасинг-фильтром при даунсэмплинге и кубической интерполяцией Catmull-Rom (Audit 4.4).
    pub(super) struct ContinuousStereoResampler {
        src_rate: u32,
        step: f64,
        frac_pos: f64,
        hist_l: [f32; 4],
        hist_r: [f32; 4],
        lowpass: Option<StereoBiquadLowpass>,
    }

    impl ContinuousStereoResampler {
        pub(super) fn new(src_rate: u32) -> Self {
            let safe_rate = src_rate.max(8_000);
            let lowpass = if safe_rate > TARGET_SAMPLE_RATE {
                // Срез ~21.6 кГц перед децимацией до 48 кГц (Nyquist 24 кГц)
                Some(StereoBiquadLowpass::new(
                    safe_rate,
                    (TARGET_SAMPLE_RATE as f64) * 0.45,
                ))
            } else {
                None
            };
            Self {
                src_rate: safe_rate,
                step: (safe_rate as f64) / (TARGET_SAMPLE_RATE as f64),
                frac_pos: 0.0,
                hist_l: [0.0; 4],
                hist_r: [0.0; 4],
                lowpass,
            }
        }

        #[inline(always)]
        fn catmull_rom(y0: f32, y1: f32, y2: f32, y3: f32, t: f32) -> f32 {
            let t2 = t * t;
            let t3 = t2 * t;
            0.5 * ((2.0 * y1)
                + (-y0 + y2) * t
                + (2.0 * y0 - 5.0 * y1 + 4.0 * y2 - y3) * t2
                + (-y0 + 3.0 * y1 - 3.0 * y2 + y3) * t3)
        }

        pub(super) fn push_stereo_to_i16_le(
            &mut self,
            src_stereo: &[f32],
            dst_pcm_bytes: &mut Vec<u8>,
        ) {
            let src_frames = src_stereo.len() / 2;
            if src_frames == 0 {
                return;
            }
            if self.src_rate == TARGET_SAMPLE_RATE {
                dst_pcm_bytes.reserve(src_stereo.len() * 2);
                for &sample in src_stereo {
                    let q = (sample.clamp(-1.0, 1.0) * 32_767.0).round() as i16;
                    dst_pcm_bytes.extend_from_slice(&q.to_le_bytes());
                }
                return;
            }

            let est_out = ((src_frames as f64) / self.step).ceil() as usize + 2;
            dst_pcm_bytes.reserve(est_out * 4);

            for frame_idx in 0..src_frames {
                let raw_l = src_stereo[frame_idx * 2];
                let raw_r = src_stereo[frame_idx * 2 + 1];
                let (fl, fr) = match self.lowpass.as_mut() {
                    Some(lp) => lp.process(raw_l, raw_r),
                    None => (raw_l, raw_r),
                };

                // Сдвигаем окно 4-х сэмплов: [h0, h1, h2, h3] -> интерполируем между h1 и h2
                self.hist_l[0] = self.hist_l[1];
                self.hist_l[1] = self.hist_l[2];
                self.hist_l[2] = self.hist_l[3];
                self.hist_l[3] = fl;

                self.hist_r[0] = self.hist_r[1];
                self.hist_r[1] = self.hist_r[2];
                self.hist_r[2] = self.hist_r[3];
                self.hist_r[3] = fr;

                while self.frac_pos < 1.0 {
                    let t = self.frac_pos as f32;
                    let out_l = Self::catmull_rom(
                        self.hist_l[0],
                        self.hist_l[1],
                        self.hist_l[2],
                        self.hist_l[3],
                        t,
                    );
                    let out_r = Self::catmull_rom(
                        self.hist_r[0],
                        self.hist_r[1],
                        self.hist_r[2],
                        self.hist_r[3],
                        t,
                    );
                    let ql = (out_l.clamp(-1.0, 1.0) * 32_767.0).round() as i16;
                    let qr = (out_r.clamp(-1.0, 1.0) * 32_767.0).round() as i16;
                    dst_pcm_bytes.extend_from_slice(&ql.to_le_bytes());
                    dst_pcm_bytes.extend_from_slice(&qr.to_le_bytes());
                    self.frac_pos += self.step;
                }
                self.frac_pos -= 1.0;
            }
        }
    }

    // INVARIANT: System audio PCM streaming MUST use binary tauri::ipc::Channel
    // (InvokeResponseBody::Raw) instead of Base64 JSON events to avoid 50 Hz GC/IPC churn.
    fn build_binary_pcm_packet(
        pcm_slice: &[u8],
        frames: u32,
        sample_rate: u32,
        channels: u16,
        capture_underruns: u32,
    ) -> Vec<u8> {
        let mut pkt = Vec::with_capacity(PCM_PACKET_HEADER_LEN + pcm_slice.len());
        pkt.extend_from_slice(&PCM_PACKET_MAGIC);
        pkt.extend_from_slice(&frames.to_le_bytes());
        pkt.extend_from_slice(&sample_rate.to_le_bytes());
        pkt.extend_from_slice(&channels.to_le_bytes());
        pkt.extend_from_slice(&(capture_underruns.min(u16::MAX as u32) as u16).to_le_bytes());
        pkt.extend_from_slice(pcm_slice);
        pkt
    }

    struct ProcessLoopbackActivation {
        client: IAudioClient,
        mode_label: String,
        bound_pid: Option<u32>,
        excluded_root_pid: Option<u32>,
        excluded_webview2_pids: Vec<u32>,
        echo_risk: String,
    }

    struct WasapiCaptureHandle {
        audio_client: IAudioClient,
        capture_client: IAudioCaptureClient,
        src_rate: u32,
        src_channels: u16,
        encoding: SampleEncoding,
        downmix: Vec<(f32, f32)>,
        excluded_root_pid: Option<u32>,
        info: SystemAudioStartInfo,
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

    fn resolve_exclude_target(
        self_pid: u32,
    ) -> (u32, Vec<u32>, &'static str, &'static str) {
        let wv_tree = crate::performance::collect_andromeda_webview2_tree();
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

        (exclude_pid, covered_wv_pids, label, risk)
    }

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
                let (exclude_pid, covered_wv_pids, label, risk) = resolve_exclude_target(self_pid);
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

    fn activate_default_render_loopback_client() -> Result<(IAudioClient, *mut WAVEFORMATEX), String>
    {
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

    fn init_shared_fallback(
        self_pid: u32,
        target_pid: Option<u32>,
    ) -> Result<WasapiCaptureHandle, String> {
        let (audio_client, mix_fmt_raw) = activate_default_render_loopback_client()?;
        let _mix_guard = CoTaskMemWaveFormat { raw: mix_fmt_raw };
        let wfx = unsafe { ptr::read_unaligned(mix_fmt_raw) };
        let src_rate = wfx.nSamplesPerSec;
        let src_channels = wfx.nChannels;
        let tag = wfx.wFormatTag;
        let bits = wfx.wBitsPerSample;
        let (encoding, channel_mask) = detect_sample_encoding_and_mask(mix_fmt_raw).ok_or_else(|| {
            format!(
                "Неподдерживаемый формат аудиовыхода (tag={tag}, bits={bits}, ch={src_channels})"
            )
        })?;
        let downmix = build_downmix_matrix(src_channels as usize, channel_mask);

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

        let capture_client: IAudioCaptureClient = unsafe { audio_client.GetService() }
            .map_err(|e| format!("IAudioCaptureClient unavailable: {e}"))?;
        unsafe { audio_client.Start() }
            .map_err(|e| format!("IAudioClient::Start failed: {e}"))?;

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
                "WASAPI shared fallback active ({src_rate}Hz {src_channels}ch mask=0x{channel_mask:X} enc={encoding:?}) self_pid={self_pid} echo_risk=high"
            ),
        );

        Ok(WasapiCaptureHandle {
            audio_client,
            capture_client,
            src_rate,
            src_channels,
            encoding,
            downmix,
            excluded_root_pid: None,
            info,
        })
    }

    fn init_wasapi_capture(
        self_pid: u32,
        target_pid: Option<u32>,
    ) -> Result<WasapiCaptureHandle, String> {
        match activate_process_loopback_client(self_pid, target_pid) {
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
                    let capture_client: IAudioCaptureClient = unsafe { client.GetService() }
                        .map_err(|e| format!("IAudioCaptureClient unavailable: {e}"))?;
                    unsafe { client.Start() }
                        .map_err(|e| format!("IAudioClient::Start failed: {e}"))?;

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
                            "WASAPI Process Loopback active: mode={} target_pid={:?} exclude_pid={:?} self_pid={} self_pid_excluded=true excluded_webview2_pids={:?} echo_risk={} (binary Channel + echo protection ON)",
                            mode_label,
                            bound_pid,
                            excluded_root_pid,
                            self_pid,
                            excluded_webview2_pids,
                            echo_risk
                        ),
                    );
                    Ok(WasapiCaptureHandle {
                        audio_client: client,
                        capture_client,
                        src_rate: TARGET_SAMPLE_RATE,
                        src_channels: TARGET_CHANNELS,
                        encoding: SampleEncoding::Float32,
                        downmix: build_downmix_matrix(TARGET_CHANNELS as usize, 0),
                        excluded_root_pid,
                        info,
                    })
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
        }
    }

    fn is_device_invalidated_error(err: &windows::core::Error) -> bool {
        let code = err.code();
        code == HR_AUDCLNT_E_DEVICE_INVALIDATED
            || code == HR_AUDCLNT_E_SERVICE_NOT_RUNNING
            || code == HR_AUDCLNT_E_ENDPOINT_CREATE_FAILED
    }

    fn sleep_interruptible(dur: Duration, stop_flag: &AtomicBool) {
        let deadline = Instant::now() + dur;
        while !stop_flag.load(Ordering::Acquire) {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            std::thread::sleep(deadline.saturating_duration_since(now).min(Duration::from_millis(25)));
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
        on_pcm: Channel<InvokeResponseBody>,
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
                run_wasapi_loop(app, target_pid, on_pcm, thread_stop, thread_underruns, tx);
            })
            .map_err(|e| format!("Не удалось запустить поток WASAPI loopback: {e}"))?;

        let start_res = match rx.recv_timeout(Duration::from_secs(4)) {
            Ok(res) => res,
            Err(_) => {
                // Обязательно выставляем stop_flag=true и забираем поток, исключая зомби-захват (Audit 1.6)
                stop_flag.store(true, Ordering::Release);
                let _ = std::thread::Builder::new()
                    .name("wasapi-timeout-reaper".to_string())
                    .spawn(move || {
                        let _ = join.join();
                    });
                return Err("Таймаут инициализации WASAPI Process Loopback".to_string());
            }
        };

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
        on_pcm: Channel<InvokeResponseBody>,
        stop_flag: Arc<AtomicBool>,
        capture_underruns: Arc<AtomicU64>,
        ready_tx: SyncSender<Result<SystemAudioStartInfo, String>>,
    ) {
        let co_hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        let _com_guard = ComGuard {
            initialized: co_hr.is_ok(),
        };

        let self_pid = unsafe { GetCurrentProcessId() };
        if stop_flag.load(Ordering::Acquire) {
            return;
        }

        let mut handle = match init_wasapi_capture(self_pid, target_pid) {
            Ok(h) => h,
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

        if stop_flag.load(Ordering::Acquire) || ready_tx.send(Ok(handle.info.clone())).is_err() {
            let _ = unsafe { handle.audio_client.Stop() };
            return;
        }

        let mut resampler = ContinuousStereoResampler::new(handle.src_rate);
        let mut stereo_buf: Vec<f32> = Vec::with_capacity(4096);
        let mut pending_pcm: Vec<u8> = Vec::with_capacity(CHUNK_FRAMES * 4 * 2);
        let chunk_bytes = CHUNK_FRAMES * (TARGET_CHANNELS as usize) * 2;
        let mut pending_capture_underruns: u32 = 0;
        let mut last_pid_refresh = Instant::now();

        while !stop_flag.load(Ordering::Acquire) {
            let mut processed_any = false;
            let mut need_reinit_reason: Option<String> = None;

            // Периодически проверяем смену PID дочернего msedgewebview2.exe AudioService,
            // чтобы в стрим не пролезало эхо голосов собеседников при рестарте аудио-процесса (Audit 4.4).
            if target_pid.is_none()
                && handle.excluded_root_pid.is_some()
                && last_pid_refresh.elapsed() >= EXCLUDE_PID_REFRESH_INTERVAL
            {
                last_pid_refresh = Instant::now();
                let (best_pid, _, _, _) = resolve_exclude_target(self_pid);
                if Some(best_pid) != handle.excluded_root_pid && best_pid != self_pid {
                    crate::diagnostics::log_rust_event(
                        "RUST-AUDIO",
                        "INFO",
                        &format!(
                            "WASAPI_EXCLUDE_PID_REFRESH: excluded WebView2 AudioService PID changed ({:?} -> {best_pid}); reinitializing loopback",
                            handle.excluded_root_pid
                        ),
                    );
                    need_reinit_reason = Some(format!("webview2_audio_pid_changed:{best_pid}"));
                }
            }

            if need_reinit_reason.is_none() {
                let bytes_per_src_frame =
                    (handle.src_channels as usize) * handle.encoding.bytes_per_sample();
                loop {
                    let next_packet = match unsafe { handle.capture_client.GetNextPacketSize() } {
                        Ok(n) => n,
                        Err(err) => {
                            if is_device_invalidated_error(&err) {
                                need_reinit_reason = Some(format!("GetNextPacketSize: {err}"));
                            }
                            break;
                        }
                    };
                    if next_packet == 0 {
                        break;
                    }

                    let mut data_ptr: *mut u8 = ptr::null_mut();
                    let mut frames_avail: u32 = 0;
                    let mut flags: u32 = 0;

                    if let Err(err) = unsafe {
                        handle.capture_client.GetBuffer(
                            &mut data_ptr,
                            &mut frames_avail,
                            &mut flags,
                            None,
                            None,
                        )
                    } {
                        if is_device_invalidated_error(&err) {
                            need_reinit_reason = Some(format!("GetBuffer: {err}"));
                            break;
                        }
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
                                handle.src_channels as usize,
                                handle.encoding,
                                &handle.downmix,
                                &mut stereo_buf,
                            );
                        }
                        resampler.push_stereo_to_i16_le(&stereo_buf, &mut pending_pcm);
                    }

                    let _ = unsafe { handle.capture_client.ReleaseBuffer(frames_avail) };

                    let mut consumed = 0usize;
                    while pending_pcm.len().saturating_sub(consumed) >= chunk_bytes {
                        let raw_pkt = build_binary_pcm_packet(
                            &pending_pcm[consumed..consumed + chunk_bytes],
                            CHUNK_FRAMES as u32,
                            TARGET_SAMPLE_RATE,
                            TARGET_CHANNELS,
                            std::mem::take(&mut pending_capture_underruns),
                        );
                        consumed += chunk_bytes;
                        if on_pcm.send(InvokeResponseBody::Raw(raw_pkt)).is_err() {
                            stop_flag.store(true, Ordering::Release);
                            break;
                        }
                    }
                    if consumed > 0 {
                        pending_pcm.drain(..consumed);
                    }
                    if stop_flag.load(Ordering::Acquire) {
                        break;
                    }
                }
            }

            // Автопереподключение WASAPI Loopback при переключении/переподключении аудиоустройства (Audit 1.7)
            if let Some(reason) = need_reinit_reason {
                let _ = unsafe { handle.audio_client.Stop() };
                crate::diagnostics::log_rust_event(
                    "RUST-AUDIO",
                    "WARN",
                    &format!("WASAPI_DEVICE_REINIT: reconnecting loopback ({reason})"),
                );

                let backoffs_ms = [250u64, 400, 650, 1_000, 1_500];
                let mut reconnected: Option<WasapiCaptureHandle> = None;
                for (attempt_idx, &delay_ms) in
                    backoffs_ms.iter().enumerate().take(RECONNECT_MAX_ATTEMPTS)
                {
                    sleep_interruptible(Duration::from_millis(delay_ms), &stop_flag);
                    if stop_flag.load(Ordering::Acquire) {
                        break;
                    }
                    match init_wasapi_capture(self_pid, target_pid) {
                        Ok(new_handle) => {
                            crate::diagnostics::log_rust_event(
                                "RUST-AUDIO",
                                "INFO",
                                &format!(
                                    "WASAPI_DEVICE_REINIT succeeded on attempt {}/{} (mode={} rate={}Hz ch={})",
                                    attempt_idx + 1,
                                    RECONNECT_MAX_ATTEMPTS,
                                    new_handle.info.mode,
                                    new_handle.src_rate,
                                    new_handle.src_channels
                                ),
                            );
                            reconnected = Some(new_handle);
                            break;
                        }
                        Err(e) => {
                            crate::diagnostics::log_rust_event(
                                "RUST-AUDIO",
                                "WARN",
                                &format!(
                                    "WASAPI_DEVICE_REINIT attempt {}/{} failed: {e}",
                                    attempt_idx + 1,
                                    RECONNECT_MAX_ATTEMPTS
                                ),
                            );
                        }
                    }
                }

                if stop_flag.load(Ordering::Acquire) {
                    break;
                }
                if let Some(new_handle) = reconnected {
                    handle = new_handle;
                    resampler = ContinuousStereoResampler::new(handle.src_rate);
                    pending_pcm.clear();
                    last_pid_refresh = Instant::now();
                    continue;
                } else {
                    crate::diagnostics::log_rust_event(
                        "RUST-AUDIO",
                        "ERROR",
                        "WASAPI_DEVICE_REINIT failed after 5 attempts; stopping system audio capture",
                    );
                    let _ = app.emit_to(
                        "main",
                        "system-audio-error",
                        SystemAudioErrorPayload {
                            reason: "device_invalidated".to_string(),
                        },
                    );
                    break;
                }
            }

            if !processed_any {
                std::thread::sleep(Duration::from_millis(5));
            }
        }

        let _ = unsafe { handle.audio_client.Stop() };
    }
}

#[cfg(windows)]
pub fn start_system_audio_loopback(
    app: AppHandle,
    target_pid: Option<u32>,
    on_pcm: Channel<InvokeResponseBody>,
) -> Result<SystemAudioStartInfo, String> {
    win_wasapi::start(app, target_pid, on_pcm)
}

#[cfg(windows)]
pub fn stop_system_audio_loopback() -> bool {
    win_wasapi::stop()
}

#[cfg(not(windows))]
pub fn start_system_audio_loopback(
    _app: AppHandle,
    _target_pid: Option<u32>,
    _on_pcm: Channel<InvokeResponseBody>,
) -> Result<SystemAudioStartInfo, String> {
    Err("WASAPI Process Loopback доступен только на Windows".to_string())
}

#[cfg(not(windows))]
pub fn stop_system_audio_loopback() -> bool {
    false
}

#[cfg(all(test, windows))]
mod tests {
    use super::win_wasapi::{
        build_downmix_matrix, decode_stereo_frames, ContinuousStereoResampler, SampleEncoding,
    };

    #[test]
    fn itu_bs775_surround_downmix_preserves_center_and_rear() {
        // 7.1 layout: FL, FR, FC, LFE, BL, BR, SL, SR
        let mask_71 = 0x1 | 0x2 | 0x4 | 0x8 | 0x10 | 0x20 | 0x200 | 0x400;
        let matrix = build_downmix_matrix(8, mask_71);
        assert_eq!(matrix.len(), 8);
        // Center channel (index 2) goes equally to L and R at -3 dB (~0.707)
        assert!((matrix[2].0 - std::f32::consts::FRAC_1_SQRT_2).abs() < 0.01);
        assert!((matrix[2].1 - std::f32::consts::FRAC_1_SQRT_2).abs() < 0.01);
        // Back left (index 4) at 0.5, Side left (index 6) at 0.707
        assert!((matrix[4].0 - 0.5).abs() < 0.01);
        assert!((matrix[6].0 - std::f32::consts::FRAC_1_SQRT_2).abs() < 0.01);

        // Single frame with dialogue only in Center channel (0.8)
        let frame_f32: [f32; 8] = [0.0, 0.0, 0.8, 0.0, 0.0, 0.0, 0.0, 0.0];
        let mut raw = Vec::with_capacity(32);
        for s in frame_f32 {
            raw.extend_from_slice(&s.to_le_bytes());
        }
        let mut out = Vec::new();
        decode_stereo_frames(&raw, 1, 8, SampleEncoding::Float32, &matrix, &mut out);
        assert_eq!(out.len(), 2);
        assert!(out[0] > 0.5 && out[0] < 0.65);
        assert!((out[0] - out[1]).abs() < 1e-5);
    }

    #[test]
    fn pcm24_packed_decoding_preserves_sign_and_scale() {
        // +0.5 full scale = +4194304 (0x400000), -0.5 full scale = -4194304 (0xC00000)
        let raw = [0x00u8, 0x00, 0x40, 0x00, 0x00, 0xC0];
        let matrix = build_downmix_matrix(2, 0);
        let mut out = Vec::new();
        decode_stereo_frames(&raw, 1, 2, SampleEncoding::Pcm24Packed, &matrix, &mut out);
        assert_eq!(out.len(), 2);
        assert!((out[0] - 0.5).abs() < 1e-4);
        assert!((out[1] + 0.5).abs() < 1e-4);
    }

    #[test]
    fn continuous_resampler_keeps_phase_across_packets_without_drop() {
        // 44.1 kHz -> 48 kHz across two consecutive 441-frame (10 ms) packets should produce ~960 frames total
        let mut resampler = ContinuousStereoResampler::new(44_100);
        let mut pcm = Vec::new();
        let pkt: Vec<f32> = (0..441)
            .flat_map(|i| {
                let s = ((i as f32) * 0.05).sin() * 0.5;
                [s, s]
            })
            .collect();
        resampler.push_stereo_to_i16_le(&pkt, &mut pcm);
        resampler.push_stereo_to_i16_le(&pkt, &mut pcm);
        let out_frames = pcm.len() / 4;
        assert!((958..=962).contains(&out_frames), "got {out_frames} frames");
    }
}
