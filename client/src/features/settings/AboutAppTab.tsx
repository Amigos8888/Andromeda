import { useEffect, useState } from "react";
import {
  ArrowDownToLine,
  Check,
  Copy,
  ExternalLink,
  Info,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { writeClipboardText } from "../../services/clipboardService";
import {
  getBuildRuntimeInfo,
  openExternalUrl,
  type BuildRuntimeInfo,
} from "../../services/tauriBridge";
import { useAppStore } from "../../store/useAppStore";
import { formatBytes } from "../../utils/identity";
import { blackBox } from "../diagnostics/blackBox";

const GITHUB_REPO_SLUG = "Amigos8888/Andromeda";
const GITHUB_REPO_URL = `https://github.com/${GITHUB_REPO_SLUG}`;

function parseWebViewFromUserAgent(): string {
  if (typeof navigator === "undefined") {
    return "WebView2";
  }
  const ua = navigator.userAgent || "";
  const edgeMatch = ua.match(/Edg\/([\d.]+)/i);
  if (edgeMatch?.[1]) {
    return `WebView2 (Edge ${edgeMatch[1]})`;
  }
  const chromeMatch = ua.match(/Chrome\/([\d.]+)/i);
  if (chromeMatch?.[1]) {
    return `WebView2 (Chromium ${chromeMatch[1]})`;
  }
  return "Microsoft Edge WebView2";
}

function formatArchLabel(rawArch?: string): string {
  const arch = (rawArch || "").toLowerCase();
  if (arch === "x86_64" || arch === "amd64") return "x64 (x86_64)";
  if (arch === "aarch64" || arch === "arm64") return "arm64 (aarch64)";
  if (typeof navigator !== "undefined") {
    if (/arm64|aarch64/i.test(navigator.userAgent)) return "arm64";
    if (/win64|x64|wow64/i.test(navigator.userAgent)) return "x64";
  }
  return arch || "x64";
}

export interface AboutAppTabProps {
  cardSurfaceClass?: string;
}

/**
 * Вкладка «О приложении» (Windows Desktop):
 * - Верхняя карточка с логотипом Andromeda, заголовком и описанием клиента
 * - Блок «Информация о сборке» с реальными динамическими данными рантайма,
 *   кликабельной ссылкой на GitHub и кнопкой «Скопировать инфо о сборке»
 * - Нижний блок со статусом обновлений и кнопкой «Проверить обновления»
 */
export function AboutAppTab({
  cardSurfaceClass = "rounded-xl border border-white/[0.06] bg-[#0d0f12] p-4",
}: AboutAppTabProps) {
  const appVersion = useAppStore((s) => s.appVersion);
  const availableUpdate = useAppStore((s) => s.availableUpdate);
  const updateStatus = useAppStore((s) => s.updateStatus);
  const updateVersion = useAppStore((s) => s.updateVersion);
  const updateDownloadUrl = useAppStore((s) => s.updateDownloadUrl);
  const updateProgress = useAppStore((s) => s.updateProgress);
  const updateDownloadedBytes = useAppStore((s) => s.updateDownloadedBytes);
  const updateTotalBytes = useAppStore((s) => s.updateTotalBytes);
  const updateError = useAppStore((s) => s.updateError);
  const checkForUpdates = useAppStore((s) => s.checkForUpdates);
  const setUpdateModalOpen = useAppStore((s) => s.setUpdateModalOpen);
  const pushToast = useAppStore((s) => s.pushToast);

  const [runtimeInfo, setRuntimeInfo] = useState<BuildRuntimeInfo | null>(null);
  const [copiedBuildInfo, setCopiedBuildInfo] = useState(false);

  useEffect(() => {
    let active = true;
    void getBuildRuntimeInfo().then((info) => {
      if (active && info) {
        setRuntimeInfo(info);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const resolvedVersion = runtimeInfo?.appVersion || appVersion;
  const archLabel = formatArchLabel(runtimeInfo?.arch);
  const osLabel = runtimeInfo?.osVersion ? runtimeInfo.osVersion : "Windows";

  const engineLabel = runtimeInfo
    ? `Tauri ${runtimeInfo.tauriVersion} · Rust ${runtimeInfo.rustVersion}`
    : "Tauri v2 · Rust";

  const webviewLabel = runtimeInfo?.webviewVersion
    ? `WebView2 ${runtimeInfo.webviewVersion}`
    : parseWebViewFromUserAgent();

  const buildSummaryText = [
    `Andromeda v${resolvedVersion} (Windows Desktop)`,
    `Движок: ${engineLabel}`,
    `WebView: ${webviewLabel}`,
    `ОС и архитектура: ${osLabel} · ${archLabel}`,
    `GitHub: ${GITHUB_REPO_URL}`,
  ].join("\n");

  const handleCopyBuildInfo = async () => {
    const res = await writeClipboardText(
      buildSummaryText,
      "about_copy_build_info"
    );
    if (res.ok) {
      setCopiedBuildInfo(true);
      pushToast("Информация о сборке скопирована в буфер обмена", "success");
      window.setTimeout(() => setCopiedBuildInfo(false), 1_800);
    } else {
      pushToast("Не удалось скопировать информацию о сборке", "error");
    }
  };

  const hasReadyUpdate = Boolean(
    (availableUpdate || updateDownloadUrl) && updateVersion
  );
  const readyUpdateVersion = updateVersion;
  const isChecking = updateStatus === "checking";
  const isBusyInstall =
    updateStatus === "downloading" || updateStatus === "installing";
  const activeProgressPercent = updateProgress;

  const statusLine =
    updateStatus === "checking"
      ? "Проверка релизов GitHub без кэша..."
      : updateStatus === "downloading"
        ? updateTotalBytes > 0
          ? `Загрузка обновления... ${updateProgress}% (${formatBytes(updateDownloadedBytes)} / ${formatBytes(updateTotalBytes)})`
          : `Загрузка обновления... ${updateProgress}%`
        : updateStatus === "installing"
          ? "Установка обновления и перезапуск Andromeda..."
          : updateStatus === "up_to_date"
            ? "Установлена самая свежая версия Andromeda"
            : updateStatus === "error" && updateError
              ? updateError
              : (availableUpdate || updateDownloadUrl) && updateVersion
                ? `Готово к установке: Andromeda v${updateVersion}`
                : "Мгновенная доставка уведомлений об обновлениях активна";

  const handleCheckUpdatesClick = () => {
    void checkForUpdates(false, { autoOpenModal: true })
      .then((found) => {
        if (found) setUpdateModalOpen(true);
      })
      .catch((err) => {
        blackBox.logUiActionError("about_check_desktop_updates", err);
      });
  };

  return (
    <div className="space-y-4">
      {/* Верхняя карточка: логотип, заголовок и краткое описание */}
      <div className={`space-y-3 ${cardSurfaceClass}`}>
        <div className="flex items-start gap-3.5">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br from-[#10b981] to-[#3b82f6] text-xl font-bold tracking-tight text-white shadow-[0_0_24px_rgba(16,185,129,0.28)]">
            Λ
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-zinc-100">
                О приложении Andromeda v{resolvedVersion}
              </h3>
              <span className="inline-flex items-center gap-1 rounded-md border border-[#10b981]/30 bg-[#10b981]/10 px-2 py-0.5 font-mono text-[10px] font-medium text-emerald-300">
                <ShieldCheck className="h-3 w-3" />
                Windows Desktop
              </span>
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">
              Лёгкий десктопный P2P-мессенджер для Windows без центральных серверов:
              чистые голосовые комнаты с нейросетевым шумоподавлением RNNoise AI,
              нативная трансляция игр и экрана на Rust с изолированным захватом
              звука, игровой оверлей и сквозное шифрование переписки поверх сети Nostr.
            </p>
          </div>
        </div>
      </div>

      {/* Блок «Информация о сборке» с реальными динамическими данными рантайма */}
      <div className={`space-y-3.5 ${cardSurfaceClass}`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
            <Info className="h-4 w-4 text-[#3b82f6]" />
            Информация о сборке
          </div>
          <button
            type="button"
            onClick={() => void handleCopyBuildInfo()}
            className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition hover:bg-white/[0.08]"
          >
            {copiedBuildInfo ? (
              <>
                <Check className="h-3.5 w-3.5 text-[#10b981]" />
                Скопировано
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                Скопировать инфо о сборке
              </>
            )}
          </button>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="rounded-xl border border-white/[0.05] bg-[#14171c] px-3 py-2.5">
            <div className="text-[10px] uppercase tracking-wider text-zinc-500">
              Версия клиента
            </div>
            <div className="mt-0.5 font-mono text-xs font-semibold text-zinc-100">
              v{resolvedVersion}
            </div>
          </div>

          <div className="rounded-xl border border-white/[0.05] bg-[#14171c] px-3 py-2.5">
            <div className="text-[10px] uppercase tracking-wider text-zinc-500">
              Движки (Tauri / Rust)
            </div>
            <div className="mt-0.5 truncate font-mono text-xs text-zinc-200" title={engineLabel}>
              {engineLabel}
            </div>
          </div>

          <div className="rounded-xl border border-white/[0.05] bg-[#14171c] px-3 py-2.5">
            <div className="text-[10px] uppercase tracking-wider text-zinc-500">
              Среда рендеринга
            </div>
            <div className="mt-0.5 truncate font-mono text-xs text-zinc-200" title={webviewLabel}>
              {webviewLabel}
            </div>
          </div>

          <div className="rounded-xl border border-white/[0.05] bg-[#14171c] px-3 py-2.5">
            <div className="text-[10px] uppercase tracking-wider text-zinc-500">
              ОС и архитектура
            </div>
            <div
              className="mt-0.5 truncate font-mono text-xs text-zinc-200"
              title={`${osLabel} · ${archLabel}`}
            >
              {osLabel} · {archLabel}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.05] bg-[#14171c] px-3 py-2.5">
          <div className="min-w-0">
            <div className="text-[10px] uppercase tracking-wider text-zinc-500">
              Официальный репозиторий GitHub
            </div>
            <button
              type="button"
              onClick={() => void openExternalUrl(GITHUB_REPO_URL)}
              className="mt-0.5 inline-flex items-center gap-1.5 font-mono text-xs font-medium text-[#3b82f6] transition hover:text-blue-400 hover:underline"
            >
              <span>{GITHUB_REPO_SLUG}</span>
              <ExternalLink className="h-3.5 w-3.5 shrink-0" />
            </button>
          </div>
          <button
            type="button"
            onClick={() => void openExternalUrl(`${GITHUB_REPO_URL}/releases`)}
            className="inline-flex min-h-[34px] shrink-0 items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.03] px-2.5 py-1 text-[11px] text-zinc-300 transition hover:bg-white/[0.08]"
          >
            Релизы
            <ExternalLink className="h-3 w-3" />
          </button>
        </div>
      </div>

      {/* Нижний блок со статусом и кнопкой «Проверить обновления» */}
      <div className={`space-y-3 ${cardSurfaceClass}`}>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-3">
            <div
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                hasReadyUpdate
                  ? "bg-[#10b981]/15 text-[#10b981]"
                  : "bg-[#3b82f6]/15 text-[#3b82f6]"
              }`}
            >
              {isChecking || isBusyInstall ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : hasReadyUpdate ? (
                <Sparkles className="h-4 w-4" />
              ) : (
                <RefreshCw className="h-4 w-4" />
              )}
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-zinc-100">
                <span>Обновления Andromeda</span>
                {hasReadyUpdate && readyUpdateVersion && (
                  <span className="rounded-md border border-[#10b981]/35 bg-[#10b981]/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                    v{readyUpdateVersion}
                  </span>
                )}
              </div>
              <p
                className={`mt-0.5 text-[11px] ${
                  hasReadyUpdate || updateStatus === "up_to_date"
                    ? "text-[#10b981]"
                    : updateStatus === "error"
                      ? "text-amber-400"
                      : "text-zinc-400"
                }`}
              >
                {statusLine}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {hasReadyUpdate && readyUpdateVersion && !isBusyInstall && (
              <button
                type="button"
                onClick={() => setUpdateModalOpen(true)}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#10b981] px-3.5 py-2 text-xs font-semibold text-[#051811] shadow-[0_0_12px_rgba(16,185,129,0.28)] transition hover:bg-emerald-400"
              >
                <ArrowDownToLine className="h-3.5 w-3.5" />
                Обновить до v{readyUpdateVersion}
              </button>
            )}

            <button
              type="button"
              disabled={isChecking || isBusyInstall}
              onClick={handleCheckUpdatesClick}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-3.5 py-2 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${isChecking ? "animate-spin" : ""}`}
              />
              Проверить обновления
            </button>
          </div>
        </div>

        {isBusyInstall && (
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
            <div
              className="h-full rounded-full bg-gradient-to-r from-[#3b82f6] to-[#10b981] transition-all duration-150"
              style={{ width: `${Math.max(4, activeProgressPercent)}%` }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
