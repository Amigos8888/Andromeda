import { useEffect, useRef, useState, type ChangeEvent } from "react";
import {
  ArrowDownToLine,
  Bell,
  Camera,
  Check,
  ChevronDown,
  Copy,
  Cpu,
  Eye,
  EyeOff,
  FileArchive,
  Gamepad2,
  KeyRound,
  Keyboard,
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
  X,
} from "lucide-react";
import { blackBox } from "../features/diagnostics/blackBox";
import { shareAndroidDiagnosticFile } from "../features/mobile/androidBridge";
import {
  isAndroidPlatform,
  useHideDesktopOnlyFeatures,
} from "../features/mobile/platform";
import { NetworkStatusSummary } from "../features/nostr/NetworkStatusSummary";
import {
  parsePcAuthQrUri,
  sendSecretKeyToPcViaNostr,
} from "../features/nostr/qrAuthProtocol";
import {
  computeOverlayCapsuleMetrics,
  computeOverlayResolutionFactor,
  OVERLAY_OPACITY_MAX,
  OVERLAY_OPACITY_MIN,
  OVERLAY_SCALE_MAX,
  OVERLAY_SCALE_MIN,
} from "../features/overlay/overlayMetrics";
import { CreatorBadge } from "../features/profile/CreatorBadge";
import { GameActivityCard } from "../features/profile/GameActivityCard";
import { NsecQrModal } from "../features/profile/NsecQrModal";
import { QrCameraScannerModal } from "../features/profile/QrCameraScannerModal";
import { AboutAppTab } from "../features/settings/AboutAppTab";
import {
  findSettingsNavItem,
  getVisibleSettingsCategories,
  type SettingsTabId,
} from "../features/settings/settingsNavigation";
import { VideoScreenSettingsTab } from "../features/video/VideoScreenSettingsTab";
import { MicTestCard } from "../features/voice/MicTestCard";
import {
  cancelPttKeyCapture,
  exportBlackBoxZip,
  getProcessMemoryMb,
  optimizeMemory,
  startPttKeyCapture,
} from "../services/tauriBridge";
import { useAppStore } from "../store/useAppStore";
import {
  DEFAULT_NETWORK_SETTINGS,
  DEFAULT_NOSTR_RELAYS,
  type OverlayCorner,
  type OverlayDisplayMode,
  type ProcessMemoryInfo,
} from "../types/app";
import {
  processAvatarFile,
  uploadAvatarWithFallback,
} from "../utils/avatar";
import { AVATAR_PALETTE, encodeNsec, formatBytes } from "../utils/identity";
import { soundFX } from "../utils/sounds";
import { audioEngine } from "../webrtc/audioEngine";
import { UserAvatar } from "./UserAvatar";

const OVERLAY_CORNERS: Array<{
  id: OverlayCorner;
  label: string;
  positionClass: string;
}> = [
  { id: "top-left", label: "Слева сверху", positionClass: "left-2.5 top-2.5" },
  {
    id: "top-right",
    label: "Справа сверху",
    positionClass: "right-2.5 top-2.5",
  },
  {
    id: "bottom-left",
    label: "Слева снизу",
    positionClass: "bottom-2.5 left-2.5",
  },
  {
    id: "bottom-right",
    label: "Справа снизу",
    positionClass: "bottom-2.5 right-2.5",
  },
];

export function SettingsModal() {
  const open = useAppStore((s) => s.settingsOpen);
  const profile = useAppStore((s) => s.profile);
  const audioSettings = useAppStore((s) => s.audioSettings);
  const overlaySettings = useAppStore((s) => s.overlaySettings);
  const overlayTestSecondsLeft = useAppStore((s) => s.overlayTestSecondsLeft);
  const networkSettings = useAppStore((s) => s.networkSettings);
  const relays = useAppStore((s) => s.relays);
  const capturingPttKey = useAppStore((s) => s.capturingPttKey);

  const setOpen = useAppStore((s) => s.setSettingsOpen);
  const setLogoutConfirmOpen = useAppStore((s) => s.setLogoutConfirmOpen);
  const updateAudioSettings = useAppStore((s) => s.updateAudioSettings);
  const updateOverlaySettings = useAppStore((s) => s.updateOverlaySettings);
  const triggerOverlayTest = useAppStore((s) => s.triggerOverlayTest);
  const updateNetworkSettings = useAppStore((s) => s.updateNetworkSettings);
  const updateProfile = useAppStore((s) => s.updateProfile);
  const setProfileAvatar = useAppStore((s) => s.setProfileAvatar);
  const setCapturingPttKey = useAppStore((s) => s.setCapturingPttKey);
  const setUpdateModalOpen = useAppStore((s) => s.setUpdateModalOpen);
  const pushToast = useAppStore((s) => s.pushToast);

  const appVersion = useAppStore((s) => s.appVersion);
  const availableUpdate = useAppStore((s) => s.availableUpdate);
  const updateStatus = useAppStore((s) => s.updateStatus);
  const updateVersion = useAppStore((s) => s.updateVersion);
  const updateProgress = useAppStore((s) => s.updateProgress);
  const updateDownloadedBytes = useAppStore((s) => s.updateDownloadedBytes);
  const updateTotalBytes = useAppStore((s) => s.updateTotalBytes);
  const updateError = useAppStore((s) => s.updateError);
  const androidUpdateRelease = useAppStore((s) => s.androidUpdateRelease);
  const androidUpdateChecking = useAppStore((s) => s.androidUpdateChecking);
  const checkForUpdates = useAppStore((s) => s.checkForUpdates);
  const checkForAndroidUpdates = useAppStore((s) => s.checkForAndroidUpdates);

  const [tab, setTab] = useState<SettingsTabId>("profile");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const isAndroid = isAndroidPlatform();
  const hideDesktopOnly = useHideDesktopOnlyFeatures();
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([]);
  const [outputs, setOutputs] = useState<MediaDeviceInfo[]>([]);
  const [micLevelDb, setMicLevelDb] = useState(-100);

  // Локальные поля вкладки Сеть и релеи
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

  // Локальные поля вкладки Профиль и аккаунт / Система
  const [nickname, setNickname] = useState(profile?.nickname ?? "");
  const [aboutText, setAboutText] = useState(profile?.about ?? "");
  const [avatarColor, setAvatarColor] = useState(
    profile?.avatarColor ?? "#3b82f6"
  );
  const [copiedId, setCopiedId] = useState(false);
  const [showRecoveryKey, setShowRecoveryKey] = useState(false);
  const [copiedRecoveryKey, setCopiedRecoveryKey] = useState(false);
  const [qrModalOpen, setQrModalOpen] = useState(false);
  const [pcScannerOpen, setPcScannerOpen] = useState(false);
  const [linkingPc, setLinkingPc] = useState(false);
  const [pcLinkedNotice, setPcLinkedNotice] = useState<string | null>(null);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [exportingBlackBox, setExportingBlackBox] = useState(false);
  const [memoryInfo, setMemoryInfo] = useState<ProcessMemoryInfo | null>(null);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);

  const visibleCategories = getVisibleSettingsCategories(hideDesktopOnly);
  const flatVisibleTabs = visibleCategories.flatMap((c) => c.items);
  const activeTabMeta = findSettingsNavItem(tab);
  const hasAnyUpdate = isAndroid
    ? Boolean(androidUpdateRelease)
    : Boolean(availableUpdate && updateVersion);

  const loadAudioDevices = async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setInputs(devices.filter((d) => d.kind === "audioinput"));
      setOutputs(devices.filter((d) => d.kind === "audiooutput"));
    } catch (err) {
      console.warn("[Settings] enumerateDevices warning:", err);
    }
  };

  const refreshMemory = async () => {
    const info = await getProcessMemoryMb();
    setMemoryInfo(info);
  };

  useEffect(() => {
    if (hideDesktopOnly && tab === "overlay") {
      setTab("audio");
    }
  }, [hideDesktopOnly, tab]);

  useEffect(() => {
    if (!open) {
      setQrModalOpen(false);
      setPcScannerOpen(false);
      setPcLinkedNotice(null);
      setAdvancedNetworkOpen(false);
      setMobileMenuOpen(false);
      if (capturingPttKey) {
        setCapturingPttKey(false);
        void cancelPttKeyCapture();
      }
      return;
    }

    setRelaysText(networkSettings.relays.join("\n"));
    setTurnEnabled(networkSettings.turnEnabled);
    setTurnUrls(networkSettings.turnUrls);
    setTurnUsername(networkSettings.turnUsername);
    setTurnCredential(networkSettings.turnCredential);
    setForceRelay(networkSettings.forceRelay);
    setNickname(profile?.nickname ?? "");
    setAboutText(profile?.about ?? "");
    setAvatarColor(profile?.avatarColor ?? "#3b82f6");

    void loadAudioDevices();
    void refreshMemory();

    const unsubLevel = audioEngine.onMicLevel((db) => setMicLevelDb(db));
    return () => {
      unsubLevel();
    };
  }, [open, networkSettings, profile, capturingPttKey, setCapturingPttKey]);

  if (!open) return null;

  const selectTab = (next: SettingsTabId) => {
    setTab(next);
    setMobileMenuOpen(false);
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
        "Для режима Starlink / Force TURN Relay укажите хотя бы один TURN URL (turn: или turns:)",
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
    pushToast("Настройки релеев и TURN сохранены и применены", "success");
  };

  const handleResetRelays = () => {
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
    pushToast("Восстановлены стандартные Nostr-релеи и Metered TURN", "info");
  };

  const handleResetTurn = () => {
    setTurnEnabled(DEFAULT_NETWORK_SETTINGS.turnEnabled);
    setTurnUrls(DEFAULT_NETWORK_SETTINGS.turnUrls);
    setTurnUsername(DEFAULT_NETWORK_SETTINGS.turnUsername);
    setTurnCredential(DEFAULT_NETWORK_SETTINGS.turnCredential);
    setForceRelay(DEFAULT_NETWORK_SETTINGS.forceRelay);
    updateNetworkSettings({
      turnEnabled: DEFAULT_NETWORK_SETTINGS.turnEnabled,
      turnUrls: DEFAULT_NETWORK_SETTINGS.turnUrls,
      turnUsername: DEFAULT_NETWORK_SETTINGS.turnUsername,
      turnCredential: DEFAULT_NETWORK_SETTINGS.turnCredential,
      forceRelay: DEFAULT_NETWORK_SETTINGS.forceRelay,
    });
    pushToast("Восстановлен встроенный TURN-сервер Metered по умолчанию", "info");
  };

  const handleSaveProfile = () => {
    if (nickname.trim().length < 2) {
      pushToast("Никнейм должен содержать минимум 2 символа", "error");
      return;
    }
    updateProfile(nickname, avatarColor, undefined, undefined, aboutText);
    pushToast("Профиль обновлен", "success");
  };

  const handleExportBlackBox = async () => {
    if (exportingBlackBox) return;
    setExportingBlackBox(true);
    try {
      blackBox.flushPendingForExport();
      const savedPath = await exportBlackBoxZip(
        isAndroidPlatform() ? "android" : profile?.nickname
      );
      if (isAndroidPlatform()) {
        const shared = shareAndroidDiagnosticFile(savedPath);
        pushToast(
          shared
            ? "Архив чёрного ящика готов к отправке"
            : `Чёрный ящик сохранён: ${savedPath}`,
          "success"
        );
      } else {
        const fileName = savedPath.split(/[\\/]/).pop() ?? savedPath;
        pushToast(`Чёрный ящик сохранён на Рабочий стол: ${fileName}`, "success");
      }
    } catch (err) {
      pushToast(
        err instanceof Error
          ? err.message
          : "Не удалось выгрузить чёрный ящик",
        "error"
      );
    } finally {
      setExportingBlackBox(false);
    }
  };

  const handleAvatarFileSelected = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    setUploadingAvatar(true);
    try {
      const processed = await processAvatarFile(file);
      const { url, hosted, provider, isAnimated } =
        await uploadAvatarWithFallback(processed, profile?.nostrSecretKeyHex);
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
      pushToast(
        err instanceof Error ? err.message : "Не удалось загрузить аватар",
        "error"
      );
    } finally {
      setUploadingAvatar(false);
    }
  };

  const handleTogglePttCapture = async () => {
    if (capturingPttKey) {
      setCapturingPttKey(false);
      await cancelPttKeyCapture();
    } else {
      setCapturingPttKey(true);
      await startPttKeyCapture();
    }
  };

  const handleOptimizeRam = async () => {
    await optimizeMemory();
    await refreshMemory();
    pushToast("Рабочий набор ОЗУ оптимизирован", "success");
  };

  const micPercent = Math.max(
    0,
    Math.min(100, Math.round(((micLevelDb + 75) / 65) * 100))
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-2 backdrop-blur-sm sm:p-4">
      <div className="flex h-[92dvh] w-full max-w-[880px] flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-[#14171c] shadow-2xl md:h-[660px] md:max-h-[88vh]">
        {/* Шапка окна настроек */}
        <div className="flex shrink-0 items-center justify-between border-b border-white/[0.06] px-4 py-3.5 sm:px-5 sm:py-4">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-sm font-semibold text-zinc-100">
              Настройки Andromeda
            </h2>
            <span className="shrink-0 rounded-md border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] font-medium text-zinc-400">
              v{appVersion}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label="Закрыть настройки"
            className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Адаптивный корпус: вертикальная полоса сверху на узких экранах (< 768px), двухколоночная Discord-сетка на ПК (>= 768px) */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
          {/* Мобильная / узкая верхняя навигация (занимает 100% ширины, не сжимает контент сбоку) */}
          <div className="shrink-0 border-b border-white/[0.06] bg-[#101318] md:hidden">
            {/* Выпадающий переключатель категорий в стиле Discord */}
            <div className="flex items-center justify-between gap-2 px-3 pt-2.5 pb-1.5">
              <button
                type="button"
                aria-expanded={mobileMenuOpen}
                onClick={() => setMobileMenuOpen((v) => !v)}
                className="flex min-h-[36px] min-w-0 flex-1 items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-[#14171c] px-3 py-1.5 text-left transition active:bg-white/[0.06]"
              >
                <div className="min-w-0">
                  <div className="truncate text-[9px] font-semibold uppercase tracking-wider text-zinc-500">
                    {activeTabMeta?.category.title ?? "НАСТРОЙКИ"}
                  </div>
                  <div className="truncate text-xs font-semibold text-zinc-100">
                    {activeTabMeta?.item.label ?? "Профиль и аккаунт"}
                  </div>
                </div>
                <ChevronDown
                  className={`h-4 w-4 shrink-0 text-zinc-400 transition-transform duration-150 ${
                    mobileMenuOpen ? "rotate-180 text-zinc-200" : ""
                  }`}
                />
              </button>
            </div>

            {mobileMenuOpen && (
              <div className="max-h-64 space-y-2.5 overflow-y-auto border-t border-white/[0.06] bg-[#0d0f12] px-3 py-2.5">
                {visibleCategories.map((category, catIdx) => (
                  <div
                    key={category.id}
                    className={
                      catIdx > 0 ? "border-t border-white/[0.05] pt-2" : ""
                    }
                  >
                    <div className="mb-1 px-2 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      {category.title}
                    </div>
                    <div className="space-y-1">
                      {category.items.map(({ id, label, icon: Icon }) => {
                        const isActive = tab === id;
                        return (
                          <button
                            key={id}
                            type="button"
                            onClick={() => selectTab(id)}
                            className={`flex min-h-[40px] w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs font-medium transition ${
                              isActive
                                ? "bg-[#3b82f6]/15 text-white ring-1 ring-[#3b82f6]/40"
                                : "text-zinc-400 active:bg-white/[0.05]"
                            }`}
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <Icon
                                className={`h-3.5 w-3.5 shrink-0 ${
                                  isActive ? "text-[#3b82f6]" : "text-zinc-500"
                                }`}
                              />
                              <span className="truncate">{label}</span>
                            </span>
                            {id === "about" && hasAnyUpdate && (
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

            {/* Горизонтальная прокручиваемая полоса вкладок для переключения в 1 клик */}
            <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto px-3 pb-2.5 pt-1">
              {flatVisibleTabs.map(({ id, shortLabel, icon: Icon }) => {
                const isActive = tab === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => selectTab(id)}
                    className={`relative inline-flex min-h-[36px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-medium transition ${
                      isActive
                        ? "bg-[#3b82f6] text-white shadow-sm"
                        : "border border-white/[0.06] bg-[#14171c] text-zinc-400 active:bg-white/[0.06]"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    <span>{shortLabel}</span>
                    {id === "about" && hasAnyUpdate && (
                      <span className="h-2 w-2 shrink-0 rounded-full bg-[#10b981]" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Левое меню в стиле Discord с 4 категориями (только ПК >= 768px) */}
          <nav
            aria-label="Разделы настроек"
            className="hidden w-56 shrink-0 flex-col overflow-y-auto border-r border-white/[0.06] bg-[#101318] p-3 md:flex"
          >
            {visibleCategories.map((category, catIdx) => (
              <div
                key={category.id}
                className={
                  catIdx > 0
                    ? "mt-3 border-t border-white/[0.06] pt-3"
                    : ""
                }
              >
                <div className="mb-1.5 px-2.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                  {category.title}
                </div>
                <div className="space-y-0.5">
                  {category.items.map(({ id, label, icon: Icon }) => {
                    const isActive = tab === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => selectTab(id)}
                        className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left text-xs font-medium transition ${
                          isActive
                            ? "bg-[#3b82f6]/15 text-white ring-1 ring-[#3b82f6]/40"
                            : "text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200"
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Icon
                            className={`h-3.5 w-3.5 shrink-0 ${
                              isActive ? "text-[#3b82f6]" : "text-zinc-500"
                            }`}
                          />
                          <span className="truncate">{label}</span>
                        </span>
                        {id === "overlay" && overlaySettings.enabled && (
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#10b981]" />
                        )}
                        {id === "about" && hasAnyUpdate && (
                          <span className="relative flex h-2 w-2 shrink-0">
                            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#10b981] opacity-75" />
                            <span className="relative inline-flex h-2 w-2 rounded-full bg-[#10b981]" />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </nav>

          {/* Правая область контента (100% ширины на мобильных, без горизонтального скролла) */}
          <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden p-4 sm:p-5">
            {/* Заголовок активного раздела в стиле Discord */}
            {activeTabMeta && (
              <div className="mb-4 flex items-center justify-between border-b border-white/[0.06] pb-3">
                <div className="min-w-0">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    {activeTabMeta.category.title}
                  </div>
                  <h3 className="mt-0.5 truncate text-sm font-semibold text-zinc-100">
                    {activeTabMeta.item.label}
                  </h3>
                </div>
              </div>
            )}

            {/* 1. ПРОФИЛЬ И АККАУНТ */}
            {tab === "profile" && profile && (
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
                        void navigator.clipboard.writeText(profile.userId);
                        setCopiedId(true);
                        window.setTimeout(() => setCopiedId(false), 1_500);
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
                          Загрузите любой GIF, анимированный WebP, PNG или JPG до
                          3 МБ — живые GIF сохраняют анимацию и мгновенно
                          синхронизируются с друзьями по Nostr.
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
                        Сохраните этот секретный ключ (nsec), чтобы войти в свой
                        профиль с живой аватаркой и контактами на любом устройстве.
                        Никому его не передавайте.
                      </p>
                    </div>
                  </div>

                  {(() => {
                    const nsec = encodeNsec(profile.nostrSecretKeyHex);
                    return (
                      <div className="space-y-2.5">
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                          <input
                            type={showRecoveryKey ? "text" : "password"}
                            readOnly
                            value={nsec}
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
                                void navigator.clipboard.writeText(nsec);
                                setCopiedRecoveryKey(true);
                                pushToast(
                                  "Секретный ключ nsec скопирован",
                                  "success"
                                );
                                window.setTimeout(
                                  () => setCopiedRecoveryKey(false),
                                  2_000
                                );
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

                        <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-amber-500/20 bg-amber-500/[0.06] px-3 py-2.5">
                          <div className="min-w-0 flex-1 text-[11px] text-zinc-300">
                            <span className="font-medium text-amber-200">
                              {isAndroid || hideDesktopOnly
                                ? "Вход по QR-коду (телефон ↔ ПК):"
                                : "Вход с телефона (Android):"}
                            </span>{" "}
                            <span className="text-zinc-400">
                              {isAndroid || hideDesktopOnly
                                ? "покажите QR ключа или отсканируйте код на экране входа ПК"
                                : "откройте защищённый QR-код ключа nsec"}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => setQrModalOpen(true)}
                              className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-amber-500/35 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-200 transition hover:bg-amber-500/25"
                            >
                              <QrCode className="h-3.5 w-3.5" />
                              Показать QR
                            </button>
                            {(isAndroid || hideDesktopOnly) && (
                              <button
                                type="button"
                                disabled={linkingPc}
                                onClick={() => {
                                  setPcLinkedNotice(null);
                                  setPcScannerOpen(true);
                                }}
                                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-[#3b82f6]/40 bg-[#3b82f6]/15 px-3 py-1.5 text-xs font-semibold text-blue-200 transition hover:bg-[#3b82f6]/25 disabled:opacity-50"
                              >
                                {linkingPc ? (
                                  <>
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                    Подключение...
                                  </>
                                ) : (
                                  <>
                                    <Camera className="h-3.5 w-3.5" />
                                    Подключить ПК (сканировать QR)
                                  </>
                                )}
                              </button>
                            )}
                          </div>
                        </div>

                        {pcLinkedNotice && (
                          <div className="rounded-xl border border-[#10b981]/35 bg-[#10b981]/15 px-3 py-2 text-xs font-medium text-emerald-200">
                            {pcLinkedNotice}
                          </div>
                        )}

                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-3">
                          <span className="text-[11px] text-zinc-500">
                            Завершить текущую сессию на этом устройстве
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
                    );
                  })()}
                </div>
              </div>
            )}

            {/* 2. ЗВУК И ГОЛОС */}
            {tab === "audio" && (
              <div className="space-y-4">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <div className="mb-1.5 flex items-center justify-between">
                      <label className="text-xs font-medium text-zinc-300">
                        Микрофон
                      </label>
                      <button
                        type="button"
                        onClick={() => void loadAudioDevices()}
                        className="text-[11px] text-zinc-500 transition hover:text-zinc-200"
                      >
                        <RefreshCw className="inline h-3 w-3" />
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
                      className="w-full rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-[#3b82f6]"
                    >
                      <option value="default">По умолчанию (система)</option>
                      {inputs.map((d) => (
                        <option key={d.deviceId} value={d.deviceId}>
                          {d.label || `Микрофон (${d.deviceId.slice(0, 6)})`}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-zinc-300">
                      Наушники / Динамики
                    </label>
                    <select
                      value={audioSettings.outputDeviceId}
                      onChange={(e) =>
                        void updateAudioSettings({
                          outputDeviceId: e.target.value,
                        })
                      }
                      className="w-full rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-[#3b82f6]"
                    >
                      <option value="default">По умолчанию (система)</option>
                      {outputs.map((d) => (
                        <option key={d.deviceId} value={d.deviceId}>
                          {d.label || `Выход (${d.deviceId.slice(0, 6)})`}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* Громкость и отключение системных звуков интерфейса Andromeda */}
                <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-3.5">
                  <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
                    <div>
                      <div className="flex items-center gap-2 text-xs font-medium text-zinc-100">
                        <Bell className="h-3.5 w-3.5 text-[#3b82f6]" />
                        Звуки интерфейса Andromeda
                      </div>
                      <p className="mt-0.5 text-[11px] text-zinc-500">
                        Гудки, входящий звонок, сброс, вход/выход, запуск стрима
                        и сообщения. Не влияет на голос собеседников.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        void updateAudioSettings({
                          uiSoundsMuted: !audioSettings.uiSoundsMuted,
                        })
                      }
                      className={`inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition ${
                        audioSettings.uiSoundsMuted
                          ? "border-rose-500/40 bg-rose-500/15 text-rose-300 hover:bg-rose-500/25"
                          : "border-white/[0.08] bg-[#14171c] text-zinc-200 hover:border-white/[0.16] hover:bg-white/[0.06]"
                      }`}
                    >
                      {audioSettings.uiSoundsMuted ? (
                        <>
                          <VolumeX className="h-3.5 w-3.5" />
                          Звуки интерфейса отключены
                        </>
                      ) : (
                        <>
                          <Volume2 className="h-3.5 w-3.5 text-[#10b981]" />
                          Отключить все звуки интерфейса
                        </>
                      )}
                    </button>
                  </div>

                  <div className="border-t border-white/[0.06] pt-3">
                    <div className="mb-2 flex items-center justify-between text-[11px]">
                      <span className="text-zinc-400">
                        Громкость звуков приложения
                      </span>
                      <span className="font-mono font-semibold text-zinc-200">
                        {audioSettings.uiSoundsMuted
                          ? "Выкл"
                          : `${audioSettings.uiSoundsVolume}%`}
                      </span>
                    </div>
                    <div className="flex items-center gap-3">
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
                        className={`sparta-range flex-1 ${
                          audioSettings.uiSoundsMuted ? "opacity-45" : ""
                        }`}
                      />
                      <button
                        type="button"
                        onClick={() => {
                          const played = soundFX.playTestSound();
                          if (!played) {
                            pushToast(
                              "Звуки интерфейса отключены или громкость на 0%",
                              "info"
                            );
                          }
                        }}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-white/[0.08] bg-[#14171c] px-3 py-1.5 text-[11px] font-medium text-zinc-200 transition hover:border-[#3b82f6]/50 hover:bg-[#3b82f6]/15 hover:text-white"
                      >
                        <Volume2 className="h-3.5 w-3.5 text-[#3b82f6]" />
                        Проверить звук
                      </button>
                    </div>
                  </div>
                </div>

                <div>
                  <label className="mb-2 block text-xs font-medium text-zinc-300">
                    Битрейт голоса (Opus, 48 kHz, 10ms, FEC)
                  </label>
                  <div className="grid grid-cols-3 gap-2">
                    {([64, 96, 128] as const).map((kbps) => (
                      <button
                        key={kbps}
                        type="button"
                        onClick={() =>
                          void updateAudioSettings({ opusBitrateKbps: kbps })
                        }
                        className={`rounded-xl border py-2 font-mono text-xs font-medium transition ${
                          audioSettings.opusBitrateKbps === kbps
                            ? "border-[#3b82f6] bg-[#3b82f6]/15 text-white"
                            : "border-white/[0.06] bg-[#0d0f12] text-zinc-400 hover:border-white/[0.12]"
                        }`}
                      >
                        {kbps} kbps
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-2 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-3.5">
                  <div className="mb-1 text-[11px] font-medium uppercase tracking-wider text-zinc-500">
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
                      className="flex cursor-pointer items-center justify-between gap-3 py-1 text-xs text-zinc-200"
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
                        className="h-4 w-4 shrink-0 accent-[#10b981]"
                      />
                    </label>
                  ))}

                  {audioSettings.noiseGateEnabled && !audioSettings.pttEnabled && (
                    <div className="mt-2 border-t border-white/[0.06] pt-3">
                      <div className="mb-1.5 flex items-center justify-between text-[11px]">
                        <span className="text-zinc-400">
                          Порог срабатывания Noise Gate
                        </span>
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

                <MicTestCard
                  audioSettings={audioSettings}
                  onNotify={pushToast}
                />

                {!hideDesktopOnly && (
                  <div className="rounded-xl border border-white/[0.06] bg-[#0d0f12] p-3.5">
                    <label className="flex cursor-pointer items-center justify-between gap-3">
                      <div>
                        <div className="flex items-center gap-2 text-xs font-medium text-zinc-100">
                          <Keyboard className="h-4 w-4 text-[#3b82f6]" />
                          Режим Push-to-Talk (нативный Win32-хук поверх игр)
                        </div>
                        <p className="mt-0.5 text-[11px] text-zinc-500">
                          Работает в полноэкранных DirectX/Vulkan играх,
                          поддерживает Mouse4/Mouse5 и Alt/Ctrl/CapsLock
                        </p>
                      </div>
                      <input
                        type="checkbox"
                        checked={audioSettings.pttEnabled}
                        onChange={(e) =>
                          void updateAudioSettings({
                            pttEnabled: e.target.checked,
                          })
                        }
                        className="h-4 w-4 shrink-0 accent-[#3b82f6]"
                      />
                    </label>

                    {audioSettings.pttEnabled && (
                      <div className="mt-3.5 space-y-3 border-t border-white/[0.06] pt-3.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs text-zinc-300">
                            Клавиша активации
                          </span>
                          <button
                            type="button"
                            onClick={() => void handleTogglePttCapture()}
                            className={`rounded-lg border px-3 py-1.5 font-mono text-xs font-semibold transition ${
                              capturingPttKey
                                ? "animate-pulse border-[#10b981] bg-[#10b981]/20 text-[#10b981]"
                                : "border-white/[0.1] bg-[#14171c] text-zinc-100 hover:border-[#3b82f6]"
                            }`}
                          >
                            {capturingPttKey
                              ? "Нажмите любую клавишу / Mouse4..."
                              : audioSettings.pttKeyLabel}
                          </button>
                        </div>

                        <div>
                          <div className="mb-1 flex justify-between text-[11px]">
                            <span className="text-zinc-400">
                              Задержка отпускания (чтобы не обрезать конец
                              слова)
                            </span>
                            <span className="font-mono text-zinc-300">
                              {audioSettings.pttReleaseDelayMs} мс
                            </span>
                          </div>
                          <input
                            type="range"
                            min={0}
                            max={400}
                            step={20}
                            value={audioSettings.pttReleaseDelayMs}
                            onChange={(e) =>
                              void updateAudioSettings({
                                pttReleaseDelayMs: Number(e.target.value),
                              })
                            }
                            className="sparta-range w-full"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* 3. ВИДЕО И ЭКРАН */}
            {tab === "video" && (
              <VideoScreenSettingsTab hideDesktopOnly={hideDesktopOnly} />
            )}

            {/* 4. ИГРОВОЙ ОВЕРЛЕЙ И ИНДИКАТОР АКТИВНОСТИ (только ПК) */}
            {!hideDesktopOnly && tab === "overlay" && (
              <div className="space-y-4">
                {/* Главный тумблер + кнопка теста 5 сек */}
                <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
                        <Gamepad2 className="h-4 w-4 text-[#10b981]" />
                        Включить игровой оверлей
                      </div>
                      <p className="mt-1 text-[11px] leading-relaxed text-zinc-500">
                        Прозрачный click-through виджет голосовой комнаты поверх
                        игр. Автоматически появляется во время звонка, когда
                        Andromeda свёрнута или перекрыта игрой, и скрывается при
                        выходе из звонка.
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={overlaySettings.enabled}
                      onClick={() =>
                        updateOverlaySettings({
                          enabled: !overlaySettings.enabled,
                        })
                      }
                      className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition ${
                        overlaySettings.enabled ? "bg-[#10b981]" : "bg-zinc-700"
                      }`}
                    >
                      <span
                        className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition ${
                          overlaySettings.enabled
                            ? "translate-x-6"
                            : "translate-x-1"
                        }`}
                      />
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-3">
                    <span className="text-[11px] text-zinc-400">
                      Клики мыши проходят сквозь виджет прямо в игру
                    </span>
                    <button
                      type="button"
                      onClick={triggerOverlayTest}
                      className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition ${
                        overlayTestSecondsLeft > 0
                          ? "border border-[#10b981]/40 bg-[#10b981]/15 text-[#34d399]"
                          : "bg-[#3b82f6] text-white hover:bg-blue-500"
                      }`}
                    >
                      <Eye className="h-3.5 w-3.5" />
                      {overlayTestSecondsLeft > 0
                        ? `Тест оверлея (${overlayTestSecondsLeft} с)`
                        : "Тест оверлея (5 сек)"}
                    </button>
                  </div>
                </div>

                {/* Индикатор игровой активности */}
                <GameActivityCard />

                {/* Визуальный выбор угла экрана + отступы X/Y */}
                <div className="space-y-3.5 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-4">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-zinc-200">
                      Расположение на экране
                    </span>
                    <span className="font-mono text-[11px] text-zinc-400">
                      {
                        OVERLAY_CORNERS.find(
                          (c) => c.id === overlaySettings.corner
                        )?.label
                      }
                    </span>
                  </div>

                  {/* Интерактивная схема монитора с 4 кликабельными углами */}
                  <div className="flex flex-col items-center">
                    <div className="relative h-40 w-full rounded-xl border-2 border-white/[0.1] bg-gradient-to-br from-[#121826] via-[#0d111a] to-[#0a0d14] shadow-inner">
                      <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                        <span className="rounded-lg border border-white/[0.05] bg-white/[0.02] px-3 py-1 font-mono text-[10px] uppercase tracking-widest text-zinc-600">
                          Экран игры
                        </span>
                      </div>

                      {OVERLAY_CORNERS.map((corner) => {
                        const active = overlaySettings.corner === corner.id;
                        return (
                          <button
                            key={corner.id}
                            type="button"
                            onClick={() =>
                              updateOverlaySettings({ corner: corner.id })
                            }
                            className={`absolute ${corner.positionClass} flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition ${
                              active
                                ? "border-[#10b981] bg-[#10b981]/20 text-emerald-100 shadow-[0_0_16px_rgba(16,185,129,0.28)]"
                                : "border-white/[0.1] bg-[#14171c]/85 text-zinc-400 hover:border-white/[0.25] hover:text-zinc-200"
                            }`}
                          >
                            <span
                              className={`h-2.5 w-2.5 rounded-full ${
                                active
                                  ? "bg-[#10b981] ring-2 ring-[#10b981]/40"
                                  : "bg-zinc-600"
                              }`}
                            />
                            {corner.label}
                          </button>
                        );
                      })}
                    </div>
                    <div className="h-2.5 w-16 rounded-b-lg bg-white/[0.08]" />
                    <div className="h-1 w-28 rounded-full bg-white/[0.06]" />
                  </div>

                  <div className="grid grid-cols-1 gap-4 pt-1 sm:grid-cols-2">
                    <div>
                      <div className="mb-1.5 flex justify-between text-[11px]">
                        <span className="text-zinc-400">Отступ X (гориз.)</span>
                        <span className="font-mono text-zinc-200">
                          {overlaySettings.offsetX}px
                        </span>
                      </div>
                      <input
                        type="range"
                        min={8}
                        max={64}
                        step={2}
                        value={overlaySettings.offsetX}
                        onChange={(e) =>
                          updateOverlaySettings({
                            offsetX: Number(e.target.value),
                          })
                        }
                        className="sparta-range w-full"
                      />
                    </div>
                    <div>
                      <div className="mb-1.5 flex justify-between text-[11px]">
                        <span className="text-zinc-400">Отступ Y (верт.)</span>
                        <span className="font-mono text-zinc-200">
                          {overlaySettings.offsetY}px
                        </span>
                      </div>
                      <input
                        type="range"
                        min={8}
                        max={64}
                        step={2}
                        value={overlaySettings.offsetY}
                        onChange={(e) =>
                          updateOverlaySettings({
                            offsetY: Number(e.target.value),
                          })
                        }
                        className="sparta-range w-full"
                      />
                    </div>
                  </div>
                </div>

                {/* Режим отображения, размер и прозрачность */}
                <div className="space-y-4 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-4">
                  <div>
                    <label className="mb-2 block text-xs font-medium text-zinc-300">
                      Режим отображения участников
                    </label>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {(
                        [
                          { id: "all", label: "Показывать всех в комнате" },
                          { id: "speaking", label: "Только говорящих сейчас" },
                        ] as Array<{ id: OverlayDisplayMode; label: string }>
                      ).map((mode) => (
                        <button
                          key={mode.id}
                          type="button"
                          onClick={() =>
                            updateOverlaySettings({ displayMode: mode.id })
                          }
                          className={`rounded-xl border px-3 py-2 text-xs font-medium transition ${
                            overlaySettings.displayMode === mode.id
                              ? "border-[#3b82f6] bg-[#3b82f6]/15 text-white"
                              : "border-white/[0.06] bg-[#14171c] text-zinc-400 hover:border-white/[0.14]"
                          }`}
                        >
                          {mode.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="min-w-0">
                      <div className="mb-2 flex h-7 items-center justify-between gap-2 text-xs">
                        <span className="truncate font-medium text-zinc-300">
                          Размер виджета
                        </span>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <span className="font-mono font-semibold text-[#10b981]">
                            {overlaySettings.scalePercent}%
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              updateOverlaySettings({
                                scalePercent: 100,
                                scale: "normal",
                              })
                            }
                            disabled={overlaySettings.scalePercent === 100}
                            title="Сбросить масштаб на 100%"
                            className="rounded-md border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] leading-none text-zinc-300 transition hover:bg-white/[0.1] disabled:cursor-default disabled:opacity-40"
                          >
                            100%
                          </button>
                        </div>
                      </div>
                      <input
                        type="range"
                        min={OVERLAY_SCALE_MIN}
                        max={OVERLAY_SCALE_MAX}
                        step={1}
                        value={overlaySettings.scalePercent}
                        onChange={(e) => {
                          const pct = Number(e.target.value);
                          updateOverlaySettings({
                            scalePercent: pct,
                            scale: pct < 90 ? "compact" : "normal",
                          });
                        }}
                        className="sparta-range block w-full"
                      />
                      <div className="relative mt-1 h-3.5 font-mono text-[10px] text-zinc-500">
                        <span className="absolute left-0 top-0">80%</span>
                        <span className="absolute left-[40%] top-0 -translate-x-1/2">
                          100%
                        </span>
                        <span className="absolute right-0 top-0">130%</span>
                      </div>
                    </div>

                    <div className="min-w-0">
                      <div className="mb-2 flex h-7 items-center justify-between gap-2 text-xs">
                        <span className="truncate font-medium text-zinc-300">
                          Прозрачность фона
                        </span>
                        <span className="shrink-0 font-mono font-semibold text-zinc-200">
                          {overlaySettings.opacity}%
                        </span>
                      </div>
                      <input
                        type="range"
                        min={OVERLAY_OPACITY_MIN}
                        max={OVERLAY_OPACITY_MAX}
                        step={1}
                        value={overlaySettings.opacity}
                        onChange={(e) =>
                          updateOverlaySettings({
                            opacity: Number(e.target.value),
                          })
                        }
                        className="sparta-range block w-full"
                      />
                      <div className="mt-1 flex h-3.5 items-center justify-between font-mono text-[10px] text-zinc-500">
                        <span>0%</span>
                        <span>50%</span>
                        <span>100%</span>
                      </div>
                    </div>
                  </div>

                  {/* Мини-превью капсулы с живой аватаркой, реальной прозрачностью и честным HiDPI-рендером */}
                  {profile &&
                    (() => {
                      const m = computeOverlayCapsuleMetrics(
                        overlaySettings.scalePercent,
                        overlaySettings.opacity,
                        { applyResolutionFactor: false }
                      );
                      const monitorResFactor = computeOverlayResolutionFactor();
                      const screenH =
                        typeof window !== "undefined" &&
                        window.screen?.height > 0
                          ? Math.round(window.screen.height)
                          : 1080;
                      const borderColor = `rgba(16, 185, 129, ${
                        m.bgAlpha > 0.05 ? 0.85 : 0.72
                      })`;
                      return (
                        <div
                          className="relative flex min-h-[82px] flex-wrap items-center justify-between gap-3 overflow-hidden rounded-xl border border-white/[0.08] px-3.5 py-2.5"
                          style={{
                            backgroundImage:
                              "radial-gradient(circle at 75% 50%, rgba(59, 130, 246, 0.34), transparent 55%), radial-gradient(circle at 25% 50%, rgba(16, 185, 129, 0.22), transparent 55%), repeating-conic-gradient(#1f2937 0% 25%, #131a26 0% 50%)",
                            backgroundSize: "100% 100%, 100% 100%, 16px 16px",
                          }}
                        >
                          <div className="min-w-0 shrink-0">
                            <div className="text-[11px] font-medium text-zinc-200 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">
                              Превью капсулы ({m.userScalePercent}%)
                            </div>
                            <div className="mt-0.5 font-mono text-[10px] text-zinc-300/80 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">
                              Фон {overlaySettings.opacity}% · экран {screenH}p
                              (×{monitorResFactor.toFixed(2)})
                            </div>
                          </div>
                          <div
                            className="flex shrink-0 items-center rounded-full border-solid"
                            style={{
                              gap: `${m.gapPx}px`,
                              paddingTop: `${m.padY}px`,
                              paddingBottom: `${m.padY}px`,
                              paddingLeft: `${m.padLeft}px`,
                              paddingRight: `${m.padRight}px`,
                              borderWidth: `${m.borderPx}px`,
                              borderColor,
                              backgroundColor: `rgba(11, 24, 22, ${m.bgAlpha})`,
                              backdropFilter:
                                m.backdropBlurPx > 0
                                  ? `blur(${m.backdropBlurPx}px)`
                                  : "none",
                              boxShadow: `0 0 14px rgba(16, 185, 129, ${(
                                0.2 +
                                0.22 * m.bgAlpha
                              ).toFixed(3)})`,
                              WebkitFontSmoothing: "antialiased",
                              textRendering: "optimizeLegibility",
                            }}
                          >
                            <div
                              className="shrink-0 rounded-full"
                              style={{
                                width: `${m.avatarPx}px`,
                                height: `${m.avatarPx}px`,
                                boxShadow: `0 0 0 ${m.ringPx}px #10b981`,
                              }}
                            >
                              <UserAvatar
                                nickname={profile.nickname}
                                avatarColor={profile.avatarColor}
                                avatarUrl={profile.avatarUrl}
                                hiDpi
                                className="h-full w-full text-xs"
                              />
                            </div>
                            <span
                              className="max-w-[160px] truncate font-semibold text-emerald-50"
                              style={{
                                fontSize: `${m.fontPx}px`,
                                lineHeight: 1.25,
                                textShadow:
                                  "0 1px 3px rgba(0, 0, 0, 0.95), 0 0 6px rgba(0, 0, 0, 0.65)",
                              }}
                            >
                              {profile.nickname}
                            </span>
                          </div>
                        </div>
                      );
                    })()}
                </div>
              </div>
            )}

            {/* 5. СЕТЬ И РЕЛЕИ */}
            {tab === "network" && (
              <div className="space-y-4">
                <NetworkStatusSummary
                  relays={relays}
                  turnEnabled={turnEnabled}
                  forceRelay={forceRelay}
                />

                <div className="overflow-hidden rounded-xl border border-white/[0.06] bg-[#0d0f12]">
                  <button
                    type="button"
                    aria-expanded={advancedNetworkOpen}
                    onClick={() => setAdvancedNetworkOpen((v) => !v)}
                    className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition hover:bg-white/[0.03]"
                  >
                    <div>
                      <div className="text-xs font-semibold text-zinc-200">
                        Расширенные настройки сети
                      </div>
                      <p className="mt-0.5 text-[11px] text-zinc-500">
                        Список Nostr-релеев, серверы TURN/STUN и режим Starlink
                        / CGNAT
                      </p>
                    </div>
                    <ChevronDown
                      className={`h-4 w-4 shrink-0 text-zinc-400 transition-transform duration-200 ${
                        advancedNetworkOpen ? "rotate-180 text-zinc-200" : ""
                      }`}
                    />
                  </button>

                  {advancedNetworkOpen && (
                    <div className="space-y-4 border-t border-white/[0.06] p-4">
                      {/* Бессерверный сигналинг Nostr */}
                      <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#14171c]/60 p-3.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <div className="text-xs font-semibold text-zinc-200">
                              Бессерверный сигналинг Nostr (NIP-44 E2E)
                            </div>
                            <p className="mt-0.5 text-[11px] text-zinc-500">
                              Работает автоматически без своего сервера. Все
                              сигналы зашифрованы ключами secp256k1.
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={handleResetRelays}
                            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.03] px-2.5 py-1 text-[11px] text-zinc-300 transition hover:bg-white/[0.07]"
                          >
                            <RotateCcw className="h-3 w-3" />
                            По умолчанию
                          </button>
                        </div>

                        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                          {relays.map((r) => (
                            <div
                              key={r.url}
                              className="flex items-center justify-between rounded-lg border border-white/[0.05] bg-[#0d0f12] px-2.5 py-1.5 text-[11px]"
                            >
                              <span className="flex min-w-0 items-center gap-1.5">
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
                              <span className="ml-2 shrink-0 font-mono text-[10px] text-zinc-500">
                                {r.latencyMs !== null
                                  ? `${r.latencyMs}ms`
                                  : "—"}
                              </span>
                            </div>
                          ))}
                        </div>

                        <div>
                          <label className="mb-1 block text-[11px] text-zinc-400">
                            Список WebSocket-релеев (по одному на строку,
                            опционально)
                          </label>
                          <textarea
                            rows={3}
                            value={relaysText}
                            onChange={(e) => setRelaysText(e.target.value)}
                            className="w-full rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3 py-2 font-mono text-[11px] text-zinc-100 outline-none focus:border-[#3b82f6]"
                          />
                        </div>
                      </div>

                      {/* Резервный TURN / STUN */}
                      <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#14171c]/60 p-3.5">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div>
                            <div className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
                              <Shield className="h-3.5 w-3.5 text-[#3b82f6]" />
                              Серверы TURN / STUN (Starlink / Symmetric NAT /
                              мобильная сеть)
                            </div>
                            <p className="mt-0.5 text-[11px] text-zinc-500">
                              Включён по умолчанию (Metered TURN + публичные
                              STUN): WebRTC параллельно собирает прямые P2P и
                              TURN-кандидаты, выбирая быстрый маршрут в
                              локальной сети или надёжный TURN за Starlink /
                              CGNAT.
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={handleResetTurn}
                            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.03] px-2.5 py-1 text-[11px] text-zinc-300 transition hover:bg-white/[0.07]"
                          >
                            <RotateCcw className="h-3 w-3" />
                            По умолчанию
                          </button>
                        </div>

                        <label className="flex cursor-pointer items-center justify-between gap-3 pt-1 text-xs text-zinc-200">
                          <span>
                            Включить резервный TURN (Metered.ca / Cloudflare
                            TURN)
                          </span>
                          <input
                            type="checkbox"
                            checked={turnEnabled}
                            onChange={(e) => setTurnEnabled(e.target.checked)}
                            className="h-4 w-4 shrink-0 accent-[#3b82f6]"
                          />
                        </label>

                        {turnEnabled && (
                          <div className="space-y-2.5 pt-1">
                            <div>
                              <label className="mb-1 block text-[11px] text-zinc-400">
                                TURN URLs (через запятую или с новой строки)
                              </label>
                              <textarea
                                rows={2}
                                value={turnUrls}
                                onChange={(e) => setTurnUrls(e.target.value)}
                                placeholder="turn:standard.relay.metered.ca:80, turns:standard.relay.metered.ca:443?transport=tcp"
                                className="w-full rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3 py-2 font-mono text-[11px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-[#3b82f6]"
                              />
                            </div>
                            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                              <div>
                                <label className="mb-1 block text-[11px] text-zinc-400">
                                  Username
                                </label>
                                <input
                                  type="text"
                                  value={turnUsername}
                                  onChange={(e) =>
                                    setTurnUsername(e.target.value)
                                  }
                                  className="w-full rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-[#3b82f6]"
                                />
                              </div>
                              <div>
                                <label className="mb-1 block text-[11px] text-zinc-400">
                                  Credential / Password
                                </label>
                                <input
                                  type="password"
                                  value={turnCredential}
                                  onChange={(e) =>
                                    setTurnCredential(e.target.value)
                                  }
                                  className="w-full rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-[#3b82f6]"
                                />
                              </div>
                            </div>
                          </div>
                        )}

                        <label className="flex cursor-pointer items-start justify-between gap-3 border-t border-white/[0.06] pt-3 text-xs text-zinc-200">
                          <div>
                            <div className="font-medium text-zinc-200">
                              Режим совместимости со Starlink / CGNAT (Force
                              TURN Relay)
                            </div>
                            <p className="mt-0.5 text-[11px] text-zinc-500">
                              Принудительно передаёт{" "}
                              <span className="font-mono text-zinc-400">
                                iceTransportPolicy: &apos;relay&apos;
                              </span>{" "}
                              и маршрутизирует звонок через ваш TURN-сервер без
                              потерь при смене спутника или Symmetric NAT.
                            </p>
                          </div>
                          <input
                            type="checkbox"
                            checked={forceRelay}
                            onChange={(e) => {
                              const next = e.target.checked;
                              setForceRelay(next);
                              if (next && !turnEnabled) {
                                setTurnEnabled(true);
                              }
                            }}
                            className="mt-0.5 h-4 w-4 shrink-0 accent-amber-500"
                          />
                        </label>
                      </div>

                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={handleSaveNetwork}
                          className="rounded-xl bg-[#3b82f6] px-4 py-2 text-xs font-semibold text-white transition hover:bg-blue-500"
                        >
                          Сохранить настройки сети
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* 6. СИСТЕМА И ДИАГНОСТИКА */}
            {tab === "system" && (
              <div className="space-y-4">
                {!hideDesktopOnly && (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-4">
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#10b981]/15 text-[#10b981]">
                        <Cpu className="h-4 w-4" />
                      </div>
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-zinc-200">
                          Контроль и оптимизация ОЗУ (Ядро Rust / Tauri v2)
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] text-zinc-400">
                          {memoryInfo && memoryInfo.workingSetMb > 0
                            ? `Текущее ОЗУ оболочки: ${memoryInfo.workingSetMb} МБ (пик ${memoryInfo.peakWorkingSetMb} МБ)`
                            : "Нативная оптимизация памяти активна в .exe"}
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void refreshMemory()}
                        title="Обновить показатели ОЗУ"
                        className="rounded-xl border border-white/[0.08] bg-white/[0.04] p-2 text-zinc-300 transition hover:bg-white/[0.08]"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleOptimizeRam()}
                        className="rounded-xl border border-white/[0.08] bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08]"
                      >
                        Очистить ОЗУ
                      </button>
                    </div>
                  </div>
                )}

                {/* Блок «Чёрный ящик» (доступен на ПК и Android) */}
                <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-4">
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#3b82f6]/15 text-[#3b82f6]">
                      <FileArchive className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-zinc-200">
                        Диагностика («Чёрный ящик»)
                      </div>
                      <div className="mt-0.5 text-[11px] text-zinc-400">
                        {isAndroid
                          ? "Упаковывает паспорт устройства, логи звонков, WebRTC и нативной службы в ZIP без секретных ключей и переписки."
                          : "Упаковывает паспорт железа и логи звонков/стрима в ZIP на Рабочий стол или копирует выжимку ошибок для ИИ без секретных ключей и переписки."}
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-2">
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
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-[#10b981]/35 bg-[#10b981]/15 px-3 py-1.5 text-xs font-semibold text-emerald-200 transition hover:bg-[#10b981]/25"
                    >
                      <Copy className="h-3.5 w-3.5" />
                      Скопировать лог для ИИ
                    </button>

                    <button
                      type="button"
                      disabled={exportingBlackBox}
                      onClick={() => void handleExportBlackBox()}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-[#3b82f6]/35 bg-[#3b82f6]/15 px-3 py-1.5 text-xs font-semibold text-blue-200 transition hover:bg-[#3b82f6]/25 disabled:opacity-50"
                    >
                      {exportingBlackBox ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          Сборка...
                        </>
                      ) : (
                        <>
                          <FileArchive className="h-3.5 w-3.5" />
                          Выгрузить чёрный ящик (.zip)
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* 7. О ПРИЛОЖЕНИИ */}
            {tab === "about" && <AboutAppTab />}
          </div>
        </div>

        {/* Нижняя статус-панель обновлений внутри окна настроек (сохранена) */}
        <div className="shrink-0 border-t border-white/[0.06] bg-[#0d0f12]/90 px-4 py-3 sm:px-5">
          <div className="flex flex-wrap items-center justify-between gap-2.5 sm:flex-nowrap sm:gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-white/[0.04] text-zinc-300">
                {(isAndroid && androidUpdateChecking) ||
                (!isAndroid &&
                  (updateStatus === "checking" ||
                    updateStatus === "downloading" ||
                    updateStatus === "installing")) ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-[#3b82f6]" />
                ) : hasAnyUpdate ? (
                  <ArrowDownToLine className="h-3.5 w-3.5 text-[#10b981]" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5 text-zinc-400" />
                )}
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-zinc-200">
                  <span>Обновление приложения</span>
                  <span className="font-mono text-[11px] font-normal text-zinc-400">
                    v{appVersion}
                  </span>
                  {hasAnyUpdate && (
                    <span className="rounded-md border border-[#10b981]/35 bg-[#10b981]/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                      Доступна v
                      {isAndroid ? androidUpdateRelease?.version : updateVersion}
                    </span>
                  )}
                </div>
                <div
                  title={updateError ?? undefined}
                  className={`truncate text-[11px] ${
                    hasAnyUpdate || (!isAndroid && updateStatus === "up_to_date")
                      ? "text-[#10b981]"
                      : !isAndroid && updateStatus === "error"
                        ? "text-amber-400"
                        : "text-zinc-500"
                  }`}
                >
                  {isAndroid
                    ? androidUpdateChecking
                      ? "Проверка обновлений..."
                      : androidUpdateRelease
                        ? `Готово к загрузке: Andromeda v${androidUpdateRelease.version}`
                        : "Мгновенная доставка обновлений активна"
                    : updateStatus === "checking"
                      ? "Проверка обновлений..."
                      : updateStatus === "up_to_date"
                        ? "Установлена последняя версия"
                        : updateStatus === "downloading"
                          ? updateTotalBytes > 0
                            ? `Загрузка обновления... ${updateProgress}% (${formatBytes(updateDownloadedBytes)} / ${formatBytes(updateTotalBytes)})`
                            : `Загрузка обновления... ${updateProgress}%`
                          : updateStatus === "installing"
                            ? "Установка обновления и перезапуск Andromeda..."
                            : updateStatus === "error" && updateError
                              ? updateError
                              : availableUpdate && updateVersion
                                ? `Готово к установке: Andromeda v${updateVersion}`
                                : "Мгновенная доставка уведомлений об обновлениях активна"}
                </div>
              </div>
            </div>

            {hasAnyUpdate &&
            (isAndroid ||
              (updateStatus !== "downloading" &&
                updateStatus !== "installing")) ? (
              <button
                type="button"
                onClick={() => setUpdateModalOpen(true)}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[#10b981] px-3.5 py-2 text-xs font-semibold text-[#06150f] shadow-[0_0_12px_rgba(16,185,129,0.3)] transition hover:bg-emerald-400"
              >
                <ArrowDownToLine className="h-3.5 w-3.5" />
                Обновить до v
                {isAndroid ? androidUpdateRelease?.version : updateVersion}
              </button>
            ) : !isAndroid &&
              (updateStatus === "downloading" ||
                updateStatus === "installing") ? (
              <button
                type="button"
                onClick={() => setUpdateModalOpen(true)}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-3 py-2 font-mono text-xs text-zinc-300 transition hover:bg-white/[0.08]"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#3b82f6]" />
                {updateStatus === "installing"
                  ? "Установка..."
                  : `${updateProgress}%`}
              </button>
            ) : (
              <button
                type="button"
                disabled={
                  isAndroid ? androidUpdateChecking : updateStatus === "checking"
                }
                onClick={() => {
                  if (isAndroid) {
                    void checkForAndroidUpdates(false, {
                      autoOpenModal: true,
                    }).then((found) => {
                      if (found) setUpdateModalOpen(true);
                    });
                  } else {
                    void checkForUpdates(false, { autoOpenModal: true }).then(
                      (found) => {
                        if (found) setUpdateModalOpen(true);
                      }
                    );
                  }
                }}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-3.5 py-2 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${
                    (isAndroid && androidUpdateChecking) ||
                    (!isAndroid && updateStatus === "checking")
                      ? "animate-spin"
                      : ""
                  }`}
                />
                Проверить обновления
              </button>
            )}
          </div>

          {!isAndroid &&
            (updateStatus === "downloading" ||
              updateStatus === "installing") && (
              <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-[#3b82f6] to-[#10b981] transition-all duration-150"
                  style={{ width: `${Math.max(4, updateProgress)}%` }}
                />
              </div>
            )}
        </div>
      </div>
    </div>
  );
}
