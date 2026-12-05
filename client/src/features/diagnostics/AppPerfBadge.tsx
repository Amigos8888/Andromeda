import { memo, useEffect, useState } from "react";
import {
  onAppPerfStats,
  type AppPerfStatsEvent,
} from "../../services/tauriBridge";
import { useAppStore } from "../../store/useAppStore";

function cpuToneClass(cpuPct: number): string {
  if (cpuPct > 40) return "text-red-400";
  if (cpuPct > 25) return "text-amber-400";
  return "text-zinc-200";
}

function gpuToneClass(gpuPct: number): string {
  if (gpuPct > 50) return "text-red-400";
  if (gpuPct > 35) return "text-amber-400";
  return "text-zinc-200";
}

/**
 * Изолированная компактная плашка потребления ресурсов самой Andromeda (`CPU`, `GPU`, `RAM`).
 * Обновляется 1 раз в секунду по Tauri-событию `app-perf-stats` строго локальным стейтом,
 * не вызывая ререндер сайдбара, списка друзей или комнаты.
 */
export const AppPerfBadge = memo(function AppPerfBadge() {
  const showPerfBadge = useAppStore((s) => s.showPerfBadge);
  const [stats, setStats] = useState<AppPerfStatsEvent | null>(null);

  useEffect(() => {
    if (!showPerfBadge) {
      return;
    }

    let disposed = false;
    let unlisten: (() => void) | null = null;

    void onAppPerfStats((payload) => {
      if (disposed) return;
      setStats((prev) => {
        if (
          prev &&
          prev.cpu_pct === payload.cpu_pct &&
          prev.gpu_pct === payload.gpu_pct &&
          prev.ram_mb === payload.ram_mb
        ) {
          return prev;
        }
        return payload;
      });
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    });

    return () => {
      disposed = true;
      if (unlisten) {
        unlisten();
        unlisten = null;
      }
    };
  }, [showPerfBadge]);

  if (!showPerfBadge) {
    return null;
  }

  const cpuPct = stats?.cpu_pct ?? 0;
  const gpuPct = stats?.gpu_pct ?? 0;
  const ramMb = stats?.ram_mb ?? 0;

  return (
    <div
      data-testid="app-perf-badge"
      className="pointer-events-none mx-2.5 mb-2 select-none rounded-lg border border-white/[0.06] bg-[#0d0f12] px-2.5 py-1.5 text-center text-[11px] font-medium leading-none tracking-tight text-zinc-400 tabular-nums whitespace-nowrap"
    >
      <span>CPU </span>
      <span className={cpuToneClass(cpuPct)}>{cpuPct}%</span>
      <span className="text-zinc-600"> • </span>
      <span>GPU </span>
      <span className={gpuToneClass(gpuPct)}>{gpuPct}%</span>
      <span className="text-zinc-600"> • </span>
      <span className="text-zinc-200">{ramMb} МБ</span>
    </div>
  );
});
