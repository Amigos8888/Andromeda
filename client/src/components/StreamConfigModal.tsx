import { useEffect, useRef, useState } from "react";
import {
  AppWindow,
  Check,
  ChevronDown,
  Cpu,
  Loader2,
  Monitor,
  RefreshCw,
  Volume2,
  X,
  Zap,
} from "lucide-react";
import {
  captureSourceThumbnails,
  listAvailableVideoEncoders,
  listCaptureSources,
  type VideoEncoderInfo,
} from "../services/tauriBridge";
import { useAppStore } from "../store/useAppStore";
import type {
  CaptureSourcesResponse,
  StreamEncoderPreference,
  StreamFps,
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
  const [sourceTab, setSourceTab] = useState<"monitors" | "windows">("monitors");
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({});
  const [detectedEncoders, setDetectedEncoders] = useState<VideoEncoderInfo[]>(
    []
  );
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [loadingSources, setLoadingSources] = useState(false);
  const [startingStream, setStartingStream] = useState(false);
  const startingRef = useRef(false);
  const thumbSeqRef = useRef(0);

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
    const reqSeq = ++thumbSeqRef.current;
    try {
      const [res, encoders] = await Promise.all([
        listCaptureSources(),
        listAvailableVideoEncoders(),
      ]);
      if (thumbSeqRef.current !== reqSeq) return;
      setSources(res);
      setDetectedEncoders(encoders);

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

      // Подгружаем миниатюры 240×135 асинхронно, не блокируя открытие модалки (Audit 12.3)
      const hmonitors = res.monitors.slice(0, 6).map((m) => m.hmonitor);
      const hwnds = res.windows.slice(0, 8).map((w) => w.hwnd);
      if (hmonitors.length > 0 || hwnds.length > 0) {
        void captureSourceThumbnails(hmonitors, hwnds).then((thumbs) => {
          if (thumbSeqRef.current !== reqSeq) return;
          const map: Record<string, string> = {};
          for (const item of thumbs.monitors) {
            map[`mon:${item.id}`] = item.dataUrl;
          }
          for (const item of thumbs.windows) {
            map[`win:${item.id}`] = item.dataUrl;
          }
          setThumbnails(map);
        });
      }
    } finally {
      if (thumbSeqRef.current === reqSeq) {
        setLoadingSources(false);
      }
    }
  };

  useEffect(() => {
    if (!open) {
      setAdvancedOpen(false);
      setThumbnails({});
      return;
    }
    const detected = getPhysicalScreenResolution();
    setScreenSize(detected);
    const validated = sanitizeStreamConfig(savedConfig);
    setConfig(validated);
    setSourceTab(validated.sourceKind === "window" ? "windows" : "monitors");
    if (validated.resolution !== savedConfig.resolution) {
      setStreamConfig({ resolution: validated.resolution });
    }
    void refreshSources();
  }, [open, savedConfig, setStreamConfig]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !startingRef.current) {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, setOpen]);

  if (!open) return null;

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
      <div className="flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-[#14171c] shadow-2xl">
        {/* Шапка */}
        <div className="flex shrink-0 items-center justify-between border-b border-white/[0.06] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <Monitor className="h-4 w-4 text-[#3b82f6]" />
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">
                Трансляция экрана
              </h2>
              <p className="text-[11px] text-zinc-500">
                Нативный захват экрана · Изолированный звук игры без эха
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

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {/* 1. Источник (мониторы и окна с миниатюрами превью, Audit 12.3 & 13.4) */}
          <div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="inline-flex rounded-xl border border-white/[0.08] bg-[#0d0f12] p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setSourceTab("monitors")}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 font-medium transition ${
                    sourceTab === "monitors"
                      ? "bg-[#3b82f6]/20 text-white"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <Monitor className="h-3 w-3 text-[#10b981]" />
                  Экраны ({sources.monitors.length})
                </button>
                <button
                  type="button"
                  onClick={() => setSourceTab("windows")}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 font-medium transition ${
                    sourceTab === "windows"
                      ? "bg-[#3b82f6]/20 text-white"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <AppWindow className="h-3 w-3 text-[#3b82f6]" />
                  Окна ({sources.windows.slice(0, 8).length})
                </button>
              </div>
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

            <div className="max-h-56 overflow-y-auto rounded-xl border border-white/[0.06] bg-[#0d0f12] p-2.5">
              {sourceTab === "monitors" ? (
                sources.monitors.length > 0 ? (
                  <div className="grid grid-cols-2 gap-2.5">
                    {sources.monitors.map((m) => {
                      const selected =
                        config.sourceKind !== "window" &&
                        (config.hmonitor === m.hmonitor ||
                          (!config.hmonitor && m.isPrimary));
                      const thumbUrl = thumbnails[`mon:${m.hmonitor}`];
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
                          className={`group overflow-hidden rounded-xl border text-left transition ${
                            selected
                              ? "border-[#3b82f6] bg-[#3b82f6]/15 ring-1 ring-[#3b82f6]/40"
                              : "border-white/[0.06] bg-[#14171c] hover:border-white/[0.16]"
                          }`}
                        >
                          <div className="relative aspect-video w-full overflow-hidden bg-black/60">
                            {thumbUrl ? (
                              <img
                                src={thumbUrl}
                                alt={m.name}
                                className="h-full w-full object-cover"
                              />
                            ) : (
                              <div className="flex h-full w-full items-center justify-center">
                                <Monitor className="h-6 w-6 text-zinc-600" />
                              </div>
                            )}
                            {selected && (
                              <span className="absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-[#3b82f6] text-white shadow">
                                <Check className="h-3 w-3" />
                              </span>
                            )}
                          </div>
                          <div className="flex items-center justify-between gap-1.5 px-2.5 py-1.5">
                            <span className="truncate text-[11px] font-medium text-zinc-100">
                              {m.name}
                            </span>
                            <span className="shrink-0 font-mono text-[10px] text-zinc-400">
                              {m.width}×{m.height}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="py-4 text-center text-[11px] text-zinc-500">
                    Будет захвачен основной монитор Windows
                  </div>
                )
              ) : sources.windows.length > 0 ? (
                <div className="grid grid-cols-2 gap-2.5">
                  {sources.windows.slice(0, 8).map((w) => {
                    const selected =
                      config.sourceKind === "window" && config.hwnd === w.hwnd;
                    const thumbUrl = thumbnails[`win:${w.hwnd}`];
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
                        className={`group overflow-hidden rounded-xl border text-left transition ${
                          selected
                            ? "border-[#3b82f6] bg-[#3b82f6]/15 ring-1 ring-[#3b82f6]/40"
                            : "border-white/[0.06] bg-[#14171c] hover:border-white/[0.16]"
                        }`}
                      >
                        <div className="relative aspect-video w-full overflow-hidden bg-black/60">
                          {thumbUrl ? (
                            <img
                              src={thumbUrl}
                              alt={w.title}
                              className="h-full w-full object-cover"
                            />
                          ) : (
                            <div className="flex h-full w-full items-center justify-center">
                              <AppWindow className="h-6 w-6 text-zinc-600" />
                            </div>
                          )}
                          {selected && (
                            <span className="absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-[#3b82f6] text-white shadow">
                              <Check className="h-3 w-3" />
                            </span>
                          )}
                        </div>
                        <div className="px-2.5 py-1.5">
                          <div className="truncate text-[11px] font-medium text-zinc-100">
                            {w.title}
                          </div>
                          <div className="truncate font-mono text-[10px] text-zinc-500">
                            {w.processName || `${w.width}×${w.height}`}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="py-4 text-center text-[11px] text-zinc-500">
                  Подходящие окна приложений не найдены
                </div>
              )}
            </div>
          </div>

          {/* 2. Разрешение трансляции */}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <label className="text-xs font-medium text-zinc-300">
                Разрешение
              </label>
              <span className="font-mono text-[11px] text-zinc-500">
                Источник: {effectiveSourceSize.width}×{effectiveSourceSize.height}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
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
                    className={`rounded-xl border px-3 py-2 text-left transition ${
                      !r.supported
                        ? "cursor-not-allowed border-white/[0.04] bg-[#0d0f12]/50 text-zinc-600 opacity-55"
                        : isSelected
                          ? "border-[#3b82f6] bg-[#3b82f6]/15 text-white"
                          : "border-white/[0.06] bg-[#0d0f12] text-zinc-300 hover:border-white/[0.14]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1 text-xs font-semibold">
                      <span className="truncate">{r.label}</span>
                    </div>
                    <div className="mt-0.5 truncate text-[10px] opacity-70">
                      {r.supported ? `${r.defaultBitrateMbps} Мбит/с` : "Недоступно"}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 3. Частота кадров (FPS) */}
          <div>
            <label className="mb-2 block text-xs font-medium text-zinc-300">
              Частота кадров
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
                        fps,
                        effectiveSourceSize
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

          {/* 4. Изолированный звук игры */}
          <label className="flex cursor-pointer items-center justify-between rounded-xl border border-white/[0.06] bg-[#0d0f12] px-3.5 py-2.5">
            <span className="flex items-center gap-2 text-xs text-zinc-200">
              <Volume2 className="h-4 w-4 shrink-0 text-[#10b981]" />
              <span>Передавать звук игры (без эха собеседников)</span>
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

          {/* Спойлер «Расширенные параметры»: ручной битрейт и выбор энкодера (Audit 13.4) */}
          <div className="overflow-hidden rounded-xl border border-white/[0.06] bg-[#0d0f12]">
            <button
              type="button"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((v) => !v)}
              className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left transition hover:bg-white/[0.03]"
            >
              <div className="flex items-center gap-2 text-xs font-medium text-zinc-300">
                <Cpu className="h-3.5 w-3.5 text-zinc-400" />
                <span>Расширенные параметры</span>
                <span className="font-mono text-[10px] text-zinc-500">
                  ({config.encoder.toUpperCase()} ·{" "}
                  {Math.max(
                    minBitrateMbps,
                    Math.min(maxBitrateMbps, config.bitrateMbps)
                  ).toFixed(1)}{" "}
                  Мбит/с)
                </span>
              </div>
              <ChevronDown
                className={`h-4 w-4 shrink-0 text-zinc-400 transition-transform duration-200 ${
                  advancedOpen ? "rotate-180 text-zinc-200" : ""
                }`}
              />
            </button>

            {advancedOpen && (
              <div className="space-y-4 border-t border-white/[0.06] p-3.5">
                {/* Кодировщик видео */}
                <div>
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <label className="text-xs font-medium text-zinc-300">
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
                      const nextEncoder = e.target
                        .value as StreamEncoderPreference;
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
                    <p className="mt-1 text-[11px] text-zinc-500">
                      {selectedEncoderMeta.description}
                    </p>
                  )}
                </div>

                {/* Ручной битрейт */}
                <div>
                  <div className="mb-1.5 flex items-center justify-between text-xs">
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
                      setConfig({
                        ...config,
                        bitrateMbps: Number(e.target.value),
                      })
                    }
                    className="sparta-range w-full"
                  />
                </div>
              </div>
            )}
          </div>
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
