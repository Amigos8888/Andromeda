import { useEffect, useState, type CSSProperties } from "react";
import { HeadphoneOff, MicOff } from "lucide-react";
import { computeOverlayCapsuleMetrics } from "../features/overlay/overlayMetrics";
import {
  emitGameOverlayReady,
  onGameOverlayMonitorMetrics,
  onGameOverlayState,
  type OverlayMonitorMetrics,
} from "../services/tauriBridge";
import {
  DEFAULT_OVERLAY_SETTINGS,
  type GameOverlayPayload,
} from "../types/app";
import { UserAvatar } from "./UserAvatar";

export function GameOverlay() {
  const [payload, setPayload] = useState<GameOverlayPayload>({
    settings: DEFAULT_OVERLAY_SETTINGS,
    participants: [],
    isTestMode: false,
  });
  const [monitorMetrics, setMonitorMetrics] =
    useState<OverlayMonitorMetrics | null>(null);

  useEffect(() => {
    document.documentElement.classList.add("overlay-mode");
    document.body.style.background = "transparent";

    let disposed = false;
    let unlistenState: (() => void) | null = null;
    let unlistenMonitor: (() => void) | null = null;

    void Promise.all([
      onGameOverlayState((nextPayload) => {
        if (!disposed) {
          setPayload(nextPayload);
        }
      }),
      onGameOverlayMonitorMetrics((nextMetrics) => {
        if (!disposed) {
          setMonitorMetrics(nextMetrics);
        }
      }),
    ]).then(([fnState, fnMonitor]) => {
      if (disposed) {
        fnState();
        fnMonitor();
      } else {
        unlistenState = fnState;
        unlistenMonitor = fnMonitor;
        void emitGameOverlayReady();
      }
    });

    return () => {
      disposed = true;
      unlistenState?.();
      unlistenMonitor?.();
    };
  }, []);

  const { settings, participants, isTestMode } = payload;
  const visibleParticipants =
    settings.displayMode === "speaking" && !isTestMode
      ? participants.filter((p) => p.isSpeaking && !p.muted && !p.deafened)
      : participants;

  const fallbackScalePct = settings.scale === "compact" ? 85 : 100;
  const requestedScalePct =
    typeof settings.scalePercent === "number" &&
    Number.isFinite(settings.scalePercent)
      ? settings.scalePercent
      : fallbackScalePct;

  const m = computeOverlayCapsuleMetrics(requestedScalePct, settings.opacity, {
    screenHeight: monitorMetrics?.screenHeight,
    resolutionFactorOverride: monitorMetrics?.resolutionFactor,
  });

  const isRight =
    settings.corner === "top-right" || settings.corner === "bottom-right";
  const isBottom =
    settings.corner === "bottom-left" || settings.corner === "bottom-right";

  const rootVars = {
    transition: "none",
    WebkitFontSmoothing: "antialiased",
    textRendering: "optimizeLegibility",
    "--ov-avatar": `${m.avatarPx}px`,
    "--ov-font": `${m.fontPx}px`,
    "--ov-gap": `${m.gapPx}px`,
    "--ov-pad-y": `${m.padY}px`,
    "--ov-pad-l": `${m.padLeft}px`,
    "--ov-pad-r": `${m.padRight}px`,
    "--ov-border": `${m.borderPx}px`,
    "--ov-max-w": `${m.maxWidthPx}px`,
  } as CSSProperties;

  if (visibleParticipants.length === 0) {
    return (
      <div
        style={{ transition: "none" }}
        className="pointer-events-none h-screen w-screen select-none bg-transparent"
      />
    );
  }

  return (
    <div
      style={rootVars}
      className={`pointer-events-none flex h-screen w-screen select-none flex-col overflow-visible bg-transparent px-2 pt-2 pb-6 ${
        isBottom ? "justify-end" : "justify-start"
      } ${isRight ? "items-end" : "items-start"}`}
    >
      <div
        style={{ transition: "none", gap: `${m.stackGapPx}px` }}
        className={`flex flex-col ${isRight ? "items-end" : "items-start"}`}
      >
        {isTestMode && (
          <div
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[#3b82f6]/45 px-2.5 py-0.5 font-semibold tracking-wide text-blue-200 shadow-lg"
            style={{
              fontSize: `${m.testBannerFontPx}px`,
              backgroundColor: `rgba(15, 23, 42, ${Math.max(0.55, m.bgAlpha)})`,
              backdropFilter:
                m.backdropBlurPx > 0 ? `blur(${m.backdropBlurPx}px)` : "none",
            }}
          >
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#10b981]" />
            Andromeda · Тест оверлея
          </div>
        )}

        {visibleParticipants.map((p) => {
          const isSpeaking = p.isSpeaking && !p.muted && !p.deafened;
          const borderColor = isSpeaking
            ? `rgba(16, 185, 129, ${m.bgAlpha > 0.05 ? 0.88 : 0.72})`
            : `rgba(255, 255, 255, ${(0.14 * m.bgAlpha).toFixed(3)})`;
          const pillShadow = isSpeaking
            ? `0 0 ${Math.round(16 * m.effectiveScale)}px rgba(16, 185, 129, ${(
                0.22 +
                0.2 * m.bgAlpha
              ).toFixed(3)})`
            : m.bgAlpha > 0.05
              ? `0 4px 14px rgba(0, 0, 0, ${(0.42 * m.bgAlpha).toFixed(3)})`
              : "none";

          return (
            <div
              key={p.userId}
              className="flex shrink-0 items-center rounded-full border-solid transition-colors duration-150"
              style={{
                maxWidth: "var(--ov-max-w)",
                gap: "var(--ov-gap)",
                paddingTop: "var(--ov-pad-y)",
                paddingBottom: "var(--ov-pad-y)",
                paddingLeft: "var(--ov-pad-l)",
                paddingRight: "var(--ov-pad-r)",
                borderWidth: "var(--ov-border)",
                borderColor,
                boxShadow: pillShadow,
                backgroundColor: isSpeaking
                  ? `rgba(11, 24, 22, ${m.bgAlpha})`
                  : `rgba(14, 17, 23, ${m.bgAlpha})`,
                backdropFilter:
                  m.backdropBlurPx > 0 ? `blur(${m.backdropBlurPx}px)` : "none",
              }}
            >
              <div
                className="shrink-0 rounded-full transition-shadow duration-150"
                style={{
                  width: "var(--ov-avatar)",
                  height: "var(--ov-avatar)",
                  boxShadow: isSpeaking
                    ? `0 0 0 ${m.ringPx}px #10b981, 0 0 ${Math.round(
                        12 * m.effectiveScale
                      )}px rgba(16, 185, 129, 0.78)`
                    : `0 0 0 1px rgba(255, 255, 255, 0.18)`,
                }}
              >
                <UserAvatar
                  nickname={p.nickname}
                  avatarColor={p.avatarColor}
                  avatarUrl={p.avatarUrl}
                  hiDpi
                  className="h-full w-full text-xs"
                />
              </div>

              <span
                className={`min-w-0 truncate font-semibold ${
                  isSpeaking ? "text-emerald-50" : "text-zinc-100"
                }`}
                style={{
                  fontSize: "var(--ov-font)",
                  lineHeight: 1.25,
                  textShadow:
                    "0 1px 3px rgba(0, 0, 0, 0.95), 0 0 6px rgba(0, 0, 0, 0.65)",
                }}
              >
                {p.nickname}
              </span>

              {(p.muted || p.deafened) && (
                <div className="ml-0.5 flex shrink-0 items-center gap-1">
                  {p.muted && (
                    <span
                      className="flex items-center justify-center rounded-full bg-red-500/25 text-red-400"
                      style={{
                        width: `${m.badgePx}px`,
                        height: `${m.badgePx}px`,
                      }}
                    >
                      <MicOff
                        style={{
                          width: `${m.badgeIconPx}px`,
                          height: `${m.badgeIconPx}px`,
                        }}
                      />
                    </span>
                  )}
                  {p.deafened && (
                    <span
                      className="flex items-center justify-center rounded-full bg-red-500/25 text-red-400"
                      style={{
                        width: `${m.badgePx}px`,
                        height: `${m.badgePx}px`,
                      }}
                    >
                      <HeadphoneOff
                        style={{
                          width: `${m.badgeIconPx}px`,
                          height: `${m.badgeIconPx}px`,
                        }}
                      />
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
