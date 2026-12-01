import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ArrowDownToLine,
  Copy,
  Loader2,
  Minus,
  Square,
  X,
} from "lucide-react";
import { isAndroidPlatform } from "../features/mobile/platform";
import { isTauriRuntime } from "../services/tauriBridge";
import { useAppStore } from "../store/useAppStore";

export function TitleBar() {
  const isAndroid = isAndroidPlatform();
  const availableUpdate = useAppStore((s) => s.availableUpdate);
  const updateStatus = useAppStore((s) => s.updateStatus);
  const updateVersion = useAppStore((s) => s.updateVersion);
  const updateProgress = useAppStore((s) => s.updateProgress);
  const setUpdateModalOpen = useAppStore((s) => s.setUpdateModalOpen);

  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!isTauriRuntime() || isAndroid) return;
    const win = getCurrentWindow();
    let active = true;
    let unlisten: (() => void) | null = null;

    const syncMaximized = async () => {
      try {
        const next = await win.isMaximized();
        if (active) setMaximized(next);
      } catch {
        // Игнорируем вне десктопного контекста
      }
    };

    void syncMaximized();
    void win
      .onResized(() => {
        void syncMaximized();
      })
      .then((fn) => {
        if (active) {
          unlisten = fn;
        } else {
          fn();
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      unlisten?.();
    };
  }, [isAndroid]);

  if (isAndroid) {
    return null;
  }

  const handleMinimize = () => {
    if (!isTauriRuntime()) return;
    void getCurrentWindow().minimize().catch(() => {});
  };

  const handleToggleMaximize = () => {
    if (!isTauriRuntime()) return;
    void getCurrentWindow()
      .toggleMaximize()
      .then(() => getCurrentWindow().isMaximized())
      .then((next) => setMaximized(next))
      .catch(() => {});
  };

  const handleClose = () => {
    if (!isTauriRuntime()) return;
    void getCurrentWindow().close().catch(() => {});
  };

  const hasUpdate = Boolean(availableUpdate && updateVersion);
  const isUpdating =
    updateStatus === "downloading" || updateStatus === "installing";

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

      {/* Правая часть: светящаяся зелёная кнопка обновления + системные кнопки окна */}
      <div className="flex h-full shrink-0 items-center">
        {hasUpdate && updateVersion && (
          <button
            type="button"
            onClick={() => setUpdateModalOpen(true)}
            title={`Доступно обновление Andromeda v${updateVersion}`}
            className="mr-2 inline-flex items-center gap-1.5 rounded-full border border-[#10b981]/55 bg-[#10b981]/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-300 shadow-[0_0_14px_rgba(16,185,129,0.45)] transition hover:border-[#10b981]/85 hover:bg-[#10b981]/25 hover:text-emerald-200"
          >
            {isUpdating ? (
              <>
                <Loader2 className="h-3 w-3 animate-spin text-[#10b981]" />
                <span>
                  {updateStatus === "installing"
                    ? "Установка..."
                    : `Обновление ${updateProgress}%`}
                </span>
              </>
            ) : (
              <>
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#10b981]" />
                <ArrowDownToLine className="h-3 w-3 text-[#10b981]" />
                <span>Доступно обновление v{updateVersion} — Обновить</span>
              </>
            )}
          </button>
        )}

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
