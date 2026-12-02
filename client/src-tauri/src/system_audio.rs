use serde::Serialize;
use tauri::AppHandle;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemAudioStartInfo {
    pub sample_rate: u32,
    pub channels: u16,
    pub source_sample_rate: u32,
    pub source_channels: u16,
}

#[cfg(windows)]
mod win_wasapi {
    use super::SystemAudioStartInfo;
    use serde::Serialize;
    use std::ffi::c_void;
    use std::ptr;
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    };
    use std::thread::JoinHandle;
    use std::time::Duration;
    use tauri::{AppHandle, Emitter};
    use windows_sys::core::{GUID, HRESULT};
    use windows_sys::Win32::Media::Audio::{
        eConsole, eRender, AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_LOOPBACK, WAVEFORMATEX, WAVEFORMATEXTENSIBLE,
    };
    use windows_sys::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED,
    };

    const TARGET_SAMPLE_RATE: u32 = 48_000;
    const TARGET_CHANNELS: u16 = 2;
    const CHUNK_FRAMES: usize = 960; // 20 ms @ 48 kHz
    const WAVE_FORMAT_PCM: u16 = 1;
    const WAVE_FORMAT_IEEE_FLOAT: u16 = 3;
    const WAVE_FORMAT_EXTENSIBLE: u16 = 0xFFFE;

    // {BCDE0395-E52F-467C-8E3D-C4579291692E}
    const CLSID_MM_DEVICE_ENUMERATOR: GUID = GUID {
        data1: 0xBCDE_0395,
        data2: 0xE52F,
        data3: 0x467C,
        data4: [0x8E, 0x3D, 0xC4, 0x57, 0x92, 0x91, 0x69, 0x2E],
    };

    // {A95664D2-9614-4F35-A746-DE8DB63617E6}
    const IID_IMM_DEVICE_ENUMERATOR: GUID = GUID {
        data1: 0xA956_64D2,
        data2: 0x9614,
        data3: 0x4F35,
        data4: [0xA7, 0x46, 0xDE, 0x8D, 0xB6, 0x36, 0x17, 0xE6],
    };

    // {1CB9AD4C-DBFA-4C32-B178-C2F568A703B2}
    const IID_IAUDIO_CLIENT: GUID = GUID {
        data1: 0x1CB9_AD4C,
        data2: 0xDBFA,
        data3: 0x4C32,
        data4: [0xB1, 0x78, 0xC2, 0xF5, 0x68, 0xA7, 0x03, 0xB2],
    };

    // {C8ADBD64-E71E-48A0-A4DE-185C395CD317}
    const IID_IAUDIO_CAPTURE_CLIENT: GUID = GUID {
        data1: 0xC8AD_BD64,
        data2: 0xE71E,
        data3: 0x48A0,
        data4: [0xA4, 0xDE, 0x18, 0x5C, 0x39, 0x5C, 0xD3, 0x17],
    };

    // KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: {00000003-0000-0010-8000-00AA00389B71}
    const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: GUID = GUID {
        data1: 0x0000_0003,
        data2: 0x0000,
        data3: 0x0010,
        data4: [0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71],
    };

    // KSDATAFORMAT_SUBTYPE_PCM: {00000001-0000-0010-8000-00AA00389B71}
    const KSDATAFORMAT_SUBTYPE_PCM: GUID = GUID {
        data1: 0x0000_0001,
        data2: 0x0000,
        data3: 0x0010,
        data4: [0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71],
    };

    #[derive(Debug, Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct SystemAudioPcmPayload {
        pcm_b64: String,
        frames: usize,
        sample_rate: u32,
        channels: u16,
    }

    struct ActiveLoopbackSession {
        stop_flag: Arc<AtomicBool>,
        join: Option<JoinHandle<()>>,
    }

    static ACTIVE_SESSION: OnceLock<Mutex<Option<ActiveLoopbackSession>>> = OnceLock::new();

    fn session_lock() -> &'static Mutex<Option<ActiveLoopbackSession>> {
        ACTIVE_SESSION.get_or_init(|| Mutex::new(None))
    }

    #[repr(C)]
    struct IUnknownVtbl {
        query_interface: unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> HRESULT,
        add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
    }

    #[repr(C)]
    struct IMMDeviceEnumeratorVtbl {
        base: IUnknownVtbl,
        enum_audio_endpoints: unsafe extern "system" fn(*mut c_void, i32, u32, *mut *mut c_void) -> HRESULT,
        get_default_audio_endpoint: unsafe extern "system" fn(*mut c_void, i32, i32, *mut *mut c_void) -> HRESULT,
    }

    #[repr(C)]
    struct IMMDeviceVtbl {
        base: IUnknownVtbl,
        activate: unsafe extern "system" fn(*mut c_void, *const GUID, u32, *mut c_void, *mut *mut c_void) -> HRESULT,
    }

    #[repr(C)]
    struct IAudioClientVtbl {
        base: IUnknownVtbl,
        initialize: unsafe extern "system" fn(*mut c_void, i32, u32, i64, i64, *const WAVEFORMATEX, *const GUID) -> HRESULT,
        get_buffer_size: unsafe extern "system" fn(*mut c_void, *mut u32) -> HRESULT,
        get_stream_latency: unsafe extern "system" fn(*mut c_void, *mut i64) -> HRESULT,
        get_current_padding: unsafe extern "system" fn(*mut c_void, *mut u32) -> HRESULT,
        is_format_supported: unsafe extern "system" fn(*mut c_void, i32, *const WAVEFORMATEX, *mut *mut WAVEFORMATEX) -> HRESULT,
        get_mix_format: unsafe extern "system" fn(*mut c_void, *mut *mut WAVEFORMATEX) -> HRESULT,
        get_device_period: unsafe extern "system" fn(*mut c_void, *mut i64, *mut i64) -> HRESULT,
        start: unsafe extern "system" fn(*mut c_void) -> HRESULT,
        stop: unsafe extern "system" fn(*mut c_void) -> HRESULT,
        reset: unsafe extern "system" fn(*mut c_void) -> HRESULT,
        set_event_handle: unsafe extern "system" fn(*mut c_void, *mut c_void) -> HRESULT,
        get_service: unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> HRESULT,
    }

    #[repr(C)]
    struct IAudioCaptureClientVtbl {
        base: IUnknownVtbl,
        get_buffer: unsafe extern "system" fn(*mut c_void, *mut *mut u8, *mut u32, *mut u32, *mut u64, *mut u64) -> HRESULT,
        release_buffer: unsafe extern "system" fn(*mut c_void, u32) -> HRESULT,
        get_next_packet_size: unsafe extern "system" fn(*mut c_void, *mut u32) -> HRESULT,
    }

    struct ComPtr {
        raw: *mut c_void,
    }

    impl ComPtr {
        fn new(raw: *mut c_void) -> Option<Self> {
            if raw.is_null() {
                None
            } else {
                Some(Self { raw })
            }
        }

        fn as_ptr(&self) -> *mut c_void {
            self.raw
        }
    }

    impl Drop for ComPtr {
        fn drop(&mut self) {
            if !self.raw.is_null() {
                unsafe {
                    let vtbl = *(self.raw as *const *const IUnknownVtbl);
                    if !vtbl.is_null() {
                        ((*vtbl).release)(self.raw);
                    }
                }
            }
        }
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

    struct CoTaskMemPtr {
        raw: *mut WAVEFORMATEX,
    }

    impl Drop for CoTaskMemPtr {
        fn drop(&mut self) {
            if !self.raw.is_null() {
                unsafe {
                    CoTaskMemFree(self.raw as *const c_void);
                }
            }
        }
    }

    fn guid_eq(a: &GUID, b: &GUID) -> bool {
        a.data1 == b.data1 && a.data2 == b.data2 && a.data3 == b.data3 && a.data4 == b.data4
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
            if guid_eq(&sub, &KSDATAFORMAT_SUBTYPE_IEEE_FLOAT) && bits == 32 {
                return Some(SampleEncoding::Float32);
            }
            if guid_eq(&sub, &KSDATAFORMAT_SUBTYPE_PCM) {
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

    pub fn stop() -> bool {
        let existing = session_lock().lock().ok().and_then(|mut g| g.take());
        if let Some(mut session) = existing {
            session.stop_flag.store(true, Ordering::Release);
            if let Some(handle) = session.join.take() {
                let _ = handle.join();
            }
            return true;
        }
        false
    }

    pub fn start(app: AppHandle) -> Result<SystemAudioStartInfo, String> {
        stop();

        let stop_flag = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop_flag);
        let (tx, rx) = std::sync::mpsc::sync_channel::<Result<SystemAudioStartInfo, String>>(1);

        let join = std::thread::Builder::new()
            .name("wasapi-loopback".to_string())
            .spawn(move || {
                run_wasapi_loop(app, thread_stop, tx);
            })
            .map_err(|e| format!("Не удалось запустить поток WASAPI loopback: {e}"))?;

        let start_res = rx
            .recv_timeout(Duration::from_secs(3))
            .map_err(|_| "Таймаут инициализации WASAPI loopback".to_string())?;

        match start_res {
            Ok(info) => {
                if let Ok(mut guard) = session_lock().lock() {
                    *guard = Some(ActiveLoopbackSession {
                        stop_flag,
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
        stop_flag: Arc<AtomicBool>,
        ready_tx: std::sync::mpsc::SyncSender<Result<SystemAudioStartInfo, String>>,
    ) {
        let hr_com = unsafe { CoInitializeEx(ptr::null(), COINIT_MULTITHREADED as u32) };
        // S_OK (0) или S_FALSE (1) означают успешную инициализацию COM в текущем потоке
        let _com_guard = ComGuard {
            initialized: hr_com >= 0,
        };

        let mut enum_raw: *mut c_void = ptr::null_mut();
        let hr_enum = unsafe {
            CoCreateInstance(
                &CLSID_MM_DEVICE_ENUMERATOR,
                ptr::null_mut(),
                CLSCTX_ALL,
                &IID_IMM_DEVICE_ENUMERATOR,
                &mut enum_raw,
            )
        };
        let Some(enumerator) = (hr_enum >= 0)
            .then(|| ComPtr::new(enum_raw))
            .flatten()
        else {
            let _ = ready_tx.send(Err(format!(
                "WASAPI CoCreateInstance failed (0x{:08X})",
                hr_enum as u32
            )));
            return;
        };

        let mut device_raw: *mut c_void = ptr::null_mut();
        let hr_dev = unsafe {
            let vtbl = *(enumerator.as_ptr() as *const *const IMMDeviceEnumeratorVtbl);
            ((*vtbl).get_default_audio_endpoint)(
                enumerator.as_ptr(),
                eRender,
                eConsole,
                &mut device_raw,
            )
        };
        let Some(device) = (hr_dev >= 0).then(|| ComPtr::new(device_raw)).flatten() else {
            let _ = ready_tx.send(Err(format!(
                "WASAPI default render endpoint unavailable (0x{:08X})",
                hr_dev as u32
            )));
            return;
        };

        let mut client_raw: *mut c_void = ptr::null_mut();
        let hr_client = unsafe {
            let vtbl = *(device.as_ptr() as *const *const IMMDeviceVtbl);
            ((*vtbl).activate)(
                device.as_ptr(),
                &IID_IAUDIO_CLIENT,
                CLSCTX_ALL,
                ptr::null_mut(),
                &mut client_raw,
            )
        };
        let Some(audio_client) = (hr_client >= 0)
            .then(|| ComPtr::new(client_raw))
            .flatten()
        else {
            let _ = ready_tx.send(Err(format!(
                "WASAPI Activate IAudioClient failed (0x{:08X})",
                hr_client as u32
            )));
            return;
        };

        let mut mix_raw: *mut WAVEFORMATEX = ptr::null_mut();
        let hr_mix = unsafe {
            let vtbl = *(audio_client.as_ptr() as *const *const IAudioClientVtbl);
            ((*vtbl).get_mix_format)(audio_client.as_ptr(), &mut mix_raw)
        };
        if hr_mix < 0 || mix_raw.is_null() {
            let _ = ready_tx.send(Err(format!(
                "WASAPI GetMixFormat failed (0x{:08X})",
                hr_mix as u32
            )));
            return;
        }
        let _mix_guard = CoTaskMemPtr { raw: mix_raw };
        let wfx = unsafe { ptr::read_unaligned(mix_raw) };
        let format_tag = wfx.wFormatTag;
        let bits_per_sample = wfx.wBitsPerSample;
        let Some(encoding) = detect_sample_encoding(mix_raw) else {
            let _ = ready_tx.send(Err(format!(
                "Unsupported WASAPI mix format (tag={format_tag}, bits={bits_per_sample})"
            )));
            return;
        };

        let src_rate = wfx.nSamplesPerSec;
        let src_channels = wfx.nChannels;
        let block_align = wfx.nBlockAlign as usize;
        if src_rate == 0 || src_channels == 0 || block_align == 0 {
            let _ = ready_tx.send(Err("Invalid WASAPI mix format parameters".to_string()));
            return;
        }

        // Буфер 40 мс (400 000 * 100 нс) в shared loopback режиме — не требует эксклюзивного доступа
        let hr_init = unsafe {
            let vtbl = *(audio_client.as_ptr() as *const *const IAudioClientVtbl);
            ((*vtbl).initialize)(
                audio_client.as_ptr(),
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK,
                400_000,
                0,
                mix_raw,
                ptr::null(),
            )
        };
        if hr_init < 0 {
            let _ = ready_tx.send(Err(format!(
                "WASAPI Initialize loopback failed (0x{:08X})",
                hr_init as u32
            )));
            return;
        }

        let mut cap_raw: *mut c_void = ptr::null_mut();
        let hr_cap = unsafe {
            let vtbl = *(audio_client.as_ptr() as *const *const IAudioClientVtbl);
            ((*vtbl).get_service)(audio_client.as_ptr(), &IID_IAUDIO_CAPTURE_CLIENT, &mut cap_raw)
        };
        let Some(capture_client) = (hr_cap >= 0).then(|| ComPtr::new(cap_raw)).flatten() else {
            let _ = ready_tx.send(Err(format!(
                "WASAPI GetService IAudioCaptureClient failed (0x{:08X})",
                hr_cap as u32
            )));
            return;
        };

        let hr_start = unsafe {
            let vtbl = *(audio_client.as_ptr() as *const *const IAudioClientVtbl);
            ((*vtbl).start)(audio_client.as_ptr())
        };
        if hr_start < 0 {
            let _ = ready_tx.send(Err(format!(
                "WASAPI Start failed (0x{:08X})",
                hr_start as u32
            )));
            return;
        }

        let _ = ready_tx.send(Ok(SystemAudioStartInfo {
            sample_rate: TARGET_SAMPLE_RATE,
            channels: TARGET_CHANNELS,
            source_sample_rate: src_rate,
            source_channels: src_channels,
        }));

        let chunk_byte_len = CHUNK_FRAMES * (TARGET_CHANNELS as usize) * 2;
        let mut stereo_scratch: Vec<f32> = Vec::with_capacity(2048);
        let mut pending_pcm: Vec<u8> = Vec::with_capacity(chunk_byte_len * 2);

        while !stop_flag.load(Ordering::Acquire) {
            let mut packet_frames: u32 = 0;
            let hr_next = unsafe {
                let vtbl = *(capture_client.as_ptr() as *const *const IAudioCaptureClientVtbl);
                ((*vtbl).get_next_packet_size)(capture_client.as_ptr(), &mut packet_frames)
            };
            if hr_next < 0 {
                break;
            }
            if packet_frames == 0 {
                std::thread::sleep(Duration::from_millis(8));
                continue;
            }

            while packet_frames > 0 && !stop_flag.load(Ordering::Acquire) {
                let mut data_ptr: *mut u8 = ptr::null_mut();
                let mut frames_read: u32 = 0;
                let mut flags: u32 = 0;
                let hr_buf = unsafe {
                    let vtbl = *(capture_client.as_ptr() as *const *const IAudioCaptureClientVtbl);
                    ((*vtbl).get_buffer)(
                        capture_client.as_ptr(),
                        &mut data_ptr,
                        &mut frames_read,
                        &mut flags,
                        ptr::null_mut(),
                        ptr::null_mut(),
                    )
                };
                if hr_buf < 0 {
                    break;
                }

                let is_silent = (flags & (AUDCLNT_BUFFERFLAGS_SILENT as u32)) != 0;
                if frames_read > 0 && !is_silent && !data_ptr.is_null() {
                    let byte_len = (frames_read as usize).saturating_mul(block_align);
                    let raw_slice = unsafe { std::slice::from_raw_parts(data_ptr, byte_len) };
                    decode_stereo_frames(
                        raw_slice,
                        frames_read as usize,
                        src_channels as usize,
                        encoding,
                        &mut stereo_scratch,
                    );
                    append_resampled_i16(&stereo_scratch, src_rate, &mut pending_pcm);
                }

                unsafe {
                    let vtbl = *(capture_client.as_ptr() as *const *const IAudioCaptureClientVtbl);
                    let _ = ((*vtbl).release_buffer)(capture_client.as_ptr(), frames_read);
                }

                while pending_pcm.len() >= chunk_byte_len {
                    let chunk: Vec<u8> = pending_pcm.drain(..chunk_byte_len).collect();
                    let payload = SystemAudioPcmPayload {
                        pcm_b64: encode_base64(&chunk),
                        frames: CHUNK_FRAMES,
                        sample_rate: TARGET_SAMPLE_RATE,
                        channels: TARGET_CHANNELS,
                    };
                    let _ = app.emit_to("main", "system-audio-pcm", payload);
                }

                packet_frames = 0;
                let hr_more = unsafe {
                    let vtbl = *(capture_client.as_ptr() as *const *const IAudioCaptureClientVtbl);
                    ((*vtbl).get_next_packet_size)(capture_client.as_ptr(), &mut packet_frames)
                };
                if hr_more < 0 {
                    break;
                }
            }
        }

        unsafe {
            let vtbl = *(audio_client.as_ptr() as *const *const IAudioClientVtbl);
            let _ = ((*vtbl).stop)(audio_client.as_ptr());
        }
    }
}

pub fn start_system_audio_loopback(app: AppHandle) -> Result<SystemAudioStartInfo, String> {
    #[cfg(windows)]
    {
        win_wasapi::start(app)
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("WASAPI loopback поддерживается только на Windows".to_string())
    }
}

pub fn stop_system_audio_loopback() -> bool {
    #[cfg(windows)]
    {
        win_wasapi::stop()
    }
    #[cfg(not(windows))]
    {
        false
    }
}
