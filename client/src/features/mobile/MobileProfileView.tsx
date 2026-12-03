import { useEffect, useRef, useState, type ChangeEvent } from "react";
import {
  ArrowDownToLine,
  BatteryCharging,
  Bell,
  Camera,
  Check,
  ChevronDown,
  Copy,
  Eye,
  EyeOff,
  FileArchive,
  KeyRound,
  Loader2,
  LogOut,
  QrCode,
  RefreshCw,
  RotateCcw,
  Shield,
  Sparkles,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
} from "lucide-react";
import { UserAvatar } from "../../components/UserAvatar";
import { exportBlackBoxZip } from "../../services/tauriBridge";
import { useAppStore } from "../../store/useAppStore";
import {
  DEFAULT_NETWORK_SETTINGS,
  DEFAULT_NOSTR_RELAYS,
} from "../../types/app";
import {
  processAvatarFile,
  uploadAvatarWithFallback,
} from "../../utils/avatar";
import { AVATAR_PALETTE, encodeNsec } from "../../utils/identity";
import { soundFX } from "../../utils/sounds";
import { audioEngine } from "../../webrtc/audioEngine";
import { blackBox } from "../diagnostics/blackBox";
import { NetworkStatusSummary } from "../nostr/NetworkStatusSummary";
import {
  parsePcAuthQrUri,
  sendSecretKeyToPcViaNostr,
} from "../nostr/qrAuthProtocol";
import { CreatorBadge } from "../profile/CreatorBadge";
import { NsecQrModal } from "../profile/NsecQrModal";
import { SELF_STATUS_OPTIONS } from "../profile/presenceStatus";
import { QrCameraScannerModal } from "../profile/QrCameraScannerModal";
import { AboutAppTab } from "../settings/AboutAppTab";
import {
  findSettingsNavItem,
  getVisibleSettingsCategories,
  type SettingsTabId,
} from "../settings/settingsNavigation";
import { VideoScreenSettingsTab } from "../video/VideoScreenSettingsTab";
import { MicTestCard } from "../voice/MicTestCard";
import {
  hasNativeAndroidBridge,
  isAndroidIgnoringBatteryOptimizations,
  isAndroidNotificationPermissionGranted,
  requestAndroidIgnoreBatteryOptimizations,
  requestAndroidNotificationPermission,
  shareAndroidDiagnosticFile,
} from "./androidBridge";

export type MobileProfileSection = Exclude<SettingsTabId, "overlay">;

interface MobileProfileViewProps {
  initialSection?: MobileProfileSection;
}

/**
 * Полноэкранная вкладка настроек для Android / узких экранов (< 768px) в стиле Discord:
 * - 4 категории («НАСТРОЙКИ ПОЛЬЗОВАТЕЛЯ», «НАСТРОЙКИ ПРИЛОЖЕНИЯ», «СИСТЕМА И СЕТЬ», «ИНФОРМАЦИЯ»)
 * - Горизонтальная прокручиваемая полоса вкладок сверху + выпадающий список категорий
 *   (контент занимает 100% ширины без сжимания и горизонтального скролла)
 * - Чисто десктопные функции (Игровой оверлей, WGC-стрим ПК, Win32 PTT, RAM-тример) скрыты.
 */
export function MobileProfileView({
  initialSection = "profile",
}: MobileProfileViewProps) {
  const profile = useAppStore((s) => s.profile);
  const appVersion = useAppStore((s) => s.appVersion);
  const selfStatus = useAppStore((s) => s.selfStatus);
  const audioSettings = useAppStore((s) => s.audioSettings);
  const networkSettings = useAppStore((s) => s.networkSettings);
  const relays = useAppStore((s) => s.relays);
  const androidUpdateRelease = useAppStore((s) => s.androidUpdateRelease);
  const androidUpdateChecking = useAppStore((s) => s.androidUpdateChecking);

  const setSelfStatus = useAppStore((s) => s.setSelfStatus);
  const updateProfile = useAppStore((s) => s.updateProfile);
  const setProfileAvatar = useAppStore((s) => s.setProfileAvatar);
  const updateAudioSettings = useAppStore((s) => s.updateAudioSettings);
  const updateNetworkSettings = useAppStore((s) => s.updateNetworkSettings);
  const setLogoutConfirmOpen = useAppStore((s) => s.setLogoutConfirmOpen);
  const checkForAndroidUpdates = useAppStore((s) => s.checkForAndroidUpdates);
  const setUpdateModalOpen = useAppStore((s) => s.setUpdateModalOpen);
  const pushToast = useAppStore((s) => s.pushToast);

  const [section, setSection] = useState<MobileProfileSection>(initialSection);
  const [categoryMenuOpen, setCategoryMenuOpen] = useState(false);
  const [exportingBlackBox, setExportingBlackBox] = useState(false);
  const [nickname, setNickname] = useState(profile?.nickname ?? "");
  const [aboutText, setAboutText] = useState(profile?.about ?? "");
  const [avatarColor, setAvatarColor] = useState(
    profile?.avatarColor ?? "#3b82f6"
  );
  const [copiedId, setCopiedId] = useState(false);
  const [showRecoveryKey, setShowRecoveryKey] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);
  const [qrModalOpen, setQrModalOpen] = useState(false);
  const [pcScannerOpen, setPcScannerOpen] = useState(false);
  const [linkingPc, setLinkingPc] = useState(false);
  const [pcLinkedNotice, setPcLinkedNotice] = useState<string | null>(null);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);

  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([]);
  const [micLevelDb, setMicLevelDb] = useState(-100);

  const [relaysText, setRelaysText] = useState(
    networkSettings.relays.join("\n")
  );
  const [turnEnabled, setTurnEnabled] = useState(networkSettings.turnEnabled);
  const [turnUrls, setTurnUrls] = useState(networkSettings.turnUrls);
  const [turnUsername, setTurnUsername] = useState(
    networkSettings.turnUsername
  );
  const [turnCredential, setTurnCredential] = useState(
    networkSettings.turnCredential
  );
  const [forceRelay, setForceRelay] = useState(networkSettings.forceRelay);
  const [advancedNetworkOpen, setAdvancedNetworkOpen] = useState(false);

  const isNativeAndroid = hasNativeAndroidBridge();
  const [batteryOptIgnored, setBatteryOptIgnored] = useState(() =>
    isAndroidIgnoringBatteryOptimizations()
  );
  const [notifPermGranted, setNotifPermGranted] = useState(() =>
    isAndroidNotificationPermissionGranted()
  );

  const visibleCategories = getVisibleSettingsCategories(true);
  const flatMobileTabs = visibleCategories.flatMap((c) => c.items);
  const activeTabMeta = findSettingsNavItem(section);

  useEffect(() => {
    if (!isNativeAndroid) return;
    const refreshSystemFlags = () => {
      setBatteryOptIgnored(isAndroidIgnoringBatteryOptimizations());
      setNotifPermGranted(isAndroidNotificationPermissionGranted());
    };
    refreshSystemFlags();
    window.addEventListener("focus", refreshSystemFlags);
    document.addEventListener("visibilitychange", refreshSystemFlags);
    return () => {
      window.removeEventListener("focus", refreshSystemFlags);
      document.removeEventListener("visibilitychange", refreshSystemFlags);
    };
  }, [isNativeAndroid]);

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  useEffect(() => {
    setNickname(profile?.nickname ?? "");
    setAboutText(profile?.about ?? "");
    setAvatarColor(profile?.avatarColor ?? "#3b82f6");
  }, [profile]);

  useEffect(() => {
    setRelaysText(networkSettings.relays.join("\n"));
    setTurnEnabled(networkSettings.turnEnabled);
    setTurnUrls(networkSettings.turnUrls);
    setTurnUsername(networkSettings.turnUsername);
    setTurnCredential(networkSettings.turnCredential);
    setForceRelay(networkSettings.forceRelay);
  }, [networkSettings]);

  const loadAudioDevices = async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setInputs(devices.filter((d) => d.kind === "audioinput"));
    } catch (err) {
      console.warn("[MobileProfile] enumerateDevices warning:", err);
    }
  };

  useEffect(() => {
    if (section !== "audio") return;
    void loadAudioDevices();
    const unsub = audioEngine.onMicLevel((db) => setMicLevelDb(db));
    return () => unsub();
  }, [section]);

  if (!profile) return null;

  const nsec = encodeNsec(profile.nostrSecretKeyHex);
  const micPercent = Math.max(
    0,
    Math.min(100, Math.round(((micLevelDb + 75) / 65) * 100))
  );

  const selectSection = (next: SettingsTabId) => {
    if (next === "overlay") return;
    setSection(next);
    setCategoryMenuOpen(false);
  };

  const handleCopyId = async () => {
    try {
      await navigator.clipboard.writeText(profile.userId);
      setCopiedId(true);
      pushToast(`ID ${profile.userId} скопирован`, "success");
      window.setTimeout(() => setCopiedId(false), 1_600);
    } catch {
      pushToast("Не удалось скопировать ID", "error");
    }
  };

  const handleSaveProfile = () => {
    if (nickname.trim().length < 2) {
      pushToast("Никнейм должен содержать минимум 2 символа", "error");
      return;
    }
    updateProfile(nickname, avatarColor, undefined, undefined, aboutText);
    pushToast("Профиль обновлён и синхронизирован по Nostr", "success");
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
            ? `Живой GIF-аватар загружен (${kb} КБ, ${provider})`
            : `Живой GIF-аватар сохранён (${kb} КБ)`
          : hosted
            ? `Аватар загружен (${kb} КБ, ${provider})`
            : "Аватар сохранён",
        "success"
      );
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : "Не удалось загрузить аватар",
        "error"
      );
    } finally {
      setUploadingAvatar(false);
    }
  };

  const handleSaveNetwork = () => {
    const parsedRelays = relaysText
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter((s) => s.startsWith("wss://") || s.startsWith("ws://"));

    const cleanedTurnUrls = turnUrls.trim();
    const hasTurnUrl = cleanedTurnUrls
      .split(/[\n,;]+/)
      .map((s) => s.trim().replace(/^['"]+|['"]+$/g, ""))
      .some((s) => /^turns?:/i.test(s));

    if (forceRelay && !hasTurnUrl) {
      pushToast(
        "Для режима Force TURN Relay укажите хотя бы один TURN URL",
        "error"
      );
      return;
    }

    updateNetworkSettings({
      relays:
        parsedRelays.length > 0 ? parsedRelays : [...DEFAULT_NOSTR_RELAYS],
      turnEnabled: turnEnabled || forceRelay,
      turnUrls: cleanedTurnUrls,
      turnUsername: turnUsername.trim(),
      turnCredential: turnCredential.trim(),
      forceRelay,
    });
    pushToast("Настройки Nostr и TURN сохранены", "success");
  };

  const handleResetNetwork = () => {
    setRelaysText(DEFAULT_NOSTR_RELAYS.join("\n"));
    setTurnEnabled(DEFAULT_NETWORK_SETTINGS.turnEnabled);
    setTurnUrls(DEFAULT_NETWORK_SETTINGS.turnUrls);
    setTurnUsername(DEFAULT_NETWORK_SETTINGS.turnUsername);
    setTurnCredential(DEFAULT_NETWORK_SETTINGS.turnCredential);
    setForceRelay(DEFAULT_NETWORK_SETTINGS.forceRelay);
    updateNetworkSettings({
      relays: [...DEFAULT_NOSTR_RELAYS],
      turnEnabled: DEFAULT_NETWORK_SETTINGS.turnEnabled,
      turnUrls: DEFAULT_NETWORK_SETTINGS.turnUrls,
      turnUsername: DEFAULT_NETWORK_SETTINGS.turnUsername,
      turnCredential: DEFAULT_NETWORK_SETTINGS.turnCredential,
      forceRelay: DEFAULT_NETWORK_SETTINGS.forceRelay,
    });
    pushToast("Восстановлены стандартные релеи Nostr и Metered TURN", "info");
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-x-hidden bg-[#0d0f12]">
      {/* Верхняя шапка с safe-area-top и адаптивной Discord-навигацией */}
      <header className="safe-area-top shrink-0 border-b border-white/[0.06] bg-[#14171c]">
        <div className="flex items-center justify-between gap-2 px-4 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <UserAvatar
              nickname={profile.nickname}
              avatarColor={profile.avatarColor}
              avatarUrl={profile.avatarUrl}
              className="h-10 w-10 shrink-0 text-sm ring-2 ring-[#10b981]/60"
            />
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold text-zinc-100">
                {profile.nickname}
              </div>
              <button
                type="button"
                onClick={() => void handleCopyId()}
                className="flex items-center gap-1 font-mono text-[11px] text-zinc-400 active:text-zinc-200"
              >
                <span className="truncate">{profile.userId}</span>
                {copiedId ? (
                  <Check className="h-3 w-3 shrink-0 text-[#10b981]" />
                ) : (
                  <Copy className="h-3 w-3 shrink-0" />
                )}
              </button>
            </div>
          </div>

          <button
            type="button"
            aria-expanded={categoryMenuOpen}
            onClick={() => setCategoryMenuOpen((v) => !v)}
            className="inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-xl border border-white/[0.08] bg-[#0d0f12] px-2.5 text-[11px] font-medium text-zinc-300 active:bg-white/[0.06]"
          >
            <span>Разделы</span>
            <ChevronDown
              className={`h-3.5 w-3.5 text-zinc-400 transition-transform duration-150 ${
                categoryMenuOpen ? "rotate-180 text-zinc-100" : ""
              }`}
            />
          </button>
        </div>

        {/* Выпадающее меню с 4 категориями в стиле Discord */}
        {categoryMenuOpen && (
          <div className="max-h-72 space-y-2.5 overflow-y-auto border-t border-white/[0.06] bg-[#101318] px-3 py-3">
            {visibleCategories.map((category, catIdx) => (
              <div
                key={category.id}
                className={
                  catIdx > 0 ? "border-t border-white/[0.05] pt-2.5" : ""
                }
              >
                <div className="mb-1 px-2 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                  {category.title}
                </div>
                <div className="space-y-1">
                  {category.items.map(({ id, label, icon: Icon }) => {
                    const active = section === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => selectSection(id)}
                        className={`flex min-h-[42px] w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs font-medium transition ${
                          active
                            ? "bg-[#3b82f6]/15 text-white ring-1 ring-[#3b82f6]/40"
                            : "text-zinc-300 active:bg-white/[0.05]"
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-2.5">
                          <Icon
                            className={`h-4 w-4 shrink-0 ${
                              active ? "text-[#3b82f6]" : "text-zinc-500"
                            }`}
                          />
                          <span className="truncate">{label}</span>
                        </span>
                        {id === "about" && Boolean(androidUpdateRelease) && (
                          <span className="h-2 w-2 shrink-0 rounded-full bg-[#10b981]" />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Горизонтальная прокручиваемая полоса вкладок сверху (контент занимает 100% ширины) */}
        <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto px-3 pb-3 pt-0.5">
          {flatMobileTabs.map(({ id, shortLabel, icon: Icon }) => {
            const active = section === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => selectSection(id)}
                className={`relative inline-flex min-h-[40px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3.5 text-xs font-medium transition ${
                  active
                    ? "bg-[#3b82f6] text-white shadow"
                    : "border border-white/[0.06] bg-[#0d0f12] text-zinc-400 active:bg-white/[0.06]"
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span>{shortLabel}</span>
                {id === "about" && Boolean(androidUpdateRelease) && (
                  <span className="h-2 w-2 shrink-0 rounded-full bg-[#10b981]" />
                )}
              </button>
            );
          })}
        </div>
      </header>

      {/* Контент выбранного подраздела (100% ширины экрана, без обрезания) */}
      <div className="min-w-0 flex-1 space-y-4 overflow-y-auto overflow-x-hidden p-4">
        {activeTabMeta && (
          <div className="flex items-center justify-between border-b border-white/[0.06] pb-2.5">
            <div className="min-w-0">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                {activeTabMeta.category.title}
              </div>
              <h2 className="mt-0.5 truncate text-sm font-semibold text-zinc-100">
                {activeTabMeta.item.label}
              </h2>
            </div>
            <span className="shrink-0 rounded-md border border-white/[0.08] bg-white/[0.04] px-2 py-0.5 font-mono text-[10px] text-zinc-400">
              v{appVersion}
            </span>
          </div>
        )}

        {/* 1. ПРОФИЛЬ И АККАУНТ */}
        {section === "profile" && (
          <>
            {/* Статус в сети */}
            <div className="space-y-2 rounded-2xl border border-white/[0.06] bg-[#14171c] p-3.5">
              <div className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                Статус в сети
              </div>
              <div className="space-y-1.5">
                {SELF_STATUS_OPTIONS.map((opt) => {
                  const active = selfStatus === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setSelfStatus(opt.id)}
                      className={`flex min-h-[48px] w-full items-center gap-3 rounded-xl border px-3 py-2 text-left transition ${
                        active
                          ? "border-[#3b82f6]/50 bg-[#3b82f6]/15 text-zinc-100"
                          : "border-white/[0.06] bg-[#0d0f12] text-zinc-300"
                      }`}
                    >
                      <span
                        className={`h-3 w-3 shrink-0 rounded-full ${opt.dotClass}`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-medium">{opt.label}</div>
                        <div className="text-[11px] text-zinc-500">
                          {opt.desc}
                        </div>
                      </div>
                      {active && (
                        <Check className="h-4 w-4 shrink-0 text-[#10b981]" />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Профиль и живой GIF-аватар */}
            <div className="space-y-4 rounded-2xl border border-white/[0.06] bg-[#14171c] p-4">
              <div className="flex items-center gap-3.5">
                <UserAvatar
                  nickname={nickname || profile.nickname}
                  avatarColor={avatarColor}
                  avatarUrl={profile.avatarUrl}
                  className="h-16 w-16 shrink-0 text-lg ring-2 ring-[#10b981]/60"
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold text-zinc-100">
                    {nickname.trim() || profile.nickname}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    <CreatorBadge pubkey={profile.nostrPubkey} compact />
                    <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-[#3b82f6]/30 bg-[#3b82f6]/10 px-1.5 py-0.5 text-[10px] leading-none text-blue-300">
                      <Sparkles className="h-2.5 w-2.5" />
                      GIF
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] text-zinc-500">
                    Единый аккаунт с ПК — аватар, ник и друзья синхронизируются
                    через Nostr.
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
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
                  className="inline-flex min-h-[44px] flex-1 items-center justify-center gap-2 rounded-xl bg-[#3b82f6] px-3.5 text-xs font-semibold text-white transition active:bg-blue-500 disabled:opacity-50"
                >
                  {uploadingAvatar ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Загрузка...
                    </>
                  ) : (
                    <>
                      <Upload className="h-4 w-4" />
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
                      pushToast("Аватар удалён", "info");
                    }}
                    className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 text-xs font-medium text-red-300"
                  >
                    <Trash2 className="h-4 w-4" />
                    Удалить аватар
                  </button>
                )}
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
                  className="min-h-[44px] w-full rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3.5 text-sm text-zinc-100 outline-none focus:border-[#3b82f6]"
                />
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between text-xs text-zinc-400">
                  <label>О себе</label>
                  <span className="font-mono text-[10px] text-zinc-500">
                    {aboutText.length}/180
                  </span>
                </div>
                <textarea
                  rows={2}
                  value={aboutText}
                  maxLength={180}
                  onChange={(e) => setAboutText(e.target.value)}
                  placeholder="Расскажите о себе друзьям..."
                  className="w-full resize-none rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3.5 py-2.5 text-sm text-zinc-100 placeholder-zinc-600 outline-none focus:border-[#3b82f6]"
                />
              </div>

              <div>
                <label className="mb-2 block text-xs text-zinc-400">
                  Цвет аватарки
                </label>
                <div className="flex flex-wrap gap-2.5">
                  {AVATAR_PALETTE.map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setAvatarColor(c)}
                      className={`h-8 w-8 rounded-full transition ${
                        avatarColor === c
                          ? "scale-110 ring-2 ring-white ring-offset-2 ring-offset-[#14171c]"
                          : "opacity-80"
                      }`}
                      style={{ backgroundColor: c }}
                    />
                  ))}
                </div>
              </div>

              <button
                type="button"
                onClick={handleSaveProfile}
                className="flex min-h-[44px] w-full items-center justify-center rounded-xl bg-[#3b82f6] text-xs font-semibold text-white transition active:bg-blue-500"
              >
                Сохранить профиль
              </button>
            </div>

            {/* Ключ nsec и выход */}
            <div className="space-y-3 rounded-2xl border border-white/[0.06] bg-[#14171c] p-4">
              <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
                <KeyRound className="h-4 w-4 text-amber-400" />
                Ключ восстановления аккаунта (nsec)
              </div>
              <p className="text-[11px] leading-relaxed text-zinc-500">
                Используйте этот секретный ключ для единого входа на ПК и
                телефоне. Никому его не пересылайте.
              </p>

              <input
                type={showRecoveryKey ? "text" : "password"}
                readOnly
                value={nsec}
                className="min-h-[44px] w-full rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3 font-mono text-xs text-zinc-200 outline-none"
              />

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setShowRecoveryKey((v) => !v)}
                  className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] text-xs font-medium text-zinc-200"
                >
                  {showRecoveryKey ? (
                    <>
                      <EyeOff className="h-4 w-4" />
                      Скрыть
                    </>
                  ) : (
                    <>
                      <Eye className="h-4 w-4" />
                      Показать
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(nsec);
                    setCopiedKey(true);
                    pushToast("Секретный ключ nsec скопирован", "success");
                    window.setTimeout(() => setCopiedKey(false), 2_000);
                  }}
                  className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] text-xs font-medium text-zinc-200"
                >
                  {copiedKey ? (
                    <>
                      <Check className="h-4 w-4 text-[#10b981]" />
                      Скопирован
                    </>
                  ) : (
                    <>
                      <Copy className="h-4 w-4" />
                      Копировать
                    </>
                  )}
                </button>
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => setQrModalOpen(true)}
                  className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-amber-500/35 bg-amber-500/15 px-3 text-xs font-semibold text-amber-200 transition active:bg-amber-500/25"
                >
                  <QrCode className="h-4 w-4" />
                  Показать QR
                </button>
                <button
                  type="button"
                  disabled={linkingPc}
                  onClick={() => {
                    setPcLinkedNotice(null);
                    setPcScannerOpen(true);
                  }}
                  className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-[#3b82f6]/40 bg-[#3b82f6]/15 px-3 text-xs font-semibold text-blue-200 transition active:bg-[#3b82f6]/25 disabled:opacity-50"
                >
                  {linkingPc ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Подключение ПК...
                    </>
                  ) : (
                    <>
                      <Camera className="h-4 w-4 text-[#3b82f6]" />
                      Подключить ПК (сканировать QR)
                    </>
                  )}
                </button>
              </div>

              {pcLinkedNotice && (
                <div className="rounded-xl border border-[#10b981]/35 bg-[#10b981]/15 px-3 py-2 text-xs font-medium text-emerald-200">
                  {pcLinkedNotice}
                </div>
              )}

              <button
                type="button"
                onClick={() => setLogoutConfirmOpen(true)}
                className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-red-500/35 bg-red-500/15 text-xs font-semibold text-red-300"
              >
                <LogOut className="h-4 w-4" />
                Выйти из профиля
              </button>

              <NsecQrModal
                open={qrModalOpen}
                nsec={nsec}
                userId={profile.userId}
                onClose={() => setQrModalOpen(false)}
                onCopySuccess={() =>
                  pushToast("Секретный ключ nsec скопирован", "success")
                }
              />

              <QrCameraScannerModal
                open={pcScannerOpen}
                title="Подключить ПК"
                subtitle="Наведите камеру на QR-код на экране входа ПК"
                onClose={() => setPcScannerOpen(false)}
                onDetected={(rawText) => {
                  setPcScannerOpen(false);
                  const pk = parsePcAuthQrUri(rawText);
                  if (!pk) {
                    pushToast(
                      "Отсканируйте QR-код со страницы входа на ПК («Войти по QR-коду»)",
                      "error"
                    );
                    return;
                  }
                  setLinkingPc(true);
                  void sendSecretKeyToPcViaNostr(
                    pk,
                    profile.nostrSecretKeyHex,
                    networkSettings.relays
                  )
                    .then(() => {
                      setPcLinkedNotice("Вход на ПК выполнен");
                      pushToast("Вход на ПК выполнен", "success");
                    })
                    .catch((err) => {
                      pushToast(
                        err instanceof Error
                          ? err.message
                          : "Не удалось подключить ПК по QR-коду",
                        "error"
                      );
                    })
                    .finally(() => {
                      setLinkingPc(false);
                    });
                }}
              />
            </div>
          </>
        )}

        {/* 2. ЗВУК И ГОЛОС */}
        {section === "audio" && (
          <>
            <div className="space-y-3 rounded-2xl border border-white/[0.06] bg-[#14171c] p-4">
              <div className="flex items-center justify-between">
                <label className="text-xs font-semibold text-zinc-200">
                  Микрофон устройства
                </label>
                <button
                  type="button"
                  onClick={() => void loadAudioDevices()}
                  className="flex h-9 w-9 items-center justify-center rounded-lg border border-white/[0.06] bg-[#0d0f12] text-zinc-400"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                </button>
              </div>
              <select
                value={audioSettings.inputDeviceId}
                onChange={(e) =>
                  void updateAudioSettings(
                    { inputDeviceId: e.target.value },
                    true
                  )
                }
                className="min-h-[44px] w-full rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3 text-xs text-zinc-100 outline-none focus:border-[#3b82f6]"
              >
                <option value="default">По умолчанию (система)</option>
                {inputs.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || `Микрофон (${d.deviceId.slice(0, 6)})`}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-3 rounded-2xl border border-white/[0.06] bg-[#14171c] p-4">
              <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
                <Bell className="h-4 w-4 text-[#3b82f6]" />
                Звуки интерфейса Andromeda
              </div>
              <button
                type="button"
                onClick={() =>
                  void updateAudioSettings({
                    uiSoundsMuted: !audioSettings.uiSoundsMuted,
                  })
                }
                className={`flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border text-xs font-medium ${
                  audioSettings.uiSoundsMuted
                    ? "border-rose-500/40 bg-rose-500/15 text-rose-300"
                    : "border-white/[0.08] bg-[#0d0f12] text-zinc-200"
                }`}
              >
                {audioSettings.uiSoundsMuted ? (
                  <>
                    <VolumeX className="h-4 w-4" />
                    Звуки интерфейса отключены
                  </>
                ) : (
                  <>
                    <Volume2 className="h-4 w-4 text-[#10b981]" />
                    Отключить все звуки интерфейса
                  </>
                )}
              </button>

              <div className="space-y-2 border-t border-white/[0.06] pt-3">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-zinc-400">Громкость звуков</span>
                  <span className="font-mono text-zinc-200">
                    {audioSettings.uiSoundsMuted
                      ? "Выкл"
                      : `${audioSettings.uiSoundsVolume}%`}
                  </span>
                </div>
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
                  className="sparta-range w-full"
                />
                <button
                  type="button"
                  onClick={() => {
                    const played = soundFX.playTestSound();
                    if (!played) {
                      pushToast("Звуки интерфейса отключены", "info");
                    }
                  }}
                  className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-white/[0.08] bg-[#0d0f12] text-xs font-medium text-zinc-200"
                >
                  <Volume2 className="h-4 w-4 text-[#3b82f6]" />
                  Проверить звук
                </button>
              </div>
            </div>

            <div className="space-y-2.5 rounded-2xl border border-white/[0.06] bg-[#14171c] p-4">
              <div className="text-xs font-semibold text-zinc-200">
                Битрейт голоса (Opus, 48 kHz, FEC)
              </div>
              <div className="grid grid-cols-3 gap-2">
                {([64, 96, 128] as const).map((kbps) => (
                  <button
                    key={kbps}
                    type="button"
                    onClick={() =>
                      void updateAudioSettings({ opusBitrateKbps: kbps })
                    }
                    className={`min-h-[44px] rounded-xl border font-mono text-xs font-medium ${
                      audioSettings.opusBitrateKbps === kbps
                        ? "border-[#3b82f6] bg-[#3b82f6]/15 text-white"
                        : "border-white/[0.06] bg-[#0d0f12] text-zinc-400"
                    }`}
                  >
                    {kbps} kbps
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-2 rounded-2xl border border-white/[0.06] bg-[#14171c] p-4">
              <div className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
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
                  className="flex min-h-[44px] cursor-pointer items-center justify-between gap-3 text-xs text-zinc-200"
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
                    className="h-5 w-5 shrink-0 accent-[#10b981]"
                  />
                </label>
              ))}

              {audioSettings.noiseGateEnabled && (
                <div className="border-t border-white/[0.06] pt-3">
                  <div className="mb-1.5 flex items-center justify-between text-[11px]">
                    <span className="text-zinc-400">Порог Noise Gate</span>
                    <span className="font-mono text-zinc-300">
                      {audioSettings.noiseGateThresholdDb} dB
                    </span>
                  </div>
                  <div className="mb-2 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.06]">
                    <div
                      className="h-full bg-[#10b981] transition-all duration-75"
                      style={{ width: `${micPercent}%` }}
                    />
                  </div>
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

            <MicTestCard audioSettings={audioSettings} onNotify={pushToast} />
          </>
        )}

        {/* 3. ВИДЕО И ЭКРАН */}
        {section === "video" && (
          <VideoScreenSettingsTab
            hideDesktopOnly
            cardSurfaceClass="rounded-2xl border border-white/[0.06] bg-[#14171c] p-4"
          />
        )}

        {/* 4. СЕТЬ И РЕЛЕИ */}
        {section === "network" && (
          <>
            <NetworkStatusSummary
              relays={relays}
              turnEnabled={turnEnabled}
              forceRelay={forceRelay}
              compactMobile
            />

            <div className="overflow-hidden rounded-2xl border border-white/[0.06] bg-[#14171c]">
              <button
                type="button"
                aria-expanded={advancedNetworkOpen}
                onClick={() => setAdvancedNetworkOpen((v) => !v)}
                className="flex min-h-[52px] w-full items-center justify-between gap-3 px-4 py-3 text-left transition active:bg-white/[0.04]"
              >
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-zinc-200">
                    Расширенные настройки сети
                  </div>
                  <div className="mt-0.5 text-[11px] text-zinc-500">
                    Релеи Nostr, серверы TURN/STUN и режим 4G/5G / Starlink
                  </div>
                </div>
                <ChevronDown
                  className={`h-4 w-4 shrink-0 text-zinc-400 transition-transform duration-200 ${
                    advancedNetworkOpen ? "rotate-180 text-zinc-200" : ""
                  }`}
                />
              </button>

              {advancedNetworkOpen && (
                <div className="space-y-4 border-t border-white/[0.06] p-4">
                  <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-xs font-semibold text-zinc-200">
                        Бессерверный сигналинг Nostr (NIP-44 E2E)
                      </div>
                      <button
                        type="button"
                        onClick={handleResetNetwork}
                        className="inline-flex min-h-[36px] shrink-0 items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.04] px-2.5 text-[11px] text-zinc-300"
                      >
                        <RotateCcw className="h-3 w-3" />
                        По умолчанию
                      </button>
                    </div>

                    <div className="space-y-1.5">
                      {relays.map((r) => (
                        <div
                          key={r.url}
                          className="flex items-center justify-between rounded-xl border border-white/[0.05] bg-[#14171c] px-3 py-2 text-xs"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <span
                              className={`h-2 w-2 shrink-0 rounded-full ${
                                r.status === "connected"
                                  ? "bg-[#10b981]"
                                  : r.status === "connecting"
                                    ? "animate-pulse bg-amber-400"
                                    : "bg-zinc-600"
                              }`}
                            />
                            <span className="truncate font-mono text-zinc-300">
                              {r.url.replace("wss://", "")}
                            </span>
                          </span>
                          <span className="ml-2 shrink-0 font-mono text-[11px] text-zinc-500">
                            {r.latencyMs !== null ? `${r.latencyMs}ms` : "—"}
                          </span>
                        </div>
                      ))}
                    </div>

                    <textarea
                      rows={3}
                      value={relaysText}
                      onChange={(e) => setRelaysText(e.target.value)}
                      className="w-full rounded-xl border border-white/[0.08] bg-[#14171c] px-3 py-2 font-mono text-[11px] text-zinc-100 outline-none focus:border-[#3b82f6]"
                    />
                  </div>

                  <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-3.5">
                    <div className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
                      <Shield className="h-4 w-4 text-[#3b82f6]" />
                      Серверы TURN / STUN (Мобильный интернет / CGNAT)
                    </div>
                    <label className="flex min-h-[44px] cursor-pointer items-center justify-between gap-3 text-xs text-zinc-200">
                      <span>Включить резервный TURN (Metered)</span>
                      <input
                        type="checkbox"
                        checked={turnEnabled}
                        onChange={(e) => setTurnEnabled(e.target.checked)}
                        className="h-5 w-5 shrink-0 accent-[#3b82f6]"
                      />
                    </label>

                    {turnEnabled && (
                      <div className="space-y-2.5">
                        <textarea
                          rows={2}
                          value={turnUrls}
                          onChange={(e) => setTurnUrls(e.target.value)}
                          className="w-full rounded-xl border border-white/[0.08] bg-[#14171c] px-3 py-2 font-mono text-[11px] text-zinc-100 outline-none focus:border-[#3b82f6]"
                        />
                        <input
                          type="text"
                          value={turnUsername}
                          onChange={(e) => setTurnUsername(e.target.value)}
                          placeholder="Username"
                          className="min-h-[44px] w-full rounded-xl border border-white/[0.08] bg-[#14171c] px-3 font-mono text-xs text-zinc-100 outline-none focus:border-[#3b82f6]"
                        />
                        <input
                          type="password"
                          value={turnCredential}
                          onChange={(e) => setTurnCredential(e.target.value)}
                          placeholder="Credential"
                          className="min-h-[44px] w-full rounded-xl border border-white/[0.08] bg-[#14171c] px-3 font-mono text-xs text-zinc-100 outline-none focus:border-[#3b82f6]"
                        />
                      </div>
                    )}

                    <label className="flex min-h-[44px] cursor-pointer items-center justify-between gap-3 border-t border-white/[0.06] pt-3 text-xs text-zinc-200">
                      <div>
                        <div className="font-medium">
                          Режим совместимости 4G/5G / Starlink (Force TURN)
                        </div>
                        <div className="text-[11px] text-zinc-500">
                          Принудительно направляет медиа через TURN-ретранслятор
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={forceRelay}
                        onChange={(e) => {
                          const next = e.target.checked;
                          setForceRelay(next);
                          if (next && !turnEnabled) setTurnEnabled(true);
                        }}
                        className="h-5 w-5 shrink-0 accent-amber-500"
                      />
                    </label>
                  </div>

                  <button
                    type="button"
                    onClick={handleSaveNetwork}
                    className="flex min-h-[44px] w-full items-center justify-center rounded-xl bg-[#3b82f6] text-xs font-semibold text-white transition active:bg-blue-500"
                  >
                    Сохранить настройки сети
                  </button>
                </div>
              )}
            </div>
          </>
        )}

        {/* 5. СИСТЕМА И ДИАГНОСТИКА */}
        {section === "system" && (
          <>
            {isNativeAndroid && (
              <div className="space-y-3 rounded-2xl border border-white/[0.06] bg-[#14171c] p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
                    <BatteryCharging className="h-4 w-4 text-[#10b981]" />
                    Фоновая работа на Android
                  </div>
                  <span
                    className={`rounded-md border px-2 py-0.5 text-[10px] font-medium ${
                      batteryOptIgnored
                        ? "border-[#10b981]/35 bg-[#10b981]/10 text-emerald-300"
                        : "border-amber-500/35 bg-amber-500/10 text-amber-200"
                    }`}
                  >
                    {batteryOptIgnored ? "Без ограничений" : "Экономия батареи"}
                  </span>
                </div>
                <p className="text-[11px] leading-relaxed text-zinc-500">
                  Постоянная служба удерживает 6 релеев Nostr и голосовой звонок
                  в свёрнутом режиме. Отключите экономию батареи для Andromeda,
                  чтобы система не усыпляла связь при блокировке экрана.
                </p>

                <div className="grid grid-cols-1 gap-2">
                  {!batteryOptIgnored && (
                    <button
                      type="button"
                      onClick={() => {
                        requestAndroidIgnoreBatteryOptimizations();
                        pushToast(
                          "Разрешите фоновую работу без ограничений в системном окне",
                          "info"
                        );
                      }}
                      className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-amber-500/40 bg-amber-500/15 text-xs font-semibold text-amber-200 active:bg-amber-500/25"
                    >
                      <BatteryCharging className="h-4 w-4" />
                      Отключить экономию батареи
                    </button>
                  )}

                  {!notifPermGranted && (
                    <button
                      type="button"
                      onClick={() => {
                        requestAndroidNotificationPermission();
                      }}
                      className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-[#3b82f6]/40 bg-[#3b82f6]/15 text-xs font-semibold text-blue-200 active:bg-[#3b82f6]/25"
                    >
                      <Bell className="h-4 w-4" />
                      Разрешить уведомления в шторке
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Автономная диагностика «Чёрный ящик» на Android */}
            <div className="space-y-3 rounded-2xl border border-white/[0.06] bg-[#14171c] p-4">
              <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
                <FileArchive className="h-4 w-4 text-[#3b82f6]" />
                Диагностика («Чёрный ящик»)
              </div>
              <p className="text-[11px] leading-relaxed text-zinc-500">
                Сохраняет логи звонков, WebRTC ICE, нативной службы и устройства
                в ZIP без приватных ключей и переписки для быстрой отправки.
              </p>
              <div className="grid grid-cols-1 gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const summary = blackBox.buildAiDiagnosticLog();
                    void navigator.clipboard
                      .writeText(summary)
                      .then(() =>
                        pushToast(
                          "Лог для ИИ скопирован в буфер обмена",
                          "success"
                        )
                      )
                      .catch(() =>
                        pushToast(
                          "Не удалось скопировать лог в буфер обмена",
                          "error"
                        )
                      );
                  }}
                  className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-[#10b981]/35 bg-[#10b981]/15 text-xs font-semibold text-emerald-200 active:bg-[#10b981]/25"
                >
                  <Copy className="h-4 w-4" />
                  Скопировать лог для ИИ
                </button>

                <button
                  type="button"
                  disabled={exportingBlackBox}
                  onClick={() => {
                    setExportingBlackBox(true);
                    blackBox.flushPendingForExport();
                    void exportBlackBoxZip("android")
                      .then((zipPath) => {
                        const shared = shareAndroidDiagnosticFile(zipPath);
                        pushToast(
                          shared
                            ? "Архив чёрного ящика готов к отправке"
                            : `Чёрный ящик сохранён: ${zipPath}`,
                          "success"
                        );
                      })
                      .catch((err) => {
                        pushToast(
                          err instanceof Error
                            ? err.message
                            : "Не удалось собрать чёрный ящик",
                          "error"
                        );
                      })
                      .finally(() => setExportingBlackBox(false));
                  }}
                  className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-[#3b82f6]/35 bg-[#3b82f6]/15 text-xs font-semibold text-blue-200 active:bg-[#3b82f6]/25 disabled:opacity-50"
                >
                  {exportingBlackBox ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Сборка архива...
                    </>
                  ) : (
                    <>
                      <FileArchive className="h-4 w-4" />
                      Выгрузить чёрный ящик (.zip)
                    </>
                  )}
                </button>
              </div>
            </div>
          </>
        )}

        {/* 6. О ПРИЛОЖЕНИИ */}
        {section === "about" && (
          <AboutAppTab cardSurfaceClass="rounded-2xl border border-white/[0.06] bg-[#14171c] p-4" />
        )}
      </div>

      {/* Нижняя компактная статус-панель обновлений в настройках Android */}
      <div className="shrink-0 border-t border-white/[0.06] bg-[#101318] px-3.5 py-2.5">
        <div className="flex items-center justify-between gap-2.5">
          <div className="flex min-w-0 items-center gap-2">
            {androidUpdateChecking ? (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[#3b82f6]" />
            ) : androidUpdateRelease ? (
              <ArrowDownToLine className="h-4 w-4 shrink-0 text-[#10b981]" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
            )}
            <div className="min-w-0">
              <div className="truncate text-xs font-medium text-zinc-200">
                {androidUpdateRelease
                  ? `Доступна v${androidUpdateRelease.version}`
                  : `Andromeda v${appVersion}`}
              </div>
              <div
                className={`truncate text-[10px] ${
                  androidUpdateRelease ? "text-[#10b981]" : "text-zinc-500"
                }`}
              >
                {androidUpdateChecking
                  ? "Проверка обновлений..."
                  : androidUpdateRelease
                    ? "Нажмите, чтобы посмотреть изменения и скачать"
                    : "Мгновенная доставка обновлений активна"}
              </div>
            </div>
          </div>

          {androidUpdateRelease ? (
            <button
              type="button"
              onClick={() => setUpdateModalOpen(true)}
              className="inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-xl bg-[#10b981] px-3 text-xs font-semibold text-[#051811] active:bg-emerald-400"
            >
              <ArrowDownToLine className="h-3.5 w-3.5" />
              Обновить
            </button>
          ) : (
            <button
              type="button"
              disabled={androidUpdateChecking}
              onClick={() => {
                void checkForAndroidUpdates(false, { autoOpenModal: true }).then(
                  (found) => {
                    if (found) setUpdateModalOpen(true);
                  }
                );
              }}
              className="inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-3 text-xs font-medium text-zinc-200 active:bg-white/[0.08] disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${
                  androidUpdateChecking ? "animate-spin" : ""
                }`}
              />
              Проверить
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
