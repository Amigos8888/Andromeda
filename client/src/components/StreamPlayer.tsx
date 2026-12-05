import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  EyeOff,
  Maximize2,
  Minimize2,
  Monitor,
  PictureInPicture2,
  Volume2,
  VolumeX,
} from "lucide-react";
import { blackBox } from "../features/diagnostics/blackBox";
import { useAppStore } from "../store/useAppStore";
import type { StreamTelemetry } from "../types/app";
import { audioEngine } from "../webrtc/audioEngine";
import { meshManager } from "../webrtc/meshManager";

const FULLSCREEN_CONTROLS_HIDE_MS = 2_500;

export const StreamPlayer = memo(function StreamPlayer() {
  const localScreenStream = useAppStore((s) => s.localScreenStream);
  const remoteScreens = useAppStore((s) => s.remoteScreens);
  const focusedStreamPeerId = useAppStore((s) => s.focusedStreamPeerId);
  const streamViewerVisible = useAppStore((s) => s.streamViewerVisible);
  const mainWindowObscured = useAppStore((s) => s.mainWindowObscured);
  const streamConfig = useAppStore((s) => s.streamConfig);
  const streamVolume = useAppStore((s) => s.streamVolume);

  const setFocusedStreamPeerId = useAppStore((s) => s.setFocusedStreamPeerId);
  const setStreamViewerVisible = useAppStore((s) => s.setStreamViewerVisible);
  const updateLiveStreamConfig = useAppStore((s) => s.updateLiveStreamConfig);
  const setStreamVolume = useAppStore((s) => s.setStreamVolume);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fallbackVideoRef = useRef<HTMLVideoElement | null>(null);
  const pipVideoRef = useRef<HTMLVideoElement | null>(null);
  const pipStreamRef = useRef<MediaStream | null>(null);
  const hideControlsTimerRef = useRef<number | null>(null);
  const lastNonZeroVolumeRef = useRef<number>(100);

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [showStatsOverlay, setShowStatsOverlay] = useState(false);
  const [isPip, setIsPip] = useState(false);
  const [telemetry, setTelemetry] = useState<StreamTelemetry | null>(null);
  const [docHidden, setDocHidden] = useState(() =>
    typeof document !== "undefined" ? document.hidden : false
  );

  if (streamVolume > 0) {
    lastNonZeroVolumeRef.current = streamVolume;
  }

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

  const nativeDecoder = activeKey
    ? meshManager.getNativeDecoder(activeKey)
    : null;
  const isNativeCanvasMode = Boolean(nativeDecoder);

  const clearHideControlsTimer = useCallback(() => {
    if (hideControlsTimerRef.current !== null) {
      window.clearTimeout(hideControlsTimerRef.current);
      hideControlsTimerRef.current = null;
    }
  }, []);

  const bumpFullscreenControls = useCallback(() => {
    setControlsVisible(true);
    clearHideControlsTimer();
    if (document.fullscreenElement) {
      hideControlsTimerRef.current = window.setTimeout(() => {
        hideControlsTimerRef.current = null;
        setControlsVisible(false);
      }, FULLSCREEN_CONTROLS_HIDE_MS);
    }
  }, [clearHideControlsTimer]);

  const cleanupTempPip = () => {
    if (pipStreamRef.current) {
      for (const track of pipStreamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      pipStreamRef.current = null;
    }
    if (pipVideoRef.current) {
      pipVideoRef.current.pause();
      pipVideoRef.current.srcObject = null;
      pipVideoRef.current.remove();
      pipVideoRef.current = null;
    }
    setIsPip(false);
  };

  useEffect(() => {
    const onVisChange = () => {
      setDocHidden(document.hidden);
    };
    document.addEventListener("visibilitychange", onVisChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisChange);
    };
  }, []);

  // Прямая привязка к нативному WebCodecs <canvas> без промежуточного <video> и captureStream().
  // При скрытии окна, перекрытии игрой (mainWindowObscured) или сворачивании в трей —
  // декодер и rAF полностью останавливаются, если не открыт PiP (Audit 2.5).
  const isObscuredOrHidden = docHidden || mainWindowObscured;
  useEffect(() => {
    if (!nativeDecoder) return;
    const canvasEl = canvasRef.current;
    const shouldRender =
      Boolean(canvasEl) && streamViewerVisible && (!isObscuredOrHidden || isPip);

    if (shouldRender && canvasEl) {
      nativeDecoder.attachCanvas(canvasEl);
    } else {
      nativeDecoder.attachCanvas(null, false);
    }

    return () => {
      nativeDecoder.attachCanvas(null, true);
    };
  }, [nativeDecoder, streamViewerVisible, isObscuredOrHidden, isPip]);

  // Запасной режим <video> только для браузерного/тестового предпросмотра без нативного декодера
  useEffect(() => {
    if (isNativeCanvasMode) return;
    const videoEl = fallbackVideoRef.current;
    if (!videoEl || !activeStream) return;

    if (!streamViewerVisible || (isObscuredOrHidden && !isPip)) {
      videoEl.pause();
      videoEl.srcObject = null;
      return;
    }

    const ensurePlay = () => {
      if (!streamViewerVisible) return;
      videoEl.play().catch((err) => {
        if (!(err instanceof DOMException && err.name === "AbortError")) {
          blackBox.logUiActionError("stream_player_video_play", err);
        }
      });
    };

    videoEl.srcObject = activeStream;
    videoEl.muted = true;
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
  }, [
    isNativeCanvasMode,
    activeStream,
    streamViewerVisible,
    isObscuredOrHidden,
    isPip,
  ]);

  useEffect(() => {
    return () => {
      clearHideControlsTimer();
      if (
        document.pictureInPictureElement &&
        pipVideoRef.current === document.pictureInPictureElement
      ) {
        void document.exitPictureInPicture().catch(() => {});
      }
      cleanupTempPip();
    };
  }, [activeKey, clearHideControlsTimer]);

  useEffect(() => {
    if (!activeKey || !streamViewerVisible || (isObscuredOrHidden && !isPip)) {
      if (!activeKey) setTelemetry(null);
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
  }, [activeKey, streamViewerVisible, isObscuredOrHidden, isPip]);

  useEffect(() => {
    const onFsChange = () => {
      const fs = Boolean(document.fullscreenElement);
      setIsFullscreen(fs);
      if (fs) {
        bumpFullscreenControls();
      } else {
        clearHideControlsTimer();
        setControlsVisible(true);
      }
      const videoEl = fallbackVideoRef.current;
      if (videoEl && videoEl.srcObject) {
        videoEl.play().catch((err) => {
          if (!(err instanceof DOMException && err.name === "AbortError")) {
            blackBox.logUiActionError("stream_player_fullscreen_play", err);
          }
        });
      }
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, [bumpFullscreenControls, clearHideControlsTimer]);

  const toggleFullscreen = useCallback(async () => {
    const el = containerRef.current;
    if (!el) return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await el.requestFullscreen();
      }
    } catch (err) {
      blackBox.logUiActionError("stream_player_toggle_fullscreen", err);
    }
  }, []);

  // Горячие клавиши плеера (Audit 12.3): F — полный экран, M — звук стрима, Space — показать контролы / mute
  useEffect(() => {
    if (!activeStream || !activeKey || !streamViewerVisible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.ctrlKey || e.altKey || e.metaKey) return;

      if (isFullscreen) {
        bumpFullscreenControls();
      }

      if (e.code === "KeyF") {
        e.preventDefault();
        void toggleFullscreen();
      } else if (e.code === "KeyM" && !isLocal) {
        e.preventDefault();
        void audioEngine.resumeContextIfNeeded();
        setStreamVolume(streamVolume > 0 ? 0 : lastNonZeroVolumeRef.current);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeStream,
    activeKey,
    streamViewerVisible,
    isFullscreen,
    isLocal,
    streamVolume,
    setStreamVolume,
    bumpFullscreenControls,
    toggleFullscreen,
  ]);

  if (!activeStream || !activeKey) {
    return null;
  }

  const togglePip = async () => {
    if (!("pictureInPictureEnabled" in document)) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        cleanupTempPip();
        return;
      }

      if (isNativeCanvasMode) {
        const canvasEl = canvasRef.current;
        if (!canvasEl || typeof canvasEl.captureStream !== "function") return;
        cleanupTempPip();
        // 60 FPS PiP вместо захардкоженных 30 FPS (Audit 12.3)
        const pipFps = Math.max(
          30,
          Math.min(
            60,
            telemetry && telemetry.fps >= 45 ? 60 : streamConfig.fps || 60
          )
        );
        const tempStream = canvasEl.captureStream(pipFps);
        const tempVideo = document.createElement("video");
        tempVideo.muted = true;
        tempVideo.playsInline = true;
        tempVideo.autoplay = true;
        tempVideo.srcObject = tempStream;
        tempVideo.style.position = "fixed";
        tempVideo.style.width = "1px";
        tempVideo.style.height = "1px";
        tempVideo.style.opacity = "0";
        tempVideo.style.pointerEvents = "none";
        document.body.appendChild(tempVideo);
        pipStreamRef.current = tempStream;
        pipVideoRef.current = tempVideo;

        tempVideo.addEventListener(
          "leavepictureinpicture",
          () => {
            cleanupTempPip();
          },
          { once: true }
        );
        await tempVideo.play();
        await tempVideo.requestPictureInPicture();
        setIsPip(true);
        return;
      }

      const videoEl = fallbackVideoRef.current;
      if (!videoEl) return;
      videoEl.disablePictureInPicture = false;
      await videoEl.requestPictureInPicture();
      setIsPip(true);
    } catch (err) {
      cleanupTempPip();
      blackBox.logUiActionError("stream_player_toggle_pip", err);
    }
  };

  const allStreamSources: Array<{ id: string; label: string }> = [
    ...remoteList.map((r) => ({ id: r.peerId, label: r.peerName })),
    ...(localScreenStream ? [{ id: "__self__", label: "Ваш экран" }] : []),
  ];

  const hideBars = isFullscreen && !controlsVisible;
  const droppedFrames = telemetry?.droppedFrames ?? 0;

  return (
    <div
      ref={containerRef}
      onMouseMove={isFullscreen ? bumpFullscreenControls : undefined}
      onPointerDown={isFullscreen ? bumpFullscreenControls : undefined}
      style={{
        backgroundColor: "#000",
        contain: "layout paint",
      }}
      className={`group relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-white/[0.06] bg-black ${
        hideBars ? "cursor-none" : ""
      }`}
    >
      {isNativeCanvasMode ? (
        <canvas
          ref={canvasRef}
          data-testid="native-stream-canvas"
          onDoubleClick={() => void toggleFullscreen()}
          className="h-full w-full bg-black object-contain"
        />
      ) : (
        <video
          ref={fallbackVideoRef}
          autoPlay
          playsInline
          muted
          disablePictureInPicture={!isPip}
          onDoubleClick={() => void toggleFullscreen()}
          className="h-full w-full bg-black object-contain"
        />
      )}

      {/* Верхняя панель: переключатель стримов, телеметрия, дропы и кнопки (автоскрытие 2.5с в fullscreen) */}
      <div
        className={`pointer-events-none absolute inset-x-0 top-0 flex items-center justify-between gap-2 p-3 transition-opacity duration-200 ${
          hideBars ? "opacity-0" : "opacity-100"
        }`}
      >
        <div
          className={`flex flex-wrap items-center gap-1.5 ${
            hideBars ? "pointer-events-none" : "pointer-events-auto"
          }`}
        >
          {allStreamSources.map((src) => (
            <button
              key={src.id}
              type="button"
              onClick={() => setFocusedStreamPeerId(src.id)}
              className={`flex min-h-[36px] items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                src.id === activeKey
                  ? "bg-[#3b82f6] text-white"
                  : "bg-[#0d0f12]/90 text-zinc-300 hover:bg-[#14171c]"
              }`}
            >
              <Monitor className="h-3.5 w-3.5" />
              {src.label}
            </button>
          ))}
        </div>

        <div
          className={`flex items-center gap-2 ${
            hideBars ? "pointer-events-none" : "pointer-events-auto"
          }`}
        >
          {telemetry &&
            (telemetry.width > 0 ||
              telemetry.fps > 0 ||
              telemetry.bitrateMbps > 0) && (
              <div className="flex items-center gap-2 rounded-lg border border-white/10 bg-[#0d0f12]/90 px-2.5 py-1 font-mono text-[11px] text-zinc-200">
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
                    title={
                      telemetry.encoderFriendlyName || telemetry.implementation
                    }
                    className={`rounded px-1 py-0.5 text-[9px] font-bold leading-none ${
                      telemetry.hardwareMode === "GPU"
                        ? "bg-[#10b981]/20 text-[#34d399]"
                        : "bg-amber-500/20 text-amber-300"
                    }`}
                  >
                    {!isLocal && telemetry.hardwareMode === "CPU"
                      ? "SW"
                      : telemetry.implementation || telemetry.hardwareMode}
                  </span>
                </span>
                {droppedFrames > 0 && (
                  <>
                    <span className="text-zinc-500">•</span>
                    <span
                      data-testid="stream-dropped-frames"
                      title="Пропущено кадров за текущую сессию"
                      className={
                        droppedFrames >= 30
                          ? "text-red-400"
                          : "text-amber-300"
                      }
                    >
                      Дропы: {droppedFrames}
                    </span>
                  </>
                )}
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
            onClick={() => setShowStatsOverlay((v) => !v)}
            title="Статистика стрима (FPS, битрейт, дропы, кодек)"
            data-testid="stream-stats-toggle-btn"
            className={`flex h-9 w-9 items-center justify-center rounded-lg border transition-colors ${
              showStatsOverlay
                ? "border-[#3b82f6]/50 bg-[#3b82f6]/25 text-white"
                : "border-white/10 bg-[#0d0f12]/90 text-zinc-200 hover:bg-[#14171c]"
            }`}
          >
            <Activity className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={() => setStreamViewerVisible(false)}
            title="Скрыть окно просмотра стрима"
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-white/10 bg-[#0d0f12]/90 px-2.5 py-1 text-xs font-medium text-zinc-200 transition-colors hover:bg-[#14171c]"
          >
            <EyeOff className="h-3.5 w-3.5" />
            Скрыть
          </button>
        </div>
      </div>

      {/* Панель «Статистика стрима» (Audit 12.1) */}
      {showStatsOverlay && telemetry && (
        <div
          data-testid="stream-stats-overlay"
          className="pointer-events-none absolute right-3 top-14 z-20 w-60 rounded-xl border border-white/10 bg-[#0d0f12]/92 p-3 font-mono text-[11px] text-zinc-200 shadow-xl"
        >
          <div className="mb-2 font-sans text-xs font-semibold text-zinc-100">
            Статистика стрима
          </div>
          <div className="space-y-1">
            <div className="flex justify-between">
              <span className="font-sans text-zinc-400">Разрешение</span>
              <span>
                {telemetry.width > 0
                  ? `${telemetry.width}×${telemetry.height}`
                  : "—"}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="font-sans text-zinc-400">Частота кадров</span>
              <span className="text-[#10b981]">
                {telemetry.fps}
                {isLocal ? ` / ${streamConfig.fps}` : ""} FPS
              </span>
            </div>
            <div className="flex justify-between">
              <span className="font-sans text-zinc-400">Битрейт</span>
              <span>{telemetry.bitrateMbps.toFixed(1)} Mbps</span>
            </div>
            <div className="flex justify-between">
              <span className="font-sans text-zinc-400">Дропы кадров</span>
              <span
                className={
                  droppedFrames >= 30
                    ? "text-red-400"
                    : droppedFrames > 0
                      ? "text-amber-300"
                      : "text-zinc-200"
                }
              >
                {droppedFrames}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="font-sans text-zinc-400">
                {isLocal ? "Энкодер" : "Декодер"}
              </span>
              <span>
                {telemetry.codec} ({telemetry.hardwareMode})
              </span>
            </div>
            {(telemetry.encoderFriendlyName || telemetry.implementation) && (
              <div className="flex justify-between gap-2">
                <span className="font-sans text-zinc-400">
                  {isLocal ? "Активный энкодер" : "Реализация"}
                </span>
                <span
                  data-testid="stream-encoder-friendly-name"
                  title={
                    telemetry.encoderFriendlyName || telemetry.implementation
                  }
                  className="truncate text-right text-zinc-300"
                >
                  {telemetry.encoderFriendlyName || telemetry.implementation}
                </span>
              </div>
            )}
            {!isLocal &&
              telemetry.implementation &&
              telemetry.implementation !== telemetry.encoderFriendlyName && (
                <div className="flex justify-between gap-2">
                  <span className="font-sans text-zinc-400">
                    Энкодер источника
                  </span>
                  <span className="truncate text-right text-zinc-300">
                    {telemetry.implementation}
                  </span>
                </div>
              )}
            {telemetry.captureMethod && (
              <div className="flex justify-between gap-2">
                <span className="font-sans text-zinc-400">Захват</span>
                <span className="truncate text-right text-zinc-300">
                  {telemetry.captureMethod}
                </span>
              </div>
            )}
            <div className="flex justify-between border-t border-white/[0.06] pt-1">
              <span className="font-sans text-zinc-400">Маршрут / RTT</span>
              <span>
                {telemetry.transportType === "turn" ? "TURN" : "P2P"}
                {telemetry.rttMs > 0 ? ` · ${telemetry.rttMs} ms` : ""}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Нижняя панель управления стримом (автоскрытие 2.5с в fullscreen) */}
      <div
        className={`pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 p-3 transition-opacity duration-200 ${
          hideBars ? "opacity-0" : "opacity-100"
        }`}
      >
        <div
          onPointerDown={(e) => {
            e.stopPropagation();
            void audioEngine.resumeContextIfNeeded();
          }}
          className={`relative z-30 flex items-center gap-2.5 rounded-xl border border-white/10 bg-[#0d0f12]/90 px-3 py-1.5 ${
            hideBars ? "pointer-events-none" : "pointer-events-auto"
          }`}
        >
          {!isLocal ? (
            <>
              <button
                type="button"
                onClick={() => {
                  void audioEngine.resumeContextIfNeeded();
                  setStreamVolume(
                    streamVolume > 0 ? 0 : lastNonZeroVolumeRef.current
                  );
                }}
                title="Громкость звука стрима (M)"
                className="flex h-8 w-8 items-center justify-center text-zinc-300 transition-colors hover:text-white"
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
                    className={`rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold transition-colors ${
                      streamConfig.fps === fps
                        ? "bg-[#3b82f6] text-white"
                        : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {fps} FPS
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        <div
          className={`flex items-center gap-1.5 ${
            hideBars ? "pointer-events-none" : "pointer-events-auto"
          }`}
        >
          <button
            type="button"
            onClick={() => void togglePip()}
            title="Картинка в картинке (PiP 60 FPS)"
            className={`flex h-9 w-9 items-center justify-center rounded-lg border border-white/10 transition-colors ${
              isPip
                ? "bg-[#3b82f6] text-white"
                : "bg-[#0d0f12]/90 text-zinc-200 hover:bg-[#14171c]"
            }`}
          >
            <PictureInPicture2 className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={() => void toggleFullscreen()}
            title={
              isFullscreen
                ? "Выйти из полного экрана (F)"
                : "На весь экран (F)"
            }
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-white/10 bg-[#0d0f12]/90 px-3 text-xs font-medium text-zinc-200 transition-colors hover:bg-[#14171c]"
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
});
