import { blackBox } from "../diagnostics/blackBox";
import { isAndroidPlatform } from "../mobile/platform";
import {
  isTauriRuntime,
  onSystemAudioPcm,
  startSystemAudioLoopback,
  stopSystemAudioLoopback,
} from "../../services/tauriBridge";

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

    this.port.onmessage = (event) => {
      const data = event.data;
      if (!data || !data.l || !data.r) return;
      const l = data.l;
      const r = data.r;
      const len = Math.min(l.length, r.length);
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

    for (let i = 0; i < frames; i += 1) {
      if (this.count > 0) {
        outL[i] = this.left[this.readIdx];
        outR[i] = this.right[this.readIdx];
        this.readIdx = (this.readIdx + 1) & this.mask;
        this.count -= 1;
      } else {
        outL[i] = 0;
        outR[i] = 0;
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
}

let activePipeline: ActiveNativeAudioPipeline | null = null;

function decodeBase64StereoPcm16(b64: string): {
  l: Float32Array;
  r: Float32Array;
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
    for (let i = 0; i < frames; i += 1) {
      l[i] = view.getInt16(i * 4, true) / 32768;
      r[i] = view.getInt16(i * 4 + 2, true) / 32768;
    }
    return { l, r };
  } catch {
    return null;
  }
}

/**
 * Останавливает нативный WASAPI Loopback захват системного звука Windows
 * и освобождает AudioContext / AudioWorklet.
 */
export function stopNativeSystemAudioTrack(): void {
  const cur = activePipeline;
  activePipeline = null;
  if (cur) {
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
 * Нативный fallback захвата системного звука Windows через Rust WASAPI Shared Loopback.
 * Возвращает живой stereo 48 kHz MediaStreamTrack без повторного вызова getDisplayMedia.
 */
export async function startNativeSystemAudioTrack(): Promise<MediaStreamTrack | null> {
  if (!isTauriRuntime() || isAndroidPlatform()) return null;
  if (typeof AudioContext === "undefined" || typeof AudioWorkletNode === "undefined") {
    return null;
  }

  stopNativeSystemAudioTrack();

  let ctx: AudioContext | null = null;
  let workletBlobUrl: string | null = null;
  let unlisten: (() => void) | null = null;

  try {
    ctx = new AudioContext({
      sampleRate: 48_000,
      latencyHint: "interactive",
    });
    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    const blob = new Blob([WORKLET_PROCESSOR_CODE], {
      type: "application/javascript",
    });
    workletBlobUrl = URL.createObjectURL(blob);
    await ctx.audioWorklet.addModule(workletBlobUrl);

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

    unlisten = await onSystemAudioPcm((payload) => {
      if (!activePipeline || activePipeline.worklet !== worklet) return;
      const decoded = decodeBase64StereoPcm16(payload.pcmB64);
      if (!decoded) return;
      worklet.port.postMessage(decoded, [decoded.l.buffer, decoded.r.buffer]);
    });

    const info = await startSystemAudioLoopback();
    if (!info) {
      throw new Error("Rust WASAPI loopback unavailable");
    }

    activePipeline = {
      ctx,
      worklet,
      unlisten,
      workletBlobUrl,
      track,
    };

    track.addEventListener("ended", () => {
      if (activePipeline?.track === track) {
        stopNativeSystemAudioTrack();
      }
    });

    blackBox.logEvent("SYSTEM_AUDIO_WASAPI_FALLBACK_STARTED", {
      sampleRate: info.sampleRate,
      channels: info.channels,
      sourceSampleRate: info.sourceSampleRate,
      sourceChannels: info.sourceChannels,
    });

    return track;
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
