import rnnoiseWasmUrl from "@shiguredo/rnnoise-wasm/rnnoise.wasm?url";
import rnnoiseWorkletUrl from "./rnnoiseWorklet.ts?worker&url";
import { blackBox, formatDiagnosticError } from "../diagnostics/blackBox";

const PROCESSOR_NAME = "andromeda-rnnoise-processor";
const loadedContexts = new WeakMap<AudioContext, Promise<boolean>>();
let sharedWasmModulePromise: Promise<WebAssembly.Module> | null = null;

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

/**
 * Загружает и компилирует бинарный `.wasm` RNNoise один раз за сессию приложения
 * (без 4.8 МБ base64 внутри JS-ворклета), после чего передаёт готовый `WebAssembly.Module`
 * в `AudioWorkletNode` через `processorOptions`.
 */
async function ensureRnnoiseWasmModule(
  onDiagnosticError?: (message: string) => void
): Promise<WebAssembly.Module | null> {
  if (typeof WebAssembly === "undefined" || typeof fetch !== "function") {
    return null;
  }

  if (!sharedWasmModulePromise) {
    sharedWasmModulePromise = (async () => {
      const response = await fetch(rnnoiseWasmUrl);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} loading RNNoise WASM asset`);
      }
      if (typeof WebAssembly.compileStreaming === "function") {
        try {
          return await WebAssembly.compileStreaming(response.clone());
        } catch {
          // Фолбэк для кастомных протоколов Tauri без MIME application/wasm
        }
      }
      const bytes = await response.arrayBuffer();
      return WebAssembly.compile(bytes);
    })().catch((err) => {
      sharedWasmModulePromise = null;
      throw err;
    });
  }

  try {
    return await sharedWasmModulePromise;
  } catch (err) {
    const msg = formatDiagnosticError(err);
    blackBox.logVoice("WARN", `RNNoise WASM binary load/compile failed: ${msg}`);
    onDiagnosticError?.(msg);
    return null;
  }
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
        blackBox.logVoice(
          "WARN",
          `RNNoise AudioWorklet module load failed: ${formatDiagnosticError(err)}`
        );
        loadedContexts.delete(ctx);
        return false;
      });
    loadedContexts.set(ctx, pending);
  }

  return pending;
}

/**
 * Создаёт локальный узел нейросетевого шумоподавления RNNoise AI (AudioWorkletNode, 480 сэмплов @ 48 kHz).
 * При отсутствии поддержки AudioWorklet/WASM безопасно возвращает null.
 */
export async function createRnnoiseSuppressor(
  ctx: AudioContext,
  initialEnabled: boolean,
  onDiagnosticError?: (message: string) => void,
  jitterBufferMs = 0,
  onUnderrun?: (count: number) => void
): Promise<RnnoiseSuppressorHandle | null> {
  const [loaded, wasmModule] = await Promise.all([
    ensureWorkletModuleLoaded(ctx),
    ensureRnnoiseWasmModule(onDiagnosticError),
  ]);
  if (!loaded || !wasmModule || ctx.state === "closed") {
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
        wasmModule,
      },
    });

    let disposed = false;

    node.port.onmessage = (
      event: MessageEvent<{ type?: string; message?: string; count?: number }>
    ) => {
      if (event.data?.type === "error" && event.data.message) {
        blackBox.logVoice("WARN", `RNNoise WASM worklet error: ${event.data.message}`);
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
      blackBox.logVoice(
        "WARN",
        `RNNoise AudioWorklet processor error: ${formatDiagnosticError(ev)}`
      );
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
    const msg = formatDiagnosticError(err);
    blackBox.logVoice("WARN", `RNNoise AudioWorkletNode instantiation failed: ${msg}`);
    onDiagnosticError?.(msg);
    return null;
  }
}
