import { useEffect, useState } from "react";
import { FileArchive, Loader2, Power } from "lucide-react";
import {
  getAutostartConfig,
  setAutostartEnabled,
  type AutostartConfig,
} from "../../services/tauriBridge";
import { useAppStore } from "../../store/useAppStore";
import { blackBox } from "../diagnostics/blackBox";

export function SystemDiagnosticsTab() {
  const profile = useAppStore((s) => s.profile);
  const showPerfBadge = useAppStore((s) => s.showPerfBadge);
  const setShowPerfBadge = useAppStore((s) => s.setShowPerfBadge);
  const pushToast = useAppStore((s) => s.pushToast);

  const [exportingBlackBox, setExportingBlackBox] = useState(false);
  const [autostart, setAutostart] = useState<AutostartConfig>({
    enabled: false,
    startMinimized: true,
  });
  const [autostartSaving, setAutostartSaving] = useState(false);

  useEffect(() => {
    let mounted = true;
    void getAutostartConfig().then((cfg) => {
      if (mounted) setAutostart(cfg);
    });
    return () => {
      mounted = false;
    };
  }, []);

  const handleToggleAutostart = async (
    nextEnabled: boolean,
    nextMinimized: boolean
  ) => {
    if (autostartSaving) return;
    setAutostartSaving(true);
    try {
      const saved = await setAutostartEnabled(nextEnabled, nextMinimized);
      setAutostart(saved);
      pushToast(
        saved.enabled
          ? saved.startMinimized
            ? "Автозапуск с Windows включён (свёрнутым в трей)"
            : "Автозапуск с Windows включён"
          : "Автозапуск с Windows отключён",
        "success"
      );
    } catch (err) {
      blackBox.logUiActionError("settings_set_autostart", err);
      pushToast("Не удалось изменить настройку автозапуска Windows", "error");
    } finally {
      setAutostartSaving(false);
    }
  };

  const handleExportBlackBox = async () => {
    if (exportingBlackBox) return;
    setExportingBlackBox(true);
    try {
      const savedPath = await blackBox.exportZipArchive(profile?.nickname);
      const fileName = savedPath.split(/[\\/]/).pop() ?? savedPath;
      pushToast(`Чёрный ящик сохранён на Рабочий стол: ${fileName}`, "success");
    } catch (err) {
      blackBox.logUiActionError("settings_export_black_box", err);
      pushToast(
        err instanceof Error
          ? err.message
          : "Не удалось выгрузить чёрный ящик",
        "error"
      );
    } finally {
      setExportingBlackBox(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Автозапуск с Windows (HKCU\...\Run, Audit 9.5) */}
      <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-4">
        <button
          type="button"
          role="switch"
          aria-checked={autostart.enabled}
          disabled={autostartSaving}
          data-testid="windows-autostart-toggle"
          onClick={() =>
            void handleToggleAutostart(
              !autostart.enabled,
              autostart.startMinimized
            )
          }
          className="flex w-full cursor-pointer items-center justify-between gap-3 text-left disabled:opacity-60"
        >
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#10b981]/15 text-[#10b981]">
              <Power className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="text-xs font-semibold text-zinc-200">
                Запускать Andromeda вместе с Windows
              </div>
              <div className="mt-0.5 text-[11px] text-zinc-400">
                Автоматический старт при входе в систему — друзья сразу увидят
                вас онлайн и смогут дозвониться.
              </div>
            </div>
          </div>
          <span
            className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
              autostart.enabled ? "bg-[#10b981]" : "bg-white/[0.12]"
            }`}
          >
            <span
              className="inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform"
              style={{
                transform: autostart.enabled
                  ? "translateX(18px)"
                  : "translateX(3px)",
              }}
            />
          </span>
        </button>

        {autostart.enabled && (
          <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-white/[0.06] pt-3 text-xs text-zinc-300">
            <span className="min-w-0">
              <span className="block font-medium">
                Запускать свёрнутым в системный трей
              </span>
              <span className="block text-[11px] text-zinc-500">
                Не открывать главное окно поверх рабочего стола при старте ПК
              </span>
            </span>
            <input
              type="checkbox"
              disabled={autostartSaving}
              checked={autostart.startMinimized}
              onChange={(e) =>
                void handleToggleAutostart(true, e.target.checked)
              }
              className="h-4 w-4 shrink-0 accent-[#10b981]"
            />
          </label>
        )}
      </div>

      {/* Мониторинг нагрузки железа в панели */}
      <div className="rounded-xl border border-white/[0.06] bg-[#0d0f12] p-4">
        <button
          type="button"
          role="switch"
          aria-checked={showPerfBadge}
          data-testid="perf-badge-toggle"
          onClick={() => setShowPerfBadge(!showPerfBadge)}
          className="flex w-full cursor-pointer items-center justify-between gap-3 text-left"
        >
          <div className="min-w-0">
            <div className="text-xs font-semibold text-zinc-200">
              Показывать нагрузку на железо в панели
            </div>
            <div className="mt-0.5 text-[11px] text-zinc-400">
              Отображает потребление CPU, GPU и ОЗУ самой Andromeda над профилем
              с обновлением раз в секунду.
            </div>
          </div>
          <span
            className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
              showPerfBadge ? "bg-[#10b981]" : "bg-white/[0.12]"
            }`}
          >
            <span
              className="inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform"
              style={{
                transform: showPerfBadge
                  ? "translateX(18px)"
                  : "translateX(3px)",
              }}
            />
          </span>
        </button>
      </div>

      {/* Блок «Чёрный ящик v2» */}
      <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#3b82f6]/15 text-[#3b82f6]">
            <FileArchive className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="text-xs font-semibold text-zinc-200">
              Диагностика («Чёрный ящик v2»)
            </div>
            <div className="mt-0.5 text-[11px] text-zinc-400">
              Сквозной журнал всех модулей Andromeda (приложение, обновления,
              голос, сеть, друзья и нативный стрим) с автоматической очисткой
              секретных ключей и токенов.
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            disabled={exportingBlackBox}
            onClick={() => void handleExportBlackBox()}
            data-testid="export-blackbox-zip-btn"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-[#3b82f6]/35 bg-[#3b82f6]/15 px-3 py-1.5 text-xs font-semibold text-blue-200 transition hover:bg-[#3b82f6]/25 disabled:opacity-50"
          >
            {exportingBlackBox ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Сборка...
              </>
            ) : (
              <>
                <FileArchive className="h-3.5 w-3.5" />
                Выгрузить архив (.zip)
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
