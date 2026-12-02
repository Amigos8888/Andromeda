import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CircleDot,
  Headphones,
  Mic,
  Play,
  RotateCcw,
  Square,
  Volume2,
} from "lucide-react";
import type { AudioSettings } from "../../types/app";
import { computeRms, rmsToDb } from "../../webrtc/audioEngine";
import {
  createRnnoiseSuppressor,
  type RnnoiseSuppressorHandle,
} from "./noiseSuppressor";

interface SinkableTestAudioContext extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

type SinkableAudioElement = HTMLAudioElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

interface MicTestCardProps {
  audioSettings: AudioSettings;
  onNotify?: (text: string, tone?: "info" | "success" | "error") => void;
}

const NOISE_GATE_HOLD_MS = 400;
const NOISE_GATE_RELEASE_SEC = 0.26;
const NOISE_GATE_HYSTERESIS_DB = 4;
const NOISE_GATE_FLOOR_WITH_RNNOISE = 0.08;
const NOISE_GATE_FLOOR_DIRECT = 0.04;
const SAMPLE_RECORD_SECONDS = 7;

function pickRecorderMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
  ];
  for (const mime of candidates) {
    if (
      typeof MediaRecorder.isTypeSupported === "function" &&
      MediaRecorder.isTypeSupported(mime)
    ) {
      return mime;
    }
  }
  return undefined;
}

/**
 * Карточка проверки микрофона («Проверить микрофон» + 7-секундная запись самопроверки):
 * Пропускает выбранный микрофон через тот же единый студийный DSP-тракт
 * (High-Pass 80 Hz -> RNNoise AI -> Плавный Noise Gate 400/260 мс с мягким floor -> Компрессор -24 dB / ratio 2.5),
 * рисует плавную шкалу уровня, позволяет слышать себя в наушниках или записать 7-сек фрагмент в памяти.
 */
export function MicTestCard({ audioSettings, onNotify }: MicTestCardProps) {
  const [testing, setTesting] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordSecondsLeft, setRecordSecondsLeft] = useState(0);
  const [recordedUrl, setRecordedUrl] = useState<string | null>(null);
  const [playingSample, setPlayingSample] = useState(false);

  const [hearSelf, setHearSelf] = useState(true);
  const [levelDb, setLevelDb] = useState(-100);
  const [rnnoiseReady, setRnnoiseReady] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const ctxRef = useRef<SinkableTestAudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const processedDestRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const rnnoiseRef = useRef<RnnoiseSuppressorHandle | null>(null);
  const monitorGainRef = useRef<GainNode | null>(null);
  const gateGainRef = useRef<GainNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const recordChunksRef = useRef<Blob[]>([]);
  const recordIntervalRef = useRef<number | null>(null);
  const recordStartedOwnGraphRef = useRef(false);
  const recordedUrlRef = useRef<string | null>(null);
  const playbackAudioRef = useRef<SinkableAudioElement | null>(null);

  const settingsRef = useRef(audioSettings);
  const hearSelfRef = useRef(hearSelf);
  const recordingRef = useRef(recording);

  settingsRef.current = audioSettings;
  hearSelfRef.current = hearSelf;
  recordingRef.current = recording;

  const stopPlayback = useCallback(() => {
    const audioEl = playbackAudioRef.current;
    if (audioEl) {
      audioEl.onended = null;
      audioEl.onerror = null;
      audioEl.pause();
      audioEl.src = "";
      playbackAudioRef.current = null;
    }
    setPlayingSample(false);
  }, []);

  const revokeRecordedSample = useCallback(() => {
    stopPlayback();
    if (recordedUrlRef.current) {
      URL.revokeObjectURL(recordedUrlRef.current);
      recordedUrlRef.current = null;
    }
    setRecordedUrl(null);
  }, [stopPlayback]);

  const clearRecordTimer = useCallback(() => {
    if (recordIntervalRef.current !== null) {
      window.clearInterval(recordIntervalRef.current);
      recordIntervalRef.current = null;
    }
  }, []);

  const teardownGraph = useCallback(() => {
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

    processedDestRef.current = null;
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

  const stopRecordingEarly = useCallback(() => {
    clearRecordTimer();
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") {
      try {
        rec.stop();
      } catch {
        // Уже остановлен
      }
    }
  }, [clearRecordTimer]);

  const stopAll = useCallback(() => {
    clearRecordTimer();
    const rec = recorderRef.current;
    if (rec) {
      rec.ondataavailable = null;
      rec.onstop = null;
      rec.onerror = null;
      if (rec.state !== "inactive") {
        try {
          rec.stop();
        } catch {
          // Игнорируем
        }
      }
      recorderRef.current = null;
    }
    recordChunksRef.current = [];
    recordStartedOwnGraphRef.current = false;
    setRecording(false);
    setRecordSecondsLeft(0);
    teardownGraph();
  }, [clearRecordTimer, teardownGraph]);

  const playSampleUrl = useCallback(
    async (url: string) => {
      stopPlayback();
      const audioEl = new Audio(url) as SinkableAudioElement;
      audioEl.preload = "auto";
      const outId = settingsRef.current.outputDeviceId;
      if (typeof audioEl.setSinkId === "function") {
        const target = !outId || outId === "default" ? "" : outId;
        await audioEl.setSinkId(target).catch(() => {});
      }
      playbackAudioRef.current = audioEl;
      audioEl.onended = () => {
        if (playbackAudioRef.current === audioEl) {
          playbackAudioRef.current = null;
          setPlayingSample(false);
        }
      };
      audioEl.onerror = () => {
        if (playbackAudioRef.current === audioEl) {
          playbackAudioRef.current = null;
          setPlayingSample(false);
        }
      };
      setPlayingSample(true);
      try {
        await audioEl.play();
      } catch (err) {
        console.warn("[MicTest] Playback warning:", err);
        setPlayingSample(false);
        onNotify?.("Нажмите «Повторить», чтобы прослушать запись", "info");
      }
    },
    [onNotify, stopPlayback]
  );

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
      const monitorOn = hearSelf && !recording;
      gain.gain.setTargetAtTime(monitorOn ? 1 : 0, ctx.currentTime, 0.015);
    }
  }, [hearSelf, recording]);

  // Полное освобождение микрофона, WASM и ObjectURL при закрытии / смене вкладки
  useEffect(() => {
    return () => {
      stopAll();
      revokeRecordedSample();
    };
  }, [stopAll, revokeRecordedSample]);

  const startAudioGraph = useCallback(
    async (muteMonitorInitially: boolean): Promise<MediaStream> => {
      const s = settingsRef.current;
      // Браузерный/системный WebRTC NS всегда выключен — работает исключительно RNNoise AI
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
      const initialFloor = s.noiseSuppression
        ? NOISE_GATE_FLOOR_WITH_RNNOISE
        : NOISE_GATE_FLOOR_DIRECT;
      gateGain.gain.value = s.noiseGateEnabled ? initialFloor : 1;

      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -24;
      compressor.knee.value = 24;
      compressor.ratio.value = 2.5;
      compressor.attack.value = 0.005;
      compressor.release.value = 0.16;

      const processedDest = ctx.createMediaStreamDestination();

      const monitorGain = ctx.createGain();
      monitorGain.gain.value =
        !muteMonitorInitially && hearSelfRef.current ? 1 : 0;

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
      compressor.connect(processedDest);
      compressor.connect(monitorGain);
      monitorGain.connect(ctx.destination);

      ctxRef.current = ctx;
      streamRef.current = stream;
      processedDestRef.current = processedDest;
      rnnoiseRef.current = rnnoise;
      monitorGainRef.current = monitorGain;
      gateGainRef.current = gateGain;
      analyserRef.current = analyser;

      setRnnoiseReady(Boolean(rnnoise));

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
          const threshold = gateOpen
            ? curSettings.noiseGateThresholdDb - NOISE_GATE_HYSTERESIS_DB
            : curSettings.noiseGateThresholdDb;
          const floorGain = curSettings.noiseSuppression
            ? NOISE_GATE_FLOOR_WITH_RNNOISE
            : NOISE_GATE_FLOOR_DIRECT;

          if (db >= threshold) {
            gateHoldUntil = now + NOISE_GATE_HOLD_MS;
            if (!gateOpen) {
              gateOpen = true;
              gateGainRef.current.gain.cancelScheduledValues(
                ctxRef.current.currentTime
              );
              gateGainRef.current.gain.setTargetAtTime(
                1,
                ctxRef.current.currentTime,
                0.006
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
              floorGain,
              ctxRef.current.currentTime + NOISE_GATE_RELEASE_SEC
            );
          }
        }

        rafRef.current = window.requestAnimationFrame(tick);
      };

      rafRef.current = window.requestAnimationFrame(tick);
      return processedDest.stream;
    },
    []
  );

  const startLiveTest = async () => {
    stopAll();
    stopPlayback();
    setErrorText(null);
    try {
      await startAudioGraph(false);
      setTesting(true);
    } catch (err) {
      stopAll();
      const msg =
        err instanceof Error
          ? err.message
          : "Не удалось получить доступ к микрофону";
      setErrorText(msg);
      onNotify?.("Не удалось запустить проверку микрофона", "error");
    }
  };

  const startSevenSecRecording = async () => {
    if (recordingRef.current) {
      stopRecordingEarly();
      return;
    }

    if (typeof MediaRecorder === "undefined") {
      setErrorText("Запись аудио не поддерживается в текущем WebView");
      return;
    }

    setErrorText(null);
    revokeRecordedSample();

    const alreadyLiveTesting = Boolean(
      ctxRef.current && processedDestRef.current && testing
    );
    recordStartedOwnGraphRef.current = !alreadyLiveTesting;

    try {
      let processedStream: MediaStream;
      if (alreadyLiveTesting && processedDestRef.current) {
        processedStream = processedDestRef.current.stream;
        // На время записи приглушаем «Слышать себя», чтобы не ловить эхо
        if (monitorGainRef.current && ctxRef.current) {
          monitorGainRef.current.gain.setTargetAtTime(
            0,
            ctxRef.current.currentTime,
            0.01
          );
        }
      } else {
        teardownGraph();
        processedStream = await startAudioGraph(true);
      }

      const mimeType = pickRecorderMimeType();
      const recorder = mimeType
        ? new MediaRecorder(processedStream, { mimeType })
        : new MediaRecorder(processedStream);

      recordChunksRef.current = [];
      recorder.ondataavailable = (ev: BlobEvent) => {
        if (ev.data && ev.data.size > 0) {
          recordChunksRef.current.push(ev.data);
        }
      };

      recorder.onerror = () => {
        clearRecordTimer();
        setRecording(false);
        setRecordSecondsLeft(0);
        if (recordStartedOwnGraphRef.current) {
          teardownGraph();
        }
        setErrorText("Ошибка записи аудиофрагмента");
      };

      recorder.onstop = () => {
        clearRecordTimer();
        recorderRef.current = null;
        setRecording(false);
        setRecordSecondsLeft(0);

        const chunks = recordChunksRef.current.splice(0);
        const shouldTeardown = recordStartedOwnGraphRef.current;
        recordStartedOwnGraphRef.current = false;

        if (shouldTeardown) {
          teardownGraph();
        } else if (monitorGainRef.current && ctxRef.current && hearSelfRef.current) {
          monitorGainRef.current.gain.setTargetAtTime(
            1,
            ctxRef.current.currentTime,
            0.02
          );
        }

        if (chunks.length === 0) return;

        const blobType = mimeType || chunks[0]?.type || "audio/webm";
        const blob = new Blob(chunks, { type: blobType });
        if (blob.size === 0) return;

        const url = URL.createObjectURL(blob);
        recordedUrlRef.current = url;
        setRecordedUrl(url);
        void playSampleUrl(url);
      };

      recorderRef.current = recorder;
      recorder.start(250);
      setRecording(true);
      setRecordSecondsLeft(SAMPLE_RECORD_SECONDS);

      let remaining = SAMPLE_RECORD_SECONDS;
      clearRecordTimer();
      recordIntervalRef.current = window.setInterval(() => {
        remaining -= 1;
        if (remaining <= 0) {
          setRecordSecondsLeft(0);
          stopRecordingEarly();
        } else {
          setRecordSecondsLeft(remaining);
        }
      }, 1_000);
    } catch (err) {
      stopAll();
      const msg =
        err instanceof Error
          ? err.message
          : "Не удалось начать 7-секундную запись микрофона";
      setErrorText(msg);
      onNotify?.("Не удалось записать тестовый фрагмент", "error");
    }
  };

  const levelPercent = Math.max(
    0,
    Math.min(100, Math.round(((levelDb + 72) / 62) * 100))
  );
  const meterActive = testing || recording;

  return (
    <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-3.5">
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-xs font-medium text-zinc-100">
            <Mic className="h-3.5 w-3.5 shrink-0 text-[#10b981]" />
            <span>Проверка микрофона (RNNoise AI + DSP)</span>
          </div>
          <p className="mt-0.5 text-[11px] text-zinc-500">
            Оцените реальный звук голоса после RNNoise AI и DSP — в реальном
            времени или через 7-сек запись.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={recording}
            onClick={() => {
              if (testing) {
                stopAll();
              } else {
                void startLiveTest();
              }
            }}
            className={`inline-flex min-h-[38px] shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition disabled:opacity-50 ${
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

          <button
            type="button"
            onClick={() => void startSevenSecRecording()}
            className={`inline-flex min-h-[38px] shrink-0 items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold transition ${
              recording
                ? "border-rose-500/50 bg-rose-500/20 text-rose-200 hover:bg-rose-500/30"
                : "border-[#3b82f6]/40 bg-[#3b82f6]/15 text-blue-200 hover:bg-[#3b82f6]/25"
            }`}
          >
            {recording ? (
              <>
                <span className="h-2 w-2 animate-pulse rounded-full bg-rose-400" />
                <span>Запись... {recordSecondsLeft} сек</span>
              </>
            ) : (
              <>
                <CircleDot className="h-3.5 w-3.5 text-[#3b82f6]" />
                <span>Записать 7 сек</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Индикатор уровня в реальном времени */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2 text-[11px]">
          <span className="truncate text-zinc-400">
            {recording
              ? `Идёт запись через RNNoise AI + DSP (осталось ${recordSecondsLeft} сек)...`
              : testing
                ? rnnoiseReady && audioSettings.noiseSuppression
                  ? "Уровень сигнала (RNNoise AI активен)"
                  : "Уровень сигнала (прямой тракт DSP)"
                : "Нажмите «Проверить микрофон» или «Записать 7 сек»"}
          </span>
          <span className="shrink-0 font-mono text-zinc-300">
            {meterActive ? `${Math.round(levelDb)} dB` : "—"}
          </span>
        </div>
        <div className="h-2 w-full overflow-hidden rounded-full bg-white/[0.07]">
          <div
            className={`h-full transition-[width] duration-75 ${
              recording
                ? "bg-rose-400"
                : levelPercent > 82
                  ? "bg-amber-400"
                  : levelPercent > 12
                    ? "bg-[#10b981]"
                    : "bg-zinc-600"
            }`}
            style={{ width: `${meterActive ? levelPercent : 0}%` }}
          />
        </div>
      </div>

      {/* Панель воспроизведения 7-секундной записи в памяти */}
      {recordedUrl && !recording && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#3b82f6]/25 bg-[#14171c] px-3 py-2">
          <div className="flex items-center gap-2 text-xs text-zinc-200">
            <Volume2
              className={`h-3.5 w-3.5 shrink-0 ${
                playingSample ? "animate-pulse text-[#10b981]" : "text-[#3b82f6]"
              }`}
            />
            <span>
              {playingSample
                ? "Воспроизведение записи (RNNoise AI + DSP)..."
                : "Тестовая запись готова (в памяти)"}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                if (playingSample) {
                  stopPlayback();
                } else {
                  void playSampleUrl(recordedUrl);
                }
              }}
              className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-white/[0.1] bg-white/[0.06] px-2.5 py-1 text-[11px] font-semibold text-zinc-100 transition hover:bg-white/[0.12]"
            >
              {playingSample ? (
                <>
                  <Square className="h-3 w-3 fill-current" />
                  Стоп
                </>
              ) : (
                <>
                  <Play className="h-3 w-3 fill-current text-[#10b981]" />
                  Повторить
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => void startSevenSecRecording()}
              className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-[#3b82f6]/35 bg-[#3b82f6]/15 px-2.5 py-1 text-[11px] font-semibold text-blue-200 transition hover:bg-[#3b82f6]/25"
            >
              <RotateCcw className="h-3 w-3" />
              Записать заново
            </button>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-2.5">
        <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
          <input
            type="checkbox"
            checked={hearSelf}
            onChange={(e) => setHearSelf(e.target.checked)}
            className="h-4 w-4 accent-[#3b82f6]"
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
