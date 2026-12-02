import { Gamepad2 } from "lucide-react";
import { useAppStore } from "../../store/useAppStore";

/**
 * Карточка «Игровая активность» в настройках профиля (только ПК / Windows):
 * - отображает автоматически распознанную запущенную игру;
 * - переключает видимость статуса игры для друзей в один клик.
 */
export function GameActivityCard() {
  const selfCurrentGame = useAppStore((s) => s.selfCurrentGame);
  const showGameActivity = useAppStore((s) => s.showGameActivity);
  const setShowGameActivity = useAppStore((s) => s.setShowGameActivity);
  const pushToast = useAppStore((s) => s.pushToast);

  return (
    <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-4">
      <div className="flex items-center gap-3">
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
    </div>
  );
}
