use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tauri::{
    ipc::{Channel, InvokeResponseBody},
    AppHandle,
};

fn default_viewer_count() -> u32 {
    1
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeStreamConfig {
    /// `"monitor"` или `"window"`
    pub source_kind: String,
    pub hwnd: Option<isize>,
    pub hmonitor: Option<isize>,
    pub monitor_id: Option<String>,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_kbps: u32,
    /// `"auto"` | `"nvenc"` | `"amf"` | `"qsv"` | `"software"`
    pub encoder_preference: String,
    #[serde(default)]
    pub is_relay: bool,
    #[serde(default = "default_viewer_count")]
    pub viewer_count: u32,
    #[serde(default)]
    pub resolution_preset: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeStreamStartInfo {
    pub capture_method: String,
    pub encoder_name: String,
    pub encoder_friendly_name: String,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_kbps: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoEncoderInfo {
    pub id: String,
    pub friendly_name: String,
    pub hardware: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkFeedbackPayload {
    pub rtt_ms: f64,
    pub packet_loss_pct: f64,
    pub buffered_bytes: u64,
    pub is_relay: bool,
    #[serde(default = "default_viewer_count")]
    pub viewer_count: u32,
}

#[cfg(windows)]
mod win_stream {
    use super::{
        NativeStreamConfig, NativeStreamStartInfo, NetworkFeedbackPayload, VideoEncoderInfo,
    };
    use std::collections::VecDeque;
    use std::ffi::c_void;
    use std::mem::ManuallyDrop;
    use std::ptr;
    use std::sync::{
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
        mpsc::{self, SyncSender},
        Arc, Mutex, OnceLock,
    };
    use std::thread::JoinHandle;
    use std::time::{Duration, Instant};
    use tauri::ipc::{Channel, InvokeResponseBody};
    use tauri::{AppHandle, Emitter};
    use windows::core::{Interface, PWSTR};
    use windows::Graphics::Capture::{
        Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
    };
    use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
    use windows::Graphics::DirectX::DirectXPixelFormat;
    use windows::Graphics::SizeInt32;
    use windows::Win32::Foundation::{HMODULE, HWND, POINT, RECT, TRUE, VARIANT_BOOL};
    use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_UNKNOWN};
    use windows::Win32::Graphics::Direct3D11::{
        D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Resource, ID3D11Texture2D,
        ID3D11VideoContext, ID3D11VideoContext1, ID3D11VideoDevice, ID3D11VideoProcessor,
        ID3D11VideoProcessorInputView, ID3D11VideoProcessorOutputView, D3D11_BIND_RENDER_TARGET,
        D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
        D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_SDK_VERSION, D3D11_TEX2D_VPIV,
        D3D11_TEX2D_VPOV, D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT, D3D11_USAGE_STAGING,
        D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE, D3D11_VIDEO_PROCESSOR_COLOR_SPACE,
        D3D11_VIDEO_PROCESSOR_CONTENT_DESC, D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC,
        D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0, D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_0_255,
        D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC, D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0,
        D3D11_VIDEO_PROCESSOR_STREAM, D3D11_VIDEO_USAGE_PLAYBACK_NORMAL,
        D3D11_VPIV_DIMENSION_TEXTURE2D, D3D11_VPOV_DIMENSION_TEXTURE2D,
    };
    use windows::Win32::Graphics::Dxgi::Common::{
        DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709, DXGI_COLOR_SPACE_YCBCR_FULL_G22_LEFT_P709,
        DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_NV12, DXGI_RATIONAL, DXGI_SAMPLE_DESC,
    };
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIAdapter, IDXGIDevice, IDXGIFactory1, IDXGIOutput1,
        IDXGIOutputDuplication, DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_WAIT_TIMEOUT,
        DXGI_OUTDUPL_FRAME_INFO,
    };
    use windows::Win32::Graphics::Gdi::{
        MonitorFromPoint, HMONITOR, MONITOR_DEFAULTTOPRIMARY,
    };
    use windows::Win32::Media::MediaFoundation::{
        eAVEncCommonRateControlMode_CBR, eAVEncH264VProfile_High, eAVEncH264VProfile_Main,
        ICodecAPI, IMFActivate, IMFMediaBuffer, IMFMediaEventGenerator, IMFMediaType, IMFSample,
        IMFTransform, MFCreateMediaType, MFCreateMemoryBuffer, MFCreateSample, MFNominalRange_0_255,
        MFShutdown, MFStartup, MFTEnumEx, MFVideoPrimaries_BT709, MFVideoTransFunc_709,
        MFVideoTransferMatrix_BT709, CODECAPI_AVEncCommonBufferSize,
        CODECAPI_AVEncCommonLowLatency, CODECAPI_AVEncCommonMaxBitRate,
        CODECAPI_AVEncCommonMeanBitRate, CODECAPI_AVEncCommonQuality,
        CODECAPI_AVEncCommonRateControlMode, CODECAPI_AVEncH264CABACEnable, CODECAPI_AVEncMPVDefaultBPictureCount,
        CODECAPI_AVEncMPVGOPSize, CODECAPI_AVEncVideoForceKeyFrame, CODECAPI_AVLowLatencyMode,
        METransformHaveOutput, METransformNeedInput, MFMediaType_Video,
        MFSampleExtension_CleanPoint, MFVideoFormat_H264, MFVideoFormat_NV12, MFSTARTUP_NOSOCKET,
        MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_HARDWARE, MFT_ENUM_FLAG_SORTANDFILTER,
        MFT_ENUM_FLAG_SYNCMFT, MFT_FRIENDLY_NAME_Attribute, MFT_MESSAGE_COMMAND_FLUSH,
        MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, MFT_MESSAGE_NOTIFY_START_OF_STREAM,
        MFT_OUTPUT_DATA_BUFFER, MFT_OUTPUT_STREAM_PROVIDES_SAMPLES, MFT_REGISTER_TYPE_INFO,
        MF_E_TRANSFORM_NEED_MORE_INPUT, MF_E_TRANSFORM_STREAM_CHANGE, MF_LOW_LATENCY,
        MF_MT_AVG_BITRATE, MF_MT_FRAME_RATE, MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE,
        MF_MT_MAJOR_TYPE, MF_MT_MPEG2_PROFILE, MF_MT_PIXEL_ASPECT_RATIO, MF_MT_SUBTYPE,
        MF_MT_TRANSFER_FUNCTION, MF_MT_VIDEO_NOMINAL_RANGE, MF_MT_VIDEO_PRIMARIES,
        MF_MT_YUV_MATRIX, MF_TRANSFORM_ASYNC, MF_TRANSFORM_ASYNC_UNLOCK, MF_VERSION,
    };
    use windows::Win32::System::Com::{
        CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Variant::{
        VARIANT, VARIANT_0, VARIANT_0_0, VARIANT_0_0_0, VT_BOOL, VT_UI4,
    };
    use windows::Win32::System::WinRT::Direct3D11::{
        CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
    };
    use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
    use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED};

    const PACKET_MAGIC: [u8; 4] = *b"ANDV";
    const PACKET_VERSION: u8 = 1;
    const PACKET_HEADER_LEN: usize = 32;
    const MIN_P2P_BITRATE_KBPS: u32 = 1_200;
    const MIN_RELAY_BITRATE_KBPS: u32 = 750;
    const MAX_P2P_BITRATE_KBPS: u32 = 20_000;
    const MAX_RELAY_SINGLE_VIEWER_KBPS: u32 = 3_200;
    const MAX_RELAY_MULTI_VIEWER_PER_PEER_KBPS: u32 = 1_650;
    const MAX_RELAY_TOTAL_BUDGET_KBPS: u32 = 3_300;
    const NVENC_QUALITY_LEVEL: u32 = 90;
    const WGC_MONITOR_POOL_BUFFERS: i32 = 3;
    const WGC_WINDOW_POOL_BUFFERS: i32 = 2;
    const WGC_DEGRADE_WINDOW: Duration = Duration::from_secs(3);
    const WGC_DEGRADE_HOLD_DURATION: Duration = Duration::from_secs(3);
    const WGC_DEGRADE_THRESHOLD_FPS: f64 = 20.0;
    const WGC_DEGRADE_MIN_TARGET_FPS: u32 = 30;
    const ABR_LOW_BITRATE_WARN_KBPS: u32 = 5_000;
    const ABR_RTT_EMA_ALPHA: f64 = 0.30;
    const ABR_RTT_CONGESTED_MS: f64 = 180.0;
    const ABR_RTT_HEALTHY_MS: f64 = 85.0;
    const ABR_BUFFERED_CONGESTED_BYTES: u64 = 200_000;
    const ABR_BUFFERED_SEVERE_BYTES: u64 = 380_000;
    const ABR_BUFFERED_HEALTHY_BYTES: u64 = 64_000;
    const ABR_STEP_DOWN_INTERVAL_MS: u32 = 900;
    const ABR_RAISE_INTERVAL_MS: u32 = 3_000;
    const ABR_POST_BACKPRESSURE_RAISE_INTERVAL_MS: u32 = 5_000;
    const ENCODER_OVERSHOOT_CHECK_WINDOW: Duration = Duration::from_millis(2_500);
    const ENCODER_REINIT_COOLDOWN: Duration = Duration::from_secs(5);
    const MAX_AUTO_CAPPED_WIDTH: u32 = 1920;
    const MAX_AUTO_CAPPED_HEIGHT: u32 = 1080;
    const FRAME_PIPELINE_OVERLOAD_US: u64 = 20_000;
    const HIGH_PRECISION_SPIN_THRESHOLD: Duration = Duration::from_micros(1_500);
    const KEYFRAME_LOG_THROTTLE_MS: u32 = 5_000;
    const NEVER_LOGGED_MS: u32 = u32::MAX;

    struct SharedControl {
        stop_flag: AtomicBool,
        force_keyframe: AtomicBool,
        is_relay: AtomicBool,
        viewer_count: AtomicU32,
        user_max_bitrate_kbps: AtomicU32,
        target_bitrate_kbps: AtomicU32,
        target_fps: AtomicU32,
        last_abr_adjust_ms: AtomicU32,
        last_backpressure_ms: AtomicU32,
        last_logged_abr_bitrate_kbps: AtomicU32,
        last_kf_log_ms: AtomicU32,
        suppressed_kf_requests: AtomicU32,
        started_at: Instant,
    }

    pub(super) fn compute_bitrate_floor_kbps(is_relay: bool) -> u32 {
        if is_relay {
            MIN_RELAY_BITRATE_KBPS
        } else {
            MIN_P2P_BITRATE_KBPS
        }
    }

    pub(super) fn compute_bitrate_ceiling_kbps(
        user_max_kbps: u32,
        is_relay: bool,
        viewer_count: u32,
    ) -> u32 {
        let peers = viewer_count.max(1);
        let floor = compute_bitrate_floor_kbps(is_relay);
        if is_relay {
            if peers >= 2 {
                let per_viewer_budget = (MAX_RELAY_TOTAL_BUDGET_KBPS / peers)
                    .min(MAX_RELAY_MULTI_VIEWER_PER_PEER_KBPS);
                return user_max_kbps.min(per_viewer_budget).max(floor);
            }
            return user_max_kbps
                .min(MAX_RELAY_SINGLE_VIEWER_KBPS)
                .max(floor);
        }
        let base = user_max_kbps.min(MAX_P2P_BITRATE_KBPS);
        let budgeted = if peers >= 2 { base / peers } else { base };
        budgeted.max(floor)
    }

    fn cap_resolution_to_1080p(width: u32, height: u32) -> (u32, u32) {
        if width <= MAX_AUTO_CAPPED_WIDTH && height <= MAX_AUTO_CAPPED_HEIGHT {
            return ((width & !1).max(640), (height & !1).max(360));
        }
        let scale_w = (MAX_AUTO_CAPPED_WIDTH as f64) / (width.max(1) as f64);
        let scale_h = (MAX_AUTO_CAPPED_HEIGHT as f64) / (height.max(1) as f64);
        let scale = scale_w.min(scale_h).min(1.0);
        let out_w = ((((width as f64) * scale).round() as u32) & !1)
            .clamp(640, MAX_AUTO_CAPPED_WIDTH);
        let out_h = ((((height as f64) * scale).round() as u32) & !1)
            .clamp(360, MAX_AUTO_CAPPED_HEIGHT);
        (out_w, out_h)
    }

    fn is_explicit_high_res_preset(preset: Option<&str>) -> bool {
        matches!(
            preset.map(|s| s.trim().to_ascii_lowercase()).as_deref(),
            Some("1440p" | "2k" | "2160p" | "4k")
        )
    }

    struct ActiveStreamSession {
        control: Arc<SharedControl>,
        join: Option<JoinHandle<()>>,
        abr_ema_rtt_ms: Option<f64>,
    }

    static ACTIVE_STREAM: OnceLock<Mutex<Option<ActiveStreamSession>>> = OnceLock::new();
    static STREAM_SESSION_GEN: AtomicU64 = AtomicU64::new(0);
    static SYSTEM_PAUSED: AtomicBool = AtomicBool::new(false);

    #[derive(Debug, Clone, serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct NativeStreamEndedPayload {
        reason: &'static str,
    }

    /// RAII-гард сессии нативного стрима (Audit 6.1):
    /// гарантированно сбрасывает `state.streaming`, приоритет процесса, освобождённую память
    /// и уведомляет фронтенд `native-stream-ended` СТРОГО ПОСЛЕ освобождения D3D11/WGC/MFT ресурсов.
    struct StreamSessionGuard {
        app: AppHandle,
        state: Arc<crate::state::AppRuntimeState>,
        session_gen: u64,
        started_ok: bool,
        end_reason: &'static str,
    }

    impl Drop for StreamSessionGuard {
        fn drop(&mut self) {
            if !self.started_ok {
                return;
            }
            self.state.streaming.store(false, Ordering::Release);
            let in_call = self.state.is_in_call();
            crate::performance::apply_runtime_priority(in_call, false);

            // Если сессия не была остановлена явным stop() / новым start() — чистим ACTIVE_STREAM и уведомляем UI
            if STREAM_SESSION_GEN.load(Ordering::Acquire) == self.session_gen {
                if let Ok(mut guard) = stream_lock().try_lock() {
                    let _ = guard.take();
                }
                let _ = self.app.emit_to(
                    "main",
                    "native-stream-ended",
                    NativeStreamEndedPayload {
                        reason: self.end_reason,
                    },
                );
            }
            crate::diagnostics::log_memory_snapshot("stream_stop");
        }
    }

    pub fn set_system_paused(paused: bool) {
        let prev = SYSTEM_PAUSED.swap(paused, Ordering::AcqRel);
        if prev && !paused {
            let _ = force_keyframe();
        }
    }

    fn stream_lock() -> &'static Mutex<Option<ActiveStreamSession>> {
        ACTIVE_STREAM.get_or_init(|| Mutex::new(None))
    }

    struct ComMfGuard {
        com_init: bool,
        ro_init: bool,
        mf_init: bool,
    }

    impl Drop for ComMfGuard {
        fn drop(&mut self) {
            unsafe {
                if self.mf_init {
                    let _ = MFShutdown();
                }
                if self.ro_init {
                    RoUninitialize();
                }
                if self.com_init {
                    CoUninitialize();
                }
            }
        }
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum EncoderKind {
        Software,
        Nvenc,
        Amf,
        Qsv,
    }

    impl EncoderKind {
        fn as_str(self) -> &'static str {
            match self {
                Self::Software => "Software",
                Self::Nvenc => "NVENC",
                Self::Amf => "AMF",
                Self::Qsv => "QSV",
            }
        }

        fn id_byte(self) -> u8 {
            match self {
                Self::Software => 0,
                Self::Nvenc => 1,
                Self::Amf => 2,
                Self::Qsv => 3,
            }
        }
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum CaptureMethod {
        WgcMonitor,
        WgcWindow,
        DxgiDuplication,
    }

    impl CaptureMethod {
        fn as_str(self) -> &'static str {
            match self {
                Self::WgcMonitor => "WGC_MONITOR",
                Self::WgcWindow => "WGC_WINDOW",
                Self::DxgiDuplication => "DXGI_DD",
            }
        }

        fn id_byte(self) -> u8 {
            match self {
                Self::WgcMonitor => 0,
                Self::WgcWindow => 1,
                Self::DxgiDuplication => 2,
            }
        }
    }

    fn pack_u64(hi: u32, lo: u32) -> u64 {
        ((hi as u64) << 32) | (lo as u64)
    }

    fn make_variant_u32(val: u32) -> VARIANT {
        VARIANT {
            Anonymous: VARIANT_0 {
                Anonymous: ManuallyDrop::new(VARIANT_0_0 {
                    vt: VT_UI4,
                    wReserved1: 0,
                    wReserved2: 0,
                    wReserved3: 0,
                    Anonymous: VARIANT_0_0_0 { ulVal: val },
                }),
            },
        }
    }

    fn make_variant_bool(val: bool) -> VARIANT {
        VARIANT {
            Anonymous: VARIANT_0 {
                Anonymous: ManuallyDrop::new(VARIANT_0_0 {
                    vt: VT_BOOL,
                    wReserved1: 0,
                    wReserved2: 0,
                    wReserved3: 0,
                    Anonymous: VARIANT_0_0_0 {
                        boolVal: VARIANT_BOOL::from(val),
                    },
                }),
            },
        }
    }

    fn read_activate_friendly_name(activate: &IMFActivate) -> String {
        unsafe {
            let mut pwstr = PWSTR::null();
            let mut len = 0u32;
            if activate
                .GetAllocatedString(&MFT_FRIENDLY_NAME_Attribute, &mut pwstr, &mut len)
                .is_ok()
                && !pwstr.is_null()
            {
                let text = pwstr.to_string().unwrap_or_default();
                CoTaskMemFree(Some(pwstr.0 as *const c_void));
                return text;
            }
        }
        "Unknown H.264 MFT".to_string()
    }

    fn classify_encoder(friendly_name: &str, gpu_vendor_id: u32, hardware: bool) -> EncoderKind {
        if !hardware {
            return EncoderKind::Software;
        }
        let lower = friendly_name.to_ascii_lowercase();
        if lower.contains("nvidia") || lower.contains("nvenc") {
            return EncoderKind::Nvenc;
        }
        if lower.contains("amd") || lower.contains("amf") || lower.contains("radeon") {
            return EncoderKind::Amf;
        }
        if lower.contains("intel") || lower.contains("quick sync") || lower.contains("qsv") {
            return EncoderKind::Qsv;
        }
        match gpu_vendor_id {
            0x10DE => EncoderKind::Nvenc,
            0x1002 => EncoderKind::Amf,
            0x8086 => EncoderKind::Qsv,
            _ => EncoderKind::Software,
        }
    }

    fn query_gpu_vendor_id(d3d_device: &ID3D11Device) -> u32 {
        let Ok(dxgi_dev) = d3d_device.cast::<IDXGIDevice>() else {
            return 0;
        };
        let Ok(adapter) = (unsafe { dxgi_dev.GetAdapter() }) else {
            return 0;
        };
        let Ok(desc) = (unsafe { adapter.GetDesc() }) else {
            return 0;
        };
        desc.VendorId
    }

    fn enumerate_mft_activates(hardware: bool) -> Vec<(IMFActivate, String)> {
        let out_info = MFT_REGISTER_TYPE_INFO {
            guidMajorType: MFMediaType_Video,
            guidSubtype: MFVideoFormat_H264,
        };
        let flags = if hardware {
            MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER
        } else {
            MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER
        };

        let mut raw_ptr: *mut Option<IMFActivate> = ptr::null_mut();
        let mut count: u32 = 0;

        let hr = unsafe {
            MFTEnumEx(
                MFT_CATEGORY_VIDEO_ENCODER,
                flags,
                None,
                Some(&out_info),
                &mut raw_ptr,
                &mut count,
            )
        };
        if hr.is_err() || raw_ptr.is_null() || count == 0 {
            return Vec::new();
        }

        let mut list = Vec::with_capacity(count as usize);
        unsafe {
            let slice = std::slice::from_raw_parts_mut(raw_ptr, count as usize);
            for slot in slice.iter_mut() {
                if let Some(act) = slot.take() {
                    let name = read_activate_friendly_name(&act);
                    list.push((act, name));
                }
            }
            CoTaskMemFree(Some(raw_ptr as *const c_void));
        }
        list
    }

    pub fn list_available_video_encoders() -> Vec<VideoEncoderInfo> {
        let com_ok = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
        let mf_ok = unsafe { MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET) }.is_ok();
        let _guard = ComMfGuard {
            com_init: com_ok,
            ro_init: false,
            mf_init: mf_ok,
        };

        let mut result = Vec::new();
        for (_act, name) in enumerate_mft_activates(true) {
            let kind = classify_encoder(&name, 0, true);
            result.push(VideoEncoderInfo {
                id: kind.as_str().to_ascii_lowercase(),
                friendly_name: name,
                hardware: true,
            });
        }
        for (_act, name) in enumerate_mft_activates(false) {
            result.push(VideoEncoderInfo {
                id: "software".to_string(),
                friendly_name: name,
                hardware: false,
            });
        }
        result
    }

    enum AcquireOutcome {
        Frame(ID3D11Texture2D, bool),
        NoNewFrame,
        DxgiAccessLost(String),
        Error(String),
    }

    enum CaptureSource {
        Wgc {
            _item: GraphicsCaptureItem,
            pool: Direct3D11CaptureFramePool,
            session: GraphicsCaptureSession,
            d3d_rt_device: IDirect3DDevice,
            last_size: SizeInt32,
            method: CaptureMethod,
            pool_buffers: i32,
            closed: bool,
        },
        Dxgi {
            duplication: IDXGIOutputDuplication,
        },
    }

    impl CaptureSource {
        fn method(&self) -> CaptureMethod {
            match self {
                Self::Wgc { method, .. } => *method,
                Self::Dxgi { .. } => CaptureMethod::DxgiDuplication,
            }
        }

        fn close_wgc_session(&mut self) {
            if let Self::Wgc {
                pool,
                session,
                closed,
                ..
            } = self
            {
                if !*closed {
                    *closed = true;
                    let _ = session.Close();
                    let _ = pool.Close();
                }
            }
        }

        fn acquire_texture(&mut self) -> AcquireOutcome {
            match self {
                Self::Wgc {
                    pool,
                    d3d_rt_device,
                    last_size,
                    pool_buffers,
                    ..
                } => {
                    // Сливаем накопленные кадры, чтобы брать самый свежий без задержки
                    let mut latest_frame = None;
                    while let Ok(frame) = pool.TryGetNextFrame() {
                        latest_frame = Some(frame);
                    }
                    let Some(frame) = latest_frame else {
                        return AcquireOutcome::NoNewFrame;
                    };

                    if let Ok(content_size) = frame.ContentSize() {
                        if content_size.Width > 0
                            && content_size.Height > 0
                            && (content_size.Width != last_size.Width
                                || content_size.Height != last_size.Height)
                        {
                            *last_size = content_size;
                            let _ = pool.Recreate(
                                &*d3d_rt_device,
                                DirectXPixelFormat::B8G8R8A8UIntNormalized,
                                *pool_buffers,
                                content_size,
                            );
                        }
                    }

                    let surface = match frame.Surface() {
                        Ok(s) => s,
                        Err(e) => return AcquireOutcome::Error(format!("WGC Surface failed: {e}")),
                    };
                    let access: IDirect3DDxgiInterfaceAccess = match surface.cast() {
                        Ok(a) => a,
                        Err(e) => {
                            return AcquireOutcome::Error(format!(
                                "IDirect3DDxgiInterfaceAccess cast failed: {e}"
                            ));
                        }
                    };
                    match unsafe { access.GetInterface::<ID3D11Texture2D>() } {
                        Ok(tex) => AcquireOutcome::Frame(tex, false),
                        Err(e) => AcquireOutcome::Error(format!(
                            "WGC GetInterface<ID3D11Texture2D> failed: {e}"
                        )),
                    }
                }
                Self::Dxgi { duplication } => {
                    let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
                    let mut resource = None;
                    // Минимальный таймаут 1 мс исключает джиттер шага отправки 16.67 мс между статикой и движением
                    let hr = unsafe {
                        duplication.AcquireNextFrame(1, &mut frame_info, &mut resource)
                    };
                    match hr {
                        Ok(()) => {
                            let Some(res) = resource else {
                                let _ = unsafe { duplication.ReleaseFrame() };
                                return AcquireOutcome::NoNewFrame;
                            };
                            match res.cast::<ID3D11Texture2D>() {
                                Ok(tex) => AcquireOutcome::Frame(tex, true),
                                Err(e) => {
                                    let _ = unsafe { duplication.ReleaseFrame() };
                                    AcquireOutcome::Error(format!("DXGI resource cast failed: {e}"))
                                }
                            }
                        }
                        Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => AcquireOutcome::NoNewFrame,
                        Err(e) if e.code() == DXGI_ERROR_ACCESS_LOST => {
                            AcquireOutcome::DxgiAccessLost(format!(
                                "DXGI_ERROR_ACCESS_LOST: {e}"
                            ))
                        }
                        Err(e) => {
                            AcquireOutcome::Error(format!("DXGI AcquireNextFrame failed: {e}"))
                        }
                    }
                }
            }
        }

        fn release_if_dxgi(&mut self, needs_release: bool) {
            if needs_release {
                if let Self::Dxgi { duplication } = self {
                    let _ = unsafe { duplication.ReleaseFrame() };
                }
            }
        }
    }

    impl Drop for CaptureSource {
        fn drop(&mut self) {
            self.close_wgc_session();
        }
    }

    fn create_d3d11_device_for_adapter(
        adapter: Option<&IDXGIAdapter>,
    ) -> Result<(ID3D11Device, ID3D11DeviceContext), String> {
        let driver_type = if adapter.is_some() {
            D3D_DRIVER_TYPE_UNKNOWN
        } else {
            D3D_DRIVER_TYPE_HARDWARE
        };
        let flag_candidates = [
            D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
        ];
        let mut last_err = "D3D11CreateDevice failed".to_string();
        for flags in flag_candidates {
            let mut device_opt: Option<ID3D11Device> = None;
            let mut ctx_opt: Option<ID3D11DeviceContext> = None;
            let hr = unsafe {
                D3D11CreateDevice(
                    adapter,
                    driver_type,
                    HMODULE::default(),
                    flags,
                    None,
                    D3D11_SDK_VERSION,
                    Some(&mut device_opt),
                    None,
                    Some(&mut ctx_opt),
                )
            };
            match (hr, device_opt, ctx_opt) {
                (Ok(()), Some(dev), Some(ctx)) => return Ok((dev, ctx)),
                (Err(e), _, _) => last_err = format!("D3D11CreateDevice failed: {e}"),
                _ => last_err = "D3D11 device/context returned null".to_string(),
            }
        }
        Err(last_err)
    }

    fn resolve_target_hmonitor(config: &NativeStreamConfig) -> HMONITOR {
        if let Some(raw) = config.hmonitor {
            if raw != 0 {
                return HMONITOR(raw as *mut c_void);
            }
        }
        if let Some(ref mon_id) = config.monitor_id {
            for mon in crate::capture::enumerate_capture_sources().monitors {
                if mon.id.eq_ignore_ascii_case(mon_id) && mon.hmonitor != 0 {
                    return HMONITOR(mon.hmonitor as *mut c_void);
                }
            }
        }
        unsafe { MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY) }
    }

    fn init_wgc_capture(
        d3d_device: &ID3D11Device,
        config: &NativeStreamConfig,
    ) -> Result<CaptureSource, String> {
        let dxgi_dev: IDXGIDevice = d3d_device
            .cast()
            .map_err(|e| format!("D3D11 -> IDXGIDevice failed: {e}"))?;
        let inspectable = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi_dev) }
            .map_err(|e| format!("CreateDirect3D11DeviceFromDXGIDevice failed: {e}"))?;
        let d3d_rt_device: IDirect3DDevice = inspectable
            .cast()
            .map_err(|e| format!("IDirect3DDevice cast failed: {e}"))?;

        let interop = windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
            .map_err(|e| format!("IGraphicsCaptureItemInterop factory failed: {e}"))?;

        let (item, method): (GraphicsCaptureItem, CaptureMethod) =
            if config.source_kind == "window" {
                let hwnd_raw = config.hwnd.unwrap_or(0);
                if hwnd_raw == 0 {
                    return Err("Не выбрано окно для захвата (HWND=0)".to_string());
                }
                let item = unsafe { interop.CreateForWindow(HWND(hwnd_raw as *mut c_void)) }
                    .map_err(|e| format!("WGC CreateForWindow failed: {e}"))?;
                (item, CaptureMethod::WgcWindow)
            } else {
                let hmon = resolve_target_hmonitor(config);
                let item = unsafe { interop.CreateForMonitor(hmon) }
                    .map_err(|e| format!("WGC CreateForMonitor failed: {e}"))?;
                (item, CaptureMethod::WgcMonitor)
            };

        let size = item
            .Size()
            .map_err(|e| format!("WGC item.Size() failed: {e}"))?;
        if size.Width <= 0 || size.Height <= 0 {
            return Err("Окно свёрнуто или имеет нулевой размер".to_string());
        }

        // Для монитора используем пул из 3 буферов (исключает голодание при копировании iGPU <-> dGPU на Optimus)
        let pool_buffers = if method == CaptureMethod::WgcMonitor {
            WGC_MONITOR_POOL_BUFFERS
        } else {
            WGC_WINDOW_POOL_BUFFERS
        };

        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &d3d_rt_device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            pool_buffers,
            size,
        )
        .map_err(|e| format!("WGC CreateFreeThreaded failed: {e}"))?;

        let session = pool
            .CreateCaptureSession(&item)
            .map_err(|e| format!("WGC CreateCaptureSession failed: {e}"))?;

        // Отключаем жёлтую системную рамку Windows 11, если ОС поддерживает API
        let _ = session.SetIsBorderRequired(false);
        session
            .StartCapture()
            .map_err(|e| format!("WGC StartCapture failed: {e}"))?;

        Ok(CaptureSource::Wgc {
            _item: item,
            pool,
            session,
            d3d_rt_device,
            last_size: size,
            method,
            pool_buffers,
            closed: false,
        })
    }

    fn try_duplicate_on_adapter(
        d3d_device: &ID3D11Device,
        adapter: &IDXGIAdapter,
        target_hmon: HMONITOR,
        allow_any_output: bool,
    ) -> Result<CaptureSource, String> {
        let mut chosen_output: Option<IDXGIOutput1> = None;
        let mut fallback_output: Option<IDXGIOutput1> = None;
        let mut idx = 0u32;
        while let Ok(output) = unsafe { adapter.EnumOutputs(idx) } {
            idx += 1;
            let Ok(out1) = output.cast::<IDXGIOutput1>() else {
                continue;
            };
            if fallback_output.is_none() {
                fallback_output = Some(out1.clone());
            }
            if let Ok(desc) = unsafe { output.GetDesc() } {
                if desc.Monitor == target_hmon {
                    chosen_output = Some(out1);
                    break;
                }
            }
        }

        let output1 = if allow_any_output {
            chosen_output.or(fallback_output)
        } else {
            chosen_output
        }
        .ok_or_else(|| "DXGI не нашёл монитор для Desktop Duplication".to_string())?;

        let duplication = unsafe { output1.DuplicateOutput(d3d_device) }
            .map_err(|e| format!("IDXGIOutput1::DuplicateOutput failed: {e}"))?;

        Ok(CaptureSource::Dxgi { duplication })
    }

    type DxgiFallbackResult = (CaptureSource, Option<(ID3D11Device, ID3D11DeviceContext)>);

    fn init_dxgi_duplication_fallback(
        d3d_device: &ID3D11Device,
        target_hmon: HMONITOR,
    ) -> Result<DxgiFallbackResult, String> {
        let mut last_err = "DXGI не нашёл монитор для Desktop Duplication".to_string();

        // 1. Сначала пробуем точный монитор на текущем D3D11-адаптере
        if let Ok(dxgi_dev) = d3d_device.cast::<IDXGIDevice>() {
            if let Ok(adapter) = unsafe { dxgi_dev.GetAdapter() } {
                match try_duplicate_on_adapter(d3d_device, &adapter, target_hmon, false) {
                    Ok(src) => return Ok((src, None)),
                    Err(e) => last_err = e,
                }
            }
        }

        // 2. На ноутбуках с гибридной графикой (Optimus: iGPU + dGPU) выход монитора
        // часто привязан к iGPU, а текущий D3D11-девайс — к dGPU (или наоборот).
        // Ищем среди всех DXGI-адаптеров владельца target_hmon и создаём D3D11-девайс на нём.
        if let Ok(factory) = unsafe { CreateDXGIFactory1::<IDXGIFactory1>() } {
            let mut adapter_idx = 0u32;
            let mut first_adapter_with_output: Option<IDXGIAdapter> = None;
            while let Ok(adapter1) = unsafe { factory.EnumAdapters1(adapter_idx) } {
                adapter_idx += 1;
                let Ok(adapter) = adapter1.cast::<IDXGIAdapter>() else {
                    continue;
                };

                let mut has_target = false;
                let mut has_any = false;
                let mut out_idx = 0u32;
                while let Ok(output) = unsafe { adapter.EnumOutputs(out_idx) } {
                    out_idx += 1;
                    has_any = true;
                    if let Ok(desc) = unsafe { output.GetDesc() } {
                        if desc.Monitor == target_hmon {
                            has_target = true;
                            break;
                        }
                    }
                }

                if has_any && first_adapter_with_output.is_none() {
                    first_adapter_with_output = Some(adapter.clone());
                }

                if has_target {
                    match create_d3d11_device_for_adapter(Some(&adapter)) {
                        Ok((new_dev, new_ctx)) => {
                            match try_duplicate_on_adapter(&new_dev, &adapter, target_hmon, false) {
                                Ok(src) => return Ok((src, Some((new_dev, new_ctx)))),
                                Err(e) => last_err = e,
                            }
                        }
                        Err(e) => last_err = e,
                    }
                }
            }

            if let Some(adapter) = first_adapter_with_output {
                if let Ok((new_dev, new_ctx)) = create_d3d11_device_for_adapter(Some(&adapter)) {
                    match try_duplicate_on_adapter(&new_dev, &adapter, target_hmon, true) {
                        Ok(src) => return Ok((src, Some((new_dev, new_ctx)))),
                        Err(e) => last_err = e,
                    }
                }
            }
        }

        // 3. Последний резерв: любой выход на исходном адаптере
        if let Ok(dxgi_dev) = d3d_device.cast::<IDXGIDevice>() {
            if let Ok(adapter) = unsafe { dxgi_dev.GetAdapter() } {
                match try_duplicate_on_adapter(d3d_device, &adapter, target_hmon, true) {
                    Ok(src) => return Ok((src, None)),
                    Err(e) => last_err = e,
                }
            }
        }

        Err(last_err)
    }

    struct H264Encoder {
        mft: IMFTransform,
        codec_api: Option<ICodecAPI>,
        event_gen: Option<IMFMediaEventGenerator>,
        is_async: bool,
        mft_provides_samples: bool,
        kind: EncoderKind,
        friendly_name: String,
        width: u32,
        height: u32,
        fps: u32,
        current_bitrate_kbps: u32,
        cached_sps: Vec<u8>,
        cached_pps: Vec<u8>,
    }

    impl H264Encoder {
        fn create(
            width: u32,
            height: u32,
            fps: u32,
            bitrate_kbps: u32,
            preference: &str,
            gpu_vendor_id: u32,
        ) -> Result<Self, String> {
            let pref = preference.trim().to_ascii_lowercase();
            let try_hardware = pref != "software";

            if try_hardware {
                let mut hw_list = enumerate_mft_activates(true);
                // Сортируем выбранный пользователем вендор наверх
                if matches!(pref.as_str(), "nvenc" | "amf" | "qsv") {
                    hw_list.sort_by_key(|(_, name)| {
                        let k = classify_encoder(name, gpu_vendor_id, true);
                        if k.as_str().eq_ignore_ascii_case(&pref) {
                            0u8
                        } else {
                            1u8
                        }
                    });
                }

                for (act, name) in hw_list {
                    let kind = classify_encoder(&name, gpu_vendor_id, true);
                    match Self::activate_and_configure(
                        &act,
                        kind,
                        name.clone(),
                        width,
                        height,
                        fps,
                        bitrate_kbps,
                    ) {
                        Ok(enc) => {
                            if matches!(pref.as_str(), "nvenc" | "amf" | "qsv")
                                && !enc.kind.as_str().eq_ignore_ascii_case(&pref)
                            {
                                crate::diagnostics::log_rust_event(
                                    "RUST-CAPTURE",
                                    "WARN",
                                    &format!(
                                        "Encoder fallback: preferred={} -> active={} ('{}') (reason=preferred_hw_unavailable prev_fps=0.0)",
                                        pref.to_ascii_uppercase(),
                                        enc.kind.as_str(),
                                        enc.friendly_name
                                    ),
                                );
                            }
                            return Ok(enc);
                        }
                        Err(err) => {
                            crate::diagnostics::log_rust_event(
                                "RUST-CAPTURE",
                                "WARN",
                                &format!(
                                    "Encoder fallback candidate: hardware H.264 '{}' failed (reason={err} prev_fps=0.0), trying next candidate",
                                    name
                                ),
                            );
                        }
                    }
                }

                crate::diagnostics::log_rust_event(
                    "RUST-CAPTURE",
                    "WARN",
                    &format!(
                        "Encoder fallback: {} -> Software H.264 MFT (reason=no_hw_encoder_available prev_fps=0.0)",
                        pref.to_ascii_uppercase()
                    ),
                );
            }

            let sw_list = enumerate_mft_activates(false);
            let mut last_err = "Нет доступных H.264 Media Foundation энкодеров".to_string();
            for (act, name) in sw_list {
                match Self::activate_and_configure(
                    &act,
                    EncoderKind::Software,
                    name.clone(),
                    width,
                    height,
                    fps,
                    bitrate_kbps,
                ) {
                    Ok(enc) => return Ok(enc),
                    Err(err) => {
                        last_err = format!("{name}: {err}");
                    }
                }
            }

            Err(format!("Не удалось запустить H.264 энкодер: {last_err}"))
        }

        fn activate_and_configure(
            activate: &IMFActivate,
            kind: EncoderKind,
            friendly_name: String,
            width: u32,
            height: u32,
            fps: u32,
            bitrate_kbps: u32,
        ) -> Result<Self, String> {
            let mft: IMFTransform = unsafe { activate.ActivateObject() }
                .map_err(|e| format!("ActivateObject failed: {e}"))?;

            let mut is_async = false;
            if let Ok(attrs) = unsafe { mft.GetAttributes() } {
                if unsafe { attrs.GetUINT32(&MF_TRANSFORM_ASYNC) }.unwrap_or(0) != 0 {
                    is_async = true;
                    unsafe {
                        attrs
                            .SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1)
                            .map_err(|e| format!("MF_TRANSFORM_ASYNC_UNLOCK failed: {e}"))?;
                    }
                }
                // Включаем режим минимальной задержки драйвера на уровне MFT до согласования медиатипов
                let _ = unsafe { attrs.SetUINT32(&MF_LOW_LATENCY, 1) };
            }

            let event_gen = if is_async {
                Some(
                    mft.cast::<IMFMediaEventGenerator>()
                        .map_err(|e| format!("Async MFT missing IMFMediaEventGenerator: {e}"))?,
                )
            } else {
                None
            };

            let codec_api = mft.cast::<ICodecAPI>().ok();

            // 1. Выходной формат: H.264 High Profile (CABAC + 8x8 transform, GTX 1060+), BT.709 Full Range (0–255)
            let out_type: IMFMediaType = unsafe { MFCreateMediaType() }
                .map_err(|e| format!("MFCreateMediaType(out) failed: {e}"))?;
            unsafe {
                out_type
                    .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                    .map_err(|e| format!("out major type: {e}"))?;
                out_type
                    .SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264)
                    .map_err(|e| format!("out subtype H264: {e}"))?;
                out_type
                    .SetUINT32(&MF_MT_AVG_BITRATE, bitrate_kbps.saturating_mul(1000))
                    .map_err(|e| format!("out bitrate: {e}"))?;
                out_type
                    .SetUINT32(&MF_MT_INTERLACE_MODE, 2) // MFVideoInterlace_Progressive
                    .map_err(|e| format!("out interlace: {e}"))?;
                out_type
                    .SetUINT64(&MF_MT_FRAME_SIZE, pack_u64(width, height))
                    .map_err(|e| format!("out frame size: {e}"))?;
                out_type
                    .SetUINT64(&MF_MT_FRAME_RATE, pack_u64(fps, 1))
                    .map_err(|e| format!("out frame rate: {e}"))?;
                out_type
                    .SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack_u64(1, 1))
                    .map_err(|e| format!("out PAR: {e}"))?;
                let _ = out_type.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709.0 as u32);
                let _ =
                    out_type.SetUINT32(&MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709.0 as u32);
                let _ = out_type.SetUINT32(&MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709.0 as u32);
                let _ =
                    out_type.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_0_255.0 as u32);
                let _ = out_type.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_High.0 as u32);

                if let Err(high_err) = mft.SetOutputType(0, &out_type, 0) {
                    // Безопасный фолбэк на Main Profile для старых/нестандартных MFT
                    let _ =
                        out_type.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Main.0 as u32);
                    mft.SetOutputType(0, &out_type, 0).map_err(|main_err| {
                        format!("SetOutputType(H264 High/Main) failed: {high_err} / {main_err}")
                    })?;
                }
            }

            // 2. Входной формат: NV12 BT.709 Full Range (0–255)
            let in_type: IMFMediaType = unsafe { MFCreateMediaType() }
                .map_err(|e| format!("MFCreateMediaType(in) failed: {e}"))?;
            unsafe {
                in_type
                    .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                    .map_err(|e| format!("in major type: {e}"))?;
                in_type
                    .SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)
                    .map_err(|e| format!("in subtype NV12: {e}"))?;
                in_type
                    .SetUINT32(&MF_MT_INTERLACE_MODE, 2)
                    .map_err(|e| format!("in interlace: {e}"))?;
                in_type
                    .SetUINT64(&MF_MT_FRAME_SIZE, pack_u64(width, height))
                    .map_err(|e| format!("in frame size: {e}"))?;
                in_type
                    .SetUINT64(&MF_MT_FRAME_RATE, pack_u64(fps, 1))
                    .map_err(|e| format!("in frame rate: {e}"))?;
                in_type
                    .SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack_u64(1, 1))
                    .map_err(|e| format!("in PAR: {e}"))?;
                let _ = in_type.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709.0 as u32);
                let _ = in_type.SetUINT32(&MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709.0 as u32);
                let _ = in_type.SetUINT32(&MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709.0 as u32);
                let _ =
                    in_type.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_0_255.0 as u32);

                if mft.SetInputType(0, &in_type, 0).is_err() {
                    // Фолбэк без опциональных цветовых атрибутов для строгих MFT
                    let plain_in: IMFMediaType = MFCreateMediaType()
                        .map_err(|e| format!("MFCreateMediaType(in fallback) failed: {e}"))?;
                    plain_in
                        .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                        .map_err(|e| format!("in fallback major type: {e}"))?;
                    plain_in
                        .SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)
                        .map_err(|e| format!("in fallback subtype NV12: {e}"))?;
                    plain_in
                        .SetUINT32(&MF_MT_INTERLACE_MODE, 2)
                        .map_err(|e| format!("in fallback interlace: {e}"))?;
                    plain_in
                        .SetUINT64(&MF_MT_FRAME_SIZE, pack_u64(width, height))
                        .map_err(|e| format!("in fallback frame size: {e}"))?;
                    plain_in
                        .SetUINT64(&MF_MT_FRAME_RATE, pack_u64(fps, 1))
                        .map_err(|e| format!("in fallback frame rate: {e}"))?;
                    plain_in
                        .SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack_u64(1, 1))
                        .map_err(|e| format!("in fallback PAR: {e}"))?;
                    mft.SetInputType(0, &plain_in, 0)
                        .map_err(|e| format!("SetInputType(NV12) failed: {e}"))?;
                }
            }

            // 3. Параметры ICodecAPI: CBR + жёсткий VBV (MaxBitRate == target, BufferSize = 0.5с) + Quality 90 + LowLatency + GOP=120 + CABAC + 0 B-кадров
            if let Some(ref api) = codec_api {
                unsafe {
                    let target_bps = bitrate_kbps.saturating_mul(1000);
                    let rc_mode = make_variant_u32(eAVEncCommonRateControlMode_CBR.0 as u32);
                    let _ = api.SetValue(&CODECAPI_AVEncCommonRateControlMode, &rc_mode);

                    let mean_br = make_variant_u32(target_bps);
                    let _ = api.SetValue(&CODECAPI_AVEncCommonMeanBitRate, &mean_br);

                    let max_br = make_variant_u32(target_bps);
                    let _ = api.SetValue(&CODECAPI_AVEncCommonMaxBitRate, &max_br);

                    let vbv_buf = make_variant_u32(target_bps / 2);
                    let _ = api.SetValue(&CODECAPI_AVEncCommonBufferSize, &vbv_buf);

                    let quality = make_variant_u32(NVENC_QUALITY_LEVEL);
                    let _ = api.SetValue(&CODECAPI_AVEncCommonQuality, &quality);

                    let low_lat = make_variant_bool(true);
                    let _ = api.SetValue(&CODECAPI_AVEncCommonLowLatency, &low_lat);

                    let low_lat_mode = make_variant_bool(true);
                    let _ = api.SetValue(&CODECAPI_AVLowLatencyMode, &low_lat_mode);

                    let gop_frames = if fps >= 60 {
                        120
                    } else {
                        fps.saturating_mul(2).max(30)
                    };
                    let gop = make_variant_u32(gop_frames);
                    let _ = api.SetValue(&CODECAPI_AVEncMPVGOPSize, &gop);

                    let b_frames = make_variant_u32(0);
                    let _ = api.SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &b_frames);

                    let cabac = make_variant_bool(true);
                    let _ = api.SetValue(&CODECAPI_AVEncH264CABACEnable, &cabac);
                }
            }

            let stream_info = unsafe { mft.GetOutputStreamInfo(0) }
                .map_err(|e| format!("GetOutputStreamInfo failed: {e}"))?;
            let mft_provides_samples =
                (stream_info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32)) != 0;

            unsafe {
                mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)
                    .map_err(|e| format!("MFT BEGIN_STREAMING failed: {e}"))?;
                mft.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)
                    .map_err(|e| format!("MFT START_OF_STREAM failed: {e}"))?;
            }

            Ok(Self {
                mft,
                codec_api,
                event_gen,
                is_async,
                mft_provides_samples,
                kind,
                friendly_name,
                width,
                height,
                fps,
                current_bitrate_kbps: bitrate_kbps,
                cached_sps: Vec::new(),
                cached_pps: Vec::new(),
            })
        }

        fn set_bitrate_kbps(&mut self, bitrate_kbps: u32) {
            if self.current_bitrate_kbps == bitrate_kbps {
                return;
            }
            self.current_bitrate_kbps = bitrate_kbps;
            if let Some(ref api) = self.codec_api {
                unsafe {
                    let target_bps = bitrate_kbps.saturating_mul(1000);
                    let mean_br = make_variant_u32(target_bps);
                    let _ = api.SetValue(&CODECAPI_AVEncCommonMeanBitRate, &mean_br);
                    let max_br = make_variant_u32(target_bps);
                    let _ = api.SetValue(&CODECAPI_AVEncCommonMaxBitRate, &max_br);
                    let vbv_buf = make_variant_u32(target_bps / 2);
                    let _ = api.SetValue(&CODECAPI_AVEncCommonBufferSize, &vbv_buf);
                }
            }
        }

        fn request_keyframe(&self) {
            if let Some(ref api) = self.codec_api {
                unsafe {
                    let val = make_variant_u32(1);
                    let _ = api.SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &val);
                }
            }
        }

        fn build_input_sample(&self, nv12: &[u8], sample_time_100ns: i64) -> Result<IMFSample, String> {
            unsafe {
                let sample = MFCreateSample().map_err(|e| format!("MFCreateSample: {e}"))?;
                let buffer: IMFMediaBuffer = MFCreateMemoryBuffer(nv12.len() as u32)
                    .map_err(|e| format!("MFCreateMemoryBuffer: {e}"))?;
                let mut ptr_buf: *mut u8 = ptr::null_mut();
                buffer
                    .Lock(&mut ptr_buf, None, None)
                    .map_err(|e| format!("Buffer Lock: {e}"))?;
                if !ptr_buf.is_null() {
                    ptr::copy_nonoverlapping(nv12.as_ptr(), ptr_buf, nv12.len());
                }
                let _ = buffer.Unlock();
                buffer
                    .SetCurrentLength(nv12.len() as u32)
                    .map_err(|e| format!("SetCurrentLength: {e}"))?;
                sample
                    .AddBuffer(&buffer)
                    .map_err(|e| format!("AddBuffer: {e}"))?;
                sample
                    .SetSampleTime(sample_time_100ns)
                    .map_err(|e| format!("SetSampleTime: {e}"))?;
                let dur = 10_000_000i64 / (self.fps.max(1) as i64);
                sample
                    .SetSampleDuration(dur)
                    .map_err(|e| format!("SetSampleDuration: {e}"))?;
                Ok(sample)
            }
        }

        fn encode_frame(
            &mut self,
            nv12: &[u8],
            sample_time_100ns: i64,
            force_keyframe: bool,
        ) -> Result<Vec<(Vec<u8>, bool)>, String> {
            if force_keyframe {
                self.request_keyframe();
            }

            let input_sample = self.build_input_sample(nv12, sample_time_100ns)?;
            let mut outputs: Vec<(Vec<u8>, bool)> = Vec::with_capacity(1);

            if self.is_async {
                let Some(ev_gen) = self.event_gen.clone() else {
                    return Err("Missing async MFT event generator".to_string());
                };
                let mut fed = false;
                let deadline = Instant::now() + Duration::from_millis(25);
                while Instant::now() < deadline {
                    let ev = match unsafe {
                        ev_gen.GetEvent(
                            windows::Win32::Media::MediaFoundation::MF_EVENT_FLAG_NO_WAIT,
                        )
                    } {
                        Ok(e) => e,
                        Err(_) => {
                            if fed {
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(1));
                            continue;
                        }
                    };
                    let ev_type = unsafe { ev.GetType() }.unwrap_or(0);
                    if ev_type == METransformNeedInput.0 as u32 && !fed {
                        unsafe {
                            self.mft
                                .ProcessInput(0, &input_sample, 0)
                                .map_err(|e| format!("Async MFT ProcessInput failed: {e}"))?;
                        }
                        fed = true;
                    } else if ev_type == METransformHaveOutput.0 as u32 {
                        if let Some(pkt) = self.pull_single_output()? {
                            outputs.push(pkt);
                        }
                        if fed {
                            break;
                        }
                    }
                }
            } else {
                unsafe {
                    if let Err(e) = self.mft.ProcessInput(0, &input_sample, 0) {
                        // Если буфер энкодера заполнен — сначала забираем готовый кадр и повторяем
                        if let Some(pkt) = self.pull_single_output()? {
                            outputs.push(pkt);
                        }
                        self.mft
                            .ProcessInput(0, &input_sample, 0)
                            .map_err(|e2| format!("Sync MFT ProcessInput failed: {e} / {e2}"))?;
                    }
                }

                for _ in 0..4 {
                    match self.pull_single_output() {
                        Ok(Some(pkt)) => outputs.push(pkt),
                        Ok(None) => break,
                        Err(e) => return Err(e),
                    }
                }
            }

            Ok(outputs)
        }

        fn pull_single_output(&mut self) -> Result<Option<(Vec<u8>, bool)>, String> {
            let alloc_sample = if self.mft_provides_samples {
                None
            } else {
                unsafe {
                    let s = MFCreateSample().map_err(|e| format!("Out MFCreateSample: {e}"))?;
                    let buf_len = (self.width * self.height).max(262_144);
                    let b = MFCreateMemoryBuffer(buf_len)
                        .map_err(|e| format!("Out MFCreateMemoryBuffer: {e}"))?;
                    s.AddBuffer(&b).map_err(|e| format!("Out AddBuffer: {e}"))?;
                    Some(s)
                }
            };

            let mut out_buf = [MFT_OUTPUT_DATA_BUFFER {
                dwStreamID: 0,
                pSample: ManuallyDrop::new(alloc_sample),
                dwStatus: 0,
                pEvents: ManuallyDrop::new(None),
            }];
            let mut status = 0u32;

            let hr = unsafe { self.mft.ProcessOutput(0, &mut out_buf, &mut status) };

            let sample_opt = unsafe { ManuallyDrop::take(&mut out_buf[0].pSample) };
            let _events_opt = unsafe { ManuallyDrop::take(&mut out_buf[0].pEvents) };

            match hr {
                Ok(()) => {}
                Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(None),
                Err(e) if e.code() == MF_E_TRANSFORM_STREAM_CHANGE => {
                    if let Ok(next_type) = unsafe { self.mft.GetOutputAvailableType(0, 0) } {
                        let _ = unsafe { self.mft.SetOutputType(0, &next_type, 0) };
                    }
                    return Ok(None);
                }
                Err(e) => return Err(format!("MFT ProcessOutput failed: {e}")),
            }

            let Some(sample) = sample_opt else {
                return Ok(None);
            };

            let clean_point = unsafe { sample.GetUINT32(&MFSampleExtension_CleanPoint) }.unwrap_or(0)
                != 0;
            let buffer = unsafe { sample.ConvertToContiguousBuffer() }
                .map_err(|e| format!("ConvertToContiguousBuffer failed: {e}"))?;

            let mut data_ptr: *mut u8 = ptr::null_mut();
            let mut cur_len = 0u32;
            unsafe {
                buffer
                    .Lock(&mut data_ptr, None, Some(&mut cur_len))
                    .map_err(|e| format!("Out buffer Lock: {e}"))?;
            }
            let raw_bytes = if !data_ptr.is_null() && cur_len > 0 {
                unsafe { std::slice::from_raw_parts(data_ptr, cur_len as usize) }.to_vec()
            } else {
                Vec::new()
            };
            unsafe {
                let _ = buffer.Unlock();
            }

            if raw_bytes.is_empty() {
                return Ok(None);
            }

            let (normalized, is_keyframe) = self.normalize_annex_b(raw_bytes, clean_point);
            Ok(Some((normalized, is_keyframe)))
        }

        fn normalize_annex_b(&mut self, data: Vec<u8>, clean_point: bool) -> (Vec<u8>, bool) {
            let mut has_sps = false;
            let mut has_pps = false;
            let mut has_idr = false;

            for_each_annex_b_nalu(&data, |nalu| {
                if nalu.is_empty() {
                    return;
                }
                let nal_type = nalu[0] & 0x1F;
                match nal_type {
                    7 => {
                        has_sps = true;
                        self.cached_sps.clear();
                        self.cached_sps.extend_from_slice(&[0, 0, 0, 1]);
                        self.cached_sps.extend_from_slice(nalu);
                    }
                    8 => {
                        has_pps = true;
                        self.cached_pps.clear();
                        self.cached_pps.extend_from_slice(&[0, 0, 0, 1]);
                        self.cached_pps.extend_from_slice(nalu);
                    }
                    5 => {
                        has_idr = true;
                    }
                    _ => {}
                }
            });

            let is_keyframe = clean_point || has_idr;
            if is_keyframe
                && (!has_sps || !has_pps)
                && !self.cached_sps.is_empty()
                && !self.cached_pps.is_empty()
            {
                let mut combined =
                    Vec::with_capacity(self.cached_sps.len() + self.cached_pps.len() + data.len());
                if !has_sps {
                    combined.extend_from_slice(&self.cached_sps);
                }
                if !has_pps {
                    combined.extend_from_slice(&self.cached_pps);
                }
                combined.extend_from_slice(&data);
                return (combined, true);
            }

            (data, is_keyframe)
        }
    }

    impl Drop for H264Encoder {
        fn drop(&mut self) {
            unsafe {
                let _ = self.mft.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            }
        }
    }

    fn for_each_annex_b_nalu(data: &[u8], mut on_nalu: impl FnMut(&[u8])) {
        let len = data.len();
        let mut i = 0usize;
        let mut payload_start: Option<usize> = None;

        while i + 2 < len {
            let sc_len = if data[i] == 0 && data[i + 1] == 0 {
                if data[i + 2] == 1 {
                    3
                } else if i + 3 < len && data[i + 2] == 0 && data[i + 3] == 1 {
                    4
                } else {
                    0
                }
            } else {
                0
            };

            if sc_len > 0 {
                if let Some(start) = payload_start {
                    if start < i {
                        on_nalu(&data[start..i]);
                    }
                }
                i += sc_len;
                payload_start = Some(i);
            } else {
                i += 1;
            }
        }

        if let Some(start) = payload_start {
            if start < len {
                on_nalu(&data[start..len]);
            }
        }
    }

    /// Аппаратный конвертер и масштабировщик BGRA -> NV12 на базе D3D11 VideoProcessor
    /// с явным стандартом BT.709 и полным диапазоном яркости Full Range (0–255).
    struct GpuNv12Converter {
        src_w: u32,
        src_h: u32,
        dst_w: u32,
        dst_h: u32,
        video_ctx: ID3D11VideoContext,
        processor: ID3D11VideoProcessor,
        gpu_bgra_in: ID3D11Texture2D,
        input_view: ID3D11VideoProcessorInputView,
        gpu_nv12_out: ID3D11Texture2D,
        output_view: ID3D11VideoProcessorOutputView,
        nv12_staging: ID3D11Texture2D,
    }

    impl GpuNv12Converter {
        fn new(
            d3d_device: &ID3D11Device,
            d3d_ctx: &ID3D11DeviceContext,
            src_size: (u32, u32),
            dst_size: (u32, u32),
            fps: u32,
        ) -> Result<Self, String> {
            let (src_w, src_h) = src_size;
            let (dst_w, dst_h) = dst_size;
            if src_w == 0 || src_h == 0 || dst_w < 2 || dst_h < 2 {
                return Err("Invalid dimensions for D3D11 VideoProcessor".to_string());
            }

            let video_device: ID3D11VideoDevice = d3d_device
                .cast()
                .map_err(|e| format!("ID3D11VideoDevice unavailable: {e}"))?;
            let video_ctx: ID3D11VideoContext = d3d_ctx
                .cast()
                .map_err(|e| format!("ID3D11VideoContext unavailable: {e}"))?;

            let content_desc = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
                InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                InputFrameRate: DXGI_RATIONAL {
                    Numerator: fps.max(1),
                    Denominator: 1,
                },
                InputWidth: src_w,
                InputHeight: src_h,
                OutputFrameRate: DXGI_RATIONAL {
                    Numerator: fps.max(1),
                    Denominator: 1,
                },
                OutputWidth: dst_w,
                OutputHeight: dst_h,
                Usage: D3D11_VIDEO_USAGE_PLAYBACK_NORMAL,
            };

            let vp_enum = unsafe { video_device.CreateVideoProcessorEnumerator(&content_desc) }
                .map_err(|e| format!("CreateVideoProcessorEnumerator failed: {e}"))?;
            let processor = unsafe { video_device.CreateVideoProcessor(&vp_enum, 0) }
                .map_err(|e| format!("CreateVideoProcessor failed: {e}"))?;

            // Явно задаём BT.709 (YCbCr_Matrix=1) + Full Range 0–255 (RGB_Range=0, Nominal_Range=2)
            let bt709_full_cs = D3D11_VIDEO_PROCESSOR_COLOR_SPACE {
                _bitfield: (1u32 << 2)
                    | ((D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_0_255.0 as u32) << 4),
            };
            let src_rect = RECT {
                left: 0,
                top: 0,
                right: src_w as i32,
                bottom: src_h as i32,
            };
            let dst_rect = RECT {
                left: 0,
                top: 0,
                right: dst_w as i32,
                bottom: dst_h as i32,
            };

            unsafe {
                video_ctx.VideoProcessorSetStreamAutoProcessingMode(&processor, 0, false);
                video_ctx.VideoProcessorSetStreamSourceRect(&processor, 0, true, Some(&src_rect));
                video_ctx.VideoProcessorSetStreamDestRect(&processor, 0, true, Some(&dst_rect));
                video_ctx.VideoProcessorSetOutputTargetRect(&processor, true, Some(&dst_rect));
                video_ctx.VideoProcessorSetStreamColorSpace(&processor, 0, &bt709_full_cs);
                video_ctx.VideoProcessorSetOutputColorSpace(&processor, &bt709_full_cs);
            }

            // Для D3D11.1+ дополнительно задаём точные DXGI_COLOR_SPACE_TYPE (BT.709 Full Range)
            if let Ok(video_ctx1) = d3d_ctx.cast::<ID3D11VideoContext1>() {
                unsafe {
                    video_ctx1.VideoProcessorSetStreamColorSpace1(
                        &processor,
                        0,
                        DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                    );
                    video_ctx1.VideoProcessorSetOutputColorSpace1(
                        &processor,
                        DXGI_COLOR_SPACE_YCBCR_FULL_G22_LEFT_P709,
                    );
                }
            }

            let in_desc = D3D11_TEXTURE2D_DESC {
                Width: src_w,
                Height: src_h,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
                CPUAccessFlags: 0,
                MiscFlags: 0,
            };
            let mut in_tex_opt: Option<ID3D11Texture2D> = None;
            unsafe { d3d_device.CreateTexture2D(&in_desc, None, Some(&mut in_tex_opt)) }
                .map_err(|e| format!("VP input BGRA texture failed: {e}"))?;
            let gpu_bgra_in =
                in_tex_opt.ok_or_else(|| "VP input BGRA texture returned null".to_string())?;
            let in_res: ID3D11Resource = gpu_bgra_in
                .cast()
                .map_err(|e| format!("VP input ID3D11Resource cast failed: {e}"))?;
            let in_view_desc = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
                FourCC: 0,
                ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
                Anonymous: D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0 {
                    Texture2D: D3D11_TEX2D_VPIV {
                        MipSlice: 0,
                        ArraySlice: 0,
                    },
                },
            };
            let mut in_view_opt: Option<ID3D11VideoProcessorInputView> = None;
            unsafe {
                video_device.CreateVideoProcessorInputView(
                    &in_res,
                    &vp_enum,
                    &in_view_desc,
                    Some(&mut in_view_opt),
                )
            }
            .map_err(|e| format!("CreateVideoProcessorInputView failed: {e}"))?;
            let input_view =
                in_view_opt.ok_or_else(|| "VP input view returned null".to_string())?;

            let out_desc = D3D11_TEXTURE2D_DESC {
                Width: dst_w,
                Height: dst_h,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_NV12,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
                CPUAccessFlags: 0,
                MiscFlags: 0,
            };
            let mut out_tex_opt: Option<ID3D11Texture2D> = None;
            unsafe { d3d_device.CreateTexture2D(&out_desc, None, Some(&mut out_tex_opt)) }
                .map_err(|e| format!("VP output NV12 texture failed: {e}"))?;
            let gpu_nv12_out =
                out_tex_opt.ok_or_else(|| "VP output NV12 texture returned null".to_string())?;
            let out_res: ID3D11Resource = gpu_nv12_out
                .cast()
                .map_err(|e| format!("VP output ID3D11Resource cast failed: {e}"))?;
            let out_view_desc = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                Anonymous: D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0 {
                    Texture2D: D3D11_TEX2D_VPOV { MipSlice: 0 },
                },
            };
            let mut out_view_opt: Option<ID3D11VideoProcessorOutputView> = None;
            unsafe {
                video_device.CreateVideoProcessorOutputView(
                    &out_res,
                    &vp_enum,
                    &out_view_desc,
                    Some(&mut out_view_opt),
                )
            }
            .map_err(|e| format!("CreateVideoProcessorOutputView failed: {e}"))?;
            let output_view =
                out_view_opt.ok_or_else(|| "VP output view returned null".to_string())?;

            let st_desc = D3D11_TEXTURE2D_DESC {
                Width: dst_w,
                Height: dst_h,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_NV12,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_STAGING,
                BindFlags: 0,
                CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                MiscFlags: 0,
            };
            let mut st_tex_opt: Option<ID3D11Texture2D> = None;
            unsafe { d3d_device.CreateTexture2D(&st_desc, None, Some(&mut st_tex_opt)) }
                .map_err(|e| format!("VP NV12 staging texture failed: {e}"))?;
            let nv12_staging =
                st_tex_opt.ok_or_else(|| "VP NV12 staging texture returned null".to_string())?;

            Ok(Self {
                src_w,
                src_h,
                dst_w,
                dst_h,
                video_ctx,
                processor,
                gpu_bgra_in,
                input_view,
                gpu_nv12_out,
                output_view,
                nv12_staging,
            })
        }

        fn matches(&self, src_w: u32, src_h: u32, dst_w: u32, dst_h: u32) -> bool {
            self.src_w == src_w
                && self.src_h == src_h
                && self.dst_w == dst_w
                && self.dst_h == dst_h
        }

        fn copy_source_texture(&self, d3d_ctx: &ID3D11DeviceContext, src_gpu_tex: &ID3D11Texture2D) {
            unsafe {
                d3d_ctx.CopyResource(&self.gpu_bgra_in, src_gpu_tex);
            }
        }

        fn process_to_nv12(
            &self,
            d3d_ctx: &ID3D11DeviceContext,
            nv12_out: &mut Vec<u8>,
        ) -> Result<(), String> {
            let mut streams = [D3D11_VIDEO_PROCESSOR_STREAM {
                Enable: TRUE,
                OutputIndex: 0,
                InputFrameOrField: 0,
                PastFrames: 0,
                FutureFrames: 0,
                ppPastSurfaces: ptr::null_mut(),
                pInputSurface: ManuallyDrop::new(Some(self.input_view.clone())),
                ppFutureSurfaces: ptr::null_mut(),
                ppPastSurfacesRight: ptr::null_mut(),
                pInputSurfaceRight: ManuallyDrop::new(None),
                ppFutureSurfacesRight: ptr::null_mut(),
            }];

            let blt_res = unsafe {
                self.video_ctx
                    .VideoProcessorBlt(&self.processor, &self.output_view, 0, &streams)
            };
            // Освобождаем COM-ссылку входного view, чтобы исключить утечку на каждом кадре
            let _ = unsafe { ManuallyDrop::take(&mut streams[0].pInputSurface) };
            let _ = unsafe { ManuallyDrop::take(&mut streams[0].pInputSurfaceRight) };
            blt_res.map_err(|e| format!("VideoProcessorBlt failed: {e}"))?;

            unsafe {
                d3d_ctx.CopyResource(&self.nv12_staging, &self.gpu_nv12_out);
            }

            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            unsafe {
                d3d_ctx.Map(&self.nv12_staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
            }
            .map_err(|e| format!("NV12 staging Map failed: {e}"))?;

            if mapped.pData.is_null() {
                unsafe { d3d_ctx.Unmap(&self.nv12_staging, 0) };
                return Err("NV12 staging Map returned null pointer".to_string());
            }

            let dst_w = self.dst_w as usize;
            let dst_h = self.dst_h as usize;
            let pitch = mapped.RowPitch as usize;
            if pitch < dst_w {
                unsafe { d3d_ctx.Unmap(&self.nv12_staging, 0) };
                return Err(format!("NV12 staging RowPitch ({pitch}) < width ({dst_w})"));
            }

            let uv_rows = dst_h / 2;
            let total_rows = dst_h + uv_rows;
            let total_mapped_bytes = pitch * total_rows;
            let src_bytes = unsafe {
                std::slice::from_raw_parts(mapped.pData as *const u8, total_mapped_bytes)
            };

            let y_size = dst_w * dst_h;
            let uv_size = dst_w * uv_rows;
            nv12_out.resize(y_size + uv_size, 128);
            let (y_plane, uv_plane) = nv12_out.split_at_mut(y_size);

            for row in 0..dst_h {
                let src_start = row * pitch;
                let dst_start = row * dst_w;
                y_plane[dst_start..dst_start + dst_w]
                    .copy_from_slice(&src_bytes[src_start..src_start + dst_w]);
            }
            for uv_row in 0..uv_rows {
                let src_start = (dst_h + uv_row) * pitch;
                let dst_start = uv_row * dst_w;
                uv_plane[dst_start..dst_start + dst_w]
                    .copy_from_slice(&src_bytes[src_start..src_start + dst_w]);
            }

            unsafe { d3d_ctx.Unmap(&self.nv12_staging, 0) };
            Ok(())
        }
    }

    /// Высокоточное ожидание дедлайна (грубый sleep + точное доведение <= 1.5 мс)
    /// для удержания равномерного шага 16.67 мс (60 FPS) без слипания кадров.
    fn sleep_until_precise(deadline: Instant, stop_flag: &AtomicBool) {
        while !stop_flag.load(Ordering::Acquire) {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let remaining = deadline.saturating_duration_since(now);
            if remaining > HIGH_PRECISION_SPIN_THRESHOLD {
                std::thread::sleep(remaining.saturating_sub(HIGH_PRECISION_SPIN_THRESHOLD));
            } else if remaining > Duration::from_micros(300) {
                std::thread::yield_now();
            } else {
                std::hint::spin_loop();
            }
        }
    }

    /// Резервная CPU-конвертация BGRA -> NV12 с масштабированием (BT.709 Full Range 0–255).
    fn convert_bgra_to_nv12_scaled(
        src: &[u8],
        src_w: usize,
        src_h: usize,
        src_pitch: usize,
        dst_w: usize,
        dst_h: usize,
        nv12_out: &mut Vec<u8>,
    ) {
        let y_size = dst_w * dst_h;
        let uv_size = y_size / 2;
        nv12_out.resize(y_size + uv_size, 128);
        let (y_plane, uv_plane) = nv12_out.split_at_mut(y_size);

        if src_w == 0 || src_h == 0 || dst_w == 0 || dst_h == 0 {
            return;
        }

        let x_step = ((src_w as u64) << 16) / (dst_w as u64);
        let y_step = ((src_h as u64) << 16) / (dst_h as u64);

        for dy in 0..dst_h {
            let sy = (((dy as u64) * y_step) >> 16) as usize;
            let sy_clamped = sy.min(src_h - 1);
            let row_offset = sy_clamped * src_pitch;
            let y_row = &mut y_plane[dy * dst_w..(dy + 1) * dst_w];

            let write_uv = (dy & 1) == 0;
            let uv_row_start = (dy / 2) * dst_w;
            let sy_next = ((((dy + 1).min(dst_h - 1) as u64) * y_step) >> 16) as usize;
            let row_offset_next = sy_next.min(src_h - 1) * src_pitch;

            for (dx, y_slot) in y_row.iter_mut().enumerate().take(dst_w) {
                let sx = (((dx as u64) * x_step) >> 16) as usize;
                let sx_clamped = sx.min(src_w - 1);
                let px = row_offset + sx_clamped * 4;
                if px + 3 >= src.len() {
                    continue;
                }
                let b = src[px] as i32;
                let g = src[px + 1] as i32;
                let r = src[px + 2] as i32;

                // BT.709 Full Range (0–255): Y = 0.2126*R + 0.7152*G + 0.0722*B
                let y = ((54 * r + 183 * g + 19 * b + 128) >> 8).clamp(0, 255) as u8;
                *y_slot = y;

                if write_uv && (dx & 1) == 0 {
                    // Усреднение 2x2 блока для чёткой цветности на мелком тексте
                    let sx_right = ((((dx + 1).min(dst_w - 1) as u64) * x_step) >> 16) as usize;
                    let sx_r_clamped = sx_right.min(src_w - 1);
                    let px_tr = row_offset + sx_r_clamped * 4;
                    let px_bl = row_offset_next + sx_clamped * 4;
                    let px_br = row_offset_next + sx_r_clamped * 4;

                    let (avg_r, avg_g, avg_b) =
                        if px_tr + 3 < src.len() && px_bl + 3 < src.len() && px_br + 3 < src.len()
                        {
                            let rr = r
                                + (src[px_tr + 2] as i32)
                                + (src[px_bl + 2] as i32)
                                + (src[px_br + 2] as i32);
                            let gg = g
                                + (src[px_tr + 1] as i32)
                                + (src[px_bl + 1] as i32)
                                + (src[px_br + 1] as i32);
                            let bb = b
                                + (src[px_tr] as i32)
                                + (src[px_bl] as i32)
                                + (src[px_br] as i32);
                            ((rr + 2) >> 2, (gg + 2) >> 2, (bb + 2) >> 2)
                        } else {
                            (r, g, b)
                        };

                    // BT.709 Full Range (0–255) U/V
                    let u = (((-29 * avg_r - 99 * avg_g + 128 * avg_b + 128) >> 8) + 128)
                        .clamp(0, 255) as u8;
                    let v = (((128 * avg_r - 116 * avg_g - 12 * avg_b + 128) >> 8) + 128)
                        .clamp(0, 255) as u8;
                    let uv_idx = uv_row_start + dx;
                    if uv_idx + 1 < uv_plane.len() {
                        uv_plane[uv_idx] = u;
                        uv_plane[uv_idx + 1] = v;
                    }
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn build_binary_frame_packet(
        payload: &[u8],
        is_keyframe: bool,
        encoder: EncoderKind,
        method: CaptureMethod,
        frame_id: u32,
        timestamp_ms: u32,
        width: u16,
        height: u16,
        actual_fps_x10: u16,
        bitrate_kbps: u16,
        dropped_frames: u32,
    ) -> Vec<u8> {
        let mut pkt = Vec::with_capacity(PACKET_HEADER_LEN + payload.len());
        pkt.extend_from_slice(&PACKET_MAGIC);
        pkt.push(PACKET_VERSION);
        pkt.push(if is_keyframe { 1 } else { 0 });
        pkt.push(encoder.id_byte());
        pkt.push(method.id_byte());
        pkt.extend_from_slice(&frame_id.to_le_bytes());
        pkt.extend_from_slice(&timestamp_ms.to_le_bytes());
        pkt.extend_from_slice(&width.to_le_bytes());
        pkt.extend_from_slice(&height.to_le_bytes());
        pkt.extend_from_slice(&actual_fps_x10.to_le_bytes());
        pkt.extend_from_slice(&bitrate_kbps.to_le_bytes());
        pkt.extend_from_slice(&dropped_frames.to_le_bytes());
        pkt.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        pkt.extend_from_slice(payload);
        pkt
    }

    pub fn stop() -> bool {
        STREAM_SESSION_GEN.fetch_add(1, Ordering::AcqRel);
        let existing = stream_lock().lock().ok().and_then(|mut g| g.take());
        if let Some(mut session) = existing {
            session.control.stop_flag.store(true, Ordering::Release);
            if let Some(handle) = session.join.take() {
                let _ = handle.join();
            }
            return true;
        }
        false
    }

    pub fn force_keyframe() -> bool {
        if let Ok(guard) = stream_lock().lock() {
            if let Some(ref session) = *guard {
                let ctrl = &session.control;
                ctrl.force_keyframe.store(true, Ordering::Release);

                // Логируем запрос IDR в [RUST-CAPTURE] с 5-секундной дедупликацией
                let now_ms = ctrl.started_at.elapsed().as_millis().min((u32::MAX - 1) as u128)
                    as u32;
                let last_ms = ctrl.last_kf_log_ms.load(Ordering::Acquire);
                let should_log = last_ms == NEVER_LOGGED_MS
                    || now_ms.saturating_sub(last_ms) >= KEYFRAME_LOG_THROTTLE_MS;
                if should_log
                    && ctrl
                        .last_kf_log_ms
                        .compare_exchange(last_ms, now_ms, Ordering::AcqRel, Ordering::Relaxed)
                        .is_ok()
                {
                    let suppressed = ctrl.suppressed_kf_requests.swap(0, Ordering::AcqRel);
                    let msg = if suppressed > 0 {
                        format!(
                            "IDR keyframe requested by peer/backpressure (suppressed_5s={suppressed})"
                        )
                    } else {
                        "IDR keyframe requested by peer/backpressure".to_string()
                    };
                    crate::diagnostics::log_rust_event("RUST-CAPTURE", "INFO", &msg);
                } else {
                    ctrl.suppressed_kf_requests.fetch_add(1, Ordering::Relaxed);
                }
                return true;
            }
        }
        false
    }

    pub fn update_network_feedback(fb: NetworkFeedbackPayload) -> u32 {
        let Ok(mut guard) = stream_lock().lock() else {
            return 0;
        };
        let Some(ref mut session) = *guard else {
            return 0;
        };

        let raw_rtt_ms = if fb.rtt_ms.is_finite() && fb.rtt_ms >= 0.0 {
            fb.rtt_ms
        } else {
            0.0
        };
        let has_prior_rtt = session.abr_ema_rtt_ms.is_some();
        let ema_rtt_ms = match session.abr_ema_rtt_ms {
            Some(prev) => prev * (1.0 - ABR_RTT_EMA_ALPHA) + raw_rtt_ms * ABR_RTT_EMA_ALPHA,
            None => raw_rtt_ms,
        };
        session.abr_ema_rtt_ms = Some(ema_rtt_ms);

        let ctrl = &session.control;
        let now_ms = ctrl.started_at.elapsed().as_millis().min((u32::MAX - 1) as u128) as u32;
        let last_ms = ctrl.last_abr_adjust_ms.load(Ordering::Acquire);
        let viewer_count = fb.viewer_count.max(1);
        ctrl.is_relay.store(fb.is_relay, Ordering::Release);
        ctrl.viewer_count.store(viewer_count, Ordering::Release);

        let user_max = ctrl.user_max_bitrate_kbps.load(Ordering::Acquire);
        let floor = compute_bitrate_floor_kbps(fb.is_relay);
        let ceiling = compute_bitrate_ceiling_kbps(user_max, fb.is_relay, viewer_count);

        let current = ctrl.target_bitrate_kbps.load(Ordering::Acquire);
        let rtt_congested = has_prior_rtt && ema_rtt_ms >= ABR_RTT_CONGESTED_MS;
        let severe_congestion = fb.buffered_bytes > ABR_BUFFERED_SEVERE_BYTES
            || fb.packet_loss_pct >= 5.0;
        let congested = severe_congestion
            || fb.packet_loss_pct >= 2.0
            || fb.buffered_bytes > ABR_BUFFERED_CONGESTED_BYTES
            || rtt_congested;
        if congested {
            ctrl.last_backpressure_ms.store(now_ms, Ordering::Release);
        }

        let healthy = fb.packet_loss_pct < 0.5
            && fb.buffered_bytes < ABR_BUFFERED_HEALTHY_BYTES
            && ema_rtt_ms < ABR_RTT_HEALTHY_MS;
        let last_bp_ms = ctrl.last_backpressure_ms.load(Ordering::Acquire);
        let post_backpressure_ready = last_bp_ms == NEVER_LOGGED_MS
            || now_ms.saturating_sub(last_bp_ms) >= ABR_POST_BACKPRESSURE_RAISE_INTERVAL_MS;

        let next = if current > ceiling {
            ctrl.last_abr_adjust_ms.store(now_ms, Ordering::Release);
            if congested {
                let factor = if severe_congestion { 0.75 } else { 0.85 };
                (((ceiling as f64) * factor).round() as u32).clamp(floor, ceiling)
            } else {
                ceiling
            }
        } else if congested && now_ms.saturating_sub(last_ms) >= ABR_STEP_DOWN_INTERVAL_MS {
            let factor = if severe_congestion { 0.72 } else { 0.78 };
            let reduced = ((current as f64) * factor).round() as u32;
            ctrl.last_abr_adjust_ms.store(now_ms, Ordering::Release);
            reduced.clamp(floor, ceiling)
        } else if healthy
            && current < ceiling
            && now_ms.saturating_sub(last_ms) >= ABR_RAISE_INTERVAL_MS
            && post_backpressure_ready
        {
            let raised = ((current as f64) * 1.08).round() as u32;
            ctrl.last_abr_adjust_ms.store(now_ms, Ordering::Release);
            raised.clamp(floor, ceiling)
        } else {
            current
        };

        if next != current {
            ctrl.target_bitrate_kbps.store(next, Ordering::Release);

            let prev_logged = ctrl
                .last_logged_abr_bitrate_kbps
                .load(Ordering::Acquire)
                .max(1);
            let step_ratio = (next.abs_diff(current) as f64) / (current.max(1) as f64);
            let cumul_ratio = (next.abs_diff(prev_logged) as f64) / (prev_logged as f64);
            let hit_lower = next == floor && current > floor;
            let hit_upper = next == ceiling && current < ceiling;

            if next != prev_logged
                && (step_ratio > 0.15 || cumul_ratio > 0.15 || hit_lower || hit_upper)
            {
                ctrl.last_logged_abr_bitrate_kbps
                    .store(next, Ordering::Release);
                let level = if next < ABR_LOW_BITRATE_WARN_KBPS {
                    "WARN"
                } else {
                    "INFO"
                };
                crate::diagnostics::log_rust_event(
                    "RUST-CAPTURE",
                    level,
                    &format!(
                        "ABR bitrate adjusted: {}kbps -> {}kbps (rtt={:.0}ms ema_rtt={:.0}ms loss={:.1}% buffered={}B relay={} viewers={})",
                        prev_logged,
                        next,
                        raw_rtt_ms,
                        ema_rtt_ms,
                        fb.packet_loss_pct.max(0.0),
                        fb.buffered_bytes,
                        fb.is_relay,
                        viewer_count
                    ),
                );
            }
        }
        next
    }

    pub fn update_stream_config(bitrate_kbps: Option<u32>, fps: Option<u32>) -> bool {
        let Ok(guard) = stream_lock().lock() else {
            return false;
        };
        let Some(ref session) = *guard else {
            return false;
        };
        if let Some(br) = bitrate_kbps {
            let is_relay = session.control.is_relay.load(Ordering::Acquire);
            let floor = compute_bitrate_floor_kbps(is_relay);
            let clamped = br.clamp(floor, MAX_P2P_BITRATE_KBPS);
            let viewer_count = session.control.viewer_count.load(Ordering::Acquire);
            let effective = compute_bitrate_ceiling_kbps(clamped, is_relay, viewer_count);
            session
                .control
                .user_max_bitrate_kbps
                .store(clamped, Ordering::Release);
            session
                .control
                .target_bitrate_kbps
                .store(effective, Ordering::Release);
            session
                .control
                .last_logged_abr_bitrate_kbps
                .store(effective, Ordering::Release);
        }
        if let Some(next_fps) = fps {
            let clamped = next_fps.clamp(15, 60);
            session
                .control
                .target_fps
                .store(clamped, Ordering::Release);
        }
        session
            .control
            .force_keyframe
            .store(true, Ordering::Release);
        true
    }

    pub fn start(
        app: AppHandle,
        state: Arc<crate::state::AppRuntimeState>,
        config: NativeStreamConfig,
        on_frame: Channel<InvokeResponseBody>,
    ) -> Result<NativeStreamStartInfo, String> {
        stop();
        SYSTEM_PAUSED.store(false, Ordering::Release);
        let session_gen = STREAM_SESSION_GEN.fetch_add(1, Ordering::AcqRel).wrapping_add(1);

        let clamped_w = (config.width.clamp(640, 3840) & !1).max(640);
        let clamped_h = (config.height.clamp(360, 2160) & !1).max(360);
        let clamped_fps = config.fps.clamp(15, 60);
        let clamped_br = config
            .bitrate_kbps
            .clamp(compute_bitrate_floor_kbps(config.is_relay), MAX_P2P_BITRATE_KBPS);
        let viewer_count = config.viewer_count.max(1);
        let initial_br = compute_bitrate_ceiling_kbps(clamped_br, config.is_relay, viewer_count);

        let sanitized = NativeStreamConfig {
            width: clamped_w,
            height: clamped_h,
            fps: clamped_fps,
            bitrate_kbps: initial_br,
            viewer_count,
            ..config
        };

        let control = Arc::new(SharedControl {
            stop_flag: AtomicBool::new(false),
            force_keyframe: AtomicBool::new(true),
            is_relay: AtomicBool::new(sanitized.is_relay),
            viewer_count: AtomicU32::new(viewer_count),
            user_max_bitrate_kbps: AtomicU32::new(clamped_br),
            target_bitrate_kbps: AtomicU32::new(initial_br),
            target_fps: AtomicU32::new(clamped_fps),
            last_abr_adjust_ms: AtomicU32::new(0),
            last_backpressure_ms: AtomicU32::new(NEVER_LOGGED_MS),
            last_logged_abr_bitrate_kbps: AtomicU32::new(initial_br),
            last_kf_log_ms: AtomicU32::new(NEVER_LOGGED_MS),
            suppressed_kf_requests: AtomicU32::new(0),
            started_at: Instant::now(),
        });

        let thread_ctrl = Arc::clone(&control);
        let (tx, rx) = mpsc::sync_channel::<Result<NativeStreamStartInfo, String>>(1);

        let join = std::thread::Builder::new()
            .name("andromeda-native-stream".to_string())
            .spawn(move || {
                run_capture_encode_loop(
                    app,
                    state,
                    session_gen,
                    sanitized,
                    thread_ctrl,
                    on_frame,
                    tx,
                );
            })
            .map_err(|e| format!("Не удалось запустить поток нативного стрима: {e}"))?;

        let start_res = match rx.recv_timeout(Duration::from_secs(6)) {
            Ok(res) => res,
            Err(_) => {
                control.stop_flag.store(true, Ordering::Release);
                return Err("Таймаут инициализации нативного Rust-стрима".to_string());
            }
        };

        match start_res {
            Ok(info) => {
                // Если stop() или повторный start() успели вызваться во время инициализации —
                // немедленно завершаем этот поток, исключая утечки памяти и двойной захват.
                if STREAM_SESSION_GEN.load(Ordering::Acquire) != session_gen {
                    control.stop_flag.store(true, Ordering::Release);
                    let _ = join.join();
                    return Err("Инициализация стрима отменена при выходе из комнаты".to_string());
                }
                if let Ok(mut guard) = stream_lock().lock() {
                    if let Some(mut prev) = guard.take() {
                        prev.control.stop_flag.store(true, Ordering::Release);
                        if let Some(prev_join) = prev.join.take() {
                            let _ = prev_join.join();
                        }
                    }
                    *guard = Some(ActiveStreamSession {
                        control,
                        join: Some(join),
                        abr_ema_rtt_ms: None,
                    });
                }
                Ok(info)
            }
            Err(err) => {
                control.stop_flag.store(true, Ordering::Release);
                let _ = join.join();
                Err(err)
            }
        }
    }

    fn run_capture_encode_loop(
        app: AppHandle,
        state: Arc<crate::state::AppRuntimeState>,
        session_gen: u64,
        config: NativeStreamConfig,
        control: Arc<SharedControl>,
        on_frame: Channel<InvokeResponseBody>,
        ready_tx: SyncSender<Result<NativeStreamStartInfo, String>>,
    ) {
        // StreamSessionGuard объявляется ДО всех D3D11/WGC/MFT-объектов, поэтому его Drop выполнится
        // СТРОГО ПОСЛЕ их уничтожения (LIFO-порядок Drop в Rust, Audit 6.1).
        let mut session_guard = StreamSessionGuard {
            app,
            state,
            session_gen,
            started_ok: false,
            end_reason: "stopped_by_user",
        };
        let com_ok = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
        let ro_ok = unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_ok();
        let mf_ok = unsafe { MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET) }.is_ok();
        let _guard = ComMfGuard {
            com_init: com_ok,
            ro_init: ro_ok,
            mf_init: mf_ok,
        };

        if !mf_ok {
            let msg = "Media Foundation MFStartup failed".to_string();
            crate::diagnostics::log_rust_event("RUST-CAPTURE", "ERROR", &msg);
            let _ = ready_tx.send(Err(msg));
            return;
        }

        // 1. Создаём D3D11 Device (BGRA support для WGC и DXGI Desktop Duplication)
        let (mut d3d_device, mut d3d_ctx) = match create_d3d11_device_for_adapter(None) {
            Ok(pair) => pair,
            Err(msg) => {
                crate::diagnostics::log_rust_event("RUST-CAPTURE", "ERROR", &msg);
                let _ = ready_tx.send(Err(msg));
                return;
            }
        };

        let gpu_vendor_id = query_gpu_vendor_id(&d3d_device);

        // 2. Инициализируем источник захвата: WGC (окно/монитор) + DXGI Desktop Duplication фолбэк для монитора
        let mut capture: Option<CaptureSource> = match init_wgc_capture(&d3d_device, &config) {
            Ok(src) => Some(src),
            Err(wgc_err) => {
                if config.source_kind == "window" {
                    let msg = format!("Не удалось захватить выбранное окно через WGC: {wgc_err}");
                    crate::diagnostics::log_rust_event("RUST-CAPTURE", "ERROR", &msg);
                    let _ = ready_tx.send(Err(msg));
                    return;
                }
                crate::diagnostics::log_rust_event(
                    "RUST-CAPTURE",
                    "WARN",
                    &format!(
                        "Capture fallback WGC_MONITOR -> DXGI_DD (reason=wgc_init_failed prev_fps=0.0): {wgc_err}"
                    ),
                );
                let hmon = resolve_target_hmonitor(&config);
                match init_dxgi_duplication_fallback(&d3d_device, hmon) {
                    Ok((dxgi, swapped_device)) => {
                        if let Some((new_dev, new_ctx)) = swapped_device {
                            d3d_device = new_dev;
                            d3d_ctx = new_ctx;
                        }
                        Some(dxgi)
                    }
                    Err(dxgi_err) => {
                        let msg = format!(
                            "Захват монитора недоступен (WGC: {wgc_err}; DXGI: {dxgi_err})"
                        );
                        crate::diagnostics::log_rust_event("RUST-CAPTURE", "ERROR", &msg);
                        let _ = ready_tx.send(Err(msg));
                        return;
                    }
                }
            }
        };

        // 3. Определяем целевое разрешение кодирования и инициализируем H.264 энкодер (NVENC / AMF / QSV -> Software).
        // При AMD AMF или источнике выше 1920x1080 автоматически ограничиваем выход до 1920x1080,
        // если пользователь явно не форсировал 2K при P2P без высокой системной нагрузки.
        let predicted_amf = config.encoder_preference.eq_ignore_ascii_case("amf")
            || (config.encoder_preference.eq_ignore_ascii_case("auto") && gpu_vendor_id == 0x1002);
        let explicit_2k_p2p_unloaded =
            is_explicit_high_res_preset(config.resolution_preset.as_deref())
                && !config.is_relay
                && config.viewer_count <= 1
                && !crate::performance::is_system_under_high_load();
        let (mut encode_w, mut encode_h) = if (config.width > MAX_AUTO_CAPPED_WIDTH
            || config.height > MAX_AUTO_CAPPED_HEIGHT)
            && (predicted_amf || !explicit_2k_p2p_unloaded)
        {
            let capped = cap_resolution_to_1080p(config.width, config.height);
            crate::diagnostics::log_rust_event(
                "RUST-CAPTURE",
                "INFO",
                &format!(
                    "Auto-capped stream resolution {}x{} -> {}x{} (amf_hint={} preset={} relay={} viewers={})",
                    config.width,
                    config.height,
                    capped.0,
                    capped.1,
                    predicted_amf,
                    config.resolution_preset.as_deref().unwrap_or("unspecified"),
                    config.is_relay,
                    config.viewer_count
                ),
            );
            capped
        } else {
            (config.width, config.height)
        };

        let mut encoder = match H264Encoder::create(
            encode_w,
            encode_h,
            config.fps,
            config.bitrate_kbps,
            &config.encoder_preference,
            gpu_vendor_id,
        ) {
            Ok(enc) => enc,
            Err(err) => {
                crate::diagnostics::log_rust_event("RUST-CAPTURE", "ERROR", &err);
                let _ = ready_tx.send(Err(err));
                return;
            }
        };

        // Если реально активировался AMD AMF при разрешении выше 1080p — пересоздаём энкодер в 1080p
        if encoder.kind == EncoderKind::Amf
            && (encode_w > MAX_AUTO_CAPPED_WIDTH || encode_h > MAX_AUTO_CAPPED_HEIGHT)
        {
            let (capped_w, capped_h) = cap_resolution_to_1080p(encode_w, encode_h);
            match H264Encoder::create(
                capped_w,
                capped_h,
                config.fps,
                config.bitrate_kbps,
                &config.encoder_preference,
                gpu_vendor_id,
            ) {
                Ok(capped_enc) => {
                    crate::diagnostics::log_rust_event(
                        "RUST-CAPTURE",
                        "INFO",
                        &format!(
                            "Auto-capped AMD AMF output resolution {}x{} -> {}x{}",
                            encode_w, encode_h, capped_w, capped_h
                        ),
                    );
                    encode_w = capped_w;
                    encode_h = capped_h;
                    encoder = capped_enc;
                }
                Err(err) => {
                    crate::diagnostics::log_rust_event(
                        "RUST-CAPTURE",
                        "WARN",
                        &format!(
                            "Failed to recreate AMD AMF encoder at {}x{} ({err}); continuing at {}x{}",
                            capped_w, capped_h, encode_w, encode_h
                        ),
                    );
                }
            }
        }

        let mut method = capture
            .as_ref()
            .map(CaptureSource::method)
            .unwrap_or(CaptureMethod::DxgiDuplication);
        let start_info = NativeStreamStartInfo {
            capture_method: method.as_str().to_string(),
            encoder_name: encoder.kind.as_str().to_string(),
            encoder_friendly_name: encoder.friendly_name.clone(),
            width: encode_w,
            height: encode_h,
            fps: config.fps,
            bitrate_kbps: config.bitrate_kbps,
        };

        crate::diagnostics::log_rust_event(
            "RUST-CAPTURE",
            "INFO",
            &format!(
                "Native Rust stream started: method={} encoder={} ('{}') {}x{} @ {}fps target={}kbps relay={} viewers={}",
                start_info.capture_method,
                start_info.encoder_name,
                start_info.encoder_friendly_name,
                start_info.width,
                start_info.height,
                start_info.fps,
                start_info.bitrate_kbps,
                config.is_relay,
                config.viewer_count
            ),
        );

        let _ = ready_tx.send(Ok(start_info));
        session_guard.started_ok = true;
        session_guard.state.streaming.store(true, Ordering::Release);
        crate::diagnostics::log_memory_snapshot("stream_start");

        let mut staging: Option<(ID3D11Texture2D, u32, u32)> = None;
        let mut gpu_vp: Option<GpuNv12Converter> = None;
        let mut gpu_vp_disabled = false;
        let mut nv12_buf: Vec<u8> =
            Vec::with_capacity((encode_w * encode_h * 3 / 2) as usize);
        let mut frame_id = 0u32;
        let mut dropped_frames = 0u32;
        let mut overload_skips = 0u32;
        let mut skip_next_capture = false;
        let mut window_frames = 0u32;
        let mut convert_time_us_sum = 0u64;
        let mut convert_time_us_max = 0u64;
        let mut convert_samples = 0u32;
        let mut encode_time_us_sum = 0u64;
        let mut encode_time_us_max = 0u64;
        let mut encode_samples = 0u32;
        let mut last_fps_x10 = (config.fps * 10) as u16;
        let mut last_stats_at = Instant::now();
        let mut window_encoded_bytes = 0u64;
        let mut br_guard_bytes = 0u64;
        let mut br_guard_started_at = Instant::now();
        let mut last_encoder_reinit_at = Instant::now();
        let stream_started = control.started_at;
        let initial_fps = control.target_fps.load(Ordering::Acquire).clamp(15, 60);
        let mut next_deadline =
            Instant::now() + Duration::from_nanos(1_000_000_000 / (initial_fps as u64));
        let mut last_frame_sent_at: Option<Instant> = None;

        // Мониторинг общего actual_fps (с учётом heartbeat) и ошибок WGC_MONITOR для runtime-фолбэка на DXGI_DD
        let wgc_started_at = Instant::now();
        let mut wgc_output_timestamps: VecDeque<Instant> = VecDeque::with_capacity(256);
        let mut wgc_low_fps_since: Option<Instant> = None;
        let mut dxgi_fallback_attempted = method != CaptureMethod::WgcMonitor;
        let mut dxgi_reinit_failures = 0u32;
        let mut was_system_paused = false;

        while !control.stop_flag.load(Ordering::Acquire) {
            let active_fps = control.target_fps.load(Ordering::Acquire).clamp(15, 60);
            let frame_interval = Duration::from_nanos(1_000_000_000 / (active_fps as u64));

            // При блокировке экрана (Win+L) или сне ПК ставим захват/кодирование на паузу без спина DXGI_ACCESS_LOST (Audit 1.5)
            if SYSTEM_PAUSED.load(Ordering::Acquire) {
                was_system_paused = true;
                std::thread::sleep(Duration::from_millis(100));
                next_deadline = Instant::now() + frame_interval;
                continue;
            }
            if was_system_paused {
                was_system_paused = false;
                control.force_keyframe.store(true, Ordering::Release);
                next_deadline = Instant::now() + frame_interval;
            }

            let target_br = control.target_bitrate_kbps.load(Ordering::Acquire);
            encoder.set_bitrate_kbps(target_br);

            // Если DXGI_DD временно потерял доступ (например, переход YouTube/игры в полноэкранный режим) — восстанавливаем
            if capture.is_none() && method == CaptureMethod::DxgiDuplication {
                let hmon = resolve_target_hmonitor(&config);
                match init_dxgi_duplication_fallback(&d3d_device, hmon) {
                    Ok((new_dxgi, swapped_device)) => {
                        if let Some((new_dev, new_ctx)) = swapped_device {
                            d3d_device = new_dev;
                            d3d_ctx = new_ctx;
                        }
                        staging = None;
                        gpu_vp = None;
                        gpu_vp_disabled = false;
                        capture = Some(new_dxgi);
                        dxgi_reinit_failures = 0;
                        control.force_keyframe.store(true, Ordering::Release);
                        crate::diagnostics::log_rust_event(
                            "RUST-CAPTURE",
                            "INFO",
                            "DXGI_DD desktop duplication reinitialized after ACCESS_LOST",
                        );
                    }
                    Err(e) => {
                        dxgi_reinit_failures = dxgi_reinit_failures.saturating_add(1);
                        if dxgi_reinit_failures == 1 || dxgi_reinit_failures.is_multiple_of(15) {
                            crate::diagnostics::log_rust_event(
                                "RUST-CAPTURE",
                                "WARN",
                                &format!(
                                    "DXGI_DD reinit pending (attempt={dxgi_reinit_failures}): {e}"
                                ),
                            );
                        }
                        std::thread::sleep(Duration::from_millis(80));
                        next_deadline = Instant::now() + frame_interval;
                        continue;
                    }
                }
            }

            let mut should_encode_nv12 = false;
            let mut wgc_fallback_reason: Option<String> = None;
            let mut frame_convert_us: u64 = 0;

            if skip_next_capture {
                // Предыдущий кадр превысил бюджет convert_ms + encode_ms > 20 ms:
                // пропускаем один слот захвата/обработки, чтобы не накапливать очередь в D3D11 VideoProcessor.
                skip_next_capture = false;
                overload_skips = overload_skips.saturating_add(1);
            } else {
                let outcome = match capture.as_mut() {
                    Some(src) => src.acquire_texture(),
                    None => {
                        session_guard.end_reason = "capture_lost";
                        break;
                    }
                };

                match outcome {
                    AcquireOutcome::Frame(gpu_tex, needs_dxgi_release) => {
                        let mut desc = D3D11_TEXTURE2D_DESC::default();
                        unsafe { gpu_tex.GetDesc(&mut desc) };

                        let mut converted_via_gpu = false;
                        if !gpu_vp_disabled && desc.SampleDesc.Count <= 1 {
                            let need_new_vp = match gpu_vp {
                                Some(ref vp) => {
                                    !vp.matches(desc.Width, desc.Height, encode_w, encode_h)
                                }
                                None => true,
                            };
                            if need_new_vp {
                                match GpuNv12Converter::new(
                                    &d3d_device,
                                    &d3d_ctx,
                                    (desc.Width, desc.Height),
                                    (encode_w, encode_h),
                                    active_fps,
                                ) {
                                    Ok(vp) => {
                                        crate::diagnostics::log_rust_event(
                                            "RUST-CAPTURE",
                                            "INFO",
                                            &format!(
                                                "D3D11 VideoProcessor BGRA->NV12 active: {}x{} -> {}x{} BT.709 FullRange(0-255)",
                                                desc.Width, desc.Height, encode_w, encode_h
                                            ),
                                        );
                                        gpu_vp = Some(vp);
                                    }
                                    Err(vp_err) => {
                                        gpu_vp = None;
                                        gpu_vp_disabled = true;
                                        crate::diagnostics::log_rust_event(
                                            "RUST-CAPTURE",
                                            "WARN",
                                            &format!(
                                                "D3D11 VideoProcessor unavailable ({vp_err}); using CPU BT.709 FullRange converter"
                                            ),
                                        );
                                    }
                                }
                            }

                            if let Some(ref vp) = gpu_vp {
                                let conv_started = Instant::now();
                                vp.copy_source_texture(&d3d_ctx, &gpu_tex);
                                if let Some(src) = capture.as_mut() {
                                    src.release_if_dxgi(needs_dxgi_release);
                                }
                                match vp.process_to_nv12(&d3d_ctx, &mut nv12_buf) {
                                    Ok(()) => {
                                        let conv_us = conv_started
                                            .elapsed()
                                            .as_micros()
                                            .min(u64::MAX as u128)
                                            as u64;
                                        frame_convert_us = conv_us;
                                        convert_time_us_sum =
                                            convert_time_us_sum.saturating_add(conv_us);
                                        convert_time_us_max = convert_time_us_max.max(conv_us);
                                        convert_samples = convert_samples.saturating_add(1);
                                        should_encode_nv12 = true;
                                        converted_via_gpu = true;
                                    }
                                    Err(blt_err) => {
                                        gpu_vp = None;
                                        gpu_vp_disabled = true;
                                        dropped_frames = dropped_frames.saturating_add(1);
                                        crate::diagnostics::log_rust_event(
                                            "RUST-CAPTURE",
                                            "WARN",
                                            &format!(
                                                "D3D11 VideoProcessor frame error ({blt_err}); switching to CPU BT.709 FullRange converter"
                                            ),
                                        );
                                        converted_via_gpu = true;
                                    }
                                }
                            }
                        }

                        if !converted_via_gpu {
                            let need_recreate_staging = match staging {
                                Some((_, w, h)) => w != desc.Width || h != desc.Height,
                                None => true,
                            };
                            if need_recreate_staging {
                                let st_desc = D3D11_TEXTURE2D_DESC {
                                    Width: desc.Width,
                                    Height: desc.Height,
                                    MipLevels: 1,
                                    ArraySize: 1,
                                    Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                                    SampleDesc: desc.SampleDesc,
                                    Usage: D3D11_USAGE_STAGING,
                                    BindFlags: 0,
                                    CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                                    MiscFlags: 0,
                                };
                                let mut new_st: Option<ID3D11Texture2D> = None;
                                if unsafe {
                                    d3d_device.CreateTexture2D(&st_desc, None, Some(&mut new_st))
                                }
                                .is_ok()
                                {
                                    if let Some(t) = new_st {
                                        staging = Some((t, desc.Width, desc.Height));
                                    }
                                }
                            }

                            if let Some((ref st_tex, st_w, st_h)) = staging {
                                let conv_started = Instant::now();
                                unsafe { d3d_ctx.CopyResource(st_tex, &gpu_tex) };
                                if let Some(src) = capture.as_mut() {
                                    src.release_if_dxgi(needs_dxgi_release);
                                }

                                let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
                                let map_res = unsafe {
                                    d3d_ctx.Map(st_tex, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                                };
                                if map_res.is_ok() && !mapped.pData.is_null() {
                                    let total_bytes = (mapped.RowPitch as usize) * (st_h as usize);
                                    let src_slice = unsafe {
                                        std::slice::from_raw_parts(
                                            mapped.pData as *const u8,
                                            total_bytes,
                                        )
                                    };
                                    convert_bgra_to_nv12_scaled(
                                        src_slice,
                                        st_w as usize,
                                        st_h as usize,
                                        mapped.RowPitch as usize,
                                        encode_w as usize,
                                        encode_h as usize,
                                        &mut nv12_buf,
                                    );
                                    unsafe { d3d_ctx.Unmap(st_tex, 0) };
                                    let conv_us = conv_started
                                        .elapsed()
                                        .as_micros()
                                        .min(u64::MAX as u128)
                                        as u64;
                                    frame_convert_us = conv_us;
                                    convert_time_us_sum =
                                        convert_time_us_sum.saturating_add(conv_us);
                                    convert_time_us_max = convert_time_us_max.max(conv_us);
                                    convert_samples = convert_samples.saturating_add(1);
                                    should_encode_nv12 = true;
                                } else {
                                    dropped_frames = dropped_frames.saturating_add(1);
                                }
                            } else {
                                if let Some(src) = capture.as_mut() {
                                    src.release_if_dxgi(needs_dxgi_release);
                                }
                                dropped_frames = dropped_frames.saturating_add(1);
                            }
                        }
                    }
                    AcquireOutcome::NoNewFrame => {
                        // На статичном экране (WGC и DXGI_DD / DXGI_ERROR_WAIT_TIMEOUT) дублируем
                        // кэшированный nv12_buf строго на каждом шаге frame_interval без инкремента
                        // dropped_frames, чтобы поток стабильно держал 59.0–60.0 FPS даже в покое.
                        if !nv12_buf.is_empty() {
                            should_encode_nv12 = true;
                        }
                    }
                    AcquireOutcome::DxgiAccessLost(err) => {
                        crate::diagnostics::log_rust_event(
                            "RUST-CAPTURE",
                            "WARN",
                            &format!("DXGI_DD lost desktop access ({err}); scheduling reinit"),
                        );
                        capture = None;
                        staging = None;
                        gpu_vp = None;
                        gpu_vp_disabled = false;
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    AcquireOutcome::Error(err) => {
                        dropped_frames = dropped_frames.saturating_add(1);
                        crate::diagnostics::log_rust_event(
                            "RUST-CAPTURE",
                            "WARN",
                            &format!("Capture frame error: {err}"),
                        );
                        if method == CaptureMethod::WgcMonitor
                            && !dxgi_fallback_attempted
                            && capture.is_some()
                        {
                            wgc_fallback_reason =
                                Some(format!("reason=wgc_capture_error error={err}"));
                        } else {
                            std::thread::sleep(Duration::from_millis(16));
                        }
                    }
                }
            }

            if should_encode_nv12 && !nv12_buf.is_empty() {
                let ts_100ns = (stream_started.elapsed().as_nanos() / 100) as i64;
                let gop_interval = if active_fps >= 60 {
                    120
                } else {
                    active_fps.saturating_mul(2).max(30)
                };
                let force_kf = control.force_keyframe.swap(false, Ordering::AcqRel)
                    || frame_id.is_multiple_of(gop_interval);

                let enc_started = Instant::now();
                let encode_res = encoder.encode_frame(&nv12_buf, ts_100ns, force_kf);
                let enc_us = enc_started
                    .elapsed()
                    .as_micros()
                    .min(u64::MAX as u128) as u64;
                encode_time_us_sum = encode_time_us_sum.saturating_add(enc_us);
                encode_time_us_max = encode_time_us_max.max(enc_us);
                encode_samples = encode_samples.saturating_add(1);

                if frame_convert_us.saturating_add(enc_us) > FRAME_PIPELINE_OVERLOAD_US {
                    skip_next_capture = true;
                }

                match encode_res {
                    Ok(pkts) => {
                        let min_send_spacing = frame_interval.saturating_mul(3) / 4;
                        for (bytes, is_kf) in pkts {
                            if control.stop_flag.load(Ordering::Acquire) {
                                break;
                            }
                            // Защита от «слипания» нескольких кадров в одну миллисекунду после спайка
                            if let Some(prev_sent) = last_frame_sent_at {
                                let earliest_next = prev_sent + min_send_spacing;
                                if Instant::now() < earliest_next {
                                    sleep_until_precise(earliest_next, &control.stop_flag);
                                    if control.stop_flag.load(Ordering::Acquire) {
                                        break;
                                    }
                                }
                            }
                            frame_id = frame_id.wrapping_add(1);
                            window_frames += 1;
                            let pkt_len = bytes.len() as u64;
                            window_encoded_bytes = window_encoded_bytes.saturating_add(pkt_len);
                            br_guard_bytes = br_guard_bytes.saturating_add(pkt_len);
                            let sent_now = Instant::now();
                            last_frame_sent_at = Some(sent_now);
                            if method == CaptureMethod::WgcMonitor {
                                wgc_output_timestamps.push_back(sent_now);
                            }
                            let ts_ms = stream_started.elapsed().as_millis() as u32;
                            let raw_pkt = build_binary_frame_packet(
                                &bytes,
                                is_kf,
                                encoder.kind,
                                method,
                                frame_id,
                                ts_ms,
                                encode_w as u16,
                                encode_h as u16,
                                last_fps_x10,
                                target_br.min(u16::MAX as u32) as u16,
                                dropped_frames,
                            );
                            if on_frame.send(InvokeResponseBody::Raw(raw_pkt)).is_err() {
                                session_guard.end_reason = "channel_closed";
                                control.stop_flag.store(true, Ordering::Release);
                                break;
                            }
                        }
                    }
                    Err(enc_err) => {
                        dropped_frames = dropped_frames.saturating_add(1);
                        crate::diagnostics::log_rust_event(
                            "RUST-CAPTURE",
                            "WARN",
                            &format!("Encode error: {enc_err}"),
                        );
                    }
                }
            }

            // Автоматический runtime-фолбэк WGC_MONITOR -> DXGI_DD только при реальной ошибке захвата WGC
            // или падении общего actual_fps (с учётом heartbeat) ниже 20 FPS дольше 3 секунд.
            // На статичном рабочем столе/паузе WGC_MONITOR удерживает 60 FPS через heartbeat и не переключается.
            if method == CaptureMethod::WgcMonitor && !dxgi_fallback_attempted && capture.is_some()
            {
                let check_now = Instant::now();
                while let Some(&front) = wgc_output_timestamps.front() {
                    if check_now.duration_since(front) > WGC_DEGRADE_WINDOW {
                        wgc_output_timestamps.pop_front();
                    } else {
                        break;
                    }
                }

                if wgc_fallback_reason.is_none() {
                    if active_fps < WGC_DEGRADE_MIN_TARGET_FPS {
                        wgc_low_fps_since = None;
                    } else {
                        let elapsed_since_wgc = check_now.duration_since(wgc_started_at);
                        if elapsed_since_wgc >= Duration::from_secs(1) {
                            let window_secs = elapsed_since_wgc
                                .as_secs_f64()
                                .min(WGC_DEGRADE_WINDOW.as_secs_f64());
                            let actual_wgc_fps =
                                (wgc_output_timestamps.len() as f64) / window_secs;

                            if actual_wgc_fps < WGC_DEGRADE_THRESHOLD_FPS {
                                let low_since = *wgc_low_fps_since.get_or_insert(check_now);
                                if elapsed_since_wgc >= WGC_DEGRADE_WINDOW
                                    && check_now.duration_since(low_since)
                                        >= WGC_DEGRADE_HOLD_DURATION
                                {
                                    wgc_fallback_reason = Some(format!(
                                        "reason=wgc_actual_fps_degraded actual_fps={:.1} threshold={:.1} hold={:.1}s target={}fps",
                                        actual_wgc_fps,
                                        WGC_DEGRADE_THRESHOLD_FPS,
                                        check_now.duration_since(low_since).as_secs_f64(),
                                        active_fps
                                    ));
                                }
                            } else {
                                wgc_low_fps_since = None;
                            }
                        }
                    }
                }

                if let Some(reason_detail) = wgc_fallback_reason {
                    dxgi_fallback_attempted = true;
                    crate::diagnostics::log_rust_event(
                        "RUST-CAPTURE",
                        "WARN",
                        &format!("Capture fallback WGC_MONITOR -> DXGI_DD ({reason_detail})"),
                    );

                    if let Some(mut old_wgc) = capture.take() {
                        old_wgc.close_wgc_session();
                        drop(old_wgc);
                    }
                    staging = None;
                    gpu_vp = None;
                    gpu_vp_disabled = false;
                    wgc_output_timestamps.clear();
                    wgc_low_fps_since = None;

                    let hmon = resolve_target_hmonitor(&config);
                    match init_dxgi_duplication_fallback(&d3d_device, hmon) {
                        Ok((dxgi_src, swapped_device)) => {
                            let adapter_switched = swapped_device.is_some();
                            if let Some((new_dev, new_ctx)) = swapped_device {
                                d3d_device = new_dev;
                                d3d_ctx = new_ctx;
                            }
                            method = dxgi_src.method();
                            capture = Some(dxgi_src);
                            control.force_keyframe.store(true, Ordering::Release);
                            window_frames = 0;
                            convert_time_us_sum = 0;
                            convert_time_us_max = 0;
                            convert_samples = 0;
                            encode_time_us_sum = 0;
                            encode_time_us_max = 0;
                            encode_samples = 0;
                            last_stats_at = Instant::now();
                            crate::diagnostics::log_rust_event(
                                "RUST-CAPTURE",
                                "INFO",
                                &format!(
                                    "Runtime fallback succeeded: WGC_MONITOR -> {} (adapter_switched={})",
                                    method.as_str(),
                                    adapter_switched
                                ),
                            );
                        }
                        Err(dxgi_err) => {
                            crate::diagnostics::log_rust_event(
                                "RUST-CAPTURE",
                                "WARN",
                                &format!(
                                    "Runtime fallback WGC_MONITOR -> DXGI_DD failed ({dxgi_err}); restoring WGC_MONITOR"
                                ),
                            );
                            match init_wgc_capture(&d3d_device, &config) {
                                Ok(restored) => {
                                    method = restored.method();
                                    capture = Some(restored);
                                    control.force_keyframe.store(true, Ordering::Release);
                                }
                                Err(re_err) => {
                                    crate::diagnostics::log_rust_event(
                                        "RUST-CAPTURE",
                                        "ERROR",
                                        &format!(
                                            "Failed to restore WGC_MONITOR after DXGI_DD fallback error: {re_err}"
                                        ),
                                    );
                                    session_guard.end_reason = "capture_lost";
                                    break;
                                }
                            }
                        }
                    }
                }
            }

            // Защита от аппаратных MFT (в частности AMD AMF), которые игнорируют runtime SetValue битрейта:
            // если фактический выходной битрейт устойчиво превышает целевой > 1.45x, пересоздаём энкодер на target_br.
            let br_guard_elapsed = br_guard_started_at.elapsed();
            if br_guard_elapsed >= ENCODER_OVERSHOOT_CHECK_WINDOW {
                let actual_kbps =
                    (br_guard_bytes as f64) * 8.0 / (br_guard_elapsed.as_secs_f64().max(0.1) * 1000.0);
                let target_f = target_br.max(MIN_RELAY_BITRATE_KBPS) as f64;
                if actual_kbps > target_f * 1.45
                    && actual_kbps > target_f + 450.0
                    && last_encoder_reinit_at.elapsed() >= ENCODER_REINIT_COOLDOWN
                {
                    match H264Encoder::create(
                        encode_w,
                        encode_h,
                        active_fps,
                        target_br,
                        &config.encoder_preference,
                        gpu_vendor_id,
                    ) {
                        Ok(new_enc) => {
                            encoder = new_enc;
                            last_encoder_reinit_at = Instant::now();
                            control.force_keyframe.store(true, Ordering::Release);
                            crate::diagnostics::log_rust_event(
                                "RUST-CAPTURE",
                                "WARN",
                                &format!(
                                    "Encoder bitrate overshoot ({:.0}kbps > target={}kbps) — reinitialized {} at {}kbps",
                                    actual_kbps,
                                    target_br,
                                    encoder.kind.as_str(),
                                    target_br
                                ),
                            );
                        }
                        Err(re_err) => {
                            last_encoder_reinit_at = Instant::now();
                            crate::diagnostics::log_rust_event(
                                "RUST-CAPTURE",
                                "WARN",
                                &format!(
                                    "Encoder reinit for bitrate clamp ({target_br}kbps) failed: {re_err}"
                                ),
                            );
                        }
                    }
                }
                br_guard_bytes = 0;
                br_guard_started_at = Instant::now();
            }

            // Каждые 5 секунд фиксируем срез метрик захвата/энкодера в Чёрный ящик v2
            let stats_elapsed = last_stats_at.elapsed();
            if stats_elapsed >= Duration::from_secs(5) {
                let secs = stats_elapsed.as_secs_f64().max(0.1);
                let measured_fps = (window_frames as f64) / secs;
                let actual_kbps = ((window_encoded_bytes as f64) * 8.0 / (secs * 1000.0)).round() as u32;
                last_fps_x10 = (measured_fps * 10.0).round().clamp(0.0, 2400.0) as u16;
                let convert_avg_ms = if convert_samples > 0 {
                    (convert_time_us_sum as f64) / (convert_samples as f64) / 1000.0
                } else {
                    0.0
                };
                let convert_max_ms = (convert_time_us_max as f64) / 1000.0;
                let encode_avg_ms = if encode_samples > 0 {
                    (encode_time_us_sum as f64) / (encode_samples as f64) / 1000.0
                } else {
                    0.0
                };
                let encode_max_ms = (encode_time_us_max as f64) / 1000.0;
                crate::diagnostics::log_rust_event(
                    "RUST-CAPTURE",
                    "INFO",
                    &format!(
                        "method={} encoder={} capture_fps={:.1} dropped_frames={} overload_skips={} bitrate={}kbps actual_kbps={} res={}x{} convert_ms={:.1}/{:.1} encode_ms={:.1}/{:.1}",
                        method.as_str(),
                        encoder.kind.as_str(),
                        measured_fps,
                        dropped_frames,
                        overload_skips,
                        target_br,
                        actual_kbps,
                        encode_w,
                        encode_h,
                        convert_avg_ms,
                        convert_max_ms,
                        encode_avg_ms,
                        encode_max_ms
                    ),
                );
                window_frames = 0;
                window_encoded_bytes = 0;
                overload_skips = 0;
                convert_time_us_sum = 0;
                convert_time_us_max = 0;
                convert_samples = 0;
                encode_time_us_sum = 0;
                encode_time_us_max = 0;
                encode_samples = 0;
                last_stats_at = Instant::now();
            }

            if control.stop_flag.load(Ordering::Acquire) {
                break;
            }

            // Абсолютный высокоточный дедлайн-таймер: выдерживаем равномерный шаг 16.67 мс (60 FPS)
            // без накопления дрейфа и без «догоняющего» слипания кадров после кратковременных спайков.
            sleep_until_precise(next_deadline, &control.stop_flag);
            let after_sleep = Instant::now();
            if after_sleep >= next_deadline + (frame_interval / 2) {
                next_deadline = after_sleep + frame_interval;
            } else {
                next_deadline += frame_interval;
            }
        }

        crate::diagnostics::log_rust_event(
            "RUST-CAPTURE",
            "INFO",
            &format!(
                "Native Rust stream stopped: method={} encoder={} total_frames={} dropped_frames={} reason={}",
                method.as_str(),
                encoder.kind.as_str(),
                frame_id,
                dropped_frames,
                session_guard.end_reason
            ),
        );
        // Снимок памяти stream_stop выполняется в StreamSessionGuard::drop СТРОГО после освобождения D3D11/WGC/MFT (Audit 6.1)
    }
}

#[cfg(windows)]
pub fn start_native_screen_stream(
    app: AppHandle,
    state: Arc<crate::state::AppRuntimeState>,
    config: NativeStreamConfig,
    on_frame: Channel<InvokeResponseBody>,
) -> Result<NativeStreamStartInfo, String> {
    win_stream::start(app, state, config, on_frame)
}

#[cfg(windows)]
pub fn set_system_paused(paused: bool) {
    win_stream::set_system_paused(paused);
}

#[cfg(windows)]
pub fn stop_native_screen_stream() -> bool {
    win_stream::stop()
}

#[cfg(windows)]
pub fn update_native_stream_config(bitrate_kbps: Option<u32>, fps: Option<u32>) -> bool {
    win_stream::update_stream_config(bitrate_kbps, fps)
}

#[cfg(windows)]
pub fn update_native_stream_network_feedback(feedback: NetworkFeedbackPayload) -> u32 {
    win_stream::update_network_feedback(feedback)
}

#[cfg(windows)]
pub fn force_native_stream_keyframe() -> bool {
    win_stream::force_keyframe()
}

#[cfg(windows)]
pub fn list_available_video_encoders() -> Vec<VideoEncoderInfo> {
    win_stream::list_available_video_encoders()
}

#[cfg(not(windows))]
pub fn start_native_screen_stream(
    _app: AppHandle,
    _state: Arc<crate::state::AppRuntimeState>,
    _config: NativeStreamConfig,
    _on_frame: Channel<InvokeResponseBody>,
) -> Result<NativeStreamStartInfo, String> {
    Err("Нативный Rust-стриминг доступен только на Windows Desktop".to_string())
}

#[cfg(not(windows))]
pub fn set_system_paused(_paused: bool) {}

#[cfg(not(windows))]
pub fn stop_native_screen_stream() -> bool {
    false
}

#[cfg(not(windows))]
pub fn update_native_stream_config(_bitrate_kbps: Option<u32>, _fps: Option<u32>) -> bool {
    false
}

#[cfg(not(windows))]
pub fn update_native_stream_network_feedback(_feedback: NetworkFeedbackPayload) -> u32 {
    0
}

#[cfg(not(windows))]
pub fn force_native_stream_keyframe() -> bool {
    false
}

#[cfg(not(windows))]
pub fn list_available_video_encoders() -> Vec<VideoEncoderInfo> {
    Vec::new()
}

#[cfg(all(test, windows))]
mod tests {
    use super::win_stream::{compute_bitrate_ceiling_kbps, compute_bitrate_floor_kbps};

    #[test]
    fn relay_bitrate_caps_scale_with_viewer_count() {
        assert_eq!(compute_bitrate_floor_kbps(true), 750);
        assert_eq!(compute_bitrate_floor_kbps(false), 1_200);
        // 1 зритель через relay: не выше 3200 kbps
        assert_eq!(compute_bitrate_ceiling_kbps(12_000, true, 1), 3_200);
        // 2 зрителя через relay: 1650 kbps на зрителя (укладывается в 1500..1800 kbps)
        assert_eq!(compute_bitrate_ceiling_kbps(12_000, true, 2), 1_650);
        // 3 зрителя через relay: 1100 kbps на зрителя (общий бюджет ~3300 kbps)
        assert_eq!(compute_bitrate_ceiling_kbps(12_000, true, 3), 1_100);
        // 5 зрителей через relay: не падает ниже floor 750 kbps
        assert_eq!(compute_bitrate_ceiling_kbps(12_000, true, 5), 750);
        // P2P 1 зритель: пропускает до 20000 kbps
        assert_eq!(compute_bitrate_ceiling_kbps(15_000, false, 1), 15_000);
        // P2P 2 зрителя: делит между зрителями
        assert_eq!(compute_bitrate_ceiling_kbps(15_000, false, 2), 7_500);
    }
}
