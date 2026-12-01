import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Headphones, Mic, Square } from "lucide-react";
import type { AudioSettings } from "../../types/app";
import { computeRms, rmsToDb } from "../../webrtc/audioEngine";
import {
  createRnnoiseSuppressor,
  type RnnoiseSuppressorHandle,
} from "./noiseSuppressor";

interface SinkableTestAudioContext extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

interface MicTestCardProps {
  audioSettings: AudioSettings;
  onNotify?: (text: string, tone?: "info" | "success" | "error") => void;
}

const NOISE_GATE_HOLD_MS = 180;
const NOISE_GATE_RELEASE_SEC = 0.12;

/**
 * Карточка проверки микрофона («Проверить микрофон»):
 * Пропускает выбранный микрофон через тот же единый студийный DSP-тракт
 * (High-Pass 80 Hz -> RNNoise AI -> Плавный Noise Gate 180/120 мс -> Компрессор -24 dB / ratio 3),
 * рисует плавную шкалу уровня и позволяет услышать себя в наушниках.
 * Полностью освобождает микрофон, AudioContext и WASM-память при остановке/закрытии настроек.
 */
export function MicTestCard({ audioSettings, onNotify }: MicTestCardProps) {
  const [testing, setTesting] = useState(false);
  const [hearSelf, setHearSelf] = useState(true);
  const [levelDb, setLevelDb] = useState(-100);
  const [rnnoiseReady, setRnnoiseReady] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const ctxRef = useRef<SinkableTestAudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rnnoiseRef = useRef<RnnoiseSuppressorHandle | null>(null);
  const monitorGainRef = useRef<GainNode | null>(null);
  const gateGainRef = useRef<GainNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);
  const settingsRef = useRef(audioSettings);
  const hearSelfRef = useRef(hearSelf);

  settingsRef.current = audioSettings;
  hearSelfRef.current = hearSelf;

  const stopTest = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }

    rnnoiseRef.current?.dispose();
    rnnoiseRef.current = null;

    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }

    monitorGainRef.current = null;
    gateGainRef.current = null;
    analyserRef.current = null;

    const ctx = ctxRef.current;
    ctxRef.current = null;
    if (ctx && ctx.state !== "closed") {
      void ctx.close().catch(() => {});
    }

    setTesting(false);
    setRnnoiseReady(false);
    setLevelDb(-100);
  }, []);

  // Обновляем RNNoise AI, Noise Gate и громкость самопрослушивания на лету
  useEffect(() => {
    rnnoiseRef.current?.setEnabled(audioSettings.noiseSuppression);
    const ctx = ctxRef.current;
    if (gateGainRef.current && !audioSettings.noiseGateEnabled && ctx) {
      gateGainRef.current.gain.setTargetAtTime(1, ctx.currentTime, 0.015);
    }
    if (ctx && typeof ctx.setSinkId === "function") {
      const target =
        !audioSettings.outputDeviceId ||
        audioSettings.outputDeviceId === "default"
          ? ""
          : audioSettings.outputDeviceId;
      void ctx.setSinkId(target).catch(() => {});
    }
  }, [
    audioSettings.noiseSuppression,
    audioSettings.noiseGateEnabled,
    audioSettings.outputDeviceId,
  ]);

  useEffect(() => {
    const ctx = ctxRef.current;
    const gain = monitorGainRef.current;
    if (ctx && gain && ctx.state === "running") {
      gain.gain.setTargetAtTime(hearSelf ? 1 : 0, ctx.currentTime, 0.015);
    }
  }, [hearSelf]);

  // Автоматическая остановка при закрытии окна настроек, переключении вкладки или размонтировании
  useEffect(() => {
    return () => {
      stopTest();
    };
  }, [stopTest]);

  const startTest = async () => {
    stopTest();
    setErrorText(null);

    try {
      const s = settingsRef.current;
      // Браузерный WebRTC NS всегда выключен — работает исключительно RNNoise AI
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: s.echoCancellation,
          noiseSuppression: false,
          autoGainControl: s.autoGainControl,
          channelCount: 1,
          sampleRate: 48_000,
          ...(s.inputDeviceId && s.inputDeviceId !== "default"
            ? { deviceId: { ideal: s.inputDeviceId } }
            : {}),
        },
        video: false,
      });

      const ctx = new AudioContext({
        latencyHint: "interactive",
      }) as SinkableTestAudioContext;
      if (ctx.state !== "running") {
        await ctx.resume();
      }
      if (typeof ctx.setSinkId === "function") {
        const target =
          !s.outputDeviceId || s.outputDeviceId === "default"
            ? ""
            : s.outputDeviceId;
        await ctx.setSinkId(target).catch(() => {});
      }

      const source = ctx.createMediaStreamSource(stream);

      const highPass = ctx.createBiquadFilter();
      highPass.type = "highpass";
      highPass.frequency.value = 80;
      highPass.Q.value = 0.707;

      const rnnoise = await createRnnoiseSuppressor(ctx, s.noiseSuppression);

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.4;

      const gateGain = ctx.createGain();
      gateGain.gain.value = s.noiseGateEnabled ? 0 : 1;

      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -24;
      compressor.knee.value = 18;
      compressor.ratio.value = 3;
      compressor.attack.value = 0.004;
      compressor.release.value = 0.14;

      const monitorGain = ctx.createGain();
      monitorGain.gain.value = hearSelfRef.current ? 1 : 0;

      source.connect(highPass);
      if (rnnoise) {
        highPass.connect(rnnoise.node);
        rnnoise.node.connect(analyser);
        rnnoise.node.connect(gateGain);
      } else {
        highPass.connect(analyser);
        highPass.connect(gateGain);
      }
      gateGain.connect(compressor);
      compressor.connect(monitorGain);
      monitorGain.connect(ctx.destination);

      ctxRef.current = ctx;
      streamRef.current = stream;
      rnnoiseRef.current = rnnoise;
      monitorGainRef.current = monitorGain;
      gateGainRef.current = gateGain;
      analyserRef.current = analyser;

      setRnnoiseReady(Boolean(rnnoise));
      setTesting(true);

      const samples = new Float32Array(analyser.fftSize);
      let gateOpen = !s.noiseGateEnabled;
      let gateHoldUntil = 0;

      const tick = () => {
        if (!analyserRef.current || !ctxRef.current) return;
        analyserRef.current.getFloatTimeDomainData(samples);
        const rms = computeRms(samples);
        const db = rmsToDb(rms);
        setLevelDb(db);

        const curSettings = settingsRef.current;
        const now = performance.now();
        if (curSettings.noiseGateEnabled && gateGainRef.current) {
          if (db >= curSettings.noiseGateThresholdDb) {
            gateHoldUntil = now + NOISE_GATE_HOLD_MS;
            if (!gateOpen) {
              gateOpen = true;
              gateGainRef.current.gain.cancelScheduledValues(
                ctxRef.current.currentTime
              );
              gateGainRef.current.gain.setTargetAtTime(
                1,
                ctxRef.current.currentTime,
                0.008
              );
            }
          } else if (gateOpen && now > gateHoldUntil) {
            gateOpen = false;
            gateGainRef.current.gain.cancelScheduledValues(
              ctxRef.current.currentTime
            );
            gateGainRef.current.gain.setValueAtTime(
              gateGainRef.current.gain.value,
              ctxRef.current.currentTime
            );
            gateGainRef.current.gain.linearRampToValueAtTime(
              0,
              ctxRef.current.currentTime + NOISE_GATE_RELEASE_SEC
            );
          }
        }

        rafRef.current = window.requestAnimationFrame(tick);
      };

      rafRef.current = window.requestAnimationFrame(tick);
    } catch (err) {
      stopTest();
      const msg =
        err instanceof Error
          ? err.message
          : "Не удалось получить доступ к микрофону";
      setErrorText(msg);
      onNotify?.("Не удалось запустить проверку микрофона", "error");
    }
  };

  const levelPercent = Math.max(
    0,
    Math.min(100, Math.round(((levelDb + 72) / 62) * 100))
  );

  return (
    <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-3.5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 text-xs font-medium text-zinc-100">
            <Mic className="h-3.5 w-3.5 text-[#10b981]" />
            Проверка микрофона (RNNoise AI + DSP)
          </div>
          <p className="mt-0.5 text-[11px] text-zinc-500">
            Оцените реальную громкость и качество шумоподавления перед звонком.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            if (testing) {
              stopTest();
            } else {
              void startTest();
            }
          }}
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
            testing
              ? "border border-red-500/40 bg-red-500/15 text-red-300 hover:bg-red-500/25"
              : "bg-[#10b981] text-[#06150f] hover:bg-emerald-400"
          }`}
        >
          {testing ? (
            <>
              <Square className="h-3 w-3 fill-current" />
              Остановить проверку
            </>
          ) : (
            <>
              <Mic className="h-3.5 w-3.5" />
              Проверить микрофон
            </>
          )}
        </button>
      </div>

      {/* Индикатор уровня в реальном времени */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between text-[11px]">
          <span className="text-zinc-400">
            {testing
              ? rnnoiseReady && audioSettings.noiseSuppression
                ? "Уровень сигнала (RNNoise AI активен)"
                : "Уровень сигнала (прямой тракт DSP)"
              : "Нажмите «Проверить микрофон», чтобы увидеть уровень"}
          </span>
          <span className="font-mono text-zinc-300">
            {testing ? `${Math.round(levelDb)} dB` : "—"}
          </span>
        </div>
        <div className="h-2 w-full overflow-hidden rounded-full bg-white/[0.07]">
          <div
            className={`h-full transition-[width] duration-75 ${
              levelPercent > 82
                ? "bg-amber-400"
                : levelPercent > 12
                  ? "bg-[#10b981]"
                  : "bg-zinc-600"
            }`}
            style={{ width: `${testing ? levelPercent : 0}%` }}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-2.5">
        <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
          <input
            type="checkbox"
            checked={hearSelf}
            onChange={(e) => setHearSelf(e.target.checked)}
            className="h-3.5 w-3.5 accent-[#3b82f6]"
          />
          <Headphones className="h-3.5 w-3.5 text-[#3b82f6]" />
          <span>Слышать себя</span>
        </label>

        {hearSelf && (
          <span className="inline-flex items-center gap-1 text-[10px] text-amber-300/85">
            <AlertTriangle className="h-3 w-3 shrink-0" />
            Используйте наушники во избежание эха
          </span>
        )}
      </div>

      {errorText && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-300">
          {errorText}
        </div>
      )}
    </div>
  );
}
