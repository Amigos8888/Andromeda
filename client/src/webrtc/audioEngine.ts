import type { AudioSettings } from "../types/app";

interface SinkableAudioContext extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

interface RemoteAudioNodeChain {
  peerId: string;
  displayPeerId: string;
  stream: MediaStream;
  audioEl: HTMLAudioElement;
  source: MediaStreamAudioSourceNode | null;
  gain: GainNode | null;
  analyser: AnalyserNode | null;
  buffer: Float32Array<ArrayBuffer>;
  speaking: boolean;
  lastVoiceAt: number;
  playbackBlocked: boolean;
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
  private audioMountRoot: HTMLDivElement | null = null;
  private unlockHooksInstalled = false;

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
      if (this.remoteVoices.size === 0 && this.remoteStreamAudios.size === 0) {
        return;
      }
      const needsUnlock =
        this.ctx?.state === "suspended" ||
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
  }

  private async applyElementSink(
    el: HTMLAudioElement,
    deviceId?: string
  ): Promise<void> {
    if (typeof el.setSinkId !== "function") return;
    const target = !deviceId || deviceId === "default" ? "" : deviceId;
    try {
      await el.setSinkId(target);
    } catch {
      // Некоторые аудиодрайверы Windows не поддерживают динамический setSinkId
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
      // Режим усиления 101%–200%: единый тракт через Web Audio GainNode (без наложения и эха)
      chain.audioEl.muted = true;
      chain.audioEl.volume = 1;
      chain.gain.gain.cancelScheduledValues(this.ctx.currentTime);
      chain.gain.gain.setTargetAtTime(clamped / 100, this.ctx.currentTime, 0.015);
    } else {
      // Режим 0%–100% (по умолчанию при старте звонка): прямой нативный <audio> в DOM
      // Полностью исключает баг тишины MediaStreamAudioSourceNode / suspended AudioContext в WebView2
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

  public async ensureContext(outputDeviceId?: string): Promise<AudioContext> {
    this.installAutoplayUnlockHooks();

    if (!this.ctx) {
      // Используем нативную частоту дискретизации WASAPI (без принудительного 48kHz,
      // чтобы избежать зависаний на Bluetooth-гарнитурах и USB-ЦАП в Windows)
      const ctx = new AudioContext({
        latencyHint: "interactive",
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
   * Явно возобновляет AudioContext и перезапускает play() на всех активных <audio>
   * элементах, если WebView2 заблокировал автостарт звука.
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
      this.applyRemoteVoiceRouting(chain);
      if (chain.audioEl.srcObject && (chain.audioEl.paused || chain.playbackBlocked)) {
        chain.audioEl
          .play()
          .then(() => {
            if (chain.playbackBlocked) {
              chain.playbackBlocked = false;
              console.info(
                `[WebRTC][${chain.displayPeerId}] ontrack audio play ok (unlocked after gesture)`
              );
            }
          })
          .catch(() => {
            chain.playbackBlocked = true;
          });
      }
    }

    for (const chain of this.remoteStreamAudios.values()) {
      this.applyRemoteStreamAudioRouting(chain);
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

  /**
   * Захватывает микрофон и собирает DSP-цепочку, возвращая готовый MediaStream для WebRTC.
   * При reuseIfActive=true возвращает уже активный живой поток (общий для всех 6 пиров комнаты).
   */
  public async startMicrophone(
    settings: AudioSettings,
    reuseIfActive = false
  ): Promise<MediaStream> {
    this.settings = settings;
    const ctx = await this.ensureContext(settings.outputDeviceId);

    if (reuseIfActive && this.processedMicStream && this.rawMicStream) {
      const liveTrack = this.rawMicStream.getAudioTracks()[0];
      const outTrack = this.processedMicStream.getAudioTracks()[0];
      if (
        liveTrack &&
        liveTrack.readyState === "live" &&
        outTrack &&
        outTrack.readyState === "live"
      ) {
        this.applyTransmissionGate();
        return this.processedMicStream;
      }
    }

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
   * Подключает голосовой поток удаленного друга к выделенному DOM-элементу <audio autoPlay playsInline>
   * + анализатор VAD + Web Audio GainNode для буста громкости выше 100% (до 200%).
   */
  public async attachRemoteVoice(
    peerId: string,
    stream: MediaStream
  ): Promise<void> {
    this.installAutoplayUnlockHooks();
    const key = normalizePeerKey(peerId);
    this.detachRemoteVoice(key);

    // 1. Выделенный DOM-элемент <audio autoPlay playsInline> для этого конкретного peerId
    const audioEl = document.createElement("audio");
    audioEl.autoplay = true;
    audioEl.setAttribute("autoplay", "");
    audioEl.setAttribute("playsinline", "");
    audioEl.dataset.peerId = peerId;
    audioEl.srcObject = stream;

    const mountRoot = this.ensureAudioMountRoot();
    mountRoot?.appendChild(audioEl);

    await this.applyElementSink(audioEl, this.settings?.outputDeviceId);

    // 2. Web Audio ветка (VAD для зеленой обводки + GainNode для буста 101%–200%)
    let source: MediaStreamAudioSourceNode | null = null;
    let gain: GainNode | null = null;
    let analyser: AnalyserNode | null = null;
    try {
      const ctx = await this.ensureContext(this.settings?.outputDeviceId);
      if (this.masterOutputGain) {
        source = ctx.createMediaStreamSource(stream);
        gain = ctx.createGain();
        gain.gain.value = 0;

        analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        analyser.smoothingTimeConstant = 0.35;

        source.connect(analyser);
        source.connect(gain);
        gain.connect(this.masterOutputGain);
      }
    } catch (err) {
      console.warn(
        `[WebRTC][${peerId}] AudioContext недоступен, используем прямой <audio>:`,
        err
      );
    }

    const chain: RemoteAudioNodeChain = {
      peerId: key,
      displayPeerId: peerId,
      stream,
      audioEl,
      source,
      gain,
      analyser,
      buffer: new Float32Array(512),
      speaking: false,
      lastVoiceAt: 0,
      playbackBlocked: false,
    };

    this.remoteVoices.set(key, chain);
    this.applyRemoteVoiceRouting(chain);

    try {
      await audioEl.play();
      chain.playbackBlocked = false;
      console.info(
        `[WebRTC][${peerId}] ontrack audio play ok (vol=${this.peerVolumes.get(key) ?? 100}%, muted=${audioEl.muted})`
      );
    } catch (err) {
      chain.playbackBlocked = true;
      console.warn(
        `[WebRTC][${peerId}] ontrack audio play blocked (will auto-retry on user gesture):`,
        err
      );
    }

    this.startVadLoop();
  }

  public detachRemoteVoice(peerId: string): void {
    const key = normalizePeerKey(peerId);
    const chain = this.remoteVoices.get(key);
    if (!chain) return;

    chain.source?.disconnect();
    chain.gain?.disconnect();
    chain.analyser?.disconnect();
    chain.audioEl.pause();
    chain.audioEl.srcObject = null;
    chain.audioEl.remove();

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

  /**
   * Подключает системный/игровой звук стрима экрана друга с отдельным регулятором громкости.
   */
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
      if (this.masterOutputGain) {
        source = ctx.createMediaStreamSource(stream);
        gain = ctx.createGain();
        gain.gain.value = 0;
        source.connect(gain);
        gain.connect(this.masterOutputGain);
      }
    } catch {
      // Fallback на прямой <audio>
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

    chain.source?.disconnect();
    chain.gain?.disconnect();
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
      } catch {
        // Некоторые аудиодрайверы Windows не поддерживают динамический setSinkId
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
      if (!chain.analyser) continue;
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
