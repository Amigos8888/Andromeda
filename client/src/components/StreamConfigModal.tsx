import { useEffect, useRef, useState } from "react";
import {
  AppWindow,
  Check,
  Cpu,
  Loader2,
  Monitor,
  RefreshCw,
  Volume2,
  X,
  Zap,
} from "lucide-react";
import {
  listAvailableVideoEncoders,
  listCaptureSources,
  type VideoEncoderInfo,
} from "../services/tauriBridge";
import { useAppStore } from "../store/useAppStore";
import type {
  CaptureSourcesResponse,
  StreamEncoderPreference,
  StreamFps,
  StreamPriority,
  StreamQualityConfig,
} from "../types/app";
import {
  STREAM_ENCODER_OPTIONS,
  getDynamicStreamBitrates,
  getPhysicalScreenResolution,
  getResolutionOptions,
  getTargetBitrateMbps,
  sanitizeStreamConfig,
} from "../webrtc/screenCapture";

const FPS_OPTIONS: StreamFps[] = [60, 30];

export function StreamConfigModal() {
  const open = useAppStore((s) => s.streamConfigOpen);
  const savedConfig = useAppStore((s) => s.streamConfig);
  const setOpen = useAppStore((s) => s.setStreamConfigOpen);
  const setStreamConfig = useAppStore((s) => s.setStreamConfig);
  const startScreenShare = useAppStore((s) => s.startScreenShare);

  const [config, setConfig] = useState<StreamQualityConfig>(() =>
    sanitizeStreamConfig(savedConfig)
  );
  const [screenSize, setScreenSize] = useState(() =>
    getPhysicalScreenResolution()
  );
  const [sources, setSources] = useState<CaptureSourcesResponse>({
    monitors: [],
    windows: [],
  });
  const [detectedEncoders, setDetectedEncoders] = useState<VideoEncoderInfo[]>(
    []
  );
  const [loadingSources, setLoadingSources] = useState(false);
  const [startingStream, setStartingStream] = useState(false);
  const startingRef = useRef(false);

  const handleStartClick = async () => {
    if (startingRef.current) return;
    startingRef.current = true;
    setStartingStream(true);
    try {
      await startScreenShare(config);
    } finally {
      startingRef.current = false;
      setStartingStream(false);
    }
  };

  const refreshSources = async () => {
    setLoadingSources(true);
    try {
      const [res, encoders] = await Promise.all([
        listCaptureSources(),
        listAvailableVideoEncoders(),
      ]);
      setSources(res);
      setDetectedEncoders(encoders);

      // Если источник ещё не выбран — автоматически выбираем основной монитор
      // и сохраняем реальные (width, height) источника вместо window.screen.width (Audit 3.2)
      setConfig((prev) => {
        if (prev.sourceKind === "window" && prev.hwnd) {
          const matchedWin = res.windows.find((w) => w.hwnd === prev.hwnd);
          if (matchedWin) {
            return sanitizeStreamConfig(
              {
                ...prev,
                sourceWidth: matchedWin.width,
                sourceHeight: matchedWin.height,
              },
              { width: matchedWin.width, height: matchedWin.height }
            );
          }
        }
        const primary =
          res.monitors.find((m) => m.isPrimary) ?? res.monitors[0];
        if (!primary) return prev;
        if (prev.sourceKind === "monitor" && prev.hmonitor) {
          const matchedMon = res.monitors.find(
            (m) => m.hmonitor === prev.hmonitor
          );
          if (matchedMon) {
            return sanitizeStreamConfig(
              {
                ...prev,
                sourceWidth: matchedMon.width,
                sourceHeight: matchedMon.height,
              },
              { width: matchedMon.width, height: matchedMon.height }
            );
          }
        }
        return sanitizeStreamConfig(
          {
            ...prev,
            sourceKind: "monitor",
            sourceId: primary.id,
            sourceName: primary.name,
            hmonitor: primary.hmonitor,
            hwnd: null,
            targetPid: null,
            sourceWidth: primary.width,
            sourceHeight: primary.height,
          },
          { width: primary.width, height: primary.height }
        );
      });
    } finally {
      setLoadingSources(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    const detected = getPhysicalScreenResolution();
    setScreenSize(detected);
    const validated = sanitizeStreamConfig(savedConfig);
    setConfig(validated);
    if (validated.resolution !== savedConfig.resolution) {
      setStreamConfig({ resolution: validated.resolution });
    }
    void refreshSources();
  }, [open, savedConfig, setStreamConfig]);

  if (!open) return null;

  // Реальные размеры выбранного монитора/окна из list_capture_sources (Audit 3.2)
  const effectiveSourceSize = (() => {
    if (config.sourceKind === "window" && config.hwnd) {
      const win = sources.windows.find((w) => w.hwnd === config.hwnd);
      if (win && win.width >= 320 && win.height >= 240) {
        return { width: win.width, height: win.height };
      }
    } else if (config.hmonitor) {
      const mon = sources.monitors.find((m) => m.hmonitor === config.hmonitor);
      if (mon && mon.width >= 320 && mon.height >= 240) {
        return { width: mon.width, height: mon.height };
      }
    }
    if (
      typeof config.sourceWidth === "number" &&
      config.sourceWidth >= 320 &&
      typeof config.sourceHeight === "number" &&
      config.sourceHeight >= 240
    ) {
      return { width: config.sourceWidth, height: config.sourceHeight };
    }
    return screenSize;
  })();

  const resolutionOptions = getResolutionOptions(effectiveSourceSize, config.fps);
  const dynamicBitrates = getDynamicStreamBitrates(
    config.resolution,
    config.fps,
    effectiveSourceSize
  );
  const minBitrateMbps =
    Math.round((dynamicBitrates.minBitrate / 1_000_000) * 10) / 10;
  const maxBitrateMbps =
    Math.round((dynamicBitrates.maxBitrate / 1_000_000) * 10) / 10;
  const selectedEncoderMeta =
    STREAM_ENCODER_OPTIONS.find((opt) => opt.id === config.encoder) ??
    STREAM_ENCODER_OPTIONS[0];
  const hwEncoderSummary = detectedEncoders
    .filter((e) => e.hardware)
    .map((e) => e.id.toUpperCase())
    .filter((v, i, a) => a.indexOf(v) === i)
    .join(" / ");

  return (
    <div
      data-testid="stream-config-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
    >
      <div className="flex max-h-[88vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-[#14171c] shadow-2xl">
        {/* Шапка */}
        <div className="flex shrink-0 items-center justify-between border-b border-white/[0.06] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <Monitor className="h-4 w-4 text-[#3b82f6]" />
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">
                Нативная трансляция экрана (Rust)
              </h2>
              <p className="text-[11px] text-zinc-500">
                Windows Graphics Capture / DXGI · Изолированный звук без эха
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="rounded-lg p-1 text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-5">
          {/* Выбор монитора или конкретного окна игры */}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium text-zinc-300">
                Выберите монитор или окно игры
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
            <div className="max-h-36 space-y-1 overflow-y-auto rounded-xl border border-white/[0.06] bg-[#0d0f12] p-2 text-xs">
              {sources.monitors.map((m) => {
                const selected =
                  config.sourceKind !== "window" &&
                  (config.hmonitor === m.hmonitor ||
                    (!config.hmonitor && m.isPrimary));
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() =>
                      setConfig(
                        sanitizeStreamConfig(
                          {
                            ...config,
                            sourceKind: "monitor",
                            sourceId: m.id,
                            sourceName: m.name,
                            hmonitor: m.hmonitor,
                            hwnd: null,
                            targetPid: null,
                            sourceWidth: m.width,
                            sourceHeight: m.height,
                          },
                          { width: m.width, height: m.height }
                        )
                      )
                    }
                    className={`flex w-full items-center justify-between rounded-lg border px-2.5 py-1.5 text-left transition ${
                      selected
                        ? "border-[#3b82f6] bg-[#3b82f6]/15 text-white"
                        : "border-transparent text-zinc-300 hover:bg-white/[0.04]"
                    }`}
                  >
                    <span className="flex items-center gap-2 truncate">
                      <Monitor className="h-3.5 w-3.5 shrink-0 text-[#10b981]" />
                      <span className="truncate font-medium">{m.name}</span>
                    </span>
                    <span className="ml-2 flex shrink-0 items-center gap-1.5 font-mono text-[11px] text-zinc-400">
                      {m.width}×{m.height}
                      {selected && <Check className="h-3.5 w-3.5 text-[#3b82f6]" />}
                    </span>
                  </button>
                );
              })}

              {sources.windows.slice(0, 12).map((w) => {
                const selected =
                  config.sourceKind === "window" && config.hwnd === w.hwnd;
                return (
                  <button
                    key={w.hwnd}
                    type="button"
                    onClick={() =>
                      setConfig(
                        sanitizeStreamConfig(
                          {
                            ...config,
                            sourceKind: "window",
                            sourceId: String(w.hwnd),
                            sourceName: w.title,
                            hwnd: w.hwnd,
                            hmonitor: null,
                            targetPid: w.pid,
                            sourceWidth: w.width,
                            sourceHeight: w.height,
                          },
                          { width: w.width, height: w.height }
                        )
                      )
                    }
                    className={`flex w-full items-center justify-between rounded-lg border px-2.5 py-1.5 text-left transition ${
                      selected
                        ? "border-[#3b82f6] bg-[#3b82f6]/15 text-white"
                        : "border-transparent text-zinc-300 hover:bg-white/[0.04]"
                    }`}
                  >
                    <span className="flex items-center gap-2 truncate">
                      <AppWindow className="h-3.5 w-3.5 shrink-0 text-[#3b82f6]" />
                      <span className="truncate">{w.title}</span>
                    </span>
                    <span className="ml-2 flex shrink-0 items-center gap-1.5 font-mono text-[10px] text-zinc-400">
                      {w.processName || `${w.width}×${w.height}`}
                      {selected && <Check className="h-3.5 w-3.5 text-[#3b82f6]" />}
                    </span>
                  </button>
                );
              })}

              {sources.monitors.length === 0 && sources.windows.length === 0 && (
                <div className="py-2 text-center text-[11px] text-zinc-500">
                  Будет захвачен основной монитор Windows
                </div>
              )}
            </div>
          </div>

          {/* Выбор разрешения */}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <label className="text-xs font-medium text-zinc-300">
                Разрешение трансляции
              </label>
              <span className="font-mono text-[11px] text-zinc-500">
                Монитор: {screenSize.width}×{screenSize.height}
              </span>
            </div>
            <div className="space-y-1.5">
              {resolutionOptions.map((r) => {
                const isSelected = config.resolution === r.id;
                return (
                  <button
                    key={r.id}
                    type="button"
                    disabled={!r.supported}
                    title={r.disabledReason}
                    onClick={() => {
                      if (!r.supported) return;
                      setConfig({
                        ...config,
                        resolution: r.id,
                        bitrateMbps: r.defaultBitrateMbps,
                      });
                    }}
                    className={`flex w-full items-center justify-between rounded-xl border px-3.5 py-2.5 text-left transition ${
                      !r.supported
                        ? "cursor-not-allowed border-white/[0.04] bg-[#0d0f12]/50 text-zinc-600 opacity-55"
                        : isSelected
                          ? "border-[#3b82f6] bg-[#3b82f6]/15 text-white"
                          : "border-white/[0.06] bg-[#0d0f12] text-zinc-300 hover:border-white/[0.14]"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 text-xs font-semibold">
                        <span>{r.label}</span>
                        {r.id === "1080p" && (
                          <span className="rounded bg-[#10b981]/20 px-1.5 py-0.5 text-[10px] font-medium text-[#34d399]">
                            Рекомендуется
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 text-[11px] opacity-75">
                        {r.sub}
                      </div>
                    </div>
                    <span className="ml-3 shrink-0 font-mono text-[11px] opacity-75">
                      {r.supported ? `${r.defaultBitrateMbps} Mbps` : "Недоступно"}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Нативный кодировщик (NVENC / AMF / QSV / Software) */}
          <div className="rounded-xl border border-white/[0.06] bg-[#0d0f12] p-3.5">
            <div className="mb-2 flex items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-xs font-medium text-zinc-200">
                <Cpu className="h-3.5 w-3.5 text-[#10b981]" />
                Кодировщик видео (GPU / CPU)
              </label>
              {hwEncoderSummary && (
                <span className="rounded bg-[#10b981]/15 px-1.5 py-0.5 font-mono text-[10px] text-[#34d399]">
                  GPU: {hwEncoderSummary}
                </span>
              )}
            </div>
            <select
              value={config.encoder}
              onChange={(e) => {
                const nextEncoder = e.target.value as StreamEncoderPreference;
                setConfig({ ...config, encoder: nextEncoder });
                setStreamConfig({ encoder: nextEncoder });
              }}
              className="w-full rounded-xl border border-white/[0.08] bg-[#14171c] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-[#3b82f6]"
            >
              {STREAM_ENCODER_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
            {selectedEncoderMeta && (
              <p className="mt-1.5 text-[11px] text-zinc-500">
                {selectedEncoderMeta.description}
              </p>
            )}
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
                    onClick={() =>
                      setConfig({
                        ...config,
                        fps,
                        bitrateMbps: getTargetBitrateMbps(
                          config.resolution,
                          fps
                        ),
                      })
                    }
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
                    { id: "clarity", label: "Качество" },
                  ] as Array<{ id: StreamPriority; label: string }>
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() =>
                      setConfig({
                        ...config,
                        priority: item.id,
                      })
                    }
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

          {/* Адаптивный видеобитрейт */}
          <div>
            <div className="mb-2 flex items-center justify-between text-xs">
              <span className="font-medium text-zinc-300">
                Целевой битрейт ({minBitrateMbps}–{maxBitrateMbps} Мбит/с)
              </span>
              <span className="font-mono font-semibold text-[#3b82f6]">
                {Math.max(
                  minBitrateMbps,
                  Math.min(maxBitrateMbps, config.bitrateMbps)
                ).toFixed(1)}{" "}
                Мбит/с
              </span>
            </div>
            <input
              type="range"
              min={minBitrateMbps}
              max={maxBitrateMbps}
              step={0.5}
              value={Math.max(
                minBitrateMbps,
                Math.min(maxBitrateMbps, config.bitrateMbps)
              )}
              onChange={(e) =>
                setConfig({ ...config, bitrateMbps: Number(e.target.value) })
              }
              className="sparta-range w-full"
            />
            <div className="mt-1 flex justify-between font-mono text-[10px] text-zinc-500">
              <span>8 Mbps (720p/60)</span>
              <span>14 Mbps</span>
              <span>20 Mbps (1080p+/60)</span>
            </div>
          </div>

          {/* Изолированный звук игры (WASAPI Process Loopback без PID Andromeda) */}
          <label className="flex cursor-pointer items-center justify-between rounded-xl border border-white/[0.06] bg-[#0d0f12] px-3.5 py-2.5">
            <span className="flex items-center gap-2 text-xs text-zinc-200">
              <Volume2 className="h-4 w-4 shrink-0 text-[#10b981]" />
              <span>
                Звук игры (WASAPI Process Loopback — без эха голоса собеседников)
              </span>
            </span>
            <input
              type="checkbox"
              checked={config.includeAudio}
              onChange={(e) =>
                setConfig({ ...config, includeAudio: e.target.checked })
              }
              className="ml-2 h-4 w-4 accent-[#3b82f6]"
            />
          </label>
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-white/[0.06] px-5 py-3.5">
          <button
            type="button"
            disabled={startingStream}
            onClick={() => setOpen(false)}
            className="rounded-xl px-4 py-2 text-xs font-medium text-zinc-400 transition hover:bg-white/[0.05] hover:text-zinc-200 disabled:opacity-50"
          >
            Отмена
          </button>
          <button
            type="button"
            data-testid="start-native-stream-btn"
            disabled={startingStream}
            onClick={() => void handleStartClick()}
            className="inline-flex items-center gap-2 rounded-xl bg-[#3b82f6] px-4 py-2 text-xs font-semibold text-white transition hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {startingStream ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Запуск стрима...
              </>
            ) : (
              <>
                <Zap className="h-3.5 w-3.5" />
                Начать трансляцию
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
