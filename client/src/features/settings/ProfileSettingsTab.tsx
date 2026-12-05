import { useEffect, useRef, useState, type ChangeEvent } from "react";
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  LogOut,
  Sparkles,
  Trash2,
  Upload,
} from "lucide-react";
import { UserAvatar } from "../../components/UserAvatar";
import { writeClipboardText } from "../../services/clipboardService";
import { useAppStore } from "../../store/useAppStore";
import {
  processAvatarFile,
  uploadAvatarWithFallback,
} from "../../utils/avatar";
import { AVATAR_PALETTE, encodeNsec } from "../../utils/identity";
import { blackBox } from "../diagnostics/blackBox";
import { CreatorBadge } from "../profile/CreatorBadge";

export function ProfileSettingsTab() {
  const profile = useAppStore((s) => s.profile);
  const updateProfile = useAppStore((s) => s.updateProfile);
  const setProfileAvatar = useAppStore((s) => s.setProfileAvatar);
  const setLogoutConfirmOpen = useAppStore((s) => s.setLogoutConfirmOpen);
  const pushToast = useAppStore((s) => s.pushToast);

  const [nickname, setNickname] = useState(profile?.nickname ?? "");
  const [aboutText, setAboutText] = useState(profile?.about ?? "");
  const [avatarColor, setAvatarColor] = useState(
    profile?.avatarColor ?? "#3b82f6"
  );
  const [copiedId, setCopiedId] = useState(false);
  const [showRecoveryKey, setShowRecoveryKey] = useState(false);
  const [copiedRecoveryKey, setCopiedRecoveryKey] = useState(false);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setNickname(profile?.nickname ?? "");
    setAboutText(profile?.about ?? "");
    setAvatarColor(profile?.avatarColor ?? "#3b82f6");
  }, [profile?.userId, profile?.nickname, profile?.about, profile?.avatarColor]);

  if (!profile) return null;

  const handleSaveProfile = () => {
    if (nickname.trim().length < 2) {
      pushToast("Никнейм должен содержать минимум 2 символа", "error");
      return;
    }
    updateProfile(nickname, avatarColor, undefined, undefined, aboutText);
    pushToast("Профиль обновлен", "success");
  };

  const handleAvatarFileSelected = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    setUploadingAvatar(true);
    try {
      const processed = await processAvatarFile(file);
      const { url, hosted, provider, isAnimated } =
        await uploadAvatarWithFallback(processed, profile.nostrSecretKeyHex);
      setProfileAvatar(url, {
        dataUrl: processed.dataUrl,
        mimeType: processed.mimeType,
      });
      const kb = Math.max(1, Math.round(processed.sizeBytes / 1024));
      pushToast(
        isAnimated
          ? hosted
            ? `Живой GIF-аватар загружен (${kb} КБ, ${provider}) и синхронизирован`
            : `Живой GIF-аватар сохранён (data-URL ${kb} КБ)`
          : hosted
            ? `Аватар загружен (256×256, ${kb} КБ, ${provider})`
            : "Аватар сохранён (сжатый data-URL)",
        "success"
      );
    } catch (err) {
      blackBox.logUiActionError("settings_upload_avatar", err);
      pushToast(
        err instanceof Error ? err.message : "Не удалось загрузить аватар",
        "error"
      );
    } finally {
      setUploadingAvatar(false);
    }
  };

  // INVARIANT: Never render real nsec into DOM <input value> while hidden (Audit 10.5).
  const displayedKeyValue = showRecoveryKey
    ? encodeNsec(profile.nostrSecretKeyHex)
    : "nsec1••••••••••••••••••••••••••••••••••••••••••••••••••••••";

  return (
    <div className="space-y-4">
      <div className="space-y-4 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[11px] text-zinc-500">
              Ваш постоянный ID (передайте друзьям)
            </div>
            <div className="mt-0.5 truncate font-mono text-sm font-semibold text-zinc-100">
              {profile.userId}
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              void writeClipboardText(
                profile.userId,
                "settings_copy_user_id"
              ).then((res) => {
                if (res.ok) {
                  setCopiedId(true);
                  window.setTimeout(() => setCopiedId(false), 1_500);
                } else {
                  pushToast("Не удалось скопировать ID", "error");
                }
              });
            }}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.04] px-3 py-1.5 text-xs text-zinc-200 transition hover:bg-white/[0.08]"
          >
            {copiedId ? (
              <>
                <Check className="h-3.5 w-3.5 text-[#10b981]" />
                Скопировано
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                Копировать ID
              </>
            )}
          </button>
        </div>

        <div className="rounded-lg bg-[#14171c] px-3 py-2">
          <div className="text-[10px] uppercase tracking-wider text-zinc-500">
            Публичный ключ шифрования (secp256k1 / NIP-44)
          </div>
          <div className="mt-0.5 truncate font-mono text-[10px] text-zinc-400">
            {profile.nostrPubkey}
          </div>
        </div>

        {/* Живое превью карточки профиля и загрузка живой GIF-аватарки / фото */}
        <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#14171c] p-3.5">
          <div className="flex items-center gap-3.5">
            <div className="relative shrink-0">
              <UserAvatar
                nickname={nickname || profile.nickname}
                avatarColor={avatarColor}
                avatarUrl={profile.avatarUrl}
                className="h-16 w-16 text-lg ring-2 ring-[#10b981]/70 shadow-[0_0_16px_rgba(16,185,129,0.2)]"
              />
              <span className="absolute -bottom-0.5 -right-0.5 h-4 w-4 rounded-full border-2 border-[#14171c] bg-[#10b981]" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-semibold text-zinc-100">
                {nickname.trim() || profile.nickname}
              </div>
              <div className="mt-0.5 truncate font-mono text-[11px] text-zinc-400">
                {profile.userId}
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <CreatorBadge pubkey={profile.nostrPubkey} compact />
                <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-[#3b82f6]/30 bg-[#3b82f6]/10 px-1.5 py-0.5 text-[10px] font-medium leading-none text-blue-300">
                  <Sparkles className="h-2.5 w-2.5" />
                  GIF / WebP / Фото
                </span>
              </div>
              <p className="mt-1 text-[11px] text-zinc-500">
                Загрузите любой GIF, анимированный WebP, PNG или JPG до 3 МБ —
                живые GIF сохраняют анимацию и мгновенно синхронизируются с
                друзьями по Nostr.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 border-t border-white/[0.06] pt-3">
            <input
              ref={avatarInputRef}
              type="file"
              accept="image/gif,image/webp,image/png,image/jpeg"
              onChange={(e) => void handleAvatarFileSelected(e)}
              className="hidden"
            />
            <button
              type="button"
              disabled={uploadingAvatar}
              onClick={() => avatarInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#3b82f6] px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-blue-500 disabled:opacity-50"
            >
              {uploadingAvatar ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Загрузка...
                </>
              ) : (
                <>
                  <Upload className="h-3.5 w-3.5" />
                  Загрузить аватар / GIF
                </>
              )}
            </button>
            {profile.avatarUrl && (
              <button
                type="button"
                disabled={uploadingAvatar}
                onClick={() => {
                  setProfileAvatar(undefined);
                  pushToast("Аватар удалён и синхронизирован", "info");
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-1.5 text-xs font-medium text-red-300 transition hover:bg-red-500/20 disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Удалить аватар
              </button>
            )}
          </div>
        </div>

        <div>
          <label className="mb-1.5 block text-xs text-zinc-400">
            Отображаемый никнейм
          </label>
          <input
            type="text"
            value={nickname}
            maxLength={24}
            onChange={(e) => setNickname(e.target.value)}
            className="w-full rounded-xl border border-white/[0.08] bg-[#14171c] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-[#3b82f6]"
          />
        </div>

        <div>
          <div className="mb-1.5 flex items-center justify-between text-xs text-zinc-400">
            <label>О себе (отображается в карточке профиля)</label>
            <span className="font-mono text-[10px] text-zinc-500">
              {aboutText.length}/180
            </span>
          </div>
          <textarea
            rows={2}
            value={aboutText}
            maxLength={180}
            onChange={(e) => setAboutText(e.target.value)}
            placeholder="Напишите пару слов о себе, любимых играх или часовом поясе..."
            className="w-full resize-none rounded-xl border border-white/[0.08] bg-[#14171c] px-3 py-2 text-xs text-zinc-100 placeholder-zinc-600 outline-none focus:border-[#3b82f6]"
          />
        </div>

        <div>
          <label className="mb-2 block text-xs text-zinc-400">
            Цвет аватарки
          </label>
          <div className="flex flex-wrap gap-2">
            {AVATAR_PALETTE.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => setAvatarColor(c)}
                className={`h-6 w-6 rounded-full transition ${
                  avatarColor === c
                    ? "scale-110 ring-2 ring-white ring-offset-2 ring-offset-[#0d0f12]"
                    : "opacity-80 hover:opacity-100"
                }`}
                style={{ backgroundColor: c }}
              />
            ))}
          </div>
        </div>

        <div className="flex justify-end">
          <button
            type="button"
            onClick={handleSaveProfile}
            className="rounded-xl bg-[#3b82f6] px-4 py-2 text-xs font-semibold text-white transition hover:bg-blue-500"
          >
            Сохранить профиль
          </button>
        </div>
      </div>

      {/* Ключ восстановления аккаунта (nsec) и выход из профиля */}
      <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
              <KeyRound className="h-3.5 w-3.5 text-amber-400" />
              Ключ восстановления аккаунта
            </div>
            <p className="mt-0.5 text-[11px] text-zinc-500">
              Сохраните этот секретный ключ (nsec), чтобы войти в свой профиль с
              живой аватаркой и контактами на любом устройстве. Никому его не
              передавайте.
            </p>
          </div>
        </div>

        <div className="space-y-2.5">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <input
              type={showRecoveryKey ? "text" : "password"}
              readOnly
              autoComplete="off"
              spellCheck={false}
              value={displayedKeyValue}
              className="min-w-0 flex-1 rounded-xl border border-white/[0.08] bg-[#14171c] px-3 py-2 font-mono text-[11px] text-zinc-200 outline-none"
            />
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() => setShowRecoveryKey((v) => !v)}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-3 py-2 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08] sm:flex-none"
              >
                {showRecoveryKey ? (
                  <>
                    <EyeOff className="h-3.5 w-3.5" />
                    Скрыть
                  </>
                ) : (
                  <>
                    <Eye className="h-3.5 w-3.5" />
                    Показать
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => {
                  const nsecToCopy = encodeNsec(profile.nostrSecretKeyHex);
                  void writeClipboardText(nsecToCopy, "settings_copy_nsec", {
                    sensitive: true,
                  }).then((res) => {
                    if (res.ok) {
                      setCopiedRecoveryKey(true);
                      pushToast(
                        "Секретный ключ nsec скопирован (буфер очистится через 45 с)",
                        "success"
                      );
                      window.setTimeout(() => setCopiedRecoveryKey(false), 2_000);
                    } else {
                      pushToast("Не удалось скопировать секретный ключ", "error");
                    }
                  });
                }}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-3 py-2 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08] sm:flex-none"
              >
                {copiedRecoveryKey ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-[#10b981]" />
                    Скопирован
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    Скопировать ключ
                  </>
                )}
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-3">
            <span className="text-[11px] text-zinc-500">
              Завершить текущую сессию на этом ПК
            </span>
            <button
              type="button"
              onClick={() => setLogoutConfirmOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-red-500/35 bg-red-500/15 px-3.5 py-2 text-xs font-semibold text-red-300 transition hover:bg-red-500/25 hover:text-red-200"
            >
              <LogOut className="h-3.5 w-3.5" />
              Выйти из профиля
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
