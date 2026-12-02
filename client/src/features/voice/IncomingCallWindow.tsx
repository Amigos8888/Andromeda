import { useEffect, useState } from "react";
import { Phone, PhoneOff } from "lucide-react";
import { UserAvatar } from "../../components/UserAvatar";
import {
  emitIncomingCallAction,
  emitIncomingCallReady,
  onIncomingCallState,
} from "../../services/tauriBridge";
import type { IncomingCallWindowPayload } from "../../types/app";

/**
 * Компактное плавающее окно входящего вызова для Windows (#/incoming-call),
 * создаваемое лениво поверх всех окон, когда главное окно свёрнуто, в трее или не в фокусе.
 */
export function IncomingCallWindow() {
  const [call, setCall] = useState<IncomingCallWindowPayload | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(30);
  const [actionSent, setActionSent] = useState(false);

  useEffect(() => {
    document.documentElement.classList.add("overlay-mode");
    document.body.style.background = "transparent";

    let disposed = false;
    let unlisten: (() => void) | null = null;

    void onIncomingCallState((nextPayload) => {
      if (disposed) return;
      setCall(nextPayload);
      setActionSent(false);
      setSecondsLeft(
        Math.max(0, Math.ceil((nextPayload.expiresAt - Date.now()) / 1000))
      );
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
        void emitIncomingCallReady();
      }
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!call) return;
    const tick = () => {
      setSecondsLeft(Math.max(0, Math.ceil((call.expiresAt - Date.now()) / 1000)));
    };
    tick();
    const timer = window.setInterval(tick, 500);
    return () => window.clearInterval(timer);
  }, [call]);

  if (!call) {
    return (
      <div className="h-screen w-screen select-none bg-transparent" />
    );
  }

  const handleAction = (action: "accept" | "decline") => {
    if (actionSent) return;
    setActionSent(true);
    void emitIncomingCallAction(action, call.roomId);
  };

  return (
    <div
      className="flex h-screen w-screen select-none items-center justify-center bg-transparent p-2"
      style={{
        WebkitFontSmoothing: "antialiased",
        textRendering: "optimizeLegibility",
      }}
    >
      <div className="flex w-full flex-col gap-3 rounded-2xl border border-[#10b981]/40 bg-[#11151b]/95 p-3.5 shadow-[0_12px_36px_rgba(0,0,0,0.68),0_0_24px_rgba(16,185,129,0.2)] backdrop-blur-md">
        <div className="flex items-center gap-3">
          <div className="relative flex h-12 w-12 shrink-0 items-center justify-center">
            <span className="absolute inset-0 animate-ping rounded-full bg-[#10b981]/35" />
            <span className="absolute -inset-0.5 rounded-full ring-2 ring-[#10b981]/80" />
            <UserAvatar
              nickname={call.callerNickname}
              avatarColor={call.callerAvatarColor}
              avatarUrl={call.callerAvatarUrl}
              hiDpi
              className="relative h-12 w-12 text-base"
            />
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#10b981]">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#10b981]" />
                {call.extraParticipants > 0
                  ? `Групповой звонок (+${call.extraParticipants})`
                  : "Входящий вызов"}
              </span>
              <span className="font-mono text-[10px] text-zinc-400">
                {secondsLeft}с
              </span>
            </div>
            <div className="mt-0.5 truncate text-sm font-semibold text-zinc-100">
              {call.callerNickname}
            </div>
            <div className="truncate font-mono text-[11px] text-zinc-400">
              {call.callerUserId}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            disabled={actionSent}
            onClick={() => handleAction("decline")}
            className="flex items-center justify-center gap-1.5 rounded-xl border border-red-500/35 bg-red-500/15 py-2 text-xs font-semibold text-red-300 transition hover:bg-red-500/25 disabled:opacity-50"
          >
            <PhoneOff className="h-3.5 w-3.5" />
            Отклонить
          </button>

          <button
            type="button"
            disabled={actionSent}
            onClick={() => handleAction("accept")}
            className="flex items-center justify-center gap-1.5 rounded-xl bg-[#10b981] py-2 text-xs font-semibold text-[#051811] shadow-[0_0_16px_rgba(16,185,129,0.35)] transition hover:bg-emerald-400 disabled:opacity-50"
          >
            <Phone className="h-3.5 w-3.5" />
            Принять
          </button>
        </div>
      </div>
    </div>
  );
}
