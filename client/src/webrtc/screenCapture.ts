import {
  DEFAULT_STREAM_CONFIG,
  type StreamEncoderPreference,
  type StreamFps,
  type StreamQualityConfig,
  type StreamResolution,
  type StreamTelemetry,
} from "../types/app";

export interface CapturedScreenResult {
  stream: MediaStream;
  audioFallback: boolean;
}

export interface DynamicStreamBitrates {
  minBitrate: number;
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

/**
 * Определяет реальное физическое разрешение основного монитора с учётом масштабирования Windows (DPI).
 */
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

/**
 * Динамический расчёт minBitrate и maxBitrate (бит/с) по разрешению и FPS:
 * 60 FPS:
 * - 720p:        min 1.5 Mbps, max 4.5 Mbps
 * - 1080p:       min 3.0 Mbps, max 9.0 Mbps
 * - 2K / Native: min 4.5 Mbps, max 15.0 Mbps
 * - 4K:          min 6.0 Mbps, max 18.0 Mbps
 * 30 FPS: все значения умножаются на 0.65.
 */
export function getDynamicStreamBitrates(
  resolution: StreamResolution,
  fps: StreamFps = 60
): DynamicStreamBitrates {
  let minBitrate: number;
  let maxBitrate: number;

  switch (resolution) {
    case "720p":
      minBitrate = 1_500_000;
      maxBitrate = 4_500_000;
      break;
    case "1080p":
      minBitrate = 3_000_000;
      maxBitrate = 9_000_000;
      break;
    case "4k":
      minBitrate = 6_000_000;
      maxBitrate = 18_000_000;
      break;
    case "2k":
    case "native":
    default:
      minBitrate = 4_500_000;
      maxBitrate = 15_000_000;
      break;
  }

  const fpsFactor = fps === 30 ? 0.65 : 1;
  return {
    minBitrate: Math.round(minBitrate * fpsFactor),
    maxBitrate: Math.round(maxBitrate * fpsFactor),
  };
}

export function getTargetBitrateMbps(
  resolution: StreamResolution,
  fps: StreamFps = 60
): number {
  const { maxBitrate } = getDynamicStreamBitrates(resolution, fps);
  return Math.round((maxBitrate / 1_000_000) * 10) / 10;
}

export function getTargetMaxBitrateBps(
  resolution: StreamResolution,
  fps: StreamFps = 60
): number {
  return getDynamicStreamBitrates(resolution, fps).maxBitrate;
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
      defaultBitrateMbps: getTargetBitrateMbps("native", fps),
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

/**
 * Мигрирует и валидирует настройки стрима из localStorage:
 * - Переводит устаревшие 1440p -> 2k и 2160p -> 4k.
 * - Если разрешение не поддерживается текущим монитором, автоматически сбрасывает на "native".
 */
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

  // Поддерживаем только стабильные 60 FPS (по умолчанию) и 30 FPS
  const fps: StreamFps = raw.fps === 30 ? 30 : 60;
  const priority = raw.priority === "clarity" ? "clarity" : "smoothness";
  const bitrateMbps =
    typeof raw.bitrateMbps === "number" && Number.isFinite(raw.bitrateMbps)
      ? Math.max(2, Math.min(35, Math.round(raw.bitrateMbps * 10) / 10))
      : getTargetBitrateMbps(res, fps);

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

/**
 * Запускает аппаратный захват окна игры или всего монитора через Windows Graphics Capture API.
 * В режиме "native" передает 1-в-1 без масштабирования и урезания соотношения сторон (16:10, 16:9, 21:9).
 * При сбое захвата системного звука (отдельное окно, WASAPI exclusive, старый WebView2)
 * автоматически переходит в режим видео без звука вместо падения с ошибкой.
 * Всегда задает contentHint = 'motion', исключая падение до 1–3 FPS на статичном рабочем столе.
 */
export async function captureScreenStream(
  config: StreamQualityConfig
): Promise<CapturedScreenResult> {
  const safeConfig = sanitizeStreamConfig(config);
  const targetHeight = getTargetHeight(safeConfig.resolution);

  const videoConstraints: MediaTrackConstraints =
    targetHeight === null
      ? {
          frameRate: { ideal: safeConfig.fps, max: safeConfig.fps },
        }
      : {
          // Ограничиваем только высоту, чтобы WebView2 / WGC автоматически сохранял точные пропорции (16:10, 16:9, 21:9)
          height: { ideal: targetHeight, max: targetHeight },
          frameRate: { ideal: safeConfig.fps, max: safeConfig.fps },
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

  if (safeConfig.includeAudio) {
    const withAudioOptions: ChromiumDisplayMediaOptions = {
      ...baseOptions,
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 2,
        sampleRate: 48_000,
      },
      systemAudio: "include",
    };

    try {
      stream = await navigator.mediaDevices.getDisplayMedia(withAudioOptions);
      if (stream.getAudioTracks().length === 0) {
        audioFallback = true;
      }
    } catch (err) {
      if (isUserCancelDisplayPickerError(err)) {
        throw err;
      }
      console.warn(
        "[ScreenCapture] getDisplayMedia со звуком системы не удался, повтор без звука:",
        err
      );
      stream = await navigator.mediaDevices.getDisplayMedia(baseOptions);
      audioFallback = true;
    }
  } else {
    stream = await navigator.mediaDevices.getDisplayMedia(baseOptions);
  }

  const videoTrack = stream.getVideoTracks()[0];
  if (videoTrack) {
    // Фиксируем motion, чтобы энкодер не ронял FPS до 1–3 при статичном рабочем столе
    videoTrack.contentHint = "motion";

    try {
      await videoTrack.applyConstraints(videoConstraints);
    } catch {
      // Если выбранное окно имеет меньшее разрешение, сохраняем его без искажений
    }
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

/**
 * Применяет выбранный порядок видеокодеков (GPU H264 / AV1+VP9 / CPU VP8)
 * к видеотрансиверу трансляции экрана через transceiver.setCodecPreferences(...).
 */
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
    // Для H264 отдаём приоритет High / Constrained Baseline профилям (NVENC / VCN / QSV)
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

/**
 * Применяет изменения FPS / разрешения прямо на активном видеотреке без пересоздания RTCPeerConnection.
 */
export async function applyLiveScreenTrackConstraints(
  stream: MediaStream,
  config: StreamQualityConfig
): Promise<void> {
  const videoTrack = stream.getVideoTracks()[0];
  if (!videoTrack || videoTrack.readyState !== "live") return;

  videoTrack.contentHint = "motion";
  const targetHeight = getTargetHeight(config.resolution);
  const constraints: MediaTrackConstraints =
    targetHeight === null
      ? { frameRate: { ideal: config.fps, max: config.fps } }
      : {
          height: { ideal: targetHeight, max: targetHeight },
          frameRate: { ideal: config.fps, max: config.fps },
        };

  try {
    await videoTrack.applyConstraints(constraints);
  } catch {
    // Некоторые драйверы не поддерживают смену высоты на лету — применяем только FPS
    await videoTrack
      .applyConstraints({
        frameRate: { ideal: config.fps, max: config.fps },
      })
      .catch(() => {});
  }
}

/**
 * Применяет динамические параметры битрейта (720p: 1.5–4.5M, 1080p: 3–9M, 2K/Native: 4.5–15M при 60 FPS;
 * ×0.65 при 30 FPS) и жёсткий degradationPreference = 'maintain-framerate',
 * чтобы FPS держался стабильно 58–60 (или 30) без просадок.
 */
export async function applyScreenVideoSenderParameters(
  sender: RTCRtpSender,
  config: StreamQualityConfig
): Promise<void> {
  const params = sender.getParameters();
  if (!params.encodings || params.encodings.length === 0) {
    params.encodings = [{}];
  }

  const dynamic = getDynamicStreamBitrates(config.resolution, config.fps);
  const defaultMbps = Math.round((dynamic.maxBitrate / 1_000_000) * 10) / 10;
  const sliderBps = Math.round(config.bitrateMbps * 1_000_000);
  // Используем точное значение из динамической таблицы, а если пользователь
  // вручную скорректировал ползунок — уважаем его выбор в безопасных пределах.
  const resolvedMaxBitrate =
    Math.abs(config.bitrateMbps - defaultMbps) < 0.05
      ? dynamic.maxBitrate
      : Math.min(35_000_000, Math.max(dynamic.minBitrate + 500_000, sliderBps));

  const encoding = params.encodings[0] as ChromiumRtpEncodingParameters;
  encoding.minBitrate = dynamic.minBitrate;
  encoding.maxBitrate = resolvedMaxBitrate;
  encoding.maxFramerate = config.fps;
  encoding.scaleResolutionDownBy = 1;
  encoding.priority = "high";
  encoding.networkPriority = "high";

  // В обоих режимах («Качество» и «Плавность») жёстко держим стабильный FPS
  params.degradationPreference = "maintain-framerate";

  try {
    await sender.setParameters(params);
  } catch {
    delete encoding.networkPriority;
    try {
      await sender.setParameters(params);
    } catch {
      delete encoding.minBitrate;
      await sender.setParameters(params).catch(() => {});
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
  const encoding = params.encodings[0];
  if (encoding) {
    encoding.maxBitrate = 192_000;
    encoding.priority = "high";
  }
  await sender.setParameters(params).catch(() => {});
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
  // Фолбэк по кодеку, если implementation не раскрыт драйвером
  return codec === "VP8" ? "CPU" : "GPU";
}

/**
 * Собирает живую телеметрию стрима:
 * - Выбирает активный видео-RTP поток (макс. bytesSent / bytesReceived), чтобы неактивные трансиверы не зануляли счётчик
 * - Вычисляет реальный битрейт в Мбит/с: (deltaBytes * 8) / (deltaMs * 1000)
 * - Определяет активный кодек (H264/AV1/VP9/VP8) и режим GPU/CPU
 */
export async function collectStreamTelemetry(
  pc: RTCPeerConnection,
  direction: "inbound" | "outbound",
  previous: StatsSnapshot | null
): Promise<{ telemetry: StreamTelemetry; nextSnapshot: StatsSnapshot | null }> {
  const stats = await pc.getStats();
  const codecs = new Map<string, string>();
  const localCandidates = new Map<string, string>();

  let width = 0;
  let height = 0;
  let fps = 0;
  let bytes = 0;
  let timestamp = 0;
  let codecId = "";
  let implementation = "";
  let bestScore = -1;
  let rttMs = 0;
  let transportType: "p2p" | "turn" | "unknown" = "unknown";

  stats.forEach((report) => {
    if (report.type === "codec" && typeof report.mimeType === "string") {
      codecs.set(report.id, report.mimeType);
    }
    if (
      report.type === "local-candidate" &&
      typeof report.candidateType === "string"
    ) {
      localCandidates.set(report.id, report.candidateType);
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

      // Отдаём приоритет активному видеопотоку с реальным трафиком и кадром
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
      }
    }

    if (
      report.type === "candidate-pair" &&
      (report.state === "succeeded" || report.nominated)
    ) {
      if (typeof report.currentRoundTripTime === "number") {
        rttMs = Math.round(report.currentRoundTripTime * 1_000);
      }
      const localType = localCandidates.get(
        String(report.localCandidateId ?? "")
      );
      if (localType === "relay") {
        transportType = "turn";
      } else if (localType) {
        transportType = "p2p";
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
      rttMs,
      transportType,
    },
    nextSnapshot: timestamp > 0 && bytes >= 0 ? { bytes, timestamp } : previous,
  };
}
