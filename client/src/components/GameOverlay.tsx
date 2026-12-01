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

  const isCompact = settings.scale === "compact";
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
        style={{ transition: "none" }}
        className={`flex flex-col ${isCompact ? "gap-1.5" : "gap-2"} ${
          isRight ? "items-end" : "items-start"
        }`}
      >
        {isTestMode && (
          <div
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[#3b82f6]/45 px-2.5 py-0.5 text-[10px] font-semibold tracking-wide text-blue-200 shadow-lg backdrop-blur-md"
            style={{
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
              className={`flex shrink-0 items-center backdrop-blur-md transition-colors duration-150 ${
                isCompact
                  ? "max-w-[252px] gap-2 rounded-full py-1 pl-1.5 pr-3"
                  : "max-w-[304px] gap-2.5 rounded-full py-1.5 pl-2 pr-3.5"
              } ${
                isSpeaking
                  ? "border border-[#10b981]/85 shadow-[0_0_16px_rgba(16,185,129,0.34)]"
                  : "border border-white/[0.12] shadow-[0_4px_14px_rgba(0,0,0,0.42)]"
              }`}
              style={{
                backgroundColor: isSpeaking
                  ? `rgba(11, 24, 22, ${Math.min(0.96, bgAlpha + 0.08)})`
                  : `rgba(14, 17, 23, ${bgAlpha})`,
              }}
            >
              <div
                className={`rounded-full transition-shadow duration-150 ${
                  isSpeaking
                    ? "ring-2 ring-[#10b981] shadow-[0_0_12px_rgba(16,185,129,0.75)]"
                    : "ring-1 ring-white/[0.14]"
                }`}
              >
                <UserAvatar
                  nickname={p.nickname}
                  avatarColor={p.avatarColor}
                  avatarUrl={p.avatarUrl}
                  className={
                    isCompact ? "h-7 w-7 text-[11px]" : "h-9 w-9 text-xs"
                  }
                />
              </div>

              <span
                className={`min-w-0 truncate font-semibold drop-shadow-[0_1px_2px_rgba(0,0,0,0.85)] ${
                  isCompact ? "text-xs" : "text-[13px]"
                } ${isSpeaking ? "text-emerald-50" : "text-zinc-100"}`}
              >
                {p.nickname}
              </span>

              {(p.muted || p.deafened) && (
                <div className="ml-0.5 flex shrink-0 items-center gap-1">
                  {p.muted && (
                    <span className="flex h-5 w-5 items-center justify-center rounded-full bg-red-500/20 text-red-400">
                      <MicOff className="h-3 w-3" />
                    </span>
                  )}
                  {p.deafened && (
                    <span className="flex h-5 w-5 items-center justify-center rounded-full bg-red-500/20 text-red-400">
                      <HeadphoneOff className="h-3 w-3" />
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
