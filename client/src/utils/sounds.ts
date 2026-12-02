/**
 * Сверхлегкий синтезатор звуковых уведомлений Andromeda на Web Audio API.
 * 0 внешних аудиофайлов, мгновенный отклик, не мешает в играх.
 */
class SoundSynthesizer {
  private ctx: AudioContext | null = null;
  private ringtoneTimer: number | null = null;
  private ringtoneMasterGain: GainNode | null = null;
  private dialtoneTimer: number | null = null;
  private deafened = false;
  private uiVolume = 80; // 0..100 (%)
  private uiMuted = false;

  public setDeafened(deafened: boolean): void {
    this.deafened = deafened;
    if (deafened) {
      this.stopRingtone();
      this.stopDialtone();
    }
  }

  public setUiSoundSettings(volumePercent: number, muted: boolean): void {
    const clamped = Number.isFinite(volumePercent)
      ? Math.max(0, Math.min(100, Math.round(volumePercent)))
      : 80;
    this.uiVolume = clamped;
    this.uiMuted = muted;
    if (this.uiMuted || this.uiVolume <= 0) {
      this.stopRingtone();
      this.stopDialtone();
    }
  }

  private getContext(): AudioContext | null {
    try {
      if (!this.ctx) {
        this.ctx = new AudioContext({ latencyHint: "interactive" });
      }
      if (this.ctx.state === "suspended") {
        void this.ctx.resume();
      }
      return this.ctx;
    } catch {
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
  ): void {
    if (this.deafened || this.uiMuted || this.uiVolume <= 0) return;
    const ctx = this.getContext();
    if (!ctx) return;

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

    const volumeScale = this.uiVolume / 100;
    const peak = Math.max(0.0002, (options?.volume ?? 0.08) * volumeScale);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(peak, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

    osc.connect(gain);
    gain.connect(options?.destination ?? ctx.destination);
    osc.onended = () => {
      osc.disconnect();
      gain.disconnect();
    };
    osc.start(now);
    osc.stop(now + durationSec + 0.02);
  }

  /**
   * Мягкий двойной восходящий тон (в стиле Discord «Go Live») при запуске трансляции экрана.
   */
  public playStreamStarted(): void {
    this.playTone(523.25, 0.13, {
      endFreq: 554.37,
      volume: 0.068,
      type: "sine",
    });
    this.playTone(1046.5, 0.11, { volume: 0.018, type: "triangle" });
    this.playTone(783.99, 0.22, {
      delaySec: 0.105,
      volume: 0.072,
      type: "sine",
    });
    this.playTone(1567.98, 0.16, {
      delaySec: 0.11,
      volume: 0.018,
      type: "triangle",
    });
  }

  /**
   * Проигрывает тестовый сигнал для проверки текущей громкости звуков интерфейса.
   * Возвращает false, если звуки интерфейса заглушены или громкость равна 0%.
   */
  public playTestSound(): boolean {
    if (this.deafened || this.uiMuted || this.uiVolume <= 0) {
      return false;
    }
    this.playStreamStarted();
    return true;
  }

  public playFriendOnline(): void {
    this.playTone(587.33, 0.12, { volume: 0.045, type: "triangle" });
    this.playTone(880, 0.16, { delaySec: 0.09, volume: 0.045, type: "triangle" });
  }

  public playPeerJoined(): void {
    this.playTone(523.25, 0.11, { volume: 0.06, type: "sine" });
    this.playTone(659.25, 0.11, { delaySec: 0.08, volume: 0.06, type: "sine" });
    this.playTone(783.99, 0.16, { delaySec: 0.16, volume: 0.06, type: "sine" });
  }

  public playPeerLeft(): void {
    this.playTone(659.25, 0.1, { volume: 0.055, type: "sine" });
    this.playTone(440, 0.16, { delaySec: 0.09, volume: 0.055, type: "sine" });
  }

  public playMessageReceived(): void {
    this.playTone(740, 0.075, { volume: 0.04, type: "sine" });
    this.playTone(987.77, 0.09, { delaySec: 0.06, volume: 0.035, type: "sine" });
  }

  public playMuteToggle(isMuted: boolean): void {
    if (isMuted) {
      this.playTone(360, 0.07, { endFreq: 250, volume: 0.045, type: "triangle" });
    } else {
      this.playTone(310, 0.07, { endFreq: 480, volume: 0.045, type: "triangle" });
    }
  }

  public playPttClick(pressed: boolean): void {
    this.playTone(pressed ? 620 : 410, 0.035, { volume: 0.03, type: "sine" });
  }

  public startRingtone(): void {
    this.stopRingtone();
    if (this.deafened || this.uiMuted || this.uiVolume <= 0) return;

    const playPattern = () => {
      if (this.deafened || this.uiMuted || this.uiVolume <= 0) return;
      const ctx = this.getContext();
      if (!ctx) return;
      if (!this.ringtoneMasterGain) {
        const master = ctx.createGain();
        master.gain.setValueAtTime(1, ctx.currentTime);
        master.connect(ctx.destination);
        this.ringtoneMasterGain = master;
      }
      const dest = this.ringtoneMasterGain;
      // Современная мягкая 4-нотная мелодия входящего вызова
      this.playTone(523.25, 0.18, { volume: 0.085, type: "sine", destination: dest });
      this.playTone(659.25, 0.18, { delaySec: 0.16, volume: 0.085, type: "sine", destination: dest });
      this.playTone(783.99, 0.24, { delaySec: 0.32, volume: 0.09, type: "sine", destination: dest });
      this.playTone(1046.5, 0.32, { delaySec: 0.5, volume: 0.075, type: "triangle", destination: dest });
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
        // Игнорируем ошибку остановки узла
      }
      this.ringtoneMasterGain = null;
    }
  }

  public startDialtone(): void {
    this.stopDialtone();
    const playBeep = () => {
      this.playTone(440, 0.32, { volume: 0.04, type: "sine" });
      this.playTone(480, 0.32, { volume: 0.03, type: "sine" });
    };
    playBeep();
    this.dialtoneTimer = window.setInterval(playBeep, 2_600);
  }

  public stopDialtone(): void {
    if (this.dialtoneTimer !== null) {
      window.clearInterval(this.dialtoneTimer);
      this.dialtoneTimer = null;
    }
  }
}

export const soundFX = new SoundSynthesizer();
