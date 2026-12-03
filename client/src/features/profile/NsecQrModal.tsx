import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  QrCode,
  ShieldAlert,
  X,
} from "lucide-react";
import { writeClipboardText } from "../../services/clipboardService";
import { encodeNpub } from "../../utils/identity";
import { blackBox } from "../diagnostics/blackBox";
import { encodeQrMatrix } from "./qrCodeEncoder";

interface NsecQrModalProps {
  open: boolean;
  nsec: string;
  npubHex: string;
  userId: string;
  onClose: () => void;
  onCopySuccess?: (label?: string) => void;
}

type KeyQrMode = "npub" | "nsec";

const NSEC_AUTO_HIDE_SECONDS = 60;
const QUIET_ZONE = 4;

function buildQrSvgData(value: string): {
  viewBoxSize: number;
  path: string;
} | null {
  if (!value) return null;
  try {
    const matrix = encodeQrMatrix(value);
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
    blackBox.logUiActionError("key_qr_modal_encode", err);
    return null;
  }
}

/**
 * Генератор QR-кодов ключей профиля Andromeda для быстрого отображения и переноса:
 * - Публичный ключ `npub` доступен сразу для обмена идентификатором.
 * - Приватный ключ `nsec` строго скрыт и открывается только после явного подтверждения
 *   пользователем с автоматическим скрытием через 60 секунд.
 */
export function NsecQrModal({
  open,
  nsec,
  npubHex,
  userId,
  onClose,
  onCopySuccess,
}: NsecQrModalProps) {
  const [mode, setMode] = useState<KeyQrMode>("npub");
  const [nsecConfirmed, setNsecConfirmed] = useState(false);
  const [nsecRevealed, setNsecRevealed] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(NSEC_AUTO_HIDE_SECONDS);
  const [copiedKey, setCopiedKey] = useState<KeyQrMode | null>(null);

  const npub = useMemo(() => encodeNpub(npubHex), [npubHex]);

  // Сбрасываем приватное состояние при каждом открытии или закрытии модалки
  useEffect(() => {
    if (!open) {
      setMode("npub");
      setNsecConfirmed(false);
      setNsecRevealed(false);
      setSecondsLeft(NSEC_AUTO_HIDE_SECONDS);
      setCopiedKey(null);
      return;
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose]);

  // Таймер автоскрытия приватного ключа nsec
  useEffect(() => {
    if (!open || mode !== "nsec" || !nsecRevealed) return;
    setSecondsLeft(NSEC_AUTO_HIDE_SECONDS);

    const timer = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          window.clearInterval(timer);
          setNsecRevealed(false);
          setNsecConfirmed(false);
          return 0;
        }
        return prev - 1;
      });
    }, 1_000);

    return () => {
      window.clearInterval(timer);
    };
  }, [open, mode, nsecRevealed]);

  const npubQr = useMemo(
    () => (open ? buildQrSvgData(npub) : null),
    [open, npub]
  );

  const nsecQr = useMemo(
    () => (open && mode === "nsec" && nsecRevealed ? buildQrSvgData(nsec) : null),
    [open, mode, nsecRevealed, nsec]
  );

  if (!open) return null;

  const handleSwitchMode = (nextMode: KeyQrMode) => {
    setMode(nextMode);
    setCopiedKey(null);
    if (nextMode === "npub") {
      setNsecRevealed(false);
      setNsecConfirmed(false);
    }
  };

  const handleCopy = async (target: KeyQrMode) => {
    const value = target === "npub" ? npub : nsec;
    const label =
      target === "npub"
        ? "Публичный ключ npub скопирован"
        : "Приватный ключ nsec скопирован";
    const res = await writeClipboardText(value, `key_qr_copy_${target}`);
    if (res.ok) {
      setCopiedKey(target);
      onCopySuccess?.(label);
      window.setTimeout(() => setCopiedKey(null), 2_000);
    }
  };

  const isNsecMode = mode === "nsec";
  const maskedNpub =
    npub.length > 26 ? `${npub.slice(0, 14)}…${npub.slice(-10)}` : npub;

  return (
    <div
      data-testid="key-qr-modal"
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="key-qr-title"
    >
      <div
        className={`w-full max-w-md overflow-hidden rounded-2xl border bg-[#14171c] shadow-2xl ${
          isNsecMode ? "border-amber-500/35" : "border-white/[0.1]"
        }`}
      >
        {/* Шапка */}
        <div className="flex items-center justify-between border-b border-white/[0.06] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div
              className={`flex h-8 w-8 items-center justify-center rounded-xl ${
                isNsecMode
                  ? "bg-amber-500/15 text-amber-400"
                  : "bg-[#3b82f6]/15 text-[#60a5fa]"
              }`}
            >
              <QrCode className="h-4 w-4" />
            </div>
            <div>
              <h2
                id="key-qr-title"
                className="text-sm font-semibold text-zinc-100"
              >
                QR-код ключей профиля
              </h2>
              <p className="font-mono text-[11px] text-zinc-400">{userId}</p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            title="Закрыть окно QR-кода"
            className="rounded-lg p-1 text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Переключатель режима: Публичный npub / Приватный nsec */}
        <div className="border-b border-white/[0.06] bg-[#0d0f12]/60 px-5 py-2.5">
          <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-black/30 p-1">
            <button
              type="button"
              data-testid="qr-tab-npub"
              onClick={() => handleSwitchMode("npub")}
              className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                mode === "npub"
                  ? "bg-[#3b82f6] text-white shadow-sm"
                  : "text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200"
              }`}
            >
              <KeyRound className="h-3.5 w-3.5" />
              Публичный (npub)
            </button>
            <button
              type="button"
              data-testid="qr-tab-nsec"
              onClick={() => handleSwitchMode("nsec")}
              className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                mode === "nsec"
                  ? "bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40"
                  : "text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200"
              }`}
            >
              <Lock className="h-3.5 w-3.5" />
              Приватный (nsec)
            </button>
          </div>
        </div>

        <div className="space-y-4 p-5">
          {mode === "npub" ? (
            <>
              <div className="rounded-xl border border-blue-500/20 bg-blue-500/5 px-3.5 py-2.5 text-xs leading-relaxed text-zinc-300">
                Публичный ключ <span className="font-mono text-blue-300">npub</span>{" "}
                безопасен для передачи — по нему друзья могут найти и добавить
                ваш профиль Andromeda.
              </div>

              <div className="flex flex-col items-center justify-center">
                {npubQr ? (
                  <div className="rounded-2xl bg-white p-4 shadow-xl ring-1 ring-white/20">
                    <svg
                      data-testid="qr-npub-svg"
                      viewBox={`0 0 ${npubQr.viewBoxSize} ${npubQr.viewBoxSize}`}
                      className="h-52 w-52"
                      shapeRendering="crispEdges"
                      aria-label="QR-код публичного ключа npub"
                    >
                      <rect
                        width={npubQr.viewBoxSize}
                        height={npubQr.viewBoxSize}
                        fill="#ffffff"
                      />
                      <path d={npubQr.path} fill="#090b0e" />
                    </svg>
                  </div>
                ) : (
                  <div className="flex h-52 w-52 items-center justify-center rounded-2xl border border-white/10 bg-[#0d0f12] p-4 text-center text-xs text-zinc-400">
                    Не удалось сформировать QR-код
                  </div>
                )}

                <div className="mt-3 rounded-lg border border-white/[0.06] bg-[#0d0f12] px-3 py-1.5 font-mono text-[11px] text-zinc-300">
                  {maskedNpub}
                </div>
              </div>
            </>
          ) : !nsecRevealed ? (
            <>
              <div className="flex items-start gap-2.5 rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-3 text-xs leading-relaxed text-red-200">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                <div>
                  <div className="font-semibold text-red-300">
                    Защита от случайного засвета приватного ключа
                  </div>
                  <p className="mt-1 text-[11px] text-red-200/85">
                    Внутри QR-кода находится ваш секретный ключ{" "}
                    <span className="font-mono font-semibold text-red-100">
                      nsec
                    </span>
                    . Любой, кто увидит экран, сделает скриншот или запишет
                    трансляцию, получит полный доступ к вашему аккаунту.
                  </p>
                </div>
              </div>

              <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-amber-500/30 bg-[#0d0f12] px-5 py-7 text-center">
                <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-500/10 text-amber-400">
                  <EyeOff className="h-6 w-6" />
                </div>
                <p className="text-xs font-medium text-zinc-200">
                  Приватный QR-код скрыт
                </p>
                <p className="mt-1 text-[11px] text-zinc-500">
                  Убедитесь, что демонстрация экрана выключена и поблизости нет
                  посторонних.
                </p>

                <label className="mt-4 flex cursor-pointer items-start gap-2 rounded-xl border border-white/[0.08] bg-white/[0.02] px-3 py-2.5 text-left text-[11px] text-zinc-300">
                  <input
                    type="checkbox"
                    data-testid="qr-nsec-confirm-checkbox"
                    checked={nsecConfirmed}
                    onChange={(e) => setNsecConfirmed(e.target.checked)}
                    className="mt-0.5 h-3.5 w-3.5 rounded accent-amber-500"
                  />
                  <span>
                    Я подтверждаю, что экран никто не видит, и хочу показать
                    приватный ключ <span className="font-mono">nsec</span>
                  </span>
                </label>

                <button
                  type="button"
                  data-testid="qr-nsec-reveal-btn"
                  disabled={!nsecConfirmed}
                  onClick={() => setNsecRevealed(true)}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-amber-500/20 px-4 py-2 text-xs font-semibold text-amber-200 ring-1 ring-amber-500/40 transition hover:bg-amber-500/30 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Eye className="h-3.5 w-3.5" />
                  Показать приватный QR-код
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="flex items-start gap-2.5 rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-red-200">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                <div>
                  <div className="font-semibold text-red-300">
                    Приватный ключ nsec открыт!
                  </div>
                  <p className="mt-0.5 text-[11px] text-red-200/85">
                    Используйте только для резервного переноса профиля на ваш
                    другой ПК. Никому не отправляйте этот код.
                  </p>
                </div>
              </div>

              <div className="flex flex-col items-center justify-center">
                {nsecQr ? (
                  <div className="rounded-2xl bg-white p-4 shadow-xl ring-1 ring-white/20">
                    <svg
                      data-testid="qr-nsec-svg"
                      viewBox={`0 0 ${nsecQr.viewBoxSize} ${nsecQr.viewBoxSize}`}
                      className="h-52 w-52"
                      shapeRendering="crispEdges"
                      aria-label="QR-код приватного ключа nsec"
                    >
                      <rect
                        width={nsecQr.viewBoxSize}
                        height={nsecQr.viewBoxSize}
                        fill="#ffffff"
                      />
                      <path d={nsecQr.path} fill="#090b0e" />
                    </svg>
                  </div>
                ) : (
                  <div className="flex h-52 w-52 items-center justify-center rounded-2xl border border-white/10 bg-[#0d0f12] p-4 text-center text-xs text-zinc-400">
                    Не удалось сформировать QR-код для ключа
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setNsecRevealed(false);
                    setNsecConfirmed(false);
                  }}
                  className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.03] px-3 py-1 text-[11px] text-zinc-300 transition hover:bg-white/[0.07]"
                >
                  <EyeOff className="h-3 w-3" />
                  Скрыть приватный QR
                </button>
              </div>

              <div className="flex items-center justify-between rounded-xl border border-white/[0.06] bg-[#0d0f12] px-3.5 py-2 text-[11px] text-zinc-400">
                <span className="flex items-center gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-400" />
                  Автоскрытие приватного ключа
                </span>
                <span className="font-mono font-semibold text-amber-300">
                  {secondsLeft} с
                </span>
              </div>
            </>
          )}
        </div>

        {/* Нижняя панель */}
        <div className="flex items-center justify-between gap-2 border-t border-white/[0.06] bg-[#0d0f12]/70 px-5 py-3.5">
          {mode === "npub" ? (
            <button
              type="button"
              data-testid="qr-copy-npub-btn"
              onClick={() => void handleCopy("npub")}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-3.5 py-2 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08]"
            >
              {copiedKey === "npub" ? (
                <>
                  <Check className="h-3.5 w-3.5 text-[#10b981]" />
                  npub скопирован
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  Скопировать npub
                </>
              )}
            </button>
          ) : (
            <button
              type="button"
              data-testid="qr-copy-nsec-btn"
              disabled={!nsecRevealed}
              onClick={() => void handleCopy("nsec")}
              className="inline-flex items-center gap-1.5 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3.5 py-2 text-xs font-medium text-amber-200 transition hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {copiedKey === "nsec" ? (
                <>
                  <Check className="h-3.5 w-3.5 text-[#10b981]" />
                  nsec скопирован
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  Скопировать nsec
                </>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={onClose}
            className="rounded-xl bg-[#3b82f6] px-4 py-2 text-xs font-semibold text-white transition hover:bg-blue-500"
          >
            Закрыть
          </button>
        </div>
      </div>
    </div>
  );
}
