import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Copy, Minus, Square, X } from "lucide-react";
import { blackBox } from "../features/diagnostics/blackBox";
import { isTauriRuntime } from "../services/tauriBridge";

export function TitleBar() {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    const win = getCurrentWindow();
    let active = true;
    let unlisten: (() => void) | null = null;
    let resizeDebounceTimer: number | null = null;

    const syncMaximized = async () => {
      try {
        const next = await win.isMaximized();
        if (active) setMaximized(next);
      } catch (err) {
        blackBox.logUiActionError("titlebar_sync_maximized", err);
      }
    };

    void syncMaximized();
    void win
      .onResized(() => {
        // Audit 2.7: дебаунсим onResized (100 мс), чтобы перетаскивание края окна не спамило IPC isMaximized()
        if (resizeDebounceTimer !== null) {
          window.clearTimeout(resizeDebounceTimer);
        }
        resizeDebounceTimer = window.setTimeout(() => {
          resizeDebounceTimer = null;
          void syncMaximized();
        }, 100);
      })
      .then((fn) => {
        if (active) {
          unlisten = fn;
        } else {
          fn();
        }
      })
      .catch((err) => {
        blackBox.logUiActionError("titlebar_resize_listener", err);
      });

    return () => {
      active = false;
      if (resizeDebounceTimer !== null) {
        window.clearTimeout(resizeDebounceTimer);
        resizeDebounceTimer = null;
      }
      unlisten?.();
    };
  }, []);

  const handleMinimize = () => {
    if (!isTauriRuntime()) return;
    void getCurrentWindow()
      .minimize()
      .catch((err) => {
        blackBox.logUiActionError("titlebar_window_minimize", err);
      });
  };

  const handleToggleMaximize = () => {
    if (!isTauriRuntime()) return;
    void getCurrentWindow()
      .toggleMaximize()
      .then(() => getCurrentWindow().isMaximized())
      .then((next) => setMaximized(next))
      .catch((err) => {
        blackBox.logUiActionError("titlebar_window_toggle_maximize", err);
      });
  };

  const handleClose = () => {
    if (!isTauriRuntime()) return;
    void getCurrentWindow()
      .close()
      .catch((err) => {
        blackBox.logUiActionError("titlebar_window_close", err);
      });
  };

  return (
    <header className="flex h-9 shrink-0 select-none items-center justify-between border-b border-white/[0.06] bg-[#0b0d10]">
      {/* Левая часть и область перетаскивания окна */}
      <div
        data-tauri-drag-region
        className="flex h-full min-w-0 flex-1 items-center gap-2 pl-3"
      >
        <div
          data-tauri-drag-region
          className="flex h-4 w-4 shrink-0 items-center justify-center rounded bg-gradient-to-br from-[#10b981] to-[#3b82f6] text-[9px] font-bold text-white"
        >
          Λ
        </div>
        <span
          data-tauri-drag-region
          className="truncate text-xs font-medium tracking-wide text-zinc-300"
        >
          Andromeda
        </span>
      </div>

      {/* Правая часть: системные кнопки окна */}
      <div className="flex h-full shrink-0 items-center">
        <button
          type="button"
          onClick={handleMinimize}
          title="Свернуть"
          aria-label="Свернуть"
          className="flex h-full w-11 items-center justify-center text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
        >
          <Minus className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={handleToggleMaximize}
          title={maximized ? "Восстановить" : "Развернуть"}
          aria-label={maximized ? "Восстановить" : "Развернуть"}
          className="flex h-full w-11 items-center justify-center text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
        >
          {maximized ? (
            <Copy className="h-3 w-3 -scale-x-100" />
          ) : (
            <Square className="h-3 w-3" />
          )}
        </button>

        <button
          type="button"
          onClick={handleClose}
          title="Свернуть в трей"
          aria-label="Закрыть"
          className="flex h-full w-11 items-center justify-center text-zinc-400 transition hover:bg-red-500/85 hover:text-white"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </header>
  );
}
