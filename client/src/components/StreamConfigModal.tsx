import { useEffect, useState } from "react";
import { AppWindow, Monitor, RefreshCw, Volume2, X, Zap } from "lucide-react";
import { listCaptureSources } from "../services/tauriBridge";
import { useAppStore } from "../store/useAppStore";
import type {
  CaptureSourcesResponse,
  StreamFps,
  StreamPriority,
  StreamQualityConfig,
  StreamResolution,
} from "../types/app";

const RESOLUTIONS: Array<{ id: StreamResolution; label: string; sub: string }> = [
  { id: "1080p", label: "1080p", sub: "Full HD" },
  { id: "1440p", label: "1440p", sub: "2K QHD" },
  { id: "2160p", label: "2160p", sub: "4K UHD" },
];

const FPS_OPTIONS: StreamFps[] = [60, 120];

export function StreamConfigModal() {
  const open = useAppStore((s) => s.streamConfigOpen);
  const savedConfig = useAppStore((s) => s.streamConfig);
  const setOpen = useAppStore((s) => s.setStreamConfigOpen);
  const startScreenShare = useAppStore((s) => s.startScreenShare);

  const [config, setConfig] = useState<StreamQualityConfig>(savedConfig);
  const [sources, setSources] = useState<CaptureSourcesResponse>({
    monitors: [],
    windows: [],
  });
  const [loadingSources, setLoadingSources] = useState(false);

  const refreshSources = async () => {
    setLoadingSources(true);
    try {
      const res = await listCaptureSources();
      setSources(res);
    } finally {
      setLoadingSources(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setConfig(savedConfig);
    void refreshSources();
  }, [open, savedConfig]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
      <div className="w-full max-w-lg rounded-2xl border border-white/[0.08] bg-[#14171c] shadow-2xl">
        {/* Шапка */}
        <div className="flex items-center justify-between border-b border-white/[0.06] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <Monitor className="h-4 w-4 text-[#3b82f6]" />
            <h2 className="text-sm font-semibold text-zinc-100">
              Настройка трансляции экрана (WGC + NVENC)
            </h2>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="rounded-lg p-1 text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-5 p-5">
          {/* Обнаруженные окна игр и мониторы Windows */}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium text-zinc-400">
                Обнаруженные экраны и окна игр (Windows Graphics Capture)
              </span>
              <button
                type="button"
                onClick={() => void refreshSources()}
                className="inline-flex items-center gap-1 text-[11px] text-zinc-400 transition hover:text-zinc-200"
              >
                <RefreshCw
                  className={`h-3 w-3 ${loadingSources ? "animate-spin" : ""}`}
                />
                Обновить
              </button>
            </div>
            <div className="max-h-28 space-y-1 overflow-y-auto rounded-xl border border-white/[0.06] bg-[#0d0f12] p-2 text-xs">
              {sources.monitors.map((m) => (
                <div
                  key={m.id}
                  className="flex items-center justify-between rounded-lg px-2 py-1 text-zinc-300"
                >
                  <span className="flex items-center gap-2 truncate">
                    <Monitor className="h-3.5 w-3.5 shrink-0 text-[#10b981]" />
                    <span className="truncate">{m.name}</span>
                  </span>
                  <span className="font-mono text-[11px] text-zinc-500">
                    {m.width}×{m.height}
                  </span>
                </div>
              ))}
              {sources.windows.slice(0, 8).map((w) => (
                <div
                  key={w.hwnd}
                  className="flex items-center justify-between rounded-lg px-2 py-1 text-zinc-300"
                >
                  <span className="flex items-center gap-2 truncate">
                    <AppWindow className="h-3.5 w-3.5 shrink-0 text-[#3b82f6]" />
                    <span className="truncate">{w.title}</span>
                  </span>
                  <span className="ml-2 shrink-0 font-mono text-[10px] text-zinc-500">
                    {w.processName || `${w.width}×${w.height}`}
                  </span>
                </div>
              ))}
              {sources.monitors.length === 0 && sources.windows.length === 0 && (
                <div className="py-2 text-center text-[11px] text-zinc-500">
                  Конкретное окно или монитор выбирается в системном окне Windows
                  на следующем шаге
                </div>
              )}
            </div>
          </div>

          {/* Разрешение */}
          <div>
            <label className="mb-2 block text-xs font-medium text-zinc-300">
              Разрешение
            </label>
            <div className="grid grid-cols-3 gap-2">
              {RESOLUTIONS.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => setConfig({ ...config, resolution: r.id })}
                  className={`rounded-xl border px-3 py-2 text-left transition ${
                    config.resolution === r.id
                      ? "border-[#3b82f6] bg-[#3b82f6]/15 text-white"
                      : "border-white/[0.06] bg-[#0d0f12] text-zinc-400 hover:border-white/[0.12]"
                  }`}
                >
                  <div className="text-xs font-semibold">{r.label}</div>
                  <div className="text-[10px] opacity-75">{r.sub}</div>
                </button>
              ))}
            </div>
          </div>

          {/* Частота кадров и Приоритет */}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="mb-2 block text-xs font-medium text-zinc-300">
                Частота кадров (FPS)
              </label>
              <div className="grid grid-cols-2 gap-2">
                {FPS_OPTIONS.map((fps) => (
                  <button
                    key={fps}
                    type="button"
                    onClick={() => setConfig({ ...config, fps })}
                    className={`rounded-xl border py-2 font-mono text-xs font-semibold transition ${
                      config.fps === fps
                        ? "border-[#3b82f6] bg-[#3b82f6]/15 text-white"
                        : "border-white/[0.06] bg-[#0d0f12] text-zinc-400 hover:border-white/[0.12]"
                    }`}
                  >
                    {fps} FPS
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="mb-2 block text-xs font-medium text-zinc-300">
                Приоритет энкодера
              </label>
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    { id: "smoothness", label: "Плавность" },
                    { id: "clarity", label: "Четкость" },
                  ] as Array<{ id: StreamPriority; label: string }>
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setConfig({ ...config, priority: item.id })}
                    className={`rounded-xl border py-2 text-xs font-medium transition ${
                      config.priority === item.id
                        ? "border-[#10b981] bg-[#10b981]/15 text-[#10b981]"
                        : "border-white/[0.06] bg-[#0d0f12] text-zinc-400 hover:border-white/[0.12]"
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Битрейт 10–35 Mbps */}
          <div>
            <div className="mb-2 flex items-center justify-between text-xs">
              <span className="font-medium text-zinc-300">
                Максимальный видеобитрейт
              </span>
              <span className="font-mono font-semibold text-[#3b82f6]">
                {config.bitrateMbps} Мбит/с
              </span>
            </div>
            <input
              type="range"
              min={10}
              max={35}
              step={1}
              value={config.bitrateMbps}
              onChange={(e) =>
                setConfig({ ...config, bitrateMbps: Number(e.target.value) })
              }
              className="sparta-range w-full"
            />
            <div className="mt-1 flex justify-between font-mono text-[10px] text-zinc-500">
              <span>10 Mbps</span>
              <span>20 Mbps (2K)</span>
              <span>35 Mbps (4K 120)</span>
            </div>
          </div>

          {/* Системный звук игры */}
          <label className="flex cursor-pointer items-center justify-between rounded-xl border border-white/[0.06] bg-[#0d0f12] px-3.5 py-2.5">
            <span className="flex items-center gap-2 text-xs text-zinc-200">
              <Volume2 className="h-4 w-4 text-[#10b981]" />
              Захватывать системный звук игры (стерео Opus 192 kbps)
            </span>
            <input
              type="checkbox"
              checked={config.includeAudio}
              onChange={(e) =>
                setConfig({ ...config, includeAudio: e.target.checked })
              }
              className="h-4 w-4 accent-[#3b82f6]"
            />
          </label>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-white/[0.06] px-5 py-3.5">
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="rounded-xl px-4 py-2 text-xs font-medium text-zinc-400 transition hover:bg-white/[0.05] hover:text-zinc-200"
          >
            Отмена
          </button>
          <button
            type="button"
            onClick={() => void startScreenShare(config)}
            className="inline-flex items-center gap-2 rounded-xl bg-[#3b82f6] px-4 py-2 text-xs font-semibold text-white transition hover:bg-blue-500"
          >
            <Zap className="h-3.5 w-3.5" />
            Выбрать окно и начать стрим
          </button>
        </div>
      </div>
    </div>
  );
}
