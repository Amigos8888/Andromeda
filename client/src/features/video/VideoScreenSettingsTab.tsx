import { useEffect, useRef, useState } from "react";
import {
  Camera,
  CameraOff,
  Cpu,
  Monitor,
  RefreshCw,
  Sliders,
  Sparkles,
  Volume2,
} from "lucide-react";
import { blackBox } from "../diagnostics/blackBox";
import {
  getHardwareProfile,
  listCaptureSources,
} from "../../services/tauriBridge";
import { useAppStore } from "../../store/useAppStore";
import type {
  CaptureSourcesResponse,
  HardwareProfileInfo,
  StreamEncoderPreference,
  StreamFps,
  StreamPriority,
  StreamQualityConfig,
} from "../../types/app";
import {
  STREAM_ENCODER_OPTIONS,
  getDynamicStreamBitrates,
  getPhysicalScreenResolution,
  getResolutionOptions,
  getTargetBitrateMbps,
} from "../../webrtc/screenCapture";

const CAMERA_STORAGE_KEY = "sparta:preferredCameraId:v1";
const FPS_OPTIONS: StreamFps[] = [60, 30];

function readSavedCameraId(): string {
  try {
    return localStorage.getItem(CAMERA_STORAGE_KEY) || "default";
  } catch (err) {
    blackBox.logUiActionError("video_settings_read_camera_id", err);
    return "default";
  }
}

function saveCameraId(deviceId: string): void {
  try {
    localStorage.setItem(CAMERA_STORAGE_KEY, deviceId);
  } catch (err) {
    blackBox.logUiActionError("video_settings_save_camera_id", err);
  }
}

function detectWebGlRenderer(): string | null {
  try {
    const canvas = document.createElement("canvas");
    const gl =
      canvas.getContext("webgl2") ??
      canvas.getContext("webgl") ??
      canvas.getContext("experimental-webgl");
    if (!gl) return null;
    const ext = (gl as WebGLRenderingContext).getExtension(
      "WEBGL_debug_renderer_info"
    );
    if (!ext) return null;
    const renderer = (gl as WebGLRenderingContext).getParameter(
      ext.UNMASKED_RENDERER_WEBGL
    );
    return typeof renderer === "string" && renderer.trim()
      ? renderer.trim()
      : null;
  } catch {
    return null;
  }
}

export interface VideoScreenSettingsTabProps {
  hideDesktopOnly: boolean;
  cardSurfaceClass?: string;
}

/**
 * Вкладка настроек «Видео и экран»:
 * - На ПК: все параметры захвата экрана WGC (мониторы, разрешение с проверкой DPI,
 *   30/60 FPS, приоритет энкодера, CBR-Lock битрейт, GPU/CPU кодировщик и аппаратное
 *   ускорение, системный звук трансляции), громкость просмотра чужих стримов и тест веб-камеры.
 * - На Android / узких экранах: просмотр чужих стримов (громкость, аппаратное декодирование
 *   и автоповорот) и выбор/тест камеры устройства.
 */
export function VideoScreenSettingsTab({
  hideDesktopOnly,
  cardSurfaceClass = "rounded-xl border border-white/[0.06] bg-[#0d0f12] p-4",
}: VideoScreenSettingsTabProps) {
  const streamConfig = useAppStore((s) => s.streamConfig);
  const localScreenStream = useAppStore((s) => s.localScreenStream);
  const streamVolume = useAppStore((s) => s.streamVolume);
  const setStreamConfig = useAppStore((s) => s.setStreamConfig);
  const updateLiveStreamConfig = useAppStore((s) => s.updateLiveStreamConfig);
  const setStreamVolume = useAppStore((s) => s.setStreamVolume);
  const pushToast = useAppStore((s) => s.pushToast);

  const [screenSize, setScreenSize] = useState(() =>
    getPhysicalScreenResolution()
  );
  const [sources, setSources] = useState<CaptureSourcesResponse>({
    monitors: [],
    windows: [],
  });
  const [loadingSources, setLoadingSources] = useState(false);
  const [hwProfile, setHwProfile] = useState<HardwareProfileInfo | null>(null);
  const [webglGpu, setWebglGpu] = useState<string | null>(null);

  // Веб-камера (перечисление устройств и локальный предпросмотр)
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([]);
  const [selectedCameraId, setSelectedCameraId] = useState<string>(() =>
    readSavedCameraId()
  );
  const [cameraPreviewActive, setCameraPreviewActive] = useState(false);
  const [cameraLoading, setCameraLoading] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const cameraVideoRef = useRef<HTMLVideoElement | null>(null);

  const stopCameraPreview = () => {
    if (cameraStreamRef.current) {
      for (const track of cameraStreamRef.current.getTracks()) {
        try {
          track.stop();
        } catch (err) {
          blackBox.logUiActionError("video_settings_stop_camera_track", err);
        }
      }
      cameraStreamRef.current = null;
    }
    if (cameraVideoRef.current) {
      cameraVideoRef.current.srcObject = null;
    }
    setCameraPreviewActive(false);
    setCameraLoading(false);
  };

  const refreshVideoDevices = async () => {
    try {
      if (!navigator.mediaDevices?.enumerateDevices) return;
      const devices = await navigator.mediaDevices.enumerateDevices();
      setCameras(devices.filter((d) => d.kind === "videoinput"));
    } catch (err) {
      console.warn("[VideoSettings] enumerateDevices warning:", err);
      blackBox.logUiActionError("video_settings_enumerate_cameras", err);
    }
  };

  const refreshMonitors = async () => {
    setScreenSize(getPhysicalScreenResolution());
    if (hideDesktopOnly) return;
    setLoadingSources(true);
    try {
      const res = await listCaptureSources();
      setSources(res);
    } catch (err) {
      blackBox.logUiActionError("video_settings_list_capture_sources", err);
    } finally {
      setLoadingSources(false);
    }
  };

  useEffect(() => {
    void refreshVideoDevices();
    setWebglGpu(detectWebGlRenderer());
    if (!hideDesktopOnly) {
      void refreshMonitors();
      void getHardwareProfile().then((hw) => {
        if (hw) setHwProfile(hw);
      });
    }
    return () => {
      stopCameraPreview();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hideDesktopOnly]);

  const startCameraPreview = async (deviceIdOverride?: string) => {
    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraError("Захват камеры недоступен в текущей среде");
      return;
    }
    stopCameraPreview();
    setCameraLoading(true);
    setCameraError(null);

    const targetId = deviceIdOverride ?? selectedCameraId;
    const videoConstraint: MediaTrackConstraints =
      targetId && targetId !== "default"
        ? {
            deviceId: { ideal: targetId },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          }
        : {
            width: { ideal: 1280 },
            height: { ideal: 720 },
          };

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraint,
        audio: false,
      });
      cameraStreamRef.current = stream;
      setCameraPreviewActive(true);
      await refreshVideoDevices();
      window.requestAnimationFrame(() => {
        if (cameraVideoRef.current && cameraStreamRef.current) {
          cameraVideoRef.current.srcObject = cameraStreamRef.current;
          void cameraVideoRef.current.play().catch((playErr) => {
            if (!(playErr instanceof DOMException && playErr.name === "AbortError")) {
              blackBox.logUiActionError("video_settings_camera_play", playErr);
            }
          });
        }
      });
    } catch (err) {
      stopCameraPreview();
      blackBox.logUiActionError("video_settings_camera_preview", err);
      const msg =
        err instanceof Error && err.name === "NotAllowedError"
          ? "Доступ к камере отклонён в настройках системы"
          : err instanceof Error && err.name === "NotFoundError"
            ? "Веб-камера не обнаружена на устройстве"
            : "Не удалось включить предпросмотр камеры";
      setCameraError(msg);
      pushToast(msg, "error");
    } finally {
      setCameraLoading(false);
    }
  };

  const applyStreamPatch = (
    patch: Partial<StreamQualityConfig>,
    toastMsg?: string
  ) => {
    if (localScreenStream) {
      void updateLiveStreamConfig(patch);
    } else {
      setStreamConfig(patch);
      if (toastMsg) {
        pushToast(toastMsg, "success");
      }
    }
  };

  const resolutionOptions = getResolutionOptions(screenSize, streamConfig.fps);
  const dynamicBitrates = getDynamicStreamBitrates(
    streamConfig.resolution,
    streamConfig.fps,
    screenSize
  );
  const minBitrateMbps =
    Math.round((dynamicBitrates.minBitrate / 1_000_000) * 10) / 10;
  const maxBitrateMbps =
    Math.round((dynamicBitrates.maxBitrate / 1_000_000) * 10) / 10;
  const selectedEncoderMeta =
    STREAM_ENCODER_OPTIONS.find((opt) => opt.id === streamConfig.encoder) ??
    STREAM_ENCODER_OPTIONS[0];
  const gpuSummary =
    hwProfile && hwProfile.gpuAdapters.length > 0
      ? hwProfile.gpuAdapters.join(" · ")
      : webglGpu || "Аппаратный GPU-конвейер активен";

  return (
    <div className="space-y-4">
      {/* 1. Настройки захвата экрана и трансляции (только ПК) */}
      {!hideDesktopOnly && (
        <>
          <div className={`space-y-4 ${cardSurfaceClass}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
                  <Monitor className="h-4 w-4 text-[#3b82f6]" />
                  Захват экрана и качество трансляции
                </div>
                <p className="mt-0.5 text-[11px] text-zinc-500">
                  Параметры по умолчанию для демонстрации монитора и окон игр (WGC)
                  {localScreenStream ? " — применяются на лету" : ""}
                </p>
              </div>
              <span className="rounded-md border border-white/[0.08] bg-[#14171c] px-2 py-0.5 font-mono text-[10px] text-zinc-400">
                Монитор: {screenSize.width}×{screenSize.height}
              </span>
            </div>

            {/* Разрешение трансляции */}
            <div>
              <label className="mb-2 block text-xs font-medium text-zinc-300">
                Разрешение трансляции
              </label>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {resolutionOptions.map((r) => {
                  const isSelected = streamConfig.resolution === r.id;
                  return (
                    <button
                      key={r.id}
                      type="button"
                      disabled={!r.supported}
                      title={r.disabledReason}
                      onClick={() => {
                        if (!r.supported) return;
                        applyStreamPatch(
                          {
                            resolution: r.id,
                            bitrateMbps: r.defaultBitrateMbps,
                          },
                          `Разрешение трансляции: ${r.label}`
                        );
                      }}
                      className={`flex items-center justify-between rounded-xl border px-3 py-2 text-left transition ${
                        !r.supported
                          ? "cursor-not-allowed border-white/[0.04] bg-[#14171c]/40 text-zinc-600 opacity-55"
                          : isSelected
                            ? "border-[#3b82f6] bg-[#3b82f6]/15 text-white"
                            : "border-white/[0.06] bg-[#14171c] text-zinc-300 hover:border-white/[0.14]"
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold">
                          <span>{r.label}</span>
                          {r.id === "native" && (
                            <span className="rounded bg-[#10b981]/20 px-1.5 py-0.5 text-[9px] font-medium text-[#34d399]">
                              Рек.
                            </span>
                          )}
                        </div>
                        <div className="truncate text-[10px] opacity-75">
                          {r.sub}
                        </div>
                      </div>
                      <span className="ml-2 shrink-0 font-mono text-[10px] opacity-75">
                        {r.supported ? `${r.defaultBitrateMbps} Mbps` : "—"}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* FPS и Приоритет энкодера */}
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-zinc-300">
                  Частота кадров (FPS)
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {FPS_OPTIONS.map((fps) => (
                    <button
                      key={fps}
                      type="button"
                      onClick={() =>
                        applyStreamPatch(
                          {
                            fps,
                            bitrateMbps: getTargetBitrateMbps(
                              streamConfig.resolution,
                              fps
                            ),
                          },
                          `Частота трансляции: ${fps} FPS`
                        )
                      }
                      className={`rounded-xl border py-2 font-mono text-xs font-semibold transition ${
                        streamConfig.fps === fps
                          ? "border-[#3b82f6] bg-[#3b82f6]/15 text-white"
                          : "border-white/[0.06] bg-[#14171c] text-zinc-400 hover:border-white/[0.12]"
                      }`}
                    >
                      {fps} FPS
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-medium text-zinc-300">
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
                        applyStreamPatch(
                          { priority: item.id },
                          `Приоритет: ${item.label}`
                        )
                      }
                      className={`rounded-xl border py-2 text-xs font-medium transition ${
                        streamConfig.priority === item.id
                          ? "border-[#10b981] bg-[#10b981]/15 text-[#10b981]"
                          : "border-white/[0.06] bg-[#14171c] text-zinc-400 hover:border-white/[0.12]"
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Битрейт CBR-Lock */}
            <div className="border-t border-white/[0.06] pt-3">
              <div className="mb-1.5 flex items-center justify-between text-xs">
                <span className="flex items-center gap-1.5 font-medium text-zinc-300">
                  <Sliders className="h-3.5 w-3.5 text-[#3b82f6]" />
                  Целевой битрейт пресета ({minBitrateMbps}–{maxBitrateMbps} Мбит/с)
                </span>
                <span className="font-mono font-semibold text-[#3b82f6]">
                  {maxBitrateMbps} Мбит/с
                </span>
              </div>
              <input
                type="range"
                min={minBitrateMbps}
                max={maxBitrateMbps}
                step={0.5}
                value={Math.max(
                  minBitrateMbps,
                  Math.min(maxBitrateMbps, streamConfig.bitrateMbps)
                )}
                onChange={(e) =>
                  applyStreamPatch({ bitrateMbps: Number(e.target.value) })
                }
                className="sparta-range w-full"
              />
              <div className="mt-1 flex justify-between font-mono text-[10px] text-zinc-500">
                <span>8 Mbps (720p/60)</span>
                <span>15 Mbps (1080p/60)</span>
                <span>20 Mbps (2K/60)</span>
              </div>
            </div>

            {/* Системный звук трансляции */}
            <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-[#14171c] px-3 py-2.5 text-xs text-zinc-200">
              <span className="flex min-w-0 items-center gap-2">
                <Volume2 className="h-4 w-4 shrink-0 text-[#10b981]" />
                <span className="min-w-0">
                  Захватывать системный звук экрана и игр (стерео Opus 192 kbps +
                  WASAPI Loopback)
                </span>
              </span>
              <input
                type="checkbox"
                checked={streamConfig.includeAudio}
                onChange={(e) =>
                  applyStreamPatch(
                    { includeAudio: e.target.checked },
                    e.target.checked
                      ? "Захват системного звука включён"
                      : "Захват системного звука отключён"
                  )
                }
                className="h-4 w-4 shrink-0 accent-[#10b981]"
              />
            </label>
          </div>

          {/* 2. Аппаратное ускорение видео и кодировщик GPU / CPU */}
          <div className={`space-y-3 ${cardSurfaceClass}`}>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
                <Cpu className="h-4 w-4 text-[#10b981]" />
                Аппаратное ускорение видео и кодировщик (GPU / CPU)
              </div>
              <span className="inline-flex items-center gap-1 rounded-md border border-[#10b981]/30 bg-[#10b981]/10 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                <Sparkles className="h-2.5 w-2.5" />
                {streamConfig.encoder === "cpu_vp8" ? "CPU режим" : "GPU активно"}
              </span>
            </div>

            <select
              value={streamConfig.encoder}
              onChange={(e) => {
                applyStreamPatch(
                  { encoder: e.target.value as StreamEncoderPreference },
                  "Кодировщик трансляции сохранён"
                );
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
              <p className="text-[11px] text-zinc-500">
                {selectedEncoderMeta.description}
              </p>
            )}

            <div className="rounded-xl border border-white/[0.05] bg-[#14171c] px-3 py-2.5 text-[11px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-400">Видеоадаптер системы</span>
                <span className="truncate font-mono text-zinc-200" title={gpuSummary}>
                  {gpuSummary}
                </span>
              </div>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {[
                  "GPU-композитинг",
                  "Zero-Copy",
                  "Аппаратное декодирование",
                  "H.264 / HEVC / AV1",
                ].map((badge) => (
                  <span
                    key={badge}
                    className="rounded-md border border-white/[0.06] bg-[#0d0f12] px-2 py-0.5 text-[10px] text-zinc-400"
                  >
                    {badge}
                  </span>
                ))}
              </div>
            </div>
          </div>

          {/* 3. Подключённые мониторы Windows (WGC) */}
          <div className={`space-y-2.5 ${cardSurfaceClass}`}>
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-semibold text-zinc-200">
                Обнаруженные мониторы ({sources.monitors.length})
              </div>
              <button
                type="button"
                onClick={() => void refreshMonitors()}
                className="inline-flex items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.03] px-2.5 py-1 text-[11px] text-zinc-300 transition hover:bg-white/[0.07]"
              >
                <RefreshCw
                  className={`h-3 w-3 ${loadingSources ? "animate-spin" : ""}`}
                />
                Обновить
              </button>
            </div>
            {sources.monitors.length > 0 ? (
              <div className="space-y-1.5">
                {sources.monitors.map((m) => (
                  <div
                    key={m.id}
                    className="flex items-center justify-between rounded-xl border border-white/[0.05] bg-[#14171c] px-3 py-2 text-xs"
                  >
                    <span className="flex min-w-0 items-center gap-2 text-zinc-200">
                      <Monitor className="h-3.5 w-3.5 shrink-0 text-[#10b981]" />
                      <span className="truncate">{m.name}</span>
                      {m.isPrimary && (
                        <span className="shrink-0 rounded bg-[#3b82f6]/15 px-1.5 py-0.5 text-[10px] text-blue-300">
                          Основной
                        </span>
                      )}
                    </span>
                    <span className="ml-2 shrink-0 font-mono text-[11px] text-zinc-400">
                      {m.width}×{m.height}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-[11px] text-zinc-500">
                Основной экран {screenSize.width}×{screenSize.height}. Выбор
                конкретного монитора или окна игры открывается при запуске
                трансляции.
              </p>
            )}
          </div>
        </>
      )}

      {/* 4. Просмотр трансляций (ПК и Android) */}
      <div className={`space-y-3 ${cardSurfaceClass}`}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
            <Volume2 className="h-4 w-4 text-[#3b82f6]" />
            Просмотр трансляций друзей
          </div>
          <div className="flex items-center gap-1.5">
            <span className="font-mono text-xs font-semibold text-zinc-200">
              {streamVolume}%
            </span>
            {streamVolume !== 100 && (
              <button
                type="button"
                onClick={() => setStreamVolume(100)}
                className="rounded-md border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-zinc-300 transition hover:bg-white/[0.1]"
              >
                100%
              </button>
            )}
          </div>
        </div>
        <div>
          <div className="mb-1.5 text-[11px] text-zinc-400">
            Громкость звука входящей трансляции (0%–200%)
          </div>
          <input
            type="range"
            min={0}
            max={200}
            step={5}
            value={streamVolume}
            onChange={(e) => setStreamVolume(Number(e.target.value))}
            className="sparta-range w-full"
          />
          <div className="mt-1 flex justify-between font-mono text-[10px] text-zinc-500">
            <span>0%</span>
            <span>100%</span>
            <span>200%</span>
          </div>
        </div>

        {hideDesktopOnly && (
          <div className="rounded-xl border border-white/[0.05] bg-[#0d0f12] px-3 py-2.5 text-[11px] text-zinc-400">
            На Android включено аппаратное декодирование видеопотока и
            автоматический поворот в альбомный режим при открытии трансляции на
            весь экран.
          </div>
        )}
      </div>

      {/* 5. Веб-камера и видеовход (ПК и Android) */}
      <div className={`space-y-3 ${cardSurfaceClass}`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
              <Camera className="h-4 w-4 text-[#10b981]" />
              Веб-камера и видеовход
            </div>
            <p className="mt-0.5 text-[11px] text-zinc-500">
              Выбор и локальная проверка камеры устройства (используется для
              QR-сканера и видеозахвата)
            </p>
          </div>
          <button
            type="button"
            onClick={() => void refreshVideoDevices()}
            className="inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.03] px-2.5 text-[11px] text-zinc-300 transition hover:bg-white/[0.07]"
          >
            <RefreshCw className="h-3 w-3" />
            Обновить
          </button>
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <select
            value={selectedCameraId}
            onChange={(e) => {
              const nextId = e.target.value;
              setSelectedCameraId(nextId);
              saveCameraId(nextId);
              if (cameraPreviewActive) {
                void startCameraPreview(nextId);
              }
            }}
            className="min-h-[40px] w-full min-w-0 flex-1 rounded-xl border border-white/[0.08] bg-[#14171c] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-[#3b82f6]"
          >
            <option value="default">По умолчанию (система)</option>
            {cameras.map((cam, idx) => (
              <option key={cam.deviceId || idx} value={cam.deviceId}>
                {cam.label || `Камера ${idx + 1}`}
              </option>
            ))}
          </select>

          <button
            type="button"
            disabled={cameraLoading}
            onClick={() => {
              if (cameraPreviewActive) {
                stopCameraPreview();
              } else {
                void startCameraPreview();
              }
            }}
            className={`inline-flex min-h-[40px] shrink-0 items-center justify-center gap-1.5 rounded-xl border px-3.5 text-xs font-semibold transition disabled:opacity-50 ${
              cameraPreviewActive
                ? "border-rose-500/40 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25"
                : "border-[#3b82f6]/40 bg-[#3b82f6]/15 text-blue-200 hover:bg-[#3b82f6]/25"
            }`}
          >
            {cameraPreviewActive ? (
              <>
                <CameraOff className="h-3.5 w-3.5" />
                Остановить
              </>
            ) : (
              <>
                <Camera className="h-3.5 w-3.5" />
                {cameraLoading ? "Включение..." : "Проверить камеру"}
              </>
            )}
          </button>
        </div>

        {cameras.length === 0 && !cameraPreviewActive && (
          <p className="text-[11px] text-zinc-500">
            Нажмите «Проверить камеру», чтобы запросить список доступных
            видеоустройств системы.
          </p>
        )}

        {cameraError && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
            {cameraError}
          </div>
        )}

        {cameraPreviewActive && (
          <div className="overflow-hidden rounded-xl border border-[#10b981]/30 bg-black">
            <video
              ref={cameraVideoRef}
              autoPlay
              playsInline
              muted
              className="aspect-video w-full object-cover"
            />
          </div>
        )}
      </div>
    </div>
  );
}
