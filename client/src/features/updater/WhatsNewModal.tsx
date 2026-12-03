import {
  AlertCircle,
  ArrowDownToLine,
  Loader2,
  Sparkles,
  X,
} from "lucide-react";
import { sanitizeReleaseNotes } from "../../services/updaterService";
import { formatBytes } from "../../utils/identity";

export interface WhatsNewModalProps {
  open: boolean;
  currentVersion: string;
  targetVersion: string;
  notes: string | null | undefined;
  sizeBytes?: number;
  phase: "idle" | "downloading" | "installing" | "error";
  progressPercent?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  error?: string | null;
  actionLabel?: string;
  onInstallNow: () => void;
  onClose: () => void;
}

/**
 * Единое модальное окно «Что нового» (Windows + Android).
 * Открывается мгновенно при получении события `app:update_available`,
 * а также вручную из настроек (нижняя статус-панель и вкладка «О приложении»).
 */
export function WhatsNewModal({
  open,
  currentVersion,
  targetVersion,
  notes,
  sizeBytes = 0,
  phase,
  progressPercent = 0,
  downloadedBytes = 0,
  totalBytes = 0,
  error,
  actionLabel = "Установить сейчас",
  onInstallNow,
  onClose,
}: WhatsNewModalProps) {
  if (!open) return null;

  const isBusy = phase === "downloading" || phase === "installing";
  const noteLines = sanitizeReleaseNotes(notes);
  const safePercent = Math.max(0, Math.min(100, Math.round(progressPercent)));

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/75 p-3 backdrop-blur-sm sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isBusy) {
          onClose();
        }
      }}
    >
      <div className="flex max-h-[88dvh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-white/[0.1] bg-[#14171c] shadow-2xl">
        {/* Шапка */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-white/[0.06] px-4 py-4 sm:px-5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#10b981]/15 text-[#10b981] ring-1 ring-[#10b981]/30">
              {isBusy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Sparkles className="h-4 w-4" />
              )}
            </div>
            <div className="min-w-0">
              <h2 className="truncate text-sm font-semibold text-zinc-100">
                Что нового в Andromeda{" "}
                <span className="font-mono text-[#10b981]">
                  v{targetVersion}
                </span>
              </h2>
              <p className="mt-0.5 text-[11px] text-zinc-400">
                Текущая версия{" "}
                <span className="font-mono text-zinc-300">
                  v{currentVersion}
                </span>
                {sizeBytes > 0 && (
                  <span className="ml-1.5 text-zinc-500">
                    · {formatBytes(sizeBytes)}
                  </span>
                )}
              </p>
            </div>
          </div>

          {!isBusy && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Закрыть"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        {/* Список изменений и статус загрузки */}
        <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-4 py-4 sm:px-5">
          <div>
            <div className="mb-2 text-xs font-medium text-zinc-300">
              Список изменений в обновлении:
            </div>
            <div className="space-y-1.5 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-3.5 text-xs leading-relaxed text-zinc-300">
              {noteLines.map((line, idx) => {
                const isSectionHeading =
                  !line.startsWith("•") &&
                  (line.endsWith(":") || /^(?:✨|🛠|⚡)/.test(line));
                return (
                  <p
                    key={idx}
                    className={
                      isSectionHeading
                        ? `${idx > 0 ? "pt-2" : ""} font-semibold text-zinc-100`
                        : "text-zinc-300"
                    }
                  >
                    {line}
                  </p>
                );
              })}
            </div>
          </div>

          {error && (
            <div className="flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-xs text-red-300">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
              <span className="break-words">{error}</span>
            </div>
          )}

          {isBusy && (
            <div className="space-y-2 rounded-xl border border-[#10b981]/25 bg-[#0d0f12] p-3.5">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium text-zinc-200">
                  {phase === "installing"
                    ? "Установка обновления..."
                    : "Скачивание обновления..."}
                </span>
                <span className="font-mono font-semibold text-[#10b981]">
                  {safePercent}%
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-white/[0.08]">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-[#3b82f6] to-[#10b981] transition-all duration-150"
                  style={{ width: `${Math.max(4, safePercent)}%` }}
                />
              </div>
              {phase === "downloading" && totalBytes > 0 && (
                <div className="font-mono text-[11px] text-zinc-400">
                  {formatBytes(downloadedBytes)} / {formatBytes(totalBytes)}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Кнопки «Позже» и «Установить сейчас» */}
        <div className="safe-area-bottom flex shrink-0 flex-col-reverse gap-2 border-t border-white/[0.06] bg-[#0d0f12]/80 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-end sm:gap-2.5 sm:px-5">
          <button
            type="button"
            disabled={isBusy}
            onClick={onClose}
            className="flex min-h-[44px] items-center justify-center rounded-xl border border-white/[0.08] bg-white/[0.04] px-4 py-2 text-xs font-medium text-zinc-300 transition hover:bg-white/[0.08] hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-0"
          >
            Позже
          </button>

          <button
            type="button"
            disabled={isBusy}
            onClick={onInstallNow}
            className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl bg-[#10b981] px-4 py-2 text-xs font-semibold text-[#051811] shadow-[0_0_16px_rgba(16,185,129,0.3)] transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60 sm:min-h-0"
          >
            {isBusy ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>
                  {phase === "installing"
                    ? "Установка..."
                    : `Загрузка ${safePercent}%`}
                </span>
              </>
            ) : (
              <>
                <ArrowDownToLine className="h-3.5 w-3.5" />
                <span>{actionLabel}</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
