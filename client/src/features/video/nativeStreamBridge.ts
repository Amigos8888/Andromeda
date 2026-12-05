import {
  forceNativeStreamKeyframe,
  isTauriRuntime,
  startNativeScreenStream,
  stopNativeScreenStream,
  updateNativeStreamConfig,
  updateNativeStreamNetworkFeedback,
  type NativeNetworkFeedback,
  type NativeStreamStartInfo,
} from "../../services/tauriBridge";
import type { StreamQualityConfig } from "../../types/app";
import {
  startBackgroundInterval,
  type BackgroundTicker,
} from "../../utils/backgroundTimer";
import { blackBox } from "../diagnostics/blackBox";

export interface NativeEncodedFrame {
  isKeyframe: boolean;
  encoderId: number; // 0=Software, 1=NVENC, 2=AMF, 3=QSV
  encoderName: string;
  captureMethodId: number; // 0=WGC_MONITOR, 1=WGC_WINDOW, 2=DXGI_DD
  captureMethod: string;
  frameId: number;
  timestampMs: number;
  /** Опциональная метка времени захвата (epoch ms) для синхронизации A/V (Audit 3.5). */
  captureTsMs?: number;
  width: number;
  height: number;
  actualFps: number;
  bitrateKbps: number;
  droppedFrames: number;
  payload: Uint8Array;
}

export interface NativeStreamRuntimeStats {
  active: boolean;
  captureMethod: string;
  encoderName: string;
  encoderFriendlyName: string;
  hardwareMode: "GPU" | "CPU";
  width: number;
  height: number;
  fps: number;
  bitrateMbps: number;
  droppedFrames: number;
}

export interface NativeStreamSessionResult {
  previewStream: MediaStream;
  startInfo: NativeStreamStartInfo;
}

const RUST_HEADER_LEN = 32;
const CHUNK_HEADER_LEN = 24;
const MAX_VIDEO_CHUNK_PAYLOAD = 15_360; // 15 KB per unordered WebRTC DataChannel message
const AVCH_ASSEMBLY_TIMEOUT_MS = 240; // Согласовано с maxPacketLifeTime=180 мс (Audit 3.5)
const AVCH_KEYFRAME_ASSEMBLY_TIMEOUT_MS = 380; // Запас на многочанковый опорный IDR-кадр
const MAX_PENDING_ASSEMBLIES = 12;
const MAX_REORDER_BUFFER_FRAMES = 6;
const REORDER_HOLD_TIMEOUT_MS = 120;
const RX_TELEMETRY_INTERVAL_MS = 5_000;
const DECODER_LOG_THROTTLE_MS = 5_000;
const DECODER_FEED_HIGH_WATERMARK = 8;
const MAX_ENCODED_QUEUE_FRAMES = 45;
const CRITICAL_DECODE_QUEUE_LIMIT = 24;
const CRITICAL_DECODE_QUEUE_STALL_MS = 1_500;
const RENDER_INACTIVITY_STOP_MS = 2_000;
const LOCAL_PREVIEW_FRAME_INTERVAL_MS = 66;
const IDR_REQUEST_THROTTLE_MS = 1_000;
const CACHED_KEYFRAME_MAX_AGE_MS = 2_500;

function encoderIdToName(id: number): string {
  switch (id) {
    case 1:
      return "NVENC";
    case 2:
      return "AMF";
    case 3:
      return "QSV";
    default:
      return "Software";
  }
}

function captureMethodIdToName(id: number): string {
  switch (id) {
    case 1:
      return "WGC_WINDOW";
    case 2:
      return "DXGI_DD";
    default:
      return "WGC_MONITOR";
  }
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

/**
 * Разбирает 32-байтный заголовок бинарного пакета из Rust `native_stream.rs` (magic "ANDV").
 */
export function parseRustVideoPacket(raw: ArrayBuffer): NativeEncodedFrame | null {
  if (raw.byteLength <= RUST_HEADER_LEN) return null;
  const view = new DataView(raw);
  // "ANDV"
  if (
    view.getUint8(0) !== 0x41 ||
    view.getUint8(1) !== 0x4e ||
    view.getUint8(2) !== 0x44 ||
    view.getUint8(3) !== 0x56
  ) {
    return null;
  }
  const flags = view.getUint8(5);
  const encoderId = view.getUint8(6);
  const captureMethodId = view.getUint8(7);
  const frameId = view.getUint32(8, true);
  const timestampMs = view.getUint32(12, true);
  const width = view.getUint16(16, true);
  const height = view.getUint16(18, true);
  const actualFpsX10 = view.getUint16(20, true);
  const bitrateKbps = view.getUint16(22, true);
  const droppedFrames = view.getUint32(24, true);
  const payloadLen = view.getUint32(28, true);

  if (RUST_HEADER_LEN + payloadLen > raw.byteLength || payloadLen === 0) {
    return null;
  }

  return {
    isKeyframe: (flags & 1) !== 0,
    encoderId,
    encoderName: encoderIdToName(encoderId),
    captureMethodId,
    captureMethod: captureMethodIdToName(captureMethodId),
    frameId,
    timestampMs,
    captureTsMs: Date.now(),
    width,
    height,
    actualFps: Math.round((actualFpsX10 / 10) * 10) / 10,
    bitrateKbps,
    droppedFrames,
    payload: new Uint8Array(raw, RUST_HEADER_LEN, payloadLen),
  };
}

/**
 * Разрезает закодированный H.264 Annex-B кадр на чанки <= 15 КБ для отправки
 * через выделенный WebRTC DataChannel `sparta-native-video` (P2P STUN / TURN).
 */
export function splitNativeVideoFrameIntoChunks(
  frame: NativeEncodedFrame
): ArrayBuffer[] {
  const totalBytes = frame.payload.byteLength;
  const chunkCount = Math.max(1, Math.ceil(totalBytes / MAX_VIDEO_CHUNK_PAYLOAD));
  if (chunkCount > 255) {
    return [];
  }

  const packets: ArrayBuffer[] = [];
  for (let idx = 0; idx < chunkCount; idx += 1) {
    const start = idx * MAX_VIDEO_CHUNK_PAYLOAD;
    const slice = frame.payload.subarray(
      start,
      Math.min(totalBytes, start + MAX_VIDEO_CHUNK_PAYLOAD)
    );
    const buf = new ArrayBuffer(CHUNK_HEADER_LEN + slice.byteLength);
    const view = new DataView(buf);
    // Magic "AVCH"
    view.setUint8(0, 0x41);
    view.setUint8(1, 0x56);
    view.setUint8(2, 0x43);
    view.setUint8(3, 0x48);
    view.setUint8(4, frame.isKeyframe ? 1 : 0);
    view.setUint8(5, frame.encoderId);
    view.setUint8(6, idx);
    view.setUint8(7, chunkCount);
    view.setUint32(8, frame.frameId, true);
    view.setUint32(12, frame.timestampMs, true);
    view.setUint16(16, frame.width, true);
    view.setUint16(18, frame.height, true);
    view.setUint16(20, Math.round(frame.actualFps * 10), true);
    view.setUint16(22, Math.min(65535, frame.bitrateKbps), true);
    new Uint8Array(buf, CHUNK_HEADER_LEN).set(slice);
    packets.push(buf);
  }
  return packets;
}

/**
 * Определяет кодек WebCodecs (например, `avc1.4d002a`) по SPS NALU внутри Annex-B потока.
 */
function extractAvcCodecStringFromAnnexB(data: Uint8Array): string {
  for (let i = 0; i + 7 < data.length; i += 1) {
    const is4 =
      data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1;
    const is3 = !is4 && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1;
    if (!is4 && !is3) continue;
    const nalStart = is4 ? i + 4 : i + 3;
    if (nalStart + 3 >= data.length) break;
    const nalType = (data[nalStart] ?? 0) & 0x1f;
    if (nalType === 7) {
      const profile = (data[nalStart + 1] ?? 0x4d).toString(16).padStart(2, "0");
      const compat = (data[nalStart + 2] ?? 0x00).toString(16).padStart(2, "0");
      const level = (data[nalStart + 3] ?? 0x2a).toString(16).padStart(2, "0");
      return `avc1.${profile}${compat}${level}`;
    }
  }
  return "avc1.4d002a";
}

interface PendingFrameAssembly {
  frameId: number;
  isKeyframe: boolean;
  encoderId: number;
  timestampMs: number;
  width: number;
  height: number;
  actualFps: number;
  bitrateKbps: number;
  chunkCount: number;
  receivedCount: number;
  startedAt: number;
  chunks: Array<Uint8Array | null>;
}

interface DecodedFrameSlot {
  frame: VideoFrame;
  sourceTsMs: number;
  enqueuedAtMs: number;
  arrivedLate: boolean;
}

/**
 * Аппаратный WebCodecs H.264 декодер с прямым рендером в видимый <canvas>
 * и адаптивным jitter-буфером для TURN / P2P потоков.
 *
 * Особенности:
 * - Не создаёт фонового <canvas>, <video> и canvas.captureStream() видео-трека.
 * - Когда <canvas> отсоединен (стрим скрыт или окно свернуто), полностью закрывает
 *   VideoDecoder и останавливает rAF (0% GPU/CPU в фоне).
 * - Очередь закодированных кадров (encodedQueue) дозированно кормит VideoDecoder
 *   (decodeQueueSize < 8), устраняя массовый сброс P-кадров при пачечном приходе из TURN.
 * - Адаптивный jitter-буфер сглаживает скачки RTT (50–300 мс) по source timestampMs.
 */
export class NativeH264CanvasDecoder {
  private targetCanvas: HTMLCanvasElement | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  // Не содержит видео-треков: для стримера сюда добавляется только WASAPI system audio track
  private stream: MediaStream;
  private decoder: VideoDecoder | null = null;
  private configuredWidth = 0;
  private configuredHeight = 0;
  private awaitingKeyframe = true;
  private disposed = false;
  // Неупорядоченная сборка чанков по frameId + короткий reorder-буфер для ordered:false DataChannel (Audit 3.5)
  private pendingAssemblies = new Map<number, PendingFrameAssembly>();
  private completedReorderedFrames = new Map<
    number,
    { frame: NativeEncodedFrame; completedAtMs: number }
  >();
  private reorderFlushTimer: number | null = null;

  // Очередь входящих закодированных кадров (защита от переполнения decodeQueueSize при TURN-пачках)
  private encodedQueue: NativeEncodedFrame[] = [];
  private lastEnqueuedFrameId = -1;
  private cachedKeyframe: { frame: NativeEncodedFrame; receivedAtMs: number } | null = null;
  private lastSeenFrameId = -1;

  // Адаптивный jitter-буфер декодированных VideoFrame + часы воспроизведения по timestampMs
  private frameQueue: DecodedFrameSlot[] = [];
  private rafId: number | null = null;
  private lastRenderedAtMs = 0;
  private lastRepeatedCountedAtMs = 0;
  private lastFrameEnqueuedAtMs = 0;
  private clockAnchored = false;
  private baseSourceMs = 0;
  private baseRenderMs = 0;

  // RFC-3550 оценка джиттера + сетевые параметры канала (P2P / TURN)
  private prevTransitMs: number | null = null;
  private minTransitMs: number | null = null;
  private jitterMs = 8;
  private isRelayNetwork = false;
  private networkRttMs = 0;
  private estimatedSourceFps = 60;
  private encodedFrameLateByTs = new Map<number, boolean>();

  private onFirstFrame: (() => void) | null;
  private firstFrameFired = false;
  private readonly peerId: string | null;
  private readonly peerLabel: string;
  private readonly isLocalPreview: boolean;
  private readonly onRequestKeyframe: (() => boolean | void) | null;
  private lastLocalPreviewFeedAt = 0;
  private lastLocalPreviewDrawAt = 0;
  private lastKeyframeRequestAt = 0;
  private lastDecoderResetAt = 0;

  // Телеметрия приёма для UI (1-сек окно)
  private lastStats: NativeStreamRuntimeStats = {
    active: false,
    captureMethod: "WGC_MONITOR",
    encoderName: "H264",
    encoderFriendlyName: "WebCodecs H.264",
    hardwareMode: "GPU",
    width: 0,
    height: 0,
    fps: 0,
    bitrateMbps: 0,
    droppedFrames: 0,
  };
  private decodedFramesInWindow = 0;
  private bytesInWindow = 0;
  private windowStartedAt = performance.now();

  // Периодическая телеметрия получателя и рендерера для Чёрного ящика v2 (5-сек окно)
  private rxReportTicker: BackgroundTicker | null = null;
  private rxWindowStartedAt = performance.now();
  private rxPacketsInWindow = 0;
  private rxDecodedInWindow = 0;
  private rxBytesInWindow = 0;
  private rxDropLateInWindow = 0;
  private rxDropOverflowInWindow = 0;
  private rxIncompleteFramesInWindow = 0;
  private rxKeyframeWaitsInWindow = 0;
  private rxPliSentInWindow = 0;
  private rxJitterBufDelayMsSum = 0;
  private rxJitterBufSamples = 0;
  private rxRenderedInWindow = 0;
  private rxDroppedRenderInWindow = 0;
  private rxRepeatedRenderInWindow = 0;
  private lastQueueOverflowWarnAt = 0;
  private lastDecodeErrorLogAt = 0;
  private highQueueSince: number | null = null;
  // Автофолбэк VideoDecoder HW -> SW после 3 ошибок подряд (Audit 3.6)
  private preferSoftware = false;
  private consecutiveDecodeErrors = 0;
  private decodeErrorWindowStart = 0;
  private decoderConfigGen = 0;
  private decoderConfiguring = false;
  private hwSupportCache = new Map<string, boolean>();
  // Оценка периода VSync (144/165/240 Гц мониторы) для плавного пейсинга без 2:3 джиттера (Audit 3.7)
  private lastRafTimestampMs = 0;
  private estimatedVsyncMs = 16.67;

  constructor(
    initialWidth = 1280,
    initialHeight = 720,
    fps = 60,
    onFirstFrame?: () => void,
    peerId?: string,
    onRequestKeyframe?: () => boolean | void
  ) {
    this.configuredWidth = initialWidth;
    this.configuredHeight = initialHeight;
    this.estimatedSourceFps = Math.max(15, Math.min(120, fps || 60));
    this.onFirstFrame = onFirstFrame ?? null;
    const normalizedPeerId = peerId?.trim() || null;
    this.isLocalPreview =
      !normalizedPeerId || normalizedPeerId === "local-preview";
    this.peerId = this.isLocalPreview ? null : normalizedPeerId;
    this.peerLabel = this.peerId ?? "local-preview";
    this.onRequestKeyframe = this.isLocalPreview
      ? null
      : (onRequestKeyframe ?? null);
    this.stream = new MediaStream();

    if (this.peerId) {
      this.rxReportTicker = startBackgroundInterval(() => {
        this.flushRxTelemetrySlice();
      }, RX_TELEMETRY_INTERVAL_MS);
    }
  }

  /**
   * Обновляет оценку сетевых условий (relay/P2P и RTT) для адаптации глубины jitter-буфера.
   */
  public setNetworkConditions(isRelay: boolean, rttMs: number): void {
    this.isRelayNetwork = isRelay;
    if (Number.isFinite(rttMs) && rttMs >= 0) {
      this.networkRttMs = rttMs;
    }
  }

  /**
   * Присоединяет видимый <canvas> из StreamPlayer для прямого рендера,
   * либо отсоединяет (`null`) — полностью останавливая декодер и rAF в фоне.
   */
  public attachCanvas(
    canvas: HTMLCanvasElement | null,
    releaseSurface = false
  ): void {
    if (this.disposed) return;

    const prevCanvas = this.targetCanvas;
    if (prevCanvas === canvas) return;

    if (!canvas) {
      this.targetCanvas = null;
      this.ctx2d = null;
      this.clearFrameQueueAndRaf();
      this.clearUnorderedBuffers();
      this.encodedQueue.length = 0;
      this.encodedFrameLateByTs.clear();
      this.lastEnqueuedFrameId = -1;
      this.closeDecoder();
      this.awaitingKeyframe = true;
      this.resetPlayoutClock();
      if (releaseSurface && prevCanvas) {
        prevCanvas.width = 0;
        prevCanvas.height = 0;
      }
      return;
    }

    this.targetCanvas = canvas;
    this.ctx2d = canvas.getContext("2d", { alpha: false });
    this.clearFrameQueueAndRaf();
    this.clearUnorderedBuffers();
    this.encodedQueue.length = 0;
    this.encodedFrameLateByTs.clear();
    this.lastEnqueuedFrameId = -1;
    this.resetPlayoutClock();
    this.awaitingKeyframe = true;

    const now = performance.now();
    const cached = this.cachedKeyframe;
    const isCachedFresh =
      cached !== null && now - cached.receivedAtMs <= CACHED_KEYFRAME_MAX_AGE_MS;

    if (isCachedFresh && cached) {
      // Мгновенно отрисовываем свежий опорный кадр при первом маунте StreamPlayer
      this.encodedQueue.push(cached.frame);
      this.lastEnqueuedFrameId = cached.frame.frameId;
      this.awaitingKeyframe = false;
      this.pumpDecoderQueue();

      // Если после кэшированного IDR уже проходили новые кадры, дополнительно запрашиваем свежий IDR
      if (this.lastSeenFrameId > cached.frame.frameId) {
        if (this.isLocalPreview) {
          requestNativeStreamKeyframe();
        } else {
          this.requestKeyframeThrottled(true);
        }
      }
    } else if (this.isLocalPreview) {
      requestNativeStreamKeyframe();
    } else {
      this.requestKeyframeThrottled(true);
    }
  }

  private resetPlayoutClock(): void {
    this.clockAnchored = false;
    this.baseSourceMs = 0;
    this.baseRenderMs = 0;
    this.lastRenderedAtMs = 0;
    this.lastRepeatedCountedAtMs = 0;
  }

  private closeDecoder(): void {
    this.decoderConfigGen += 1;
    this.decoderConfiguring = false;
    this.highQueueSince = null;
    if (this.decoder) {
      try {
        this.decoder.close();
      } catch {
        // Игнорируем ошибку закрытия декодера
      }
      this.decoder = null;
    }
  }

  private computeFrameIntervalMs(): number {
    const fps = clamp(this.estimatedSourceFps || 60, 15, 120);
    return 1_000 / fps;
  }

  private computeTargetJitterDelayMs(): number {
    if (this.isLocalPreview) return 0;
    if (this.isRelayNetwork) {
      // На TURN-релее RTT часто плавает 50–300 мс: держим адаптивный запас 55–260 мс
      const rttAllowance = Math.min(75, this.networkRttMs * 0.22);
      return clamp(
        Math.round(this.jitterMs * 2.6 + rttAllowance + 35),
        55,
        260
      );
    }
    return clamp(Math.round(this.jitterMs * 2.2 + 16), 16, 160);
  }

  private computeMaxRenderQueueDepth(targetDelayMs: number): number {
    if (this.isLocalPreview) return 1;
    const frameIntervalMs = this.computeFrameIntervalMs();
    return clamp(Math.ceil((targetDelayMs + 120) / frameIntervalMs), 10, 22);
  }

  private updateJitterEstimate(
    arrivalMs: number,
    sourceTsMs: number,
    actualFps: number
  ): number {
    if (actualFps >= 15 && actualFps <= 120) {
      this.estimatedSourceFps =
        this.estimatedSourceFps * 0.85 + actualFps * 0.15;
    }
    const transit = arrivalMs - sourceTsMs;
    if (this.prevTransitMs !== null) {
      const diff = Math.abs(transit - this.prevTransitMs);
      // Отбрасываем аномальные скачки часов (> 1.2 сек при рестарте потока)
      if (diff < 1_200) {
        this.jitterMs += (diff - this.jitterMs) / 16;
      } else {
        this.minTransitMs = transit;
      }
    }
    if (this.minTransitMs === null || transit < this.minTransitMs) {
      this.minTransitMs = transit;
    } else {
      // Плавный дрейф базовой линии (+0.05 мс/кадр) для компенсации рассинхрона часов
      this.minTransitMs = Math.min(transit, this.minTransitMs + 0.05);
    }
    const networkLatenessMs = Math.max(0, transit - this.minTransitMs);
    this.prevTransitMs = transit;
    return networkLatenessMs;
  }

  private syncCanvasBufferSize(
    frameWidth: number,
    frameHeight: number
  ): { width: number; height: number } {
    const canvas = this.targetCanvas;
    if (!canvas) {
      return { width: frameWidth, height: frameHeight };
    }
    // Фиксируем dpr = 1 и оптимальный размер буфера, не раздувая VRAM на HiDPI
    const targetW = Math.max(2, frameWidth);
    const targetH = Math.max(2, frameHeight);

    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    if (this.ctx2d) {
      this.ctx2d.imageSmoothingEnabled = true;
      this.ctx2d.imageSmoothingQuality = "medium";
    }
    return { width: targetW, height: targetH };
  }

  private clearFrameQueueAndRaf(): void {
    if (this.rafId !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    while (this.frameQueue.length > 0) {
      const slot = this.frameQueue.shift();
      if (slot) {
        try {
          slot.frame.close();
        } catch {
          // Игнорируем ошибку повторного закрытия кадра
        }
      }
    }
    this.lastRenderedAtMs = 0;
  }

  private scheduleNextRaf(): void {
    if (this.disposed || !this.targetCanvas || this.rafId !== null) return;
    if (
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function"
    ) {
      this.rafId = window.requestAnimationFrame(this.onVsyncFrame);
    }
  }

  private ensureRenderLoopStarted(): void {
    if (this.disposed || !this.targetCanvas) return;
    if (
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function"
    ) {
      this.scheduleNextRaf();
      return;
    }
    const slot = this.frameQueue.shift();
    if (slot) {
      this.drawAndCloseFrame(slot.frame, performance.now(), slot.enqueuedAtMs);
    }
  }

  private drawAndCloseFrame(
    frame: VideoFrame,
    nowMs: number,
    enqueuedAtMs = 0
  ): void {
    try {
      if (this.targetCanvas && this.ctx2d) {
        const frameW =
          frame.displayWidth || this.configuredWidth || this.targetCanvas.width;
        const frameH =
          frame.displayHeight || this.configuredHeight || this.targetCanvas.height;
        const { width: targetW, height: targetH } = this.syncCanvasBufferSize(
          frameW,
          frameH
        );
        this.ctx2d.drawImage(frame, 0, 0, targetW, targetH);
        this.lastRenderedAtMs = nowMs;
        this.rxRenderedInWindow += 1;
        if (!this.isLocalPreview && enqueuedAtMs > 0) {
          const bufDelayMs = clamp(nowMs - enqueuedAtMs, 0, 2_000);
          this.rxJitterBufDelayMsSum += bufDelayMs;
          this.rxJitterBufSamples += 1;
        }
        if (this.isLocalPreview) {
          this.lastLocalPreviewDrawAt = nowMs;
        }
      }
    } finally {
      try {
        frame.close();
      } catch {
        // Игнорируем ошибку закрытия кадра
      }
    }
  }

  private readonly onVsyncFrame = (rafTimestampMs: number): void => {
    this.rafId = null;
    if (this.disposed || !this.targetCanvas) {
      this.clearFrameQueueAndRaf();
      return;
    }
    const nowMs =
      Number.isFinite(rafTimestampMs) && rafTimestampMs > 0
        ? rafTimestampMs
        : performance.now();

    if (this.lastRafTimestampMs > 0) {
      const dt = nowMs - this.lastRafTimestampMs;
      if (dt >= 2.5 && dt <= 25) {
        this.estimatedVsyncMs = this.estimatedVsyncMs * 0.85 + dt * 0.15;
      }
    }
    this.lastRafTimestampMs = nowMs;

    if (this.isLocalPreview) {
      if (this.frameQueue.length > 0) {
        const shouldDraw =
          this.lastLocalPreviewDrawAt === 0 ||
          nowMs - this.lastLocalPreviewDrawAt >= LOCAL_PREVIEW_FRAME_INTERVAL_MS;
        if (shouldDraw) {
          // В локальном предпросмотре всегда рисуем самый свежий кадр
          while (this.frameQueue.length > 1) {
            const skipped = this.frameQueue.shift();
            if (skipped) {
              try {
                skipped.frame.close();
              } catch {
                // ignore
              }
            }
          }
          const slot = this.frameQueue.shift();
          if (slot) {
            this.drawAndCloseFrame(slot.frame, nowMs);
          }
        }
      }
      if (this.frameQueue.length > 0 && !this.disposed && this.targetCanvas) {
        this.scheduleNextRaf();
      }
      return;
    }

    const frameIntervalMs = this.computeFrameIntervalMs();
    const targetDelayMs = this.computeTargetJitterDelayMs();

    if (this.frameQueue.length === 0) {
      // Авто-остановка rAF при простое (> 2 сек без входящих кадров)
      if (
        this.lastFrameEnqueuedAtMs > 0 &&
        performance.now() - this.lastFrameEnqueuedAtMs >= RENDER_INACTIVITY_STOP_MS
      ) {
        this.resetPlayoutClock();
        return;
      }
      // Фиксируем реальный пропуск кадра (не чаще 1 раза за интервал кадра, не 165/с)
      const starvationThresholdMs = Math.max(28, frameIntervalMs * 1.65);
      if (
        this.lastRenderedAtMs > 0 &&
        nowMs - this.lastRenderedAtMs > starvationThresholdMs &&
        nowMs - this.lastRepeatedCountedAtMs >= frameIntervalMs
      ) {
        this.rxRepeatedRenderInWindow += 1;
        this.lastRepeatedCountedAtMs = nowMs;
      }
      if (!this.disposed && this.targetCanvas) {
        this.scheduleNextRaf();
      }
      return;
    }

    const head = this.frameQueue[0];
    if (!head) {
      this.scheduleNextRaf();
      return;
    }

    // Первая привязка часов воспроизведения (или ресинхронизация при скачке timestamp > 600 мс)
    const sourceDeltaFromBase = head.sourceTsMs - this.baseSourceMs;
    if (
      !this.clockAnchored ||
      sourceDeltaFromBase < -300 ||
      sourceDeltaFromBase > 1_200
    ) {
      const slot = this.frameQueue.shift();
      if (slot) {
        this.drawAndCloseFrame(slot.frame, nowMs, slot.enqueuedAtMs);
        this.baseSourceMs = slot.sourceTsMs;
        // Добавляем мягкую подушку джиттера для последующих кадров
        this.baseRenderMs = nowMs + Math.round(targetDelayMs * 0.65);
        this.clockAnchored = true;
      }
      if (!this.disposed && this.targetCanvas) {
        this.scheduleNextRaf();
      }
      return;
    }

    // Плавная адаптация скорости часов при накоплении пачки после TURN-джиттера
    const targetFrames = Math.max(1, Math.round(targetDelayMs / frameIntervalMs));
    if (this.frameQueue.length > targetFrames + 3) {
      const excess = this.frameQueue.length - targetFrames;
      this.baseRenderMs -= Math.min(6, excess * 1.1);
    } else if (
      this.frameQueue.length === 1 &&
      nowMs - (this.baseRenderMs + sourceDeltaFromBase) > 55
    ) {
      // Лёгкое подтормаживание часов при истощении буфера (чтобы накопить подушку при джиттере)
      this.baseRenderMs += 3;
    }

    const dueMs = this.baseRenderMs + sourceDeltaFromBase;
    // Половина периода VSync (например, ~3.4 мс на 144 Гц, ~2.1 мс на 240 Гц) для ровного попадания в ближайший VSync (Audit 3.7)
    const vsyncHalfToleranceMs = clamp(
      this.estimatedVsyncMs * 0.5,
      1.8,
      Math.min(6, frameIntervalMs * 0.45)
    );
    if (nowMs + vsyncHalfToleranceMs >= dueMs) {
      let chosen = this.frameQueue.shift()!;
      // Если очередь сильно отстала от реального времени, пропускаем максимум 1 устаревший кадр за VSync
      if (this.frameQueue.length >= 2) {
        const nextSlot = this.frameQueue[0];
        if (
          nextSlot &&
          nowMs >=
            this.baseRenderMs +
              (nextSlot.sourceTsMs - this.baseSourceMs) +
              frameIntervalMs * 1.4
        ) {
          try {
            chosen.frame.close();
          } catch {
            // ignore
          }
          this.rxDroppedRenderInWindow += 1;
          if (chosen.arrivedLate || chosen.enqueuedAtMs + 4 >= dueMs) {
            this.rxDropLateInWindow += 1;
          } else {
            this.rxDropOverflowInWindow += 1;
          }
          chosen = this.frameQueue.shift()!;
        }
      }
      this.drawAndCloseFrame(chosen.frame, nowMs, chosen.enqueuedAtMs);
    }

    if (!this.disposed && this.targetCanvas) {
      this.scheduleNextRaf();
    }
  };

  public getStream(): MediaStream {
    return this.stream;
  }

  public getTelemetry(): NativeStreamRuntimeStats {
    const now = performance.now();
    const elapsedSec = (now - this.windowStartedAt) / 1000;
    if (elapsedSec >= 1.0) {
      this.lastStats.fps = Math.round(this.decodedFramesInWindow / elapsedSec);
      this.lastStats.bitrateMbps =
        Math.round(((this.bytesInWindow * 8) / (elapsedSec * 1_000_000)) * 10) /
        10;
      this.decodedFramesInWindow = 0;
      this.bytesInWindow = 0;
      this.windowStartedAt = now;
    }
    return { ...this.lastStats };
  }

  private clearReorderFlushTimer(): void {
    if (this.reorderFlushTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.reorderFlushTimer);
      this.reorderFlushTimer = null;
    }
  }

  private clearUnorderedBuffers(): void {
    this.clearReorderFlushTimer();
    this.pendingAssemblies.clear();
    this.completedReorderedFrames.clear();
  }

  private isStaleFrameId(frameId: number): boolean {
    return (
      this.lastEnqueuedFrameId >= 0 &&
      frameId <= this.lastEnqueuedFrameId &&
      this.lastEnqueuedFrameId - frameId < 1_000
    );
  }

  private syncReorderFlushTimer(now: number): void {
    if (this.disposed || typeof window === "undefined") {
      this.clearReorderFlushTimer();
      return;
    }
    if (
      this.completedReorderedFrames.size === 0 &&
      this.pendingAssemblies.size === 0
    ) {
      this.clearReorderFlushTimer();
      return;
    }

    let earliestDeadlineMs = Infinity;
    for (const entry of this.completedReorderedFrames.values()) {
      const dl = entry.completedAtMs + REORDER_HOLD_TIMEOUT_MS;
      if (dl < earliestDeadlineMs) earliestDeadlineMs = dl;
    }
    for (const asm of this.pendingAssemblies.values()) {
      const timeoutMs = asm.isKeyframe
        ? AVCH_KEYFRAME_ASSEMBLY_TIMEOUT_MS
        : AVCH_ASSEMBLY_TIMEOUT_MS;
      const dl = asm.startedAt + timeoutMs;
      if (dl < earliestDeadlineMs) earliestDeadlineMs = dl;
    }

    if (!Number.isFinite(earliestDeadlineMs)) {
      this.clearReorderFlushTimer();
      return;
    }

    this.clearReorderFlushTimer();
    const waitMs = Math.max(15, Math.ceil(earliestDeadlineMs - now));
    this.reorderFlushTimer = window.setTimeout(() => {
      this.reorderFlushTimer = null;
      if (this.disposed) return;
      this.checkAssemblyTimeout(performance.now());
    }, waitMs);
  }

  private abandonMissingFrameGap(now: number): void {
    // 1. Если в reorder-буфере уже есть готовый опорный IDR-кадр — мгновенно прыгаем на него без PLI
    let newestKfId = -1;
    let newestKf: NativeEncodedFrame | null = null;
    for (const [id, entry] of this.completedReorderedFrames.entries()) {
      if (entry.frame.isKeyframe && id > newestKfId) {
        newestKfId = id;
        newestKf = entry.frame;
      }
    }

    if (newestKf) {
      for (const id of Array.from(this.pendingAssemblies.keys())) {
        if (id < newestKfId && newestKfId - id < 1_000) {
          this.pendingAssemblies.delete(id);
          this.rxIncompleteFramesInWindow += 1;
          this.lastStats.droppedFrames += 1;
        }
      }
      for (const id of Array.from(this.completedReorderedFrames.keys())) {
        if (id <= newestKfId && newestKfId - id < 1_000) {
          this.completedReorderedFrames.delete(id);
          if (id < newestKfId) {
            this.rxDropLateInWindow += 1;
            this.lastStats.droppedFrames += 1;
          }
        }
      }
      this.pushCompleteFrame(newestKf);
      this.drainOrderedFrames(now);
      this.syncReorderFlushTimer(now);
      return;
    }

    // 2. Иначе сбрасываем неполные delta-сборки (сохраняя ещё собирающиеся IDR-кадры) и запрашиваем IDR
    for (const [id, asm] of Array.from(this.pendingAssemblies.entries())) {
      if (!asm.isKeyframe) {
        this.pendingAssemblies.delete(id);
        this.rxIncompleteFramesInWindow += 1;
        this.lastStats.droppedFrames += 1;
      }
    }
    if (this.completedReorderedFrames.size > 0) {
      const orphaned = this.completedReorderedFrames.size;
      this.completedReorderedFrames.clear();
      this.rxDropLateInWindow += orphaned;
      this.lastStats.droppedFrames += orphaned;
    }
    this.awaitingKeyframe = true;
    this.rxKeyframeWaitsInWindow += 1;
    this.requestKeyframeThrottled();
    this.syncReorderFlushTimer(now);
  }

  private drainOrderedFrames(now: number): void {
    while (
      !this.disposed &&
      !this.awaitingKeyframe &&
      this.lastEnqueuedFrameId >= 0
    ) {
      const nextId = this.lastEnqueuedFrameId + 1;
      const nextEntry = this.completedReorderedFrames.get(nextId);
      if (!nextEntry) break;
      this.completedReorderedFrames.delete(nextId);
      this.pushCompleteFrame(nextEntry.frame);
    }

    if (this.completedReorderedFrames.size > 0) {
      let oldestCompletedAt = Infinity;
      for (const entry of this.completedReorderedFrames.values()) {
        if (entry.completedAtMs < oldestCompletedAt) {
          oldestCompletedAt = entry.completedAtMs;
        }
      }
      if (now - oldestCompletedAt >= REORDER_HOLD_TIMEOUT_MS) {
        this.abandonMissingFrameGap(now);
      }
    }
  }

  private handleAssembledFrame(frame: NativeEncodedFrame, now: number): void {
    // Локальный предпросмотр или скрытый плеер (нет <canvas>): не тратим память на reorder-буфер
    if (this.isLocalPreview || !this.targetCanvas) {
      this.pushCompleteFrame(frame);
      return;
    }

    if (frame.isKeyframe) {
      if (this.isStaleFrameId(frame.frameId)) {
        this.rxDropLateInWindow += 1;
        return;
      }
      // Опорный кадр — чистая точка синхронизации: сбрасываем устаревшие сборки и буферы старше него
      for (const id of Array.from(this.pendingAssemblies.keys())) {
        if (id < frame.frameId && frame.frameId - id < 1_000) {
          this.pendingAssemblies.delete(id);
          if (!this.awaitingKeyframe) {
            this.rxIncompleteFramesInWindow += 1;
            this.lastStats.droppedFrames += 1;
          }
        }
      }
      for (const id of Array.from(this.completedReorderedFrames.keys())) {
        if (id <= frame.frameId && frame.frameId - id < 1_000) {
          this.completedReorderedFrames.delete(id);
        }
      }
      this.pushCompleteFrame(frame);
      this.drainOrderedFrames(now);
      this.syncReorderFlushTimer(now);
      return;
    }

    if (this.awaitingKeyframe) {
      this.pushCompleteFrame(frame);
      return;
    }

    if (this.isStaleFrameId(frame.frameId)) {
      this.rxDropLateInWindow += 1;
      this.lastStats.droppedFrames += 1;
      return;
    }

    if (
      this.lastEnqueuedFrameId < 0 ||
      frame.frameId === this.lastEnqueuedFrameId + 1
    ) {
      this.pushCompleteFrame(frame);
      this.drainOrderedFrames(now);
      this.syncReorderFlushTimer(now);
      return;
    }

    const gap = frame.frameId - this.lastEnqueuedFrameId;
    if (gap > 1 && gap <= MAX_REORDER_BUFFER_FRAMES + 2) {
      // Кадр пришёл раньше предыдущего из-за ordered:false — кратко буферизуем для сборки в строгом порядке
      this.completedReorderedFrames.set(frame.frameId, {
        frame,
        completedAtMs: now,
      });
      if (this.completedReorderedFrames.size > MAX_REORDER_BUFFER_FRAMES) {
        this.abandonMissingFrameGap(now);
      } else {
        this.syncReorderFlushTimer(now);
      }
      return;
    }

    // Большой разрыв номеров кадров — потеряно слишком много кадров, запрашиваем чистый IDR
    this.abandonMissingFrameGap(now);
  }

  private checkAssemblyTimeout(now: number): void {
    let missingFrameExpired = false;
    for (const [id, asm] of Array.from(this.pendingAssemblies.entries())) {
      const timeoutMs = asm.isKeyframe
        ? AVCH_KEYFRAME_ASSEMBLY_TIMEOUT_MS
        : AVCH_ASSEMBLY_TIMEOUT_MS;
      if (
        asm.receivedCount < asm.chunkCount &&
        now - asm.startedAt >= timeoutMs
      ) {
        this.pendingAssemblies.delete(id);
        this.rxIncompleteFramesInWindow += 1;
        this.rxDropLateInWindow += 1;
        this.lastStats.droppedFrames += 1;
        if (!this.awaitingKeyframe && !this.isStaleFrameId(id)) {
          missingFrameExpired = true;
        }
      }
    }

    let reorderExpired = false;
    for (const entry of this.completedReorderedFrames.values()) {
      if (now - entry.completedAtMs >= REORDER_HOLD_TIMEOUT_MS) {
        reorderExpired = true;
        break;
      }
    }

    if (missingFrameExpired || reorderExpired) {
      this.abandonMissingFrameGap(now);
      return;
    }

    this.syncReorderFlushTimer(now);
  }

  private flushRxTelemetrySlice(): void {
    if (this.disposed || !this.peerId) return;
    const now = performance.now();
    this.checkAssemblyTimeout(now);

    const hasActivity =
      this.rxPacketsInWindow > 0 ||
      this.rxDecodedInWindow > 0 ||
      this.rxDropLateInWindow > 0 ||
      this.rxDropOverflowInWindow > 0 ||
      this.rxIncompleteFramesInWindow > 0 ||
      this.rxKeyframeWaitsInWindow > 0 ||
      this.rxPliSentInWindow > 0 ||
      this.rxRenderedInWindow > 0 ||
      this.rxDroppedRenderInWindow > 0 ||
      this.rxRepeatedRenderInWindow > 0;
    if (!hasActivity) {
      this.rxWindowStartedAt = now;
      return;
    }

    const elapsedSec = Math.max(0.1, (now - this.rxWindowStartedAt) / 1000);
    const rxFps = (this.rxDecodedInWindow / elapsedSec).toFixed(1);
    const renderedFps = (this.rxRenderedInWindow / elapsedSec).toFixed(1);
    const bitrateKbps = Math.round(
      (this.rxBytesInWindow * 8) / (elapsedSec * 1000)
    );
    const resWidth = this.lastStats.width || this.configuredWidth;
    const resHeight = this.lastStats.height || this.configuredHeight;
    const decodeQueue = this.decoder?.decodeQueueSize ?? 0;
    const targetBufMs = this.computeTargetJitterDelayMs();
    const jitterBufMs =
      this.rxJitterBufSamples > 0
        ? Math.round(this.rxJitterBufDelayMsSum / this.rxJitterBufSamples)
        : this.frameQueue.length > 0
          ? Math.round(this.frameQueue.length * this.computeFrameIntervalMs())
          : 0;

    blackBox.logWebRtcNet(
      "INFO",
      `Native video rx (${this.peerId}): rx_fps=${rxFps} decoded=${this.rxDecodedInWindow} drop_late=${this.rxDropLateInWindow} drop_overflow=${this.rxDropOverflowInWindow} incomplete_frames=${this.rxIncompleteFramesInWindow} keyframe_waits=${this.rxKeyframeWaitsInWindow} pli=${this.rxPliSentInWindow} res=${resWidth}x${resHeight} bitrate=${bitrateKbps}kbps jitter=${Math.round(this.jitterMs)}ms jitter_buf_ms=${jitterBufMs} target_buf=${targetBufMs}ms | [NATIVE-RENDER] rendered_fps=${renderedFps} dropped_render=${this.rxDroppedRenderInWindow} repeated_render=${this.rxRepeatedRenderInWindow} queue_depth=${this.frameQueue.length} enc_queue=${this.encodedQueue.length} decode_queue=${decodeQueue} attached=${this.targetCanvas ? 1 : 0}`
    );

    this.rxPacketsInWindow = 0;
    this.rxDecodedInWindow = 0;
    this.rxBytesInWindow = 0;
    this.rxDropLateInWindow = 0;
    this.rxDropOverflowInWindow = 0;
    this.rxIncompleteFramesInWindow = 0;
    this.rxKeyframeWaitsInWindow = 0;
    this.rxPliSentInWindow = 0;
    this.rxJitterBufDelayMsSum = 0;
    this.rxJitterBufSamples = 0;
    this.rxRenderedInWindow = 0;
    this.rxDroppedRenderInWindow = 0;
    this.rxRepeatedRenderInWindow = 0;
    this.rxWindowStartedAt = now;
  }

  private logDecoderQueueOverflow(
    queueSize: number,
    reason:
      | "encoded_queue_overflow"
      | "decode_queue_critical_stall",
    limit: number
  ): void {
    if (this.isLocalPreview) {
      return;
    }
    const now = Date.now();
    if (now - this.lastQueueOverflowWarnAt < DECODER_LOG_THROTTLE_MS) {
      return;
    }
    this.lastQueueOverflowWarnAt = now;
    blackBox.logWebRtcNet(
      "WARN",
      `Native video decoder queue overflow (${this.peerLabel}): reason=${reason} action=request_idr queueSize=${queueSize} limit=${limit}`
    );
  }

  private requestKeyframeThrottled(force = false): void {
    if (this.isLocalPreview || !this.onRequestKeyframe) {
      return;
    }
    const now = Date.now();
    if (!force && now - this.lastKeyframeRequestAt < IDR_REQUEST_THROTTLE_MS) {
      return;
    }
    this.lastKeyframeRequestAt = now;
    const sent = this.onRequestKeyframe();
    if (sent !== false) {
      this.rxPliSentInWindow += 1;
    }
  }

  private logDecoderDecodeError(reason: string, queueSize: number): void {
    const now = Date.now();
    if (now - this.lastDecodeErrorLogAt < DECODER_LOG_THROTTLE_MS) {
      return;
    }
    this.lastDecodeErrorLogAt = now;
    blackBox.logWebRtcNet(
      "ERROR",
      `Native video VideoDecoder decode failed (${this.peerLabel}): reason=${reason} decodeQueueSize=${queueSize}`
    );
  }

  public pushChunkPacket(raw: ArrayBuffer): void {
    if (this.disposed || raw.byteLength <= CHUNK_HEADER_LEN) return;
    const view = new DataView(raw);
    if (
      view.getUint8(0) !== 0x41 ||
      view.getUint8(1) !== 0x56 ||
      view.getUint8(2) !== 0x43 ||
      view.getUint8(3) !== 0x48
    ) {
      return;
    }

    const isKeyframe = (view.getUint8(4) & 1) !== 0;
    const encoderId = view.getUint8(5);
    const chunkIdx = view.getUint8(6);
    const chunkCount = view.getUint8(7);
    const frameId = view.getUint32(8, true);
    const timestampMs = view.getUint32(12, true);
    const width = view.getUint16(16, true);
    const height = view.getUint16(18, true);
    const actualFps = view.getUint16(20, true) / 10;
    const bitrateKbps = view.getUint16(22, true);

    if (chunkCount === 0 || chunkIdx >= chunkCount) {
      this.rxIncompleteFramesInWindow += 1;
      this.lastStats.droppedFrames += 1;
      return;
    }

    const now = performance.now();
    this.checkAssemblyTimeout(now);

    const payload = new Uint8Array(raw, CHUNK_HEADER_LEN);
    this.bytesInWindow += payload.byteLength;
    this.rxBytesInWindow += payload.byteLength;
    this.rxPacketsInWindow += 1;

    // В режиме ordered:false устаревшие чанки уже пройденных кадров безопасно отбрасываем сразу
    if (
      !this.isLocalPreview &&
      this.targetCanvas &&
      this.isStaleFrameId(frameId)
    ) {
      this.rxDropLateInWindow += 1;
      return;
    }

    // При ожидании опорного IDR не тратим память на сборку неполных P-кадров (после первого кадра)
    if (
      !this.isLocalPreview &&
      this.targetCanvas &&
      this.awaitingKeyframe &&
      !isKeyframe &&
      this.firstFrameFired
    ) {
      this.requestKeyframeThrottled();
      return;
    }

    if (chunkCount === 1) {
      this.pendingAssemblies.delete(frameId);
      this.handleAssembledFrame(
        {
          isKeyframe,
          encoderId,
          encoderName: encoderIdToName(encoderId),
          captureMethodId: 0,
          captureMethod: "NATIVE_RUST",
          frameId,
          timestampMs,
          width,
          height,
          actualFps,
          bitrateKbps,
          droppedFrames: 0,
          // Делаем независимую копию payload, т.к. буфер DataChannel может переиспользоваться
          payload: payload.slice(),
        },
        now
      );
      return;
    }

    let asm = this.pendingAssemblies.get(frameId);
    if (!asm || asm.chunkCount !== chunkCount) {
      if (this.pendingAssemblies.size >= MAX_PENDING_ASSEMBLIES) {
        let oldestId: number | null = null;
        let oldestStartedAt = Infinity;
        for (const [id, entry] of this.pendingAssemblies.entries()) {
          if (entry.startedAt < oldestStartedAt) {
            oldestStartedAt = entry.startedAt;
            oldestId = id;
          }
        }
        if (oldestId !== null) {
          this.pendingAssemblies.delete(oldestId);
          this.rxIncompleteFramesInWindow += 1;
          this.lastStats.droppedFrames += 1;
        }
      }
      asm = {
        frameId,
        isKeyframe,
        encoderId,
        timestampMs,
        width,
        height,
        actualFps,
        bitrateKbps,
        chunkCount,
        receivedCount: 0,
        startedAt: now,
        chunks: new Array<Uint8Array | null>(chunkCount).fill(null),
      };
      this.pendingAssemblies.set(frameId, asm);
      this.syncReorderFlushTimer(now);
    }

    if (!asm.chunks[chunkIdx]) {
      asm.chunks[chunkIdx] = payload.slice();
      asm.receivedCount += 1;
    }

    if (asm.receivedCount === asm.chunkCount) {
      let totalLen = 0;
      for (const part of asm.chunks) {
        if (part) totalLen += part.byteLength;
      }
      const merged = new Uint8Array(totalLen);
      let offset = 0;
      for (const part of asm.chunks) {
        if (!part) continue;
        merged.set(part, offset);
        offset += part.byteLength;
      }
      this.pendingAssemblies.delete(frameId);
      this.handleAssembledFrame(
        {
          isKeyframe: asm.isKeyframe,
          encoderId: asm.encoderId,
          encoderName: encoderIdToName(asm.encoderId),
          captureMethodId: 0,
          captureMethod: "NATIVE_RUST",
          frameId: asm.frameId,
          timestampMs: asm.timestampMs,
          width: asm.width,
          height: asm.height,
          actualFps: asm.actualFps,
          bitrateKbps: asm.bitrateKbps,
          droppedFrames: 0,
          payload: merged,
        },
        now
      );
    }
  }

  public pushCompleteFrame(frame: NativeEncodedFrame): void {
    if (this.disposed) return;

    const now = performance.now();
    this.lastSeenFrameId = frame.frameId;
    this.lastStats.active = true;
    this.lastStats.encoderName = frame.encoderName;
    // INVARIANT: Never overwrite hardwareMode back to "GPU" once WebCodecs SW fallback is active (Audit 3.6).
    if (this.preferSoftware) {
      this.lastStats.hardwareMode = "CPU";
      this.lastStats.encoderFriendlyName = "WebCodecs H.264 (SW)";
    } else {
      this.lastStats.hardwareMode = frame.encoderId === 0 ? "CPU" : "GPU";
      this.lastStats.encoderFriendlyName =
        frame.encoderName && frame.encoderName !== "H264"
          ? `WebCodecs H.264 (${frame.encoderName})`
          : "WebCodecs H.264";
    }
    this.lastStats.width = frame.width;
    this.lastStats.height = frame.height;
    if (frame.actualFps > 0 && this.lastStats.fps === 0) {
      this.lastStats.fps = Math.round(frame.actualFps);
    }
    if (frame.bitrateKbps > 0 && this.lastStats.bitrateMbps === 0) {
      this.lastStats.bitrateMbps =
        Math.round((frame.bitrateKbps / 1000) * 10) / 10;
    }

    let networkLatenessMs = 0;
    if (!this.isLocalPreview) {
      networkLatenessMs = this.updateJitterEstimate(
        now,
        frame.timestampMs,
        frame.actualFps
      );
    }

    // Сохраняем последний опорный кадр для мгновенного старта при маунте StreamPlayer
    if (frame.isKeyframe) {
      this.cachedKeyframe = {
        frame: {
          ...frame,
          payload: frame.payload.slice(),
        },
        receivedAtMs: now,
      };
    }

    // Сообщаем UI о наличии активного стрима сразу по первому кадру (даже до маунта <canvas>)
    if (!this.firstFrameFired) {
      this.firstFrameFired = true;
      this.onFirstFrame?.();
    }

    // Если плеер скрыт или окно свернуто — не декодируем и не рисуем ничего в фоне (0% GPU/CPU)
    if (!this.targetCanvas) {
      return;
    }

    if (
      typeof VideoDecoder === "undefined" ||
      typeof EncodedVideoChunk === "undefined"
    ) {
      return;
    }

    // Локальный предпросмотр ограничиваем 15 FPS без накопления очереди
    if (this.isLocalPreview) {
      if (!frame.isKeyframe) {
        if (
          this.awaitingKeyframe ||
          now - this.lastLocalPreviewFeedAt < LOCAL_PREVIEW_FRAME_INTERVAL_MS ||
          this.encodedQueue.length > 0
        ) {
          return;
        }
      } else {
        this.encodedQueue.length = 0;
        this.awaitingKeyframe = false;
      }
      this.encodedQueue.push({
        ...frame,
        payload: frame.payload.slice(),
      });
      this.lastEnqueuedFrameId = frame.frameId;
      this.pumpDecoderQueue();
      return;
    }

    // Удалённый зритель: при ожидании опорного кадра пропускаем P-кадры и запрашиваем IDR
    if (this.awaitingKeyframe && !frame.isKeyframe) {
      this.rxKeyframeWaitsInWindow += 1;
      this.requestKeyframeThrottled();
      return;
    }

    if (frame.isKeyframe) {
      this.awaitingKeyframe = false;
      // Если в очереди скопился устаревший GOP (> 12 кадров) и пришёл свежий IDR — прыгаем сразу на него
      if (this.encodedQueue.length > 12) {
        const dropped = this.encodedQueue.length;
        const decoderBacklogged =
          (this.decoder?.decodeQueueSize ?? 0) >= DECODER_FEED_HIGH_WATERMARK;
        if (decoderBacklogged) {
          this.rxDropOverflowInWindow += dropped;
        } else {
          this.rxDropLateInWindow += dropped;
        }
        this.lastStats.droppedFrames += dropped;
        this.encodedQueue.length = 0;
      }
    } else if (
      this.lastEnqueuedFrameId >= 0 &&
      frame.frameId <= this.lastEnqueuedFrameId &&
      this.lastEnqueuedFrameId - frame.frameId < 1_000
    ) {
      // Кадр пришёл с опозданием (старше уже поставленных в очередь)
      this.rxDropLateInWindow += 1;
      this.lastStats.droppedFrames += 1;
      return;
    } else if (
      this.lastEnqueuedFrameId >= 0 &&
      frame.frameId > this.lastEnqueuedFrameId + 1
    ) {
      // Отправитель сбросил P-кадры из-за перегрузки TURN или произошёл пропуск — ждём чистый IDR
      this.awaitingKeyframe = true;
      this.rxKeyframeWaitsInWindow += 1;
      this.requestKeyframeThrottled();
      return;
    }

    const targetDelayMs = this.computeTargetJitterDelayMs();
    if (this.encodedFrameLateByTs.size >= 64) {
      const oldestKey = this.encodedFrameLateByTs.keys().next().value;
      if (oldestKey !== undefined) {
        this.encodedFrameLateByTs.delete(oldestKey);
      }
    }
    this.encodedFrameLateByTs.set(
      Math.round(frame.timestampMs),
      networkLatenessMs > targetDelayMs
    );

    this.encodedQueue.push(frame);
    this.lastEnqueuedFrameId = frame.frameId;

    // Защита от неограниченного роста encodedQueue при запредельной перегрузке GPU
    if (this.encodedQueue.length > MAX_ENCODED_QUEUE_FRAMES) {
      let newestKfIdx = -1;
      for (let i = this.encodedQueue.length - 1; i >= 0; i -= 1) {
        if (this.encodedQueue[i]?.isKeyframe) {
          newestKfIdx = i;
          break;
        }
      }
      if (newestKfIdx > 0) {
        this.encodedQueue.splice(0, newestKfIdx);
        this.rxDropOverflowInWindow += newestKfIdx;
        this.lastStats.droppedFrames += newestKfIdx;
      } else {
        const dropped = this.encodedQueue.length;
        this.encodedQueue.length = 0;
        this.awaitingKeyframe = true;
        this.rxDropOverflowInWindow += dropped;
        this.lastStats.droppedFrames += dropped;
        this.logDecoderQueueOverflow(
          dropped,
          "encoded_queue_overflow",
          MAX_ENCODED_QUEUE_FRAMES
        );
        this.requestKeyframeThrottled();
        return;
      }
    }

    this.pumpDecoderQueue();
  }

  private pumpDecoderQueue(): void {
    if (this.disposed || !this.targetCanvas || this.decoderConfiguring) return;

    const nowPerf = performance.now();
    if (this.decoder && this.decoder.state === "configured") {
      const qSize = this.decoder.decodeQueueSize;
      if (qSize > CRITICAL_DECODE_QUEUE_LIMIT) {
        if (this.highQueueSince === null) {
          this.highQueueSince = nowPerf;
        } else if (nowPerf - this.highQueueSince >= CRITICAL_DECODE_QUEUE_STALL_MS) {
          const nowMs = Date.now();
          if (nowMs - this.lastDecoderResetAt >= IDR_REQUEST_THROTTLE_MS) {
            this.lastDecoderResetAt = nowMs;
            try {
              this.decoder.reset();
            } catch {
              // ignore
            }
            this.highQueueSince = null;
            this.awaitingKeyframe = true;
            const dropped = this.encodedQueue.length;
            this.encodedQueue.length = 0;
            this.encodedFrameLateByTs.clear();
            if (!this.isLocalPreview) {
              this.rxDropOverflowInWindow += Math.max(1, dropped);
              this.lastStats.droppedFrames += Math.max(1, dropped);
              this.logDecoderQueueOverflow(
                qSize,
                "decode_queue_critical_stall",
                CRITICAL_DECODE_QUEUE_LIMIT
              );
              this.requestKeyframeThrottled(true);
            }
            return;
          }
        }
      } else {
        this.highQueueSince = null;
      }
    }

    while (this.encodedQueue.length > 0 && !this.disposed && this.targetCanvas) {
      const frame = this.encodedQueue[0];
      if (!frame) break;

      const needConfigure =
        !this.decoder ||
        this.decoder.state !== "configured" ||
        this.configuredWidth !== frame.width ||
        this.configuredHeight !== frame.height;

      if (needConfigure) {
        if (!frame.isKeyframe) {
          this.encodedQueue.shift();
          this.awaitingKeyframe = true;
          this.rxKeyframeWaitsInWindow += 1;
          this.requestKeyframeThrottled();
          continue;
        }
        const codecStr = extractAvcCodecStringFromAnnexB(frame.payload);
        // Оставляем опорный кадр в голове encodedQueue: reconfigureDecoderAsync
        // проверит await VideoDecoder.isConfigSupported(...) до configure() и вызовет pumpDecoderQueue().
        void this.reconfigureDecoderAsync(codecStr, frame.width, frame.height);
        return;
      }

      if (!this.decoder || this.decoder.state !== "configured") {
        return;
      }

      // Не забиваем внутреннюю очередь WebCodecs при TURN-пачках — ждём output() и докачиваем
      if (this.decoder.decodeQueueSize >= DECODER_FEED_HIGH_WATERMARK) {
        break;
      }

      this.encodedQueue.shift();
      try {
        const chunk = new EncodedVideoChunk({
          type: frame.isKeyframe ? "key" : "delta",
          timestamp: frame.timestampMs * 1_000,
          data: frame.payload,
        });
        this.decoder.decode(chunk);
        if (this.isLocalPreview) {
          this.lastLocalPreviewFeedAt = performance.now();
        }
        if (frame.isKeyframe) {
          this.awaitingKeyframe = false;
        }
      } catch (err) {
        const queueSize = this.decoder?.decodeQueueSize ?? 0;
        const reason = err instanceof Error ? err.message : String(err);
        this.awaitingKeyframe = true;
        this.encodedQueue.length = 0;
        this.logDecoderDecodeError(reason, queueSize);
        this.recordDecodeErrorAndMaybeFallback(reason);
        this.requestKeyframeThrottled();
        break;
      }
    }
  }

  private recordDecodeErrorAndMaybeFallback(
    reason: string,
    forceImmediateFallback = false
  ): void {
    const now = Date.now();
    if (now - this.decodeErrorWindowStart > 4_000) {
      this.decodeErrorWindowStart = now;
      this.consecutiveDecodeErrors = 1;
    } else {
      this.consecutiveDecodeErrors += 1;
    }

    if (
      !this.preferSoftware &&
      (forceImmediateFallback || this.consecutiveDecodeErrors >= 3)
    ) {
      this.preferSoftware = true;
      this.consecutiveDecodeErrors = 0;
      this.lastStats.hardwareMode = "CPU";
      this.lastStats.encoderFriendlyName = "WebCodecs H.264 (SW)";
      blackBox.logWebRtcNet(
        "WARN",
        `WEBCODECS_FALLBACK_SW (${this.peerLabel}): switching VideoDecoder to prefer-software (${forceImmediateFallback ? "unsupported hardware config" : "3 consecutive errors"}, last=${reason})`
      );
      this.closeDecoder();
      this.awaitingKeyframe = true;
      this.encodedQueue.length = 0;
      this.requestKeyframeThrottled(true);
    }
  }

  private async reconfigureDecoderAsync(
    codec: string,
    width: number,
    height: number
  ): Promise<void> {
    this.clearFrameQueueAndRaf();
    this.closeDecoder();
    const cfgGen = ++this.decoderConfigGen;
    this.decoderConfiguring = true;

    try {
      const baseConfig: VideoDecoderConfig = {
        codec,
        codedWidth: width,
        codedHeight: height,
        colorSpace: {
          primaries: "bt709",
          transfer: "bt709",
          matrix: "bt709",
          fullRange: true,
        },
        optimizeForLatency: true,
        // Annex-B формат (без description -> WebCodecs принимает start-codes 00 00 00 01)
      };

      // INVARIANT: Await VideoDecoder.isConfigSupported() BEFORE calling configure() so
      // unsupported GPUs proactively select prefer-software without entering a decode error loop (Audit 3.6).
      if (
        !this.preferSoftware &&
        typeof VideoDecoder.isConfigSupported === "function"
      ) {
        const hwCacheKey = `hw:${codec}:${width}x${height}`;
        let hwSupported = this.hwSupportCache.get(hwCacheKey);
        if (hwSupported === undefined) {
          try {
            const res = await VideoDecoder.isConfigSupported({
              ...baseConfig,
              hardwareAcceleration: "prefer-hardware",
            });
            hwSupported = Boolean(res?.supported);
            this.hwSupportCache.set(hwCacheKey, hwSupported);
          } catch {
            hwSupported = false;
          }
        }
        if (
          this.disposed ||
          !this.targetCanvas ||
          cfgGen !== this.decoderConfigGen
        ) {
          return;
        }
        if (!hwSupported) {
          this.preferSoftware = true;
          this.consecutiveDecodeErrors = 0;
          this.lastStats.hardwareMode = "CPU";
          this.lastStats.encoderFriendlyName = "WebCodecs H.264 (SW)";
          blackBox.logWebRtcNet(
            "WARN",
            `WEBCODECS_FALLBACK_SW (${this.peerLabel}): isConfigSupported(prefer-hardware)=false for ${codec} ${width}x${height}; switching to prefer-software`
          );
        }
      }

      let hwAccel: HardwareAcceleration = this.preferSoftware
        ? "prefer-software"
        : "prefer-hardware";

      if (
        this.preferSoftware &&
        typeof VideoDecoder.isConfigSupported === "function"
      ) {
        const swCacheKey = `sw:${codec}:${width}x${height}`;
        let swSupported = this.hwSupportCache.get(swCacheKey);
        if (swSupported === undefined) {
          try {
            const res = await VideoDecoder.isConfigSupported({
              ...baseConfig,
              hardwareAcceleration: "prefer-software",
            });
            swSupported = Boolean(res?.supported);
            this.hwSupportCache.set(swCacheKey, swSupported);
          } catch {
            swSupported = false;
          }
        }
        if (
          this.disposed ||
          !this.targetCanvas ||
          cfgGen !== this.decoderConfigGen
        ) {
          return;
        }
        if (!swSupported) {
          hwAccel = "no-preference";
        }
      }

      const decoderConfig: VideoDecoderConfig = {
        ...baseConfig,
        hardwareAcceleration: hwAccel,
      };

      this.lastLocalPreviewDrawAt = 0;
      this.lastLocalPreviewFeedAt = 0;
      this.highQueueSince = null;
      this.decoder = new VideoDecoder({
        output: (videoFrame: VideoFrame) => {
          if (this.disposed || !this.targetCanvas) {
            videoFrame.close();
            return;
          }
          this.consecutiveDecodeErrors = 0;
          const pendingQueue = this.decoder?.decodeQueueSize ?? 0;
          if (pendingQueue <= CRITICAL_DECODE_QUEUE_LIMIT) {
            this.highQueueSince = null;
          }
          this.decodedFramesInWindow += 1;
          this.rxDecodedInWindow += 1;

          const now = performance.now();
          const sourceTsMs =
            typeof videoFrame.timestamp === "number" &&
            Number.isFinite(videoFrame.timestamp)
              ? videoFrame.timestamp / 1_000
              : now;
          const tsKey = Math.round(sourceTsMs);
          const arrivedLate = this.encodedFrameLateByTs.get(tsKey) ?? false;
          this.encodedFrameLateByTs.delete(tsKey);
          this.frameQueue.push({
            frame: videoFrame,
            sourceTsMs,
            enqueuedAtMs: now,
            arrivedLate,
          });
          this.lastFrameEnqueuedAtMs = now;

          const targetDelayMs = this.computeTargetJitterDelayMs();
          const maxQueueDepth = this.computeMaxRenderQueueDepth(targetDelayMs);
          while (this.frameQueue.length > maxQueueDepth) {
            const oldSlot = this.frameQueue.shift();
            if (oldSlot) {
              try {
                oldSlot.frame.close();
              } catch {
                // Игнорируем ошибку закрытия устаревшего кадра
              }
              if (!this.isLocalPreview) {
                this.rxDroppedRenderInWindow += 1;
                this.rxDropOverflowInWindow += 1;
              }
            }
          }
          this.ensureRenderLoopStarted();

          // Как только GPU освободил слот декодера — подаём следующий кадр из encodedQueue
          if (this.encodedQueue.length > 0) {
            this.pumpDecoderQueue();
          }
        },
        error: (err: DOMException) => {
          const queueSize = this.decoder?.decodeQueueSize ?? 0;
          const reason = err?.message || err?.name || String(err || "unknown");
          this.awaitingKeyframe = true;
          this.encodedQueue.length = 0;
          blackBox.logWebRtcNet(
            "ERROR",
            `Native video VideoDecoder error (${this.peerLabel}): reason=${reason} decodeQueueSize=${queueSize} hwAccel=${this.preferSoftware ? "prefer-software" : "prefer-hardware"}`
          );
          this.recordDecodeErrorAndMaybeFallback(reason);
          this.requestKeyframeThrottled();
        },
      });

      this.decoder.configure(decoderConfig);
      this.configuredWidth = width;
      this.configuredHeight = height;
      if (this.preferSoftware) {
        this.lastStats.hardwareMode = "CPU";
        this.lastStats.encoderFriendlyName = "WebCodecs H.264 (SW)";
      }
      this.decoderConfiguring = false;
      this.pumpDecoderQueue();
    } catch (err) {
      if (cfgGen !== this.decoderConfigGen) {
        return;
      }
      const reason = err instanceof Error ? err.message : String(err);
      const isNotSupported =
        err instanceof DOMException && err.name === "NotSupportedError";
      blackBox.logWebRtcNet(
        "ERROR",
        `Native video VideoDecoder configure failed (${this.peerLabel}): reason=${reason} codec=${codec} res=${width}x${height}`
      );
      this.decoder = null;
      this.decoderConfiguring = false;
      this.awaitingKeyframe = true;
      this.encodedQueue.length = 0;
      this.recordDecodeErrorAndMaybeFallback(reason, isNotSupported);
      this.requestKeyframeThrottled();
    } finally {
      if (cfgGen === this.decoderConfigGen) {
        this.decoderConfiguring = false;
      }
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.highQueueSince = null;
    this.encodedQueue.length = 0;
    this.encodedFrameLateByTs.clear();
    this.cachedKeyframe = null;
    this.clearFrameQueueAndRaf();
    if (this.rxReportTicker) {
      this.rxReportTicker.stop();
      this.rxReportTicker = null;
    }
    this.clearUnorderedBuffers();
    this.closeDecoder();
    for (const track of this.stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Игнорируем
      }
    }
    if (this.targetCanvas) {
      this.targetCanvas.width = 0;
      this.targetCanvas.height = 0;
      this.targetCanvas = null;
      this.ctx2d = null;
    }
  }
}

// ============================================================================
// Управление активной локальной сессией нативного Rust-стриминга
// ============================================================================

let activeLocalDecoder: NativeH264CanvasDecoder | null = null;
let nativeStreamSessionGen = 0;
let activeLocalStats: NativeStreamRuntimeStats = {
  active: false,
  captureMethod: "",
  encoderName: "",
  encoderFriendlyName: "",
  hardwareMode: "GPU",
  width: 0,
  height: 0,
  fps: 0,
  bitrateMbps: 0,
  droppedFrames: 0,
};
let syntheticTestTimer: number | null = null;

interface NativeStreamTestHarness {
  start?: (
    config: StreamQualityConfig,
    width: number,
    height: number,
    onEncodedFrame: (frame: NativeEncodedFrame) => void
  ) => Promise<NativeStreamSessionResult>;
  updateConfig?: (bitrateKbps?: number, fps?: number) => void;
  requestKeyframe?: () => void;
  stop?: () => void;
}

declare global {
  interface Window {
    __ANDROMEDA_NATIVE_STREAM_TEST_HARNESS__?: NativeStreamTestHarness;
  }
}

export function getActiveLocalNativeDecoder(): NativeH264CanvasDecoder | null {
  return activeLocalDecoder;
}

export function getActiveNativeStreamStats(): NativeStreamRuntimeStats {
  return { ...activeLocalStats };
}

export async function startNativeStreamSession(
  config: StreamQualityConfig,
  targetDimensions: { width: number; height: number },
  onEncodedFrame: (frame: NativeEncodedFrame) => void,
  networkContext?: { isRelay?: boolean; viewerCount?: number }
): Promise<NativeStreamSessionResult> {
  stopNativeStreamSession();
  const sessionGen = ++nativeStreamSessionGen;

  const width = Math.max(640, targetDimensions.width - (targetDimensions.width % 2));
  const height = Math.max(360, targetDimensions.height - (targetDimensions.height % 2));
  const bitrateKbps = Math.max(
    800,
    Math.min(20_000, Math.round(config.bitrateMbps * 1_000))
  );

  // Режим автоматических тестов / браузерного предпросмотра (без Tauri)
  if (!isTauriRuntime()) {
    const harness =
      typeof window !== "undefined"
        ? window.__ANDROMEDA_NATIVE_STREAM_TEST_HARNESS__
        : undefined;
    if (harness?.start) {
      const res = await harness.start(config, width, height, onEncodedFrame);
      activeLocalStats = {
        active: true,
        captureMethod: res.startInfo.captureMethod,
        encoderName: res.startInfo.encoderName,
        encoderFriendlyName: res.startInfo.encoderFriendlyName,
        hardwareMode: res.startInfo.encoderName === "Software" ? "CPU" : "GPU",
        width: res.startInfo.width,
        height: res.startInfo.height,
        fps: res.startInfo.fps,
        bitrateMbps: Math.round((res.startInfo.bitrateKbps / 1000) * 10) / 10,
        droppedFrames: 0,
      };
      blackBox.logRustCapture(
        "INFO",
        `Native stream harness active: method=${res.startInfo.captureMethod} encoder=${res.startInfo.encoderName} ${res.startInfo.width}x${res.startInfo.height}@${res.startInfo.fps}fps ${res.startInfo.bitrateKbps}kbps`
      );
      return res;
    }

    // Чистый локальный canvas-предпросмотр вне Tauri
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    let frameNum = 0;
    const drawFrame = () => {
      frameNum += 1;
      if (!ctx) return;
      ctx.fillStyle = "#0b1120";
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = "#3b82f6";
      ctx.font = "bold 28px monospace";
      ctx.fillText(
        `Andromeda Native Stream Preview (${width}x${height} @ ${config.fps}fps) #${frameNum}`,
        32,
        64
      );
    };
    drawFrame();
    syntheticTestTimer = window.setInterval(
      drawFrame,
      Math.max(16, Math.round(1000 / config.fps))
    );
    const previewStream = canvas.captureStream(config.fps);
    const startInfo: NativeStreamStartInfo = {
      captureMethod:
        config.sourceKind === "window" ? "WGC_WINDOW" : "WGC_MONITOR",
      encoderName: "Software",
      encoderFriendlyName: "Preview Synthetic Stream",
      width,
      height,
      fps: config.fps,
      bitrateKbps,
    };
    activeLocalStats = {
      active: true,
      captureMethod: startInfo.captureMethod,
      encoderName: startInfo.encoderName,
      encoderFriendlyName: startInfo.encoderFriendlyName,
      hardwareMode: "CPU",
      width,
      height,
      fps: config.fps,
      bitrateMbps: config.bitrateMbps,
      droppedFrames: 0,
    };
    blackBox.logRustCapture(
      "INFO",
      `Preview stream started: method=${startInfo.captureMethod} encoder=${startInfo.encoderName} ${width}x${height}@${config.fps}fps`
    );
    return { previewStream, startInfo };
  }

  // Нативный Windows Rust-движок (WGC / DXGI Desktop Duplication + MF H.264 NVENC/AMF/QSV/Software)
  const localDecoder = new NativeH264CanvasDecoder(width, height, config.fps);
  activeLocalDecoder = localDecoder;

  let startInfo: NativeStreamStartInfo;
  try {
    startInfo = await startNativeScreenStream(
      {
        sourceKind: config.sourceKind === "window" ? "window" : "monitor",
        hwnd: config.sourceKind === "window" ? (config.hwnd ?? null) : null,
        hmonitor: config.hmonitor ?? null,
        monitorId: config.sourceId ?? null,
        width,
        height,
        fps: config.fps,
        bitrateKbps,
        encoderPreference: config.encoder,
        isRelay: Boolean(networkContext?.isRelay),
        viewerCount: Math.max(1, Math.round(networkContext?.viewerCount ?? 1)),
        resolutionPreset: config.resolution,
      },
      (rawPacket) => {
        if (sessionGen !== nativeStreamSessionGen) return;
        const frame = parseRustVideoPacket(rawPacket);
        if (!frame) return;
        activeLocalStats = {
          active: true,
          captureMethod: frame.captureMethod,
          encoderName: frame.encoderName,
          encoderFriendlyName:
            startInfo?.encoderFriendlyName || frame.encoderName,
          hardwareMode: frame.encoderId === 0 ? "CPU" : "GPU",
          width: frame.width,
          height: frame.height,
          fps: frame.actualFps > 0 ? Math.round(frame.actualFps) : config.fps,
          bitrateMbps: Math.round((frame.bitrateKbps / 1000) * 10) / 10,
          droppedFrames: frame.droppedFrames,
        };
        localDecoder.pushCompleteFrame(frame);
        onEncodedFrame(frame);
      }
    );
  } catch (err) {
    localDecoder.dispose();
    if (activeLocalDecoder === localDecoder) {
      activeLocalDecoder = null;
    }
    blackBox.logRustCapture(
      "ERROR",
      `Native Rust stream failed to start: ${err instanceof Error ? err.message : String(err)}`
    );
    throw err;
  }

  // Если пользователь вышел из комнаты, пока запускался Rust-стрим — немедленно гасим поток без утечки
  if (sessionGen !== nativeStreamSessionGen) {
    localDecoder.dispose();
    if (activeLocalDecoder === localDecoder) {
      activeLocalDecoder = null;
    }
    void stopNativeScreenStream();
    throw new Error("Трансляция отменена при выходе из комнаты");
  }

  activeLocalStats = {
    active: true,
    captureMethod: startInfo.captureMethod,
    encoderName: startInfo.encoderName,
    encoderFriendlyName: startInfo.encoderFriendlyName,
    hardwareMode: startInfo.encoderName === "Software" ? "CPU" : "GPU",
    width: startInfo.width,
    height: startInfo.height,
    fps: startInfo.fps,
    bitrateMbps: Math.round((startInfo.bitrateKbps / 1000) * 10) / 10,
    droppedFrames: 0,
  };

  return {
    previewStream: localDecoder.getStream(),
    startInfo,
  };
}

export function stopNativeStreamSession(): void {
  nativeStreamSessionGen += 1;
  if (syntheticTestTimer !== null) {
    window.clearInterval(syntheticTestTimer);
    syntheticTestTimer = null;
  }
  if (typeof window !== "undefined") {
    window.__ANDROMEDA_NATIVE_STREAM_TEST_HARNESS__?.stop?.();
  }
  if (activeLocalDecoder) {
    activeLocalDecoder.dispose();
    activeLocalDecoder = null;
  }
  if (activeLocalStats.active) {
    activeLocalStats = {
      ...activeLocalStats,
      active: false,
    };
  }
  void stopNativeScreenStream();
}

export function updateActiveNativeStreamLive(
  bitrateMbps?: number,
  fps?: number,
  width?: number,
  height?: number
): void {
  const bitrateKbps =
    typeof bitrateMbps === "number"
      ? Math.max(800, Math.min(20_000, Math.round(bitrateMbps * 1_000)))
      : undefined;
  const safeW =
    typeof width === "number" && width >= 640
      ? Math.min(3840, Math.round(width) & ~1)
      : undefined;
  const safeH =
    typeof height === "number" && height >= 360
      ? Math.min(2160, Math.round(height) & ~1)
      : undefined;
  if (!isTauriRuntime() && typeof window !== "undefined") {
    window.__ANDROMEDA_NATIVE_STREAM_TEST_HARNESS__?.updateConfig?.(
      bitrateKbps,
      fps
    );
    if (typeof fps === "number") {
      activeLocalStats = { ...activeLocalStats, fps };
    }
    if (typeof bitrateMbps === "number") {
      activeLocalStats = { ...activeLocalStats, bitrateMbps };
    }
    if (safeW && safeH) {
      activeLocalStats = { ...activeLocalStats, width: safeW, height: safeH };
    }
    return;
  }
  void updateNativeStreamConfig(bitrateKbps, fps, safeW, safeH);
}

export function sendNativeStreamNetworkFeedback(
  feedback: NativeNetworkFeedback
): Promise<number> {
  return updateNativeStreamNetworkFeedback(feedback);
}

export function requestNativeStreamKeyframe(): void {
  if (!isTauriRuntime() && typeof window !== "undefined") {
    window.__ANDROMEDA_NATIVE_STREAM_TEST_HARNESS__?.requestKeyframe?.();
    return;
  }
  void forceNativeStreamKeyframe();
}
