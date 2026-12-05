import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronUp,
  HeadphoneOff,
  Headphones,
  Mic,
  MicOff,
  Monitor,
  MonitorOff,
  PhoneOff,
} from "lucide-react";
import { blackBox } from "../features/diagnostics/blackBox";
import { useAppStore } from "../store/useAppStore";

type DeviceMenuKind = "input" | "output" | null;

export const ControlDock = memo(function ControlDock() {
  const activeRoomId = useAppStore((s) => s.activeRoomId);
  const muted = useAppStore((s) => s.muted);
  const deafened = useAppStore((s) => s.deafened);
  const pttHeld = useAppStore((s) => s.pttHeld);
  const audioSettings = useAppStore((s) => s.audioSettings);
  const localScreenStream = useAppStore((s) => s.localScreenStream);

  const toggleMute = useAppStore((s) => s.toggleMute);
  const toggleDeafen = useAppStore((s) => s.toggleDeafen);
  const updateAudioSettings = useAppStore((s) => s.updateAudioSettings);
  const setStreamConfigOpen = useAppStore((s) => s.setStreamConfigOpen);
  const stopScreenShare = useAppStore((s) => s.stopScreenShare);
  const leaveCall = useAppStore((s) => s.leaveCall);

  const [openMenu, setOpenMenu] = useState<DeviceMenuKind>(null);
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([]);
  const [outputs, setOutputs] = useState<MediaDeviceInfo[]>([]);
  const dockRef = useRef<HTMLDivElement | null>(null);

  const isStreaming = Boolean(localScreenStream);

  const loadDevices = useCallback(async () => {
    try {
      if (
        typeof navigator === "undefined" ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.enumerateDevices !== "function"
      ) {
        return;
      }
      const list = await navigator.mediaDevices.enumerateDevices();
      setInputs(list.filter((d) => d.kind === "audioinput"));
      setOutputs(list.filter((d) => d.kind === "audiooutput"));
    } catch (err) {
      blackBox.logUiActionError("control_dock_enumerate_devices", err);
    }
  }, []);

  const toggleMenu = useCallback(
    (kind: "input" | "output") => {
      setOpenMenu((prev) => {
        const next = prev === kind ? null : kind;
        if (next) {
          void loadDevices();
        }
        return next;
      });
    },
    [loadDevices]
  );

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (dockRef.current && !dockRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpenMenu(null);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu]);

  useEffect(() => {
    if (!activeRoomId) {
      setOpenMenu(null);
    }
  }, [activeRoomId]);

  if (!activeRoomId) {
    return null;
  }

  return (
    <footer className="flex h-[72px] shrink-0 items-center justify-center border-t border-white/[0.06] bg-[#14171c] px-4">
      <div ref={dockRef} className="flex items-center gap-2.5">
        {/* 1. Микрофон + быстрый выбор микрофона (Audit 12.2) */}
        <div className="relative flex items-center">
          <button
            type="button"
            onClick={toggleMute}
            title={
              muted
                ? `Включить микрофон${audioSettings.muteHotkeyLabel ? ` (${audioSettings.muteHotkeyLabel})` : ""}`
                : `Выключить микрофон${audioSettings.muteHotkeyLabel ? ` (${audioSettings.muteHotkeyLabel})` : ""}`
            }
            className={`relative flex h-11 items-center justify-center gap-2 rounded-l-xl border border-r-0 px-3.5 text-xs font-medium transition ${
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
                    ? "bg-[#10b981] font-semibold text-black"
                    : "bg-white/[0.08] text-zinc-400"
                }`}
              >
                PTT: {audioSettings.pttKeyLabel}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => toggleMenu("input")}
            aria-label="Выбрать микрофон"
            title="Быстрый выбор микрофона"
            data-testid="dock-mic-picker-btn"
            className={`flex h-11 w-6 items-center justify-center rounded-r-xl border transition ${
              muted
                ? "border-red-500/30 bg-red-500/10 text-red-300 hover:bg-red-500/20"
                : openMenu === "input"
                  ? "border-[#3b82f6]/50 bg-[#3b82f6]/20 text-white"
                  : "border-white/[0.08] bg-[#171b22] text-zinc-400 hover:bg-[#222732] hover:text-zinc-100"
            }`}
          >
            <ChevronUp
              className={`h-3.5 w-3.5 transition-transform ${
                openMenu === "input" ? "rotate-180" : ""
              }`}
            />
          </button>

          {openMenu === "input" && (
            <div
              data-testid="dock-mic-picker-menu"
              className="absolute bottom-full left-0 z-50 mb-2 w-64 overflow-hidden rounded-xl border border-white/[0.1] bg-[#161b22] p-1.5 shadow-2xl shadow-black/60"
            >
              <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                Микрофон
              </div>
              <div className="max-h-52 space-y-0.5 overflow-y-auto">
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenu(null);
                    void updateAudioSettings(
                      { inputDeviceId: "default", inputDeviceMeta: null },
                      true
                    );
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition ${
                    audioSettings.inputDeviceId === "default"
                      ? "bg-[#3b82f6]/15 text-white"
                      : "text-zinc-300 hover:bg-white/[0.06]"
                  }`}
                >
                  <span className="truncate">По умолчанию (система)</span>
                  {audioSettings.inputDeviceId === "default" && (
                    <Check className="h-3.5 w-3.5 shrink-0 text-[#10b981]" />
                  )}
                </button>
                {inputs.map((dev) => {
                  const selected = audioSettings.inputDeviceId === dev.deviceId;
                  return (
                    <button
                      key={dev.deviceId}
                      type="button"
                      onClick={() => {
                        setOpenMenu(null);
                        void updateAudioSettings(
                          {
                            inputDeviceId: dev.deviceId,
                            inputDeviceMeta: {
                              deviceId: dev.deviceId,
                              label: dev.label,
                              groupId: dev.groupId,
                            },
                          },
                          true
                        );
                      }}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition ${
                        selected
                          ? "bg-[#3b82f6]/15 text-white"
                          : "text-zinc-300 hover:bg-white/[0.06]"
                      }`}
                    >
                      <span className="truncate">
                        {dev.label || `Микрофон (${dev.deviceId.slice(0, 6)})`}
                      </span>
                      {selected && (
                        <Check className="h-3.5 w-3.5 shrink-0 text-[#10b981]" />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* 2. Наушники (Deafen) + быстрый выбор аудиовыхода (Audit 12.2) */}
        <div className="relative flex items-center">
          <button
            type="button"
            onClick={toggleDeafen}
            title={
              deafened
                ? `Включить звук${audioSettings.deafenHotkeyLabel ? ` (${audioSettings.deafenHotkeyLabel})` : ""}`
                : `Отключить звук (Deafen)${audioSettings.deafenHotkeyLabel ? ` (${audioSettings.deafenHotkeyLabel})` : ""}`
            }
            className={`flex h-11 w-11 items-center justify-center rounded-l-xl border border-r-0 transition ${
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
          <button
            type="button"
            onClick={() => toggleMenu("output")}
            aria-label="Выбрать наушники или динамики"
            title="Быстрый выбор наушников / динамиков"
            data-testid="dock-output-picker-btn"
            className={`flex h-11 w-6 items-center justify-center rounded-r-xl border transition ${
              deafened
                ? "border-red-500/30 bg-red-500/10 text-red-300 hover:bg-red-500/20"
                : openMenu === "output"
                  ? "border-[#3b82f6]/50 bg-[#3b82f6]/20 text-white"
                  : "border-white/[0.08] bg-[#171b22] text-zinc-400 hover:bg-[#222732] hover:text-zinc-100"
            }`}
          >
            <ChevronUp
              className={`h-3.5 w-3.5 transition-transform ${
                openMenu === "output" ? "rotate-180" : ""
              }`}
            />
          </button>

          {openMenu === "output" && (
            <div
              data-testid="dock-output-picker-menu"
              className="absolute bottom-full left-0 z-50 mb-2 w-64 overflow-hidden rounded-xl border border-white/[0.1] bg-[#161b22] p-1.5 shadow-2xl shadow-black/60"
            >
              <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                Наушники / Динамики
              </div>
              <div className="max-h-52 space-y-0.5 overflow-y-auto">
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenu(null);
                    void updateAudioSettings({
                      outputDeviceId: "default",
                      outputDeviceMeta: null,
                    });
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition ${
                    audioSettings.outputDeviceId === "default"
                      ? "bg-[#3b82f6]/15 text-white"
                      : "text-zinc-300 hover:bg-white/[0.06]"
                  }`}
                >
                  <span className="truncate">По умолчанию (система)</span>
                  {audioSettings.outputDeviceId === "default" && (
                    <Check className="h-3.5 w-3.5 shrink-0 text-[#10b981]" />
                  )}
                </button>
                {outputs.map((dev) => {
                  const selected =
                    audioSettings.outputDeviceId === dev.deviceId;
                  return (
                    <button
                      key={dev.deviceId}
                      type="button"
                      onClick={() => {
                        setOpenMenu(null);
                        void updateAudioSettings({
                          outputDeviceId: dev.deviceId,
                          outputDeviceMeta: {
                            deviceId: dev.deviceId,
                            label: dev.label,
                            groupId: dev.groupId,
                          },
                        });
                      }}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition ${
                        selected
                          ? "bg-[#3b82f6]/15 text-white"
                          : "text-zinc-300 hover:bg-white/[0.06]"
                      }`}
                    >
                      <span className="truncate">
                        {dev.label || `Выход (${dev.deviceId.slice(0, 6)})`}
                      </span>
                      {selected && (
                        <Check className="h-3.5 w-3.5 shrink-0 text-[#10b981]" />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* 3. Нативный стрим экрана / окна игры */}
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

        {/* 4. Завершить вызов */}
        <button
          type="button"
          onClick={leaveCall}
          title="Завершить вызов"
          className="ml-2 flex h-11 items-center justify-center gap-2 rounded-xl bg-red-600 px-4 text-xs font-semibold text-white transition hover:bg-red-500"
        >
          <PhoneOff className="h-4 w-4" />
          <span>Выйти</span>
        </button>
      </div>
    </footer>
  );
});
