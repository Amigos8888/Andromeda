import { blackBox } from "../features/diagnostics/blackBox";
import {
  hasNativeAndroidBridge,
  playAndroidNativeSound,
  startAndroidNativeLoop,
  stopAndroidNativeLoop,
  type AndroidNativeSoundKind,
} from "../features/mobile/androidBridge";

interface SinkableAudioContext extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

/**
 * Полномасштабный синтезатор звуковых уведомлений Andromeda (Full-Scale 0 dBFS + защитный лимитер).
 * - Windows: Web Audio API с мастер-лимитером DynamicsCompressorNode и привязкой setSinkId
 *   напрямую к системному микшеру Windows и выбранному устройству вывода без искусственного занижения.
 * - Android: нативный AudioTrack (AndromedaSoundPlayer.kt) с жёсткой привязкой каждого типа звука
 *   к аппаратному аудиопотоку (USAGE_MEDIA / USAGE_NOTIFICATION / USAGE_NOTIFICATION_RINGTONE / USAGE_VOICE_COMMUNICATION).
 */
class SoundSynthesizer {
  private ctx: SinkableAudioContext | null = null;
  private masterGain: GainNode | null = null;
  private outputDeviceId = "default";
  private ringtoneTimer: number | null = null;
  private ringtoneMasterGain: GainNode | null = null;
  private dialtoneTimer: number | null = null;
  private dialtoneMasterGain: GainNode | null = null;
  private deafened = false;
  private inCall = false;
  private uiVolume = 100; // 0..100 (%)
  private uiMuted = false;

  public setInCall(inCall: boolean): void {
    this.inCall = inCall;
  }

  public setDeafened(deafened: boolean): void {
    this.deafened = deafened;
    if (deafened) {
      this.stopRingtone();
      this.stopDialtone();
    }
  }

  public setOutputDevice(deviceId?: string): void {
    const normalized = !deviceId || deviceId === "default" ? "default" : deviceId;
    this.outputDeviceId = normalized;
    if (this.ctx && typeof this.ctx.setSinkId === "function") {
      const target = normalized === "default" ? "" : normalized;
      void this.ctx.setSinkId(target).catch((err) => {
        blackBox.logUiActionError("sound_fx_set_sink", err);
      });
    }
  }

  public setUiSoundSettings(volumePercent: number, muted: boolean): void {
    const clamped = Number.isFinite(volumePercent)
      ? Math.max(0, Math.min(100, Math.round(volumePercent)))
      : 100;
    this.uiVolume = clamped;
    this.uiMuted = muted;

    if (this.masterGain && this.ctx && this.ctx.state !== "closed") {
      this.masterGain.gain.setTargetAtTime(
        this.uiMuted ? 0 : this.uiVolume / 100,
        this.ctx.currentTime,
        0.01
      );
    }

    if (this.uiMuted || this.uiVolume <= 0) {
      this.stopRingtone();
      this.stopDialtone();
    }
  }

  private ensureOutputBus(): { ctx: SinkableAudioContext; bus: AudioNode } | null {
    try {
      if (!this.ctx || this.ctx.state === "closed") {
        const ctx = new AudioContext({
          latencyHint: "interactive",
        }) as SinkableAudioContext;

        // Мастер-регулятор громкости без искусственного программного ослабления (1.0 при 100%)
        const master = ctx.createGain();
        master.gain.value = this.uiMuted ? 0 : this.uiVolume / 100;

        // Защитный brickwall-лимитер около 0 dBFS: исключает клиппинг и хрипы на аккордах
        const limiter = ctx.createDynamicsCompressor();
        limiter.threshold.value = -1.5;
        limiter.knee.value = 3;
        limiter.ratio.value = 20;
        limiter.attack.value = 0.002;
        limiter.release.value = 0.08;

        master.connect(limiter);
        limiter.connect(ctx.destination);

        this.ctx = ctx;
        this.masterGain = master;

        if (
          this.outputDeviceId !== "default" &&
          typeof ctx.setSinkId === "function"
        ) {
          void ctx.setSinkId(this.outputDeviceId).catch((err) => {
            blackBox.logUiActionError("sound_fx_init_set_sink", err);
          });
        }
      }

      if (this.ctx.state === "suspended") {
        void this.ctx.resume().catch((err) => {
          if (!(err instanceof DOMException && err.name === "NotAllowedError")) {
            blackBox.logUiActionError("sound_fx_ctx_resume", err);
          }
        });
      }

      return this.masterGain ? { ctx: this.ctx, bus: this.masterGain } : null;
    } catch (err) {
      blackBox.logUiActionError("sound_fx_ensure_bus", err);
      return null;
    }
  }

  private playTone(
    freq: number,
    durationSec: number,
    options?: {
      delaySec?: number;
      volume?: number;
      type?: OscillatorType;
      endFreq?: number;
      destination?: AudioNode;
    }
  ): boolean {
    if (this.deafened || this.uiMuted || this.uiVolume <= 0) return false;
    const out = this.ensureOutputBus();
    if (!out) return false;

    const { ctx, bus } = out;
    const now = ctx.currentTime + (options?.delaySec ?? 0);
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = options?.type ?? "sine";
    osc.frequency.setValueAtTime(freq, now);
    if (options?.endFreq) {
      osc.frequency.exponentialRampToValueAtTime(
        options.endFreq,
        now + durationSec
      );
    }

    // Номинальный полномасштабный уровень (мастер-громкость применяется на masterGain)
    const peak = Math.max(0.001, Math.min(1.0, options?.volume ?? 0.78));
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(peak, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

    osc.connect(gain);
    gain.connect(options?.destination ?? bus);
    osc.onended = () => {
      osc.disconnect();
      gain.disconnect();
    };
    osc.start(now);
    osc.stop(now + durationSec + 0.02);
    return ctx.state === "running";
  }

  private tryAndroidNativeOneShot(kind: AndroidNativeSoundKind): boolean {
    if (!hasNativeAndroidBridge()) return false;
    if (this.deafened || this.uiMuted || this.uiVolume <= 0) return true;
    return playAndroidNativeSound(kind, this.uiVolume, this.inCall);
  }

  /**
   * Двойной восходящий тон (в стиле Discord «Go Live») при запуске трансляции экрана.
   */
  public playStreamStarted(): void {
    if (this.tryAndroidNativeOneShot("stream_started")) return;
    this.playTone(523.25, 0.13, {
      endFreq: 554.37,
      volume: 0.76,
      type: "sine",
    });
    this.playTone(1046.5, 0.11, { volume: 0.22, type: "triangle" });
    this.playTone(783.99, 0.22, {
      delaySec: 0.105,
      volume: 0.8,
      type: "sine",
    });
    this.playTone(1567.98, 0.16, {
      delaySec: 0.11,
      volume: 0.2,
      type: "triangle",
    });
  }

  /**
   * Проигрывает тестовый сигнал для проверки текущей громкости звуков интерфейса.
   */
  public playTestSound(): boolean {
    if (this.deafened || this.uiMuted || this.uiVolume <= 0) {
      return false;
    }
    if (this.tryAndroidNativeOneShot("test")) return true;
    this.playStreamStarted();
    return true;
  }

  public playFriendOnline(): void {
    if (this.tryAndroidNativeOneShot("friend_online")) return;
    this.playTone(587.33, 0.12, { volume: 0.62, type: "triangle" });
    this.playTone(880, 0.16, { delaySec: 0.09, volume: 0.64, type: "triangle" });
  }

  public playPeerJoined(): void {
    if (this.tryAndroidNativeOneShot("peer_joined")) return;
    this.playTone(523.25, 0.11, { volume: 0.74, type: "sine" });
    this.playTone(659.25, 0.11, { delaySec: 0.08, volume: 0.76, type: "sine" });
    this.playTone(783.99, 0.16, { delaySec: 0.16, volume: 0.8, type: "sine" });
  }

  public playPeerLeft(): void {
    if (this.tryAndroidNativeOneShot("peer_left")) return;
    this.playTone(659.25, 0.1, { volume: 0.72, type: "sine" });
    this.playTone(440, 0.16, { delaySec: 0.09, volume: 0.74, type: "sine" });
  }

  public playMessageReceived(): boolean {
    if (this.deafened || this.uiMuted || this.uiVolume <= 0) return false;
    if (this.tryAndroidNativeOneShot("msg_received")) return true;
    const ok1 = this.playTone(740, 0.09, { volume: 0.82, type: "sine" });
    const ok2 = this.playTone(987.77, 0.11, {
      delaySec: 0.065,
      volume: 0.76,
      type: "sine",
    });
    return ok1 || ok2;
  }

  public playMuteToggle(isMuted: boolean): void {
    if (this.tryAndroidNativeOneShot(isMuted ? "mute_on" : "mute_off")) return;
    if (isMuted) {
      this.playTone(360, 0.08, { endFreq: 250, volume: 0.72, type: "triangle" });
    } else {
      this.playTone(310, 0.08, { endFreq: 480, volume: 0.72, type: "triangle" });
    }
  }

  public playPttClick(pressed: boolean): void {
    if (this.tryAndroidNativeOneShot(pressed ? "ptt_on" : "ptt_off")) return;
    this.playTone(pressed ? 620 : 410, 0.04, { volume: 0.56, type: "sine" });
  }

  public startRingtone(): void {
    this.stopRingtone();
    if (this.deafened || this.uiMuted || this.uiVolume <= 0) return;

    if (hasNativeAndroidBridge() && startAndroidNativeLoop("ringtone", this.uiVolume)) {
      return;
    }

    const playPattern = () => {
      if (this.deafened || this.uiMuted || this.uiVolume <= 0) return;
      const out = this.ensureOutputBus();
      if (!out) return;
      if (!this.ringtoneMasterGain) {
        const master = out.ctx.createGain();
        master.gain.setValueAtTime(1, out.ctx.currentTime);
        master.connect(out.bus);
        this.ringtoneMasterGain = master;
      }
      const dest = this.ringtoneMasterGain;
      this.playTone(523.25, 0.18, { volume: 0.86, type: "sine", destination: dest });
      this.playTone(659.25, 0.18, { delaySec: 0.16, volume: 0.86, type: "sine", destination: dest });
      this.playTone(783.99, 0.24, { delaySec: 0.32, volume: 0.9, type: "sine", destination: dest });
      this.playTone(1046.5, 0.32, { delaySec: 0.5, volume: 0.76, type: "triangle", destination: dest });
    };
    playPattern();
    this.ringtoneTimer = window.setInterval(playPattern, 2_200);
  }

  public stopRingtone(): void {
    if (hasNativeAndroidBridge()) {
      stopAndroidNativeLoop("ringtone");
    }
    if (this.ringtoneTimer !== null) {
      window.clearInterval(this.ringtoneTimer);
      this.ringtoneTimer = null;
    }
    if (this.ringtoneMasterGain) {
      try {
        const now = this.ctx?.currentTime ?? 0;
        this.ringtoneMasterGain.gain.cancelScheduledValues(now);
        this.ringtoneMasterGain.gain.setValueAtTime(0.0001, now);
        this.ringtoneMasterGain.disconnect();
      } catch {
        // Игнорируем
      }
      this.ringtoneMasterGain = null;
    }
  }

  public startDialtone(): void {
    this.stopDialtone();
    if (this.deafened || this.uiMuted || this.uiVolume <= 0) return;

    if (hasNativeAndroidBridge() && startAndroidNativeLoop("dialtone", this.uiVolume)) {
      return;
    }

    const playBeep = () => {
      if (this.deafened || this.uiMuted || this.uiVolume <= 0) return;
      const out = this.ensureOutputBus();
      if (!out) return;
      if (!this.dialtoneMasterGain) {
        const master = out.ctx.createGain();
        master.gain.setValueAtTime(1, out.ctx.currentTime);
        master.connect(out.bus);
        this.dialtoneMasterGain = master;
      }
      const dest = this.dialtoneMasterGain;
      this.playTone(440, 0.34, { volume: 0.52, type: "sine", destination: dest });
      this.playTone(480, 0.34, { volume: 0.42, type: "sine", destination: dest });
    };
    playBeep();
    this.dialtoneTimer = window.setInterval(playBeep, 2_600);
  }

  public stopDialtone(): void {
    if (hasNativeAndroidBridge()) {
      stopAndroidNativeLoop("dialtone");
    }
    if (this.dialtoneTimer !== null) {
      window.clearInterval(this.dialtoneTimer);
      this.dialtoneTimer = null;
    }
    if (this.dialtoneMasterGain) {
      try {
        const now = this.ctx?.currentTime ?? 0;
        this.dialtoneMasterGain.gain.cancelScheduledValues(now);
        this.dialtoneMasterGain.gain.setValueAtTime(0.0001, now);
        this.dialtoneMasterGain.disconnect();
      } catch {
        // Игнорируем
      }
      this.dialtoneMasterGain = null;
    }
  }
}

export const soundFX = new SoundSynthesizer();
