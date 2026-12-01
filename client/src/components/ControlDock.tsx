import {
  HeadphoneOff,
  Headphones,
  Mic,
  MicOff,
  Monitor,
  MonitorOff,
  PhoneOff,
  Settings,
} from "lucide-react";
import { useAppStore } from "../store/useAppStore";

export function ControlDock() {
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
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const leaveCall = useAppStore((s) => s.leaveCall);

  const isStreaming = Boolean(localScreenStream);

  return (
    <footer className="flex h-[72px] shrink-0 items-center justify-center border-t border-white/[0.06] bg-[#14171c]/90 px-4 backdrop-blur-md">
      <div className="flex items-center gap-2.5">
        {/* Микрофон + индикатор Push-to-Talk */}
        <button
          type="button"
          onClick={toggleMute}
          title={muted ? "Включить микрофон" : "Выключить микрофон"}
          className={`relative flex h-11 items-center gap-2 rounded-xl border px-3.5 text-xs font-medium transition ${
            muted
              ? "border-red-500/30 bg-red-500/15 text-red-400 hover:bg-red-500/20"
              : audioSettings.pttEnabled && pttHeld
                ? "border-[#10b981]/50 bg-[#10b981]/20 text-[#10b981]"
                : "border-white/[0.08] bg-[#1b1f27] text-zinc-200 hover:bg-[#222732]"
          }`}
        >
          {muted ? (
            <MicOff className="h-4 w-4" />
          ) : (
            <Mic className="h-4 w-4" />
          )}
          {audioSettings.pttEnabled && !muted && (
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
          className={`flex h-11 w-11 items-center justify-center rounded-xl border transition ${
            deafened
              ? "border-red-500/30 bg-red-500/15 text-red-400 hover:bg-red-500/20"
              : "border-white/[0.08] bg-[#1b1f27] text-zinc-200 hover:bg-[#222732]"
          }`}
        >
          {deafened ? (
            <HeadphoneOff className="h-4 w-4" />
          ) : (
            <Headphones className="h-4 w-4" />
          )}
        </button>

        {/* Стрим экрана 2K/4K 60–120 FPS */}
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
                : "Демонстрация экрана (до 4K 120 FPS)"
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

        {/* Настройки устройств / TURN / PTT */}
        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          title="Настройки аудио, PTT и TURN"
          className="flex h-11 w-11 items-center justify-center rounded-xl border border-white/[0.08] bg-[#1b1f27] text-zinc-300 transition hover:bg-[#222732] hover:text-white"
        >
          <Settings className="h-4 w-4" />
        </button>

        {/* Завершить вызов */}
        {activeRoomId && (
          <button
            type="button"
            onClick={leaveCall}
            title="Завершить вызов"
            className="ml-2 flex h-11 items-center gap-2 rounded-xl bg-red-600 px-4 text-xs font-semibold text-white transition hover:bg-red-500"
          >
            <PhoneOff className="h-4 w-4" />
            <span>Выйти</span>
          </button>
        )}
      </div>
    </footer>
  );
}
