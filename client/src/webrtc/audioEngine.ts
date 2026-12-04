import { blackBox } from "../features/diagnostics/blackBox";
import {
  createRnnoiseSuppressor,
  type RnnoiseSuppressorHandle,
} from "../features/voice/noiseSuppressor";
import type { AudioSettings } from "../types/app";
import {
  startBackgroundInterval,
  type BackgroundTicker,
} from "../utils/backgroundTimer";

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

export const VOICE_DSP_CONFIG = {
  noiseGateHoldMs: 400, // Плавное удержание 400 мс — не обрезает начало/конец фраз
  noiseGateReleaseSec: 0.26, // Мягкий Release 260 мс без резкого хлопка
  noiseGateHysteresisDb: 4, // Гистерезис 4 dB для стабильного удержания тихой речи
  noiseGateFloorWithRnnoise: 0.08, // Мягкое ослабление (-22 dB) вместо глушения в ноль при активном RNNoise AI
  noiseGateFloorDirect: 0.04, // Ослабление (-28 dB) без RNNoise AI
} as const;

const VAD_INTERVAL_MS = 50; // 20 Гц — быстрая плавная подсветка речи при околонулевой нагрузке CPU
const REMOTE_VAD_RMS_THRESHOLD = 0.011; // Чувствительный порог RMS для тихих микрофонов
const LOCAL_VAD_RMS_THRESHOLD = 0.008; // Мягкий порог для тихой локальной речи
const REMOTE_VAD_HANG_MS = 280; // Задержка удержания 280 мс без мерцания между словами
const ANTISLEEP_CHECK_INTERVAL_MS = 1_000;
const MIC_RECOVERY_COOLDOWN_MS = 2_000;
const MIC_RECOVERY_BACKOFF_DELAYS_MS = [400, 1_000, 2_000] as const;
const RTP_AUDIO_FRESH_MS = 350;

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

export function rmsToDb(rms: number): number {
  if (rms < 1e-6) return -100;
  return 20 * Math.log10(rms);
}

/**
 * Студийный движок звука Andromeda на Web Audio API:
 * - Единый DSP-тракт: High-Pass 80 Hz -> RNNoise AI (AudioWorklet WASM) -> Плавный Noise Gate (hold 180ms / release 120ms) -> Мягкий компрессор (-24 dB, ratio 3)
 * - Полный отказ от браузерного WebRTC NS (в getUserMedia всегда noiseSuppression: false)
 * - Анти-сон AudioContext + авто-восстановление микрофона в полноэкранных играх
 * - Индивидуальная громкость 0%–200% для каждого друга и 0%–200% для звука стрима
 * - Надёжный VAD для локального и всех удалённых участников (AnalyserNode + RTP audioLevel fusion)
 */
export class AudioEngine {
  private ctx: SinkableAudioContext | null = null;
  private masterOutputGain: GainNode | null = null;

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
  private localVadBuffer: Float32Array<ArrayBuffer> = new Float32Array(256);

  // Удаленные потоки
  private remoteVoices = new Map<string, RemoteAudioNodeChain>();
  private remoteStreamAudios = new Map<string, RemoteStreamAudioChain>();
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
  private vadTimer: number | null = null;

  private speakingListeners = new Set<SpeakingListener>();
  private micLevelListeners = new Set<MicLevelListener>();
  private lastEmittedSpeakingSignature = "";
  private audioMountRoot: HTMLDivElement | null = null;
  private unlockHooksInstalled = false;

  private readonly handleDeviceChange = () => {
    if (!this.callWatchdogActive) return;
    const rawTrack = this.rawMicStream?.getAudioTracks()[0];
    blackBox.logVoice(
      "WARN",
      `Windows audio devicechange detected (micTrack=${rawTrack ? `${rawTrack.label || "unnamed"}:${rawTrack.readyState}${rawTrack.muted ? ":muted" : ""}` : "none"}, output=${this.settings?.outputDeviceId || "default"})`
    );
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
    void this.resumeContextIfNeeded();
  };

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

  private installAutoplayUnlockHooks(): void {
    if (this.unlockHooksInstalled || typeof window === "undefined") return;
    this.unlockHooksInstalled = true;

    const handleUserGesture = () => {
      if (
        !this.callWatchdogActive &&
        this.remoteVoices.size === 0 &&
        this.remoteStreamAudios.size === 0
      ) {
        return;
      }
      const needsUnlock =
        this.ctx?.state !== "running" ||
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

    window.addEventListener("pointerdown", handleUserGesture, {
      capture: true,
      passive: true,
    });
    window.addEventListener("keydown", handleUserGesture, {
      capture: true,
      passive: true,
    });
    window.addEventListener("focus", this.handleFocusResume);
    document.addEventListener("visibilitychange", this.handleFocusResume);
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
      console.warn("[AudioEngine] setSinkId unsupported on output device:", err);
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

    if (!this.ctx || this.ctx.state === "closed") {
      const ctx = new AudioContext({
        latencyHint: "interactive",
      }) as SinkableAudioContext;

      const master = ctx.createGain();
      master.gain.value = this.deafened ? 0 : 1;
      master.connect(ctx.destination);

      this.ctx = ctx;
      this.masterOutputGain = master;
    }

    if (this.ctx.state !== "running") {
      try {
        await this.ctx.resume();
      } catch (err) {
        console.warn("[AudioEngine] AudioContext.resume deferred:", err);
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
      console.warn("[AudioEngine] Failed to start anti-sleep oscillator:", err);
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
   * High-Pass 80 Hz -> RNNoise AI (AudioWorklet WASM) -> Плавный Noise Gate (180/120 мс) -> Компрессор (-24 dB, ratio 3).
   * Браузерный WebRTC NS полностью отключён (noiseSuppression: false всегда).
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

    // Перед вызовом getUserMedia сверяем сохранённый inputDeviceId со свежим enumerateDevices():
    // при отключении/переключении виртуальных устройств (например, Steam Streaming) откатываемся
    // на системное устройство по умолчанию (deviceId: undefined) с сохранением noiseSuppression: false.
    let resolvedInputDeviceId: string | undefined =
      settings.inputDeviceId && settings.inputDeviceId !== "default"
        ? settings.inputDeviceId
        : undefined;

    if (
      resolvedInputDeviceId &&
      typeof navigator !== "undefined" &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.enumerateDevices === "function"
    ) {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const audioInputs = devices.filter((d) => d.kind === "audioinput");
        const hasPopulatedIds = audioInputs.some((d) => d.deviceId.length > 0);
        const devicePresent = audioInputs.some(
          (d) => d.deviceId === resolvedInputDeviceId
        );
        if (hasPopulatedIds && !devicePresent) {
          blackBox.logVoice(
            "WARN",
            `Saved inputDeviceId="${resolvedInputDeviceId}" is missing in enumerateDevices (${audioInputs.length} inputs) — falling back to default device (noiseSuppression=false)`
          );
          resolvedInputDeviceId = undefined;
        }
      } catch (enumErr) {
        console.warn("[AudioEngine] enumerateDevices warning:", enumErr);
      }
    }

    // Всегда отключаем встроенный браузерный WebRTC NS — шумоподавление выполняет только RNNoise AI.
    const buildAudioConstraints = (
      deviceId: string | undefined
    ): MediaTrackConstraints => ({
      echoCancellation: settings.echoCancellation,
      noiseSuppression: false,
      autoGainControl: settings.autoGainControl,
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
          `getUserMedia failed for inputDeviceId="${resolvedInputDeviceId}" (${err instanceof Error ? err.message : String(err)}) — retrying with system default device (noiseSuppression=false)`
        );
        try {
          rawStream = await navigator.mediaDevices.getUserMedia({
            audio: buildAudioConstraints(undefined),
            video: false,
          });
          resolvedInputDeviceId = undefined;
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
    this.micRecoveryAttempt = 0;

    const rawTrack = rawStream.getAudioTracks()[0];
    // Отдаём кадр главному потоку перед инициализацией WASAPI AudioContext и загрузкой WASM RNNoise (0 UI_LAG фризов)
    await yieldAudioInitFrame();
    const ctx = await this.ensureContext(settings.outputDeviceId);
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
    // При отсутствии поддержки AudioWorklet/WASM безопасно пропускаем узел (без фолбэка на WebRTC NS)
    const rnnoiseHandle = await createRnnoiseSuppressor(
      ctx,
      settings.noiseSuppression,
      (msg) => blackBox.logError("RNNOISE_WORKLET_ERROR", msg),
      0
    );
    await yieldAudioInitFrame();

    // Проверяем, не была ли вызвана остановка микрофона, пока грузился AudioWorklet
    if (ctx.state === "closed") {
      rnnoiseHandle?.dispose();
      for (const track of rawStream.getTracks()) {
        track.stop();
      }
      throw new Error("AudioContext closed while initializing microphone");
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

    // Единый тракт: source -> High-Pass 80 Hz -> [RNNoise AI] -> Analyser + Noise Gate -> Compressor -> Mute/PTT -> Destination
    source.connect(highPass);
    if (rnnoiseHandle) {
      highPass.connect(rnnoiseHandle.node);
      rnnoiseHandle.node.connect(analyser);
      rnnoiseHandle.node.connect(gateGain);
    } else {
      highPass.connect(analyser);
      highPass.connect(gateGain);
    }
    gateGain.connect(compressor);
    compressor.connect(muteGain);
    muteGain.connect(destination);

    blackBox.logVoice(
      "INFO",
      `Microphone started: mic="${rawTrack?.label || settings.inputDeviceId || "default"}" | output="${settings.outputDeviceId || "default"}" | rnnoise=${Boolean(rnnoiseHandle) && settings.noiseSuppression ? "active" : settings.noiseSuppression ? "fallback_bypass" : "off"} | aec=${settings.echoCancellation} | agc=${settings.autoGainControl}`
    );

    this.rawMicStream = rawStream;
    this.processedMicStream = destination.stream;
    this.micSource = source;
    this.highPassFilter = highPass;
    this.rnnoiseHandle = rnnoiseHandle;
    this.localAnalyser = analyser;
    this.noiseGateGain = gateGain;
    this.compressor = compressor;
    this.mutePttGain = muteGain;
    this.gateOpen = !settings.noiseGateEnabled;

    if (this.callWatchdogActive) {
      this.startSilentKeepalive(ctx);
    }

    this.applyTransmissionGate();
    this.startVadLoop();

    return destination.stream;
  }

  public getProcessedMicStream(): MediaStream | null {
    return this.processedMicStream;
  }

  public stopMicrophone(): void {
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

    this.rnnoiseHandle?.dispose();
    this.rnnoiseHandle = null;

    this.micSource?.disconnect();
    this.highPassFilter?.disconnect();
    this.localAnalyser?.disconnect();
    this.noiseGateGain?.disconnect();
    this.compressor?.disconnect();
    this.mutePttGain?.disconnect();

    this.micSource = null;
    this.highPassFilter = null;
    this.localAnalyser = null;
    this.noiseGateGain = null;
    this.compressor = null;
    this.mutePttGain = null;
    this.processedMicStream = null;
    this.localSpeaking = false;

    if (this.remoteVoices.size === 0) {
      this.stopVadLoop();
    }
    this.emitSpeakingIfChanged();
  }

  public updateSettings(settings: AudioSettings): void {
    this.settings = settings;
    // Переключение RNNoise AI на лету без разрыва звонка и перезапуска трека
    this.rnnoiseHandle?.setEnabled(settings.noiseSuppression);

    if (this.noiseGateGain && !settings.noiseGateEnabled && this.ctx) {
      this.gateOpen = true;
      this.noiseGateGain.gain.cancelScheduledValues(this.ctx.currentTime);
      this.noiseGateGain.gain.setTargetAtTime(1, this.ctx.currentTime, 0.015);
    }
    this.applyTransmissionGate();
    void this.setOutputDevice(settings.outputDeviceId);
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

    // 2. Web Audio ветка: принудительно вызываем resume() ДО создания MediaStreamAudioSourceNode и AnalyserNode
    let source: MediaStreamAudioSourceNode | null = null;
    let gain: GainNode | null = null;
    let analyser: AnalyserNode | null = null;
    let vadSinkGain: GainNode | null = null;
    try {
      const ctx = await this.ensureContext(this.settings?.outputDeviceId);
      if (ctx.state !== "running") {
        await ctx.resume().catch((err) => {
          if (!(err instanceof DOMException && err.name === "NotAllowedError")) {
            blackBox.logUiActionError("audio_engine_remote_ctx_resume", err);
          }
        });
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
      console.warn(
        `[WebRTC][${peerId}] AudioContext недоступен, используем прямой <audio>:`,
        err
      );
      blackBox.logError(
        "REMOTE_VAD_ATTACH_ERROR",
        err instanceof Error ? err.message : String(err),
        { peerId }
      );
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
      console.warn(
        `[WebRTC][${peerId}] ontrack audio play blocked (will auto-retry):`,
        err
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
            console.warn(
              `[AudioEngine][${peerId}] Remote voice play recovery warning:`,
              err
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

    const audioEl = document.createElement("audio");
    audioEl.autoplay = true;
    audioEl.setAttribute("autoplay", "");
    audioEl.setAttribute("playsinline", "");
    audioEl.dataset.peerStreamId = peerId;
    audioEl.srcObject = stream;

    const mountRoot = this.ensureAudioMountRoot();
    mountRoot?.appendChild(audioEl);

    await this.applyElementSink(audioEl, this.settings?.outputDeviceId);

    let source: MediaStreamAudioSourceNode | null = null;
    let gain: GainNode | null = null;
    try {
      const ctx = await this.ensureContext(this.settings?.outputDeviceId);
      if (this.masterOutputGain && ctx.state !== "closed") {
        source = ctx.createMediaStreamSource(stream);
        gain = ctx.createGain();
        gain.gain.value = 0;
        source.connect(gain);
        gain.connect(this.masterOutputGain);
      }
    } catch (err) {
      console.warn(
        `[WebRTC][${peerId}] Stream AudioContext fallback to direct <audio>:`,
        err
      );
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

  public async setOutputDevice(deviceId: string): Promise<void> {
    const target = !deviceId || deviceId === "default" ? "" : deviceId;
    if (this.ctx && typeof this.ctx.setSinkId === "function") {
      try {
        await this.ctx.setSinkId(target);
      } catch (err) {
        console.warn("[AudioEngine] AudioContext.setSinkId unsupported:", err);
      }
    }
    for (const chain of this.remoteVoices.values()) {
      await this.applyElementSink(chain.audioEl, deviceId);
    }
    for (const chain of this.remoteStreamAudios.values()) {
      await this.applyElementSink(chain.audioEl, deviceId);
    }
  }

  public detachAllRemotes(): void {
    for (const peerId of Array.from(this.remoteVoices.keys())) {
      this.detachRemoteVoice(peerId);
    }
    for (const peerId of Array.from(this.remoteStreamAudios.keys())) {
      this.detachRemoteStreamAudio(peerId);
    }
  }

  public async dispose(): Promise<void> {
    this.stopCallAudioWatchdog();
    this.stopMicrophone();
    this.detachAllRemotes();
    this.stopVadLoop();

    if (this.ctx) {
      try {
        await this.ctx.close();
      } catch (err) {
        console.warn("[AudioEngine] AudioContext.close warning:", err);
      }
      this.ctx = null;
      this.masterOutputGain = null;
    }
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
    if (this.vadTimer !== null) return;
    this.vadTimer = window.setInterval(() => this.tickVad(), VAD_INTERVAL_MS);
  }

  private stopVadLoop(): void {
    if (this.vadTimer !== null) {
      window.clearInterval(this.vadTimer);
      this.vadTimer = null;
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

    // 1. Локальный микрофон: Плавный Noise Gate (hold 400 мс, release 260 мс, мягкий floor) + VAD
    if (this.localAnalyser && this.ctx) {
      this.localAnalyser.getFloatTimeDomainData(this.localVadBuffer);
      const rms = computeRms(this.localVadBuffer);
      const db = rmsToDb(rms);

      for (const listener of this.micLevelListeners) {
        listener(db);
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
