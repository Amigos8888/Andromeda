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
import {
  VOICE_DSP_CONFIG,
  computeRms,
  resolveAudioDeviceMatch,
  rmsToDb,
} from "../../webrtc/audioEngine";
import { blackBox } from "../diagnostics/blackBox";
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
 * Карточка проверки микрофона («Записать 7 сек» через RNNoise AI + DSP):
 * Пропускает выбранный микрофон через тот же единый студийный DSP-тракт
 * (High-Pass 80 Hz -> RNNoise AI -> Плавный Noise Gate 400/260 мс с мягким floor -> Компрессор -24 dB / ratio 2.5),
 * рисует плавную шкалу уровня, записывает 7-сек фрагмент в ОЗУ и сразу воспроизводит его.
 */
export function MicTestCard({ audioSettings, onNotify }: MicTestCardProps) {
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
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const highPassRef = useRef<BiquadFilterNode | null>(null);
  const rnnoiseRef = useRef<RnnoiseSuppressorHandle | null>(null);
  const compressorRef = useRef<DynamicsCompressorNode | null>(null);
  const processedDestRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const monitorGainRef = useRef<GainNode | null>(null);
  const gateGainRef = useRef<GainNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const dspConnectedRef = useRef<boolean | null>(null);
  const meterTimerRef = useRef<number | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const recordChunksRef = useRef<Blob[]>([]);
  const recordIntervalRef = useRef<number | null>(null);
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

  const applyMicTestDspRouting = useCallback((dspEnabled: boolean) => {
    const source = sourceRef.current;
    const highPass = highPassRef.current;
    const analyser = analyserRef.current;
    const gateGain = gateGainRef.current;
    const compressor = compressorRef.current;
    const processedDest = processedDestRef.current;
    const monitorGain = monitorGainRef.current;
    if (
      !source ||
      !highPass ||
      !analyser ||
      !gateGain ||
      !compressor ||
      !processedDest ||
      !monitorGain
    ) {
      return;
    }
    if (dspConnectedRef.current === dspEnabled) {
      return;
    }
    dspConnectedRef.current = dspEnabled;

    const safeDisconnect = (node: AudioNode | null | undefined) => {
      if (!node) return;
      try {
        node.disconnect();
      } catch {
        // Уже отключено
      }
    };

    const rnnoiseNode = rnnoiseRef.current?.node ?? null;
    safeDisconnect(source);
    safeDisconnect(highPass);
    safeDisconnect(rnnoiseNode);
    safeDisconnect(gateGain);
    safeDisconnect(compressor);

    if (dspEnabled) {
      // Полный тракт Студийного DSP: source -> High-Pass 80 Hz -> [RNNoise] -> Analyser + Gate -> Compressor -> Dest/Monitor
      source.connect(highPass);
      if (rnnoiseNode) {
        highPass.connect(rnnoiseNode);
        rnnoiseNode.connect(analyser);
        rnnoiseNode.connect(gateGain);
      } else {
        highPass.connect(analyser);
        highPass.connect(gateGain);
      }
      gateGain.connect(compressor);
      compressor.connect(processedDest);
      compressor.connect(monitorGain);
    } else {
      // Полный байпас Студийного DSP (без High-Pass 80 Hz, Noise Gate и Compressor)
      const ctx = ctxRef.current;
      if (ctx) {
        gateGain.gain.cancelScheduledValues(ctx.currentTime);
        gateGain.gain.setValueAtTime(1, ctx.currentTime);
      }
      if (rnnoiseNode) {
        source.connect(rnnoiseNode);
        rnnoiseNode.connect(analyser);
        rnnoiseNode.connect(processedDest);
        rnnoiseNode.connect(monitorGain);
      } else {
        source.connect(analyser);
        source.connect(processedDest);
        source.connect(monitorGain);
      }
    }
  }, []);

  const teardownGraph = useCallback(() => {
    if (meterTimerRef.current !== null) {
      window.clearInterval(meterTimerRef.current);
      meterTimerRef.current = null;
    }

    rnnoiseRef.current?.dispose();
    rnnoiseRef.current = null;

    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }

    sourceRef.current = null;
    highPassRef.current = null;
    compressorRef.current = null;
    processedDestRef.current = null;
    monitorGainRef.current = null;
    gateGainRef.current = null;
    analyserRef.current = null;
    dspConnectedRef.current = null;

    const ctx = ctxRef.current;
    ctxRef.current = null;
    if (ctx && ctx.state !== "closed") {
      void ctx.close().catch((err) => {
        blackBox.logUiActionError("mic_test_audio_ctx_close", err);
      });
    }

    setRnnoiseReady(false);
    setLevelDb(-100);
  }, []);

  const stopRecordingEarly = useCallback(() => {
    clearRecordTimer();
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") {
      try {
        rec.stop();
      } catch (err) {
        blackBox.logUiActionError("mic_test_recorder_stop_early", err);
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
        } catch (err) {
          blackBox.logUiActionError("mic_test_recorder_stop_all", err);
        }
      }
      recorderRef.current = null;
    }
    recordChunksRef.current = [];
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
        await audioEl.setSinkId(target).catch((err) => {
          blackBox.logUiActionError("mic_test_playback_set_sink", err);
        });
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
        blackBox.logUiActionError("mic_test_playback", err);
        setPlayingSample(false);
        onNotify?.("Нажмите «Повторить», чтобы прослушать запись", "info");
      }
    },
    [onNotify, stopPlayback]
  );

  // Обновляем RNNoise AI, байпас Студийного DSP и аудиовыход на лету
  useEffect(() => {
    rnnoiseRef.current?.setEnabled(audioSettings.noiseSuppression);
    const rawTrack = streamRef.current?.getAudioTracks()[0];
    if (rawTrack && typeof rawTrack.applyConstraints === "function") {
      // При активном RNNoise отключаем встроенный браузерный NS (избегаем двойного шумоподавления)
      const browserNs = rnnoiseRef.current
        ? false
        : audioSettings.noiseSuppression;
      void rawTrack.applyConstraints({ noiseSuppression: browserNs }).catch(() => {
        // Игнорируем ограничения драйвера
      });
    }
    applyMicTestDspRouting(audioSettings.noiseGateEnabled);
    const ctx = ctxRef.current;
    if (ctx && typeof ctx.setSinkId === "function") {
      const target =
        !audioSettings.outputDeviceId ||
        audioSettings.outputDeviceId === "default"
          ? ""
          : audioSettings.outputDeviceId;
      void ctx.setSinkId(target).catch((err) => {
        blackBox.logUiActionError("mic_test_live_set_sink", err);
      });
    }
  }, [
    applyMicTestDspRouting,
    audioSettings.noiseSuppression,
    audioSettings.noiseGateEnabled,
    audioSettings.outputDeviceId,
  ]);

  // Переключение «Слышать себя» во время 7-секундной записи
  useEffect(() => {
    const ctx = ctxRef.current;
    const gain = monitorGainRef.current;
    if (ctx && gain && ctx.state === "running") {
      gain.gain.setTargetAtTime(hearSelf && recording ? 1 : 0, ctx.currentTime, 0.015);
    }
  }, [hearSelf, recording]);

  // Полное освобождение микрофона, WASM и ObjectURL при закрытии / смене вкладки
  useEffect(() => {
    return () => {
      stopAll();
      revokeRecordedSample();
    };
  }, [stopAll, revokeRecordedSample]);

  const startAudioGraph = useCallback(async (): Promise<MediaStream> => {
    const s = settingsRef.current;
    const effectiveNs = s.noiseSuppression ?? true;
    let targetInputId: string | undefined =
      s.inputDeviceId && s.inputDeviceId !== "default"
        ? s.inputDeviceId
        : undefined;

    if (
      (targetInputId || s.inputDeviceMeta?.label) &&
      typeof navigator !== "undefined" &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.enumerateDevices === "function"
    ) {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const audioInputs = devices.filter((d) => d.kind === "audioinput");
        if (audioInputs.some((d) => d.deviceId.length > 0)) {
          const match = resolveAudioDeviceMatch(
            s.inputDeviceId,
            s.inputDeviceMeta,
            audioInputs
          );
          targetInputId = match.device ? match.device.deviceId : undefined;
        }
      } catch {
        // Используем targetInputId как есть
      }
    }

    const buildConstraints = (
      deviceId: string | undefined
    ): MediaTrackConstraints => ({
      echoCancellation: s.echoCancellation,
      noiseSuppression: effectiveNs,
      autoGainControl: s.autoGainControl,
      channelCount: 1,
      sampleRate: 48_000,
      ...(deviceId ? { deviceId: { ideal: deviceId } } : {}),
    });

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: buildConstraints(targetInputId),
        video: false,
      });
    } catch {
      // Фолбэк на микрофон по умолчанию с сохранением noiseSuppression и настроек пользователя
      stream = await navigator.mediaDevices.getUserMedia({
        audio: buildConstraints(undefined),
        video: false,
      });
    }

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
      await ctx.setSinkId(target).catch((err) => {
        blackBox.logUiActionError("mic_test_init_set_sink", err);
      });
    }

    const source = ctx.createMediaStreamSource(stream);

    const highPass = ctx.createBiquadFilter();
    highPass.type = "highpass";
    highPass.frequency.value = 80;
    highPass.Q.value = 0.707;

    const rnnoise = await createRnnoiseSuppressor(
      ctx,
      s.noiseSuppression,
      undefined,
      0
    );

    // Если RNNoise AudioWorklet успешно загружен — отключаем встроенный браузерный NS,
    // чтобы избежать двойного шумоподавления и металлических артефактов (Audit 4.1).
    const rawTrack = stream.getAudioTracks()[0];
    if (
      rnnoise &&
      effectiveNs &&
      rawTrack &&
      typeof rawTrack.applyConstraints === "function"
    ) {
      await rawTrack.applyConstraints({ noiseSuppression: false }).catch(() => {
        // Игнорируем ограничения драйвера
      });
    }

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.4;

    const gateGain = ctx.createGain();
    const initialFloor = s.noiseSuppression
      ? VOICE_DSP_CONFIG.noiseGateFloorWithRnnoise
      : VOICE_DSP_CONFIG.noiseGateFloorDirect;
    gateGain.gain.value = s.noiseGateEnabled ? initialFloor : 1;

    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -24;
    compressor.knee.value = 24;
    compressor.ratio.value = 2.5;
    compressor.attack.value = 0.005;
    compressor.release.value = 0.16;

    const processedDest = ctx.createMediaStreamDestination();

    const monitorGain = ctx.createGain();
    monitorGain.gain.value = hearSelfRef.current ? 1 : 0;
    monitorGain.connect(ctx.destination);

    ctxRef.current = ctx;
    streamRef.current = stream;
    sourceRef.current = source;
    highPassRef.current = highPass;
    rnnoiseRef.current = rnnoise;
    compressorRef.current = compressor;
    processedDestRef.current = processedDest;
    monitorGainRef.current = monitorGain;
    gateGainRef.current = gateGain;
    analyserRef.current = analyser;
    dspConnectedRef.current = null;

    applyMicTestDspRouting(s.noiseGateEnabled);

    setRnnoiseReady(Boolean(rnnoise));

    const samples = new Float32Array(analyser.fftSize);
    let gateOpen = !s.noiseGateEnabled;
    let gateHoldUntil = 0;
    let lastReportedDb = -100;

    // Обновляем шкалу и Noise Gate на ~16 FPS (60 мс) вместо 60–165 Гц rAF
    const tick = () => {
      if (!analyserRef.current || !ctxRef.current) return;
      analyserRef.current.getFloatTimeDomainData(samples);
      const rms = computeRms(samples);
      const db = rmsToDb(rms);
      const roundedDb = Math.round(db);
      if (roundedDb !== lastReportedDb) {
        lastReportedDb = roundedDb;
        setLevelDb(roundedDb);
      }

      const curSettings = settingsRef.current;
      const now = performance.now();
      if (curSettings.noiseGateEnabled && gateGainRef.current) {
        const baseThresh = curSettings.noiseGateThresholdDb;
        const threshold = gateOpen
          ? baseThresh - VOICE_DSP_CONFIG.noiseGateHysteresisDb
          : baseThresh;
        const floorGain = curSettings.noiseSuppression
          ? VOICE_DSP_CONFIG.noiseGateFloorWithRnnoise
          : VOICE_DSP_CONFIG.noiseGateFloorDirect;
        const holdMs = VOICE_DSP_CONFIG.noiseGateHoldMs;

        if (db >= threshold) {
          gateHoldUntil = now + holdMs;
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
            ctxRef.current.currentTime + VOICE_DSP_CONFIG.noiseGateReleaseSec
          );
        }
      }
    };

    tick();
    meterTimerRef.current = window.setInterval(tick, 60);
    return processedDest.stream;
  }, [applyMicTestDspRouting]);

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
    teardownGraph();

    try {
      const processedStream = await startAudioGraph();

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
        teardownGraph();
        setErrorText("Ошибка записи аудиофрагмента");
      };

      recorder.onstop = () => {
        clearRecordTimer();
        recorderRef.current = null;
        setRecording(false);
        setRecordSecondsLeft(0);
        teardownGraph();

        const chunks = recordChunksRef.current.splice(0);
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
      blackBox.logUiActionError("mic_test_start_recording", err);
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

  return (
    <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-3.5">
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-xs font-medium text-zinc-100">
            <Mic className="h-3.5 w-3.5 shrink-0 text-[#10b981]" />
            <span>Проверка микрофона (RNNoise AI + DSP)</span>
          </div>
          <p className="mt-0.5 text-[11px] text-zinc-500">
            Оцените реальный звук голоса после RNNoise AI и DSP через 7-сек
            запись в памяти.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void startSevenSecRecording()}
          className={`inline-flex min-h-[38px] shrink-0 items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition ${
            recording
              ? "border border-rose-500/50 bg-rose-500/20 text-rose-200 hover:bg-rose-500/30"
              : "bg-[#10b981] text-[#06150f] hover:bg-emerald-400"
          }`}
        >
          {recording ? (
            <>
              <span className="h-2 w-2 rounded-full bg-rose-400" />
              <span>Запись... {recordSecondsLeft} сек</span>
            </>
          ) : (
            <>
              <CircleDot className="h-3.5 w-3.5" />
              <span>Записать 7 сек</span>
            </>
          )}
        </button>
      </div>

      {/* Индикатор уровня сигнала */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2 text-[11px]">
          <span className="truncate text-zinc-400">
            {recording
              ? rnnoiseReady && audioSettings.noiseSuppression
                ? `Уровень сигнала (RNNoise AI активен · осталось ${recordSecondsLeft} сек)`
                : `Уровень сигнала (прямой тракт DSP · осталось ${recordSecondsLeft} сек)`
              : "Нажмите «Записать 7 сек», чтобы увидеть уровень и прослушать запись"}
          </span>
          <span className="shrink-0 font-mono text-zinc-300">
            {recording ? `${Math.round(levelDb)} dB` : "—"}
          </span>
        </div>
        <div className="h-2 w-full overflow-hidden rounded-full bg-white/[0.07]">
          <div
            className={`h-full w-full origin-left transition-transform duration-75 will-change-transform ${
              recording
                ? levelPercent > 82
                  ? "bg-amber-400"
                  : levelPercent > 12
                    ? "bg-[#10b981]"
                    : "bg-rose-400/80"
                : "bg-zinc-600"
            }`}
            style={{
              transform: `scaleX(${recording ? levelPercent / 100 : 0})`,
            }}
          />
        </div>
      </div>

      {/* Панель воспроизведения 7-секундной записи в памяти */}
      {recordedUrl && !recording && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#3b82f6]/25 bg-[#14171c] px-3 py-2">
          <div className="flex items-center gap-2 text-xs text-zinc-200">
            <Volume2
              className={`h-3.5 w-3.5 shrink-0 ${
                playingSample ? "text-[#10b981]" : "text-[#3b82f6]"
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
