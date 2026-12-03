import { useState, type FormEvent } from "react";
import {
  ArrowRight,
  ClipboardPaste,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  QrCode,
  ShieldCheck,
  UserPlus,
} from "lucide-react";
import { blackBox } from "../features/diagnostics/blackBox";
import {
  isAndroidPlatform,
  useIsMobileViewport,
} from "../features/mobile/platform";
import { parsePcAuthQrUri } from "../features/nostr/qrAuthProtocol";
import { PcQrLoginModal } from "../features/profile/PcQrLoginModal";
import { QrCameraScannerModal } from "../features/profile/QrCameraScannerModal";
import { readClipboardText } from "../services/clipboardService";
import { useAppStore } from "../store/useAppStore";
import { AVATAR_PALETTE, getInitials } from "../utils/identity";

type AuthMode = "create" | "login";

export function OnboardingModal() {
  const completeOnboarding = useAppStore((s) => s.completeOnboarding);
  const loginWithSecretKey = useAppStore((s) => s.loginWithSecretKey);
  const networkSettings = useAppStore((s) => s.networkSettings);
  const pushToast = useAppStore((s) => s.pushToast);
  const isAndroid = isAndroidPlatform();
  const isMobileViewport = useIsMobileViewport();
  const useMobileCameraLogin = isAndroid || isMobileViewport;

  const [mode, setMode] = useState<AuthMode>("create");
  const [nickname, setNickname] = useState("");
  const [avatarColor, setAvatarColor] = useState<string>(AVATAR_PALETTE[0]);

  const [secretKeyInput, setSecretKeyInput] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loggingIn, setLoggingIn] = useState(false);
  const [cameraScannerOpen, setCameraScannerOpen] = useState(false);
  const [pcQrModalOpen, setPcQrModalOpen] = useState(false);

  const handleCreateSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (nickname.trim().length < 2) return;
    completeOnboarding(nickname, avatarColor);
  };

  const handleLoginSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setLoginError(null);
    setLoggingIn(true);
    try {
      await loginWithSecretKey(secretKeyInput);
    } catch (err) {
      blackBox.logUiActionError("onboarding_login_with_key", err);
      setLoginError(
        err instanceof Error
          ? err.message
          : "Не удалось войти по указанному ключу"
      );
    } finally {
      setLoggingIn(false);
    }
  };

  const handlePasteKey = async () => {
    setLoginError(null);
    const res = await readClipboardText("onboarding_paste_nsec");
    if (res.kind === "text") {
      const cleaned = res.text.trim();
      if (!cleaned) {
        pushToast("Буфер обмена пуст", "info");
        return;
      }
      setSecretKeyInput(cleaned);
      pushToast("Ключ вставлен из буфера обмена", "success");
      return;
    }
    if (res.kind === "empty") {
      pushToast("Буфер обмена пуст", "info");
      return;
    }
    setLoginError(
      "Нет доступа к буферу обмена — вставьте ключ вручную в поле выше"
    );
  };

  const handleScannedAccountQr = async (rawText: string) => {
    setCameraScannerOpen(false);
    setLoginError(null);
    if (parsePcAuthQrUri(rawText)) {
      setLoginError(
        "Этот QR-код предназначен для подключения ПК из уже авторизованного телефона. Для входа на телефон отсканируйте QR ключа аккаунта («Показать QR»)."
      );
      return;
    }
    setLoggingIn(true);
    try {
      await loginWithSecretKey(rawText);
    } catch (err) {
      blackBox.logUiActionError("onboarding_login_qr_camera", err);
      setLoginError(
        err instanceof Error
          ? err.message
          : "В отсканированном QR-коде не найден корректный ключ аккаунта"
      );
    } finally {
      setLoggingIn(false);
    }
  };

  return (
    <div className="safe-area-top safe-area-bottom flex flex-1 items-center justify-center overflow-y-auto bg-[#0d0f12] p-4 md:p-6">
      <div className="w-full max-w-md rounded-2xl border border-white/[0.06] bg-[#14171c] p-5 shadow-2xl sm:p-7">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#10b981] to-[#3b82f6] text-base font-bold text-white shadow-sm">
            Λ
          </div>
          <div>
            <h1 className="text-base font-semibold text-zinc-100">
              Добро пожаловать в Andromeda
            </h1>
            <p className="text-xs text-zinc-400">
              Создайте новый профиль или войдите по секретному ключу Nostr
            </p>
          </div>
        </div>

        {/* Переключатель режимов: Создать профиль / Войти по ключу */}
        <div className="mt-5 grid grid-cols-2 gap-1.5 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-1">
          <button
            type="button"
            onClick={() => {
              setMode("create");
              setLoginError(null);
            }}
            className={`inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-medium transition ${
              mode === "create"
                ? "bg-[#3b82f6] text-white shadow"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <UserPlus className="h-3.5 w-3.5" />
            Создать новый аккаунт
          </button>
          <button
            type="button"
            onClick={() => {
              setMode("login");
              setLoginError(null);
            }}
            className={`inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-medium transition ${
              mode === "login"
                ? "bg-[#3b82f6] text-white shadow"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <KeyRound className="h-3.5 w-3.5" />
            Войти по ключу
          </button>
        </div>

        {mode === "create" ? (
          <form onSubmit={handleCreateSubmit} className="mt-5 space-y-5">
            <div className="flex items-center gap-4">
              <div
                className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full text-lg font-semibold text-white transition"
                style={{ backgroundColor: avatarColor }}
              >
                {getInitials(nickname || "AN")}
              </div>

              <div className="flex flex-wrap gap-2">
                {AVATAR_PALETTE.map((color) => (
                  <button
                    key={color}
                    type="button"
                    onClick={() => setAvatarColor(color)}
                    className={`h-6 w-6 rounded-full transition ${
                      avatarColor === color
                        ? "scale-110 ring-2 ring-white ring-offset-2 ring-offset-[#14171c]"
                        : "opacity-75 hover:opacity-100"
                    }`}
                    style={{ backgroundColor: color }}
                  />
                ))}
              </div>
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium text-zinc-300">
                Ваш никнейм
              </label>
              <input
                type="text"
                required
                minLength={2}
                maxLength={24}
                autoFocus
                value={nickname}
                onChange={(e) => setNickname(e.target.value)}
                placeholder=""
                className="w-full rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3.5 py-2.5 text-sm text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-[#3b82f6]"
              />
            </div>

            <div className="flex items-center gap-2 rounded-xl border border-white/[0.05] bg-[#0d0f12]/70 px-3 py-2 text-[11px] text-zinc-400">
              <ShieldCheck className="h-4 w-4 shrink-0 text-[#10b981]" />
              <span>
                Автоматическая генерация новой пары ключей Nostr (secp256k1 /
                NIP-44)
              </span>
            </div>

            <button
              type="submit"
              disabled={nickname.trim().length < 2}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#3b82f6] py-2.5 text-sm font-medium text-white transition hover:bg-blue-500 disabled:opacity-40"
            >
              <span>Создать профиль и войти</span>
              <ArrowRight className="h-4 w-4" />
            </button>
          </form>
        ) : (
          <form
            onSubmit={(e) => void handleLoginSubmit(e)}
            className="mt-5 space-y-4"
          >
            <div>
              <label className="mb-1.5 block text-xs font-medium text-zinc-300">
                Секретный ключ восстановления (nsec1... или 64-символьный hex)
              </label>
              <div className="relative">
                <input
                  type={showKey ? "text" : "password"}
                  required
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  value={secretKeyInput}
                  onChange={(e) => {
                    setSecretKeyInput(e.target.value);
                    if (loginError) setLoginError(null);
                  }}
                  placeholder="nsec1..."
                  className="w-full rounded-xl border border-white/[0.08] bg-[#0d0f12] py-2.5 pl-3.5 pr-10 font-mono text-xs text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-[#3b82f6]"
                />
                <button
                  type="button"
                  onClick={() => setShowKey((v) => !v)}
                  title={showKey ? "Скрыть ключ" : "Показать ключ"}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-200"
                >
                  {showKey ? (
                    <EyeOff className="h-4 w-4" />
                  ) : (
                    <Eye className="h-4 w-4" />
                  )}
                </button>
              </div>
              <button
                type="button"
                onClick={() => void handlePasteKey()}
                className="mt-2 flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.04] px-3 py-2 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08] md:min-h-0"
              >
                <ClipboardPaste className="h-3.5 w-3.5 text-[#3b82f6]" />
                <span>Вставить ключ из буфера обмена</span>
              </button>
              {loginError && (
                <p className="mt-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-[11px] text-red-300">
                  {loginError}
                </p>
              )}
            </div>

            <div className="flex items-start gap-2 rounded-xl border border-white/[0.05] bg-[#0d0f12]/70 px-3 py-2.5 text-[11px] leading-relaxed text-zinc-400">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#10b981]" />
              <span>
                Ключ хранится только на вашем ПК. После входа Andromeda
                автоматически подтянет имя, живую GIF/фото аватарку и контакты с
                релеев Nostr.
              </span>
            </div>

            <button
              type="submit"
              disabled={loggingIn || secretKeyInput.trim().length < 10}
              className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-[#10b981] py-2.5 text-sm font-semibold text-[#06150f] transition hover:bg-emerald-400 disabled:opacity-40"
            >
              {loggingIn ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Проверка ключа...</span>
                </>
              ) : (
                <>
                  <KeyRound className="h-4 w-4" />
                  <span>Войти по ключу</span>
                </>
              )}
            </button>

            <button
              type="button"
              disabled={loggingIn}
              onClick={() => {
                setLoginError(null);
                if (useMobileCameraLogin) {
                  setCameraScannerOpen(true);
                } else {
                  setPcQrModalOpen(true);
                }
              }}
              className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-[#3b82f6]/40 bg-[#3b82f6]/15 py-2.5 text-sm font-semibold text-blue-200 transition hover:bg-[#3b82f6]/25 disabled:opacity-40"
            >
              <QrCode className="h-4 w-4 text-[#3b82f6]" />
              <span>Войти по QR-коду</span>
            </button>
          </form>
        )}
      </div>

      <QrCameraScannerModal
        open={cameraScannerOpen}
        title="Войти по QR-коду"
        subtitle="Отсканируйте QR-код ключа аккаунта с другого устройства"
        onDetected={(raw) => void handleScannedAccountQr(raw)}
        onClose={() => setCameraScannerOpen(false)}
      />

      <PcQrLoginModal
        open={pcQrModalOpen}
        relays={networkSettings.relays}
        onAuthorized={async (nsec) => {
          await loginWithSecretKey(nsec);
          setPcQrModalOpen(false);
        }}
        onClose={() => setPcQrModalOpen(false)}
      />
    </div>
  );
}
