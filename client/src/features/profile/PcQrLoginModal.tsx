import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, QrCode, RefreshCw, ShieldCheck, Smartphone, X } from "lucide-react";
import { blackBox } from "../diagnostics/blackBox";
import {
  createEphemeralQrAuthSession,
  type EphemeralQrAuthSession,
} from "../nostr/qrAuthProtocol";
import { encodeQrMatrix } from "./qrCodeEncoder";

interface PcQrLoginModalProps {
  open: boolean;
  relays: string[];
  onAuthorized: (nsec: string) => Promise<void>;
  onClose: () => void;
}

const QR_TTL_SECONDS = 60;
const QUIET_ZONE = 4;

/**
 * Окно входа на ПК по одноразовому защищённому QR-коду (andromeda://auth?pk=...).
 * Ждёт зашифрованный ответ от авторизованного телефона и автоматически входит в аккаунт.
 */
export function PcQrLoginModal({
  open,
  relays,
  onAuthorized,
  onClose,
}: PcQrLoginModalProps) {
  const [qrUri, setQrUri] = useState("");
  const [secondsLeft, setSecondsLeft] = useState(QR_TTL_SECONDS);
  const [relayStatus, setRelayStatus] = useState({ connected: 0, total: relays.length });
  const [loggingIn, setLoggingIn] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const sessionRef = useRef<EphemeralQrAuthSession | null>(null);
  const onAuthorizedRef = useRef(onAuthorized);
  onAuthorizedRef.current = onAuthorized;
  const relaysRef = useRef(relays);
  relaysRef.current = relays;

  const startFreshSession = useCallback(() => {
    sessionRef.current?.dispose();
    sessionRef.current = null;
    setErrorText(null);
    setSecondsLeft(QR_TTL_SECONDS);

    const session = createEphemeralQrAuthSession(relaysRef.current, {
      onRelayCountChange: (connected, total) => {
        setRelayStatus({ connected, total });
      },
      onAuthorized: (nsec) => {
        setLoggingIn(true);
        void onAuthorizedRef.current(nsec).catch((err) => {
          blackBox.logUiActionError("pc_qr_login_authorize", err);
          setLoggingIn(false);
          setErrorText(
            err instanceof Error
              ? err.message
              : "Не удалось завершить вход по QR-коду"
          );
        });
      },
      onError: (msg) => setErrorText(msg),
    });

    sessionRef.current = session;
    setQrUri(session.qrUri);
  }, []);

  useEffect(() => {
    if (!open) {
      sessionRef.current?.dispose();
      sessionRef.current = null;
      setQrUri("");
      setLoggingIn(false);
      setErrorText(null);
      return;
    }

    startFreshSession();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !loggingIn) {
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);

    const timer = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          startFreshSession();
          return QR_TTL_SECONDS;
        }
        return prev - 1;
      });
    }, 1_000);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
      window.clearInterval(timer);
      sessionRef.current?.dispose();
      sessionRef.current = null;
    };
  }, [open, onClose, startFreshSession, loggingIn]);

  const qrSvg = useMemo(() => {
    if (!open || !qrUri) return null;
    try {
      const matrix = encodeQrMatrix(qrUri);
      const parts: string[] = [];
      for (let r = 0; r < matrix.size; r += 1) {
        for (let c = 0; c < matrix.size; c += 1) {
          if (matrix.modules[r]?.[c]) {
            parts.push(`M${c + QUIET_ZONE},${r + QUIET_ZONE}h1v1h-1z`);
          }
        }
      }
      return {
        viewBoxSize: matrix.size + QUIET_ZONE * 2,
        path: parts.join(""),
      };
    } catch (err) {
      blackBox.logUiActionError("pc_qr_login_encode", err);
      return null;
    }
  }, [open, qrUri]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[75] flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
    >
      <div className="w-full max-w-md overflow-hidden rounded-2xl border border-white/[0.1] bg-[#14171c] shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/[0.06] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-[#3b82f6]/15 text-[#3b82f6]">
              <QrCode className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">
                Вход на ПК по QR-коду
              </h2>
              <p className="text-[11px] text-zinc-400">
                Одноразовый защищённый код входа
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={loggingIn}
            onClick={onClose}
            className="rounded-lg p-1 text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100 disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-5">
          <div className="flex items-start gap-2.5 rounded-xl border border-white/[0.06] bg-[#0d0f12] px-3.5 py-2.5 text-[11px] leading-relaxed text-zinc-300">
            <Smartphone className="mt-0.5 h-4 w-4 shrink-0 text-[#10b981]" />
            <span>
              Откройте Andromeda на авторизованном телефоне →{" "}
              <span className="font-medium text-zinc-100">Профиль</span> →{" "}
              <span className="font-medium text-zinc-100">
                Подключить ПК (сканировать QR)
              </span>{" "}
              и наведите камеру на этот код.
            </span>
          </div>

          <div className="flex flex-col items-center justify-center">
            {loggingIn ? (
              <div className="flex h-56 w-56 flex-col items-center justify-center gap-3 rounded-2xl border border-[#10b981]/35 bg-[#0d0f12] text-center">
                <Loader2 className="h-7 w-7 animate-spin text-[#10b981]" />
                <span className="text-xs font-medium text-emerald-200">
                  Вход в аккаунт...
                </span>
              </div>
            ) : qrSvg ? (
              <div className="rounded-2xl bg-white p-4 shadow-xl ring-1 ring-white/20">
                <svg
                  viewBox={`0 0 ${qrSvg.viewBoxSize} ${qrSvg.viewBoxSize}`}
                  className="h-52 w-52"
                  shapeRendering="crispEdges"
                  aria-label="QR-код для входа на ПК"
                >
                  <rect
                    width={qrSvg.viewBoxSize}
                    height={qrSvg.viewBoxSize}
                    fill="#ffffff"
                  />
                  <path d={qrSvg.path} fill="#090b0f" />
                </svg>
              </div>
            ) : (
              <div className="flex h-56 w-56 items-center justify-center rounded-2xl border border-white/[0.08] bg-[#0d0f12] text-xs text-zinc-400">
                Генерация QR-кода...
              </div>
            )}
          </div>

          <div className="flex items-center justify-between rounded-xl border border-white/[0.06] bg-[#0d0f12] px-3.5 py-2 text-[11px]">
            <span className="flex items-center gap-2 text-zinc-400">
              <span
                className={`h-2 w-2 rounded-full ${
                  relayStatus.connected > 0
                    ? "bg-[#10b981]"
                    : "animate-pulse bg-amber-400"
                }`}
              />
              {relayStatus.connected > 0
                ? `Ожидание сканирования (${relayStatus.connected}/${relayStatus.total})`
                : "Подключение к сети..."}
            </span>
            <span className="font-mono font-semibold text-zinc-200">
              {secondsLeft} сек
            </span>
          </div>

          {errorText && (
            <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-[11px] text-red-300">
              {errorText}
            </div>
          )}

          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              disabled={loggingIn}
              onClick={startFreshSession}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-3.5 py-2 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08] disabled:opacity-40"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Обновить QR
            </button>

            <div className="flex items-center gap-1.5 text-[10px] text-zinc-500">
              <ShieldCheck className="h-3.5 w-3.5 text-[#10b981]" />
              <span>Сквозное шифрование</span>
            </div>

            <button
              type="button"
              disabled={loggingIn}
              onClick={onClose}
              className="rounded-xl border border-white/[0.08] bg-white/[0.04] px-3.5 py-2 text-xs font-medium text-zinc-300 transition hover:bg-white/[0.08] disabled:opacity-40"
            >
              Закрыть
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
