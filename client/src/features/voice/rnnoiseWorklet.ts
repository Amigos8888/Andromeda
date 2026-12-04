import { Rnnoise, type DenoiseState } from "@shiguredo/rnnoise-wasm";

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: AudioWorkletNodeOptions);
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>
  ): boolean;
}

declare function registerProcessor(
  name: string,
  processorCtor: new (
    options?: AudioWorkletNodeOptions
  ) => AudioWorkletProcessor
): void;

declare const sampleRate: number;

const RNNOISE_FRAME_SIZE = 480;
const RNNOISE_TARGET_RATE = 48_000;
const PCM16_SCALE = 32768;
const INV_PCM16_SCALE = 1 / 32768;
const RING_CAPACITY = 16384; // ~340 мс при 48 кГц — кольцевой буфер без аллокаций
const RING_MASK = RING_CAPACITY - 1;

interface WorkletControlMessage {
  type?: "set-enabled" | "dispose";
  enabled?: boolean;
}

let sharedRnnoisePromise: Promise<Rnnoise> | null = null;

function loadRnnoiseInWorklet(): Promise<Rnnoise> {
  if (!sharedRnnoisePromise) {
    // @shiguredo/rnnoise-wasm checks for `window` or `WorkerGlobalScope`.
    // In AudioWorkletGlobalScope neither is defined, so expose WorkerGlobalScope safely.
    const g = globalThis as Record<string, unknown>;
    if (typeof g.WorkerGlobalScope === "undefined") {
      g.WorkerGlobalScope = globalThis.constructor;
    }
    sharedRnnoisePromise = Rnnoise.load().catch((err) => {
      sharedRnnoisePromise = null;
      throw err;
    });
  }
  return sharedRnnoisePromise;
}

class RnnoiseWorkletProcessor extends AudioWorkletProcessor {
  private denoiseState: DenoiseState | null = null;
  private enabled = true;
  private disposed = false;

  // Pre-allocated buffers — zero allocations inside process()
  private readonly frame48k = new Float32Array(RNNOISE_FRAME_SIZE);
  private frameFill = 0;

  private readonly outRing = new Float32Array(RING_CAPACITY);
  private outRead = 0;
  private outWrite = 0;
  private outCount = 0;

  // Плавный кольцевой джиттер-буфер для сглаживания микропауз при ресемплинге
  private readonly targetJitterSamples: number;
  private readonly maxRingFill: number;
  private primed = false;
  private lastOutSample = 0;
  private hasReceivedInput = false;
  private underrunCount = 0;
  private quantaSinceReport = 0;

  // Fractional resampling state for non-48kHz audio contexts (e.g. 44.1kHz Bluetooth/USB headsets)
  private readonly needsResample: boolean;
  private readonly upStep: number;
  private readonly downStep: number;
  private upPhase = 0;
  private downPhase = 0;
  private prevInSample = 0;
  private prevDenoisedSample = 0;

  constructor(options?: AudioWorkletNodeOptions) {
    super(options);

    const opts = options?.processorOptions as
      | { enabled?: boolean; jitterBufferMs?: number }
      | undefined;
    this.enabled = opts?.enabled !== false;

    const rate =
      typeof sampleRate === "number" && sampleRate > 0
        ? sampleRate
        : RNNOISE_TARGET_RATE;
    this.needsResample = Math.abs(rate - RNNOISE_TARGET_RATE) > 1;
    this.upStep = rate / RNNOISE_TARGET_RATE;
    this.downStep = RNNOISE_TARGET_RATE / rate;

    const requestedMs =
      typeof opts?.jitterBufferMs === "number" && Number.isFinite(opts.jitterBufferMs)
        ? Math.max(0, Math.min(140, opts.jitterBufferMs))
        : 0;
    this.targetJitterSamples =
      requestedMs > 0
        ? Math.min(RING_CAPACITY / 2, Math.round(rate * (requestedMs / 1000)))
        : 0;
    this.maxRingFill = Math.max(
      this.targetJitterSamples + 2048,
      Math.min(RING_CAPACITY - 256, 4096)
    );
    this.primed = this.targetJitterSamples === 0;

    this.port.onmessage = (event: MessageEvent<WorkletControlMessage>) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "set-enabled" && typeof msg.enabled === "boolean") {
        if (this.enabled !== msg.enabled) {
          this.enabled = msg.enabled;
          this.resetBuffers();
        }
      } else if (msg.type === "dispose") {
        this.dispose();
      }
    };

    void loadRnnoiseInWorklet()
      .then((rnnoise) => {
        if (this.disposed) return;
        this.denoiseState = rnnoise.createDenoiseState();
        this.port.postMessage({ type: "ready", frameSize: rnnoise.frameSize });
      })
      .catch((err) => {
        if (this.disposed) return;
        this.port.postMessage({
          type: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      });
  }

  private resetBuffers(): void {
    this.frameFill = 0;
    this.outRead = 0;
    this.outWrite = 0;
    this.outCount = 0;
    this.upPhase = 0;
    this.downPhase = 0;
    this.prevInSample = 0;
    this.prevDenoisedSample = 0;
    this.lastOutSample = 0;
    this.primed = this.targetJitterSamples === 0;
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.denoiseState) {
      try {
        this.denoiseState.destroy();
      } catch {
        // Ignore double-destroy
      }
      this.denoiseState = null;
    }
    this.resetBuffers();
  }

  private pushOutputSample(sample: number): void {
    if (this.outCount >= this.maxRingFill) {
      this.outRead = (this.outRead + 1) & RING_MASK;
      this.outCount -= 1;
    }
    this.outRing[this.outWrite] = sample;
    this.outWrite = (this.outWrite + 1) & RING_MASK;
    this.outCount += 1;
  }

  private processFullFrame48k(): void {
    const state = this.denoiseState;
    if (!state) return;

    state.processFrame(this.frame48k);

    if (!this.needsResample) {
      for (let i = 0; i < RNNOISE_FRAME_SIZE; i += 1) {
        const s = (this.frame48k[i] ?? 0) * INV_PCM16_SCALE;
        this.pushOutputSample(s);
      }
    } else {
      const step = this.downStep;
      let phase = this.downPhase;
      let prev = this.prevDenoisedSample;
      for (let i = 0; i < RNNOISE_FRAME_SIZE; i += 1) {
        const cur = (this.frame48k[i] ?? 0) * INV_PCM16_SCALE;
        while (phase < 1.0) {
          this.pushOutputSample(prev + (cur - prev) * phase);
          phase += step;
        }
        phase -= 1.0;
        prev = cur;
      }
      this.downPhase = phase;
      this.prevDenoisedSample = prev;
    }

    this.frameFill = 0;
  }

  private drainToOutput(outputChannel: Float32Array): void {
    const len = outputChannel.length;

    if (!this.primed) {
      if (this.outCount >= this.targetJitterSamples + len) {
        this.primed = true;
      } else {
        outputChannel.fill(0);
        return;
      }
    }

    if (this.outCount >= len) {
      let last = this.lastOutSample;
      for (let i = 0; i < len; i += 1) {
        last = this.outRing[this.outRead] ?? 0;
        outputChannel[i] = last;
        this.outRead = (this.outRead + 1) & RING_MASK;
      }
      this.outCount -= len;
      this.lastOutSample = last;
    } else {
      // Плавное затухание без резкого щелчка при кратковременном underrun
      let i = 0;
      let last = this.lastOutSample;
      while (this.outCount > 0 && i < len) {
        last = this.outRing[this.outRead] ?? 0;
        outputChannel[i] = last;
        this.outRead = (this.outRead + 1) & RING_MASK;
        this.outCount -= 1;
        i += 1;
      }
      for (; i < len; i += 1) {
        last *= 0.85;
        outputChannel[i] = last;
      }
      this.lastOutSample = last;
      if (this.targetJitterSamples > 0) {
        this.underrunCount += 1;
        this.primed = false;
      }
    }
  }

  private maybeReportUnderruns(): void {
    this.quantaSinceReport += 1;
    if (this.quantaSinceReport >= 375) {
      this.quantaSinceReport = 0;
      if (this.underrunCount > 0) {
        this.port.postMessage({ type: "underrun", count: this.underrunCount });
        this.underrunCount = 0;
      }
    }
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (this.disposed) {
      return false;
    }

    const inputChannel = inputs[0]?.[0];
    const outputChannel = outputs[0]?.[0];
    if (!outputChannel) {
      return true;
    }

    if (!inputChannel || inputChannel.length === 0) {
      if (this.hasReceivedInput) {
        this.underrunCount += 1;
      }
      outputChannel.fill(0);
      this.maybeReportUnderruns();
      return true;
    }
    this.hasReceivedInput = true;

    const len = inputChannel.length;

    // Bypass cleanly when disabled or while WASM finishes initializing
    if (!this.enabled || !this.denoiseState) {
      if (this.targetJitterSamples > 0) {
        for (let i = 0; i < len; i += 1) {
          this.pushOutputSample(inputChannel[i] ?? 0);
        }
        this.drainToOutput(outputChannel);
      } else {
        outputChannel.set(inputChannel);
      }
      this.maybeReportUnderruns();
      return true;
    }

    if (!this.needsResample) {
      for (let i = 0; i < len; i += 1) {
        this.frame48k[this.frameFill] = (inputChannel[i] ?? 0) * PCM16_SCALE;
        this.frameFill += 1;
        if (this.frameFill === RNNOISE_FRAME_SIZE) {
          this.processFullFrame48k();
        }
      }
    } else {
      const step = this.upStep;
      let phase = this.upPhase;
      let prev = this.prevInSample;
      for (let i = 0; i < len; i += 1) {
        const cur = inputChannel[i] ?? 0;
        while (phase < 1.0) {
          const interp = prev + (cur - prev) * phase;
          this.frame48k[this.frameFill] = interp * PCM16_SCALE;
          this.frameFill += 1;
          if (this.frameFill === RNNOISE_FRAME_SIZE) {
            this.processFullFrame48k();
          }
          phase += step;
        }
        phase -= 1.0;
        prev = cur;
      }
      this.upPhase = phase;
      this.prevInSample = prev;
    }

    this.drainToOutput(outputChannel);
    this.maybeReportUnderruns();
    return true;
  }
}

registerProcessor("andromeda-rnnoise-processor", RnnoiseWorkletProcessor);
