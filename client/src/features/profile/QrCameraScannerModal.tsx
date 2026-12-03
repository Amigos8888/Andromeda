import { useEffect, useRef, useState } from "react";
import jsQR from "jsqr";
import { AlertCircle, Camera, Loader2, QrCode, X } from "lucide-react";
import { blackBox } from "../diagnostics/blackBox";

interface BarcodeDetectorLike {
  detect: (source: ImageBitmapSource) => Promise<Array<{ rawValue?: string }>>;
}

interface WindowWithBarcodeDetector extends Window {
  BarcodeDetector?: new (options?: {
    formats?: string[];
  }) => BarcodeDetectorLike;
}

interface QrCameraScannerModalProps {
  open: boolean;
  title: string;
  subtitle: string;
  onDetected: (rawText: string) => void;
  onClose: () => void;
}

const SCAN_INTERVAL_MS = 140;
const MAX_SCAN_EDGE = 480;

/**
 * Модальное окно сканера QR-кодов исключительно через камеру устройства (без галереи).
 * Использует аппаратный BarcodeDetector с мгновенным фолбэком на чистый jsQR.
 */
export function QrCameraScannerModal({
  open,
  title,
  subtitle,
  onDetected,
  onClose,
}: QrCameraScannerModalProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const onDetectedRef = useRef(onDetected);
  onDetectedRef.current = onDetected;

  const [starting, setStarting] = useState(true);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;

    let cancelled = false;
    let stream: MediaStream | null = null;
    let timerId: number | null = null;
    let busy = false;

    setStarting(true);
    setErrorText(null);

    const stopCamera = () => {
      if (timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
      }
      if (stream) {
        for (const track of stream.getTracks()) {
          track.stop();
        }
        stream = null;
      }
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
    };

    const startCamera = async () => {
      if (
        typeof navigator === "undefined" ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== "function"
      ) {
        setStarting(false);
        setErrorText("Камера недоступна в этом окружении");
        return;
      }

      try {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: {
              facingMode: { ideal: "environment" },
              width: { ideal: 1280 },
              height: { ideal: 720 },
            },
            audio: false,
          });
        } catch {
          stream = await navigator.mediaDevices.getUserMedia({
            video: true,
            audio: false,
          });
        }

        if (cancelled) {
          stopCamera();
          return;
        }

        const video = videoRef.current;
        if (!video) {
          stopCamera();
          return;
        }

        video.srcObject = stream;
        video.setAttribute("playsinline", "true");
        video.muted = true;
        await video.play().catch((err) => {
          if (!(err instanceof DOMException && err.name === "AbortError")) {
            blackBox.logUiActionError("qr_scanner_video_play", err);
          }
        });
        setStarting(false);

        let detector: BarcodeDetectorLike | null = null;
        try {
          const Ctor = (window as WindowWithBarcodeDetector).BarcodeDetector;
          if (typeof Ctor === "function") {
            detector = new Ctor({ formats: ["qr_code"] });
          }
        } catch {
          detector = null;
        }

        timerId = window.setInterval(() => {
          if (cancelled || busy) return;
          const v = videoRef.current;
          const canvas = canvasRef.current;
          if (
            !v ||
            !canvas ||
            v.readyState < 2 ||
            v.videoWidth === 0 ||
            v.videoHeight === 0
          ) {
            return;
          }

          busy = true;
          void (async () => {
            try {
              if (detector) {
                const found = await detector.detect(v);
                const value = found.find(
                  (item) => typeof item.rawValue === "string" && item.rawValue.trim()
                )?.rawValue;
                if (value && !cancelled) {
                  stopCamera();
                  onDetectedRef.current(value.trim());
                  return;
                }
              }

              const scale = Math.min(
                1,
                MAX_SCAN_EDGE / Math.max(v.videoWidth, v.videoHeight)
              );
              const w = Math.max(64, Math.round(v.videoWidth * scale));
              const h = Math.max(64, Math.round(v.videoHeight * scale));
              if (canvas.width !== w) canvas.width = w;
              if (canvas.height !== h) canvas.height = h;
              const ctx = canvas.getContext("2d", {
                willReadFrequently: true,
              });
              if (!ctx) return;
              ctx.drawImage(v, 0, 0, w, h);
              const imageData = ctx.getImageData(0, 0, w, h);
              const decoded = jsQR(imageData.data, w, h, {
                inversionAttempts: "attemptBoth",
              });
              if (decoded?.data && !cancelled) {
                stopCamera();
                onDetectedRef.current(decoded.data.trim());
              }
            } catch {
              // Пропускаем отдельный кадр
            } finally {
              busy = false;
            }
          })();
        }, SCAN_INTERVAL_MS);
      } catch (err) {
        if (cancelled) return;
        blackBox.logUiActionError("qr_scanner_camera_start", err);
        setStarting(false);
        const msg =
          err instanceof Error &&
          (err.name === "NotAllowedError" ||
            err.message.toLowerCase().includes("permission"))
            ? "Доступ к камере запрещён. Разрешите доступ к камере в настройках Android."
            : "Не удалось включить камеру для сканирования QR-кода";
        setErrorText(msg);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    void startCamera();

    return () => {
      cancelled = true;
      document.removeEventListener("keydown", onKeyDown);
      stopCamera();
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/90 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
    >
      <div className="flex w-full max-w-md flex-col overflow-hidden rounded-2xl border border-white/[0.1] bg-[#14171c] shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/[0.06] px-4 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#10b981]/15 text-[#10b981]">
              <Camera className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="truncate text-sm font-semibold text-zinc-100">
                {title}
              </h2>
              <p className="truncate text-[11px] text-zinc-400">{subtitle}</p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            title="Закрыть сканер"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 p-4">
          <div className="relative aspect-square w-full overflow-hidden rounded-2xl border border-white/[0.08] bg-black">
            <video
              ref={videoRef}
              playsInline
              muted
              autoPlay
              className="h-full w-full object-cover"
            />
            <canvas ref={canvasRef} className="hidden" />

            {/* Рамка наведения на QR-код */}
            {!errorText && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                <div className="relative h-56 w-56 rounded-2xl border-2 border-[#10b981]/85 shadow-[0_0_0_9999px_rgba(0,0,0,0.45)]">
                  <span className="absolute -left-0.5 -top-0.5 h-6 w-6 rounded-tl-xl border-l-4 border-t-4 border-[#10b981]" />
                  <span className="absolute -right-0.5 -top-0.5 h-6 w-6 rounded-tr-xl border-r-4 border-t-4 border-[#10b981]" />
                  <span className="absolute -bottom-0.5 -left-0.5 h-6 w-6 rounded-bl-xl border-b-4 border-l-4 border-[#10b981]" />
                  <span className="absolute -bottom-0.5 -right-0.5 h-6 w-6 rounded-br-xl border-b-4 border-r-4 border-[#10b981]" />
                </div>
              </div>
            )}

            {starting && !errorText && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/75 text-xs text-zinc-300">
                <Loader2 className="h-6 w-6 animate-spin text-[#10b981]" />
                <span>Запуск камеры...</span>
              </div>
            )}

            {errorText && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-[#0d0f12]/95 p-5 text-center">
                <AlertCircle className="h-7 w-7 text-red-400" />
                <p className="text-xs leading-relaxed text-red-200">
                  {errorText}
                </p>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 rounded-xl border border-white/[0.06] bg-[#0d0f12] px-3 py-2 text-[11px] text-zinc-400">
            <QrCode className="h-4 w-4 shrink-0 text-[#10b981]" />
            <span>
              Наведите заднюю камеру на QR-код — распознавание произойдёт
              автоматически.
            </span>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="flex min-h-[44px] w-full items-center justify-center rounded-xl border border-white/[0.08] bg-white/[0.04] text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08]"
          >
            Отмена
          </button>
        </div>
      </div>
    </div>
  );
}
