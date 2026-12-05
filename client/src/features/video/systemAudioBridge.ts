import {
  isTauriRuntime,
  onSystemAudioError,
  startSystemAudioLoopback,
  stopSystemAudioLoopback,
  type SystemAudioStartInfo,
} from "../../services/tauriBridge";
import {
  startBackgroundInterval,
  type BackgroundTicker,
} from "../../utils/backgroundTimer";
import { blackBox, formatDiagnosticError } from "../diagnostics/blackBox";

const LOOPBACK_HEALTH_LOG_INTERVAL_MS = 15_000;
const PCM_PACKET_HEADER_LEN = 16;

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

// INVARIANT: System audio AudioWorklet receives raw binary Int16 PCM ArrayBuffers (Transferable)
// via binary tauri::ipc::Channel and maintains a 48 ms low-latency ring buffer with smooth
// fractional drift compensation (Audit 2.3 & 3.5).
const WORKLET_PROCESSOR_CODE = `
class WasapiLoopbackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    // Низколатентный кольцевой стерео-буфер: целевая подушка 48 мс (2304 сэмпла @ 48 кГц),
    // максимум 8192 сэмпла (~170 мс) с мягкой компенсацией дрейфа +-0.2% и кроссфейдом (Audit 3.5).
    this.cap = 8192;
    this.mask = this.cap - 1;
    this.targetFill = 2304; // 48 ms @ 48 kHz
    this.hardMaxFill = 4608; // 96 ms hard ceiling -> smooth trim back to 48 ms
    this.left = new Float32Array(this.cap);
    this.right = new Float32Array(this.cap);
    this.readPos = 0.0;
    this.writeIdx = 0;
    this.count = 0;
    this.quantumIdx = 0;
    this.lastAudibleQuantum = -1000;
    this.pendingUnderrunQuantum = -1;
    this.underrunCount = 0;
    this.quantaSinceStatsReport = 0;
    this.quantaSinceLevelReport = 0;
    this.levelSumSq = 0;
    this.levelSamples = 0;
    this.levelPeak = 0;
    this.lastOutL = 0;
    this.lastOutR = 0;

    this.port.onmessage = (event) => {
      const data = event.data;
      if (!data || !data.pcm) return;
      const view = new DataView(data.pcm);
      const frames = Math.floor(data.pcm.byteLength / 4);
      if (frames <= 0) return;

      if (this.pendingUnderrunQuantum >= 0) {
        if (this.quantumIdx - this.pendingUnderrunQuantum <= 200) {
          this.underrunCount += 1;
        }
        this.pendingUnderrunQuantum = -1;
      }

      // При накоплении > 96 мс мягко сокращаем буфер обратно до целевых 48 мс с 48-сэмпловым кроссфейдом
      if (this.count + frames > this.hardMaxFill) {
        const drop = Math.min(this.count, this.count + frames - this.targetFill);
        if (drop > 0) {
          const oldIdx = Math.floor(this.readPos) & this.mask;
          const prevL = this.left[oldIdx];
          const prevR = this.right[oldIdx];
          this.readPos = (this.readPos + drop) % this.cap;
          this.count = Math.max(0, this.count - drop);
          const fadeLen = Math.min(48, this.count);
          const startIdx = Math.floor(this.readPos) & this.mask;
          for (let f = 0; f < fadeLen; f += 1) {
            const idx = (startIdx + f) & this.mask;
            const alpha = (f + 1) / (fadeLen + 1);
            this.left[idx] = prevL * (1 - alpha) + this.left[idx] * alpha;
            this.right[idx] = prevR * (1 - alpha) + this.right[idx] * alpha;
          }
        }
      }

      const maxWritable = this.cap - 4 - this.count;
      const toWrite = Math.min(frames, Math.max(0, maxWritable));
      for (let i = 0; i < toWrite; i += 1) {
        const sL = view.getInt16(i * 4, true) / 32768;
        const sR = view.getInt16(i * 4 + 2, true) / 32768;
        this.left[this.writeIdx] = sL;
        this.right[this.writeIdx] = sR;
        this.writeIdx = (this.writeIdx + 1) & this.mask;
      }
      this.count += toWrite;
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

    // Плавная компенсация дрейфа тактовых генераторов WASAPI <-> AudioContext (+-0.2%)
    const err = this.count - this.targetFill;
    let step = 1.0;
    if (this.count >= 256) {
      const adj = Math.max(-0.002, Math.min(0.002, err * 0.0000015));
      step = 1.0 + adj;
    }

    for (let i = 0; i < frames; i += 1) {
      if (this.count >= 2) {
        const idx0 = Math.floor(this.readPos) & this.mask;
        const idx1 = (idx0 + 1) & this.mask;
        const frac = this.readPos - Math.floor(this.readPos);
        const sL = this.left[idx0] * (1 - frac) + this.left[idx1] * frac;
        const sR = this.right[idx0] * (1 - frac) + this.right[idx1] * frac;
        outL[i] = sL;
        outR[i] = sR;
        this.lastOutL = sL;
        this.lastOutR = sR;
        const absL = sL < 0 ? -sL : sL;
        const absR = sR < 0 ? -sR : sR;
        if (absL > quantumPeak) quantumPeak = absL;
        if (absR > quantumPeak) quantumPeak = absR;
        this.levelSumSq += sL * sL + sR * sR;
        this.levelSamples += 2;
        if (absL > this.levelPeak) this.levelPeak = absL;
        if (absR > this.levelPeak) this.levelPeak = absR;

        const prevFloor = Math.floor(this.readPos);
        this.readPos += step;
        const nextFloor = Math.floor(this.readPos);
        const consumed = nextFloor - prevFloor;
        if (consumed > 0) {
          this.count = Math.max(0, this.count - consumed);
        }
        if (this.readPos >= this.cap) {
          this.readPos -= this.cap;
        }
      } else {
        // Мягкое затухание в ноль на недозаполнении (без щелчка)
        this.lastOutL *= 0.85;
        this.lastOutR *= 0.85;
        outL[i] = this.lastOutL;
        outR[i] = this.lastOutR;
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

    this.quantaSinceLevelReport += 1;
    if (this.quantaSinceLevelReport >= 36) {
      this.quantaSinceLevelReport = 0;
      const rms =
        this.levelSamples > 0
          ? Math.sqrt(this.levelSumSq / this.levelSamples)
          : 0;
      this.port.postMessage({
        type: "level",
        rms,
        peak: this.levelPeak,
      });
      this.levelSumSq = 0;
      this.levelSamples = 0;
      this.levelPeak = 0;
    }

    this.quantaSinceStatsReport += 1;
    if (this.quantaSinceStatsReport >= 375) {
      this.quantaSinceStatsReport = 0;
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
  unlistenError: () => void;
  workletBlobUrl: string | null;
  track: MediaStreamTrack;
  healthTicker: BackgroundTicker | null;
  workletUnderrunsInWindow: number;
  captureDiscontinuitiesInWindow: number;
  loopbackPeakDbInWindow: number;
}

let activePipeline: ActiveNativeAudioPipeline | null = null;
let audioPipelineGen = 0;

/**
 * Обновляет устройство вывода и/или пробуждает AudioContext системного звука
 * при переключении аудиоустройств в Windows (Audit 4.3 & 4.6).
 */
export async function syncSystemAudioContextAfterDeviceChange(
  deviceId?: string
): Promise<void> {
  const cur = activePipeline;
  if (!cur) return;
  try {
    const ctxWithSink = cur.ctx as AudioContext & {
      setSinkId?: (id: string) => Promise<void>;
    };
    if (typeof deviceId === "string" && typeof ctxWithSink.setSinkId === "function") {
      await ctxWithSink.setSinkId(deviceId);
    }
  } catch {
    // Игнорируем — виртуальный MediaStreamDestination не зависит от физического sink
  }
  try {
    if (cur.ctx.state === "suspended") {
      await cur.ctx.resume();
    }
  } catch {
    // Игнорируем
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
      cur.unlistenError();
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
 * Нативный захват игрового/системного звука Windows через Rust WASAPI Process Loopback
 * с бинарным IPC-каналом `tauri::ipc::Channel` и zero-copy Transferable ArrayBuffer.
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
  let unlistenError: (() => void) | null = null;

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
      event: MessageEvent<{
        type?: string;
        underruns?: number;
        rms?: number;
        peak?: number;
      }>
    ) => {
      const cur = activePipeline;
      if (!cur || cur.worklet !== worklet) return;
      if (
        event.data?.type === "stats" &&
        typeof event.data.underruns === "number" &&
        event.data.underruns > 0
      ) {
        cur.workletUnderrunsInWindow += event.data.underruns;
      } else if (event.data?.type === "level") {
        const rms = typeof event.data.rms === "number" ? event.data.rms : 0;
        const peak = typeof event.data.peak === "number" ? event.data.peak : 0;
        const rmsDb = ampToDb(rms);
        const peakDb = ampToDb(peak);
        latestLoopbackLevel = {
          active: true,
          rms,
          rmsDb,
          peakDb,
          updatedAtMs: performance.now(),
        };
        if (peakDb > cur.loopbackPeakDbInWindow) {
          cur.loopbackPeakDbInWindow = peakDb;
        }
      }
    };

    unlistenError = await onSystemAudioError(({ reason }) => {
      blackBox.logRustAudio(
        "ERROR",
        `WASAPI loopback reported fatal error: ${reason}`
      );
    });

    const onBinaryPcm = (raw: ArrayBuffer) => {
      const cur = activePipeline;
      if (!cur || cur.worklet !== worklet || raw.byteLength <= PCM_PACKET_HEADER_LEN) {
        return;
      }
      const view = new DataView(raw);
      // Magic "ANDA" (0x41 0x4E 0x44 0x41)
      if (
        view.getUint8(0) !== 0x41 ||
        view.getUint8(1) !== 0x4e ||
        view.getUint8(2) !== 0x44 ||
        view.getUint8(3) !== 0x41
      ) {
        return;
      }
      const captureUnderruns = view.getUint16(14, true);
      if (captureUnderruns > 0) {
        cur.captureDiscontinuitiesInWindow += captureUnderruns;
      }
      const pcmBuf = raw.slice(PCM_PACKET_HEADER_LEN);
      if (pcmBuf.byteLength < 4) return;
      worklet.port.postMessage({ pcm: pcmBuf }, [pcmBuf]);
    };

    const info = await startSystemAudioLoopback(targetPid, onBinaryPcm);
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
      unlistenError,
      workletBlobUrl,
      track,
      healthTicker: null,
      workletUnderrunsInWindow: 0,
      captureDiscontinuitiesInWindow: 0,
      loopbackPeakDbInWindow: -100,
    };

    pipeline.healthTicker = startBackgroundInterval(() => {
      if (activePipeline !== pipeline) return;
      // Watchdog: если WebView2 перевёл AudioContext в suspended — мягко возвращаем его в running (Audit 4.6)
      if (pipeline.ctx.state === "suspended") {
        void pipeline.ctx.resume().catch(() => {});
      }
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
    blackBox.logRustAudio(
      "WARN",
      `Native WASAPI fallback unavailable: ${formatDiagnosticError(err)}`
    );
    if (unlistenError) {
      try {
        unlistenError();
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
