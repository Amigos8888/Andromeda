import { useEffect, useRef, useState } from "react";
import {
  EyeOff,
  Maximize2,
  Minimize2,
  Monitor,
  PictureInPicture2,
  Volume2,
  VolumeX,
} from "lucide-react";
import { blackBox } from "../features/diagnostics/blackBox";
import { setAndroidScreenOrientation } from "../features/mobile/androidBridge";
import {
  isAndroidPlatform,
  useIsMobileViewport,
} from "../features/mobile/platform";
import { useAppStore } from "../store/useAppStore";
import type { StreamTelemetry } from "../types/app";
import { audioEngine } from "../webrtc/audioEngine";
import { meshManager } from "../webrtc/meshManager";

export function StreamPlayer() {
  const localScreenStream = useAppStore((s) => s.localScreenStream);
  const remoteScreens = useAppStore((s) => s.remoteScreens);
  const focusedStreamPeerId = useAppStore((s) => s.focusedStreamPeerId);
  const streamViewerVisible = useAppStore((s) => s.streamViewerVisible);
  const streamConfig = useAppStore((s) => s.streamConfig);
  const streamVolume = useAppStore((s) => s.streamVolume);

  const setFocusedStreamPeerId = useAppStore((s) => s.setFocusedStreamPeerId);
  const setStreamViewerVisible = useAppStore((s) => s.setStreamViewerVisible);
  const updateLiveStreamConfig = useAppStore((s) => s.updateLiveStreamConfig);
  const setStreamVolume = useAppStore((s) => s.setStreamVolume);

  const isAndroid = isAndroidPlatform();
  const isMobileViewport = useIsMobileViewport();
  const isMobileDevice = isAndroid || isMobileViewport;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [isNativeFullscreen, setIsNativeFullscreen] = useState(false);
  const [isMobileOverlayFullscreen, setIsMobileOverlayFullscreen] =
    useState(false);
  const [isPhoneLandscape, setIsPhoneLandscape] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [isPip, setIsPip] = useState(false);
  const [telemetry, setTelemetry] = useState<StreamTelemetry | null>(null);

  const remoteList = Object.values(remoteScreens);
  const activeKey =
    focusedStreamPeerId &&
    (focusedStreamPeerId === "__self__"
      ? Boolean(localScreenStream)
      : Boolean(remoteScreens[focusedStreamPeerId]))
      ? focusedStreamPeerId
      : remoteList[0]?.peerId ?? (localScreenStream ? "__self__" : null);

  const isLocal = activeKey === "__self__";
  const activeRemote = !isLocal && activeKey ? remoteScreens[activeKey] : null;
  const activeStream = isLocal
    ? localScreenStream
    : activeRemote?.stream ?? null;

  // Отслеживаем физический поворот телефона в горизонтальный режим:
  // при повороте смартфона с активным стримом автоматически разворачиваем видео на весь экран (100dvh)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const updateOrientation = () => {
      const isShortLandscape =
        (isAndroid || window.innerHeight < 560) &&
        window.innerWidth > window.innerHeight;
      setIsPhoneLandscape(isShortLandscape);
    };
    updateOrientation();
    window.addEventListener("resize", updateOrientation);
    window.addEventListener("orientationchange", updateOrientation);
    return () => {
      window.removeEventListener("resize", updateOrientation);
      window.removeEventListener("orientationchange", updateOrientation);
    };
  }, [isAndroid]);

  const isFullscreen =
    isNativeFullscreen || isMobileOverlayFullscreen || isPhoneLandscape;

  // При размонтировании плеера всегда возвращаем свободную ориентацию экрана на Android
  useEffect(() => {
    return () => {
      if (isAndroid) {
        setAndroidScreenOrientation("unspecified");
      }
    };
  }, [isAndroid]);

  useEffect(() => {
    const videoEl = videoRef.current;
    if (!videoEl || !activeStream) return;

    // Если свой предпросмотр скрыт — ставим локальный <video> на паузу, не прерывая стрим для друзей
    if (isLocal && !streamViewerVisible) {
      videoEl.pause();
      return;
    }

    const ensurePlay = () => {
      if (isLocal && !streamViewerVisible) return;
      videoEl.play().catch((err) => {
        if (!(err instanceof DOMException && err.name === "AbortError")) {
          blackBox.logUiActionError("stream_player_video_play", err);
        }
      });
    };

    videoEl.srcObject = activeStream;
    videoEl.muted = true; // Звук стрима идет через AudioEngine с отдельной громкостью 0–200%
    ensurePlay();

    const onEnterPip = () => setIsPip(true);
    const onLeavePip = () => setIsPip(false);
    videoEl.addEventListener("loadedmetadata", ensurePlay);
    videoEl.addEventListener("enterpictureinpicture", onEnterPip);
    videoEl.addEventListener("leavepictureinpicture", onLeavePip);
    const videoTracks = activeStream.getVideoTracks();
    for (const track of videoTracks) {
      track.addEventListener("unmute", ensurePlay);
    }

    return () => {
      videoEl.removeEventListener("loadedmetadata", ensurePlay);
      videoEl.removeEventListener("enterpictureinpicture", onEnterPip);
      videoEl.removeEventListener("leavepictureinpicture", onLeavePip);
      for (const track of videoTracks) {
        track.removeEventListener("unmute", ensurePlay);
      }
      videoEl.pause();
      videoEl.srcObject = null;
    };
  }, [activeStream, isLocal, streamViewerVisible]);

  useEffect(() => {
    if (!activeKey) {
      setTelemetry(null);
      return;
    }

    let cancelled = false;
    const poll = async () => {
      const stats = await meshManager.getStreamTelemetry(activeKey);
      if (!cancelled && stats) {
        setTelemetry(stats);
      }
    };

    void poll();
    const timer = window.setInterval(() => void poll(), 1_500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeKey]);

  useEffect(() => {
    const onFsChange = () => {
      setIsNativeFullscreen(Boolean(document.fullscreenElement));
      // Фикс зелёного кадра при входе/выходе из Fullscreen в WebView2
      const videoEl = videoRef.current;
      if (videoEl && videoEl.srcObject) {
        videoEl.play().catch((err) => {
          if (!(err instanceof DOMException && err.name === "AbortError")) {
            blackBox.logUiActionError("stream_player_fullscreen_play", err);
          }
        });
        window.requestAnimationFrame(() => {
          videoRef.current?.play().catch((err) => {
            if (!(err instanceof DOMException && err.name === "AbortError")) {
              blackBox.logUiActionError("stream_player_fullscreen_raf_play", err);
            }
          });
        });
      }
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  if (!activeStream || !activeKey) {
    return null;
  }

  const toggleFullscreen = async () => {
    if (isMobileDevice) {
      const nextFs = !(isMobileOverlayFullscreen || isPhoneLandscape);
      setIsMobileOverlayFullscreen(nextFs);
      setControlsVisible(true);
      if (isAndroid) {
        setAndroidScreenOrientation(nextFs ? "landscape" : "unspecified");
      }
      if (!nextFs && document.fullscreenElement) {
        await document.exitFullscreen().catch((err) => {
          blackBox.logUiActionError("stream_player_exit_fullscreen_mobile", err);
        });
      }
      return;
    }

    const el = containerRef.current;
    if (!el) return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await el.requestFullscreen();
      }
    } catch (err) {
      console.warn("[StreamPlayer] Fullscreen toggle warning:", err);
      blackBox.logUiActionError("stream_player_toggle_fullscreen", err);
    }
  };

  const togglePip = async () => {
    const videoEl = videoRef.current;
    if (!videoEl || !("pictureInPictureEnabled" in document)) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        setIsPip(false);
      } else {
        videoEl.disablePictureInPicture = false;
        await videoEl.requestPictureInPicture();
        setIsPip(true);
      }
    } catch (err) {
      console.warn("[StreamPlayer] Picture-in-Picture toggle warning:", err);
      blackBox.logUiActionError("stream_player_toggle_pip", err);
    }
  };

  const allStreamSources: Array<{ id: string; label: string }> = [
    ...remoteList.map((r) => ({ id: r.peerId, label: r.peerName })),
    ...(localScreenStream ? [{ id: "__self__", label: "Ваш экран" }] : []),
  ];

  const useFixedViewportFullscreen =
    isMobileOverlayFullscreen || isPhoneLandscape;
  const showOverlayBars = !useFixedViewportFullscreen || controlsVisible;

  return (
    <div
      ref={containerRef}
      style={{
        transform: "translateZ(0)",
        backfaceVisibility: "hidden",
        willChange: "transform",
        backgroundColor: "#000",
        ...(useFixedViewportFullscreen
          ? {
              paddingLeft: "env(safe-area-inset-left, 0px)",
              paddingRight: "env(safe-area-inset-right, 0px)",
              paddingTop: "env(safe-area-inset-top, 0px)",
              paddingBottom: "env(safe-area-inset-bottom, 0px)",
            }
          : {}),
      }}
      className={
        useFixedViewportFullscreen
          ? "fixed inset-0 z-50 flex h-[100dvh] w-screen items-center justify-center overflow-hidden bg-black"
          : "group relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-white/[0.06] bg-black"
      }
    >
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        disablePictureInPicture={!isPip}
        onClick={() => {
          if (useFixedViewportFullscreen) {
            setControlsVisible((v) => !v);
          }
        }}
        onDoubleClick={() => void toggleFullscreen()}
        style={{
          transform: "translateZ(0)",
          backfaceVisibility: "hidden",
          willChange: "transform",
          backgroundColor: "#000",
        }}
        className="h-full w-full bg-black object-contain"
      />

      {/* Верхняя панель: переключатель стримов, телеметрия и кнопка «Скрыть» */}
      <div
        style={
          useFixedViewportFullscreen
            ? {
                paddingTop: "max(0.75rem, env(safe-area-inset-top, 0px))",
                paddingLeft: "max(0.75rem, env(safe-area-inset-left, 0px))",
                paddingRight: "max(0.75rem, env(safe-area-inset-right, 0px))",
              }
            : undefined
        }
        className={`pointer-events-none absolute inset-x-0 top-0 flex flex-wrap items-center justify-between gap-2 bg-gradient-to-b from-black/85 via-black/45 to-transparent p-3 transition-opacity duration-200 md:flex-nowrap ${
          showOverlayBars ? "opacity-100" : "opacity-0"
        }`}
      >
        <div
          className={`flex flex-wrap items-center gap-1.5 ${
            showOverlayBars ? "pointer-events-auto" : "pointer-events-none"
          }`}
        >
          {allStreamSources.map((src) => (
            <button
              key={src.id}
              type="button"
              onClick={() => setFocusedStreamPeerId(src.id)}
              className={`flex min-h-[36px] items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium backdrop-blur-md transition ${
                src.id === activeKey
                  ? "bg-[#3b82f6] text-white"
                  : "bg-black/60 text-zinc-300 hover:bg-black/80"
              }`}
            >
              <Monitor className="h-3.5 w-3.5" />
              {src.label}
            </button>
          ))}
        </div>

        <div
          className={`flex items-center gap-2 ${
            showOverlayBars ? "pointer-events-auto" : "pointer-events-none"
          }`}
        >
          {telemetry &&
            (telemetry.width > 0 ||
              telemetry.fps > 0 ||
              telemetry.bitrateMbps > 0) && (
              <div className="hidden items-center gap-2 rounded-lg border border-white/10 bg-black/70 px-2.5 py-1 font-mono text-[11px] text-zinc-200 backdrop-blur-md md:flex">
                {telemetry.width > 0 && telemetry.height > 0 && (
                  <>
                    <span>
                      {telemetry.width}×{telemetry.height}
                    </span>
                    <span className="text-zinc-500">•</span>
                  </>
                )}
                <span className="text-[#10b981]">{telemetry.fps} FPS</span>
                <span className="text-zinc-500">•</span>
                <span>{telemetry.bitrateMbps.toFixed(1)} Mbps</span>
                <span className="text-zinc-500">•</span>
                <span className="inline-flex items-center gap-1">
                  <span>{telemetry.codec}</span>
                  <span
                    className={`rounded px-1 py-0.5 text-[9px] font-bold leading-none ${
                      telemetry.hardwareMode === "GPU"
                        ? "bg-[#10b981]/20 text-[#34d399]"
                        : "bg-amber-500/20 text-amber-300"
                    }`}
                  >
                    {telemetry.hardwareMode}
                  </span>
                </span>
                {telemetry.rttMs > 0 && (
                  <>
                    <span className="text-zinc-500">•</span>
                    <span>
                      {telemetry.transportType === "turn" ? "TURN" : "P2P"}{" "}
                      {telemetry.rttMs}ms
                    </span>
                  </>
                )}
              </div>
            )}

          <button
            type="button"
            onClick={() => {
              if (isMobileOverlayFullscreen) {
                setIsMobileOverlayFullscreen(false);
                if (isAndroid) setAndroidScreenOrientation("unspecified");
              }
              setStreamViewerVisible(false);
            }}
            title="Скрыть окно просмотра стрима"
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-white/10 bg-black/70 px-2.5 py-1 text-xs font-medium text-zinc-200 backdrop-blur-md transition hover:bg-black/90"
          >
            <EyeOff className="h-3.5 w-3.5" />
            Скрыть
          </button>
        </div>
      </div>

      {/* Нижняя панель управления стримом: отдельный ползунок громкости, PiP и Fullscreen */}
      <div
        style={
          useFixedViewportFullscreen
            ? {
                paddingBottom: "max(0.75rem, env(safe-area-inset-bottom, 0px))",
                paddingLeft: "max(0.75rem, env(safe-area-inset-left, 0px))",
                paddingRight: "max(0.75rem, env(safe-area-inset-right, 0px))",
              }
            : undefined
        }
        className={`pointer-events-none absolute inset-x-0 bottom-0 flex flex-wrap items-center justify-between gap-2 bg-gradient-to-t from-black/85 via-black/45 to-transparent p-3 transition-opacity duration-200 md:flex-nowrap ${
          showOverlayBars ? "opacity-100" : "opacity-0"
        }`}
      >
        <div
          onPointerDown={(e) => {
            e.stopPropagation();
            void audioEngine.resumeContextIfNeeded();
          }}
          className={`relative z-30 flex items-center gap-2.5 rounded-xl border border-white/10 bg-black/75 px-3 py-1.5 backdrop-blur-md ${
            showOverlayBars ? "pointer-events-auto" : "pointer-events-none"
          }`}
        >
          {!isLocal ? (
            <>
              <button
                type="button"
                onClick={() => {
                  void audioEngine.resumeContextIfNeeded();
                  setStreamVolume(streamVolume > 0 ? 0 : 100);
                }}
                title="Громкость звука стрима"
                className="flex h-8 w-8 items-center justify-center text-zinc-300 transition hover:text-white"
              >
                {streamVolume === 0 ? (
                  <VolumeX className="h-4 w-4 text-red-400" />
                ) : (
                  <Volume2 className="h-4 w-4 text-[#10b981]" />
                )}
              </button>
              <input
                type="range"
                min={0}
                max={200}
                step={1}
                value={streamVolume}
                aria-label="Громкость звука трансляции"
                onInput={(e) => {
                  void audioEngine.resumeContextIfNeeded();
                  setStreamVolume(Number((e.target as HTMLInputElement).value));
                }}
                onChange={(e) => {
                  void audioEngine.resumeContextIfNeeded();
                  setStreamVolume(Number(e.target.value));
                }}
                className="sparta-range pointer-events-auto relative z-30 w-24 cursor-pointer"
              />
              <span className="w-9 text-right font-mono text-[11px] text-zinc-300">
                {streamVolume}%
              </span>
            </>
          ) : (
            <div className="flex items-center gap-2">
              <span className="text-xs text-zinc-300">Ваш стрим</span>
              <div className="flex items-center gap-1 rounded-lg bg-white/[0.06] p-0.5">
                {([60, 30] as const).map((fps) => (
                  <button
                    key={fps}
                    type="button"
                    onClick={() => void updateLiveStreamConfig({ fps })}
                    className={`rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold transition ${
                      streamConfig.fps === fps
                        ? "bg-[#3b82f6] text-white"
                        : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {fps} FPS
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1 rounded-lg bg-white/[0.06] p-0.5">
                {(
                  [
                    { id: "smoothness", label: "Плавность" },
                    { id: "clarity", label: "Качество" },
                  ] as const
                ).map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() =>
                      void updateLiveStreamConfig({ priority: preset.id })
                    }
                    className={`rounded-md px-2 py-0.5 text-[10px] font-medium transition ${
                      streamConfig.priority === preset.id
                        ? "bg-[#10b981] text-[#06150f] font-semibold"
                        : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        <div
          className={`flex items-center gap-1.5 ${
            showOverlayBars ? "pointer-events-auto" : "pointer-events-none"
          }`}
        >
          {!isAndroid && (
            <button
              type="button"
              onClick={() => void togglePip()}
              title="Картинка в картинке (PiP)"
              className={`flex h-9 w-9 items-center justify-center rounded-lg border border-white/10 backdrop-blur-md transition ${
                isPip
                  ? "bg-[#3b82f6] text-white"
                  : "bg-black/70 text-zinc-200 hover:bg-black/90"
              }`}
            >
              <PictureInPicture2 className="h-4 w-4" />
            </button>
          )}

          <button
            type="button"
            onClick={() => void toggleFullscreen()}
            title={isFullscreen ? "Выйти из полного экрана" : "На весь экран"}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-white/10 bg-black/70 px-3 text-xs font-medium text-zinc-200 backdrop-blur-md transition hover:bg-black/90"
          >
            {isFullscreen ? (
              <>
                <Minimize2 className="h-3.5 w-3.5" />
                <span>Свернуть</span>
              </>
            ) : (
              <>
                <Maximize2 className="h-3.5 w-3.5" />
                <span>На весь экран</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
