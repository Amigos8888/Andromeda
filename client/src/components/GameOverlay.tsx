import { useEffect, useState } from "react";
import { HeadphoneOff, MicOff } from "lucide-react";
import {
  emitGameOverlayReady,
  onGameOverlayState,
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

  useEffect(() => {
    document.documentElement.classList.add("overlay-mode");
    document.body.style.background = "transparent";

    let disposed = false;
    let unlisten: (() => void) | null = null;

    void onGameOverlayState((nextPayload) => {
      if (!disposed) {
        setPayload(nextPayload);
      }
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
        void emitGameOverlayReady();
      }
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const { settings, participants, isTestMode } = payload;
  const visibleParticipants =
    settings.displayMode === "speaking" && !isTestMode
      ? participants.filter((p) => p.isSpeaking && !p.muted && !p.deafened)
      : participants;

  const rawScalePct =
    typeof settings.scalePercent === "number" && Number.isFinite(settings.scalePercent)
      ? settings.scalePercent
      : settings.scale === "compact"
        ? 85
        : 100;
  const scaleFactor = Math.max(70, Math.min(150, rawScalePct)) / 100;

  const avatarPx = Math.round(36 * scaleFactor);
  const fontPx = Math.max(10, Math.round(13 * scaleFactor));
  const gapPx = Math.max(5, Math.round(10 * scaleFactor));
  const stackGapPx = Math.max(4, Math.round(8 * scaleFactor));
  const padY = Math.max(3, Math.round(6 * scaleFactor));
  const padLeft = Math.max(5, Math.round(8 * scaleFactor));
  const padRight = Math.max(9, Math.round(14 * scaleFactor));
  const maxWidthPx = Math.round(304 * scaleFactor);
  const badgePx = Math.max(16, Math.round(20 * scaleFactor));
  const badgeIconPx = Math.max(10, Math.round(12 * scaleFactor));

  const isRight =
    settings.corner === "top-right" || settings.corner === "bottom-right";
  const isBottom =
    settings.corner === "bottom-left" || settings.corner === "bottom-right";

  const clampedOpacity = Math.max(30, Math.min(100, settings.opacity));
  const bgAlpha = Math.round((clampedOpacity / 100) * 100) / 100;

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
      style={{ transition: "none" }}
      className={`pointer-events-none flex h-screen w-screen select-none flex-col overflow-visible bg-transparent px-2 pt-2 pb-6 ${
        isBottom ? "justify-end" : "justify-start"
      } ${isRight ? "items-end" : "items-start"}`}
    >
      <div
        style={{ transition: "none", gap: `${stackGapPx}px` }}
        className={`flex flex-col ${isRight ? "items-end" : "items-start"}`}
      >
        {isTestMode && (
          <div
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[#3b82f6]/45 px-2.5 py-0.5 font-semibold tracking-wide text-blue-200 shadow-lg backdrop-blur-md"
            style={{
              fontSize: `${Math.max(9, Math.round(10 * scaleFactor))}px`,
              backgroundColor: `rgba(15, 23, 42, ${Math.max(0.7, bgAlpha)})`,
            }}
          >
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#10b981]" />
            Andromeda · Тест оверлея
          </div>
        )}

        {visibleParticipants.map((p) => {
          const isSpeaking = p.isSpeaking && !p.muted && !p.deafened;
          return (
            <div
              key={p.userId}
              className={`flex shrink-0 items-center rounded-full backdrop-blur-md transition-colors duration-150 ${
                isSpeaking
                  ? "border border-[#10b981]/85 shadow-[0_0_16px_rgba(16,185,129,0.34)]"
                  : "border border-white/[0.12] shadow-[0_4px_14px_rgba(0,0,0,0.42)]"
              }`}
              style={{
                maxWidth: `${maxWidthPx}px`,
                gap: `${gapPx}px`,
                paddingTop: `${padY}px`,
                paddingBottom: `${padY}px`,
                paddingLeft: `${padLeft}px`,
                paddingRight: `${padRight}px`,
                backgroundColor: isSpeaking
                  ? `rgba(11, 24, 22, ${Math.min(0.96, bgAlpha + 0.08)})`
                  : `rgba(14, 17, 23, ${bgAlpha})`,
              }}
            >
              <div
                className={`shrink-0 rounded-full transition-shadow duration-150 ${
                  isSpeaking
                    ? "ring-2 ring-[#10b981] shadow-[0_0_12px_rgba(16,185,129,0.75)]"
                    : "ring-1 ring-white/[0.14]"
                }`}
                style={{ width: `${avatarPx}px`, height: `${avatarPx}px` }}
              >
                <UserAvatar
                  nickname={p.nickname}
                  avatarColor={p.avatarColor}
                  avatarUrl={p.avatarUrl}
                  className="h-full w-full text-xs"
                />
              </div>

              <span
                className={`min-w-0 truncate font-semibold drop-shadow-[0_1px_2px_rgba(0,0,0,0.85)] ${
                  isSpeaking ? "text-emerald-50" : "text-zinc-100"
                }`}
                style={{ fontSize: `${fontPx}px`, lineHeight: 1.25 }}
              >
                {p.nickname}
              </span>

              {(p.muted || p.deafened) && (
                <div className="ml-0.5 flex shrink-0 items-center gap-1">
                  {p.muted && (
                    <span
                      className="flex items-center justify-center rounded-full bg-red-500/20 text-red-400"
                      style={{ width: `${badgePx}px`, height: `${badgePx}px` }}
                    >
                      <MicOff
                        style={{
                          width: `${badgeIconPx}px`,
                          height: `${badgeIconPx}px`,
                        }}
                      />
                    </span>
                  )}
                  {p.deafened && (
                    <span
                      className="flex items-center justify-center rounded-full bg-red-500/20 text-red-400"
                      style={{ width: `${badgePx}px`, height: `${badgePx}px` }}
                    >
                      <HeadphoneOff
                        style={{
                          width: `${badgeIconPx}px`,
                          height: `${badgeIconPx}px`,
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
