import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, Copy, QrCode, ShieldAlert, X } from "lucide-react";
import { writeClipboardText } from "../../services/clipboardService";
import { blackBox } from "../diagnostics/blackBox";
import { encodeQrMatrix } from "./qrCodeEncoder";

interface NsecQrModalProps {
  open: boolean;
  nsec: string;
  userId: string;
  onClose: () => void;
  onCopySuccess?: () => void;
}

const AUTO_HIDE_SECONDS = 60;
const QUIET_ZONE = 4;

/**
 * Безопасное модальное окно с QR-кодом секретного ключа nsec для быстрого входа
 * с мобильной версии Andromeda на Android.
 * Открывается только по явному нажатию «Показать QR» и автоматически скрывается через 60 сек.
 */
export function NsecQrModal({
  open,
  nsec,
  userId,
  onClose,
  onCopySuccess,
}: NsecQrModalProps) {
  const [secondsLeft, setSecondsLeft] = useState(AUTO_HIDE_SECONDS);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSecondsLeft(AUTO_HIDE_SECONDS);
    setCopied(false);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);

    const timer = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          window.clearInterval(timer);
          onClose();
          return 0;
        }
        return prev - 1;
      });
    }, 1_000);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
      window.clearInterval(timer);
    };
  }, [open, onClose]);

  const qrData = useMemo(() => {
    if (!open || !nsec) return null;
    try {
      const matrix = encodeQrMatrix(nsec);
      const pathParts: string[] = [];
      for (let r = 0; r < matrix.size; r += 1) {
        for (let c = 0; c < matrix.size; c += 1) {
          if (matrix.modules[r]?.[c]) {
            pathParts.push(`M${c + QUIET_ZONE},${r + QUIET_ZONE}h1v1h-1z`);
          }
        }
      }
      return {
        viewBoxSize: matrix.size + QUIET_ZONE * 2,
        path: pathParts.join(""),
      };
    } catch (err) {
      blackBox.logUiActionError("nsec_qr_modal_encode", err);
      return null;
    }
  }, [open, nsec]);

  if (!open) return null;

  const handleCopy = async () => {
    const res = await writeClipboardText(nsec, "nsec_qr_modal_copy_nsec");
    if (res.ok) {
      setCopied(true);
      onCopySuccess?.();
      window.setTimeout(() => setCopied(false), 2_000);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="nsec-qr-title"
    >
      <div className="w-full max-w-md overflow-hidden rounded-2xl border border-amber-500/35 bg-[#14171c] shadow-2xl">
        {/* Шапка */}
        <div className="flex items-center justify-between border-b border-white/[0.06] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-amber-500/15 text-amber-400">
              <QrCode className="h-4 w-4" />
            </div>
            <div>
              <h2
                id="nsec-qr-title"
                className="text-sm font-semibold text-zinc-100"
              >
                Вход с телефона по QR-коду
              </h2>
              <p className="font-mono text-[11px] text-zinc-400">{userId}</p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            title="Скрыть QR-код"
            className="rounded-lg p-1 text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-5">
          {/* Предупреждение безопасности */}
          <div className="flex items-start gap-2.5 rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-3 text-xs leading-relaxed text-red-200">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
            <div>
              <div className="font-semibold text-red-300">
                Никому не пересылайте и не показывайте этот QR-код!
              </div>
              <p className="mt-0.5 text-[11px] text-red-200/85">
                Внутри зашифрован ваш секретный ключ{" "}
                <span className="font-mono font-semibold text-red-100">nsec</span>.
                Любой, кто сделает скриншот или отсканирует его, получит полный
                доступ к вашему аккаунту Andromeda.
              </p>
            </div>
          </div>

          {/* QR-код */}
          <div className="flex flex-col items-center justify-center">
            {qrData ? (
              <div className="rounded-2xl bg-white p-4 shadow-xl ring-1 ring-white/20">
                <svg
                  viewBox={`0 0 ${qrData.viewBoxSize} ${qrData.viewBoxSize}`}
                  className="h-52 w-52"
                  shapeRendering="crispEdges"
                  aria-label="QR-код секретного ключа nsec"
                >
                  <rect
                    width={qrData.viewBoxSize}
                    height={qrData.viewBoxSize}
                    fill="#ffffff"
                  />
                  <path d={qrData.path} fill="#090b0e" />
                </svg>
              </div>
            ) : (
              <div className="flex h-52 w-52 items-center justify-center rounded-2xl border border-white/10 bg-[#0d0f12] p-4 text-center text-xs text-zinc-400">
                Не удалось сформировать QR-код для ключа
              </div>
            )}

            <p className="mt-3 text-center text-[11px] leading-relaxed text-zinc-400">
              Отсканируйте камерой телефона, скопируйте{" "}
              <span className="font-mono text-zinc-200">nsec1...</span> и
              нажмите <strong className="text-zinc-200">«Вставить ключ из буфера обмена»</strong>{" "}
              на экране входа в мобильной Andromeda.
            </p>
          </div>

          <div className="flex items-center justify-between rounded-xl border border-white/[0.06] bg-[#0d0f12] px-3.5 py-2 text-[11px] text-zinc-400">
            <span className="flex items-center gap-1.5">
              <AlertTriangle className="h-3.5 w-3.5 text-amber-400" />
              Автоскрытие для безопасности
            </span>
            <span className="font-mono font-semibold text-amber-300">
              {secondsLeft} с
            </span>
          </div>
        </div>

        {/* Нижняя панель */}
        <div className="flex items-center justify-between gap-2 border-t border-white/[0.06] bg-[#0d0f12]/70 px-5 py-3.5">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-3.5 py-2 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08]"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-[#10b981]" />
                Ключ скопирован
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                Скопировать nsec
              </>
            )}
          </button>

          <button
            type="button"
            onClick={onClose}
            className="rounded-xl bg-[#3b82f6] px-4 py-2 text-xs font-semibold text-white transition hover:bg-blue-500"
          >
            Скрыть и закрыть
          </button>
        </div>
      </div>
    </div>
  );
}
