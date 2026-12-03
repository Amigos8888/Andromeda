export interface BackgroundTicker {
  stop: () => void;
}

/**
 * Создаёт интервальный таймер на базе изолированного Web Worker (с фолбэком на window.setInterval).
 * В WebView2 / Chromium таймеры `window.setInterval` на скрытых/свёрнутых в трей окнах
 * подвергаются агрессивному троттлингу (IntensiveWakeUpThrottling до 1 тика в 60 сек),
 * тогда как выделенный Web Worker продолжает тикать строго по расписанию без ложных
 * разрывов Nostr-релеев и просадок watchdog трансляции экрана.
 */
export function startBackgroundInterval(
  callback: () => void,
  intervalMs: number
): BackgroundTicker {
  const safeInterval = Math.max(250, Math.round(intervalMs));

  if (
    typeof Worker !== "undefined" &&
    typeof Blob !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  ) {
    let worker: Worker | null = null;
    let blobUrl: string | null = null;
    try {
      const source = `
        let timer = null;
        self.onmessage = function(ev) {
          if (ev.data === "stop") {
            if (timer !== null) { clearInterval(timer); timer = null; }
            self.close();
            return;
          }
          if (typeof ev.data === "number" && ev.data > 0) {
            if (timer !== null) clearInterval(timer);
            timer = setInterval(function() { self.postMessage(1); }, ev.data);
          }
        };
      `;
      blobUrl = URL.createObjectURL(
        new Blob([source], { type: "application/javascript" })
      );
      worker = new Worker(blobUrl);
      let stopped = false;
      worker.onmessage = () => {
        if (!stopped) {
          callback();
        }
      };
      worker.onerror = () => {
        // При неожиданной ошибке воркера ниже переключимся не требуется,
        // если воркер упал при создании — попадём в catch.
      };
      worker.postMessage(safeInterval);

      return {
        stop: () => {
          if (stopped) return;
          stopped = true;
          if (worker) {
            try {
              worker.postMessage("stop");
              worker.terminate();
            } catch {
              // Игнорируем ошибку остановки воркера
            }
            worker = null;
          }
          if (blobUrl) {
            try {
              URL.revokeObjectURL(blobUrl);
            } catch {
              // Игнорируем
            }
            blobUrl = null;
          }
        },
      };
    } catch {
      if (worker) {
        try {
          worker.terminate();
        } catch {
          // Игнорируем
        }
      }
      if (blobUrl) {
        try {
          URL.revokeObjectURL(blobUrl);
        } catch {
          // Игнорируем
        }
      }
    }
  }

  let handle: number | null =
    typeof window !== "undefined"
      ? window.setInterval(callback, safeInterval)
      : null;

  return {
    stop: () => {
      if (handle !== null && typeof window !== "undefined") {
        window.clearInterval(handle);
        handle = null;
      }
    },
  };
}
