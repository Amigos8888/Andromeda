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
const MAX_VIDEO_CHUNK_PAYLOAD = 15_360; // 15 KB per ordered WebRTC DataChannel message
const AVCH_ASSEMBLY_TIMEOUT_MS = 1_500;
const RX_TELEMETRY_INTERVAL_MS = 5_000;
const DECODER_LOG_THROTTLE_MS = 5_000;
const CRITICAL_DECODE_QUEUE_LIMIT = 24;
const SUSTAINED_DECODE_QUEUE_LIMIT = 20;
const SUSTAINED_DECODE_QUEUE_MS = 500;
const DECODER_SOFT_QUEUE_LIMIT = 3;
const RENDER_QUEUE_TARGET_DEPTH = 2;
const RENDER_QUEUE_MAX_DEPTH = 3;
const RENDER_INACTIVITY_STOP_MS = 2_000;
const LOCAL_PREVIEW_MAX_FPS = 15;
const LOCAL_PREVIEW_FRAME_INTERVAL_MS = 66;
const IDR_REQUEST_THROTTLE_MS = 1_000;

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

/**
 * Аппаратный WebCodecs H.264 декодер для отображения нативного Rust-потока
 * (используется и для локального предпросмотра стримера, и для удалённого зрителя).
 */
export class NativeH264CanvasDecoder {
  private canvas: HTMLCanvasElement;
  private ctx2d: CanvasRenderingContext2D | null;
  private stream: MediaStream;
  private decoder: VideoDecoder | null = null;
  private configuredWidth = 0;
  private configuredHeight = 0;
  private awaitingKeyframe = true;
  private disposed = false;
  private pendingAssembly: PendingFrameAssembly | null = null;
  private frameQueue: VideoFrame[] = [];
  private rafId: number | null = null;
  private targetStreamFps: number;
  private lastRafTimestampMs: number | null = null;
  private estimatedRafStepMs = 16.67;
  private nextRenderDueMs: number | null = null;
  private lastFrameEnqueuedAtMs = 0;
  private awaitingInitialBuffer = true;
  private onFirstFrame: (() => void) | null;
  private firstFrameFired = false;
  private readonly peerId: string | null;
  private readonly peerLabel: string;
  private readonly isLocalPreview: boolean;
  private readonly onRequestKeyframe: (() => void) | null;
  private lastLocalPreviewFeedAt = 0;
  private lastLocalPreviewDrawAt = 0;
  private lastKeyframeRequestAt = 0;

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

  // Периодическая телеметрия получателя и рендерера для Чёрного ящика v2 (5-сек окно, [WEBRTC-NET] + [NATIVE-RENDER])
  private rxReportTicker: BackgroundTicker | null = null;
  private rxWindowStartedAt = performance.now();
  private rxPacketsInWindow = 0;
  private rxDecodedInWindow = 0;
  private rxBytesInWindow = 0;
  private rxDroppedQueueInWindow = 0;
  private rxIncompleteFramesInWindow = 0;
  private rxKeyframeWaitsInWindow = 0;
  private rxRenderedInWindow = 0;
  private rxDroppedRenderInWindow = 0;
  private rxRepeatedRenderInWindow = 0;
  private lastQueueOverflowWarnAt = 0;
  private lastDecodeErrorLogAt = 0;
  private highQueueSince: number | null = null;

  constructor(
    initialWidth = 1280,
    initialHeight = 720,
    fps = 60,
    onFirstFrame?: () => void,
    peerId?: string,
    onRequestKeyframe?: () => void
  ) {
    this.canvas = document.createElement("canvas");
    this.ctx2d = this.canvas.getContext("2d", {
      alpha: false,
    });
    this.targetStreamFps = fps >= 45 ? 60 : Math.max(15, fps);
    this.syncCanvasBufferSize(initialWidth, initialHeight);
    this.onFirstFrame = onFirstFrame ?? null;
    const normalizedPeerId = peerId?.trim() || null;
    this.isLocalPreview =
      !normalizedPeerId || normalizedPeerId === "local-preview";
    this.peerId = this.isLocalPreview ? null : normalizedPeerId;
    this.peerLabel = this.peerId ?? "local-preview";
    this.onRequestKeyframe = this.isLocalPreview
      ? null
      : (onRequestKeyframe ?? null);
    // Для удалённого зрителя захватываем каждый VSync-отрисованный кадр без второго асинхронного таймера
    // (исключает биение частот между requestAnimationFrame и captureStream(60)).
    this.stream = this.isLocalPreview
      ? this.canvas.captureStream(Math.min(fps, LOCAL_PREVIEW_MAX_FPS))
      : this.canvas.captureStream();

    if (this.peerId) {
      this.rxReportTicker = startBackgroundInterval(() => {
        this.flushRxTelemetrySlice();
      }, RX_TELEMETRY_INTERVAL_MS);
    }
  }

  private syncCanvasBufferSize(
    frameWidth: number,
    frameHeight: number
  ): { width: number; height: number } {
    const dpr =
      typeof window !== "undefined" &&
      Number.isFinite(window.devicePixelRatio) &&
      window.devicePixelRatio > 0
        ? window.devicePixelRatio
        : 1;
    const clientW = this.canvas.clientWidth;
    const clientH = this.canvas.clientHeight;
    const targetW =
      clientW > 0 && clientH > 0
        ? Math.max(2, Math.round(clientW * dpr))
        : Math.max(2, frameWidth);
    const targetH =
      clientW > 0 && clientH > 0
        ? Math.max(2, Math.round(clientH * dpr))
        : Math.max(2, frameHeight);

    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
    if (this.ctx2d) {
      this.ctx2d.imageSmoothingEnabled = true;
      this.ctx2d.imageSmoothingQuality = "high";
    }
    return { width: targetW, height: targetH };
  }

  private clearFrameQueueAndRaf(): void {
    if (this.rafId !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    while (this.frameQueue.length > 0) {
      const frame = this.frameQueue.shift();
      if (frame) {
        try {
          frame.close();
        } catch {
          // Игнорируем ошибку повторного закрытия кадра
        }
      }
    }
    this.lastRafTimestampMs = null;
    this.nextRenderDueMs = null;
    this.awaitingInitialBuffer = true;
  }

  private scheduleNextRaf(): void {
    if (this.disposed || this.rafId !== null) return;
    if (
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function"
    ) {
      this.rafId = window.requestAnimationFrame(this.onVsyncFrame);
    }
  }

  private ensureRenderLoopStarted(): void {
    if (this.disposed) return;
    if (
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function"
    ) {
      this.scheduleNextRaf();
      return;
    }
    const frame = this.frameQueue.shift();
    if (frame) {
      this.drawAndCloseFrame(frame, performance.now());
    }
  }

  private drawAndCloseFrame(frame: VideoFrame, nowMs: number): void {
    try {
      const frameW =
        frame.displayWidth || this.configuredWidth || this.canvas.width;
      const frameH =
        frame.displayHeight || this.configuredHeight || this.canvas.height;
      const { width: targetW, height: targetH } = this.syncCanvasBufferSize(
        frameW,
        frameH
      );
      this.ctx2d?.drawImage(frame, 0, 0, targetW, targetH);
      this.rxRenderedInWindow += 1;
      if (this.isLocalPreview) {
        this.lastLocalPreviewDrawAt = nowMs;
      }
    } finally {
      try {
        frame.close();
      } catch {
        // Игнорируем ошибку закрытия кадра
      }
    }

    if (!this.firstFrameFired) {
      this.firstFrameFired = true;
      this.onFirstFrame?.();
    }
  }

  private readonly onVsyncFrame = (rafTimestampMs: number): void => {
    this.rafId = null;
    if (this.disposed) {
      this.clearFrameQueueAndRaf();
      return;
    }
    const nowMs =
      Number.isFinite(rafTimestampMs) && rafTimestampMs > 0
        ? rafTimestampMs
        : performance.now();

    // Измеряем фактический период VSync экрана (60/75/120/144/165/240 Гц) через EMA
    if (this.lastRafTimestampMs !== null) {
      const dt = nowMs - this.lastRafTimestampMs;
      if (dt >= 1 && dt <= 40) {
        this.estimatedRafStepMs = this.estimatedRafStepMs * 0.8 + dt * 0.2;
      }
    }
    this.lastRafTimestampMs = nowMs;

    if (this.isLocalPreview) {
      if (this.frameQueue.length > 0) {
        const shouldDraw =
          !this.firstFrameFired ||
          nowMs - this.lastLocalPreviewDrawAt >= LOCAL_PREVIEW_FRAME_INTERVAL_MS;
        if (shouldDraw) {
          const frame = this.frameQueue.shift();
          if (frame) {
            this.drawAndCloseFrame(frame, nowMs);
          }
        }
      }
      if (this.frameQueue.length > 0 && !this.disposed) {
        this.scheduleNextRaf();
      }
      return;
    }

    const streamIntervalMs = 1_000 / Math.max(15, this.targetStreamFps);
    const clampedRafStep = Math.max(1, Math.min(20, this.estimatedRafStepMs));
    const vsyncToleranceMs = clampedRafStep * 0.45;

    // 1. Первый кадр рисуем немедленно, чтобы плеер стартовал без задержки
    if (!this.firstFrameFired) {
      const first = this.frameQueue.shift();
      if (first) {
        this.drawAndCloseFrame(first, nowMs);
        this.nextRenderDueMs = nowMs + streamIntervalMs;
        this.awaitingInitialBuffer = true;
      }
      if (!this.disposed) {
        this.scheduleNextRaf();
      }
      return;
    }

    // 2. Авто-остановка цикла rAF при простое (> 2 сек без входящих кадров)
    if (
      this.frameQueue.length === 0 &&
      performance.now() - this.lastFrameEnqueuedAtMs >= RENDER_INACTIVITY_STOP_MS
    ) {
      this.nextRenderDueMs = null;
      this.lastRafTimestampMs = null;
      return;
    }

    // 3. Стартовое накопление целевой глубины 2 кадра (~33 мс для поглощения джиттера 10–19 мс)
    if (this.awaitingInitialBuffer) {
      const waitedTooLong =
        this.nextRenderDueMs !== null &&
        nowMs >= this.nextRenderDueMs + streamIntervalMs;
      if (this.frameQueue.length >= RENDER_QUEUE_TARGET_DEPTH || waitedTooLong) {
        this.awaitingInitialBuffer = false;
        this.nextRenderDueMs = nowMs;
      } else {
        this.scheduleNextRaf();
        return;
      }
    }

    if (this.nextRenderDueMs === null) {
      this.nextRenderDueMs = nowMs;
    }

    // 4. Пейсинг под интервал потока (~16.67 мс для 60 FPS): на 120/144/165 Гц экранах
    // пропускаем промежуточные тики, чтобы не опустошать FIFO-очередь раньше времени.
    if (nowMs + vsyncToleranceMs < this.nextRenderDueMs) {
      this.scheduleNextRaf();
      return;
    }

    // 5. Вычитываем ровно 1 кадр из головы FIFO-очереди и сразу закрываем после drawImage
    const nextFrame = this.frameQueue.shift();
    if (nextFrame) {
      this.drawAndCloseFrame(nextFrame, nowMs);
      // Если в очереди после выборки ещё >= 2 кадров (было 3), мягко ускоряем шаг на 4% к цели (2)
      const pacingFactor =
        this.frameQueue.length >= RENDER_QUEUE_TARGET_DEPTH ? 0.96 : 1.0;
      const stepMs = streamIntervalMs * pacingFactor;
      if (nowMs - this.nextRenderDueMs > streamIntervalMs * 2) {
        this.nextRenderDueMs = nowMs + stepMs;
      } else {
        this.nextRenderDueMs += stepMs;
      }
    } else {
      this.rxRepeatedRenderInWindow += 1;
      if (nowMs - this.nextRenderDueMs > streamIntervalMs * 2) {
        this.nextRenderDueMs = nowMs + streamIntervalMs;
      } else {
        this.nextRenderDueMs += streamIntervalMs;
      }
    }

    if (!this.disposed) {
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

  private checkAssemblyTimeout(now: number): void {
    if (
      this.pendingAssembly &&
      this.pendingAssembly.receivedCount < this.pendingAssembly.chunkCount &&
      now - this.pendingAssembly.startedAt >= AVCH_ASSEMBLY_TIMEOUT_MS
    ) {
      this.rxIncompleteFramesInWindow += 1;
      this.lastStats.droppedFrames += 1;
      this.pendingAssembly = null;
    }
  }

  private flushRxTelemetrySlice(): void {
    if (this.disposed || !this.peerId) return;
    const now = performance.now();
    this.checkAssemblyTimeout(now);

    const hasActivity =
      this.rxPacketsInWindow > 0 ||
      this.rxDecodedInWindow > 0 ||
      this.rxDroppedQueueInWindow > 0 ||
      this.rxIncompleteFramesInWindow > 0 ||
      this.rxKeyframeWaitsInWindow > 0 ||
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

    blackBox.logWebRtcNet(
      "INFO",
      `Native video rx (${this.peerId}): rx_fps=${rxFps} decoded=${this.rxDecodedInWindow} dropped_queue=${this.rxDroppedQueueInWindow} incomplete_frames=${this.rxIncompleteFramesInWindow} keyframe_waits=${this.rxKeyframeWaitsInWindow} res=${resWidth}x${resHeight} bitrate=${bitrateKbps}kbps | [NATIVE-RENDER] rendered_fps=${renderedFps} dropped_render=${this.rxDroppedRenderInWindow} repeated_render=${this.rxRepeatedRenderInWindow} queue_depth=${this.frameQueue.length} decode_queue=${decodeQueue}`
    );

    this.rxPacketsInWindow = 0;
    this.rxDecodedInWindow = 0;
    this.rxBytesInWindow = 0;
    this.rxDroppedQueueInWindow = 0;
    this.rxIncompleteFramesInWindow = 0;
    this.rxKeyframeWaitsInWindow = 0;
    this.rxRenderedInWindow = 0;
    this.rxDroppedRenderInWindow = 0;
    this.rxRepeatedRenderInWindow = 0;
    this.rxWindowStartedAt = now;
  }

  private logDecoderQueueOverflow(
    queueSize: number,
    reason: "decode_queue_limit_exceeded" | "decode_queue_sustained_overload",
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
      `Native video decoder queue overflow (${this.peerLabel}): reason=${reason} action=reset_request_idr decodeQueueSize=${queueSize} limit=${limit}`
    );
  }

  private requestKeyframeThrottled(): void {
    if (this.isLocalPreview || !this.onRequestKeyframe) {
      return;
    }
    const now = Date.now();
    if (now - this.lastKeyframeRequestAt < IDR_REQUEST_THROTTLE_MS) {
      return;
    }
    this.lastKeyframeRequestAt = now;
    this.onRequestKeyframe();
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

    if (chunkCount === 1) {
      if (
        this.pendingAssembly &&
        this.pendingAssembly.frameId !== frameId &&
        this.pendingAssembly.receivedCount < this.pendingAssembly.chunkCount
      ) {
        this.rxIncompleteFramesInWindow += 1;
        this.lastStats.droppedFrames += 1;
        this.pendingAssembly = null;
      }
      this.pushCompleteFrame({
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
        payload,
      });
      return;
    }

    if (
      !this.pendingAssembly ||
      this.pendingAssembly.frameId !== frameId ||
      this.pendingAssembly.chunkCount !== chunkCount
    ) {
      if (
        this.pendingAssembly &&
        this.pendingAssembly.receivedCount < this.pendingAssembly.chunkCount
      ) {
        this.rxIncompleteFramesInWindow += 1;
        this.lastStats.droppedFrames += 1;
      }
      this.pendingAssembly = {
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
    }

    const asm = this.pendingAssembly;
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
      this.pendingAssembly = null;
      this.pushCompleteFrame({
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
      });
    }
  }

  public pushCompleteFrame(frame: NativeEncodedFrame): void {
    if (this.disposed) return;

    this.lastStats.active = true;
    this.lastStats.encoderName = frame.encoderName;
    this.lastStats.hardwareMode = frame.encoderId === 0 ? "CPU" : "GPU";
    this.lastStats.width = frame.width;
    this.lastStats.height = frame.height;
    if (frame.actualFps >= 45) {
      this.targetStreamFps = 60;
    } else if (frame.actualFps >= 15 && frame.actualFps <= 35) {
      this.targetStreamFps = 30;
    }
    if (frame.actualFps > 0 && this.lastStats.fps === 0) {
      this.lastStats.fps = Math.round(frame.actualFps);
    }
    if (frame.bitrateKbps > 0 && this.lastStats.bitrateMbps === 0) {
      this.lastStats.bitrateMbps =
        Math.round((frame.bitrateKbps / 1000) * 10) / 10;
    }

    if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") {
      return;
    }

    if (this.awaitingKeyframe && !frame.isKeyframe) {
      this.rxKeyframeWaitsInWindow += 1;
      return;
    }

    const needConfigure =
      !this.decoder ||
      this.decoder.state !== "configured" ||
      this.configuredWidth !== frame.width ||
      this.configuredHeight !== frame.height;

    if (needConfigure) {
      if (!frame.isKeyframe) {
        this.awaitingKeyframe = true;
        this.rxKeyframeWaitsInWindow += 1;
        return;
      }
      const codecStr = extractAvcCodecStringFromAnnexB(frame.payload);
      this.reconfigureDecoder(codecStr, frame.width, frame.height);
    }

    if (!this.decoder || this.decoder.state !== "configured") {
      return;
    }

    // Разгрузка local-preview: ограничиваем подачу P-кадров до 15 FPS (1 кадр / 66 мс при непустой очереди),
    // ключевые кадры декодируем всегда, без WARN-спама в BlackBox.
    if (this.isLocalPreview && !frame.isKeyframe) {
      const now = performance.now();
      if (
        this.decoder.decodeQueueSize > 0 &&
        now - this.lastLocalPreviewFeedAt < LOCAL_PREVIEW_FRAME_INTERVAL_MS
      ) {
        return;
      }
    }

    const queueSize = this.decoder.decodeQueueSize;
    const nowPerf = performance.now();
    if (queueSize > SUSTAINED_DECODE_QUEUE_LIMIT) {
      if (this.highQueueSince === null) {
        this.highQueueSince = nowPerf;
      }
    } else {
      this.highQueueSince = null;
    }

    // Дренирование в output() (decodeQueueSize >= 2 -> videoFrame.close()) уже разгружает короткие всплески
    // очереди (например, burst кадров после спайка RTT) без разрыва картинки и без сброса декодера.
    // Аварийный reset() + запрос IDR выполняем только при жёстком переполнении (> 24 кадров)
    // или при устойчивом заторе (> 20 кадров дольше 500 мс); у local-preview — тихо, без WARN и IDR.
    const hitHardLimit = queueSize > CRITICAL_DECODE_QUEUE_LIMIT;
    const hitSustainedLimit =
      queueSize > SUSTAINED_DECODE_QUEUE_LIMIT &&
      this.highQueueSince !== null &&
      nowPerf - this.highQueueSince >= SUSTAINED_DECODE_QUEUE_MS;

    if (hitHardLimit || hitSustainedLimit) {
      try {
        this.decoder.reset();
      } catch {
        // Игнорируем ошибку сброса уже закрытого декодера
      }
      this.highQueueSince = null;
      this.awaitingKeyframe = true;
      if (!this.isLocalPreview) {
        this.lastStats.droppedFrames += 1;
        this.rxDroppedQueueInWindow += 1;
        this.logDecoderQueueOverflow(
          queueSize,
          hitHardLimit
            ? "decode_queue_limit_exceeded"
            : "decode_queue_sustained_overload",
          hitHardLimit
            ? CRITICAL_DECODE_QUEUE_LIMIT
            : SUSTAINED_DECODE_QUEUE_LIMIT
        );
        this.requestKeyframeThrottled();
      }
      if (!frame.isKeyframe) {
        return;
      }
      const codecStr = extractAvcCodecStringFromAnnexB(frame.payload);
      this.reconfigureDecoder(codecStr, frame.width, frame.height);
      if (!this.decoder || this.decoder.state !== "configured") {
        return;
      }
    }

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
      this.logDecoderDecodeError(reason, queueSize);
    }
  }

  private reconfigureDecoder(codec: string, width: number, height: number): void {
    this.clearFrameQueueAndRaf();
    if (this.decoder) {
      try {
        this.decoder.close();
      } catch {
        // Игнорируем
      }
      this.decoder = null;
    }

    try {
      this.lastLocalPreviewDrawAt = 0;
      this.lastLocalPreviewFeedAt = 0;
      this.highQueueSince = null;
      this.decoder = new VideoDecoder({
        output: (videoFrame: VideoFrame) => {
          if (this.disposed) {
            videoFrame.close();
            return;
          }
          const pendingQueue = this.decoder?.decodeQueueSize ?? 0;
          if (pendingQueue <= SUSTAINED_DECODE_QUEUE_LIMIT) {
            this.highQueueSince = null;
          }
          this.decodedFramesInWindow += 1;
          this.rxDecodedInWindow += 1;

          // Контролируем, чтобы decoder.decodeQueueSize не рос выше 3:
          // при превышении мягко закрываем устаревший декодированный кадр без сброса декодера.
          if (
            this.firstFrameFired &&
            pendingQueue > DECODER_SOFT_QUEUE_LIMIT
          ) {
            try {
              videoFrame.close();
            } catch {
              // Игнорируем ошибку закрытия
            }
            if (!this.isLocalPreview) {
              this.rxDroppedRenderInWindow += 1;
            }
            return;
          }

          // FIFO микро-джиттер буфер (целевая глубина 2 кадра, лимит 3 кадра):
          // при превышении лимита закрываем самый старый кадр, чтобы не копить задержку.
          this.frameQueue.push(videoFrame);
          this.lastFrameEnqueuedAtMs = performance.now();
          const maxDepth = this.isLocalPreview ? 1 : RENDER_QUEUE_MAX_DEPTH;
          while (this.frameQueue.length > maxDepth) {
            const oldest = this.frameQueue.shift();
            if (oldest) {
              try {
                oldest.close();
              } catch {
                // Игнорируем ошибку закрытия устаревшего кадра
              }
              if (!this.isLocalPreview) {
                this.rxDroppedRenderInWindow += 1;
              }
            }
          }
          this.ensureRenderLoopStarted();
        },
        error: (err: DOMException) => {
          const queueSize = this.decoder?.decodeQueueSize ?? 0;
          const reason = err?.message || err?.name || String(err || "unknown");
          this.awaitingKeyframe = true;
          blackBox.logWebRtcNet(
            "ERROR",
            `Native video VideoDecoder error (${this.peerLabel}): reason=${reason} decodeQueueSize=${queueSize}`
          );
        },
      });

      this.decoder.configure({
        codec,
        codedWidth: width,
        codedHeight: height,
        hardwareAcceleration: "prefer-hardware",
        optimizeForLatency: true,
        // Annex-B формат (без description -> WebCodecs принимает start-codes 00 00 00 01)
      });
      this.configuredWidth = width;
      this.configuredHeight = height;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      blackBox.logWebRtcNet(
        "ERROR",
        `Native video VideoDecoder configure failed (${this.peerLabel}): reason=${reason} codec=${codec} res=${width}x${height}`
      );
      this.decoder = null;
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.clearFrameQueueAndRaf();
    if (this.rxReportTicker) {
      this.rxReportTicker.stop();
      this.rxReportTicker = null;
    }
    this.pendingAssembly = null;
    if (this.decoder) {
      try {
        this.decoder.close();
      } catch {
        // Игнорируем
      }
      this.decoder = null;
    }
    for (const track of this.stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Игнорируем
      }
    }
  }
}

// ============================================================================
// Управление активной локальной сессией нативного Rust-стриминга
// ============================================================================

let activeLocalDecoder: NativeH264CanvasDecoder | null = null;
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

export function getActiveNativeStreamStats(): NativeStreamRuntimeStats {
  return { ...activeLocalStats };
}

export async function startNativeStreamSession(
  config: StreamQualityConfig,
  targetDimensions: { width: number; height: number },
  onEncodedFrame: (frame: NativeEncodedFrame) => void
): Promise<NativeStreamSessionResult> {
  stopNativeStreamSession();

  const width = Math.max(640, targetDimensions.width - (targetDimensions.width % 2));
  const height = Math.max(360, targetDimensions.height - (targetDimensions.height % 2));
  const bitrateKbps = Math.max(
    2_000,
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
      },
      (rawPacket) => {
        const frame = parseRustVideoPacket(rawPacket);
        if (!frame) return;
        activeLocalStats = {
          active: true,
          captureMethod: frame.captureMethod,
          encoderName: frame.encoderName,
          encoderFriendlyName: startInfo?.encoderFriendlyName ?? frame.encoderName,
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
    activeLocalDecoder = null;
    blackBox.logRustCapture(
      "ERROR",
      `Native Rust stream failed to start: ${err instanceof Error ? err.message : String(err)}`
    );
    throw err;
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

  blackBox.logRustCapture(
    "INFO",
    `Native stream active: method=${startInfo.captureMethod} encoder=${startInfo.encoderName} (${startInfo.encoderFriendlyName}) ${startInfo.width}x${startInfo.height}@${startInfo.fps}fps ${startInfo.bitrateKbps}kbps`
  );

  return {
    previewStream: localDecoder.getStream(),
    startInfo,
  };
}

export function stopNativeStreamSession(): void {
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
  fps?: number
): void {
  const bitrateKbps =
    typeof bitrateMbps === "number"
      ? Math.max(2_000, Math.min(20_000, Math.round(bitrateMbps * 1_000)))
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
    return;
  }
  void updateNativeStreamConfig(bitrateKbps, fps);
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
