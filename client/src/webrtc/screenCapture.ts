import { blackBox, formatDiagnosticError } from "../features/diagnostics/blackBox";
import {
  startNativeStreamSession,
  stopNativeStreamSession,
  type NativeEncodedFrame,
} from "../features/video/nativeStreamBridge";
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
} from "../types/app";

export interface CapturedScreenResult {
  stream: MediaStream;
  audioFallback: boolean;
  captureMethod: string;
  encoderName: string;
  encoderFriendlyName: string;
  audioMode: string | null;
  selfPidExcluded: boolean;
}

export interface DynamicStreamBitrates {
  minBitrate: number;
  startBitrate: number;
  maxBitrate: number;
}

interface ChromiumRtpEncodingParameters extends RTCRtpEncodingParameters {
  networkPriority?: "very-low" | "low" | "medium" | "high";
  minBitrate?: number;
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
    label: "Авто (Рекомендуется — Аппаратный GPU + автофолбэк)",
    shortLabel: "Авто (GPU)",
    description:
      "Автовыбор NVENC / AMD AMF / Intel QuickSync с автоматическим откатом на Software",
  },
  {
    id: "nvenc",
    label: "NVIDIA NVENC (H.264 GPU)",
    shortLabel: "NVIDIA NVENC",
    description: "Аппаратное кодирование на видеокартах NVIDIA GeForce / RTX",
  },
  {
    id: "amf",
    label: "AMD AMF / VCN (H.264 GPU)",
    shortLabel: "AMD AMF",
    description: "Аппаратное кодирование на видеокартах AMD Radeon RX",
  },
  {
    id: "qsv",
    label: "Intel QuickSync (H.264 GPU)",
    shortLabel: "Intel QSV",
    description: "Аппаратное кодирование на графике Intel Arc / Iris / UHD",
  },
  {
    id: "software",
    label: "Software H.264 (CPU — Совместимость)",
    shortLabel: "Software CPU",
    description:
      "Программный H.264 энкодер Windows Media Foundation на процессоре",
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
 * Сетка битрейтов для нативного Rust-движка (H.264 High + VBV 0.5с + плавный ABR вниз на слабых каналах):
 * - 720p @ 60 FPS: 4..8 Mbps (30 FPS: 2..5 Mbps)
 * - 1080p / FullHD+ @ 60 FPS: 6..20 Mbps (30 FPS: 4..12 Mbps)
 * - 2K @ 60 FPS: 8..20 Mbps (30 FPS: 5..15 Mbps)
 * - 4K @ 60 FPS: 10..20 Mbps (30 FPS: 7..18 Mbps)
 */
export function getDynamicStreamBitrates(
  resolution: StreamResolution,
  fps: StreamFps = 60,
  referenceDimensions?: { width: number; height: number } | null
): DynamicStreamBitrates {
  const tier = resolveStreamPresetTier(resolution, referenceDimensions);
  if (tier === "720p") {
    return fps === 30
      ? { minBitrate: 2_000_000, startBitrate: 3_500_000, maxBitrate: 5_000_000 }
      : { minBitrate: 4_000_000, startBitrate: 6_000_000, maxBitrate: 8_000_000 };
  }
  if (tier === "2k") {
    return fps === 30
      ? { minBitrate: 5_000_000, startBitrate: 10_000_000, maxBitrate: 15_000_000 }
      : { minBitrate: 8_000_000, startBitrate: 16_000_000, maxBitrate: 20_000_000 };
  }
  if (tier === "4k") {
    return fps === 30
      ? { minBitrate: 7_000_000, startBitrate: 12_000_000, maxBitrate: 18_000_000 }
      : { minBitrate: 10_000_000, startBitrate: 18_000_000, maxBitrate: 20_000_000 };
  }
  // 1080p / Native FHD+
  return fps === 30
    ? { minBitrate: 4_000_000, startBitrate: 8_000_000, maxBitrate: 12_000_000 }
    : { minBitrate: 6_000_000, startBitrate: 15_000_000, maxBitrate: 20_000_000 };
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
      sub: can1080 ? "Высокая чёткость 60 FPS (до 20 Мбит/с)" : UNSUPPORTED_MONITOR_HINT,
      supported: can1080,
      disabledReason: can1080 ? undefined : UNSUPPORTED_MONITOR_HINT,
      defaultBitrateMbps: getTargetBitrateMbps("1080p", fps),
    },
    {
      id: "2k",
      label: "2K (1440p)",
      sub: can2k ? "QHD высокая чёткость (до 20 Мбит/с)" : UNSUPPORTED_MONITOR_HINT,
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
      sub: "Максимальная стабильность при слабом канале",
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

export function getSourceDimensionsFromConfig(
  config?: { sourceWidth?: number | null; sourceHeight?: number | null } | null,
  fallback: PhysicalScreenSize = getPhysicalScreenResolution()
): PhysicalScreenSize {
  if (
    typeof config?.sourceWidth === "number" &&
    Number.isFinite(config.sourceWidth) &&
    config.sourceWidth >= 320 &&
    typeof config?.sourceHeight === "number" &&
    Number.isFinite(config.sourceHeight) &&
    config.sourceHeight >= 240
  ) {
    return {
      width: Math.round(config.sourceWidth),
      height: Math.round(config.sourceHeight),
    };
  }
  return fallback;
}

export function sanitizeStreamConfig(
  raw: Partial<Omit<StreamQualityConfig, "resolution" | "fps" | "encoder">> & {
    resolution?: string;
    fps?: number;
    encoder?: string;
  },
  overrideSourceSize?: PhysicalScreenSize | null
): StreamQualityConfig {
  // Используем реальные размеры выбранного монитора/окна вместо window.screen.width (Audit 3.2)
  const screenSize =
    overrideSourceSize &&
    overrideSourceSize.width >= 320 &&
    overrideSourceSize.height >= 240
      ? overrideSourceSize
      : getSourceDimensionsFromConfig(raw, getPhysicalScreenResolution());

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

  // Миграция устаревших значений кодировщика v1.x в нативные Rust-профили v2.0
  let encoder: StreamEncoderPreference = DEFAULT_STREAM_CONFIG.encoder;
  if (
    raw.encoder === "auto" ||
    raw.encoder === "nvenc" ||
    raw.encoder === "amf" ||
    raw.encoder === "qsv" ||
    raw.encoder === "software"
  ) {
    encoder = raw.encoder;
  } else if (raw.encoder === "cpu_vp8") {
    encoder = "software";
  }

  const fps: StreamFps = raw.fps === 30 ? 30 : 60;
  const priority = raw.priority === "clarity" ? "clarity" : "smoothness";
  const cbr = getDynamicStreamBitrates(res, fps, screenSize);
  const minAllowedMbps = Math.round((cbr.minBitrate / 1_000_000) * 10) / 10;
  const defaultMbps = getTargetBitrateMbps(res, fps, screenSize);
  const bitrateMbps =
    typeof raw.bitrateMbps === "number" && Number.isFinite(raw.bitrateMbps)
      ? Math.max(
          minAllowedMbps,
          Math.min(20, Math.round(raw.bitrateMbps * 10) / 10)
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
    sourceKind: raw.sourceKind === "window" ? "window" : "monitor",
    sourceId: typeof raw.sourceId === "string" ? raw.sourceId : undefined,
    sourceName: typeof raw.sourceName === "string" ? raw.sourceName : undefined,
    hwnd: typeof raw.hwnd === "number" ? raw.hwnd : null,
    hmonitor: typeof raw.hmonitor === "number" ? raw.hmonitor : null,
    targetPid: typeof raw.targetPid === "number" ? raw.targetPid : null,
    sourceWidth:
      typeof raw.sourceWidth === "number" && raw.sourceWidth >= 320
        ? Math.round(raw.sourceWidth)
        : null,
    sourceHeight:
      typeof raw.sourceHeight === "number" && raw.sourceHeight >= 240
        ? Math.round(raw.sourceHeight)
        : null,
  };
}

function getTargetBounds(
  resolution: StreamResolution
): { maxWidth: number; maxHeight: number } | null {
  switch (resolution) {
    case "native":
      return null;
    case "720p":
      return { maxWidth: 1280, maxHeight: 720 };
    case "1080p":
      return { maxWidth: 1920, maxHeight: 1080 };
    case "2k":
      return { maxWidth: 2560, maxHeight: 1440 };
    case "4k":
      return { maxWidth: 3840, maxHeight: 2160 };
  }
}

export function resolveLockedTargetDimensions(
  resolution: StreamResolution,
  sourceSize?: { width?: number | null; height?: number | null } | null
): { width: number; height: number } {
  const screen = getPhysicalScreenResolution();
  const baseWidth =
    sourceSize?.width && sourceSize.width >= 320
      ? Math.round(sourceSize.width)
      : screen.width;
  const baseHeight =
    sourceSize?.height && sourceSize.height >= 240
      ? Math.round(sourceSize.height)
      : screen.height;

  const bounds = getTargetBounds(resolution);
  if (bounds === null) {
    // Нативное разрешение: сохраняем реальный aspect ratio выбранного монитора (вкл. 21:9 и 4K), чётные стороны
    const cappedScale = Math.min(1, 3840 / baseWidth, 2160 / baseHeight);
    const outW = Math.round(baseWidth * cappedScale);
    const outH = Math.round(baseHeight * cappedScale);
    return {
      width: Math.max(640, outW - (outW % 2)),
      height: Math.max(360, outH - (outH % 2)),
    };
  }

  // Fit-inside масштабирование с сохранением точного aspect ratio (включая 21:9 / 3440x1440 -> 2560x1072, Audit 3.2)
  const scale = Math.min(
    1,
    bounds.maxWidth / Math.max(1, baseWidth),
    bounds.maxHeight / Math.max(1, baseHeight)
  );
  const rawW = Math.round(baseWidth * scale);
  const rawH = Math.round(baseHeight * scale);
  return {
    width: Math.max(640, rawW - (rawW % 2)),
    height: Math.max(360, rawH - (rawH % 2)),
  };
}

/**
 * Запускает 100% нативный Rust-захват экрана/окна (WGC / DXGI Desktop Duplication + MF H.264)
 * и изолированный захват системного/игрового звука через WASAPI Process Loopback
 * с обязательным исключением PID процесса Andromeda (защита от эха собеседника).
 */
export async function captureNativeScreenStream(
  config: StreamQualityConfig,
  onEncodedFrame: (frame: NativeEncodedFrame) => void,
  networkContext?: { isRelay?: boolean; viewerCount?: number }
): Promise<CapturedScreenResult> {
  const sourceSize = getSourceDimensionsFromConfig(config);
  const safeConfig = sanitizeStreamConfig(config, sourceSize);
  const targetDimensions = resolveLockedTargetDimensions(
    safeConfig.resolution,
    sourceSize
  );

  stopNativeSystemAudioTrack();
  stopNativeStreamSession();

  const { previewStream, startInfo } = await startNativeStreamSession(
    safeConfig,
    targetDimensions,
    onEncodedFrame,
    networkContext
  );

  let audioFallback = false;
  let audioMode: string | null = null;
  let selfPidExcluded = false;

  if (safeConfig.includeAudio) {
    const targetPid =
      safeConfig.sourceKind === "window" ? (safeConfig.targetPid ?? null) : null;
    const nativeAudio = await startNativeSystemAudioTrack(targetPid);
    if (nativeAudio) {
      previewStream.addTrack(nativeAudio.track);
      audioMode = nativeAudio.info.mode;
      selfPidExcluded = nativeAudio.info.selfPidExcluded;
    } else {
      audioFallback = true;
      blackBox.logRustAudio(
        "WARN",
        "WASAPI Process Loopback unavailable — streaming video without system audio"
      );
    }
  }

  return {
    stream: previewStream,
    audioFallback,
    captureMethod: startInfo.captureMethod,
    encoderName: startInfo.encoderName,
    encoderFriendlyName: startInfo.encoderFriendlyName,
    audioMode,
    selfPidExcluded,
  };
}

/**
 * Максимальный сетевой приоритет для голоса микрофона, чтобы видеострим до 20 Мбит/с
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
  encoding.maxBitrate = Math.max(
    64_000,
    Math.min(160_000, opusBitrateKbps * 1_000)
  );
  encoding.priority = "high";
  encoding.networkPriority = "high";

  try {
    await sender.setParameters(params);
  } catch {
    delete encoding.networkPriority;
    try {
      await sender.setParameters(params);
    } catch (err) {
      blackBox.logWebRtcNet(
        "WARN",
        `Failed to set voice sender priority: ${formatDiagnosticError(err)}`
      );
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
      blackBox.logWebRtcNet(
        "WARN",
        `Failed to set screen audio parameters: ${formatDiagnosticError(err)}`
      );
    }
  }
}

export type PeerCandidateType = "host" | "srflx" | "relay" | "unknown";

function normalizePeerCandidateType(
  raw: string | undefined
): PeerCandidateType {
  if (!raw) return "unknown";
  const lower = raw.toLowerCase();
  if (lower === "relay") return "relay";
  if (lower === "srflx" || lower === "prflx") return "srflx";
  if (lower === "host") return "host";
  return "unknown";
}

export interface PeerVoiceAndNetMetrics {
  rttMs: number;
  jitterMs: number;
  packetLossPct: number;
  candidateType: PeerCandidateType;
  transportType: "p2p" | "turn" | "unknown";
  bytesSent: number;
  bytesReceived: number;
  rawPacketsLost: number;
  rawPacketsReceived: number;
  rawConcealmentEvents: number;
  remoteFractionLostPct: number;
}

interface PacketCounterSnapshot {
  packetsLost: number;
  packetsReceived: number;
}

const peerPacketSnapshots = new WeakMap<
  RTCPeerConnection,
  Map<string, PacketCounterSnapshot>
>();

const peerScalarSnapshots = new WeakMap<
  RTCPeerConnection,
  Map<string, number>
>();

/**
 * Вычисляет неотрицательную дельту монотонного WebRTC-счётчика (например, `concealmentEvents`)
 * между соседними срезами для конкретного `RTCPeerConnection` и области `deltaScope`.
 */
export function computeDeltaCounter(
  pc: RTCPeerConnection,
  deltaScope: string,
  currentValue: number
): number {
  const safeVal =
    Number.isFinite(currentValue) && currentValue > 0
      ? Math.floor(currentValue)
      : 0;
  let scopeMap = peerScalarSnapshots.get(pc);
  if (!scopeMap) {
    scopeMap = new Map<string, number>();
    peerScalarSnapshots.set(pc, scopeMap);
  }
  const prev = scopeMap.get(deltaScope);
  scopeMap.set(deltaScope, safeVal);
  if (prev === undefined) {
    return safeVal;
  }
  return safeVal >= prev ? safeVal - prev : safeVal;
}

/**
 * Вычисляет мгновенную потерю пакетов по дельте между соседними срезами:
 * `deltaPacketsLost / (deltaPacketsLost + deltaPacketsReceived)` с учётом `remote-inbound-rtp.fractionLost`.
 */
export function computeDeltaPacketLossPct(
  pc: RTCPeerConnection,
  deltaScope: string,
  packetsLost: number,
  packetsReceived: number,
  remoteFractionLostPct = 0
): number {
  let scopeMap = peerPacketSnapshots.get(pc);
  if (!scopeMap) {
    scopeMap = new Map<string, PacketCounterSnapshot>();
    peerPacketSnapshots.set(pc, scopeMap);
  }
  const prev = scopeMap.get(deltaScope);
  let deltaLost = packetsLost;
  let deltaReceived = packetsReceived;
  if (
    prev &&
    packetsReceived >= prev.packetsReceived &&
    packetsLost >= prev.packetsLost
  ) {
    deltaLost = packetsLost - prev.packetsLost;
    deltaReceived = packetsReceived - prev.packetsReceived;
  }
  scopeMap.set(deltaScope, { packetsLost, packetsReceived });

  const deltaTotal = deltaLost + deltaReceived;
  const inboundLossPct =
    deltaTotal > 0 ? Math.round((deltaLost / deltaTotal) * 1000) / 10 : 0;
  const remoteLossPct =
    Number.isFinite(remoteFractionLostPct) && remoteFractionLostPct > 0
      ? Math.round(remoteFractionLostPct * 10) / 10
      : 0;
  return Math.max(inboundLossPct, remoteLossPct);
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
    const isExactSelected =
      selectedPairId.length > 0 && report.id === selectedPairId;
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

export async function collectPeerLinkMetrics(
  pc: RTCPeerConnection,
  deltaScope = "default"
): Promise<PeerVoiceAndNetMetrics> {
  if (pc.signalingState === "closed") {
    return {
      rttMs: 0,
      jitterMs: 0,
      packetLossPct: 0,
      candidateType: "unknown",
      transportType: "unknown",
      bytesSent: 0,
      bytesReceived: 0,
      rawPacketsLost: 0,
      rawPacketsReceived: 0,
      rawConcealmentEvents: 0,
      remoteFractionLostPct: 0,
    };
  }
  const stats = await pc.getStats();
  const base = extractActiveCandidatePairMetrics(stats);

  let jitterMs = 0;
  let packetsLost = 0;
  let packetsReceived = 0;
  let concealmentEvents = 0;
  let remoteFractionLostPct = 0;
  let bytesSent = 0;
  let bytesReceived = 0;

  stats.forEach((rawReport) => {
    const r = rawReport as Record<string, unknown>;
    if (r.type === "inbound-rtp" && r.kind === "audio") {
      if (typeof r.jitter === "number" && Number.isFinite(r.jitter)) {
        jitterMs = Math.max(jitterMs, Math.round(r.jitter * 1_000 * 10) / 10);
      }
      if (typeof r.packetsLost === "number" && r.packetsLost > 0) {
        packetsLost += r.packetsLost;
      }
      if (typeof r.packetsReceived === "number" && r.packetsReceived > 0) {
        packetsReceived += r.packetsReceived;
      }
      if (
        typeof r.concealmentEvents === "number" &&
        Number.isFinite(r.concealmentEvents) &&
        r.concealmentEvents > 0
      ) {
        concealmentEvents += r.concealmentEvents;
      }
    } else if (r.type === "remote-inbound-rtp") {
      if (typeof r.jitter === "number" && Number.isFinite(r.jitter)) {
        jitterMs = Math.max(jitterMs, Math.round(r.jitter * 1_000 * 10) / 10);
      }
      if (typeof r.fractionLost === "number" && Number.isFinite(r.fractionLost)) {
        const pct = r.fractionLost * 100;
        if (pct > 0) {
          remoteFractionLostPct = Math.max(remoteFractionLostPct, pct);
        }
      }
    } else if (r.type === "transport") {
      if (typeof r.bytesSent === "number") bytesSent += r.bytesSent;
      if (typeof r.bytesReceived === "number") bytesReceived += r.bytesReceived;
    }
  });

  const packetLossPct = computeDeltaPacketLossPct(
    pc,
    deltaScope,
    packetsLost,
    packetsReceived,
    remoteFractionLostPct
  );

  return {
    ...base,
    jitterMs,
    packetLossPct,
    bytesSent,
    bytesReceived,
    rawPacketsLost: packetsLost,
    rawPacketsReceived: packetsReceived,
    rawConcealmentEvents: concealmentEvents,
    remoteFractionLostPct: Math.round(remoteFractionLostPct * 10) / 10,
  };
}
