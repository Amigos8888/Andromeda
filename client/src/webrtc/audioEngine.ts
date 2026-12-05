import { blackBox, formatDiagnosticError } from "../features/diagnostics/blackBox";
import {
  getSystemLoopbackAudioLevel,
  registerLoopbackMicHealthProvider,
  syncSystemAudioContextAfterDeviceChange,
} from "../features/video/systemAudioBridge";
import {
  createRnnoiseSuppressor,
  type RnnoiseSuppressorHandle,
} from "../features/voice/noiseSuppressor";
import type { AudioDeviceDescriptor, AudioSettings } from "../types/app";
import {
  startBackgroundInterval,
  type BackgroundTicker,
} from "../utils/backgroundTimer";
import { soundFX } from "../utils/sounds";

interface SinkableAudioContext extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

interface RemoteAudioNodeChain {
  peerId: string;
  displayPeerId: string;
  trackId: string;
  stream: MediaStream;
  receiver?: RTCRtpReceiver;
  audioEl: HTMLAudioElement;
  source: MediaStreamAudioSourceNode | null;
  gain: GainNode | null;
  analyser: AnalyserNode | null;
  vadSinkGain: GainNode | null;
  buffer: Float32Array<ArrayBuffer>;
  speaking: boolean;
  lastVoiceAt: number;
  lastRtpTimestamp: number;
  lastRtpUpdatedAt: number;
  playbackBlocked: boolean;
  onStreamTracksChanged: (() => void) | null;
}

interface RemoteStreamAudioChain {
  peerId: string;
  displayPeerId: string;
  stream: MediaStream;
  audioEl: HTMLAudioElement;
  source: MediaStreamAudioSourceNode | null;
  gain: GainNode | null;
  playbackBlocked: boolean;
}

type SpeakingListener = (speakingMap: Record<string, boolean>) => void;
type MicLevelListener = (levelDb: number) => void;
type MicRecoveryHandler = (reason: string) => void;
type InputDeviceResolvedListener = (meta: AudioDeviceDescriptor) => void;
type OutputDeviceFallbackListener = (info: {
  previousDeviceId: string;
  previousLabel: string;
}) => void;

const DEFAULT_DEVICE_PREFIX_RE =
  /^(?:по\s+умолчанию|default|связь|communications)\s*[-–—:]\s*/i;

/**
 * Очищает название аудиоустройства Windows/WebView2 от системных префиксов
 * («По умолчанию - », «Default - », «Связь - », «Communications - ») для устойчивого поиска.
 */
export function normalizeAudioDeviceLabel(raw: string): string {
  let cleaned = (raw ?? "").trim();
  for (let i = 0; i < 3; i += 1) {
    const next = cleaned.replace(DEFAULT_DEVICE_PREFIX_RE, "").trim();
    if (next === cleaned) break;
    cleaned = next;
  }
  return cleaned.replace(/\s+/g, " ").toLowerCase();
}

export interface AudioDeviceMatchResult {
  device: MediaDeviceInfo | null;
  matchedBy: "deviceId" | "label_exact" | "label_partial" | "groupId" | "default";
}

/**
 * Находит сохранённое аудиоустройство при смене WebView2 `deviceId` между запусками:
 * 1) точное совпадение `deviceId`,
 * 2) точное совпадение очищенного `label` (без «По умолчанию - » / «Default - »),
 * 3) частичное совпадение очищенного `label` (длина >= 4),
 * 4) совпадение `groupId`.
 */
export function resolveAudioDeviceMatch(
  savedDeviceId: string | undefined,
  savedMeta: AudioDeviceDescriptor | null | undefined,
  candidates: MediaDeviceInfo[]
): AudioDeviceMatchResult {
  const cleanId = savedDeviceId?.trim() ?? "";
  if ((!cleanId || cleanId === "default") && !savedMeta?.label) {
    return { device: null, matchedBy: "default" };
  }

  if (cleanId && cleanId !== "default") {
    const exactId = candidates.find((d) => d.deviceId === cleanId);
    if (exactId) {
      return { device: exactId, matchedBy: "deviceId" };
    }
  }

  const physicalCandidates = candidates.filter(
    (d) =>
      d.deviceId.length > 0 &&
      d.deviceId !== "default" &&
      d.deviceId !== "communications"
  );
  const orderedPools = [physicalCandidates, candidates];

  const savedLabelNorm = normalizeAudioDeviceLabel(savedMeta?.label ?? "");
  if (savedLabelNorm.length > 0) {
    for (const pool of orderedPools) {
      const exactLabel = pool.find(
        (d) => normalizeAudioDeviceLabel(d.label) === savedLabelNorm
      );
      if (exactLabel) {
        return { device: exactLabel, matchedBy: "label_exact" };
      }
    }

    if (savedLabelNorm.length >= 4) {
      for (const pool of orderedPools) {
        const partialLabel = pool.find((d) => {
          const candNorm = normalizeAudioDeviceLabel(d.label);
          return (
            candNorm.length >= 4 &&
            (candNorm.includes(savedLabelNorm) ||
              savedLabelNorm.includes(candNorm))
          );
        });
        if (partialLabel) {
          return { device: partialLabel, matchedBy: "label_partial" };
        }
      }
    }
  }

  const savedGroupId = savedMeta?.groupId?.trim() ?? "";
  if (savedGroupId.length > 0) {
    for (const pool of orderedPools) {
      const groupMatch = pool.find((d) => d.groupId === savedGroupId);
      if (groupMatch) {
        return { device: groupMatch, matchedBy: "groupId" };
      }
    }
  }

  return { device: null, matchedBy: "default" };
}

export const VOICE_DSP_CONFIG = {
  noiseGateHoldMs: 400, // Плавное удержание 400 мс — не обрезает начало/конец фраз
  noiseGateReleaseSec: 0.26, // Мягкий Release 260 мс без резкого хлопка
  noiseGateHysteresisDb: 4, // Гистерезис 4 dB для стабильного удержания тихой речи
  noiseGateFloorWithRnnoise: 0.08, // Мягкое ослабление (-22 dB) вместо глушения в ноль при активном RNNoise AI
  noiseGateFloorDirect: 0.04, // Ослабление (-28 dB) без RNNoise AI
} as const;

const VAD_INTERVAL_MS = 50; // 20 Гц — плавный VAD/Noise Gate при околонулевой нагрузке CPU
const MIC_LEVEL_EMIT_INTERVAL_MS = 60; // ~16.6 FPS — троттлинг UI-уровня громкости микрофона
const REMOTE_VAD_RMS_THRESHOLD = 0.011; // Чувствительный порог RMS для тихих микрофонов
const LOCAL_VAD_RMS_THRESHOLD = 0.008; // Мягкий порог для тихой локальной речи
const REMOTE_VAD_HANG_MS = 280; // Задержка удержания 280 мс без мерцания между словами
const ANTISLEEP_CHECK_INTERVAL_MS = 1_000;
const MIC_RECOVERY_COOLDOWN_MS = 2_000;
const MIC_RECOVERY_BACKOFF_DELAYS_MS = [400, 1_000, 2_000] as const;
const RTP_AUDIO_FRESH_MS = 350;
const AUDIO_HEALTH_WINDOW_MS = 15_000;
const LEAK_RING_CAPACITY = 60; // 3 сек @ 20 Гц (шаг 50 мс)
const LEAK_MIN_SAMPLES = 40; // >= 2 сек накопленных сэмплов
const LEAK_EVAL_INTERVAL_MS = 1_000;
const LEAK_CORR_THRESHOLD = 0.68;
const LEAK_MAX_LAG_TICKS = 2; // ±100 мс
const LEAK_WARN_THROTTLE_MS = 15_000;

export interface AudioHealthMetrics {
  micPeakDb: number;
  localUnderruns: number;
  loopbackLeakDetected: boolean;
  loopbackLeakCorr: number;
}

function normalizePeerKey(peerId: string): string {
  return peerId.trim().toLowerCase();
}

function yieldAudioInitFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function" &&
      typeof document !== "undefined" &&
      document.visibilityState === "visible"
    ) {
      window.requestAnimationFrame(() => {
        window.setTimeout(resolve, 0);
      });
    } else {
      window.setTimeout(resolve, 0);
    }
  });
}

export function computeRms(samples: Float32Array): number {
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i] ?? 0;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / Math.max(1, samples.length));
}

function computeRmsAndPeak(samples: Float32Array): {
  rms: number;
  peak: number;
} {
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i] ?? 0;
    sumSq += v * v;
    const abs = v < 0 ? -v : v;
    if (abs > peak) peak = abs;
  }
  return {
    rms: Math.sqrt(sumSq / Math.max(1, samples.length)),
    peak,
  };
}

export function rmsToDb(rms: number): number {
  if (rms < 1e-6) return -100;
  return 20 * Math.log10(rms);
}

/**
 * Вычисляет максимальную положительную корреляцию Пирсона между огибающими dB
 * микрофона и системного WASAPI loopback в окне лагов `[-maxLag, +maxLag]` без аллокаций.
 */
export function computeLoopbackLeakCorrelation(
  micRing: Float32Array,
  loopbackRing: Float32Array,
  ringHead: number,
  sampleCount: number,
  maxLag = LEAK_MAX_LAG_TICKS
): { corr: number; peakMicDb: number; peakLoopbackDb: number } {
  const cap = micRing.length;
  if (sampleCount < LEAK_MIN_SAMPLES || cap === 0) {
    return { corr: 0, peakMicDb: -100, peakLoopbackDb: -100 };
  }

  const start = (ringHead - sampleCount + cap * 2) % cap;
  let peakMicDb = -100;
  let peakLoopbackDb = -100;
  for (let i = 0; i < sampleCount; i += 1) {
    const idx = (start + i) % cap;
    const m = micRing[idx] ?? -80;
    const l = loopbackRing[idx] ?? -80;
    if (m > peakMicDb) peakMicDb = m;
    if (l > peakLoopbackDb) peakLoopbackDb = l;
  }
  if (peakLoopbackDb < -45 || peakMicDb < -52) {
    return { corr: 0, peakMicDb, peakLoopbackDb };
  }

  let bestR = 0;
  for (let lag = -maxLag; lag <= maxLag; lag += 1) {
    const iStart = Math.max(0, lag);
    const iEnd = Math.min(sampleCount, sampleCount + lag);
    const n = iEnd - iStart;
    if (n < 24) continue;

    let sumM = 0;
    let sumL = 0;
    for (let i = iStart; i < iEnd; i += 1) {
      const mIdx = (start + i) % cap;
      const lIdx = (start + i - lag) % cap;
      sumM += micRing[mIdx] ?? -80;
      sumL += loopbackRing[lIdx] ?? -80;
    }
    const meanM = sumM / n;
    const meanL = sumL / n;

    let varM = 0;
    let varL = 0;
    let cov = 0;
    for (let i = iStart; i < iEnd; i += 1) {
      const mIdx = (start + i) % cap;
      const lIdx = (start + i - lag) % cap;
      const dm = (micRing[mIdx] ?? -80) - meanM;
      const dl = (loopbackRing[lIdx] ?? -80) - meanL;
      varM += dm * dm;
      varL += dl * dl;
      cov += dm * dl;
    }

    const stdM = Math.sqrt(varM / n);
    const stdL = Math.sqrt(varL / n);
    if (stdM < 3.0 || stdL < 3.0) continue;

    const denom = Math.sqrt(varM * varL);
    if (denom > 1e-6) {
      const r = cov / denom;
      if (r > bestR) bestR = r;
    }
  }

  return { corr: bestR, peakMicDb, peakLoopbackDb };
}

/**
 * Студийный движок звука Andromeda на Web Audio API:
 * - Единый DSP-тракт: High-Pass 80 Hz -> RNNoise AI (AudioWorklet WASM) -> Плавный Noise Gate (hold 400ms / release 260ms) -> Мягкий компрессор (-24 dB, ratio 2.5)
 * - Устойчивое разрешение микрофона по { deviceId, label, groupId } с сохранением noiseSuppression при любом фолбэке
 * - Анти-сон AudioContext + авто-восстановление микрофона в полноэкранных играх
 * - Индивидуальная громкость 0%–200% для каждого друга и 0%–200% для звука стрима
 * - Надёжный VAD для локального и всех удалённых участников (AnalyserNode + RTP audioLevel fusion)
 */
export class AudioEngine {
  private ctx: SinkableAudioContext | null = null;
  private masterOutputGain: GainNode | null = null;
  private outputLimiter: DynamicsCompressorNode | null = null;
  private boostOutputDest: MediaStreamAudioDestinationNode | null = null;
  private boostOutputAudioEl: HTMLAudioElement | null = null;
  private boostOutputPlaybackBlocked = false;

  // Анти-сон осциллятор во время активного звонка (Windows / WebView2 не усыпляют звук в играх)
  private keepaliveOsc: OscillatorNode | null = null;
  private keepaliveGain: GainNode | null = null;
  private callWatchdogTicker: BackgroundTicker | null = null;
  private callWatchdogActive = false;
  private micRecoveryHandler: MicRecoveryHandler | null = null;
  private lastMicRecoveryAt = 0;
  private micRecoveryAttempt = 0;
  private micRecoveryScheduleTimer: number | null = null;
  private pendingMicRecoveryReason: string | null = null;
  private micMuteRecoveryTimer: number | null = null;
  private deviceChangeBound = false;
  private deviceChangeOutputTimer: number | null = null;

  // Локальная цепочка микрофона
  private rawMicStream: MediaStream | null = null;
  private processedMicStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private highPassFilter: BiquadFilterNode | null = null;
  private rnnoiseHandle: RnnoiseSuppressorHandle | null = null;
  private localAnalyser: AnalyserNode | null = null;
  private noiseGateGain: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private mutePttGain: GainNode | null = null;
  private micDestination: MediaStreamAudioDestinationNode | null = null;
  private studioDspConnected: boolean | null = null;
  private localVadBuffer: Float32Array<ArrayBuffer> = new Float32Array(256);
  private micStartGen = 0;

  // Удаленные потоки
  private remoteVoices = new Map<string, RemoteAudioNodeChain>();
  private remoteStreamAudios = new Map<string, RemoteStreamAudioChain>();
  private remoteVoiceGen = new Map<string, number>();
  private remoteStreamAudioGen = new Map<string, number>();
  private peerVolumes = new Map<string, number>(); // 0..200
  private streamVolume = 100; // 0..200

  // Состояния
  private settings: AudioSettings | null = null;
  private muted = false;
  private deafened = false;
  private pttActive = false;
  private pttReleaseTimer: number | null = null;
  private localSpeaking = false;
  private localLastVoiceAt = 0;
  private gateOpen = true;
  private gateHoldUntil = 0;
  private vadTicker: BackgroundTicker | null = null;

  private speakingListeners = new Set<SpeakingListener>();
  private micLevelListeners = new Set<MicLevelListener>();
  private inputDeviceResolvedListeners = new Set<InputDeviceResolvedListener>();
  private outputDeviceFallbackListeners = new Set<OutputDeviceFallbackListener>();
  private lastEmittedSpeakingSignature = "";
  private lastMicLevelEmittedAt = 0;
  private lastEmittedMicLevelDb = -100;
  private audioMountRoot: HTMLDivElement | null = null;
  private unlockHooksInstalled = false;

  // Диагностика здоровья аудиопотока (15-сек скользящее окно без лишних таймеров)
  private healthWindowStartedAt = 0;
  private currentWindowMicPeakDb = -100;
  private currentWindowLocalUnderruns = 0;
  private currentWindowLoopbackLeakDetected = false;
  private currentWindowLoopbackLeakCorr = 0;
  private lastWindowMicPeakDb = -100;
  private lastWindowLocalUnderruns = 0;
  private lastWindowLoopbackLeakDetected = false;
  private lastWindowLoopbackLeakCorr = 0;

  // Кольцевые буферы огибающих dB для детекции утечки системного loopback в микрофон
  private readonly leakMicDbRing = new Float32Array(LEAK_RING_CAPACITY);
  private readonly leakLoopbackDbRing = new Float32Array(LEAK_RING_CAPACITY);
  private leakRingHead = 0;
  private leakRingCount = 0;
  private lastLeakEvalAt = 0;
  private leakConsecutiveHits = 0;
  private lastLeakWarnLoggedAt = 0;

  constructor() {
    registerLoopbackMicHealthProvider(() => {
      const h = this.getAudioHealthMetrics();
      return {
        micPeakDb: h.micPeakDb,
        loopbackLeakDetected: h.loopbackLeakDetected,
      };
    });
  }

  private resetAudioHealthWindow(now: number): void {
    this.healthWindowStartedAt = now;
    this.currentWindowMicPeakDb = -100;
    this.currentWindowLocalUnderruns = 0;
    this.currentWindowLoopbackLeakDetected = false;
    this.currentWindowLoopbackLeakCorr = 0;
  }

  private resetLeakDetector(): void {
    this.leakRingHead = 0;
    this.leakRingCount = 0;
    this.leakConsecutiveHits = 0;
    this.lastLeakEvalAt = 0;
  }

  private rotateAudioHealthWindowIfNeeded(now: number): void {
    if (this.healthWindowStartedAt === 0) {
      this.healthWindowStartedAt = now;
      return;
    }
    if (now - this.healthWindowStartedAt >= AUDIO_HEALTH_WINDOW_MS) {
      this.lastWindowMicPeakDb = this.currentWindowMicPeakDb;
      this.lastWindowLocalUnderruns = this.currentWindowLocalUnderruns;
      this.lastWindowLoopbackLeakDetected =
        this.currentWindowLoopbackLeakDetected;
      this.lastWindowLoopbackLeakCorr = this.currentWindowLoopbackLeakCorr;
      this.resetAudioHealthWindow(now);
    }
  }

  private recordLocalUnderrun(count = 1): void {
    if (count <= 0) return;
    const now = performance.now();
    this.rotateAudioHealthWindowIfNeeded(now);
    this.currentWindowLocalUnderruns += count;
  }

  public getAudioHealthMetrics(): AudioHealthMetrics {
    const now = performance.now();
    this.rotateAudioHealthWindowIfNeeded(now);
    const windowAgeMs =
      this.healthWindowStartedAt > 0 ? now - this.healthWindowStartedAt : 0;
    const blendPrevious = windowAgeMs < 3_000;

    const micPeakDb = blendPrevious
      ? Math.max(this.currentWindowMicPeakDb, this.lastWindowMicPeakDb)
      : this.currentWindowMicPeakDb;
    const localUnderruns = blendPrevious
      ? Math.max(this.currentWindowLocalUnderruns, this.lastWindowLocalUnderruns)
      : this.currentWindowLocalUnderruns;
    const loopbackLeakDetected = blendPrevious
      ? this.currentWindowLoopbackLeakDetected ||
        this.lastWindowLoopbackLeakDetected
      : this.currentWindowLoopbackLeakDetected;
    const loopbackLeakCorr = blendPrevious
      ? Math.max(
          this.currentWindowLoopbackLeakCorr,
          this.lastWindowLoopbackLeakCorr
        )
      : this.currentWindowLoopbackLeakCorr;

    return {
      micPeakDb: Math.round(micPeakDb * 10) / 10,
      localUnderruns,
      loopbackLeakDetected,
      loopbackLeakCorr: Math.round(loopbackLeakCorr * 100) / 100,
    };
  }

  private ensureDeviceChangeListener(): void {
    if (
      !this.deviceChangeBound &&
      typeof navigator !== "undefined" &&
      navigator.mediaDevices
    ) {
      navigator.mediaDevices.addEventListener(
        "devicechange",
        this.handleDeviceChange
      );
      this.deviceChangeBound = true;
    }
  }

  private removeDeviceChangeListener(): void {
    if (this.deviceChangeOutputTimer !== null) {
      window.clearTimeout(this.deviceChangeOutputTimer);
      this.deviceChangeOutputTimer = null;
    }
    if (
      this.deviceChangeBound &&
      typeof navigator !== "undefined" &&
      navigator.mediaDevices
    ) {
      navigator.mediaDevices.removeEventListener(
        "devicechange",
        this.handleDeviceChange
      );
      this.deviceChangeBound = false;
    }
  }

  private readonly handleDeviceChange = () => {
    const rawTrack = this.rawMicStream?.getAudioTracks()[0];
    blackBox.logVoice(
      "WARN",
      `Windows audio devicechange detected (inCall=${this.callWatchdogActive}, micTrack=${rawTrack ? `${rawTrack.label || "unnamed"}:${rawTrack.readyState}${rawTrack.muted ? ":muted" : ""}` : "none"}, output=${this.settings?.outputDeviceId || "default"})`
    );

    if (this.callWatchdogActive) {
      if (!rawTrack || rawTrack.readyState !== "live" || rawTrack.muted) {
        // Новое событие переключения устройств Windows (например, подключение гарнитуры обратно)
        // начинает свежий цикл backoff 400 -> 1000 -> 2000 мс, если прошлый цикл уже завершился.
        if (
          this.micRecoveryScheduleTimer === null &&
          Date.now() - this.lastMicRecoveryAt >= MIC_RECOVERY_COOLDOWN_MS
        ) {
          this.micRecoveryAttempt = 0;
        }
        this.requestMicRecovery("devicechange_mic_lost");
      }
    }

    // Коалесцируем серию событий devicechange от Windows (USB/Bluetooth гарнитура шлёт 2-4 события подряд)
    // и перепривязываем setSinkId на всех активных выводах + systemAudioBridge + soundFX (Audit 4.3).
    if (this.deviceChangeOutputTimer !== null) {
      window.clearTimeout(this.deviceChangeOutputTimer);
    }
    this.deviceChangeOutputTimer = window.setTimeout(() => {
      this.deviceChangeOutputTimer = null;
      void this.refreshOutputDevicesAfterDeviceChange();
    }, 150);
  };

  private async refreshOutputDevicesAfterDeviceChange(): Promise<void> {
    const savedId = this.settings?.outputDeviceId ?? "default";
    const savedMeta = this.settings?.outputDeviceMeta ?? null;
    let targetDeviceId = savedId;
    let fellBackToSystem = false;

    if (
      savedId &&
      savedId !== "default" &&
      typeof navigator !== "undefined" &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.enumerateDevices === "function"
    ) {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const outputs = devices.filter((d) => d.kind === "audiooutput");
        if (outputs.some((d) => d.deviceId.length > 0)) {
          const match = resolveAudioDeviceMatch(savedId, savedMeta, outputs);
          if (match.device) {
            targetDeviceId = match.device.deviceId;
          } else {
            targetDeviceId = "default";
            fellBackToSystem = true;
          }
        }
      } catch (err) {
        blackBox.logVoice(
          "WARN",
          `enumerateDevices failed on devicechange: ${formatDiagnosticError(err)}`
        );
      }
    }

    await this.applyOutputDeviceToAllSinks(targetDeviceId, true);
    await this.resumeContextIfNeeded();

    if (fellBackToSystem) {
      blackBox.logVoice(
        "WARN",
        `Output device unplugged ("${savedMeta?.label || savedId}") — switched to system default`
      );
      if (this.settings) {
        this.settings = {
          ...this.settings,
          outputDeviceId: "default",
          outputDeviceMeta: null,
        };
      }
      this.emitOutputDeviceFallback({
        previousDeviceId: savedId,
        previousLabel: savedMeta?.label ?? "",
      });
    }
  }

  private readonly handleFocusResume = () => {
    if (
      this.callWatchdogActive ||
      this.remoteVoices.size > 0 ||
      this.remoteStreamAudios.size > 0
    ) {
      void this.resumeContextIfNeeded();
    }
  };

  private ensureAudioMountRoot(): HTMLDivElement | null {
    if (typeof document === "undefined" || !document.body) return null;
    if (this.audioMountRoot && this.audioMountRoot.isConnected) {
      return this.audioMountRoot;
    }
    const existing = document.getElementById(
      "andromeda-audio-root"
    ) as HTMLDivElement | null;
    if (existing) {
      this.audioMountRoot = existing;
      return existing;
    }
    const root = document.createElement("div");
    root.id = "andromeda-audio-root";
    root.setAttribute("aria-hidden", "true");
    root.style.display = "none";
    document.body.appendChild(root);
    this.audioMountRoot = root;
    return root;
  }

  private readonly handleUserGesture = (): void => {
    if (
      !this.callWatchdogActive &&
      this.remoteVoices.size === 0 &&
      this.remoteStreamAudios.size === 0
    ) {
      return;
    }
    const needsUnlock =
      this.ctx?.state !== "running" ||
      Boolean(
        this.boostOutputAudioEl &&
          (this.boostOutputPlaybackBlocked || this.boostOutputAudioEl.paused)
      ) ||
      Array.from(this.remoteVoices.values()).some(
        (c) => c.playbackBlocked || c.audioEl.paused
      ) ||
      Array.from(this.remoteStreamAudios.values()).some(
        (c) => c.playbackBlocked || c.audioEl.paused
      );
    if (needsUnlock) {
      void this.resumeContextIfNeeded();
    }
  };

  private installAutoplayUnlockHooks(): void {
    if (this.unlockHooksInstalled || typeof window === "undefined") return;
    this.unlockHooksInstalled = true;

    window.addEventListener("pointerdown", this.handleUserGesture, {
      capture: true,
      passive: true,
    });
    window.addEventListener("keydown", this.handleUserGesture, {
      capture: true,
      passive: true,
    });
    window.addEventListener("focus", this.handleFocusResume);
    document.addEventListener("visibilitychange", this.handleFocusResume);
  }

  private uninstallAutoplayUnlockHooks(): void {
    if (!this.unlockHooksInstalled || typeof window === "undefined") return;
    this.unlockHooksInstalled = false;
    window.removeEventListener("pointerdown", this.handleUserGesture, {
      capture: true,
    });
    window.removeEventListener("keydown", this.handleUserGesture, {
      capture: true,
    });
    window.removeEventListener("focus", this.handleFocusResume);
    document.removeEventListener("visibilitychange", this.handleFocusResume);
  }

  private async applyElementSink(
    el: HTMLAudioElement,
    deviceId?: string
  ): Promise<void> {
    if (typeof el.setSinkId !== "function") return;
    const target = !deviceId || deviceId === "default" ? "" : deviceId;
    try {
      await el.setSinkId(target);
    } catch (err) {
      blackBox.logVoice(
        "WARN",
        `setSinkId unsupported on output device: ${formatDiagnosticError(err)}`
      );
    }
  }

  private applyRemoteVoiceRouting(chain: RemoteAudioNodeChain): void {
    const vol = this.peerVolumes.get(chain.peerId) ?? 100;
    const clamped = Math.max(0, Math.min(200, Math.round(vol)));
    const canUseWebAudioBoost =
      clamped > 100 &&
      Boolean(chain.gain) &&
      Boolean(this.ctx) &&
      this.ctx?.state === "running";

    if (canUseWebAudioBoost && chain.gain && this.ctx) {
      chain.audioEl.muted = true;
      chain.audioEl.volume = 1;
      chain.gain.gain.cancelScheduledValues(this.ctx.currentTime);
      chain.gain.gain.setTargetAtTime(clamped / 100, this.ctx.currentTime, 0.015);
    } else {
      chain.audioEl.muted = this.deafened;
      chain.audioEl.volume = Math.min(1, clamped / 100);
      if (chain.gain && this.ctx) {
        if (this.ctx.state === "running") {
          chain.gain.gain.cancelScheduledValues(this.ctx.currentTime);
          chain.gain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.015);
        } else {
          chain.gain.gain.value = 0;
        }
      }
    }
  }

  private applyRemoteStreamAudioRouting(chain: RemoteStreamAudioChain): void {
    const clamped = Math.max(0, Math.min(200, Math.round(this.streamVolume)));
    const canUseWebAudioBoost =
      clamped > 100 &&
      Boolean(chain.gain) &&
      Boolean(this.ctx) &&
      this.ctx?.state === "running";

    if (canUseWebAudioBoost && chain.gain && this.ctx) {
      chain.audioEl.muted = true;
      chain.audioEl.volume = 1;
      chain.gain.gain.cancelScheduledValues(this.ctx.currentTime);
      chain.gain.gain.setTargetAtTime(clamped / 100, this.ctx.currentTime, 0.015);
    } else {
      chain.audioEl.muted = this.deafened;
      chain.audioEl.volume = Math.min(1, clamped / 100);
      if (chain.gain && this.ctx) {
        if (this.ctx.state === "running") {
          chain.gain.gain.cancelScheduledValues(this.ctx.currentTime);
          chain.gain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.015);
        } else {
          chain.gain.gain.value = 0;
        }
      }
    }
  }

  public onSpeakingChange(listener: SpeakingListener): () => void {
    this.speakingListeners.add(listener);
    return () => {
      this.speakingListeners.delete(listener);
    };
  }

  public onMicLevel(listener: MicLevelListener): () => void {
    this.micLevelListeners.add(listener);
    return () => {
      this.micLevelListeners.delete(listener);
    };
  }

  public onInputDeviceResolved(
    listener: InputDeviceResolvedListener
  ): () => void {
    this.inputDeviceResolvedListeners.add(listener);
    return () => {
      this.inputDeviceResolvedListeners.delete(listener);
    };
  }

  private emitInputDeviceResolved(meta: AudioDeviceDescriptor): void {
    for (const listener of this.inputDeviceResolvedListeners) {
      listener(meta);
    }
  }

  public onOutputDeviceFallback(
    listener: OutputDeviceFallbackListener
  ): () => void {
    this.outputDeviceFallbackListeners.add(listener);
    return () => {
      this.outputDeviceFallbackListeners.delete(listener);
    };
  }

  private emitOutputDeviceFallback(info: {
    previousDeviceId: string;
    previousLabel: string;
  }): void {
    for (const listener of this.outputDeviceFallbackListeners) {
      listener(info);
    }
  }

  public getDiagnosticState(): {
    audioContextState: string;
    micTrackState: string;
    micTrackMuted: boolean;
    rnnoiseActive: boolean;
  } {
    const rawTrack = this.rawMicStream?.getAudioTracks()[0] ?? null;
    return {
      audioContextState: this.ctx?.state ?? "uninitialized",
      micTrackState: rawTrack ? rawTrack.readyState : "none",
      micTrackMuted: rawTrack ? rawTrack.muted : false,
      rnnoiseActive:
        Boolean(this.rnnoiseHandle) && Boolean(this.settings?.noiseSuppression),
    };
  }

  public async ensureContext(
    outputDeviceId?: string
  ): Promise<AudioContext> {
    this.installAutoplayUnlockHooks();
    this.ensureDeviceChangeListener();

    if (!this.ctx || this.ctx.state === "closed") {
      const ctx = new AudioContext({
        latencyHint: "interactive",
      }) as SinkableAudioContext;

      const master = ctx.createGain();
      master.gain.value = this.deafened ? 0 : 1;

      // Защитный brickwall-лимитер перед выходом: исключает жёсткий клиппинг
      // при суммировании усиленных (>100%) голосов и звука стрима (Audit 4.2).
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -1.5;
      limiter.knee.value = 3;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.002;
      limiter.release.value = 0.06;
      master.connect(limiter);

      // INVARIANT: Route WebAudio boost (>100%) through DynamicsCompressorNode + MediaStreamAudioDestinationNode
      // into a hidden <audio> element instead of ctx.destination so Chromium WebRTC AEC sees the playout
      // reference signal and eliminates echo/clipping when friend or stream volume exceeds 100% (Audit 4.2).
      let boostDest: MediaStreamAudioDestinationNode | null = null;
      let boostEl: HTMLAudioElement | null = null;
      try {
        boostDest = ctx.createMediaStreamDestination();
        limiter.connect(boostDest);

        boostEl = document.createElement("audio");
        boostEl.autoplay = true;
        boostEl.setAttribute("autoplay", "");
        boostEl.setAttribute("playsinline", "");
        boostEl.dataset.andromedaBoostBus = "true";
        boostEl.muted = this.deafened;
        boostEl.srcObject = boostDest.stream;
        this.ensureAudioMountRoot()?.appendChild(boostEl);
      } catch (err) {
        blackBox.logVoice(
          "WARN",
          `Boost MediaStreamAudioDestination fallback to ctx.destination: ${formatDiagnosticError(err)}`
        );
        boostDest = null;
        boostEl = null;
        limiter.connect(ctx.destination);
      }

      this.ctx = ctx;
      this.masterOutputGain = master;
      this.outputLimiter = limiter;
      this.boostOutputDest = boostDest;
      this.boostOutputAudioEl = boostEl;
      this.boostOutputPlaybackBlocked = false;

      if (boostEl) {
        const sinkTarget = outputDeviceId ?? this.settings?.outputDeviceId;
        await this.applyElementSink(boostEl, sinkTarget);
        boostEl
          .play()
          .then(() => {
            this.boostOutputPlaybackBlocked = false;
          })
          .catch(() => {
            this.boostOutputPlaybackBlocked = true;
          });
      }
    }

    if (this.ctx.state !== "running") {
      try {
        await this.ctx.resume();
      } catch (err) {
        blackBox.logVoice(
          "WARN",
          `AudioContext.resume deferred: ${formatDiagnosticError(err)}`
        );
      }
    }

    if (outputDeviceId) {
      await this.setOutputDevice(outputDeviceId);
    }

    return this.ctx;
  }

  /**
   * Запускает защиту звука во время активного звонка (анти-сон осциллятор + 1-сек проверка
   * состояния AudioContext + авто-восстановление микрофона при перехвате игрой).
   */
  public startCallAudioWatchdog(onMicRecovery: MicRecoveryHandler): void {
    this.micRecoveryHandler = onMicRecovery;
    this.callWatchdogActive = true;
    this.installAutoplayUnlockHooks();
    this.ensureDeviceChangeListener();

    void this.ensureContext(this.settings?.outputDeviceId).then((ctx) => {
      if (!this.callWatchdogActive || ctx.state === "closed") return;
      this.startSilentKeepalive(ctx);
    });

    if (this.callWatchdogTicker !== null) {
      this.callWatchdogTicker.stop();
      this.callWatchdogTicker = null;
    }
    this.callWatchdogTicker = startBackgroundInterval(() => {
      if (!this.callWatchdogActive) return;
      if (this.ctx && this.ctx.state !== "running") {
        if (this.rawMicStream || this.remoteVoices.size > 0) {
          this.recordLocalUnderrun(1);
        }
        void this.ctx.resume().catch((err) => {
          blackBox.logError(
            "AUDIO_CONTEXT_RESUME_FAILED",
            err instanceof Error ? err.message : String(err)
          );
        });
      }
      this.ensureAllRemoteElementsPlaying();
    }, ANTISLEEP_CHECK_INTERVAL_MS);
  }

  public stopCallAudioWatchdog(): void {
    this.callWatchdogActive = false;
    this.micRecoveryHandler = null;
    this.micRecoveryAttempt = 0;
    this.pendingMicRecoveryReason = null;
    this.clearMicRecoveryScheduleTimer();
    this.clearMicMuteRecoveryTimer();

    if (this.callWatchdogTicker !== null) {
      this.callWatchdogTicker.stop();
      this.callWatchdogTicker = null;
    }

    this.stopSilentKeepalive();
  }

  private startSilentKeepalive(ctx: AudioContext): void {
    if (this.keepaliveOsc) return;
    try {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.value = 20;

      const gain = ctx.createGain();
      gain.gain.value = 0.00001;

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();

      this.keepaliveOsc = osc;
      this.keepaliveGain = gain;
    } catch (err) {
      blackBox.logVoice(
        "WARN",
        `Failed to start anti-sleep oscillator: ${formatDiagnosticError(err)}`
      );
    }
  }

  private stopSilentKeepalive(): void {
    if (this.keepaliveOsc) {
      try {
        this.keepaliveOsc.stop();
      } catch {
        // Уже остановлен
      }
      try {
        this.keepaliveOsc.disconnect();
      } catch {
        // Уже отключён
      }
      this.keepaliveOsc = null;
    }
    if (this.keepaliveGain) {
      try {
        this.keepaliveGain.disconnect();
      } catch {
        // Уже отключён
      }
      this.keepaliveGain = null;
    }
  }

  private ensureAllRemoteElementsPlaying(): void {
    if (
      this.boostOutputAudioEl &&
      this.boostOutputAudioEl.srcObject &&
      (this.boostOutputAudioEl.paused || this.boostOutputPlaybackBlocked)
    ) {
      this.boostOutputAudioEl
        .play()
        .then(() => {
          this.boostOutputPlaybackBlocked = false;
        })
        .catch(() => {
          this.boostOutputPlaybackBlocked = true;
        });
    }
    for (const chain of this.remoteVoices.values()) {
      if (chain.audioEl.srcObject && (chain.audioEl.paused || chain.playbackBlocked)) {
        chain.audioEl
          .play()
          .then(() => {
            chain.playbackBlocked = false;
          })
          .catch(() => {
            chain.playbackBlocked = true;
          });
      }
    }
    for (const chain of this.remoteStreamAudios.values()) {
      if (chain.audioEl.srcObject && (chain.audioEl.paused || chain.playbackBlocked)) {
        chain.audioEl
          .play()
          .then(() => {
            chain.playbackBlocked = false;
          })
          .catch(() => {
            chain.playbackBlocked = true;
          });
      }
    }
  }

  private clearMicRecoveryScheduleTimer(): void {
    if (this.micRecoveryScheduleTimer !== null) {
      window.clearTimeout(this.micRecoveryScheduleTimer);
      this.micRecoveryScheduleTimer = null;
    }
  }

  /**
   * Запланированное автовосстановление микрофона с задержкой >= 400 мс и экспоненциальным
   * backoff (400 мс -> 1000 мс -> 2000 мс), чтобы не вызывать getUserMedia синхронно
   * в том же тике при переключении аудиоустройств Windows / Steam Streaming.
   */
  private requestMicRecovery(reason: string): void {
    if (!this.callWatchdogActive || !this.micRecoveryHandler) return;
    if (this.micRecoveryScheduleTimer !== null) {
      this.pendingMicRecoveryReason = reason;
      return;
    }
    if (this.micRecoveryAttempt >= MIC_RECOVERY_BACKOFF_DELAYS_MS.length) {
      return;
    }

    const attemptIndex = this.micRecoveryAttempt;
    const delayMs =
      MIC_RECOVERY_BACKOFF_DELAYS_MS[attemptIndex] ??
      MIC_RECOVERY_BACKOFF_DELAYS_MS[MIC_RECOVERY_BACKOFF_DELAYS_MS.length - 1];
    this.micRecoveryAttempt = attemptIndex + 1;
    this.pendingMicRecoveryReason = reason;

    this.micRecoveryScheduleTimer = window.setTimeout(() => {
      this.micRecoveryScheduleTimer = null;
      const triggerReason = this.pendingMicRecoveryReason ?? reason;
      this.pendingMicRecoveryReason = null;
      if (!this.callWatchdogActive || !this.micRecoveryHandler) return;

      const currentTrack = this.rawMicStream?.getAudioTracks()[0];
      if (
        currentTrack &&
        currentTrack.readyState === "live" &&
        !currentTrack.muted
      ) {
        this.micRecoveryAttempt = 0;
        return;
      }

      this.lastMicRecoveryAt = Date.now();
      blackBox.logEvent(
        "MIC_AUTO_RECOVERY",
        { reason: triggerReason, attempt: attemptIndex + 1, delayMs },
        false
      );
      this.micRecoveryHandler(triggerReason);
    }, delayMs);
  }

  /**
   * Запланировать следующий шаг backoff (1000 мс -> 2000 мс) после неудачной попытки getUserMedia.
   * Возвращает true, если повторная попытка поставлена в расписание, и false, если лимит исчерпан.
   */
  public scheduleMicRecoveryRetry(reason: string): boolean {
    if (
      !this.callWatchdogActive ||
      !this.micRecoveryHandler ||
      this.micRecoveryAttempt >= MIC_RECOVERY_BACKOFF_DELAYS_MS.length
    ) {
      return false;
    }
    this.requestMicRecovery(reason);
    return this.micRecoveryScheduleTimer !== null;
  }

  private clearMicMuteRecoveryTimer(): void {
    if (this.micMuteRecoveryTimer !== null) {
      window.clearTimeout(this.micMuteRecoveryTimer);
      this.micMuteRecoveryTimer = null;
    }
  }

  /**
   * Явно возобновляет AudioContext и перезапускает play() на всех активных <audio> элементах.
   */
  public async resumeContextIfNeeded(): Promise<void> {
    if (this.ctx && this.ctx.state !== "running" && this.ctx.state !== "closed") {
      try {
        await this.ctx.resume();
      } catch {
        // Повторно активируется при следующем пользовательском событии или тике анти-сна
      }
    }

    for (const chain of this.remoteVoices.values()) {
      this.applyRemoteVoiceRouting(chain);
    }
    for (const chain of this.remoteStreamAudios.values()) {
      this.applyRemoteStreamAudioRouting(chain);
    }
    this.ensureAllRemoteElementsPlaying();
  }

  /**
   * Захватывает микрофон и собирает единый студийный DSP-конвейер:
   * High-Pass 80 Hz -> RNNoise AI (AudioWorklet WASM) -> Плавный Noise Gate (400/260 мс) -> Компрессор (-24 dB, ratio 2.5).
   * Сохраняет пользовательский `noiseSuppression` (по умолчанию `true`) при обычном захвате и при фолбэке.
   */
  public async startMicrophone(
    settings: AudioSettings,
    reuseIfActive = false
  ): Promise<MediaStream> {
    this.settings = settings;

    if (reuseIfActive && this.processedMicStream && this.rawMicStream) {
      const liveTrack = this.rawMicStream.getAudioTracks()[0];
      const outTrack = this.processedMicStream.getAudioTracks()[0];
      if (
        liveTrack &&
        liveTrack.readyState === "live" &&
        !liveTrack.muted &&
        outTrack &&
        outTrack.readyState === "live"
      ) {
        await this.ensureContext(settings.outputDeviceId);
        this.rnnoiseHandle?.setEnabled(settings.noiseSuppression);
        this.applyTransmissionGate();
        return this.processedMicStream;
      }
    }

    this.stopMicrophone();
    const startGen = ++this.micStartGen;

    // Перед вызовом getUserMedia сверяем сохранённый inputDeviceId + { label, groupId } со свежим enumerateDevices():
    // в WebView2 deviceId может меняться между запусками, поэтому при отсутствии deviceId ищем по label/groupId,
    // а при фолбэке на системное устройство по умолчанию ВСЕГДА сохраняем noiseSuppression и настройки пользователя.
    const effectiveNoiseSuppression = settings.noiseSuppression ?? true;
    const effectiveEchoCancellation = settings.echoCancellation ?? true;
    const effectiveAutoGainControl = settings.autoGainControl ?? true;
    const requestedCustomDevice =
      Boolean(settings.inputDeviceId && settings.inputDeviceId !== "default") ||
      Boolean(settings.inputDeviceMeta?.label);

    let resolvedInputDeviceId: string | undefined =
      settings.inputDeviceId && settings.inputDeviceId !== "default"
        ? settings.inputDeviceId
        : undefined;
    let resolvedDeviceMeta: AudioDeviceDescriptor | null = null;
    let fellBackToDefault = false;

    if (
      requestedCustomDevice &&
      typeof navigator !== "undefined" &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.enumerateDevices === "function"
    ) {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const audioInputs = devices.filter((d) => d.kind === "audioinput");
        const hasPopulatedIds = audioInputs.some((d) => d.deviceId.length > 0);
        if (hasPopulatedIds) {
          const match = resolveAudioDeviceMatch(
            settings.inputDeviceId,
            settings.inputDeviceMeta,
            audioInputs
          );
          if (match.device) {
            resolvedInputDeviceId = match.device.deviceId;
            resolvedDeviceMeta = {
              deviceId: match.device.deviceId,
              label: match.device.label,
              groupId: match.device.groupId,
            };
            if (match.matchedBy !== "deviceId") {
              blackBox.logVoice(
                "INFO",
                `Recovered rotated inputDeviceId via ${match.matchedBy}: label="${match.device.label}" newDeviceId="${match.device.deviceId}" (noiseSuppression=${effectiveNoiseSuppression})`
              );
            }
          } else {
            blackBox.logVoice(
              "WARN",
              `Saved inputDeviceId="${settings.inputDeviceId}" label="${settings.inputDeviceMeta?.label ?? ""}" is missing in enumerateDevices (${audioInputs.length} inputs) — falling back to default device (noiseSuppression=${effectiveNoiseSuppression})`
            );
            resolvedInputDeviceId = undefined;
            fellBackToDefault = true;
          }
        }
      } catch (enumErr) {
        blackBox.logVoice(
          "WARN",
          `enumerateDevices warning: ${formatDiagnosticError(enumErr)}`
        );
      }
    }

    const buildAudioConstraints = (
      deviceId: string | undefined
    ): MediaTrackConstraints => ({
      echoCancellation: effectiveEchoCancellation,
      noiseSuppression: effectiveNoiseSuppression,
      autoGainControl: effectiveAutoGainControl,
      channelCount: 1,
      sampleRate: 48_000,
      deviceId: deviceId ? { ideal: deviceId } : undefined,
    });

    let rawStream: MediaStream;
    try {
      rawStream = await navigator.mediaDevices.getUserMedia({
        audio: buildAudioConstraints(resolvedInputDeviceId),
        video: false,
      });
    } catch (err) {
      if (resolvedInputDeviceId !== undefined) {
        blackBox.logVoice(
          "WARN",
          `getUserMedia failed for inputDeviceId="${resolvedInputDeviceId}" (${err instanceof Error ? err.message : String(err)}) — retrying with system default device (noiseSuppression=${effectiveNoiseSuppression})`
        );
        try {
          rawStream = await navigator.mediaDevices.getUserMedia({
            audio: buildAudioConstraints(undefined),
            video: false,
          });
          resolvedInputDeviceId = undefined;
          resolvedDeviceMeta = null;
          fellBackToDefault = true;
        } catch (fallbackErr) {
          blackBox.logError(
            "MIC_CAPTURE_ERROR",
            fallbackErr instanceof Error
              ? fallbackErr.message
              : String(fallbackErr),
            { deviceId: "default_fallback" }
          );
          throw fallbackErr;
        }
      } else {
        blackBox.logError(
          "MIC_CAPTURE_ERROR",
          err instanceof Error ? err.message : String(err),
          { deviceId: settings.inputDeviceId }
        );
        throw err;
      }
    }

    // Успешный захват микрофона сбрасывает счётчик backoff автовосстановления
    if (startGen !== this.micStartGen) {
      for (const track of rawStream.getTracks()) {
        track.stop();
      }
      throw new Error("Microphone initialization superseded");
    }
    this.micRecoveryAttempt = 0;

    const rawTrack = rawStream.getAudioTracks()[0];

    // Обновляем сохранённую пару { deviceId, label, groupId }, если устройство найдено или метаданные ещё не записаны
    if (!fellBackToDefault && rawTrack) {
      const trackSettings =
        typeof rawTrack.getSettings === "function"
          ? rawTrack.getSettings()
          : {};
      const actualDeviceId =
        resolvedDeviceMeta?.deviceId ||
        (typeof trackSettings.deviceId === "string" ? trackSettings.deviceId : "") ||
        resolvedInputDeviceId ||
        "";
      const actualLabel = resolvedDeviceMeta?.label || rawTrack.label || "";
      const actualGroupId =
        resolvedDeviceMeta?.groupId ||
        (typeof trackSettings.groupId === "string" ? trackSettings.groupId : "");

      if (
        actualDeviceId &&
        actualDeviceId !== "default" &&
        actualLabel &&
        (settings.inputDeviceId !== actualDeviceId ||
          settings.inputDeviceMeta?.label !== actualLabel ||
          settings.inputDeviceMeta?.groupId !== actualGroupId)
      ) {
        if (settings.inputDeviceId && settings.inputDeviceId !== "default") {
          this.emitInputDeviceResolved({
            deviceId: actualDeviceId,
            label: actualLabel,
            groupId: actualGroupId,
          });
        }
      }
    }
    // Отдаём кадр главному потоку перед инициализацией WASAPI AudioContext и загрузкой WASM RNNoise (0 UI_LAG фризов)
    await yieldAudioInitFrame();
    if (startGen !== this.micStartGen) {
      for (const track of rawStream.getTracks()) {
        track.stop();
      }
      throw new Error("Microphone initialization superseded");
    }
    const ctx = await this.ensureContext(settings.outputDeviceId);
    if (startGen !== this.micStartGen || ctx.state === "closed") {
      for (const track of rawStream.getTracks()) {
        track.stop();
      }
      throw new Error("Microphone initialization cancelled");
    }
    if (rawTrack) {
      rawTrack.onended = () => {
        if (this.rawMicStream !== rawStream) return;
        this.requestMicRecovery("mic_track_ended");
      };
      rawTrack.onmute = () => {
        if (this.rawMicStream !== rawStream) return;
        this.clearMicMuteRecoveryTimer();
        // Если полноэкранная игра перехватила устройство и трек остался в mute > 1.2 сек — переподнимаем
        this.micMuteRecoveryTimer = window.setTimeout(() => {
          this.micMuteRecoveryTimer = null;
          if (
            this.rawMicStream === rawStream &&
            (rawTrack.muted || rawTrack.readyState !== "live")
          ) {
            this.requestMicRecovery("mic_track_muted_by_os");
          }
        }, 1_200);
      };
      rawTrack.onunmute = () => {
        if (this.rawMicStream !== rawStream) return;
        this.clearMicMuteRecoveryTimer();
      };
    }

    await yieldAudioInitFrame();
    const source = ctx.createMediaStreamSource(rawStream);

    // 1. High-Pass фильтр 80 Hz — срезает низкочастотный гул ПК и вибрацию стола
    const highPass = ctx.createBiquadFilter();
    highPass.type = "highpass";
    highPass.frequency.value = 80;
    highPass.Q.value = 0.707;

    // 2. Нейросеть RNNoise AI (AudioWorkletNode, 480 сэмплов @ 48 kHz)
    const rnnoiseHandle = await createRnnoiseSuppressor(
      ctx,
      effectiveNoiseSuppression,
      (msg) => blackBox.logError("RNNOISE_WORKLET_ERROR", msg),
      0,
      (count) => this.recordLocalUnderrun(count)
    );
    await yieldAudioInitFrame();

    // Проверяем, не была ли вызвана остановка микрофона или новый запуск, пока грузился AudioWorklet
    if (
      startGen !== this.micStartGen ||
      (ctx.state as AudioContextState) === "closed"
    ) {
      rnnoiseHandle?.dispose();
      try {
        source.disconnect();
        highPass.disconnect();
      } catch {
        // Уже отключено
      }
      for (const track of rawStream.getTracks()) {
        track.onended = null;
        track.onmute = null;
        track.onunmute = null;
        track.stop();
      }
      throw new Error("AudioContext closed or superseded while initializing microphone");
    }

    // INVARIANT: Disable Chromium built-in WebRTC noiseSuppression whenever RNNoise AudioWorklet is active
    // to prevent double noise suppression (metallic voice distortion & swallowed consonants, Audit 4.1).
    if (
      rnnoiseHandle &&
      effectiveNoiseSuppression &&
      rawTrack &&
      typeof rawTrack.applyConstraints === "function"
    ) {
      await rawTrack.applyConstraints({ noiseSuppression: false }).catch(() => {
        // Игнорируем ограничения конкретного аудиодрайвера
      });
    }

    // 3. Анализатор уровня для плавного Noise Gate и индикатора речи
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.4;

    // 4. Плавный Noise Gate (hold 400 мс, release 260 мс, мягкое ослабление вместо обрыва в ноль)
    const gateGain = ctx.createGain();
    const initialFloor = settings.noiseSuppression
      ? VOICE_DSP_CONFIG.noiseGateFloorWithRnnoise
      : VOICE_DSP_CONFIG.noiseGateFloorDirect;
    gateGain.gain.value = settings.noiseGateEnabled ? initialFloor : 1;

    // 5. Мягкий голосовой компрессор (threshold -24 dB, knee 24, ratio 2.5)
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -24;
    compressor.knee.value = 24;
    compressor.ratio.value = 2.5;
    compressor.attack.value = 0.005;
    compressor.release.value = 0.16;

    // 6. Мягкий mute / PTT гейт без щелчков
    const muteGain = ctx.createGain();
    const destination = ctx.createMediaStreamDestination();
    muteGain.connect(destination);

    this.rawMicStream = rawStream;
    this.processedMicStream = destination.stream;
    this.micSource = source;
    this.highPassFilter = highPass;
    this.rnnoiseHandle = rnnoiseHandle;
    this.localAnalyser = analyser;
    this.noiseGateGain = gateGain;
    this.compressor = compressor;
    this.mutePttGain = muteGain;
    this.micDestination = destination;
    this.studioDspConnected = null;
    this.gateOpen = !settings.noiseGateEnabled;

    this.applyStudioDspRouting(Boolean(settings.noiseGateEnabled));

    blackBox.logVoice(
      "INFO",
      `Microphone started: mic="${rawTrack?.label || settings.inputDeviceId || "default"}" | output="${settings.outputDeviceId || "default"}" | rnnoise=${Boolean(rnnoiseHandle) && settings.noiseSuppression ? "active" : settings.noiseSuppression ? "fallback_browser_ns" : "off"} | browserNs=${rnnoiseHandle ? "off" : String(effectiveNoiseSuppression)} | studioDsp=${settings.noiseGateEnabled ? "on" : "bypass"} | aec=${settings.echoCancellation} | agc=${settings.autoGainControl}`
    );

    if (this.callWatchdogActive) {
      this.startSilentKeepalive(ctx);
    }

    this.applyTransmissionGate();
    this.startVadLoop();

    return destination.stream;
  }

  /**
   * Полное подключение или честный аппаратный байпас «Студийного DSP»
   * (High-Pass 80 Hz + Noise Gate + Compressor) без разрыва активного звонка (Audit 4.1).
   */
  private applyStudioDspRouting(dspEnabled: boolean): void {
    if (
      !this.micSource ||
      !this.highPassFilter ||
      !this.localAnalyser ||
      !this.noiseGateGain ||
      !this.compressor ||
      !this.mutePttGain
    ) {
      return;
    }
    if (this.studioDspConnected === dspEnabled) {
      return;
    }
    this.studioDspConnected = dspEnabled;

    const safeDisconnect = (node: AudioNode | null | undefined) => {
      if (!node) return;
      try {
        node.disconnect();
      } catch {
        // Уже отключено
      }
    };

    const rnnoiseNode = this.rnnoiseHandle?.node ?? null;
    safeDisconnect(this.micSource);
    safeDisconnect(this.highPassFilter);
    safeDisconnect(rnnoiseNode);
    safeDisconnect(this.noiseGateGain);
    safeDisconnect(this.compressor);

    if (dspEnabled) {
      // Полный тракт Студийного DSP: source -> High-Pass 80 Hz -> [RNNoise AI] -> Analyser + Noise Gate -> Compressor -> Mute/PTT
      this.micSource.connect(this.highPassFilter);
      if (rnnoiseNode) {
        this.highPassFilter.connect(rnnoiseNode);
        rnnoiseNode.connect(this.localAnalyser);
        rnnoiseNode.connect(this.noiseGateGain);
      } else {
        this.highPassFilter.connect(this.localAnalyser);
        this.highPassFilter.connect(this.noiseGateGain);
      }
      this.noiseGateGain.connect(this.compressor);
      this.compressor.connect(this.mutePttGain);
    } else {
      // Полный байпас Студийного DSP (без High-Pass 80 Hz, Noise Gate и Compressor):
      // source -> [RNNoise AI] -> Analyser + Mute/PTT
      this.gateOpen = true;
      if (this.ctx) {
        this.noiseGateGain.gain.cancelScheduledValues(this.ctx.currentTime);
        this.noiseGateGain.gain.setValueAtTime(1, this.ctx.currentTime);
      }
      if (rnnoiseNode) {
        this.micSource.connect(rnnoiseNode);
        rnnoiseNode.connect(this.localAnalyser);
        rnnoiseNode.connect(this.mutePttGain);
      } else {
        this.micSource.connect(this.localAnalyser);
        this.micSource.connect(this.mutePttGain);
      }
    }
  }

  public getProcessedMicStream(): MediaStream | null {
    return this.processedMicStream;
  }

  public stopMicrophone(): void {
    this.micStartGen += 1;
    this.clearPttReleaseTimer();
    this.clearMicMuteRecoveryTimer();

    if (this.rawMicStream) {
      for (const track of this.rawMicStream.getTracks()) {
        track.onended = null;
        track.onmute = null;
        track.onunmute = null;
        track.stop();
      }
      this.rawMicStream = null;
    }

    if (this.processedMicStream) {
      for (const track of this.processedMicStream.getTracks()) {
        track.stop();
      }
      this.processedMicStream = null;
    }

    this.rnnoiseHandle?.dispose();
    this.rnnoiseHandle = null;

    try {
      this.micSource?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.highPassFilter?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.localAnalyser?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.noiseGateGain?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.compressor?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.mutePttGain?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.micDestination?.disconnect();
    } catch {
      // ignore
    }

    this.micSource = null;
    this.highPassFilter = null;
    this.localAnalyser = null;
    this.noiseGateGain = null;
    this.compressor = null;
    this.mutePttGain = null;
    this.micDestination = null;
    this.studioDspConnected = null;
    this.localSpeaking = false;
    this.lastEmittedMicLevelDb = -100;
    this.resetLeakDetector();
    this.resetAudioHealthWindow(0);
    this.lastWindowMicPeakDb = -100;
    this.lastWindowLocalUnderruns = 0;
    this.lastWindowLoopbackLeakDetected = false;
    this.lastWindowLoopbackLeakCorr = 0;

    if (this.remoteVoices.size === 0) {
      this.stopVadLoop();
    }
    this.emitSpeakingIfChanged();
  }

  public updateSettings(settings: AudioSettings): void {
    const prevOutputDeviceId = this.settings?.outputDeviceId;
    const prevNoiseSuppression = this.settings?.noiseSuppression;
    this.settings = settings;
    this.ensureDeviceChangeListener();

    // Переключение RNNoise AI на лету без разрыва звонка и перезапуска трека
    this.rnnoiseHandle?.setEnabled(settings.noiseSuppression);

    // При активном RNNoise держим встроенный браузерный NS выключенным;
    // без RNNoise синхронизируем браузерный NS с настройкой пользователя.
    if (prevNoiseSuppression !== settings.noiseSuppression) {
      const rawTrack = this.rawMicStream?.getAudioTracks()[0];
      if (rawTrack && typeof rawTrack.applyConstraints === "function") {
        const browserNs = this.rnnoiseHandle
          ? false
          : settings.noiseSuppression;
        void rawTrack.applyConstraints({ noiseSuppression: browserNs }).catch(() => {
          // Игнорируем ограничения аудиодрайвера
        });
      }
    }

    this.applyStudioDspRouting(Boolean(settings.noiseGateEnabled));
    this.applyTransmissionGate();

    // Audit 4.5: вызываем setOutputDevice только при реальном изменении outputDeviceId
    if (
      prevOutputDeviceId !== undefined &&
      prevOutputDeviceId !== settings.outputDeviceId
    ) {
      void this.setOutputDevice(settings.outputDeviceId);
    }
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    this.applyTransmissionGate();
  }

  public setDeafened(deafened: boolean): void {
    this.deafened = deafened;
    if (this.masterOutputGain && this.ctx) {
      this.masterOutputGain.gain.setTargetAtTime(
        deafened ? 0 : 1,
        this.ctx.currentTime,
        0.015
      );
    }
    if (this.boostOutputAudioEl) {
      this.boostOutputAudioEl.muted = deafened;
    }
    for (const chain of this.remoteVoices.values()) {
      this.applyRemoteVoiceRouting(chain);
    }
    for (const chain of this.remoteStreamAudios.values()) {
      this.applyRemoteStreamAudioRouting(chain);
    }
    this.applyTransmissionGate();
  }

  public setPttActive(active: boolean): void {
    this.clearPttReleaseTimer();

    if (active) {
      this.pttActive = true;
      this.applyTransmissionGate();
      return;
    }

    const delay = this.settings?.pttReleaseDelayMs ?? 160;
    if (delay <= 0) {
      this.pttActive = false;
      this.applyTransmissionGate();
    } else {
      this.pttReleaseTimer = window.setTimeout(() => {
        this.pttReleaseTimer = null;
        this.pttActive = false;
        this.applyTransmissionGate();
      }, delay);
    }
  }

  public isTransmitting(): boolean {
    if (this.muted || this.deafened) return false;
    if (this.settings?.pttEnabled) {
      return this.pttActive;
    }
    return true;
  }

  /**
   * Подключает голосовой поток удалённого друга к DOM-элементу <audio autoPlay playsInline>
   * + выделенному AnalyserNode, привязанному к конкретному track.id (с авто-пересозданием
   * при повторном ontrack, ICE restart или смене треков потока).
   */
  public async attachRemoteVoice(
    peerId: string,
    stream: MediaStream,
    receiver?: RTCRtpReceiver
  ): Promise<void> {
    this.installAutoplayUnlockHooks();
    const key = normalizePeerKey(peerId);
    const liveTrack =
      stream.getAudioTracks().find((t) => t.readyState === "live") ??
      stream.getAudioTracks()[0] ??
      null;
    const nextTrackId = liveTrack?.id ?? "";

    const existing = this.remoteVoices.get(key);
    if (
      existing &&
      existing.trackId === nextTrackId &&
      nextTrackId.length > 0 &&
      existing.stream.id === stream.id &&
      existing.analyser
    ) {
      if (receiver) {
        existing.receiver = receiver;
      }
      await this.resumeContextIfNeeded();
      return;
    }

    this.detachRemoteVoice(key);
    const attachGen = (this.remoteVoiceGen.get(key) ?? 0) + 1;
    this.remoteVoiceGen.set(key, attachGen);

    // 1. Выделенный DOM-элемент <audio autoPlay playsInline> (гарантирует активный декодер WebRTC в Chromium/WebView2)
    const audioEl = document.createElement("audio");
    audioEl.autoplay = true;
    audioEl.setAttribute("autoplay", "");
    audioEl.setAttribute("playsinline", "");
    audioEl.dataset.peerId = peerId;
    audioEl.srcObject = stream;

    const mountRoot = this.ensureAudioMountRoot();
    mountRoot?.appendChild(audioEl);

    await this.applyElementSink(audioEl, this.settings?.outputDeviceId);
    if (this.remoteVoiceGen.get(key) !== attachGen) {
      audioEl.pause();
      audioEl.srcObject = null;
      audioEl.remove();
      return;
    }

    // 2. Web Audio ветка: принудительно вызываем resume() ДО создания MediaStreamAudioSourceNode и AnalyserNode
    let source: MediaStreamAudioSourceNode | null = null;
    let gain: GainNode | null = null;
    let analyser: AnalyserNode | null = null;
    let vadSinkGain: GainNode | null = null;
    try {
      const ctx = await this.ensureContext(this.settings?.outputDeviceId);
      if (this.remoteVoiceGen.get(key) !== attachGen) {
        audioEl.pause();
        audioEl.srcObject = null;
        audioEl.remove();
        return;
      }
      if (ctx.state !== "running") {
        await ctx.resume().catch((err) => {
          if (!(err instanceof DOMException && err.name === "NotAllowedError")) {
            blackBox.logUiActionError("audio_engine_remote_ctx_resume", err);
          }
        });
      }
      if (this.remoteVoiceGen.get(key) !== attachGen) {
        audioEl.pause();
        audioEl.srcObject = null;
        audioEl.remove();
        return;
      }
      if (this.masterOutputGain && ctx.state !== "closed") {
        const trackStream = liveTrack ? new MediaStream([liveTrack]) : stream;
        source = ctx.createMediaStreamSource(trackStream);

        gain = ctx.createGain();
        gain.gain.value = 0;

        analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.4;

        // Подключаем AnalyserNode в активный граф к destination через бесшумный sink,
        // чтобы WebView2/Chromium никогда не оптимизировал вычитывание буфера анализатора в нули
        vadSinkGain = ctx.createGain();
        vadSinkGain.gain.value = 0.00001;

        source.connect(analyser);
        analyser.connect(vadSinkGain);
        vadSinkGain.connect(ctx.destination);

        source.connect(gain);
        gain.connect(this.masterOutputGain);
      }
    } catch (err) {
      blackBox.logError(
        "REMOTE_VAD_ATTACH_ERROR",
        err instanceof Error ? err.message : String(err),
        { peerId }
      );
    }

    if (this.remoteVoiceGen.get(key) !== attachGen) {
      try {
        source?.disconnect();
        gain?.disconnect();
        analyser?.disconnect();
        vadSinkGain?.disconnect();
      } catch {
        // ignore
      }
      audioEl.pause();
      audioEl.srcObject = null;
      audioEl.remove();
      return;
    }

    const onStreamTracksChanged = () => {
      const currentChain = this.remoteVoices.get(key);
      if (!currentChain || currentChain.stream !== stream) return;
      const latestTrack =
        stream.getAudioTracks().find((t) => t.readyState === "live") ??
        stream.getAudioTracks()[0] ??
        null;
      if (latestTrack && latestTrack.id !== currentChain.trackId) {
        void this.attachRemoteVoice(peerId, stream, currentChain.receiver);
      }
    };
    stream.addEventListener("addtrack", onStreamTracksChanged);
    stream.addEventListener("removetrack", onStreamTracksChanged);

    const chain: RemoteAudioNodeChain = {
      peerId: key,
      displayPeerId: peerId,
      trackId: nextTrackId,
      stream,
      receiver,
      audioEl,
      source,
      gain,
      analyser,
      vadSinkGain,
      buffer: new Float32Array(256),
      speaking: false,
      lastVoiceAt: 0,
      lastRtpTimestamp: -1,
      lastRtpUpdatedAt: 0,
      playbackBlocked: false,
      onStreamTracksChanged,
    };

    this.remoteVoices.set(key, chain);
    this.applyRemoteVoiceRouting(chain);

    try {
      await audioEl.play();
      chain.playbackBlocked = false;
    } catch (err) {
      chain.playbackBlocked = true;
      blackBox.logVoice(
        "WARN",
        `Remote audio play blocked for ${peerId} (will auto-retry): ${formatDiagnosticError(err)}`
      );
    }

    this.startVadLoop();
  }

  public hasRemoteVoiceChain(peerId: string): boolean {
    return this.remoteVoices.has(normalizePeerKey(peerId));
  }

  /**
   * После успешного ICE Restart / смены сети проверяет живой AnalyserNode подсветки речи
   * и гарантированно восстанавливает воспроизведение входящего <audio> элемента собеседника.
   */
  public async verifyRemoteVoicePlayback(peerId: string): Promise<void> {
    await this.resumeContextIfNeeded();
    const key = normalizePeerKey(peerId);
    const chain = this.remoteVoices.get(key);
    if (chain) {
      const liveTrack =
        chain.stream.getAudioTracks().find((t) => t.readyState === "live") ??
        chain.stream.getAudioTracks()[0] ??
        null;
      const trackChanged =
        liveTrack !== null &&
        liveTrack.id.length > 0 &&
        liveTrack.id !== chain.trackId;
      const analyserMissing = !chain.analyser || !chain.source;

      if (trackChanged || analyserMissing) {
        await this.attachRemoteVoice(
          chain.displayPeerId,
          chain.stream,
          chain.receiver
        );
      } else {
        this.applyRemoteVoiceRouting(chain);
        if (chain.audioEl.paused || chain.playbackBlocked) {
          try {
            await chain.audioEl.play();
            chain.playbackBlocked = false;
          } catch (err) {
            chain.playbackBlocked = true;
            blackBox.logVoice(
              "WARN",
              `Remote voice play recovery warning (${peerId}): ${formatDiagnosticError(err)}`
            );
          }
        }
        this.startVadLoop();
      }
    }

    const streamChain = this.remoteStreamAudios.get(key);
    if (
      streamChain &&
      (streamChain.audioEl.paused || streamChain.playbackBlocked)
    ) {
      try {
        await streamChain.audioEl.play();
        streamChain.playbackBlocked = false;
      } catch {
        streamChain.playbackBlocked = true;
      }
    }
  }

  public detachRemoteVoice(peerId: string): void {
    const key = normalizePeerKey(peerId);
    this.remoteVoiceGen.set(key, (this.remoteVoiceGen.get(key) ?? 0) + 1);
    const chain = this.remoteVoices.get(key);
    if (!chain) return;

    if (chain.onStreamTracksChanged) {
      chain.stream.removeEventListener("addtrack", chain.onStreamTracksChanged);
      chain.stream.removeEventListener(
        "removetrack",
        chain.onStreamTracksChanged
      );
      chain.onStreamTracksChanged = null;
    }

    try {
      chain.source?.disconnect();
    } catch {
      // Уже отключено
    }
    try {
      chain.gain?.disconnect();
    } catch {
      // Уже отключено
    }
    try {
      chain.analyser?.disconnect();
    } catch {
      // Уже отключено
    }
    try {
      chain.vadSinkGain?.disconnect();
    } catch {
      // Уже отключено
    }

    chain.audioEl.pause();
    chain.audioEl.srcObject = null;
    chain.audioEl.remove();

    this.remoteVoices.delete(key);
    this.emitSpeakingIfChanged();

    if (this.remoteVoices.size === 0 && !this.localAnalyser) {
      this.stopVadLoop();
    }
  }

  public setPeerVolume(peerId: string, volumePercent: number): void {
    const key = normalizePeerKey(peerId);
    const clamped = Math.max(0, Math.min(200, Math.round(volumePercent)));
    this.peerVolumes.set(key, clamped);

    const chain = this.remoteVoices.get(key);
    if (chain) {
      this.applyRemoteVoiceRouting(chain);
    }
    void this.resumeContextIfNeeded();
  }

  public hydratePeerVolumes(volumes: Record<string, number>): void {
    for (const [peerId, vol] of Object.entries(volumes)) {
      const key = normalizePeerKey(peerId);
      const clamped = Math.max(0, Math.min(200, Math.round(vol)));
      this.peerVolumes.set(key, clamped);
      const chain = this.remoteVoices.get(key);
      if (chain) {
        this.applyRemoteVoiceRouting(chain);
      }
    }
  }

  public async attachRemoteStreamAudio(
    peerId: string,
    stream: MediaStream
  ): Promise<void> {
    this.installAutoplayUnlockHooks();
    const key = normalizePeerKey(peerId);
    this.detachRemoteStreamAudio(key);
    const attachGen = (this.remoteStreamAudioGen.get(key) ?? 0) + 1;
    this.remoteStreamAudioGen.set(key, attachGen);

    const audioEl = document.createElement("audio");
    audioEl.autoplay = true;
    audioEl.setAttribute("autoplay", "");
    audioEl.setAttribute("playsinline", "");
    audioEl.dataset.peerStreamId = peerId;
    audioEl.srcObject = stream;

    const mountRoot = this.ensureAudioMountRoot();
    mountRoot?.appendChild(audioEl);

    await this.applyElementSink(audioEl, this.settings?.outputDeviceId);
    if (this.remoteStreamAudioGen.get(key) !== attachGen) {
      audioEl.pause();
      audioEl.srcObject = null;
      audioEl.remove();
      return;
    }

    let source: MediaStreamAudioSourceNode | null = null;
    let gain: GainNode | null = null;
    try {
      const ctx = await this.ensureContext(this.settings?.outputDeviceId);
      if (this.remoteStreamAudioGen.get(key) !== attachGen) {
        audioEl.pause();
        audioEl.srcObject = null;
        audioEl.remove();
        return;
      }
      if (this.masterOutputGain && ctx.state !== "closed") {
        source = ctx.createMediaStreamSource(stream);
        gain = ctx.createGain();
        gain.gain.value = 0;
        source.connect(gain);
        gain.connect(this.masterOutputGain);
      }
    } catch (err) {
      blackBox.logVoice(
        "WARN",
        `Stream AudioContext fallback to direct <audio> (${peerId}): ${formatDiagnosticError(err)}`
      );
    }

    if (this.remoteStreamAudioGen.get(key) !== attachGen) {
      try {
        source?.disconnect();
        gain?.disconnect();
      } catch {
        // ignore
      }
      audioEl.pause();
      audioEl.srcObject = null;
      audioEl.remove();
      return;
    }

    const chain: RemoteStreamAudioChain = {
      peerId: key,
      displayPeerId: peerId,
      stream,
      audioEl,
      source,
      gain,
      playbackBlocked: false,
    };

    this.remoteStreamAudios.set(key, chain);
    this.applyRemoteStreamAudioRouting(chain);

    try {
      await audioEl.play();
      chain.playbackBlocked = false;
    } catch {
      chain.playbackBlocked = true;
    }
  }

  public detachRemoteStreamAudio(peerId: string): void {
    const key = normalizePeerKey(peerId);
    this.remoteStreamAudioGen.set(
      key,
      (this.remoteStreamAudioGen.get(key) ?? 0) + 1
    );
    const chain = this.remoteStreamAudios.get(key);
    if (!chain) return;

    try {
      chain.source?.disconnect();
      chain.gain?.disconnect();
    } catch {
      // Уже отключено
    }
    chain.audioEl.pause();
    chain.audioEl.srcObject = null;
    chain.audioEl.remove();
    this.remoteStreamAudios.delete(key);
  }

  public setStreamVolume(volumePercent: number): void {
    const clamped = Math.max(0, Math.min(200, Math.round(volumePercent)));
    this.streamVolume = clamped;

    for (const chain of this.remoteStreamAudios.values()) {
      this.applyRemoteStreamAudioRouting(chain);
    }
    void this.resumeContextIfNeeded();
  }

  private async applyOutputDeviceToAllSinks(
    resolvedId: string,
    includeExternalSinks: boolean
  ): Promise<void> {
    const target = !resolvedId || resolvedId === "default" ? "" : resolvedId;
    if (this.ctx && typeof this.ctx.setSinkId === "function") {
      try {
        await this.ctx.setSinkId(target);
      } catch (err) {
        blackBox.logVoice(
          "WARN",
          `AudioContext.setSinkId unsupported: ${formatDiagnosticError(err)}`
        );
      }
    }
    if (this.boostOutputAudioEl) {
      await this.applyElementSink(this.boostOutputAudioEl, resolvedId);
    }
    for (const chain of this.remoteVoices.values()) {
      await this.applyElementSink(chain.audioEl, resolvedId);
    }
    for (const chain of this.remoteStreamAudios.values()) {
      await this.applyElementSink(chain.audioEl, resolvedId);
    }
    if (includeExternalSinks) {
      soundFX.setOutputDevice(resolvedId || "default");
      await syncSystemAudioContextAfterDeviceChange(target);
    }
  }

  public async setOutputDevice(deviceId: string): Promise<void> {
    const hasActiveInternalSinks =
      Boolean(this.ctx) ||
      Boolean(this.boostOutputAudioEl) ||
      this.remoteVoices.size > 0 ||
      this.remoteStreamAudios.size > 0;

    let resolvedId = deviceId;
    if (
      hasActiveInternalSinks &&
      resolvedId &&
      resolvedId !== "default" &&
      typeof navigator !== "undefined" &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.enumerateDevices === "function"
    ) {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const outputs = devices.filter((d) => d.kind === "audiooutput");
        if (outputs.some((d) => d.deviceId.length > 0)) {
          const match = resolveAudioDeviceMatch(
            resolvedId,
            this.settings?.outputDeviceMeta,
            outputs
          );
          resolvedId = match.device ? match.device.deviceId : "default";
        }
      } catch {
        // Игнорируем сбой enumerateDevices
      }
    }

    await this.applyOutputDeviceToAllSinks(resolvedId, false);
    const target = !resolvedId || resolvedId === "default" ? "" : resolvedId;
    await syncSystemAudioContextAfterDeviceChange(target);
  }

  public detachAllRemotes(): void {
    for (const peerId of Array.from(this.remoteVoices.keys())) {
      this.detachRemoteVoice(peerId);
    }
    for (const key of Array.from(this.remoteVoiceGen.keys())) {
      this.remoteVoiceGen.set(key, (this.remoteVoiceGen.get(key) ?? 0) + 1);
    }
    for (const peerId of Array.from(this.remoteStreamAudios.keys())) {
      this.detachRemoteStreamAudio(peerId);
    }
    for (const key of Array.from(this.remoteStreamAudioGen.keys())) {
      this.remoteStreamAudioGen.set(
        key,
        (this.remoteStreamAudioGen.get(key) ?? 0) + 1
      );
    }
  }

  /**
   * Освобождает WASAPI AudioContext и аудиопоток после завершения звонка,
   * чтобы WebView2 не удерживал лишнюю RAM и потоки WebAudio в простое.
   */
  public async releaseContextIfIdle(): Promise<void> {
    if (
      this.callWatchdogActive ||
      this.rawMicStream ||
      this.processedMicStream ||
      this.remoteVoices.size > 0 ||
      this.remoteStreamAudios.size > 0
    ) {
      return;
    }
    this.stopVadLoop();
    this.stopSilentKeepalive();
    if (this.masterOutputGain) {
      try {
        this.masterOutputGain.disconnect();
      } catch {
        // ignore
      }
      this.masterOutputGain = null;
    }
    if (this.outputLimiter) {
      try {
        this.outputLimiter.disconnect();
      } catch {
        // ignore
      }
      this.outputLimiter = null;
    }
    if (this.boostOutputDest) {
      try {
        for (const track of this.boostOutputDest.stream.getTracks()) {
          track.stop();
        }
        this.boostOutputDest.disconnect();
      } catch {
        // ignore
      }
      this.boostOutputDest = null;
    }
    if (this.boostOutputAudioEl) {
      this.boostOutputAudioEl.pause();
      this.boostOutputAudioEl.srcObject = null;
      this.boostOutputAudioEl.remove();
      this.boostOutputAudioEl = null;
      this.boostOutputPlaybackBlocked = false;
    }
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx && ctx.state !== "closed") {
      try {
        await ctx.close();
      } catch (err) {
        blackBox.logVoice(
          "WARN",
          `AudioContext.close warning: ${formatDiagnosticError(err)}`
        );
      }
    }
  }

  public async dispose(): Promise<void> {
    this.uninstallAutoplayUnlockHooks();
    this.stopCallAudioWatchdog();
    this.removeDeviceChangeListener();
    this.stopMicrophone();
    this.detachAllRemotes();
    this.stopVadLoop();
    await this.releaseContextIfIdle();
  }

  private applyTransmissionGate(): void {
    if (!this.mutePttGain || !this.ctx) return;
    const allow = this.isTransmitting();
    this.mutePttGain.gain.setTargetAtTime(
      allow ? 1 : 0,
      this.ctx.currentTime,
      0.012
    );
    if (!allow && this.localSpeaking) {
      this.localSpeaking = false;
      this.emitSpeakingIfChanged();
    }
  }

  private startVadLoop(): void {
    if (this.vadTicker !== null) return;
    this.vadTicker = startBackgroundInterval(
      () => this.tickVad(),
      VAD_INTERVAL_MS
    );
  }

  private stopVadLoop(): void {
    if (this.vadTicker !== null) {
      this.vadTicker.stop();
      this.vadTicker = null;
    }
  }

  private readRemoteRtpLevel(chain: RemoteAudioNodeChain, now: number): number {
    const receiver = chain.receiver;
    if (!receiver || typeof receiver.getSynchronizationSources !== "function") {
      return 0;
    }
    try {
      const sources = receiver.getSynchronizationSources();
      let maxLevel = 0;
      for (const ssrc of sources) {
        if (typeof ssrc.audioLevel !== "number") continue;
        if (ssrc.rtpTimestamp !== chain.lastRtpTimestamp) {
          chain.lastRtpTimestamp = ssrc.rtpTimestamp;
          chain.lastRtpUpdatedAt = now;
        }
        if (now - chain.lastRtpUpdatedAt <= RTP_AUDIO_FRESH_MS) {
          if (ssrc.audioLevel > maxLevel) {
            maxLevel = ssrc.audioLevel;
          }
        }
      }
      return maxLevel;
    } catch {
      return 0;
    }
  }

  private tickVad(): void {
    const now = performance.now();
    this.rotateAudioHealthWindowIfNeeded(now);

    // 1. Локальный микрофон: Плавный Noise Gate (hold 400 мс, release 260 мс, мягкий floor) + VAD + пик/утечка loopback
    if (this.localAnalyser && this.ctx) {
      this.localAnalyser.getFloatTimeDomainData(this.localVadBuffer);
      const { rms, peak } = computeRmsAndPeak(this.localVadBuffer);
      const db = rmsToDb(rms);
      const peakDb = rmsToDb(peak);

      if (peakDb > this.currentWindowMicPeakDb) {
        this.currentWindowMicPeakDb = peakDb;
      }

      const loopback = getSystemLoopbackAudioLevel();
      if (loopback.active && now - loopback.updatedAtMs <= 300) {
        const clampedMicDb = db < -80 ? -80 : db > 0 ? 0 : db;
        const clampedLbDb =
          loopback.rmsDb < -80 ? -80 : loopback.rmsDb > 0 ? 0 : loopback.rmsDb;
        this.leakMicDbRing[this.leakRingHead] = clampedMicDb;
        this.leakLoopbackDbRing[this.leakRingHead] = clampedLbDb;
        this.leakRingHead = (this.leakRingHead + 1) % LEAK_RING_CAPACITY;
        if (this.leakRingCount < LEAK_RING_CAPACITY) {
          this.leakRingCount += 1;
        }

        if (
          this.leakRingCount >= LEAK_MIN_SAMPLES &&
          now - this.lastLeakEvalAt >= LEAK_EVAL_INTERVAL_MS
        ) {
          this.lastLeakEvalAt = now;
          const res = computeLoopbackLeakCorrelation(
            this.leakMicDbRing,
            this.leakLoopbackDbRing,
            this.leakRingHead,
            this.leakRingCount
          );
          if (res.corr >= LEAK_CORR_THRESHOLD) {
            this.leakConsecutiveHits += 1;
            if (res.corr > this.currentWindowLoopbackLeakCorr) {
              this.currentWindowLoopbackLeakCorr = res.corr;
            }
            if (this.leakConsecutiveHits >= 2) {
              this.currentWindowLoopbackLeakDetected = true;
              if (now - this.lastLeakWarnLoggedAt >= LEAK_WARN_THROTTLE_MS) {
                this.lastLeakWarnLoggedAt = now;
                blackBox.logVoice(
                  "WARN",
                  `Audio loopback leak detected: mic_peak_db=${res.peakMicDb.toFixed(1)} loopback_peak_db=${res.peakLoopbackDb.toFixed(1)} corr=${res.corr.toFixed(2)} loopback_leak_detected=true`
                );
              }
            }
          } else if (this.leakConsecutiveHits > 0) {
            this.leakConsecutiveHits -= 1;
          }
        }
      } else if (this.leakRingCount > 0 || this.leakConsecutiveHits > 0) {
        this.resetLeakDetector();
      }

      if (
        this.micLevelListeners.size > 0 &&
        now - this.lastMicLevelEmittedAt >= MIC_LEVEL_EMIT_INTERVAL_MS
      ) {
        const roundedDb = Math.round(db);
        if (roundedDb !== this.lastEmittedMicLevelDb) {
          this.lastMicLevelEmittedAt = now;
          this.lastEmittedMicLevelDb = roundedDb;
          for (const listener of this.micLevelListeners) {
            listener(roundedDb);
          }
        }
      }

      const gateThreshold = this.settings?.noiseGateThresholdDb ?? -58;
      const useGate =
        Boolean(this.settings?.noiseGateEnabled) && !this.settings?.pttEnabled;
      const floorGain = this.settings?.noiseSuppression
        ? VOICE_DSP_CONFIG.noiseGateFloorWithRnnoise
        : VOICE_DSP_CONFIG.noiseGateFloorDirect;
      const holdMs = VOICE_DSP_CONFIG.noiseGateHoldMs;

      if (useGate && this.noiseGateGain) {
        const effectiveThreshold = this.gateOpen
          ? gateThreshold - VOICE_DSP_CONFIG.noiseGateHysteresisDb
          : gateThreshold;

        if (db >= effectiveThreshold) {
          this.gateHoldUntil = now + holdMs;
          if (!this.gateOpen) {
            this.gateOpen = true;
            this.noiseGateGain.gain.cancelScheduledValues(this.ctx.currentTime);
            this.noiseGateGain.gain.setTargetAtTime(
              1,
              this.ctx.currentTime,
              0.006
            );
          }
        } else if (this.gateOpen && now > this.gateHoldUntil) {
          this.gateOpen = false;
          this.noiseGateGain.gain.cancelScheduledValues(this.ctx.currentTime);
          this.noiseGateGain.gain.setValueAtTime(
            this.noiseGateGain.gain.value,
            this.ctx.currentTime
          );
          this.noiseGateGain.gain.linearRampToValueAtTime(
            floorGain,
            this.ctx.currentTime + VOICE_DSP_CONFIG.noiseGateReleaseSec
          );
        }
      }

      if (this.isTransmitting()) {
        const localSpeechActive =
          rms >= LOCAL_VAD_RMS_THRESHOLD || db >= gateThreshold + 1;
        if (localSpeechActive) {
          this.localLastVoiceAt = now;
          this.localSpeaking = true;
        } else if (now - this.localLastVoiceAt > REMOTE_VAD_HANG_MS) {
          this.localSpeaking = false;
        }
      } else {
        this.localSpeaking = false;
      }
    }

    // 2. Удалённые друзья: AnalyserNode RMS + RTP synchronizationSources fusion (порог >= 0.012, hold 250 мс)
    for (const chain of this.remoteVoices.values()) {
      let analyserRms = 0;
      if (chain.analyser) {
        chain.analyser.getFloatTimeDomainData(chain.buffer);
        analyserRms = computeRms(chain.buffer);
      }
      const rtpLevel = this.readRemoteRtpLevel(chain, now);
      const effectiveLevel = Math.max(analyserRms, rtpLevel);

      if (effectiveLevel >= REMOTE_VAD_RMS_THRESHOLD) {
        chain.lastVoiceAt = now;
        chain.speaking = true;
      } else if (now - chain.lastVoiceAt > REMOTE_VAD_HANG_MS) {
        chain.speaking = false;
      }
    }

    this.emitSpeakingIfChanged();
  }

  private emitSpeakingIfChanged(): void {
    const map: Record<string, boolean> = {
      __self__: this.localSpeaking,
    };
    for (const [peerId, chain] of this.remoteVoices.entries()) {
      map[peerId] = chain.speaking;
    }

    const signature = Object.entries(map)
      .filter(([, active]) => active)
      .map(([id]) => id)
      .sort()
      .join("|");

    if (signature === this.lastEmittedSpeakingSignature) return;
    this.lastEmittedSpeakingSignature = signature;

    for (const listener of this.speakingListeners) {
      listener(map);
    }
  }

  private clearPttReleaseTimer(): void {
    if (this.pttReleaseTimer !== null) {
      window.clearTimeout(this.pttReleaseTimer);
      this.pttReleaseTimer = null;
    }
  }
}

export const audioEngine = new AudioEngine();
