import {
  isTauriRuntime,
  onSystemAudioPcm,
  startSystemAudioLoopback,
  stopSystemAudioLoopback,
  type SystemAudioStartInfo,
} from "../../services/tauriBridge";
import {
  startBackgroundInterval,
  type BackgroundTicker,
} from "../../utils/backgroundTimer";
import { blackBox } from "../diagnostics/blackBox";

const LOOPBACK_HEALTH_LOG_INTERVAL_MS = 15_000;

export interface SystemLoopbackLevelSnapshot {
  active: boolean;
  rms: number;
  rmsDb: number;
  peakDb: number;
  updatedAtMs: number;
}

type LoopbackMicHealthProvider = () => {
  micPeakDb: number;
  loopbackLeakDetected: boolean;
};

let latestLoopbackLevel: SystemLoopbackLevelSnapshot = {
  active: false,
  rms: 0,
  rmsDb: -100,
  peakDb: -100,
  updatedAtMs: 0,
};

let loopbackMicHealthProvider: LoopbackMicHealthProvider | null = null;

export function getSystemLoopbackAudioLevel(): SystemLoopbackLevelSnapshot {
  return latestLoopbackLevel;
}

export function registerLoopbackMicHealthProvider(
  provider: LoopbackMicHealthProvider | null
): void {
  loopbackMicHealthProvider = provider;
}

function ampToDb(amp: number): number {
  if (amp < 1e-6) return -100;
  return 20 * Math.log10(amp);
}

const WORKLET_PROCESSOR_CODE = `
class WasapiLoopbackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    // Кольцевой стерео-буфер 16384 сэмпла (~340 мс @ 48 kHz) — гасит IPC джиттер без щелчков
    this.cap = 16384;
    this.mask = this.cap - 1;
    this.left = new Float32Array(this.cap);
    this.right = new Float32Array(this.cap);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.count = 0;
    this.quantumIdx = 0;
    this.lastAudibleQuantum = -1000;
    this.pendingUnderrunQuantum = -1;
    this.underrunCount = 0;
    this.quantaSinceReport = 0;

    this.port.onmessage = (event) => {
      const data = event.data;
      if (!data || !data.l || !data.r) return;
      const l = data.l;
      const r = data.r;
      const len = Math.min(l.length, r.length);
      if (this.pendingUnderrunQuantum >= 0) {
        if (this.quantumIdx - this.pendingUnderrunQuantum <= 200) {
          this.underrunCount += 1;
        }
        this.pendingUnderrunQuantum = -1;
      }
      // При переполнении подрезаем старые сэмплы, чтобы удерживать низкую задержку (< 120 мс)
      if (this.count + len > this.cap - 256) {
        const drop = Math.min(this.count, this.count + len - 4096);
        this.readIdx = (this.readIdx + drop) & this.mask;
        this.count -= drop;
      }
      for (let i = 0; i < len; i += 1) {
        this.left[this.writeIdx] = l[i];
        this.right[this.writeIdx] = r[i];
        this.writeIdx = (this.writeIdx + 1) & this.mask;
      }
      this.count += len;
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const outL = out[0];
    const outR = out[1] || out[0];
    const frames = outL.length;

    this.quantumIdx += 1;
    let quantumPeak = 0;
    let starved = false;

    for (let i = 0; i < frames; i += 1) {
      if (this.count > 0) {
        const sL = this.left[this.readIdx];
        const sR = this.right[this.readIdx];
        outL[i] = sL;
        outR[i] = sR;
        const absL = sL < 0 ? -sL : sL;
        const absR = sR < 0 ? -sR : sR;
        if (absL > quantumPeak) quantumPeak = absL;
        if (absR > quantumPeak) quantumPeak = absR;
        this.readIdx = (this.readIdx + 1) & this.mask;
        this.count -= 1;
      } else {
        outL[i] = 0;
        outR[i] = 0;
        starved = true;
      }
    }

    if (quantumPeak >= 0.002) {
      this.lastAudibleQuantum = this.quantumIdx;
    }
    if (
      starved &&
      this.pendingUnderrunQuantum < 0 &&
      this.quantumIdx - this.lastAudibleQuantum <= 20
    ) {
      this.pendingUnderrunQuantum = this.quantumIdx;
    }

    this.quantaSinceReport += 1;
    if (this.quantaSinceReport >= 375) {
      this.quantaSinceReport = 0;
      if (this.underrunCount > 0) {
        this.port.postMessage({ type: "stats", underruns: this.underrunCount });
        this.underrunCount = 0;
      }
    }
    return true;
  }
}
registerProcessor("andromeda-wasapi-loopback", WasapiLoopbackProcessor);
`;

interface ActiveNativeAudioPipeline {
  ctx: AudioContext;
  worklet: AudioWorkletNode | null;
  unlisten: () => void;
  workletBlobUrl: string | null;
  track: MediaStreamTrack;
  healthTicker: BackgroundTicker | null;
  workletUnderrunsInWindow: number;
  captureDiscontinuitiesInWindow: number;
  loopbackPeakDbInWindow: number;
}

let activePipeline: ActiveNativeAudioPipeline | null = null;
let audioPipelineGen = 0;

function decodeBase64StereoPcm16(b64: string): {
  l: Float32Array;
  r: Float32Array;
  rms: number;
  peak: number;
} | null {
  try {
    const bin = window.atob(b64);
    const byteLen = bin.length;
    if (byteLen < 4) return null;
    const bytes = new Uint8Array(byteLen);
    for (let i = 0; i < byteLen; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    const view = new DataView(bytes.buffer);
    const frames = Math.floor(byteLen / 4);
    const l = new Float32Array(frames);
    const r = new Float32Array(frames);
    let sumSq = 0;
    let peak = 0;
    for (let i = 0; i < frames; i += 1) {
      const sL = view.getInt16(i * 4, true) / 32768;
      const sR = view.getInt16(i * 4 + 2, true) / 32768;
      l[i] = sL;
      r[i] = sR;
      sumSq += sL * sL + sR * sR;
      const absL = sL < 0 ? -sL : sL;
      const absR = sR < 0 ? -sR : sR;
      if (absL > peak) peak = absL;
      if (absR > peak) peak = absR;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, frames * 2));
    return { l, r, rms, peak };
  } catch {
    return null;
  }
}

/**
 * Останавливает нативный WASAPI Loopback захват системного звука Windows
 * и освобождает AudioContext / AudioWorklet.
 */
export function stopNativeSystemAudioTrack(): void {
  audioPipelineGen += 1;
  const cur = activePipeline;
  activePipeline = null;
  latestLoopbackLevel = {
    active: false,
    rms: 0,
    rmsDb: -100,
    peakDb: -100,
    updatedAtMs: 0,
  };
  if (cur) {
    if (cur.healthTicker) {
      cur.healthTicker.stop();
      cur.healthTicker = null;
    }
    if (cur.worklet) {
      cur.worklet.port.onmessage = null;
    }
    try {
      cur.unlisten();
    } catch {
      // Игнорируем
    }
    try {
      cur.worklet?.disconnect();
    } catch {
      // Игнорируем
    }
    try {
      cur.track.stop();
    } catch {
      // Игнорируем
    }
    try {
      void cur.ctx.close();
    } catch {
      // Игнорируем
    }
    if (cur.workletBlobUrl) {
      try {
        URL.revokeObjectURL(cur.workletBlobUrl);
      } catch {
        // Игнорируем
      }
    }
  }
  void stopSystemAudioLoopback();
}

/**
 * Нативный захват игрового/системного звука Windows через Rust WASAPI Process Loopback.
 * При передаче `targetPid` захватывает только дерево процессов выбранного окна игры,
 * иначе — системный звук со строгим исключением процесса самой Andromeda (защита от эха).
 */
export async function startNativeSystemAudioTrack(
  targetPid?: number | null
): Promise<{ track: MediaStreamTrack; info: SystemAudioStartInfo } | null> {
  if (!isTauriRuntime()) return null;
  if (typeof AudioContext === "undefined" || typeof AudioWorkletNode === "undefined") {
    return null;
  }

  stopNativeSystemAudioTrack();
  const startGen = ++audioPipelineGen;

  let ctx: AudioContext | null = null;
  let workletBlobUrl: string | null = null;
  let unlisten: (() => void) | null = null;

  const isStale = () => startGen !== audioPipelineGen;

  try {
    ctx = new AudioContext({
      sampleRate: 48_000,
      latencyHint: "interactive",
    });
    if (ctx.state === "suspended") {
      await ctx.resume();
    }
    if (isStale()) {
      throw new Error("WASAPI loopback startup cancelled");
    }

    const blob = new Blob([WORKLET_PROCESSOR_CODE], {
      type: "application/javascript",
    });
    workletBlobUrl = URL.createObjectURL(blob);
    await ctx.audioWorklet.addModule(workletBlobUrl);
    if (isStale()) {
      throw new Error("WASAPI loopback startup cancelled");
    }

    const worklet = new AudioWorkletNode(ctx, "andromeda-wasapi-loopback", {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    const dest = ctx.createMediaStreamDestination();
    dest.channelCount = 2;
    worklet.connect(dest);

    const track = dest.stream.getAudioTracks()[0];
    if (!track) {
      throw new Error("MediaStreamAudioDestinationNode returned no audio track");
    }

    worklet.port.onmessage = (
      event: MessageEvent<{ type?: string; underruns?: number }>
    ) => {
      if (
        activePipeline &&
        activePipeline.worklet === worklet &&
        event.data?.type === "stats" &&
        typeof event.data.underruns === "number" &&
        event.data.underruns > 0
      ) {
        activePipeline.workletUnderrunsInWindow += event.data.underruns;
      }
    };

    unlisten = await onSystemAudioPcm((payload) => {
      const cur = activePipeline;
      if (!cur || cur.worklet !== worklet) return;
      if (
        typeof payload.captureUnderruns === "number" &&
        payload.captureUnderruns > 0
      ) {
        cur.captureDiscontinuitiesInWindow += payload.captureUnderruns;
      }
      const decoded = decodeBase64StereoPcm16(payload.pcmB64);
      if (!decoded) return;
      const rmsDb = ampToDb(decoded.rms);
      const peakDb = ampToDb(decoded.peak);
      latestLoopbackLevel = {
        active: true,
        rms: decoded.rms,
        rmsDb,
        peakDb,
        updatedAtMs: performance.now(),
      };
      if (peakDb > cur.loopbackPeakDbInWindow) {
        cur.loopbackPeakDbInWindow = peakDb;
      }
      worklet.port.postMessage(
        { l: decoded.l, r: decoded.r },
        [decoded.l.buffer, decoded.r.buffer]
      );
    });

    const info = await startSystemAudioLoopback(targetPid);
    if (isStale()) {
      void stopSystemAudioLoopback();
      throw new Error("WASAPI loopback startup cancelled");
    }
    if (!info) {
      throw new Error("Rust WASAPI Process Loopback unavailable");
    }

    const pipeline: ActiveNativeAudioPipeline = {
      ctx,
      worklet,
      unlisten,
      workletBlobUrl,
      track,
      healthTicker: null,
      workletUnderrunsInWindow: 0,
      captureDiscontinuitiesInWindow: 0,
      loopbackPeakDbInWindow: -100,
    };

    pipeline.healthTicker = startBackgroundInterval(() => {
      if (activePipeline !== pipeline) return;
      const captureDisc = pipeline.captureDiscontinuitiesInWindow;
      const audioUnderruns = pipeline.workletUnderrunsInWindow + captureDisc;
      const loopbackPeakDb = pipeline.loopbackPeakDbInWindow;
      pipeline.workletUnderrunsInWindow = 0;
      pipeline.captureDiscontinuitiesInWindow = 0;
      pipeline.loopbackPeakDbInWindow = -100;

      const micHealth = loopbackMicHealthProvider?.() ?? {
        micPeakDb: -100,
        loopbackLeakDetected: false,
      };
      const level =
        audioUnderruns > 0 || micHealth.loopbackLeakDetected ? "WARN" : "INFO";
      blackBox.logRustAudio(
        level,
        `Loopback audio health: audio_underruns=${audioUnderruns} capture_discontinuities=${captureDisc} loopback_peak_db=${loopbackPeakDb.toFixed(1)} mic_peak_db=${micHealth.micPeakDb.toFixed(1)} loopback_leak_detected=${micHealth.loopbackLeakDetected}`
      );
    }, LOOPBACK_HEALTH_LOG_INTERVAL_MS);

    latestLoopbackLevel = {
      active: true,
      rms: 0,
      rmsDb: -100,
      peakDb: -100,
      updatedAtMs: performance.now(),
    };
    activePipeline = pipeline;

    track.addEventListener(
      "ended",
      () => {
        if (activePipeline?.track === track) {
          stopNativeSystemAudioTrack();
        }
      },
      { once: true }
    );

    return { track, info };
  } catch (err) {
    console.warn("[SystemAudio] Native WASAPI fallback unavailable:", err);
    if (unlisten) {
      try {
        unlisten();
      } catch {
        // Игнорируем
      }
    }
    if (ctx) {
      try {
        void ctx.close();
      } catch {
        // Игнорируем
      }
    }
    if (workletBlobUrl) {
      try {
        URL.revokeObjectURL(workletBlobUrl);
      } catch {
        // Игнорируем
      }
    }
    void stopSystemAudioLoopback();
    return null;
  }
}
