import { useEffect, useState } from "react";
import {
  AppWindow,
  Check,
  Gamepad2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import {
  getCustomGameBindings,
  listCaptureSources,
  removeCustomGameBinding,
  saveCustomGameBinding,
} from "../../services/tauriBridge";
import { useAppStore } from "../../store/useAppStore";
import type { CaptureWindow, CustomGameBinding } from "../../types/app";

const IGNORED_PICKER_EXES = new Set([
  "sparta.exe",
  "andromeda.exe",
  "explorer.exe",
  "textinputhost.exe",
  "applicationframehost.exe",
]);

/**
 * Карточка «Игровая активность» в настройках профиля (только Windows / десктоп):
 * - показывает текущую распознанную игру (Steam / папки игр / DX11-12-Vulkan-OpenGL / ручные привязки);
 * - переключает показ статуса игры друзьям;
 * - позволяет добавить любое запущенное окно вручную или переименовать его `.exe`.
 */
export function GameActivityCard() {
  const selfCurrentGame = useAppStore((s) => s.selfCurrentGame);
  const showGameActivity = useAppStore((s) => s.showGameActivity);
  const setShowGameActivity = useAppStore((s) => s.setShowGameActivity);
  const pushToast = useAppStore((s) => s.pushToast);

  const [bindings, setBindings] = useState<CustomGameBinding[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [loadingWindows, setLoadingWindows] = useState(false);
  const [runningWindows, setRunningWindows] = useState<CaptureWindow[]>([]);
  const [selectedExe, setSelectedExe] = useState("");
  const [customName, setCustomName] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    void getCustomGameBindings().then((list) => {
      if (active) setBindings(list);
    });
    return () => {
      active = false;
    };
  }, []);

  const refreshRunningWindows = async () => {
    setLoadingWindows(true);
    try {
      const res = await listCaptureSources();
      const seen = new Set<string>();
      const unique: CaptureWindow[] = [];
      for (const w of res.windows) {
        const exe = w.processName.trim().toLowerCase();
        if (!exe || IGNORED_PICKER_EXES.has(exe) || seen.has(exe)) continue;
        seen.add(exe);
        unique.push(w);
      }
      setRunningWindows(unique);
    } catch (err) {
      console.warn("[GameActivity] Failed to list windows:", err);
    } finally {
      setLoadingWindows(false);
    }
  };

  const handleOpenPicker = () => {
    const nextOpen = !pickerOpen;
    setPickerOpen(nextOpen);
    if (nextOpen) {
      void refreshRunningWindows();
    }
  };

  const handleSelectWindow = (win: CaptureWindow) => {
    const exe = win.processName.trim().toLowerCase();
    setSelectedExe(exe);
    const existing = bindings.find((b) => b.exeName === exe);
    setCustomName(existing?.displayName || win.title.slice(0, 64));
  };

  const handleSaveBinding = async () => {
    const exe = selectedExe.trim().toLowerCase();
    const name = customName.trim();
    if (!exe) {
      pushToast("Выберите окно или введите имя процесса (.exe)", "error");
      return;
    }
    if (!name) {
      pushToast("Введите отображаемое название игры", "error");
      return;
    }
    setSaving(true);
    try {
      const next = await saveCustomGameBinding(exe, name);
      setBindings(next);
      setSelectedExe("");
      setCustomName("");
      setPickerOpen(false);
      pushToast(`Игра «${name}» (${exe}) сохранена`, "success");
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : "Не удалось сохранить привязку",
        "error"
      );
    } finally {
      setSaving(false);
    }
  };

  const handleRemoveBinding = async (exeName: string) => {
    try {
      const next = await removeCustomGameBinding(exeName);
      setBindings(next);
      pushToast(`Привязка ${exeName} удалена`, "info");
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : "Не удалось удалить привязку",
        "error"
      );
    }
  };

  const handleEditBinding = (item: CustomGameBinding) => {
    setSelectedExe(item.exeName);
    setCustomName(item.displayName);
    setPickerOpen(true);
    void refreshRunningWindows();
  };

  return (
    <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#10b981]/15 text-[#10b981]">
            <Gamepad2 className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="text-xs font-semibold text-zinc-100">
              Игровая активность
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px]">
              {selfCurrentGame ? (
                <>
                  <span className="h-2 w-2 shrink-0 rounded-full bg-[#10b981]" />
                  <span className="truncate font-medium text-emerald-300">
                    Играет в {selfCurrentGame}
                  </span>
                  {!showGameActivity && (
                    <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">
                      Скрыто от друзей
                    </span>
                  )}
                </>
              ) : (
                <span className="text-zinc-500">
                  Запущенная игра не обнаружена (автопоиск каждые 10 сек)
                </span>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Переключатель показа игровой активности друзьям */}
      <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-white/[0.05] bg-[#14171c] px-3 py-2.5 text-xs text-zinc-200">
        <span className="min-w-0">
          Показывать статус запущенной игры друзьям
        </span>
        <input
          type="checkbox"
          checked={showGameActivity}
          onChange={(e) => {
            setShowGameActivity(e.target.checked);
            pushToast(
              e.target.checked
                ? "Показ игровой активности включён"
                : "Статус игры скрыт от друзей",
              "info"
            );
          }}
          className="h-4 w-4 shrink-0 accent-[#10b981]"
        />
      </label>

      {/* Кнопка ручной привязки запущенного окна */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] text-zinc-500">
          Steam, папки игр и DX11/DX12/Vulkan/OpenGL определяются автоматически.
        </span>
        <button
          type="button"
          onClick={handleOpenPicker}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08]"
        >
          {pickerOpen ? (
            <>
              <X className="h-3.5 w-3.5" />
              Скрыть список окон
            </>
          ) : (
            <>
              <Plus className="h-3.5 w-3.5 text-[#10b981]" />
              Добавить запущенное окно вручную
            </>
          )}
        </button>
      </div>

      {/* Встроенный выбор открытого окна и переименование .exe */}
      {pickerOpen && (
        <div className="space-y-3 rounded-xl border border-[#3b82f6]/25 bg-[#14171c] p-3">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-zinc-300">
              Выберите открытое окно игры или приложения
            </span>
            <button
              type="button"
              onClick={() => void refreshRunningWindows()}
              className="inline-flex items-center gap-1 text-[11px] text-zinc-400 transition hover:text-zinc-200"
            >
              <RefreshCw
                className={`h-3 w-3 ${loadingWindows ? "animate-spin" : ""}`}
              />
              Обновить
            </button>
          </div>

          <div className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-white/[0.06] bg-[#0d0f12] p-1.5">
            {runningWindows.length === 0 ? (
              <div className="py-3 text-center text-[11px] text-zinc-500">
                {loadingWindows
                  ? "Сканирование открытых окон..."
                  : "Открытые сторонние окна не найдены (можно ввести имя .exe вручную ниже)"}
              </div>
            ) : (
              runningWindows.map((win) => {
                const exeLower = win.processName.trim().toLowerCase();
                const selected = selectedExe === exeLower;
                return (
                  <button
                    key={`${win.hwnd}-${exeLower}`}
                    type="button"
                    onClick={() => handleSelectWindow(win)}
                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                      selected
                        ? "bg-[#3b82f6]/20 text-white ring-1 ring-[#3b82f6]/50"
                        : "text-zinc-300 hover:bg-white/[0.05]"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <AppWindow className="h-3.5 w-3.5 shrink-0 text-[#3b82f6]" />
                      <span className="truncate">{win.title}</span>
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-zinc-500">
                      {win.processName}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[10px] uppercase tracking-wider text-zinc-500">
                Процесс (.exe)
              </label>
              <input
                type="text"
                value={selectedExe}
                onChange={(e) => setSelectedExe(e.target.value)}
                placeholder="Например, game.exe"
                className="w-full rounded-lg border border-white/[0.08] bg-[#0d0f12] px-2.5 py-1.5 font-mono text-xs text-zinc-200 placeholder-zinc-600 outline-none focus:border-[#3b82f6]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[10px] uppercase tracking-wider text-zinc-500">
                Отображаемое название игры
              </label>
              <input
                type="text"
                value={customName}
                maxLength={64}
                onChange={(e) => setCustomName(e.target.value)}
                placeholder="Название для друзей"
                className="w-full rounded-lg border border-white/[0.08] bg-[#0d0f12] px-2.5 py-1.5 text-xs text-zinc-100 placeholder-zinc-600 outline-none focus:border-[#3b82f6]"
              />
            </div>
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setPickerOpen(false)}
              className="rounded-lg px-3 py-1.5 text-xs text-zinc-400 transition hover:bg-white/[0.05] hover:text-zinc-200"
            >
              Отмена
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSaveBinding()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#10b981] px-3 py-1.5 text-xs font-semibold text-[#051811] transition hover:bg-emerald-400 disabled:opacity-50"
            >
              <Check className="h-3.5 w-3.5" />
              Сохранить игру
            </button>
          </div>
        </div>
      )}

      {/* Сохранённые пользовательские привязки / переименования */}
      {bindings.length > 0 && (
        <div className="space-y-1.5 border-t border-white/[0.06] pt-2.5">
          <div className="text-[10px] font-medium uppercase tracking-wider text-zinc-500">
            Ручные привязки и переименования ({bindings.length})
          </div>
          <div className="space-y-1">
            {bindings.map((item) => (
              <div
                key={item.exeName}
                className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.05] bg-[#14171c] px-2.5 py-1.5 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-zinc-200">
                    {item.displayName}
                  </div>
                  <div className="truncate font-mono text-[10px] text-zinc-500">
                    {item.exeName}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => handleEditBinding(item)}
                    title="Переименовать"
                    className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRemoveBinding(item.exeName)}
                    title="Удалить привязку"
                    className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 transition hover:bg-red-500/15 hover:text-red-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
