import {
  HeadphoneOff,
  Headphones,
  Mic,
  MicOff,
  Monitor,
  MonitorOff,
  PhoneOff,
} from "lucide-react";
import { useHideDesktopOnlyFeatures } from "../features/mobile/platform";
import { useAppStore } from "../store/useAppStore";

interface ControlDockProps {
  mobileMode?: boolean;
}

export function ControlDock({ mobileMode = false }: ControlDockProps = {}) {
  const hideDesktopOnly = useHideDesktopOnlyFeatures() || mobileMode;
  const activeRoomId = useAppStore((s) => s.activeRoomId);
  const muted = useAppStore((s) => s.muted);
  const deafened = useAppStore((s) => s.deafened);
  const pttHeld = useAppStore((s) => s.pttHeld);
  const audioSettings = useAppStore((s) => s.audioSettings);
  const localScreenStream = useAppStore((s) => s.localScreenStream);

  const toggleMute = useAppStore((s) => s.toggleMute);
  const toggleDeafen = useAppStore((s) => s.toggleDeafen);
  const setStreamConfigOpen = useAppStore((s) => s.setStreamConfigOpen);
  const stopScreenShare = useAppStore((s) => s.stopScreenShare);
  const leaveCall = useAppStore((s) => s.leaveCall);

  const isStreaming = Boolean(localScreenStream);

  if (!activeRoomId) {
    return null;
  }

  return (
    <footer
      className={`flex shrink-0 items-center justify-center border-t border-white/[0.06] bg-[#14171c]/90 px-4 backdrop-blur-md ${
        mobileMode ? "safe-area-bottom min-h-[76px] py-3" : "h-[72px]"
      }`}
    >
      <div className={`flex items-center ${mobileMode ? "gap-3" : "gap-2.5"}`}>
        {/* Микрофон + индикатор Push-to-Talk */}
        <button
          type="button"
          onClick={toggleMute}
          title={muted ? "Включить микрофон" : "Выключить микрофон"}
          className={`relative flex items-center justify-center gap-2 rounded-xl border text-xs font-medium transition ${
            mobileMode ? "h-12 min-w-[48px] px-4" : "h-11 px-3.5"
          } ${
            muted
              ? "border-red-500/30 bg-red-500/15 text-red-400 hover:bg-red-500/20"
              : !hideDesktopOnly && audioSettings.pttEnabled && pttHeld
                ? "border-[#10b981]/50 bg-[#10b981]/20 text-[#10b981]"
                : "border-white/[0.08] bg-[#1b1f27] text-zinc-200 hover:bg-[#222732]"
          }`}
        >
          {muted ? (
            <MicOff className={mobileMode ? "h-5 w-5" : "h-4 w-4"} />
          ) : (
            <Mic className={mobileMode ? "h-5 w-5" : "h-4 w-4"} />
          )}
          {!hideDesktopOnly && audioSettings.pttEnabled && !muted && (
            <span
              className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                pttHeld
                  ? "bg-[#10b981] text-black font-semibold"
                  : "bg-white/[0.08] text-zinc-400"
              }`}
            >
              PTT: {audioSettings.pttKeyLabel}
            </span>
          )}
        </button>

        {/* Наушники (Deafen) */}
        <button
          type="button"
          onClick={toggleDeafen}
          title={deafened ? "Включить звук" : "Отключить звук (Deafen)"}
          className={`flex items-center justify-center rounded-xl border transition ${
            mobileMode ? "h-12 w-12" : "h-11 w-11"
          } ${
            deafened
              ? "border-red-500/30 bg-red-500/15 text-red-400 hover:bg-red-500/20"
              : "border-white/[0.08] bg-[#1b1f27] text-zinc-200 hover:bg-[#222732]"
          }`}
        >
          {deafened ? (
            <HeadphoneOff className={mobileMode ? "h-5 w-5" : "h-4 w-4"} />
          ) : (
            <Headphones className={mobileMode ? "h-5 w-5" : "h-4 w-4"} />
          )}
        </button>

        {/* Стрим экрана до 4K 60 FPS (скрыт на Android и в мобильном режиме) */}
        {!hideDesktopOnly && (
          <button
            type="button"
            disabled={!activeRoomId}
            onClick={() => {
              if (isStreaming) {
                stopScreenShare();
              } else {
                setStreamConfigOpen(true);
              }
            }}
            title={
              !activeRoomId
                ? "Доступно во время звонка"
                : isStreaming
                  ? "Остановить демонстрацию экрана"
                  : "Демонстрация экрана (60 / 30 FPS)"
            }
            className={`flex h-11 items-center gap-2 rounded-xl border px-4 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
              isStreaming
                ? "border-[#3b82f6]/40 bg-[#3b82f6] text-white hover:bg-blue-500"
                : "border-white/[0.08] bg-[#1b1f27] text-zinc-200 hover:bg-[#222732]"
            }`}
          >
            {isStreaming ? (
              <>
                <MonitorOff className="h-4 w-4" />
                <span>Стоп стрим</span>
              </>
            ) : (
              <>
                <Monitor className="h-4 w-4" />
                <span>Стрим экрана</span>
              </>
            )}
          </button>
        )}

        {/* Завершить вызов */}
        {activeRoomId && (
          <button
            type="button"
            onClick={leaveCall}
            title="Завершить вызов"
            className={`flex items-center justify-center gap-2 rounded-xl bg-red-600 font-semibold text-white transition hover:bg-red-500 ${
              mobileMode
                ? "ml-1 h-12 min-w-[48px] px-5 text-sm"
                : "ml-2 h-11 px-4 text-xs"
            }`}
          >
            <PhoneOff className={mobileMode ? "h-5 w-5" : "h-4 w-4"} />
            <span>Выйти</span>
          </button>
        )}
      </div>
    </footer>
  );
}
