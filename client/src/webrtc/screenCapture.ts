import type {
  StreamQualityConfig,
  StreamResolution,
  StreamTelemetry,
} from "../types/app";

interface ChromiumDisplayMediaOptions extends DisplayMediaStreamOptions {
  systemAudio?: "include" | "exclude";
  surfaceSwitching?: "include" | "exclude";
  selfBrowserSurface?: "include" | "exclude";
  preferCurrentTab?: boolean;
}

interface ChromiumRtpEncodingParameters extends RTCRtpEncodingParameters {
  networkPriority?: "very-low" | "low" | "medium" | "high";
}

export interface StatsSnapshot {
  bytes: number;
  timestamp: number;
}

export const RESOLUTION_DIMENSIONS: Record<
  StreamResolution,
  { width: number; height: number; label: string }
> = {
  "1080p": { width: 1920, height: 1080, label: "1080p Full HD" },
  "1440p": { width: 2560, height: 1440, label: "1440p 2K QHD" },
  "2160p": { width: 3840, height: 2160, label: "2160p 4K UHD" },
};

/**
 * Запускает аппаратный захват окна игры или всего монитора через Windows Graphics Capture API
 * в WebView2 с поддержкой 1080p / 2K / 4K при 60–120 FPS и системного звука игры.
 */
export async function captureScreenStream(
  config: StreamQualityConfig
): Promise<MediaStream> {
  const dims = RESOLUTION_DIMENSIONS[config.resolution];

  const options: ChromiumDisplayMediaOptions = {
    video: {
      width: { ideal: dims.width, max: dims.width },
      height: { ideal: dims.height, max: dims.height },
      frameRate: { ideal: config.fps, max: config.fps },
    },
    audio: config.includeAudio
      ? {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 2,
          sampleRate: 48_000,
        }
      : false,
    systemAudio: config.includeAudio ? "include" : "exclude",
    surfaceSwitching: "include",
    selfBrowserSurface: "exclude",
    preferCurrentTab: false,
  };

  const stream = await navigator.mediaDevices.getDisplayMedia(options);

  const videoTrack = stream.getVideoTracks()[0];
  if (videoTrack) {
    // Подсказка аппаратному энкодеру: плавность (motion -> шутеры) или четкость (detail -> код/текст)
    videoTrack.contentHint =
      config.priority === "smoothness" ? "motion" : "detail";

    try {
      await videoTrack.applyConstraints({
        width: { ideal: dims.width, max: dims.width },
        height: { ideal: dims.height, max: dims.height },
        frameRate: { ideal: config.fps, max: config.fps },
      });
    } catch {
      // Если выбранное окно имеет меньшее нативное разрешение, сохраняем его без масштабирования
    }
  }

  return stream;
}

/**
 * Применяет параметры битрейта (10–35 Mbps), FPS (60–120) и приоритета деградации
 * непосредственно на RTCRtpSender для аппаратного кодировщика NVENC / AMF / QSV.
 */
export async function applyScreenVideoSenderParameters(
  sender: RTCRtpSender,
  config: StreamQualityConfig
): Promise<void> {
  const params = sender.getParameters();
  if (!params.encodings || params.encodings.length === 0) {
    params.encodings = [{}];
  }

  const encoding = params.encodings[0] as ChromiumRtpEncodingParameters;
  encoding.maxBitrate = Math.round(config.bitrateMbps * 1_000_000);
  encoding.maxFramerate = config.fps;
  encoding.scaleResolutionDownBy = 1;
  encoding.priority = "high";
  encoding.networkPriority = "high";

  params.degradationPreference =
    config.priority === "smoothness"
      ? "maintain-framerate"
      : "maintain-resolution";

  try {
    await sender.setParameters(params);
  } catch {
    // Фолбэк для окружений, где networkPriority не поддерживается
    delete encoding.networkPriority;
    await sender.setParameters(params).catch(() => {});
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

/**
 * Собирает живую телеметрию стрима (разрешение, FPS, битрейт, кодек, аппаратный энкодер/декодер, P2P/TURN).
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
  let implementation = "Hardware";
  let rttMs = 0;
  let transportType: "p2p" | "turn" | "unknown" = "unknown";

  stats.forEach((report) => {
    if (report.type === "codec" && typeof report.mimeType === "string") {
      codecs.set(report.id, report.mimeType.replace("video/", ""));
    }
    if (
      report.type === "local-candidate" &&
      typeof report.candidateType === "string"
    ) {
      localCandidates.set(report.id, report.candidateType);
    }
  });

  stats.forEach((report) => {
    const targetType =
      direction === "inbound" ? "inbound-rtp" : "outbound-rtp";
    if (report.type === targetType && report.kind === "video") {
      width = Number(report.frameWidth ?? width);
      height = Number(report.frameHeight ?? height);
      fps = Math.round(Number(report.framesPerSecond ?? fps));
      bytes = Number(
        direction === "inbound" ? report.bytesReceived ?? 0 : report.bytesSent ?? 0
      );
      timestamp = Number(report.timestamp ?? 0);
      codecId = String(report.codecId ?? "");
      const impl =
        direction === "inbound"
          ? report.decoderImplementation
          : report.encoderImplementation;
      if (typeof impl === "string" && impl.length > 0) {
        implementation = impl;
      }
    }

    if (
      report.type === "candidate-pair" &&
      (report.state === "succeeded" || report.nominated)
    ) {
      if (typeof report.currentRoundTripTime === "number") {
        rttMs = Math.round(report.currentRoundTripTime * 1_000);
      }
      const localType = localCandidates.get(String(report.localCandidateId ?? ""));
      if (localType === "relay") {
        transportType = "turn";
      } else if (localType) {
        transportType = "p2p";
      }
    }
  });

  let bitrateMbps = 0;
  if (previous && timestamp > previous.timestamp && bytes >= previous.bytes) {
    const dtSec = (timestamp - previous.timestamp) / 1_000;
    const dBits = (bytes - previous.bytes) * 8;
    bitrateMbps = Math.round((dBits / dtSec / 1_000_000) * 10) / 10;
  }

  return {
    telemetry: {
      width,
      height,
      fps,
      bitrateMbps,
      codec: codecs.get(codecId) ?? "H264",
      implementation,
      rttMs,
      transportType,
    },
    nextSnapshot: timestamp > 0 ? { bytes, timestamp } : previous,
  };
}
