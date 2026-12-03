import { blackBox } from "../../features/diagnostics/blackBox";
import { hasNativeAndroidBridge } from "../../features/mobile/androidBridge";
import {
  checkAndroidReleaseUpdate,
  downloadAndInstallAndroidApk,
  isNewerVersion,
} from "../../features/mobile/androidUpdater";
import { isAndroidPlatform } from "../../features/mobile/platform";
import { nostrSignaling } from "../../services/nostrSignaling";
import {
  configureGameOverlay,
  emitGameOverlayState,
  isTauriRuntime,
  openExternalUrl,
  setGameOverlayVisible,
  type OverlayWindowConfig,
} from "../../services/tauriBridge";
import {
  buildDirectDesktopSetupDownloadUrl,
  FALLBACK_APP_VERSION,
  checkForAppUpdate,
  downloadAndInstallUpdate,
  fetchReleaseNotesForVersion,
  getCurrentAppVersion,
  resolveLatestReleaseWithoutApiLimits,
} from "../../services/updaterService";
import {
  DEFAULT_NOSTR_RELAYS,
  type GameOverlayPayload,
  type NetworkSettings,
  type OverlayParticipantItem,
} from "../../types/app";
import { meshManager } from "../../webrtc/meshManager";
import { schedulePersistHistory } from "./chatHistorySlice";
import {
  flushPersistentAppConfigNow,
  initialNetwork,
  initialOverlay,
  normKey,
  resolveOverlayAvatarUrl,
  resolvePublishedPresence,
  sameId,
  sanitizeOverlaySettings,
  STORAGE_KEYS,
  writeStorage,
} from "./storeShared";
import type {
  AppSliceCreator,
  AppStoreState,
  SettingsUiSlice,
  StoreGet,
} from "./types";

const UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1_000; // Резервный опрос каждые 15 минут
const ANDROID_REALTIME_POLL_INTERVAL_MS = 25_000; // Лёгкий фоновый опрос latest.json (раз в 25 сек на Android в активном окне)
const STARTUP_UPDATE_CHECK_DELAY_MS = 3_000; // Через 3 секунды после запуска
const REALTIME_VERIFY_COOLDOWN_MS = 30_000; // Антиспам-окно при входящих WebSocket-пушах

let startupUpdateTimer: number | null = null;
let updateCheckTimer: number | null = null;
let androidPollTimer: number | null = null;
let overlayTestTimer: number | null = null;
let lastOverlayVisible = false;
let lastOverlayConfigKey = "";
let lastOverlayPayloadSig = "";
const realtimeVerifyAttemptAt = new Map<string, number>();

function buildOverlayPayload(state: AppStoreState): GameOverlayPayload {
  const isTestMode = state.overlayTestSecondsLeft > 0;
  let participants: OverlayParticipantItem[] = [];

  if (isTestMode) {
    const selfName = state.profile?.nickname ?? "Вы";
    const selfColor = state.profile?.avatarColor ?? "#3b82f6";
    const selfAvatar = resolveOverlayAvatarUrl(state.profile?.avatarUrl);
    participants = [
      {
        userId: "__overlay_test_self__",
        nickname: selfName,
        avatarColor: selfColor,
        avatarUrl: selfAvatar,
        muted: false,
        deafened: false,
        isSpeaking: true,
        isSelf: true,
      },
      {
        userId: "__overlay_test_peer1__",
        nickname: "Alex",
        avatarColor: "#10b981",
        muted: false,
        deafened: false,
        isSpeaking: state.overlayTestSecondsLeft % 2 === 1,
        isSelf: false,
      },
      {
        userId: "__overlay_test_peer2__",
        nickname: "Mira",
        avatarColor: "#8b5cf6",
        muted: true,
        deafened: false,
        isSpeaking: false,
        isSelf: false,
      },
    ];
  } else if (state.activeRoomId) {
    participants = state.participants.map((p) => {
      const normId = normKey(p.userId);
      const isSelf =
        state.profile !== null && normId === normKey(state.profile.userId);
      const friendRecord = state.friends.find((f) => sameId(f.userId, p.userId));
      const isSpeaking = isSelf
        ? Boolean(state.speakingPeers["__self__"])
        : Boolean(state.speakingPeers[normId] ?? state.speakingPeers[p.userId]);
      return {
        userId: p.userId,
        pubkey: isSelf
          ? state.profile?.nostrPubkey
          : (p.nostrPubkey ?? friendRecord?.nostrPubkey),
        nickname: p.nickname,
        avatarColor: p.avatarColor,
        avatarUrl: isSelf
          ? resolveOverlayAvatarUrl(state.profile?.avatarUrl)
          : resolveOverlayAvatarUrl(p.avatarUrl ?? friendRecord?.avatarUrl),
        muted: isSelf ? state.muted : p.muted,
        deafened: isSelf ? state.deafened : p.deafened,
        isSpeaking,
        isSelf,
      };
    });
  }

  return {
    settings: state.overlaySettings,
    participants,
    isTestMode,
  };
}

function computeFastOverlaySig(
  state: AppStoreState,
  isTestMode: boolean
): string {
  const s = state.overlaySettings;
  let sig = `${s.corner}|${s.offsetX}|${s.offsetY}|${s.displayMode}|${s.scale}|${s.scalePercent}|${s.opacity}|${isTestMode ? state.overlayTestSecondsLeft : 0}`;
  if (isTestMode) {
    sig += `|${state.profile?.nickname ?? ""}|${state.profile?.avatarColor ?? ""}|${state.profile?.avatarUrl ?? ""}`;
    return sig;
  }
  for (const p of state.participants) {
    const normId = normKey(p.userId);
    const isSelf =
      state.profile !== null && normId === normKey(state.profile.userId);
    const speaking = isSelf
      ? Boolean(state.speakingPeers["__self__"])
      : Boolean(state.speakingPeers[normId] ?? state.speakingPeers[p.userId]);
    const muted = isSelf ? state.muted : p.muted;
    const deafened = isSelf ? state.deafened : p.deafened;
    const avatar = isSelf ? state.profile?.avatarUrl : p.avatarUrl;
    sig += `;${p.userId}|${p.nickname}|${p.avatarColor}|${avatar ?? ""}|${muted ? 1 : 0}|${deafened ? 1 : 0}|${speaking ? 1 : 0}`;
  }
  return sig;
}

export function syncGameOverlayNow(state: AppStoreState, force = false): void {
  if (isAndroidPlatform()) return;
  const isTestMode = state.overlayTestSecondsLeft > 0;
  const shouldShow =
    isTestMode ||
    (state.overlaySettings.enabled &&
      state.activeRoomId !== null &&
      state.mainWindowObscured);

  if (!shouldShow) {
    // Не вызываем Tauri-команды несуществующего окна game-overlay при старте, пока оно не открывалось
    if (lastOverlayVisible) {
      lastOverlayVisible = false;
      lastOverlayConfigKey = "";
      lastOverlayPayloadSig = "";
      void setGameOverlayVisible(false);
    }
    return;
  }

  const fastSig = computeFastOverlaySig(state, isTestMode);
  if (!force && lastOverlayVisible && fastSig === lastOverlayPayloadSig) {
    return;
  }

  const payload = buildOverlayPayload(state);
  const visibleCount =
    state.overlaySettings.displayMode === "speaking" && !isTestMode
      ? Math.max(
          1,
          payload.participants.filter(
            (p) => p.isSpeaking && !p.muted && !p.deafened
          ).length
        )
      : Math.max(1, payload.participants.length);
  const windowCfg: OverlayWindowConfig = {
    corner: state.overlaySettings.corner,
    offsetX: state.overlaySettings.offsetX,
    offsetY: state.overlaySettings.offsetY,
    compact: state.overlaySettings.scalePercent < 90,
    scalePercent: state.overlaySettings.scalePercent,
    participantCount: visibleCount,
    hasTestBanner: isTestMode,
  };
  const cfgKey = `${windowCfg.corner}|${windowCfg.offsetX}|${windowCfg.offsetY}|${windowCfg.scalePercent ?? 100}|${windowCfg.participantCount}|${windowCfg.hasTestBanner ? 1 : 0}`;

  if (force || !lastOverlayVisible) {
    lastOverlayVisible = true;
    lastOverlayConfigKey = cfgKey;
    void setGameOverlayVisible(true, windowCfg);
  } else if (cfgKey !== lastOverlayConfigKey) {
    lastOverlayConfigKey = cfgKey;
    void configureGameOverlay(windowCfg);
  }

  lastOverlayPayloadSig = fastSig;
  void emitGameOverlayState(payload);
}

export function clearOverlayRuntimeOnLogout(): void {
  if (overlayTestTimer !== null) {
    window.clearInterval(overlayTestTimer);
    overlayTestTimer = null;
  }
  if (lastOverlayVisible) {
    lastOverlayVisible = false;
    lastOverlayConfigKey = "";
    lastOverlayPayloadSig = "";
    void setGameOverlayVisible(false);
  }
}

export function startUpdateCheckTimers(get: StoreGet): void {
  // В чистом браузере (вне Tauri Desktop и Android APK) фоновые автопроверки
  // не запускаем, чтобы не создавать фоновые CORS-запросы к github.com;
  // ручная кнопка «Проверить обновления» в «О приложении» работает везде.
  if (!isTauriRuntime() && !hasNativeAndroidBridge()) {
    return;
  }
  const isAndroid = isAndroidPlatform();
  if (!isAndroid) {
    if (startupUpdateTimer !== null) {
      window.clearTimeout(startupUpdateTimer);
    }
    startupUpdateTimer = window.setTimeout(() => {
      startupUpdateTimer = null;
      void get().checkForUpdates(true);
    }, STARTUP_UPDATE_CHECK_DELAY_MS);
    if (updateCheckTimer !== null) {
      window.clearInterval(updateCheckTimer);
    }
    updateCheckTimer = window.setInterval(() => {
      void get().checkForUpdates(true);
    }, UPDATE_CHECK_INTERVAL_MS);
  } else {
    if (startupUpdateTimer !== null) {
      window.clearTimeout(startupUpdateTimer);
    }
    startupUpdateTimer = window.setTimeout(() => {
      startupUpdateTimer = null;
      void get().checkForAndroidUpdates(true);
    }, STARTUP_UPDATE_CHECK_DELAY_MS);
    if (androidPollTimer !== null) {
      window.clearInterval(androidPollTimer);
    }
    androidPollTimer = window.setInterval(() => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      void get().checkForAndroidUpdates(true);
    }, ANDROID_REALTIME_POLL_INTERVAL_MS);
  }
}

export const createSettingsUiSlice: AppSliceCreator<SettingsUiSlice> = (
  set,
  get
) => ({
  networkSettings: initialNetwork,
  overlaySettings: initialOverlay,
  overlayTestSecondsLeft: 0,
  mainWindowObscured: false,

  settingsOpen: false,
  logoutConfirmOpen: false,
  inviteModalOpen: false,
  toasts: [],

  appVersion: FALLBACK_APP_VERSION,
  updateStatus: "idle",
  availableUpdate: null,
  updateVersion: null,
  updateNotes: null,
  updateDownloadUrl: null,
  updateProgress: 0,
  updateDownloadedBytes: 0,
  updateTotalBytes: 0,
  updateError: null,

  androidUpdateRelease: null,
  androidUpdateChecking: false,
  androidUpdateProgress: null,

  updateModalOpen: false,
  dismissedUpdateModalVersion: null,

  updateNetworkSettings: (patch) => {
    const prev = get().networkSettings;
    const nextRelays =
      patch.relays && patch.relays.length > 0
        ? patch.relays
        : prev.relays.length > 0
          ? prev.relays
          : [...DEFAULT_NOSTR_RELAYS];
    const next: NetworkSettings = { ...prev, ...patch, relays: nextRelays };
    writeStorage(STORAGE_KEYS.network, next);
    set({ networkSettings: next });
    meshManager.updateSettings(get().audioSettings, next);

    const relaysChanged = prev.relays.join("|") !== next.relays.join("|");
    const profile = get().profile;
    if (relaysChanged && profile) {
      nostrSignaling.start(
        profile,
        next.relays,
        get().friends,
        resolvePublishedPresence(get().selfStatus, get().activeRoomId)
      );
    }
  },

  updateOverlaySettings: (patch) => {
    const next = sanitizeOverlaySettings({
      ...get().overlaySettings,
      ...patch,
    });
    writeStorage(STORAGE_KEYS.overlay, next);
    set({ overlaySettings: next });
    syncGameOverlayNow(get(), false);
  },

  triggerOverlayTest: () => {
    if (overlayTestTimer !== null) {
      window.clearInterval(overlayTestTimer);
      overlayTestTimer = null;
    }
    set({ overlayTestSecondsLeft: 5 });
    syncGameOverlayNow(get(), true);

    overlayTestTimer = window.setInterval(() => {
      const remaining = get().overlayTestSecondsLeft - 1;
      if (remaining <= 0) {
        if (overlayTestTimer !== null) {
          window.clearInterval(overlayTestTimer);
          overlayTestTimer = null;
        }
        set({ overlayTestSecondsLeft: 0 });
        syncGameOverlayNow(get(), true);
      } else {
        set({ overlayTestSecondsLeft: remaining });
      }
    }, 1_000);
  },

  setSettingsOpen: (open) => set({ settingsOpen: open }),
  setLogoutConfirmOpen: (open) => set({ logoutConfirmOpen: open }),
  setInviteModalOpen: (open) => set({ inviteModalOpen: open }),
  setUpdateModalOpen: (open) => set({ updateModalOpen: open }),
  dismissUpdateModal: () => {
    const st = get();
    const activeVer =
      st.updateVersion ?? st.androidUpdateRelease?.version ?? null;
    set({
      updateModalOpen: false,
      ...(activeVer ? { dismissedUpdateModalVersion: activeVer } : {}),
    });
  },

  pushToast: (text, tone = "info") => {
    const id = crypto.randomUUID();
    set((prev) => ({
      toasts: [...prev.toasts.slice(-3), { id, text, tone }],
    }));
    window.setTimeout(() => {
      get().dismissToast(id);
    }, 3_800);
  },

  dismissToast: (id) => {
    set((prev) => ({
      toasts: prev.toasts.filter((t) => t.id !== id),
    }));
  },

  checkForAndroidUpdates: async (silent = false, options) => {
    if (get().androidUpdateChecking) {
      return Boolean(get().androidUpdateRelease);
    }
    set({ androidUpdateChecking: true });
    try {
      const currentVersion = await getCurrentAppVersion();
      const release = await checkAndroidReleaseUpdate(currentVersion);
      if (release) {
        const prevDismissed = get().dismissedUpdateModalVersion;
        const shouldAutoOpen =
          !silent ||
          (Boolean(options?.autoOpenModal) && prevDismissed !== release.version) ||
          prevDismissed !== release.version;
        set({
          androidUpdateRelease: release,
          androidUpdateChecking: false,
          ...(shouldAutoOpen ? { updateModalOpen: true } : {}),
        });
        nostrSignaling.publishAppUpdateAvailable(release.version, release.notes);
        if (!silent) {
          get().pushToast(
            `Доступно обновление Andromeda v${release.version}`,
            "info"
          );
        }
        return true;
      } else {
        set({
          androidUpdateRelease: null,
          androidUpdateChecking: false,
        });
        if (!silent) {
          get().pushToast(
            `Установлена последняя версия v${currentVersion}`,
            "success"
          );
        }
        return false;
      }
    } catch (err) {
      set({ androidUpdateChecking: false });
      if (!silent) {
        blackBox.logUiActionError("check_android_updates", err);
        get().pushToast(
          err instanceof Error
            ? `Ошибка проверки обновлений: ${err.message}`
            : "Не удалось проверить обновления",
          "error"
        );
      }
      return false;
    }
  },

  installAndroidUpdate: () => {
    const release = get().androidUpdateRelease;
    if (!release) return;
    const currentPhase = get().androidUpdateProgress?.phase;
    if (currentPhase === "downloading") {
      return;
    }
    schedulePersistHistory(get, true);
    void flushPersistentAppConfigNow(get());
    set({
      androidUpdateProgress: {
        phase: "downloading",
        percent: 0,
        downloadedBytes: 0,
        totalBytes: release.apkSizeBytes,
      },
    });
    const started = downloadAndInstallAndroidApk(release, (progress) => {
      set({ androidUpdateProgress: progress });
      if (progress.phase === "error" && progress.error) {
        blackBox.logUiActionError("install_android_apk_update", progress.error, {
          targetVersion: release.version,
        });
        get().pushToast(progress.error, "error");
      } else if (progress.phase === "permission_required") {
        get().pushToast(
          "Разрешите установку обновлений из этого источника в настройках Android",
          "info"
        );
      } else if (progress.phase === "installing") {
        // Если пользователь отменит системный установщик Android и вернётся в приложение,
        // разблокируем модальное окно. Задержка 1.5 сек защищает от мгновенного focus до старта PackageInstaller.
        if (typeof window !== "undefined") {
          window.setTimeout(() => {
            if (get().androidUpdateProgress?.phase !== "installing") return;
            const resetIfReturned = () => {
              if (get().androidUpdateProgress?.phase === "installing") {
                set({ androidUpdateProgress: null });
              }
            };
            window.addEventListener("focus", resetIfReturned, { once: true });
          }, 1_500);
        }
      }
    });
    if (!started && get().androidUpdateProgress?.phase === "downloading") {
      const errMsg = "Не удалось запустить загрузку APK-обновления";
      blackBox.logUiActionError("install_android_apk_update", errMsg, {
        targetVersion: release.version,
      });
      set({
        androidUpdateProgress: {
          phase: "error",
          percent: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          error: errMsg,
        },
      });
      get().pushToast(errMsg, "error");
    }
  },

  checkForUpdates: async (silent = false, options) => {
    const current = get().updateStatus;
    if (
      current === "checking" ||
      current === "downloading" ||
      current === "installing"
    ) {
      return Boolean(get().availableUpdate || get().updateDownloadUrl);
    }

    if (!silent) {
      set({ updateStatus: "checking", updateError: null });
    }

    try {
      const prevUpdate = get().availableUpdate;
      const currentVersion = await getCurrentAppVersion();
      let update: Awaited<ReturnType<typeof checkForAppUpdate>> = null;
      let tauriCheckAttempted = false;
      let tauriCheckSucceeded = false;

      if (isTauriRuntime() && !isAndroidPlatform()) {
        tauriCheckAttempted = true;
        try {
          update = await checkForAppUpdate();
          tauriCheckSucceeded = true;
        } catch {
          // Фолбэк ниже проверит прямой редирект /releases/latest и latest.json без лимитов GitHub API
          update = null;
        }
      }

      if (update) {
        if (prevUpdate && prevUpdate !== update) {
          void prevUpdate.close().catch((err) => {
            blackBox.logUiActionError("updater_close_prev_handle", err);
          });
        }
        const resolvedNotes =
          (await fetchReleaseNotesForVersion(update.version, update.body)) ??
          (update.body && update.body.trim() ? update.body.trim() : null);
        const prevDismissed = get().dismissedUpdateModalVersion;
        const shouldAutoOpen =
          !silent ||
          (Boolean(options?.autoOpenModal) && prevDismissed !== update.version) ||
          prevDismissed !== update.version;
        set({
          updateStatus: "available",
          availableUpdate: update,
          updateVersion: update.version,
          updateNotes: resolvedNotes,
          updateDownloadUrl: buildDirectDesktopSetupDownloadUrl(update.version),
          updateProgress: 0,
          updateDownloadedBytes: 0,
          updateTotalBytes: 0,
          updateError: null,
          ...(shouldAutoOpen ? { updateModalOpen: true } : {}),
        });
        nostrSignaling.publishAppUpdateAvailable(update.version, resolvedNotes);
        if (!silent) {
          get().pushToast(`Найдена новая версия v${update.version}`, "success");
        }
        return true;
      }

      // Если Tauri-апдейтер не запускался (веб/E2E) или не смог прочитать подпись —
      // проверяем актуальную версию без лимитов GitHub API (редирект /releases/latest + latest.json).
      if (!tauriCheckAttempted || !tauriCheckSucceeded) {
        const controller = new AbortController();
        const timeoutId = window.setTimeout(() => controller.abort(), 12_000);
        try {
          const resolved = await resolveLatestReleaseWithoutApiLimits(
            controller.signal
          );
          if (isNewerVersion(resolved.version, currentVersion)) {
            const prevDismissed = get().dismissedUpdateModalVersion;
            const shouldAutoOpen =
              !silent ||
              (Boolean(options?.autoOpenModal) &&
                prevDismissed !== resolved.version) ||
              prevDismissed !== resolved.version;
            set({
              updateStatus: "available",
              availableUpdate: null,
              updateVersion: resolved.version,
              updateNotes: resolved.notes || null,
              updateDownloadUrl: resolved.desktopUrl,
              updateProgress: 0,
              updateDownloadedBytes: 0,
              updateTotalBytes: 0,
              updateError: null,
              ...(shouldAutoOpen ? { updateModalOpen: true } : {}),
            });
            nostrSignaling.publishAppUpdateAvailable(
              resolved.version,
              resolved.notes
            );
            if (!silent) {
              get().pushToast(
                `Найдена новая версия v${resolved.version}`,
                "success"
              );
            }
            return true;
          }
        } finally {
          window.clearTimeout(timeoutId);
        }
      }

      set({
        updateStatus: "up_to_date",
        availableUpdate: null,
        updateVersion: null,
        updateNotes: null,
        updateDownloadUrl: null,
        updateError: null,
      });
      if (!silent) {
        get().pushToast(
          `Установлена последняя версия v${currentVersion}`,
          "success"
        );
      }
      return false;
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Не удалось проверить обновления";
      if (silent) {
        // При тихой фоновой проверке не сбрасываем уже найденное обновление
        if (!get().availableUpdate && !get().updateDownloadUrl) {
          set({ updateStatus: "idle", updateError: null });
        }
      } else {
        blackBox.logUiActionError("check_desktop_updates", err);
        set({
          updateStatus: "error",
          updateError: message,
        });
        get().pushToast("Не удалось проверить обновления", "error");
      }
      return false;
    }
  },

  handleRealtimeUpdateAvailable: async (payload) => {
    const cleanVersion = payload.version.trim().replace(/^v/i, "");
    if (!cleanVersion) return;
    const currentVersion = get().appVersion || FALLBACK_APP_VERSION;
    if (!isNewerVersion(cleanVersion, currentVersion)) {
      return;
    }

    const st = get();
    const alreadyReadyVersion = isAndroidPlatform()
      ? st.androidUpdateRelease?.version
      : st.updateVersion;

    if (alreadyReadyVersion === cleanVersion) {
      if (st.dismissedUpdateModalVersion !== cleanVersion) {
        set({ updateModalOpen: true });
      }
      return;
    }

    const now = Date.now();
    const lastAttempt = realtimeVerifyAttemptAt.get(cleanVersion) ?? 0;
    if (
      payload.source === "websocket" &&
      now - lastAttempt < REALTIME_VERIFY_COOLDOWN_MS
    ) {
      return;
    }
    realtimeVerifyAttemptAt.set(cleanVersion, now);

    // Всегда верифицируем пуш напрямую через официальный GitHub Releases / latest.json (без кэша)
    if (isAndroidPlatform()) {
      await get().checkForAndroidUpdates(true, { autoOpenModal: true });
    } else {
      await get().checkForUpdates(true, { autoOpenModal: true });
    }
  },

  installAvailableUpdate: async () => {
    const update = get().availableUpdate;
    const directUrl = get().updateDownloadUrl;
    if (!update) {
      if (directUrl) {
        await openExternalUrl(directUrl);
      }
      return;
    }

    set({
      updateStatus: "downloading",
      updateProgress: 0,
      updateDownloadedBytes: 0,
      updateTotalBytes: 0,
      updateError: null,
    });

    try {
      await flushPersistentAppConfigNow(get());
      await downloadAndInstallUpdate(
        update,
        (progress) => {
          set({
            updateStatus: progress.phase,
            updateProgress: progress.percent,
            updateDownloadedBytes: progress.downloadedBytes,
            updateTotalBytes: progress.totalBytes,
          });
        },
        async () => {
          // Корректно закрываем активный звонок (room_leave + закрытие PeerConnection) и объявляем offline
          // ДО запуска NSIS-установщика, давая 350 мс на отправку фреймов WebSocket по сети
          const hadCall = Boolean(get().activeRoomId);
          if (hadCall) {
            get().leaveCall();
          }
          nostrSignaling.announceOfflineGracefully();
          schedulePersistHistory(get, true);
          await flushPersistentAppConfigNow(get());
          await new Promise<void>((resolve) => {
            window.setTimeout(resolve, hadCall ? 350 : 120);
          });
        }
      );
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Ошибка установки обновления";
      blackBox.logUiActionError("install_desktop_update", err, {
        targetVersion: update.version,
      });
      set({
        updateStatus: "error",
        updateError: message,
      });
      get().pushToast("Ошибка загрузки обновления", "error");
    }
  },
});
