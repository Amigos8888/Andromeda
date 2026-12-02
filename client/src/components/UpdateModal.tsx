import {
  AlertCircle,
  ArrowDownToLine,
  Loader2,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import { useAppStore } from "../store/useAppStore";
import { formatBytes } from "../utils/identity";

/**
 * Безопасно восстанавливает UTF-8 текст при случайной двойной кодировке и
 * очищает описание обновления от сырых символов Markdown (###, **, `, _),
 * превращая список изменений в аккуратные читаемые строки.
 */
function sanitizeReleaseNotes(raw: string | null | undefined): string[] {
  const fallback = [
    "Улучшения стабильности, оптимизация производительности и исправления ошибок.",
  ];
  if (!raw || !raw.trim()) return fallback;

  let text = raw.replace(/\r\n/g, "\n").replace(/\u0007/g, "");

  // Защита от случайных кракозябр (UTF-8, прочитанный как Latin-1)
  if (/(?:Ð.|Ñ.){3,}/.test(text)) {
    try {
      const bytes = new Uint8Array(text.length);
      let convertible = true;
      for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        if (code > 255) {
          convertible = false;
          break;
        }
        bytes[i] = code;
      }
      if (convertible) {
        const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (decoded.trim()) {
          text = decoded;
        }
      }
    } catch {
      // Оставляем исходный текст
    }
  }

  const cleanedLines = text
    .split("\n")
    .map((line) => {
      let s = line.trim();
      if (!s) return "";
      // Убираем заголовки Markdown (#, ##, ###)
      s = s.replace(/^#{1,6}\s+/, "");
      // Убираем жирный/курсив/инлайн-код Markdown (**, __, `)
      s = s.replace(/\*\*/g, "").replace(/__/g, "").replace(/`/g, "");
      // Приводим дефисы и звёздочки списка к аккуратному маркеру •
      s = s.replace(/^[-*]\s+/, "• ");
      return s.trim();
    })
    .filter(Boolean);

  return cleanedLines.length > 0 ? cleanedLines : fallback;
}

export function UpdateModal() {
  const open = useAppStore((s) => s.updateModalOpen);
  const appVersion = useAppStore((s) => s.appVersion);
  const availableUpdate = useAppStore((s) => s.availableUpdate);
  const updateStatus = useAppStore((s) => s.updateStatus);
  const updateVersion = useAppStore((s) => s.updateVersion);
  const updateNotes = useAppStore((s) => s.updateNotes);
  const updateProgress = useAppStore((s) => s.updateProgress);
  const updateDownloadedBytes = useAppStore((s) => s.updateDownloadedBytes);
  const updateTotalBytes = useAppStore((s) => s.updateTotalBytes);
  const updateError = useAppStore((s) => s.updateError);

  const setUpdateModalOpen = useAppStore((s) => s.setUpdateModalOpen);
  const installAvailableUpdate = useAppStore((s) => s.installAvailableUpdate);

  if (!open || !availableUpdate || !updateVersion) {
    return null;
  }

  const isBusy =
    updateStatus === "downloading" || updateStatus === "installing";
  const noteLines = sanitizeReleaseNotes(updateNotes);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
      <div className="flex w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-[#14171c] shadow-2xl">
        {/* Заголовок */}
        <div className="flex items-start justify-between gap-3 border-b border-white/[0.06] px-5 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#10b981]/15 text-[#10b981] ring-1 ring-[#10b981]/30">
              {isBusy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Sparkles className="h-4 w-4" />
              )}
            </div>
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">
                Доступно обновление Andromeda{" "}
                <span className="font-mono text-[#10b981]">
                  v{updateVersion}
                </span>
              </h2>
              <p className="mt-0.5 text-[11px] text-zinc-400">
                Установлена версия{" "}
                <span className="font-mono text-zinc-300">v{appVersion}</span>
              </p>
            </div>
          </div>

          {!isBusy && (
            <button
              type="button"
              onClick={() => setUpdateModalOpen(false)}
              title="Закрыть"
              className="rounded-lg p-1 text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        {/* Содержимое: список изменений и прогресс скачивания */}
        <div className="space-y-4 p-5">
          <div>
            <div className="mb-2 text-xs font-medium text-zinc-300">
              Что нового и что изменено:
            </div>
            <div className="max-h-60 space-y-1.5 overflow-y-auto rounded-xl border border-white/[0.06] bg-[#0d0f12] p-3.5 text-xs leading-relaxed text-zinc-300">
              {noteLines.map((line, idx) => {
                const isSectionHeading =
                  line.endsWith(":") && !line.startsWith("•");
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

          {updateStatus === "error" && updateError && (
            <div className="flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-xs text-red-300">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
              <span className="break-words">{updateError}</span>
            </div>
          )}

          {isBusy && (
            <div className="space-y-2 rounded-xl border border-[#10b981]/20 bg-[#0d0f12] p-3.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-zinc-200">
                  {updateStatus === "installing"
                    ? "Установка и перезапуск Andromeda..."
                    : "Скачивание обновления..."}
                </span>
                <span className="font-mono font-semibold text-[#10b981]">
                  {updateProgress}%
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-white/[0.08]">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-[#10b981] to-[#3b82f6] transition-all duration-150"
                  style={{ width: `${Math.max(4, updateProgress)}%` }}
                />
              </div>
              {updateStatus === "downloading" && updateTotalBytes > 0 && (
                <div className="font-mono text-[11px] text-zinc-400">
                  {formatBytes(updateDownloadedBytes)} /{" "}
                  {formatBytes(updateTotalBytes)}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Кнопки действий */}
        <div className="flex items-center justify-end gap-2.5 border-t border-white/[0.06] bg-[#0d0f12]/70 px-5 py-3.5">
          <button
            type="button"
            disabled={isBusy}
            onClick={() => setUpdateModalOpen(false)}
            className="rounded-xl border border-white/[0.08] bg-white/[0.04] px-4 py-2 text-xs font-medium text-zinc-300 transition hover:bg-white/[0.08] hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Отмена
          </button>

          <button
            type="button"
            disabled={isBusy}
            onClick={() => void installAvailableUpdate()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#10b981] px-4 py-2 text-xs font-semibold text-[#06150f] shadow-[0_0_16px_rgba(16,185,129,0.3)] transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isBusy ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>
                  {updateStatus === "installing"
                    ? "Перезапуск..."
                    : `Загрузка ${updateProgress}%`}
                </span>
              </>
            ) : (
              <>
                {updateStatus === "error" ? (
                  <RefreshCw className="h-3.5 w-3.5" />
                ) : (
                  <ArrowDownToLine className="h-3.5 w-3.5" />
                )}
                <span>Обновить и перезапустить</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
