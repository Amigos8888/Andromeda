import { blackBox } from "../features/diagnostics/blackBox";

interface SinkableAudioContext extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

/**
 * Полномасштабный синтезатор звуковых уведомлений Andromeda для Windows (Full-Scale 0 dBFS + защитный лимитер).
 * Web Audio API с мастер-лимитером DynamicsCompressorNode и привязкой setSinkId
 * напрямую к системному микшеру Windows и выбранному устройству вывода без искусственного занижения.
 */
class SoundSynthesizer {
  private static readonly IDLE_SUSPEND_DELAY_MS = 10_000;

  private ctx: SinkableAudioContext | null = null;
  private masterGain: GainNode | null = null;
  private outputDeviceId = "default";
  private ringtoneTimer: number | null = null;
  private ringtoneMasterGain: GainNode | null = null;
  private dialtoneTimer: number | null = null;
  private dialtoneMasterGain: GainNode | null = null;
  private idleSuspendTimer: number | null = null;
  private suspendedByIdle = false;
  private resumeInFlight = false;
  private autoplayBlocked = false;
  private deafened = false;
  private uiVolume = 100; // 0..100 (%)
  private uiMuted = false;

  private cancelIdleSuspend(): void {
    if (this.idleSuspendTimer !== null) {
      window.clearTimeout(this.idleSuspendTimer);
      this.idleSuspendTimer = null;
    }
  }

  private scheduleIdleSuspend(extraDelayMs = 0): void {
    this.cancelIdleSuspend();
    if (this.ringtoneTimer !== null || this.dialtoneTimer !== null) {
      return;
    }
    if (!this.ctx || this.ctx.state === "closed") {
      return;
    }
    const delayMs = SoundSynthesizer.IDLE_SUSPEND_DELAY_MS + Math.max(0, extraDelayMs);
    this.idleSuspendTimer = window.setTimeout(() => {
      this.idleSuspendTimer = null;
      if (this.ringtoneTimer !== null || this.dialtoneTimer !== null) {
        return;
      }
      if (this.ctx && this.ctx.state === "running") {
        const targetCtx = this.ctx;
        this.suspendedByIdle = true;
        void targetCtx.suspend().catch(() => {
          if (this.ctx === targetCtx) {
            this.suspendedByIdle = false;
          }
          // Игнорируем сбой suspend при закрытии контекста
        });
      }
    }, delayMs);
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
        this.suspendedByIdle = false;
        this.resumeInFlight = false;
        this.autoplayBlocked = false;
        ctx.onstatechange = () => {
          if (this.ctx !== ctx) return;
          if (ctx.state === "running") {
            this.suspendedByIdle = false;
            this.resumeInFlight = false;
            this.autoplayBlocked = false;
          }
        };

        if (
          this.outputDeviceId !== "default" &&
          typeof ctx.setSinkId === "function"
        ) {
          void ctx.setSinkId(this.outputDeviceId).catch((err) => {
            blackBox.logUiActionError("sound_fx_init_set_sink", err);
          });
        }
      }

      this.cancelIdleSuspend();
      if (this.ctx.state === "suspended") {
        const targetCtx = this.ctx;
        this.resumeInFlight = true;
        void targetCtx
          .resume()
          .then(() => {
            if (this.ctx === targetCtx) {
              this.suspendedByIdle = false;
              this.resumeInFlight = false;
              this.autoplayBlocked = false;
            }
          })
          .catch((err) => {
            if (this.ctx === targetCtx) {
              this.resumeInFlight = false;
            }
            if (err instanceof DOMException && err.name === "NotAllowedError") {
              if (this.ctx === targetCtx) {
                this.autoplayBlocked = true;
              }
            } else {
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
    this.scheduleIdleSuspend(
      Math.ceil(((options?.delaySec ?? 0) + durationSec) * 1000)
    );
    // INVARIANT: Returning false synchronously while AudioContext is waking up from our
    // own idle auto-suspend causes callers to fire a duplicate OS notification sound (Audit 4.6).
    const wakingFromSuspend =
      ctx.state === "suspended" &&
      !this.autoplayBlocked &&
      (this.suspendedByIdle || this.resumeInFlight);
    return ctx.state === "running" || wakingFromSuspend;
  }

  /**
   * Двойной восходящий тон (в стиле Discord «Go Live») при запуске трансляции экрана.
   */
  public playStreamStarted(): void {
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
    this.playStreamStarted();
    return true;
  }

  public playFriendOnline(): void {
    this.playTone(587.33, 0.12, { volume: 0.62, type: "triangle" });
    this.playTone(880, 0.16, { delaySec: 0.09, volume: 0.64, type: "triangle" });
  }

  public playPeerJoined(): void {
    this.playTone(523.25, 0.11, { volume: 0.74, type: "sine" });
    this.playTone(659.25, 0.11, { delaySec: 0.08, volume: 0.76, type: "sine" });
    this.playTone(783.99, 0.16, { delaySec: 0.16, volume: 0.8, type: "sine" });
  }

  public playPeerLeft(): void {
    this.playTone(659.25, 0.1, { volume: 0.72, type: "sine" });
    this.playTone(440, 0.16, { delaySec: 0.09, volume: 0.74, type: "sine" });
  }

  public playMessageReceived(): boolean {
    if (this.deafened || this.uiMuted || this.uiVolume <= 0) return false;
    const ok1 = this.playTone(740, 0.09, { volume: 0.82, type: "sine" });
    const ok2 = this.playTone(987.77, 0.11, {
      delaySec: 0.065,
      volume: 0.76,
      type: "sine",
    });
    return ok1 || ok2;
  }

  public playMuteToggle(isMuted: boolean): void {
    if (isMuted) {
      this.playTone(360, 0.08, { endFreq: 250, volume: 0.72, type: "triangle" });
    } else {
      this.playTone(310, 0.08, { endFreq: 480, volume: 0.72, type: "triangle" });
    }
  }

  public playPttClick(pressed: boolean): void {
    this.playTone(pressed ? 620 : 410, 0.04, { volume: 0.56, type: "sine" });
  }

  public startRingtone(): void {
    this.stopRingtone();
    if (this.deafened || this.uiMuted || this.uiVolume <= 0) return;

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
    this.scheduleIdleSuspend();
  }

  public startDialtone(): void {
    this.stopDialtone();
    if (this.deafened || this.uiMuted || this.uiVolume <= 0) return;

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
    this.scheduleIdleSuspend();
  }
}

export const soundFX = new SoundSynthesizer();
