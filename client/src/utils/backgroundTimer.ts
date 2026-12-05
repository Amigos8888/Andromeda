export interface BackgroundTicker {
  stop: () => void;
}

interface WorkerTimerEntry {
  callback: () => void;
  intervalMs: number;
  fallbackHandle: number | null;
}

const SHARED_WORKER_SOURCE = `
  const timers = new Map();
  self.onmessage = function(ev) {
    const msg = ev.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "start" && typeof msg.id === "number" && typeof msg.intervalMs === "number") {
      const prev = timers.get(msg.id);
      if (prev !== undefined) clearInterval(prev);
      const handle = setInterval(function() {
        self.postMessage(msg.id);
      }, msg.intervalMs);
      timers.set(msg.id, handle);
      return;
    }
    if (msg.type === "stop" && typeof msg.id === "number") {
      const handle = timers.get(msg.id);
      if (handle !== undefined) {
        clearInterval(handle);
        timers.delete(msg.id);
      }
      return;
    }
    if (msg.type === "shutdown") {
      timers.forEach(function(handle) { clearInterval(handle); });
      timers.clear();
      self.close();
    }
  };
`;

let sharedWorker: Worker | null = null;
let sharedBlobUrl: string | null = null;
let workerFailed = false;
let nextTimerId = 1;
const entries = new Map<number, WorkerTimerEntry>();

function disposeSharedWorker(): void {
  if (sharedWorker) {
    try {
      sharedWorker.postMessage({ type: "shutdown" });
      sharedWorker.terminate();
    } catch {
      // Игнорируем ошибку остановки воркера
    }
    sharedWorker = null;
  }
  if (sharedBlobUrl) {
    try {
      URL.revokeObjectURL(sharedBlobUrl);
    } catch {
      // Игнорируем
    }
    sharedBlobUrl = null;
  }
}

function migrateEntriesToFallback(): void {
  workerFailed = true;
  disposeSharedWorker();
  if (typeof window === "undefined") return;
  for (const entry of entries.values()) {
    if (entry.fallbackHandle === null) {
      entry.fallbackHandle = window.setInterval(entry.callback, entry.intervalMs);
    }
  }
}

function ensureSharedWorker(): Worker | null {
  if (workerFailed) return null;
  if (sharedWorker) return sharedWorker;

  if (
    typeof Worker === "undefined" ||
    typeof Blob === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    workerFailed = true;
    return null;
  }

  try {
    sharedBlobUrl = URL.createObjectURL(
      new Blob([SHARED_WORKER_SOURCE], { type: "application/javascript" })
    );
    const worker = new Worker(sharedBlobUrl);
    worker.onmessage = (ev: MessageEvent<number>) => {
      const id = ev.data;
      const entry = entries.get(id);
      if (entry) {
        entry.callback();
      }
    };
    worker.onerror = () => {
      migrateEntriesToFallback();
    };
    sharedWorker = worker;
    return worker;
  } catch {
    workerFailed = true;
    disposeSharedWorker();
    return null;
  }
}

export interface BackgroundIntervalOptions {
  /**
   * Разрешает высокочастотный интервал (от 20 мс) для аудио-обработки
   * реального времени (VAD / Noise Gate @ 20 Гц), снимая общий зажим 250 мс.
   */
  allowHighFrequency?: boolean;
}

/**
 * Создаёт интервальный таймер на базе ЕДИНОГО общего Web Worker (с фолбэком на window.setInterval).
 * Мультиплексирование в один воркер экономит сотни мегабайт RAM в WebView2 (не создаются
 * отдельные V8-изоляты на каждый таймер), сохраняя нетроттлящиеся тики в фоновом режиме.
 */
export function startBackgroundInterval(
  callback: () => void,
  intervalMs: number,
  options?: BackgroundIntervalOptions
): BackgroundTicker {
  const minIntervalMs = options?.allowHighFrequency ? 20 : 250;
  const safeInterval = Math.max(minIntervalMs, Math.round(intervalMs));
  const id = nextTimerId++;
  let stopped = false;

  const entry: WorkerTimerEntry = {
    callback,
    intervalMs: safeInterval,
    fallbackHandle: null,
  };
  entries.set(id, entry);

  const worker = ensureSharedWorker();
  if (worker) {
    try {
      worker.postMessage({ type: "start", id, intervalMs: safeInterval });
    } catch {
      migrateEntriesToFallback();
    }
  } else if (typeof window !== "undefined") {
    entry.fallbackHandle = window.setInterval(callback, safeInterval);
  }

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      const existing = entries.get(id);
      if (!existing) return;
      entries.delete(id);

      if (existing.fallbackHandle !== null && typeof window !== "undefined") {
        window.clearInterval(existing.fallbackHandle);
        existing.fallbackHandle = null;
      }

      if (sharedWorker) {
        try {
          sharedWorker.postMessage({ type: "stop", id });
        } catch {
          // Игнорируем
        }
      }

      if (entries.size === 0) {
        disposeSharedWorker();
      }
    },
  };
}
