import { blackBox } from "../features/diagnostics/blackBox";
import {
  startNativeSystemAudioTrack,
  stopNativeSystemAudioTrack,
} from "../features/video/systemAudioBridge";
import {
  DEFAULT_STREAM_CONFIG,
  type StreamEncoderPreference,
  type StreamFps,
  type StreamQualityConfig,
  type StreamResolution,
  type StreamTelemetry,
} from "../types/app";

export const MAX_SCALE_RESOLUTION_DOWN_BY = 2.0;

export interface ScreenSenderTuneOptions {
  rampStage?: 0 | 1 | 2;
  protectResolutionFloor?: boolean;
  isRelay?: boolean;
  maxScaleDown?: number;
  referenceDimensions?: { width: number; height: number } | null;
}

export interface CapturedScreenResult {
  stream: MediaStream;
  audioFallback: boolean;
}

export interface DynamicStreamBitrates {
  minBitrate: number;
  startBitrate: number;
  maxBitrate: number;
}

interface ChromiumDisplayMediaOptions extends DisplayMediaStreamOptions {
  systemAudio?: "include" | "exclude";
  surfaceSwitching?: "include" | "exclude";
  selfBrowserSurface?: "include" | "exclude";
  preferCurrentTab?: boolean;
}

interface ChromiumRtpEncodingParameters extends RTCRtpEncodingParameters {
  networkPriority?: "very-low" | "low" | "medium" | "high";
  minBitrate?: number;
}

interface ChromiumVideoTrackConstraints extends MediaTrackConstraints {
  resizeMode?: "none" | "crop-and-scale";
}

export interface StatsSnapshot {
  bytes: number;
  timestamp: number;
}

export interface PhysicalScreenSize {
  width: number;
  height: number;
}

export interface ResolutionOption {
  id: StreamResolution;
  label: string;
  sub: string;
  supported: boolean;
  disabledReason?: string;
  defaultBitrateMbps: number;
}

export interface EncoderOption {
  id: StreamEncoderPreference;
  label: string;
  shortLabel: string;
  description: string;
}

export const STREAM_ENCODER_OPTIONS: EncoderOption[] = [
  {
    id: "auto",
    label: "Авто (Рекомендуется — Видеокарта / GPU)",
    shortLabel: "Авто (GPU)",
    description: "Приоритет: H.264 → AV1 → VP9 → VP8",
  },
  {
    id: "gpu_h264",
    label: "Видеокарта NVIDIA / AMD / Intel (H.264 — Макс. FPS)",
    shortLabel: "GPU H.264 (NVENC/VCN/QSV)",
    description: "Аппаратное кодирование NVENC / AMD VCN / Intel QuickSync",
  },
  {
    id: "gpu_av1_vp9",
    label: "Видеокарта RTX 40-50 / RX 7000 / Intel Arc (AV1 / VP9 — Чёткость)",
    shortLabel: "GPU AV1 / VP9",
    description: "Максимальная чёткость картинки: AV1, затем VP9",
  },
  {
    id: "cpu_vp8",
    label: "Процессор (VP8 — Режим совместимости)",
    shortLabel: "CPU VP8",
    description: "Программное кодирование на CPU для старых драйверов",
  },
];

const UNSUPPORTED_MONITOR_HINT = "Не поддерживается разрешением монитора";

export function getPhysicalScreenResolution(): PhysicalScreenSize {
  if (typeof window === "undefined" || !window.screen) {
    return { width: 1920, height: 1080 };
  }
  const dpr = window.devicePixelRatio || 1;
  return {
    width: Math.round(window.screen.width * dpr),
    height: Math.round(window.screen.height * dpr),
  };
}

export function isResolutionSupported(
  resolution: StreamResolution,
  screenSize: PhysicalScreenSize = getPhysicalScreenResolution()
): boolean {
  switch (resolution) {
    case "native":
    case "720p":
      return true;
    case "1080p":
      return screenSize.height >= 1080 || screenSize.width >= 1920;
    case "2k":
      return screenSize.height >= 1440 || screenSize.width >= 2560;
    case "4k":
      return screenSize.height >= 2160 || screenSize.width >= 3840;
    default:
      return false;
  }
}

export type ResolvedStreamPresetTier = "720p" | "1080p" | "2k" | "4k";

export function resolveStreamPresetTier(
  resolution: StreamResolution,
  referenceDimensions?: { width: number; height: number } | null
): ResolvedStreamPresetTier {
  if (resolution !== "native") {
    return resolution;
  }
  const ref =
    referenceDimensions &&
    referenceDimensions.width >= 320 &&
    referenceDimensions.height >= 240
      ? referenceDimensions
      : getPhysicalScreenResolution();
  if (ref.height >= 2160 || ref.width >= 3840) {
    return "4k";
  }
  if (ref.height >= 1440 || ref.width >= 2560) {
    return "2k";
  }
  if (ref.height >= 1080 || ref.width >= 1920) {
    return "1080p";
  }
  return "720p";
}

/**
 * Жёсткая сетка битрейтов по пресетам разрешения и FPS:
 * - 720p @ 60 FPS: maxBitrate = 8 Mbps, start/min >= 4 Mbps (30 FPS -> 4 Mbps)
 * - 1080p / 1920x1200 @ 60 FPS: maxBitrate = 15 Mbps, start/min >= 8 Mbps (30 FPS -> 8 Mbps)
 * - 2K (1440p) @ 60 FPS: maxBitrate = 20 Mbps, start/min >= 10 Mbps (30 FPS -> 10 Mbps)
 * - 4K (2160p) @ 60 FPS: maxBitrate = 25 Mbps, start/min >= 12 Mbps (30 FPS -> 14 Mbps)
 */
export function getDynamicStreamBitrates(
  resolution: StreamResolution,
  fps: StreamFps = 60,
  referenceDimensions?: { width: number; height: number } | null
): DynamicStreamBitrates {
  const tier = resolveStreamPresetTier(resolution, referenceDimensions);
  if (tier === "720p") {
    return fps === 30
      ? {
          minBitrate: 2_000_000,
          startBitrate: 3_000_000,
          maxBitrate: 4_000_000,
        }
      : {
          minBitrate: 4_000_000,
          startBitrate: 4_000_000,
          maxBitrate: 8_000_000,
        };
  }
  if (tier === "2k") {
    return fps === 30
      ? {
          minBitrate: 5_000_000,
          startBitrate: 6_000_000,
          maxBitrate: 10_000_000,
        }
      : {
          minBitrate: 10_000_000,
          startBitrate: 10_000_000,
          maxBitrate: 20_000_000,
        };
  }
  if (tier === "4k") {
    return fps === 30
      ? {
          minBitrate: 7_000_000,
          startBitrate: 8_000_000,
          maxBitrate: 14_000_000,
        }
      : {
          minBitrate: 12_000_000,
          startBitrate: 12_000_000,
          maxBitrate: 25_000_000,
        };
  }
  // 1080p / 1920x1200 / Native FHD
  return fps === 30
    ? {
        minBitrate: 4_000_000,
        startBitrate: 5_000_000,
        maxBitrate: 8_000_000,
      }
    : {
        minBitrate: 8_000_000,
        startBitrate: 8_000_000,
        maxBitrate: 15_000_000,
      };
}

/**
 * Всегда используем `contentHint = "motion"` для демонстрации экрана, чтобы Chromium WebRTC
 * не переводил H.264/GPU энкодер в конференц-режим `is_screencast` с внутренним потолком 2.5 Мбит/с.
 */
export function resolveScreenContentHint(
  _config: StreamQualityConfig
): "motion" {
  void _config;
  return "motion";
}

export function getTargetBitrateMbps(
  resolution: StreamResolution,
  fps: StreamFps = 60,
  referenceDimensions?: { width: number; height: number } | null
): number {
  const { maxBitrate } = getDynamicStreamBitrates(
    resolution,
    fps,
    referenceDimensions
  );
  return Math.round((maxBitrate / 1_000_000) * 10) / 10;
}

export function getResolutionOptions(
  screenSize: PhysicalScreenSize = getPhysicalScreenResolution(),
  fps: StreamFps = 60
): ResolutionOption[] {
  const can1080 = isResolutionSupported("1080p", screenSize);
  const can2k = isResolutionSupported("2k", screenSize);
  const can4k = isResolutionSupported("4k", screenSize);

  return [
    {
      id: "native",
      label: "Нативное",
      sub: `Родное (${screenSize.width}×${screenSize.height})`,
      supported: true,
      defaultBitrateMbps: getTargetBitrateMbps("native", fps, screenSize),
    },
    {
      id: "1080p",
      label: "Full HD (1080p)",
      sub: can1080 ? "Без искажения пропорций" : UNSUPPORTED_MONITOR_HINT,
      supported: can1080,
      disabledReason: can1080 ? undefined : UNSUPPORTED_MONITOR_HINT,
      defaultBitrateMbps: getTargetBitrateMbps("1080p", fps),
    },
    {
      id: "2k",
      label: "2K (1440p)",
      sub: can2k ? "QHD высокая чёткость" : UNSUPPORTED_MONITOR_HINT,
      supported: can2k,
      disabledReason: can2k ? undefined : UNSUPPORTED_MONITOR_HINT,
      defaultBitrateMbps: getTargetBitrateMbps("2k", fps),
    },
    {
      id: "4k",
      label: "4K (2160p)",
      sub: can4k ? "Ultra HD" : UNSUPPORTED_MONITOR_HINT,
      supported: can4k,
      disabledReason: can4k ? undefined : UNSUPPORTED_MONITOR_HINT,
      defaultBitrateMbps: getTargetBitrateMbps("4k", fps),
    },
    {
      id: "720p",
      label: "HD (720p)",
      sub: "Экономия трафика",
      supported: true,
      defaultBitrateMbps: getTargetBitrateMbps("720p", fps),
    },
  ];
}

export function getResolutionLabel(resolution: StreamResolution): string {
  switch (resolution) {
    case "native":
      return "Нативное";
    case "1080p":
      return "1080p";
    case "2k":
      return "2K (1440p)";
    case "4k":
      return "4K (2160p)";
    case "720p":
      return "720p";
  }
}

export function sanitizeStreamConfig(
  raw: Partial<Omit<StreamQualityConfig, "resolution" | "fps">> & {
    resolution?: string;
    fps?: number;
  }
): StreamQualityConfig {
  const screenSize = getPhysicalScreenResolution();

  let res: StreamResolution = DEFAULT_STREAM_CONFIG.resolution;
  const rawRes: string | undefined = raw.resolution;
  if (rawRes === "1440p") {
    res = "2k";
  } else if (rawRes === "2160p") {
    res = "4k";
  } else if (
    rawRes === "native" ||
    rawRes === "1080p" ||
    rawRes === "2k" ||
    rawRes === "4k" ||
    rawRes === "720p"
  ) {
    res = rawRes;
  }

  if (!isResolutionSupported(res, screenSize)) {
    res = "native";
  }

  const validEncoders: StreamEncoderPreference[] = [
    "auto",
    "gpu_h264",
    "gpu_av1_vp9",
    "cpu_vp8",
  ];
  const encoder: StreamEncoderPreference =
    raw.encoder && validEncoders.includes(raw.encoder)
      ? raw.encoder
      : DEFAULT_STREAM_CONFIG.encoder;

  const fps: StreamFps = raw.fps === 30 ? 30 : 60;
  const priority = raw.priority === "clarity" ? "clarity" : "smoothness";
  const cbr = getDynamicStreamBitrates(res, fps, screenSize);
  const minAllowedMbps = Math.round((cbr.minBitrate / 1_000_000) * 10) / 10;
  const defaultMbps = getTargetBitrateMbps(res, fps, screenSize);
  const bitrateMbps =
    typeof raw.bitrateMbps === "number" && Number.isFinite(raw.bitrateMbps)
      ? Math.max(
          minAllowedMbps,
          Math.min(defaultMbps, Math.round(raw.bitrateMbps * 10) / 10)
        )
      : defaultMbps;

  return {
    resolution: res,
    fps,
    bitrateMbps,
    priority,
    encoder,
    includeAudio:
      typeof raw.includeAudio === "boolean"
        ? raw.includeAudio
        : DEFAULT_STREAM_CONFIG.includeAudio,
  };
}

function getTargetHeight(resolution: StreamResolution): number | null {
  switch (resolution) {
    case "native":
      return null;
    case "720p":
      return 720;
    case "1080p":
      return 1080;
    case "2k":
      return 1440;
    case "4k":
      return 2160;
  }
}

export function resolveLockedTargetDimensions(
  resolution: StreamResolution,
  trackSettings?: MediaTrackSettings
): { width: number; height: number } {
  const screen = getPhysicalScreenResolution();
  const baseWidth =
    trackSettings?.width && trackSettings.width >= 320
      ? Math.round(trackSettings.width)
      : screen.width;
  const baseHeight =
    trackSettings?.height && trackSettings.height >= 240
      ? Math.round(trackSettings.height)
      : screen.height;

  const targetHeight = getTargetHeight(resolution);
  if (targetHeight === null) {
    return {
      width: Math.max(320, baseWidth - (baseWidth % 2)),
      height: Math.max(240, baseHeight - (baseHeight % 2)),
    };
  }

  const aspect = baseHeight > 0 ? baseWidth / baseHeight : 16 / 9;
  const rawWidth = Math.round(targetHeight * aspect);
  const evenWidth = Math.max(320, rawWidth - (rawWidth % 2));
  return {
    width: evenWidth,
    height: targetHeight,
  };
}

/**
 * Принудительно блокирует разрешение и FPS видеотрека (`resizeMode: "none"`, `exact` с фолбэком на `ideal`),
 * чтобы WebRTC физически не мог менять разрешение при сворачивании/открытии окон и Alt+Tab.
 */
export async function applyLockedTrackConstraints(
  videoTrack: MediaStreamTrack,
  config: StreamQualityConfig,
  lockedSize?: { width: number; height: number }
): Promise<{ width: number; height: number }> {
  videoTrack.contentHint = resolveScreenContentHint(config);
  const settings = videoTrack.getSettings();
  const target =
    lockedSize ?? resolveLockedTargetDimensions(config.resolution, settings);

  const exactConstraints: ChromiumVideoTrackConstraints = {
    width: { exact: target.width },
    height: { exact: target.height },
    frameRate: { ideal: config.fps, max: config.fps },
    resizeMode: "none",
  };

  try {
    await videoTrack.applyConstraints(exactConstraints);
    return target;
  } catch {
    const idealConstraints: ChromiumVideoTrackConstraints = {
      width: { ideal: target.width },
      height: { ideal: target.height },
      frameRate: { ideal: config.fps, max: config.fps },
      resizeMode: "none",
    };
    try {
      await videoTrack.applyConstraints(idealConstraints);
    } catch {
      try {
        await videoTrack.applyConstraints({
          frameRate: { ideal: config.fps, max: config.fps },
        });
      } catch (err) {
        console.warn("[ScreenCapture] Track constraint fallback failed:", err);
      }
    }
    const after = videoTrack.getSettings();
    return {
      width: after.width ? Math.round(after.width) : target.width,
      height: after.height ? Math.round(after.height) : target.height,
    };
  }
}

function isUserCancelDisplayPickerError(err: unknown): boolean {
  if (!(err instanceof DOMException) && !(err instanceof Error)) {
    return false;
  }
  if (err.name !== "NotAllowedError") {
    return false;
  }
  const msg = (err.message ?? "").toLowerCase();
  if (
    msg.includes("by system") ||
    msg.includes("audio") ||
    msg.includes("sound") ||
    msg.includes("wasapi")
  ) {
    return false;
  }
  return true;
}

export async function captureScreenStream(
  config: StreamQualityConfig
): Promise<CapturedScreenResult> {
  const safeConfig = sanitizeStreamConfig(config);
  const preTarget = resolveLockedTargetDimensions(safeConfig.resolution);

  // Спецификация W3C и WebView2/Chromium запрещают свойство `min` в getDisplayMedia — используем только ideal/max
  const videoConstraints: ChromiumVideoTrackConstraints =
    safeConfig.resolution === "native"
      ? {
          frameRate: { ideal: safeConfig.fps, max: safeConfig.fps },
          resizeMode: "none",
        }
      : {
          width: { ideal: preTarget.width, max: preTarget.width },
          height: { ideal: preTarget.height, max: preTarget.height },
          frameRate: { ideal: safeConfig.fps, max: safeConfig.fps },
          resizeMode: "none",
        };

  const baseOptions: ChromiumDisplayMediaOptions = {
    video: videoConstraints,
    audio: false,
    systemAudio: "exclude",
    surfaceSwitching: "include",
    selfBrowserSurface: "exclude",
    preferCurrentTab: false,
  };

  let stream: MediaStream;
  let audioFallback = false;

  // Сбрасываем возможный предыдущий нативный WASAPI loopback перед новым захватом
  stopNativeSystemAudioTrack();

  if (safeConfig.includeAudio) {
    // Без жёстких sampleRate / channelCount (вызывают "Could not start audio source" на 44.1/96 kHz и Spatial Audio драйверах Windows)
    const withAudioOptions: ChromiumDisplayMediaOptions = {
      ...baseOptions,
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      systemAudio: "include",
    };

    try {
      stream = await navigator.mediaDevices.getDisplayMedia(withAudioOptions);
    } catch (err) {
      if (isUserCancelDisplayPickerError(err)) {
        throw err;
      }
      console.warn(
        "[ScreenCapture] getDisplayMedia со звуком системы не удался, переходим на видео + WASAPI fallback:",
        err
      );
      blackBox.logEvent("SCREEN_CAPTURE_AUDIO_FALLBACK", {
        error: err instanceof Error ? err.message : String(err),
      });
      stream = await navigator.mediaDevices.getDisplayMedia(baseOptions);
    }

    // Если WebView2 не отдал системный звук (ошибка аудиоисточника или захват отдельного окна) —
    // прозрачно подключаем нативный WASAPI Loopback из Rust без прерывания видеотрека
    if (stream.getAudioTracks().length === 0) {
      const nativeAudioTrack = await startNativeSystemAudioTrack();
      if (nativeAudioTrack) {
        stream.addTrack(nativeAudioTrack);
        audioFallback = false;
      } else {
        audioFallback = true;
      }
    }
  } else {
    stream = await navigator.mediaDevices.getDisplayMedia(baseOptions);
  }

  const videoTrack = stream.getVideoTracks()[0];
  if (videoTrack) {
    await applyLockedTrackConstraints(videoTrack, safeConfig);
  }

  return { stream, audioFallback };
}

function codecMimePriority(
  mimeType: string,
  encoder: StreamEncoderPreference
): number {
  const lower = mimeType.toLowerCase();
  const isAux =
    lower === "video/rtx" ||
    lower === "video/red" ||
    lower === "video/ulpfec" ||
    lower === "video/flexfec-03";
  if (isAux) return 90;

  switch (encoder) {
    case "gpu_h264":
      if (lower === "video/h264") return 0;
      if (lower === "video/av1") return 10;
      if (lower === "video/vp9") return 11;
      if (lower === "video/vp8") return 12;
      return 30;
    case "gpu_av1_vp9":
      if (lower === "video/av1") return 0;
      if (lower === "video/vp9") return 1;
      if (lower === "video/h264") return 10;
      if (lower === "video/vp8") return 12;
      return 30;
    case "cpu_vp8":
      if (lower === "video/vp8") return 0;
      if (lower === "video/vp9") return 10;
      if (lower === "video/h264") return 11;
      if (lower === "video/av1") return 12;
      return 30;
    case "auto":
    default:
      if (lower === "video/h264") return 0;
      if (lower === "video/av1") return 1;
      if (lower === "video/vp9") return 2;
      if (lower === "video/vp8") return 3;
      return 30;
  }
}

export function applyVideoCodecPreferences(
  pc: RTCPeerConnection,
  sender: RTCRtpSender,
  encoder: StreamEncoderPreference
): void {
  if (
    typeof RTCRtpSender === "undefined" ||
    typeof RTCRtpSender.getCapabilities !== "function"
  ) {
    return;
  }

  const transceiver = pc.getTransceivers().find((t) => t.sender === sender);
  if (!transceiver || typeof transceiver.setCodecPreferences !== "function") {
    return;
  }

  const capabilities = RTCRtpSender.getCapabilities("video");
  if (!capabilities?.codecs || capabilities.codecs.length === 0) {
    return;
  }

  const ordered = [...capabilities.codecs].sort((a, b) => {
    const diff =
      codecMimePriority(a.mimeType, encoder) -
      codecMimePriority(b.mimeType, encoder);
    if (diff !== 0) return diff;
    if (
      a.mimeType.toLowerCase() === "video/h264" &&
      b.mimeType.toLowerCase() === "video/h264"
    ) {
      const aHigh = (a.sdpFmtpLine ?? "").includes("profile-level-id=640")
        ? 0
        : (a.sdpFmtpLine ?? "").includes("profile-level-id=42e0")
          ? 1
          : 2;
      const bHigh = (b.sdpFmtpLine ?? "").includes("profile-level-id=640")
        ? 0
        : (b.sdpFmtpLine ?? "").includes("profile-level-id=42e0")
          ? 1
          : 2;
      return aHigh - bHigh;
    }
    return 0;
  });

  try {
    transceiver.setCodecPreferences(ordered);
  } catch (err) {
    console.warn("[WebRTC] setCodecPreferences fallback:", err);
  }
}

export async function applyLiveScreenTrackConstraints(
  stream: MediaStream,
  config: StreamQualityConfig
): Promise<{ width: number; height: number } | null> {
  const videoTrack = stream.getVideoTracks()[0];
  if (!videoTrack || videoTrack.readyState !== "live") return null;
  return applyLockedTrackConstraints(videoTrack, config);
}

export function computeEffectiveScreenSenderTargets(
  config: StreamQualityConfig,
  options: ScreenSenderTuneOptions = {}
): {
  minBitrate: number;
  startBitrate: number;
  maxBitrate: number;
  maxFramerate: number;
  scaleResolutionDownBy: number;
  degradationPreference: RTCDegradationPreference;
} {
  const preset = getDynamicStreamBitrates(
    config.resolution,
    config.fps,
    options.referenceDimensions
  );

  let resolvedMaxBitrate = preset.maxBitrate;
  let resolvedMinBitrate = preset.minBitrate;
  let resolvedStartBitrate = preset.startBitrate;

  if (options.isRelay) {
    // При TURN relay ограничиваем пик, чтобы не провоцировать потерю пакетов и рост RTT
    const relayCap = config.fps === 30 ? 6_000_000 : 10_000_000;
    resolvedMaxBitrate = Math.min(preset.maxBitrate, relayCap);
    resolvedMinBitrate = Math.min(
      preset.minBitrate,
      Math.max(1_500_000, Math.round(resolvedMaxBitrate * 0.5))
    );
    resolvedStartBitrate = Math.min(
      resolvedMaxBitrate,
      Math.max(resolvedMinBitrate, Math.round(resolvedMaxBitrate * 0.65))
    );
  }

  const requestedScale = options.maxScaleDown ?? 1.0;
  const scaleResolutionDownBy = Math.max(
    1.0,
    Math.min(MAX_SCALE_RESOLUTION_DOWN_BY, requestedScale)
  );

  // Для всех режимов демонстрации экрана жёстко удерживаем приоритет плавности (60/30 FPS)
  const degradationPreference: RTCDegradationPreference = "maintain-framerate";

  return {
    minBitrate: resolvedMinBitrate,
    startBitrate: resolvedStartBitrate,
    maxBitrate: resolvedMaxBitrate,
    maxFramerate: config.fps,
    scaleResolutionDownBy,
    degradationPreference,
  };
}

/**
 * Применяет стабилизированные параметры энкодера демонстрации экрана:
 * - плавный ramp-up битрейта без перегруза BWE на старте,
 * - жёсткий предел масштабирования scaleResolutionDownBy <= 2.0 и защита от падения в 320x200,
 * - корректный degradationPreference ("maintain-framerate" / "balanced" / "maintain-resolution").
 */
export async function applyScreenVideoSenderParameters(
  sender: RTCRtpSender,
  config: StreamQualityConfig,
  options: ScreenSenderTuneOptions = {}
): Promise<void> {
  const params = sender.getParameters();
  if (!params.encodings || params.encodings.length === 0) {
    params.encodings = [{}];
  }

  const target = computeEffectiveScreenSenderTargets(config, options);
  const encoding = params.encodings[0] as ChromiumRtpEncodingParameters;
  encoding.minBitrate = target.minBitrate;
  encoding.maxBitrate = target.maxBitrate;
  encoding.maxFramerate = target.maxFramerate;
  encoding.scaleResolutionDownBy = target.scaleResolutionDownBy;
  encoding.priority = "high";
  encoding.networkPriority = "high";

  params.degradationPreference = target.degradationPreference;

  try {
    await sender.setParameters(params);
  } catch {
    delete encoding.networkPriority;
    try {
      await sender.setParameters(params);
    } catch {
      delete encoding.minBitrate;
      try {
        await sender.setParameters(params);
      } catch (err) {
        console.warn("[WebRTC] Failed to set screen video parameters:", err);
      }
    }
  }
}

/**
 * Максимальный сетевой приоритет для голоса микрофона, чтобы видеострим 20–25 Мбит/с
 * никогда не вытеснял пакеты Opus в P2P/TURN канале.
 */
export async function applyVoiceSenderParameters(
  sender: RTCRtpSender,
  opusBitrateKbps: number
): Promise<void> {
  const params = sender.getParameters();
  if (!params.encodings || params.encodings.length === 0) {
    params.encodings = [{}];
  }
  const encoding = params.encodings[0] as ChromiumRtpEncodingParameters;
  encoding.maxBitrate = Math.max(64_000, Math.min(160_000, opusBitrateKbps * 1_000));
  encoding.priority = "high";
  encoding.networkPriority = "high";

  try {
    await sender.setParameters(params);
  } catch {
    delete encoding.networkPriority;
    try {
      await sender.setParameters(params);
    } catch (err) {
      console.warn("[WebRTC] Failed to set voice sender priority:", err);
    }
  }
}

export async function applyScreenAudioSenderParameters(
  sender: RTCRtpSender
): Promise<void> {
  const params = sender.getParameters();
  if (!params.encodings || params.encodings.length === 0) {
    params.encodings = [{}];
  }
  const encoding = params.encodings[0] as ChromiumRtpEncodingParameters;
  if (encoding) {
    encoding.maxBitrate = 192_000;
    encoding.priority = "medium";
    encoding.networkPriority = "medium";
  }
  try {
    await sender.setParameters(params);
  } catch {
    if (encoding) {
      delete encoding.networkPriority;
    }
    try {
      await sender.setParameters(params);
    } catch (err) {
      console.warn("[WebRTC] Failed to set screen audio parameters:", err);
    }
  }
}

/**
 * Проверяет, не сбросил ли WebView2/WebRTC параметры фиксатора после Alt+Tab/сворачивания окон
 * или просадки BWE, и восстанавливает потолок битрейта, плавный ramp-up и нижний порог разрешения.
 */
export async function enforceScreenLockIfDrifted(
  sender: RTCRtpSender,
  config: StreamQualityConfig,
  videoTrack: MediaStreamTrack | null,
  lockedSize: { width: number; height: number } | null,
  options: ScreenSenderTuneOptions = {}
): Promise<boolean> {
  let restored = false;

  try {
    const params = sender.getParameters();
    const enc = params.encodings?.[0] as ChromiumRtpEncodingParameters | undefined;
    const target = computeEffectiveScreenSenderTargets(config, options);
    const scaleDrifted =
      enc?.scaleResolutionDownBy !== undefined &&
      (enc.scaleResolutionDownBy > MAX_SCALE_RESOLUTION_DOWN_BY ||
        Math.abs(enc.scaleResolutionDownBy - target.scaleResolutionDownBy) > 0.05);
    const fpsDrifted = enc?.maxFramerate !== target.maxFramerate;
    const maxDrifted =
      enc?.maxBitrate === undefined ||
      Math.abs(enc.maxBitrate - target.maxBitrate) > 400_000;
    const degDrifted = params.degradationPreference !== target.degradationPreference;

    if (!enc || scaleDrifted || fpsDrifted || maxDrifted || degDrifted) {
      await applyScreenVideoSenderParameters(sender, config, options);
      restored = true;
    }
  } catch (err) {
    console.warn("[ScreenWatchdog] getParameters check warning:", err);
  }

  if (videoTrack && videoTrack.readyState === "live" && lockedSize) {
    const expectedHint = resolveScreenContentHint(config);
    if (videoTrack.contentHint !== expectedHint) {
      videoTrack.contentHint = expectedHint;
    }
    const settings = videoTrack.getSettings();
    const widthDrifted =
      typeof settings.width === "number" &&
      Math.abs(settings.width - lockedSize.width) > 16;
    const heightDrifted =
      typeof settings.height === "number" &&
      Math.abs(settings.height - lockedSize.height) > 16;
    const trackFpsDrifted =
      typeof settings.frameRate === "number" &&
      settings.frameRate > 0 &&
      settings.frameRate < config.fps - 6;

    if (widthDrifted || heightDrifted || trackFpsDrifted) {
      await applyLockedTrackConstraints(videoTrack, config, lockedSize);
      restored = true;
    }
  }

  return restored;
}

function normalizeCodecName(rawMime: string | undefined): string {
  if (!rawMime) return "H264";
  const cleaned = rawMime.replace(/^video\//i, "").toUpperCase();
  if (cleaned.includes("H264") || cleaned.includes("AVC")) return "H264";
  if (cleaned.includes("AV1")) return "AV1";
  if (cleaned.includes("VP9")) return "VP9";
  if (cleaned.includes("VP8")) return "VP8";
  if (cleaned.includes("H265") || cleaned.includes("HEVC")) return "H265";
  return cleaned;
}

function detectHardwareMode(
  implementation: string,
  codec: string
): "GPU" | "CPU" {
  const lower = implementation.toLowerCase();
  if (
    lower.includes("libvpx") ||
    lower.includes("openh264") ||
    lower.includes("libaom") ||
    lower.includes("ffmpeg") ||
    lower.includes("dav1d") ||
    lower.includes("software") ||
    lower.includes("cpu")
  ) {
    return "CPU";
  }
  if (
    lower.includes("mediafoundation") ||
    lower.includes("external") ||
    lower.includes("nvenc") ||
    lower.includes("nvdec") ||
    lower.includes("vcn") ||
    lower.includes("amf") ||
    lower.includes("qsv") ||
    lower.includes("d3d") ||
    lower.includes("mojo") ||
    lower.includes("hardware") ||
    lower.includes("vaapi") ||
    lower.includes("videotoolbox")
  ) {
    return "GPU";
  }
  return codec === "VP8" ? "CPU" : "GPU";
}

export type PeerCandidateType = "host" | "srflx" | "relay" | "unknown";

function normalizePeerCandidateType(raw: string | undefined): PeerCandidateType {
  if (!raw) return "unknown";
  const lower = raw.toLowerCase();
  if (lower === "relay") return "relay";
  if (lower === "srflx" || lower === "prflx") return "srflx";
  if (lower === "host") return "host";
  return "unknown";
}

export function extractActiveCandidatePairMetrics(stats: RTCStatsReport): {
  rttMs: number;
  candidateType: PeerCandidateType;
  transportType: "p2p" | "turn" | "unknown";
} {
  const localCandidates = new Map<string, string>();
  const remoteCandidates = new Map<string, string>();
  let selectedPairId = "";

  stats.forEach((report) => {
    if (
      report.type === "local-candidate" &&
      typeof report.candidateType === "string"
    ) {
      localCandidates.set(report.id, report.candidateType);
    } else if (
      report.type === "remote-candidate" &&
      typeof report.candidateType === "string"
    ) {
      remoteCandidates.set(report.id, report.candidateType);
    } else if (
      report.type === "transport" &&
      typeof report.selectedCandidatePairId === "string" &&
      report.selectedCandidatePairId.length > 0
    ) {
      selectedPairId = report.selectedCandidatePairId;
    }
  });

  let bestPair: Record<string, unknown> | null = null;
  let bestScore = -1;

  stats.forEach((rawReport) => {
    const report = rawReport as Record<string, unknown>;
    if (report.type !== "candidate-pair") return;
    const isExactSelected = selectedPairId.length > 0 && report.id === selectedPairId;
    const isSelected = report.selected === true;
    const isNominated = report.nominated === true;
    const isSucceeded = report.state === "succeeded";
    if (!isExactSelected && !isSelected && !isNominated && !isSucceeded) return;

    const score =
      (isExactSelected ? 1000 : 0) +
      (isSelected ? 400 : 0) +
      (isNominated ? 200 : 0) +
      (isSucceeded ? 100 : 0) +
      (typeof report.currentRoundTripTime === "number" ? 10 : 0);

    if (score > bestScore) {
      bestScore = score;
      bestPair = report;
    }
  });

  if (!bestPair) {
    return { rttMs: 0, candidateType: "unknown", transportType: "unknown" };
  }

  const pair = bestPair as Record<string, unknown>;
  const rttMs =
    typeof pair.currentRoundTripTime === "number" &&
    Number.isFinite(pair.currentRoundTripTime)
      ? Math.round(pair.currentRoundTripTime * 1_000)
      : 0;
  const localType = normalizePeerCandidateType(
    localCandidates.get(String(pair.localCandidateId ?? ""))
  );
  const remoteType = normalizePeerCandidateType(
    remoteCandidates.get(String(pair.remoteCandidateId ?? ""))
  );
  const candidateType: PeerCandidateType =
    localType === "relay" || remoteType === "relay"
      ? "relay"
      : localType !== "unknown"
        ? localType
        : remoteType;
  const transportType: "p2p" | "turn" | "unknown" =
    candidateType === "relay"
      ? "turn"
      : candidateType === "unknown"
        ? "unknown"
        : "p2p";

  return { rttMs, candidateType, transportType };
}

export async function collectPeerLinkMetrics(pc: RTCPeerConnection): Promise<{
  rttMs: number;
  candidateType: PeerCandidateType;
  transportType: "p2p" | "turn" | "unknown";
}> {
  if (pc.signalingState === "closed") {
    return { rttMs: 0, candidateType: "unknown", transportType: "unknown" };
  }
  const stats = await pc.getStats();
  return extractActiveCandidatePairMetrics(stats);
}

export async function collectStreamTelemetry(
  pc: RTCPeerConnection,
  direction: "inbound" | "outbound",
  previous: StatsSnapshot | null
): Promise<{
  telemetry: StreamTelemetry;
  qualityLimitationReason: string;
  candidateType: PeerCandidateType;
  nextSnapshot: StatsSnapshot | null;
}> {
  const stats = await pc.getStats();
  const codecs = new Map<string, string>();
  const linkMetrics = extractActiveCandidatePairMetrics(stats);

  let width = 0;
  let height = 0;
  let fps = 0;
  let bytes = 0;
  let timestamp = 0;
  let codecId = "";
  let implementation = "";
  let qualityLimitationReason = "none";
  let bestScore = -1;

  stats.forEach((report) => {
    if (report.type === "codec" && typeof report.mimeType === "string") {
      codecs.set(report.id, report.mimeType);
    }
  });

  const targetType = direction === "inbound" ? "inbound-rtp" : "outbound-rtp";

  stats.forEach((report) => {
    if (report.type === targetType && report.kind === "video") {
      const reportBytes = Number(
        direction === "inbound"
          ? (report.bytesReceived ?? 0)
          : (report.bytesSent ?? 0)
      );
      const reportWidth = Number(report.frameWidth ?? 0);
      const reportHeight = Number(report.frameHeight ?? 0);
      const reportFps = Math.round(Number(report.framesPerSecond ?? 0));
      const reportTs = Number(report.timestamp ?? 0);
      const isActive = report.active !== false;

      const score =
        (isActive ? 1_000_000_000 : 0) +
        (reportWidth > 0 ? 100_000_000 : 0) +
        reportBytes;

      if (score > bestScore) {
        bestScore = score;
        width = reportWidth;
        height = reportHeight;
        fps = reportFps;
        bytes = reportBytes;
        timestamp = reportTs;
        codecId = String(report.codecId ?? "");
        const impl =
          direction === "inbound"
            ? report.decoderImplementation
            : report.encoderImplementation;
        implementation = typeof impl === "string" ? impl : "";
        if (typeof report.qualityLimitationReason === "string") {
          qualityLimitationReason = report.qualityLimitationReason;
        }
      }
    }
  });

  let bitrateMbps = 0;
  if (previous && timestamp > previous.timestamp && bytes >= previous.bytes) {
    const deltaMs = timestamp - previous.timestamp;
    const deltaBytes = bytes - previous.bytes;
    if (deltaMs > 0) {
      bitrateMbps = Math.round(((deltaBytes * 8) / (deltaMs * 1_000)) * 10) / 10;
    }
  }

  const codec = normalizeCodecName(codecs.get(codecId));
  const hardwareMode = detectHardwareMode(implementation, codec);

  return {
    telemetry: {
      width,
      height,
      fps,
      bitrateMbps,
      codec,
      implementation: implementation || hardwareMode,
      hardwareMode,
      rttMs: linkMetrics.rttMs,
      transportType: linkMetrics.transportType,
    },
    qualityLimitationReason,
    candidateType: linkMetrics.candidateType,
    nextSnapshot: timestamp > 0 && bytes >= 0 ? { bytes, timestamp } : previous,
  };
}
