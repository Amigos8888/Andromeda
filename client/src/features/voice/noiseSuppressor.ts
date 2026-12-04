import rnnoiseWorkletUrl from "./rnnoiseWorklet.ts?worker&url";

const PROCESSOR_NAME = "andromeda-rnnoise-processor";
const loadedContexts = new WeakMap<AudioContext, Promise<boolean>>();

export interface RnnoiseSuppressorHandle {
  readonly node: AudioWorkletNode;
  setEnabled: (enabled: boolean) => void;
  dispose: () => void;
}

export function isRnnoiseWorkletSupported(ctx: AudioContext): boolean {
  return (
    typeof AudioWorkletNode !== "undefined" &&
    typeof WebAssembly !== "undefined" &&
    Boolean(ctx.audioWorklet) &&
    typeof ctx.audioWorklet.addModule === "function"
  );
}

async function ensureWorkletModuleLoaded(ctx: AudioContext): Promise<boolean> {
  if (!isRnnoiseWorkletSupported(ctx)) {
    return false;
  }

  let pending = loadedContexts.get(ctx);
  if (!pending) {
    pending = ctx.audioWorklet
      .addModule(rnnoiseWorkletUrl)
      .then(() => true)
      .catch((err) => {
        console.warn("[RNNoise] Failed to load AudioWorklet module:", err);
        loadedContexts.delete(ctx);
        return false;
      });
    loadedContexts.set(ctx, pending);
  }

  return pending;
}

/**
 * Создаёт локальный узел нейросетевого шумоподавления RNNoise AI (AudioWorkletNode, 480 сэмплов @ 48 kHz).
 * При отсутствии поддержки AudioWorklet/WASM безопасно возвращает null (без фолбэка на браузерный WebRTC NS).
 */
export async function createRnnoiseSuppressor(
  ctx: AudioContext,
  initialEnabled: boolean,
  onDiagnosticError?: (message: string) => void,
  jitterBufferMs = 0,
  onUnderrun?: (count: number) => void
): Promise<RnnoiseSuppressorHandle | null> {
  const loaded = await ensureWorkletModuleLoaded(ctx);
  if (!loaded || ctx.state === "closed") {
    return null;
  }

  try {
    const node = new AudioWorkletNode(ctx, PROCESSOR_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: "explicit",
      channelInterpretation: "speakers",
      processorOptions: {
        enabled: initialEnabled,
        jitterBufferMs,
      },
    });

    let disposed = false;

    node.port.onmessage = (
      event: MessageEvent<{ type?: string; message?: string; count?: number }>
    ) => {
      if (event.data?.type === "error" && event.data.message) {
        console.warn("[RNNoise] WASM worklet error:", event.data.message);
        onDiagnosticError?.(event.data.message);
      } else if (
        event.data?.type === "underrun" &&
        typeof event.data.count === "number" &&
        event.data.count > 0
      ) {
        onUnderrun?.(event.data.count);
      }
    };

    node.onprocessorerror = (ev) => {
      console.warn("[RNNoise] AudioWorklet processor error:", ev);
      onDiagnosticError?.("AudioWorklet processor runtime error");
    };

    return {
      node,
      setEnabled: (enabled: boolean) => {
        if (disposed) return;
        try {
          node.port.postMessage({ type: "set-enabled", enabled });
        } catch {
          // Port already closed
        }
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        try {
          node.port.postMessage({ type: "dispose" });
        } catch {
          // Port already closed
        }
        try {
          node.disconnect();
        } catch {
          // Already disconnected
        }
        node.port.onmessage = null;
        node.onprocessorerror = null;
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[RNNoise] Unable to instantiate AudioWorkletNode:", msg);
    onDiagnosticError?.(msg);
    return null;
  }
}
