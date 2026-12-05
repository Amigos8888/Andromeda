import type { AudioSettings } from "../../types/app";
import {
  createRnnoiseSuppressor,
  type RnnoiseSuppressorHandle,
} from "./noiseSuppressor";

export const VOICE_DSP_DEFAULTS = {
  highPassHz: 80,
  highPassQ: 0.707,
  analyserFftSize: 256,
  analyserSmoothing: 0.4,
  compressorThresholdDb: -24,
  compressorKneeDb: 24,
  compressorRatio: 2.5,
  compressorAttackSec: 0.005,
  compressorReleaseSec: 0.16,
  noiseGateHoldMs: 400,
  noiseGateReleaseSec: 0.26,
  noiseGateHysteresisDb: 4,
  noiseGateFloorWithRnnoise: 0.08,
  noiseGateFloorDirect: 0.04,
} as const;

export interface VoiceDspChainOptions {
  /** Выходной узел графа (например, mutePttGain в audioEngine или processedDest в MicTestCard). */
  outputNodes: AudioNode[];
  onRnnoiseError?: (msg: string) => void;
  onRnnoiseUnderrun?: (count: number) => void;
  /** Возвращает true, если инициализация была отменена до завершения загрузки WASM. */
  isCancelled?: () => boolean;
}

export interface VoiceDspChain {
  readonly source: MediaStreamAudioSourceNode;
  readonly highPass: BiquadFilterNode;
  readonly rnnoise: RnnoiseSuppressorHandle | null;
  readonly analyser: AnalyserNode;
  readonly gateGain: GainNode;
  readonly compressor: DynamicsCompressorNode;
  isGateOpen(): boolean;
  applyStudioDspRouting(dspEnabled: boolean): void;
  updateNoiseSuppression(enabled: boolean): void;
  stepNoiseGate(
    db: number,
    nowMs: number,
    settings: Pick<
      AudioSettings,
      "noiseGateEnabled" | "noiseGateThresholdDb" | "noiseSuppression"
    >
  ): void;
  dispose(): void;
}

function safeDisconnect(node: AudioNode | null | undefined): void {
  if (!node) return;
  try {
    node.disconnect();
  } catch {
    // Узел уже отключён
  }
}

/**
 * Единая фабрика студийного DSP-графа микрофона (общая для `audioEngine.ts` и `MicTestCard.tsx`, Audit 8.3):
 * `source -> High-Pass 80 Hz -> [RNNoise AI WASM] -> Analyser + Smooth Noise Gate -> Compressor -> outputNodes`
 * с честным аппаратным байпасом Студийного DSP (`noiseGateEnabled === false`) и автоматическим отключением
 * браузерного `noiseSuppression` при активном RNNoise AI (Audit 4.1).
 */
export async function createVoiceDspChain(
  ctx: AudioContext,
  rawStream: MediaStream,
  settings: Pick<
    AudioSettings,
    "noiseSuppression" | "noiseGateEnabled" | "noiseGateThresholdDb"
  >,
  options: VoiceDspChainOptions
): Promise<VoiceDspChain | null> {
  const effectiveNs = settings.noiseSuppression ?? true;
  const source = ctx.createMediaStreamSource(rawStream);

  // 1. High-Pass фильтр 80 Hz — срезает низкочастотный гул ПК и вибрацию стола
  const highPass = ctx.createBiquadFilter();
  highPass.type = "highpass";
  highPass.frequency.value = VOICE_DSP_DEFAULTS.highPassHz;
  highPass.Q.value = VOICE_DSP_DEFAULTS.highPassQ;

  // 2. Нейросеть RNNoise AI (AudioWorkletNode, 480 сэмплов @ 48 kHz)
  const rnnoise = await createRnnoiseSuppressor(
    ctx,
    effectiveNs,
    options.onRnnoiseError,
    0,
    options.onRnnoiseUnderrun
  );

  if (options.isCancelled?.() || (ctx.state as AudioContextState) === "closed") {
    rnnoise?.dispose();
    safeDisconnect(source);
    safeDisconnect(highPass);
    return null;
  }

  // INVARIANT: Disable Chromium built-in WebRTC noiseSuppression whenever RNNoise AudioWorklet is active
  // to prevent double noise suppression (metallic voice distortion & swallowed consonants, Audit 4.1).
  const rawTrack = rawStream.getAudioTracks()[0];
  if (
    rnnoise &&
    effectiveNs &&
    rawTrack &&
    typeof rawTrack.applyConstraints === "function"
  ) {
    await rawTrack.applyConstraints({ noiseSuppression: false }).catch(() => {
      // Игнорируем ограничения конкретного аудиодрайвера
    });
  }

  // 3. Анализатор уровня для плавного Noise Gate и индикатора речи
  const analyser = ctx.createAnalyser();
  analyser.fftSize = VOICE_DSP_DEFAULTS.analyserFftSize;
  analyser.smoothingTimeConstant = VOICE_DSP_DEFAULTS.analyserSmoothing;

  // 4. Плавный Noise Gate (hold 400 мс, release 260 мс, мягкое ослабление вместо обрыва в ноль)
  const gateGain = ctx.createGain();
  const initialFloor = effectiveNs
    ? VOICE_DSP_DEFAULTS.noiseGateFloorWithRnnoise
    : VOICE_DSP_DEFAULTS.noiseGateFloorDirect;
  gateGain.gain.value = settings.noiseGateEnabled ? initialFloor : 1;

  // 5. Мягкий голосовой компрессор (threshold -24 dB, knee 24, ratio 2.5)
  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = VOICE_DSP_DEFAULTS.compressorThresholdDb;
  compressor.knee.value = VOICE_DSP_DEFAULTS.compressorKneeDb;
  compressor.ratio.value = VOICE_DSP_DEFAULTS.compressorRatio;
  compressor.attack.value = VOICE_DSP_DEFAULTS.compressorAttackSec;
  compressor.release.value = VOICE_DSP_DEFAULTS.compressorReleaseSec;

  let studioDspConnected: boolean | null = null;
  let gateOpen = !settings.noiseGateEnabled;
  let gateHoldUntil = 0;

  const connectOutputs = (from: AudioNode) => {
    for (const dest of options.outputNodes) {
      from.connect(dest);
    }
  };

  const applyStudioDspRouting = (dspEnabled: boolean) => {
    if (studioDspConnected === dspEnabled) return;
    studioDspConnected = dspEnabled;

    const rnnoiseNode = rnnoise?.node ?? null;
    safeDisconnect(source);
    safeDisconnect(highPass);
    safeDisconnect(rnnoiseNode);
    safeDisconnect(gateGain);
    safeDisconnect(compressor);

    if (dspEnabled) {
      source.connect(highPass);
      if (rnnoiseNode) {
        highPass.connect(rnnoiseNode);
        rnnoiseNode.connect(analyser);
        rnnoiseNode.connect(gateGain);
      } else {
        highPass.connect(analyser);
        highPass.connect(gateGain);
      }
      gateGain.connect(compressor);
      connectOutputs(compressor);
    } else {
      gateOpen = true;
      if (ctx.state !== "closed") {
        gateGain.gain.cancelScheduledValues(ctx.currentTime);
        gateGain.gain.setValueAtTime(1, ctx.currentTime);
      }
      if (rnnoiseNode) {
        source.connect(rnnoiseNode);
        rnnoiseNode.connect(analyser);
        connectOutputs(rnnoiseNode);
      } else {
        source.connect(analyser);
        connectOutputs(source);
      }
    }
  };

  const updateNoiseSuppression = (enabled: boolean) => {
    rnnoise?.setEnabled(enabled);
    const track = rawStream.getAudioTracks()[0];
    if (track && typeof track.applyConstraints === "function") {
      // При активном RNNoise встроенный браузерный NS всегда false (Audit 4.1)
      const browserNs = rnnoise ? false : enabled;
      void track.applyConstraints({ noiseSuppression: browserNs }).catch(() => {
        // Игнорируем ограничения драйвера
      });
    }
  };

  const stepNoiseGate = (
    db: number,
    nowMs: number,
    curSettings: Pick<
      AudioSettings,
      "noiseGateEnabled" | "noiseGateThresholdDb" | "noiseSuppression"
    >
  ) => {
    if (!curSettings.noiseGateEnabled || ctx.state === "closed") {
      if (!gateOpen && ctx.state !== "closed") {
        gateOpen = true;
        gateGain.gain.cancelScheduledValues(ctx.currentTime);
        gateGain.gain.setTargetAtTime(1, ctx.currentTime, 0.008);
      }
      return;
    }

    const baseThresh = curSettings.noiseGateThresholdDb;
    const threshold = gateOpen
      ? baseThresh - VOICE_DSP_DEFAULTS.noiseGateHysteresisDb
      : baseThresh;
    const floorGain = curSettings.noiseSuppression
      ? VOICE_DSP_DEFAULTS.noiseGateFloorWithRnnoise
      : VOICE_DSP_DEFAULTS.noiseGateFloorDirect;

    if (db >= threshold) {
      gateHoldUntil = nowMs + VOICE_DSP_DEFAULTS.noiseGateHoldMs;
      if (!gateOpen) {
        gateOpen = true;
        gateGain.gain.cancelScheduledValues(ctx.currentTime);
        gateGain.gain.setTargetAtTime(1, ctx.currentTime, 0.006);
      }
    } else if (gateOpen && nowMs > gateHoldUntil) {
      gateOpen = false;
      gateGain.gain.cancelScheduledValues(ctx.currentTime);
      gateGain.gain.setValueAtTime(gateGain.gain.value, ctx.currentTime);
      gateGain.gain.linearRampToValueAtTime(
        floorGain,
        ctx.currentTime + VOICE_DSP_DEFAULTS.noiseGateReleaseSec
      );
    }
  };

  const dispose = () => {
    rnnoise?.dispose();
    safeDisconnect(source);
    safeDisconnect(highPass);
    safeDisconnect(analyser);
    safeDisconnect(gateGain);
    safeDisconnect(compressor);
    studioDspConnected = null;
  };

  applyStudioDspRouting(Boolean(settings.noiseGateEnabled));

  return {
    source,
    highPass,
    rnnoise,
    analyser,
    gateGain,
    compressor,
    isGateOpen: () => gateOpen,
    applyStudioDspRouting,
    updateNoiseSuppression,
    stepNoiseGate,
    dispose,
  };
}
