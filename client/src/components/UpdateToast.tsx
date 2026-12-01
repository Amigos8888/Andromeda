import { ArrowDownToLine, Loader2, RefreshCw, X } from "lucide-react";
import { useAppStore } from "../store/useAppStore";
import { formatBytes } from "../utils/identity";

export function UpdateToast() {
  const updateStatus = useAppStore((s) => s.updateStatus);
  const updateVersion = useAppStore((s) => s.updateVersion);
  const updateNotes = useAppStore((s) => s.updateNotes);
  const updateProgress = useAppStore((s) => s.updateProgress);
  const updateDownloadedBytes = useAppStore((s) => s.updateDownloadedBytes);
  const updateTotalBytes = useAppStore((s) => s.updateTotalBytes);
  const updateBannerDismissed = useAppStore((s) => s.updateBannerDismissed);

  const installAvailableUpdate = useAppStore((s) => s.installAvailableUpdate);
  const dismissUpdateBanner = useAppStore((s) => s.dismissUpdateBanner);

  const isBusy =
    updateStatus === "downloading" || updateStatus === "installing";
  const shouldShow =
    Boolean(updateVersion) &&
    (isBusy || (updateStatus === "available" && !updateBannerDismissed));

  if (!shouldShow || !updateVersion) {
    return null;
  }

  return (
    <div className="fixed bottom-20 left-5 z-40 w-[330px] rounded-2xl border border-white/[0.08] bg-[#14171c]/95 p-4 shadow-2xl backdrop-blur-md">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#3b82f6]/15 text-[#3b82f6]">
            {isBusy ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <ArrowDownToLine className="h-4 w-4" />
            )}
          </div>
          <div>
            <div className="text-xs font-semibold text-zinc-100">
              Доступно обновление{" "}
              <span className="font-mono text-[#10b981]">v{updateVersion}</span>
            </div>
            <div className="mt-0.5 text-[11px] text-zinc-400">
              {updateStatus === "downloading"
                ? updateTotalBytes > 0
                  ? `Загрузка: ${formatBytes(updateDownloadedBytes)} / ${formatBytes(updateTotalBytes)}`
                  : `Загрузка обновления... ${updateProgress}%`
                : updateStatus === "installing"
                  ? "Установка и перезапуск Sparta..."
                  : "Новая версия готова к установке"}
            </div>
          </div>
        </div>

        {!isBusy && (
          <button
            type="button"
            onClick={dismissUpdateBanner}
            title="Напомнить позже"
            className="rounded-lg p-1 text-zinc-500 transition hover:bg-white/[0.06] hover:text-zinc-200"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {updateNotes && !isBusy && (
        <p className="mt-2.5 line-clamp-2 rounded-lg bg-[#0d0f12] px-2.5 py-1.5 text-[11px] leading-relaxed text-zinc-400">
          {updateNotes}
        </p>
      )}

      {isBusy ? (
        <div className="mt-3 space-y-1.5">
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
            <div
              className="h-full rounded-full bg-gradient-to-r from-[#3b82f6] to-[#10b981] transition-all duration-150"
              style={{ width: `${Math.max(4, updateProgress)}%` }}
            />
          </div>
          <div className="flex justify-between font-mono text-[10px] text-zinc-500">
            <span>
              {updateStatus === "installing" ? "Установка..." : "Скачивание..."}
            </span>
            <span>{updateProgress}%</span>
          </div>
        </div>
      ) : (
        <div className="mt-3.5 flex items-center gap-2">
          <button
            type="button"
            onClick={() => void installAvailableUpdate()}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-[#3b82f6] px-3 py-2 text-xs font-semibold text-white transition hover:bg-blue-500"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Обновить и перезапустить
          </button>
        </div>
      )}
    </div>
  );
}
