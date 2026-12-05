import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bell,
  Headphones,
  Keyboard,
  Mic,
  RefreshCw,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import {
  cancelHotkeyCapture,
  cancelPttKeyCapture,
  startHotkeyCapture,
  startPttKeyCapture,
} from "../../services/tauriBridge";
import { useAppStore } from "../../store/useAppStore";
import { soundFX } from "../../utils/sounds";
import { audioEngine, resolveAudioDeviceMatch } from "../../webrtc/audioEngine";
import { blackBox } from "../diagnostics/blackBox";

const MicTestCard = lazy(() =>
  import("../voice/MicTestCard").then((m) => ({
    default: m.MicTestCard,
  }))
);

/**
 * Изолированный индикатор уровня микрофона (Audit 2.7):
 * обновляет `transform: scaleX(...)` напрямую через DOM-ref без React `setState`.
 */
const MicLevelMeter = memo(function MicLevelMeter() {
  const barRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let lastEmitAt = 0;
    let lastPercent = -1;

    const applyPercent = (pct: number) => {
      if (barRef.current) {
        barRef.current.style.transform = `scaleX(${pct / 100})`;
      }
    };

    applyPercent(0);
    const unsubLevel = audioEngine.onMicLevel((db) => {
      const now = performance.now();
      if (now - lastEmitAt < 60) return;
      const pct = Math.max(0, Math.min(100, Math.round(((db + 75) / 65) * 100)));
      if (pct === lastPercent) return;
      lastEmitAt = now;
      lastPercent = pct;
      applyPercent(pct);
    });

    return () => {
      unsubLevel();
    };
  }, []);

  return (
    <div className="mb-2 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.06]">
      <div
        ref={barRef}
        className="h-full w-full origin-left bg-[#10b981] transition-transform duration-75 will-change-transform"
        style={{ transform: "scaleX(0)" }}
      />
    </div>
  );
});

export function AudioSettingsTab() {
  const audioSettings = useAppStore((s) => s.audioSettings);
  const capturingPttKey = useAppStore((s) => s.capturingPttKey);
  const capturingHotkeyTarget = useAppStore((s) => s.capturingHotkeyTarget);
  const uipiBlocked = useAppStore((s) => s.uipiBlocked);

  const updateAudioSettings = useAppStore((s) => s.updateAudioSettings);
  const setCapturingPttKey = useAppStore((s) => s.setCapturingPttKey);
  const setCapturingHotkeyTarget = useAppStore(
    (s) => s.setCapturingHotkeyTarget
  );
  const clearGlobalHotkey = useAppStore((s) => s.clearGlobalHotkey);
  const pushToast = useAppStore((s) => s.pushToast);

  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([]);
  const [outputs, setOutputs] = useState<MediaDeviceInfo[]>([]);

  const loadAudioDevices = useCallback(async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const nextInputs = devices.filter((d) => d.kind === "audioinput");
      const nextOutputs = devices.filter((d) => d.kind === "audiooutput");
      setInputs(nextInputs);
      setOutputs(nextOutputs);

      const cur = useAppStore.getState().audioSettings;
      const patch: Partial<typeof cur> = {};

      if (
        (cur.inputDeviceId !== "default" || cur.inputDeviceMeta?.label) &&
        nextInputs.some((d) => d.deviceId.length > 0)
      ) {
        const inMatch = resolveAudioDeviceMatch(
          cur.inputDeviceId,
          cur.inputDeviceMeta,
          nextInputs
        );
        if (inMatch.device) {
          if (
            cur.inputDeviceId !== inMatch.device.deviceId ||
            cur.inputDeviceMeta?.label !== inMatch.device.label ||
            cur.inputDeviceMeta?.groupId !== inMatch.device.groupId
          ) {
            patch.inputDeviceId = inMatch.device.deviceId;
            patch.inputDeviceMeta = {
              deviceId: inMatch.device.deviceId,
              label: inMatch.device.label,
              groupId: inMatch.device.groupId,
            };
          }
        }
      }

      if (
        (cur.outputDeviceId !== "default" || cur.outputDeviceMeta?.label) &&
        nextOutputs.some((d) => d.deviceId.length > 0)
      ) {
        const outMatch = resolveAudioDeviceMatch(
          cur.outputDeviceId,
          cur.outputDeviceMeta,
          nextOutputs
        );
        if (outMatch.device) {
          if (
            cur.outputDeviceId !== outMatch.device.deviceId ||
            cur.outputDeviceMeta?.label !== outMatch.device.label ||
            cur.outputDeviceMeta?.groupId !== outMatch.device.groupId
          ) {
            patch.outputDeviceId = outMatch.device.deviceId;
            patch.outputDeviceMeta = {
              deviceId: outMatch.device.deviceId,
              label: outMatch.device.label,
              groupId: outMatch.device.groupId,
            };
          }
        }
      }

      if (Object.keys(patch).length > 0) {
        void updateAudioSettings(patch, false);
      }
    } catch (err) {
      blackBox.logUiActionError("settings_load_audio_devices", err);
    }
  }, [updateAudioSettings]);

  useEffect(() => {
    void loadAudioDevices();
  }, [loadAudioDevices]);

  const handleTogglePttCapture = async () => {
    try {
      if (capturingHotkeyTarget) {
        setCapturingHotkeyTarget(null);
      }
      if (capturingPttKey) {
        setCapturingPttKey(false);
        await cancelPttKeyCapture();
      } else {
        setCapturingPttKey(true);
        await startPttKeyCapture();
      }
    } catch (err) {
      setCapturingPttKey(false);
      blackBox.logUiActionError("settings_toggle_ptt_capture", err);
      pushToast("Не удалось переключить захват клавиши PTT", "error");
    }
  };

  const handleToggleHotkeyCapture = async (target: "mute" | "deafen") => {
    try {
      if (capturingPttKey) {
        setCapturingPttKey(false);
      }
      if (capturingHotkeyTarget === target) {
        setCapturingHotkeyTarget(null);
        await cancelHotkeyCapture();
      } else {
        setCapturingHotkeyTarget(target);
        await startHotkeyCapture(target);
      }
    } catch (err) {
      setCapturingHotkeyTarget(null);
      blackBox.logUiActionError("settings_toggle_hotkey_capture", err);
      pushToast("Не удалось начать запись горячей клавиши", "error");
    }
  };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <label className="text-xs font-medium text-zinc-300">
              Микрофон
            </label>
            <button
              type="button"
              onClick={() => void loadAudioDevices()}
              className="text-[11px] text-zinc-500 transition hover:text-zinc-200"
            >
              <RefreshCw className="inline h-3 w-3" />
            </button>
          </div>
          <select
            value={audioSettings.inputDeviceId}
            onChange={(e) => {
              const nextId = e.target.value;
              const selected = inputs.find((d) => d.deviceId === nextId);
              void updateAudioSettings(
                {
                  inputDeviceId: nextId,
                  inputDeviceMeta:
                    nextId !== "default" && selected
                      ? {
                          deviceId: selected.deviceId,
                          label: selected.label,
                          groupId: selected.groupId,
                        }
                      : null,
                },
                true
              );
            }}
            className="w-full rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-[#3b82f6]"
          >
            <option value="default">По умолчанию (система)</option>
            {inputs.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || `Микрофон (${d.deviceId.slice(0, 6)})`}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="mb-1.5 block text-xs font-medium text-zinc-300">
            Наушники / Динамики
          </label>
          <select
            value={audioSettings.outputDeviceId}
            onChange={(e) => {
              const nextId = e.target.value;
              const selected = outputs.find((d) => d.deviceId === nextId);
              void updateAudioSettings({
                outputDeviceId: nextId,
                outputDeviceMeta:
                  nextId !== "default" && selected
                    ? {
                        deviceId: selected.deviceId,
                        label: selected.label,
                        groupId: selected.groupId,
                      }
                    : null,
              });
            }}
            className="w-full rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-[#3b82f6]"
          >
            <option value="default">По умолчанию (система)</option>
            {outputs.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || `Выход (${d.deviceId.slice(0, 6)})`}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Громкость и отключение системных звуков интерфейса Andromeda */}
      <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-3.5">
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <div className="flex items-center gap-2 text-xs font-medium text-zinc-100">
              <Bell className="h-3.5 w-3.5 text-[#3b82f6]" />
              Звуки интерфейса Andromeda
            </div>
            <p className="mt-0.5 text-[11px] text-zinc-500">
              Гудки, входящий звонок, сброс, вход/выход, запуск стрима и
              сообщения. Не влияет на голос собеседников.
            </p>
          </div>
          <button
            type="button"
            onClick={() =>
              void updateAudioSettings({
                uiSoundsMuted: !audioSettings.uiSoundsMuted,
              })
            }
            className={`inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition ${
              audioSettings.uiSoundsMuted
                ? "border-rose-500/40 bg-rose-500/15 text-rose-300 hover:bg-rose-500/25"
                : "border-white/[0.08] bg-[#14171c] text-zinc-200 hover:border-white/[0.16] hover:bg-white/[0.06]"
            }`}
          >
            {audioSettings.uiSoundsMuted ? (
              <>
                <VolumeX className="h-3.5 w-3.5" />
                Звуки интерфейса отключены
              </>
            ) : (
              <>
                <Volume2 className="h-3.5 w-3.5 text-[#10b981]" />
                Отключить все звуки интерфейса
              </>
            )}
          </button>
        </div>

        <div className="border-t border-white/[0.06] pt-3">
          <div className="mb-2 flex items-center justify-between text-[11px]">
            <span className="text-zinc-400">Громкость звуков приложения</span>
            <span className="font-mono font-semibold text-zinc-200">
              {audioSettings.uiSoundsMuted
                ? "Выкл"
                : `${audioSettings.uiSoundsVolume}%`}
            </span>
          </div>
          <div className="flex items-center gap-3">
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={audioSettings.uiSoundsVolume}
              onChange={(e) => {
                const nextVol = Number(e.target.value);
                void updateAudioSettings({
                  uiSoundsVolume: nextVol,
                  ...(audioSettings.uiSoundsMuted && nextVol > 0
                    ? { uiSoundsMuted: false }
                    : {}),
                });
              }}
              className={`sparta-range flex-1 ${
                audioSettings.uiSoundsMuted ? "opacity-45" : ""
              }`}
            />
            <button
              type="button"
              onClick={() => {
                const played = soundFX.playTestSound();
                if (!played) {
                  pushToast(
                    "Звуки интерфейса отключены или громкость на 0%",
                    "info"
                  );
                }
              }}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-white/[0.08] bg-[#14171c] px-3 py-1.5 text-[11px] font-medium text-zinc-200 transition hover:border-[#3b82f6]/50 hover:bg-[#3b82f6]/15 hover:text-white"
            >
              <Volume2 className="h-3.5 w-3.5 text-[#3b82f6]" />
              Проверить звук
            </button>
          </div>
        </div>
      </div>

      <div>
        <label className="mb-2 block text-xs font-medium text-zinc-300">
          Битрейт голоса (Opus, 48 kHz, 10ms, FEC)
        </label>
        <div className="grid grid-cols-3 gap-2">
          {([64, 96, 128] as const).map((kbps) => (
            <button
              key={kbps}
              type="button"
              onClick={() =>
                void updateAudioSettings({ opusBitrateKbps: kbps })
              }
              className={`rounded-xl border py-2 font-mono text-xs font-medium transition ${
                audioSettings.opusBitrateKbps === kbps
                  ? "border-[#3b82f6] bg-[#3b82f6]/15 text-white"
                  : "border-white/[0.06] bg-[#0d0f12] text-zinc-400 hover:border-white/[0.12]"
              }`}
            >
              {kbps} kbps
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-2 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-3.5">
        <div className="mb-1 text-[11px] font-medium uppercase tracking-wider text-zinc-500">
          Обработка голоса (DSP)
        </div>

        {(
          [
            {
              key: "noiseSuppression",
              label: "Нейросетевое шумоподавление (RNNoise AI)",
              restart: false,
            },
            {
              key: "echoCancellation",
              label: "Эхоподавление (AEC)",
              restart: true,
            },
            {
              key: "autoGainControl",
              label: "Авторегулировка усиления (AGC)",
              restart: true,
            },
            {
              key: "noiseGateEnabled",
              label: "Студийный DSP (Noise Gate + Компрессор + 80 Hz)",
              restart: false,
            },
          ] as const
        ).map((item) => (
          <label
            key={item.key}
            className="flex cursor-pointer items-center justify-between gap-3 py-1 text-xs text-zinc-200"
          >
            <span>{item.label}</span>
            <input
              type="checkbox"
              checked={audioSettings[item.key]}
              onChange={(e) =>
                void updateAudioSettings(
                  { [item.key]: e.target.checked },
                  item.restart
                )
              }
              className="h-4 w-4 shrink-0 accent-[#10b981]"
            />
          </label>
        ))}

        {audioSettings.noiseGateEnabled && !audioSettings.pttEnabled && (
          <div className="mt-2 border-t border-white/[0.06] pt-3">
            <div className="mb-1.5 flex items-center justify-between text-[11px]">
              <span className="text-zinc-400">
                Порог срабатывания Noise Gate
              </span>
              <span className="font-mono text-zinc-300">
                {audioSettings.noiseGateThresholdDb} dB
              </span>
            </div>
            <MicLevelMeter />
            <input
              type="range"
              min={-75}
              max={-20}
              step={1}
              value={audioSettings.noiseGateThresholdDb}
              onChange={(e) =>
                void updateAudioSettings({
                  noiseGateThresholdDb: Number(e.target.value),
                })
              }
              className="sparta-range w-full"
            />
          </div>
        )}
      </div>

      <Suspense fallback={null}>
        <MicTestCard audioSettings={audioSettings} onNotify={pushToast} />
      </Suspense>

      {/* Push-to-Talk */}
      <div className="rounded-xl border border-white/[0.06] bg-[#0d0f12] p-3.5">
        <button
          type="button"
          role="switch"
          aria-checked={audioSettings.pttEnabled}
          data-testid="ptt-toggle-switch"
          onClick={() =>
            void updateAudioSettings({
              pttEnabled: !audioSettings.pttEnabled,
            })
          }
          className="flex w-full cursor-pointer items-center justify-between gap-3 text-left"
        >
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-sky-400/20 bg-sky-500/10 text-sky-400 shadow-[0_0_16px_rgba(56,189,248,0.22)]">
              <Keyboard className="h-4 w-4 drop-shadow-[0_0_8px_rgba(56,189,248,0.65)]" />
            </div>
            <div className="min-w-0">
              <div className="text-xs font-medium text-zinc-100">
                Режим рации (Push-to-Talk)
              </div>
              <p className="mt-0.5 text-[11px] leading-snug text-zinc-500">
                Микрофон включается только при удержании клавиши — работает
                поверх игр
              </p>
            </div>
          </div>

          <span
            aria-hidden="true"
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-all duration-200 ${
              audioSettings.pttEnabled
                ? "border-sky-400/60 bg-sky-500 shadow-[0_0_14px_rgba(14,165,233,0.45)]"
                : "border-white/[0.1] bg-slate-800/90"
            }`}
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full transition-all duration-200 ${
                audioSettings.pttEnabled
                  ? "translate-x-[23px] bg-white shadow-[0_1px_4px_rgba(0,0,0,0.35)]"
                  : "translate-x-[3px] bg-slate-400/90"
              }`}
            />
          </span>
        </button>

        <div
          className={`grid transition-all duration-200 ease-out ${
            audioSettings.pttEnabled
              ? "mt-3.5 grid-rows-[1fr] opacity-100"
              : "pointer-events-none invisible mt-0 grid-rows-[0fr] opacity-0"
          }`}
          aria-hidden={!audioSettings.pttEnabled}
        >
          <div className="overflow-hidden">
            <div className="space-y-3 border-t border-white/[0.06] pt-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-zinc-300">Клавиша активации</span>
                <button
                  type="button"
                  onClick={() => void handleTogglePttCapture()}
                  className={`rounded-lg border px-3 py-1.5 font-mono text-xs font-semibold transition-colors ${
                    capturingPttKey
                      ? "border-[#10b981] bg-[#10b981]/20 text-[#10b981]"
                      : "border-white/[0.1] bg-[#14171c] text-zinc-100 hover:border-[#3b82f6]"
                  }`}
                >
                  {capturingPttKey
                    ? "Нажмите любую клавишу / Mouse4..."
                    : audioSettings.pttKeyLabel}
                </button>
              </div>

              <div>
                <div className="mb-1 flex justify-between text-[11px]">
                  <span className="text-zinc-400">
                    Задержка отпускания (чтобы не обрезать конец слова)
                  </span>
                  <span className="font-mono text-zinc-300">
                    {audioSettings.pttReleaseDelayMs} мс
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={400}
                  step={20}
                  value={audioSettings.pttReleaseDelayMs}
                  onChange={(e) =>
                    void updateAudioSettings({
                      pttReleaseDelayMs: Number(e.target.value),
                    })
                  }
                  className="sparta-range w-full"
                />
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Глобальные горячие клавиши Toggle Mute / Toggle Deafen (Audit 12.2) */}
      <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-3.5">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
            <Keyboard className="h-3.5 w-3.5 text-[#3b82f6]" />
            Глобальные горячие клавиши
          </div>
          <p className="mt-0.5 text-[11px] text-zinc-500">
            Срабатывают в любой момент, включая полноэкранные игры. Поддерживают
            сочетания с Ctrl, Alt, Shift и боковые кнопки мыши. Esc — отмена.
          </p>
        </div>

        <div className="space-y-2 border-t border-white/[0.06] pt-2.5">
          {/* Toggle Mute */}
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-2 text-xs text-zinc-300">
              <Mic className="h-3.5 w-3.5 text-zinc-400" />
              Вкл / выкл микрофон (Mute)
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleToggleHotkeyCapture("mute")}
                className={`rounded-lg border px-3 py-1.5 font-mono text-xs font-semibold transition-colors ${
                  capturingHotkeyTarget === "mute"
                    ? "border-[#10b981] bg-[#10b981]/20 text-[#10b981]"
                    : "border-white/[0.1] bg-[#14171c] text-zinc-100 hover:border-[#3b82f6]"
                }`}
              >
                {capturingHotkeyTarget === "mute"
                  ? "Нажмите сочетание..."
                  : audioSettings.muteHotkeyLabel || "Не назначено"}
              </button>
              {audioSettings.muteHotkeyVk > 0 && (
                <button
                  type="button"
                  title="Сбросить клавишу"
                  onClick={() => void clearGlobalHotkey("mute")}
                  className="flex h-7 w-7 items-center justify-center rounded-lg border border-white/[0.08] bg-white/[0.04] text-zinc-400 transition hover:bg-red-500/15 hover:text-red-300"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          {/* Toggle Deafen */}
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-2 text-xs text-zinc-300">
              <Headphones className="h-3.5 w-3.5 text-zinc-400" />
              Отключить звук (Deafen)
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleToggleHotkeyCapture("deafen")}
                className={`rounded-lg border px-3 py-1.5 font-mono text-xs font-semibold transition-colors ${
                  capturingHotkeyTarget === "deafen"
                    ? "border-[#10b981] bg-[#10b981]/20 text-[#10b981]"
                    : "border-white/[0.1] bg-[#14171c] text-zinc-100 hover:border-[#3b82f6]"
                }`}
              >
                {capturingHotkeyTarget === "deafen"
                  ? "Нажмите сочетание..."
                  : audioSettings.deafenHotkeyLabel || "Не назначено"}
              </button>
              {audioSettings.deafenHotkeyVk > 0 && (
                <button
                  type="button"
                  title="Сбросить клавишу"
                  onClick={() => void clearGlobalHotkey("deafen")}
                  className="flex h-7 w-7 items-center justify-center rounded-lg border border-white/[0.08] bg-white/[0.04] text-zinc-400 transition hover:bg-red-500/15 hover:text-red-300"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Подсказка про UIPI при запуске игр от имени администратора (Audit 9.1) */}
        <div
          className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 text-[11px] leading-snug ${
            uipiBlocked
              ? "border-amber-500/35 bg-amber-500/10 text-amber-200"
              : "border-white/[0.05] bg-[#14171c] text-zinc-500"
          }`}
        >
          <AlertTriangle
            className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${
              uipiBlocked ? "text-amber-400" : "text-zinc-500"
            }`}
          />
          <span>
            {uipiBlocked
              ? "Обнаружена игра, запущенная от имени администратора — Windows блокирует перехват клавиш (UIPI). Запустите Andromeda от администратора, чтобы PTT и хоткеи работали в этой игре."
              : "Если игра запущена от имени администратора (например, античит), Windows ограничивает глобальные клавиши (UIPI) — в этом случае запустите Andromeda от имени администратора."}
          </span>
        </div>
      </div>
    </div>
  );
}
