import type { AudioSettings } from "../types/app";

interface SinkableAudioContext extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

interface RemoteAudioNodeChain {
  peerId: string;
  stream: MediaStream;
  pumpAudioEl: HTMLAudioElement;
  source: MediaStreamAudioSourceNode;
  gain: GainNode;
  analyser: AnalyserNode;
  buffer: Float32Array<ArrayBuffer>;
  speaking: boolean;
  lastVoiceAt: number;
}

interface RemoteStreamAudioChain {
  peerId: string;
  stream: MediaStream;
  pumpAudioEl: HTMLAudioElement;
  source: MediaStreamAudioSourceNode;
  gain: GainNode;
}

type SpeakingListener = (speakingMap: Record<string, boolean>) => void;
type MicLevelListener = (levelDb: number) => void;

const VAD_INTERVAL_MS = 35; // ~28 Гц — плавная обводка при околонулевой нагрузке CPU
const REMOTE_VAD_THRESHOLD_DB = -46;
const VAD_HANG_MS = 220;

function normalizePeerKey(peerId: string): string {
  return peerId.trim().toLowerCase();
}

function computeRmsDb(samples: Float32Array): number {
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i] ?? 0;
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, samples.length));
  if (rms < 1e-6) return -100;
  return 20 * Math.log10(rms);
}

/**
 * Студийный движок звука Sparta на Web Audio API:
 * - Захват микрофона с WebRTC NS/AEC/AGC + 80 Гц High-Pass + мягкий Noise Gate + Push-to-Talk
 * - Индивидуальная громкость 0%–200% (GainNode 0.0..2.0) для каждого друга
 * - Отдельная громкость 0%–200% для звука демонстрации экрана (игры)
 * - Точный детектор голосовой активности (VAD) для мягкой зеленой обводки аватаров
 */
export class AudioEngine {
  private ctx: SinkableAudioContext | null = null;
  private masterOutputGain: GainNode | null = null;

  // Локальная цепочка микрофона
  private rawMicStream: MediaStream | null = null;
  private processedMicStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private highPassFilter: BiquadFilterNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private noiseGateGain: GainNode | null = null;
  private mutePttGain: GainNode | null = null;
  private localAnalyser: AnalyserNode | null = null;
  private localVadBuffer: Float32Array<ArrayBuffer> = new Float32Array(512);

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

  public async ensureContext(outputDeviceId?: string): Promise<AudioContext> {
    if (!this.ctx) {
      const ctx = new AudioContext({
        latencyHint: "interactive",
        sampleRate: 48_000,
      }) as SinkableAudioContext;

      const master = ctx.createGain();
      master.gain.value = this.deafened ? 0 : 1;
      master.connect(ctx.destination);

      this.ctx = ctx;
      this.masterOutputGain = master;
    }

    if (this.ctx.state === "suspended") {
      try {
        await this.ctx.resume();
      } catch {
        // Повторно активируем при следующем пользовательском действии
      }
    }

    if (outputDeviceId) {
      await this.setOutputDevice(outputDeviceId);
    }

    return this.ctx;
  }

  /**
   * Явно возобновляет AudioContext (критично для WebView2 при входящих звонках
   * и при перетаскивании ползунка громкости) и перезапускает muted-помпы потоков.
   */
  public async resumeContextIfNeeded(): Promise<void> {
    if (this.ctx && this.ctx.state === "suspended") {
      try {
        await this.ctx.resume();
      } catch {
        // Игнорируем отказ до следующего клика
      }
    }

    for (const chain of this.remoteVoices.values()) {
      if (chain.pumpAudioEl.paused && chain.pumpAudioEl.srcObject) {
        chain.pumpAudioEl.play().catch(() => {});
      }
    }
    for (const chain of this.remoteStreamAudios.values()) {
      if (chain.pumpAudioEl.paused && chain.pumpAudioEl.srcObject) {
        chain.pumpAudioEl.play().catch(() => {});
      }
    }
  }

  /**
   * Захватывает микрофон и собирает DSP-цепочку, возвращая готовый MediaStream для WebRTC.
   */
  public async startMicrophone(settings: AudioSettings): Promise<MediaStream> {
    this.settings = settings;
    const ctx = await this.ensureContext(settings.outputDeviceId);

    this.stopMicrophone();

    const audioConstraints: MediaTrackConstraints = {
      echoCancellation: settings.echoCancellation,
      noiseSuppression: settings.noiseSuppression,
      autoGainControl: settings.autoGainControl,
      channelCount: 1,
      sampleRate: 48_000,
      ...(settings.inputDeviceId && settings.inputDeviceId !== "default"
        ? { deviceId: { ideal: settings.inputDeviceId } }
        : {}),
    };

    const rawStream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints,
      video: false,
    });

    const source = ctx.createMediaStreamSource(rawStream);

    // 1. High-Pass 80 Hz убирает низкочастотный гул вентиляторов ПК и вибрацию стола
    const highPass = ctx.createBiquadFilter();
    highPass.type = "highpass";
    highPass.frequency.value = 80;
    highPass.Q.value = 0.707;

    // 2. Мягкий компрессор выравнивает громкость речи при шепоте и криках в игре
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -24;
    compressor.knee.value = 18;
    compressor.ratio.value = 3.2;
    compressor.attack.value = 0.004;
    compressor.release.value = 0.14;

    // 3. Анализатор для VAD и Noise Gate
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.35;

    // 4. Гейт шумоподавления + мягкий mute/PTT-гейт без щелчков
    const gateGain = ctx.createGain();
    gateGain.gain.value = settings.noiseGateEnabled ? 0 : 1;

    const muteGain = ctx.createGain();
    const destination = ctx.createMediaStreamDestination();

    source.connect(highPass);
    highPass.connect(compressor);
    compressor.connect(analyser);
    compressor.connect(gateGain);
    gateGain.connect(muteGain);
    muteGain.connect(destination);

    this.rawMicStream = rawStream;
    this.processedMicStream = destination.stream;
    this.micSource = source;
    this.highPassFilter = highPass;
    this.compressor = compressor;
    this.localAnalyser = analyser;
    this.noiseGateGain = gateGain;
    this.mutePttGain = muteGain;
    this.gateOpen = !settings.noiseGateEnabled;

    this.applyTransmissionGate();
    this.startVadLoop();

    return destination.stream;
  }

  public getProcessedMicStream(): MediaStream | null {
    return this.processedMicStream;
  }

  public stopMicrophone(): void {
    this.clearPttReleaseTimer();

    if (this.rawMicStream) {
      for (const track of this.rawMicStream.getTracks()) {
        track.stop();
      }
      this.rawMicStream = null;
    }

    this.micSource?.disconnect();
    this.highPassFilter?.disconnect();
    this.compressor?.disconnect();
    this.noiseGateGain?.disconnect();
    this.mutePttGain?.disconnect();
    this.localAnalyser?.disconnect();

    this.micSource = null;
    this.highPassFilter = null;
    this.compressor = null;
    this.noiseGateGain = null;
    this.mutePttGain = null;
    this.localAnalyser = null;
    this.processedMicStream = null;
    this.localSpeaking = false;

    if (this.remoteVoices.size === 0) {
      this.stopVadLoop();
    }
    this.emitSpeakingIfChanged();
  }

  public updateSettings(settings: AudioSettings): void {
    this.settings = settings;
    if (this.noiseGateGain && !settings.noiseGateEnabled && this.ctx) {
      this.gateOpen = true;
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
    this.applyTransmissionGate();
  }

  public setPttActive(active: boolean): void {
    this.clearPttReleaseTimer();

    if (active) {
      this.pttActive = true;
      this.applyTransmissionGate();
      return;
    }

    // Небольшая задержка отпускания (по умолчанию 160 мс), чтобы не обрезать конец фразы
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
   * Подключает голосовой поток удаленного друга через индивидуальный GainNode (0%–200%) и VAD.
   */
  public async attachRemoteVoice(
    peerId: string,
    stream: MediaStream
  ): Promise<void> {
    const key = normalizePeerKey(peerId);
    this.detachRemoteVoice(key);

    const ctx = await this.ensureContext(this.settings?.outputDeviceId);
    if (!this.masterOutputGain) return;
    if (ctx.state === "suspended") {
      await ctx.resume().catch(() => {});
    }

    // Workaround для бага Chromium/WebView2: без привязки к muted <audio>
    // createMediaStreamSource для удаленного WebRTC-потока выдает тишину.
    const pumpEl = document.createElement("audio");
    pumpEl.srcObject = stream;
    pumpEl.muted = true;
    pumpEl.autoplay = true;
    pumpEl.play().catch(() => {
      // Autoplay разрешен флагом WebView2; дополнительно активируется при клике/движении ползунка
    });

    const source = ctx.createMediaStreamSource(stream);
    const gain = ctx.createGain();
    const savedVol = this.peerVolumes.get(key) ?? 100;
    gain.gain.value = Math.max(0, Math.min(2, savedVol / 100));

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.35;

    source.connect(gain);
    gain.connect(analyser);
    gain.connect(this.masterOutputGain);

    this.remoteVoices.set(key, {
      peerId: key,
      stream,
      pumpAudioEl: pumpEl,
      source,
      gain,
      analyser,
      buffer: new Float32Array(512),
      speaking: false,
      lastVoiceAt: 0,
    });

    this.startVadLoop();
  }

  public detachRemoteVoice(peerId: string): void {
    const key = normalizePeerKey(peerId);
    const chain = this.remoteVoices.get(key);
    if (!chain) return;

    chain.source.disconnect();
    chain.gain.disconnect();
    chain.analyser.disconnect();
    chain.pumpAudioEl.pause();
    chain.pumpAudioEl.srcObject = null;

    this.remoteVoices.delete(key);
    this.emitSpeakingIfChanged();

    if (this.remoteVoices.size === 0 && !this.localAnalyser) {
      this.stopVadLoop();
    }
  }

  /**
   * Устанавливает индивидуальную громкость друга от 0% до 200%.
   */
  public setPeerVolume(peerId: string, volumePercent: number): void {
    const key = normalizePeerKey(peerId);
    const clamped = Math.max(0, Math.min(200, Math.round(volumePercent)));
    this.peerVolumes.set(key, clamped);

    void this.resumeContextIfNeeded();

    const chain = this.remoteVoices.get(key);
    if (chain && this.ctx) {
      const targetGain = clamped / 100;
      if (this.ctx.state === "running") {
        chain.gain.gain.cancelScheduledValues(this.ctx.currentTime);
        chain.gain.gain.setTargetAtTime(targetGain, this.ctx.currentTime, 0.015);
      } else {
        chain.gain.gain.value = targetGain;
      }
    }
  }

  public hydratePeerVolumes(volumes: Record<string, number>): void {
    for (const [peerId, vol] of Object.entries(volumes)) {
      const key = normalizePeerKey(peerId);
      const clamped = Math.max(0, Math.min(200, Math.round(vol)));
      this.peerVolumes.set(key, clamped);
      const chain = this.remoteVoices.get(key);
      if (chain && this.ctx) {
        chain.gain.gain.value = clamped / 100;
      }
    }
  }

  /**
   * Подключает системный/игровой звук стрима экрана друга с отдельным регулятором громкости.
   */
  public async attachRemoteStreamAudio(
    peerId: string,
    stream: MediaStream
  ): Promise<void> {
    const key = normalizePeerKey(peerId);
    this.detachRemoteStreamAudio(key);

    const ctx = await this.ensureContext(this.settings?.outputDeviceId);
    if (!this.masterOutputGain) return;
    if (ctx.state === "suspended") {
      await ctx.resume().catch(() => {});
    }

    const pumpEl = document.createElement("audio");
    pumpEl.srcObject = stream;
    pumpEl.muted = true;
    pumpEl.autoplay = true;
    pumpEl.play().catch(() => {});

    const source = ctx.createMediaStreamSource(stream);
    const gain = ctx.createGain();
    gain.gain.value = Math.max(0, Math.min(2, this.streamVolume / 100));

    source.connect(gain);
    gain.connect(this.masterOutputGain);

    this.remoteStreamAudios.set(key, {
      peerId: key,
      stream,
      pumpAudioEl: pumpEl,
      source,
      gain,
    });
  }

  public detachRemoteStreamAudio(peerId: string): void {
    const key = normalizePeerKey(peerId);
    const chain = this.remoteStreamAudios.get(key);
    if (!chain) return;

    chain.source.disconnect();
    chain.gain.disconnect();
    chain.pumpAudioEl.pause();
    chain.pumpAudioEl.srcObject = null;
    this.remoteStreamAudios.delete(key);
  }

  public setStreamVolume(volumePercent: number): void {
    const clamped = Math.max(0, Math.min(200, Math.round(volumePercent)));
    this.streamVolume = clamped;

    void this.resumeContextIfNeeded();

    if (this.ctx) {
      const targetGain = clamped / 100;
      for (const chain of this.remoteStreamAudios.values()) {
        if (this.ctx.state === "running") {
          chain.gain.gain.cancelScheduledValues(this.ctx.currentTime);
          chain.gain.gain.setTargetAtTime(
            targetGain,
            this.ctx.currentTime,
            0.015
          );
        } else {
          chain.gain.gain.value = targetGain;
        }
      }
    }
  }

  public async setOutputDevice(deviceId: string): Promise<void> {
    if (!this.ctx || typeof this.ctx.setSinkId !== "function") return;
    try {
      const target = !deviceId || deviceId === "default" ? "" : deviceId;
      await this.ctx.setSinkId(target);
    } catch {
      // Некоторые аудиодрайверы Windows не поддерживают динамический setSinkId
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
    this.stopMicrophone();
    this.detachAllRemotes();
    this.stopVadLoop();

    if (this.ctx) {
      try {
        await this.ctx.close();
      } catch {
        // Игнорируем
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

  private tickVad(): void {
    const now = performance.now();

    // 1. Локальный микрофон: Noise Gate + VAD
    if (this.localAnalyser && this.ctx) {
      this.localAnalyser.getFloatTimeDomainData(this.localVadBuffer);
      const db = computeRmsDb(this.localVadBuffer);

      for (const listener of this.micLevelListeners) {
        listener(db);
      }

      const gateThreshold = this.settings?.noiseGateThresholdDb ?? -50;
      const useGate =
        Boolean(this.settings?.noiseGateEnabled) && !this.settings?.pttEnabled;

      if (useGate && this.noiseGateGain) {
        if (db >= gateThreshold) {
          this.gateHoldUntil = now + VAD_HANG_MS;
          if (!this.gateOpen) {
            this.gateOpen = true;
            this.noiseGateGain.gain.setTargetAtTime(
              1,
              this.ctx.currentTime,
              0.008
            );
          }
        } else if (this.gateOpen && now > this.gateHoldUntil) {
          this.gateOpen = false;
          this.noiseGateGain.gain.setTargetAtTime(
            0,
            this.ctx.currentTime,
            0.05
          );
        }
      }

      if (this.isTransmitting()) {
        if (db >= gateThreshold + 2) {
          this.localLastVoiceAt = now;
          this.localSpeaking = true;
        } else if (now - this.localLastVoiceAt > VAD_HANG_MS) {
          this.localSpeaking = false;
        }
      } else {
        this.localSpeaking = false;
      }
    }

    // 2. Удаленные друзья: VAD для зеленой обводки
    for (const chain of this.remoteVoices.values()) {
      chain.analyser.getFloatTimeDomainData(chain.buffer);
      const db = computeRmsDb(chain.buffer);
      if (db >= REMOTE_VAD_THRESHOLD_DB) {
        chain.lastVoiceAt = now;
        chain.speaking = true;
      } else if (now - chain.lastVoiceAt > VAD_HANG_MS) {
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
