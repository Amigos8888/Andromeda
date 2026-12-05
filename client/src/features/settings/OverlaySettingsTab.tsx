import { Eye, Gamepad2 } from "lucide-react";
import { UserAvatar } from "../../components/UserAvatar";
import { useAppStore } from "../../store/useAppStore";
import type { OverlayCorner, OverlayDisplayMode } from "../../types/app";
import {
  computeOverlayCapsuleMetrics,
  computeOverlayResolutionFactor,
  OVERLAY_OPACITY_MAX,
  OVERLAY_OPACITY_MIN,
  OVERLAY_SCALE_MAX,
  OVERLAY_SCALE_MIN,
} from "../overlay/overlayMetrics";
import { GameActivityCard } from "../profile/GameActivityCard";

const OVERLAY_CORNERS: Array<{
  id: OverlayCorner;
  label: string;
  positionClass: string;
}> = [
  { id: "top-left", label: "Слева сверху", positionClass: "left-2.5 top-2.5" },
  {
    id: "top-right",
    label: "Справа сверху",
    positionClass: "right-2.5 top-2.5",
  },
  {
    id: "bottom-left",
    label: "Слева снизу",
    positionClass: "bottom-2.5 left-2.5",
  },
  {
    id: "bottom-right",
    label: "Справа снизу",
    positionClass: "bottom-2.5 right-2.5",
  },
];

export function OverlaySettingsTab() {
  const profile = useAppStore((s) => s.profile);
  const overlaySettings = useAppStore((s) => s.overlaySettings);
  const overlayTestSecondsLeft = useAppStore((s) => s.overlayTestSecondsLeft);
  const updateOverlaySettings = useAppStore((s) => s.updateOverlaySettings);
  const triggerOverlayTest = useAppStore((s) => s.triggerOverlayTest);

  return (
    <div className="space-y-4">
      {/* Главный тумблер + кнопка теста 5 сек */}
      <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
              <Gamepad2 className="h-4 w-4 text-[#10b981]" />
              Включить игровой оверлей
            </div>
            <p className="mt-1 text-[11px] leading-relaxed text-zinc-500">
              Прозрачный click-through виджет голосовой комнаты поверх игр.
              Автоматически появляется во время звонка, когда Andromeda свёрнута
              или перекрыта игрой, и скрывается при выходе из звонка.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={overlaySettings.enabled}
            onClick={() =>
              updateOverlaySettings({
                enabled: !overlaySettings.enabled,
              })
            }
            className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition ${
              overlaySettings.enabled ? "bg-[#10b981]" : "bg-zinc-700"
            }`}
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition ${
                overlaySettings.enabled ? "translate-x-6" : "translate-x-1"
              }`}
            />
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-3">
          <span className="text-[11px] text-zinc-400">
            Клики мыши проходят сквозь виджет прямо в игру
          </span>
          <button
            type="button"
            onClick={triggerOverlayTest}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition ${
              overlayTestSecondsLeft > 0
                ? "border border-[#10b981]/40 bg-[#10b981]/15 text-[#34d399]"
                : "bg-[#3b82f6] text-white hover:bg-blue-500"
            }`}
          >
            <Eye className="h-3.5 w-3.5" />
            {overlayTestSecondsLeft > 0
              ? `Тест оверлея (${overlayTestSecondsLeft} с)`
              : "Тест оверлея (5 сек)"}
          </button>
        </div>
      </div>

      {/* Индикатор игровой активности */}
      <GameActivityCard />

      {/* Визуальный выбор угла экрана + отступы X/Y */}
      <div className="space-y-3.5 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-4">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-zinc-200">
            Расположение на экране
          </span>
          <span className="font-mono text-[11px] text-zinc-400">
            {OVERLAY_CORNERS.find((c) => c.id === overlaySettings.corner)?.label}
          </span>
        </div>

        {/* Интерактивная схема монитора с 4 кликабельными углами */}
        <div className="flex flex-col items-center">
          <div className="relative h-40 w-full rounded-xl border-2 border-white/[0.1] bg-gradient-to-br from-[#121826] via-[#0d111a] to-[#0a0d14] shadow-inner">
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <span className="rounded-lg border border-white/[0.05] bg-white/[0.02] px-3 py-1 font-mono text-[10px] uppercase tracking-widest text-zinc-600">
                Экран игры
              </span>
            </div>

            {OVERLAY_CORNERS.map((corner) => {
              const active = overlaySettings.corner === corner.id;
              return (
                <button
                  key={corner.id}
                  type="button"
                  onClick={() => updateOverlaySettings({ corner: corner.id })}
                  className={`absolute ${corner.positionClass} flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition ${
                    active
                      ? "border-[#10b981] bg-[#10b981]/20 text-emerald-100 shadow-[0_0_16px_rgba(16,185,129,0.28)]"
                      : "border-white/[0.1] bg-[#14171c]/85 text-zinc-400 hover:border-white/[0.25] hover:text-zinc-200"
                  }`}
                >
                  <span
                    className={`h-2.5 w-2.5 rounded-full ${
                      active
                        ? "bg-[#10b981] ring-2 ring-[#10b981]/40"
                        : "bg-zinc-600"
                    }`}
                  />
                  {corner.label}
                </button>
              );
            })}
          </div>
          <div className="h-2.5 w-16 rounded-b-lg bg-white/[0.08]" />
          <div className="h-1 w-28 rounded-full bg-white/[0.06]" />
        </div>

        <div className="grid grid-cols-1 gap-4 pt-1 sm:grid-cols-2">
          <div>
            <div className="mb-1.5 flex justify-between text-[11px]">
              <span className="text-zinc-400">Отступ X (гориз.)</span>
              <span className="font-mono text-zinc-200">
                {overlaySettings.offsetX}px
              </span>
            </div>
            <input
              type="range"
              min={8}
              max={64}
              step={2}
              value={overlaySettings.offsetX}
              onChange={(e) =>
                updateOverlaySettings({
                  offsetX: Number(e.target.value),
                })
              }
              className="sparta-range w-full"
            />
          </div>
          <div>
            <div className="mb-1.5 flex justify-between text-[11px]">
              <span className="text-zinc-400">Отступ Y (верт.)</span>
              <span className="font-mono text-zinc-200">
                {overlaySettings.offsetY}px
              </span>
            </div>
            <input
              type="range"
              min={8}
              max={64}
              step={2}
              value={overlaySettings.offsetY}
              onChange={(e) =>
                updateOverlaySettings({
                  offsetY: Number(e.target.value),
                })
              }
              className="sparta-range w-full"
            />
          </div>
        </div>
      </div>

      {/* Режим отображения, размер и прозрачность */}
      <div className="space-y-4 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-4">
        <div>
          <label className="mb-2 block text-xs font-medium text-zinc-300">
            Режим отображения участников
          </label>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {(
              [
                { id: "all", label: "Показывать всех в комнате" },
                { id: "speaking", label: "Только говорящих сейчас" },
              ] as Array<{ id: OverlayDisplayMode; label: string }>
            ).map((mode) => (
              <button
                key={mode.id}
                type="button"
                onClick={() => updateOverlaySettings({ displayMode: mode.id })}
                className={`rounded-xl border px-3 py-2 text-xs font-medium transition ${
                  overlaySettings.displayMode === mode.id
                    ? "border-[#3b82f6] bg-[#3b82f6]/15 text-white"
                    : "border-white/[0.06] bg-[#14171c] text-zinc-400 hover:border-white/[0.14]"
                }`}
              >
                {mode.label}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="min-w-0">
            <div className="mb-2 flex h-7 items-center justify-between gap-2 text-xs">
              <span className="truncate font-medium text-zinc-300">
                Размер виджета
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                <span className="font-mono font-semibold text-[#10b981]">
                  {overlaySettings.scalePercent}%
                </span>
                <button
                  type="button"
                  onClick={() =>
                    updateOverlaySettings({
                      scalePercent: 100,
                      scale: "normal",
                    })
                  }
                  disabled={overlaySettings.scalePercent === 100}
                  title="Сбросить масштаб на 100%"
                  className="rounded-md border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] leading-none text-zinc-300 transition hover:bg-white/[0.1] disabled:cursor-default disabled:opacity-40"
                >
                  100%
                </button>
              </div>
            </div>
            <input
              type="range"
              min={OVERLAY_SCALE_MIN}
              max={OVERLAY_SCALE_MAX}
              step={1}
              value={overlaySettings.scalePercent}
              onChange={(e) => {
                const pct = Number(e.target.value);
                updateOverlaySettings({
                  scalePercent: pct,
                  scale: pct < 90 ? "compact" : "normal",
                });
              }}
              className="sparta-range block w-full"
            />
            <div className="relative mt-1 h-3.5 font-mono text-[10px] text-zinc-500">
              <span className="absolute left-0 top-0">80%</span>
              <span className="absolute left-[40%] top-0 -translate-x-1/2">
                100%
              </span>
              <span className="absolute right-0 top-0">130%</span>
            </div>
          </div>

          <div className="min-w-0">
            <div className="mb-2 flex h-7 items-center justify-between gap-2 text-xs">
              <span className="truncate font-medium text-zinc-300">
                Прозрачность фона
              </span>
              <span className="shrink-0 font-mono font-semibold text-zinc-200">
                {overlaySettings.opacity}%
              </span>
            </div>
            <input
              type="range"
              min={OVERLAY_OPACITY_MIN}
              max={OVERLAY_OPACITY_MAX}
              step={1}
              value={overlaySettings.opacity}
              onChange={(e) =>
                updateOverlaySettings({
                  opacity: Number(e.target.value),
                })
              }
              className="sparta-range block w-full"
            />
            <div className="mt-1 flex h-3.5 items-center justify-between font-mono text-[10px] text-zinc-500">
              <span>0%</span>
              <span>50%</span>
              <span>100%</span>
            </div>
          </div>
        </div>

        {/* Мини-превью капсулы с живой аватаркой */}
        {profile &&
          (() => {
            const m = computeOverlayCapsuleMetrics(
              overlaySettings.scalePercent,
              overlaySettings.opacity,
              { applyResolutionFactor: false }
            );
            const monitorResFactor = computeOverlayResolutionFactor();
            const screenH =
              typeof window !== "undefined" && window.screen?.height > 0
                ? Math.round(window.screen.height)
                : 1080;
            const borderColor = `rgba(16, 185, 129, ${
              m.bgAlpha > 0.05 ? 0.85 : 0.72
            })`;
            return (
              <div
                className="relative flex min-h-[82px] flex-wrap items-center justify-between gap-3 overflow-hidden rounded-xl border border-white/[0.08] px-3.5 py-2.5"
                style={{
                  backgroundImage:
                    "radial-gradient(circle at 75% 50%, rgba(59, 130, 246, 0.34), transparent 55%), radial-gradient(circle at 25% 50%, rgba(16, 185, 129, 0.22), transparent 55%), repeating-conic-gradient(#1f2937 0% 25%, #131a26 0% 50%)",
                  backgroundSize: "100% 100%, 100% 100%, 16px 16px",
                }}
              >
                <div className="min-w-0 shrink-0">
                  <div className="text-[11px] font-medium text-zinc-200 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">
                    Превью капсулы ({m.userScalePercent}%)
                  </div>
                  <div className="mt-0.5 font-mono text-[10px] text-zinc-300/80 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">
                    Фон {overlaySettings.opacity}% · экран {screenH}p (×
                    {monitorResFactor.toFixed(2)})
                  </div>
                </div>
                <div
                  className="flex shrink-0 items-center rounded-full border-solid"
                  style={{
                    gap: `${m.gapPx}px`,
                    paddingTop: `${m.padY}px`,
                    paddingBottom: `${m.padY}px`,
                    paddingLeft: `${m.padLeft}px`,
                    paddingRight: `${m.padRight}px`,
                    borderWidth: `${m.borderPx}px`,
                    borderColor,
                    backgroundColor: `rgba(11, 24, 22, ${m.bgAlpha})`,
                    WebkitFontSmoothing: "antialiased",
                    textRendering: "optimizeLegibility",
                  }}
                >
                  <div
                    className="shrink-0 rounded-full"
                    style={{
                      width: `${m.avatarPx}px`,
                      height: `${m.avatarPx}px`,
                      boxShadow: `0 0 0 ${m.ringPx}px #10b981`,
                    }}
                  >
                    <UserAvatar
                      nickname={profile.nickname}
                      avatarColor={profile.avatarColor}
                      avatarUrl={profile.avatarUrl}
                      hiDpi
                      className="h-full w-full text-xs"
                    />
                  </div>
                  <span
                    className="max-w-[160px] truncate font-semibold text-emerald-50"
                    style={{
                      fontSize: `${m.fontPx}px`,
                      lineHeight: 1.25,
                      textShadow:
                        "0 1px 3px rgba(0, 0, 0, 0.95), 0 0 6px rgba(0, 0, 0, 0.65)",
                    }}
                  >
                    {profile.nickname}
                  </span>
                </div>
              </div>
            );
          })()}
      </div>
    </div>
  );
}
