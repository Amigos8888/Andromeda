import { blackBox } from "../../features/diagnostics/blackBox";
import {
  sanitizePersistedEdgesMap,
  sanitizePersistedQueuedActions,
} from "../../features/friends/friendProtocol";
import { fetchImageForLocalCache } from "../../features/profile/avatarUploader";
import {
  clearLocalAvatarCache,
  setLocalAvatarCache,
} from "../../features/profile/localAvatarCache";
import { nostrSignaling } from "../../services/nostrSignaling";
import {
  clearPersistentAvatar,
  focusMainWindow,
  getCurrentGame,
  getUipiStatus,
  isMainWindowForeground,
  isTauriRuntime,
  loadPersistentAppConfig,
  loadPersistentAvatar,
  onAppUpdateAvailable,
  onGameActivityChanged,
  onGameOverlayReady,
  onGlobalHotkeyCaptureCancelled,
  onGlobalHotkeyCaptured,
  onGlobalHotkeyTriggered,
  onIncomingCallAction,
  onIncomingCallReady,
  onMainWindowVisibility,
  onNativeStreamEnded,
  onNotificationOpenChat,
  onPttKeyCaptureCancelled,
  onPttKeyCaptured,
  onPttState,
  onPttUipiWarning,
  onSystemPowerEvent,
  onTrayAction,
  savePersistentAvatar,
  setGameActivityEnabled,
  setGlobalHotkeysConfig,
  setPerfBadgeEnabled,
  setPttConfig,
} from "../../services/tauriBridge";
import { getCurrentAppVersion } from "../../services/updaterService";
import {
  DEFAULT_AUDIO_SETTINGS,
  DEFAULT_NETWORK_SETTINGS,
  DEFAULT_NOSTR_RELAYS,
  DEFAULT_STREAM_CONFIG,
  type AudioSettings,
  type FriendEntry,
  type FriendRuntimePresence,
  type NetworkSettings,
  type OverlaySettings,
  type StreamQualityConfig,
  type UserProfile,
  type UserSelfStatus,
} from "../../types/app";
import type { IncomingProfileMetadata } from "../../types/signaling";
import {
  createProfileFromSecretKey,
  ensureProfileKeys,
  generateUserProfile,
  parseSecretKeyInput,
} from "../../utils/identity";
import { soundFX } from "../../utils/sounds";
import { audioEngine } from "../../webrtc/audioEngine";
import { meshManager } from "../../webrtc/meshManager";
import { sanitizeStreamConfig } from "../../webrtc/screenCapture";
import {
  clearAllCallRuntimeOnLogout,
  configureMeshForProfile,
  getActiveCallSessionId,
  grantCallPeerRecoveryGrace,
  handleIncomingSignal,
  sendImmediateRoomPingToAllPeers,
  syncIncomingCallWindowNow,
} from "./callWebRtcSlice";
import {
  clearChatHistoryRuntimeOnLogout,
  flushPendingNostrDmQueue,
  getLastHistorySyncSec,
  handleIncomingHistorySync,
  hydrateLocalHistoryForProfile,
  markHistoryHydratedForNewAccount,
  scheduleDmPrewarm,
  schedulePersistHistory,
} from "./chatHistorySlice";
import {
  buildDerivedFriendRequests,
  clearFriendHeartbeatsOnly,
  clearPresenceRuntimeOnLogout,
  flushPendingFriendActions,
  flushPresenceLastSeenCache,
  handleIncomingFriendRelationEdge,
  handleIncomingProfileMetadata,
  handleIncomingStatusBeacon,
  handleSelfContactsRestore,
  markPresenceResumeGrace,
  mergeFriendEdgesMaps,
  resolveStartupFriendPresence,
  startPresenceSweepTimer,
} from "./friendsPresenceSlice";
import {
  clearOverlayRuntimeOnLogout,
  startUpdateCheckTimers,
  syncGameOverlayNow,
} from "./settingsUiSlice";
import { flushPendingVolumeStorage } from "./voiceAudioSlice";
import {
  flushPersistentAppConfigNow,
  getFriendPresence,
  getLegacyMigrationSummary,
  hasLegacyLocalProfileSecret,
  hasLegacyLocalTurnCredential,
  initialProfile,
  initialSelfStatus,
  initialShowGameActivity,
  isPlainObject,
  normKey,
  purgeLegacyPlaintextSecretsFromLocalStorage,
  resolvePublishedPresence,
  sameId,
  sanitizeOverlaySettings,
  schedulePersistAppConfig,
  setDiskConfigHydrated,
  STORAGE_KEYS,
  subscribeStore,
  writeNetworkStorage,
  writeProfileStorage,
  writeStorage,
} from "./storeShared";
import type {
  AppSliceCreator,
  AuthProfileSlice,
  StoreGet,
  StoreSet,
} from "./types";

let lastSelfProfileEventTs = 0;

async function hydratePersistentAvatarOnStart(
  profile: UserProfile,
  get: StoreGet,
  set: StoreSet
): Promise<void> {
  const saved = await loadPersistentAvatar(profile.nostrPubkey);
  const current = get().profile;
  if (!current || current.nostrPubkey !== profile.nostrPubkey) return;

  const diskAvatar = saved?.hostedUrl || saved?.dataUrl || undefined;
  if (saved?.dataUrl) {
    setLocalAvatarCache(
      saved.hostedUrl || current.avatarUrl || saved.dataUrl,
      saved.dataUrl
    );
  }
  if (diskAvatar && !current.avatarUrl) {
    const updated: UserProfile = { ...current, avatarUrl: diskAvatar };
    writeProfileStorage(updated);
    set((prev) => ({
      profile: updated,
      participants: prev.participants.map((p) =>
        sameId(p.userId, updated.userId)
          ? { ...p, avatarUrl: updated.avatarUrl }
          : p
      ),
    }));
    const publishedStatus = resolvePublishedPresence(
      get().selfStatus,
      get().activeRoomId
    );
    nostrSignaling.updateProfile(
      updated,
      publishedStatus,
      get().selfStatus === "invisible" ? null : get().activeRoomId,
      false
    );
    return;
  }

  // Если аватарка есть по https://, но локального бинарного кэша ещё нет — докэшируем в app_data_dir()
  if (current.avatarUrl && !saved?.dataUrl) {
    const isHttp = /^https?:\/\//i.test(current.avatarUrl);
    if (isHttp) {
      const cached = await fetchImageForLocalCache(current.avatarUrl);
      if (cached) {
        setLocalAvatarCache(current.avatarUrl, cached.dataUrl);
      }
      void savePersistentAvatar({
        pubkey: current.nostrPubkey,
        hostedUrl: current.avatarUrl,
        dataUrl: cached?.dataUrl ?? null,
        mimeType: cached?.mimeType ?? null,
      });
    } else {
      setLocalAvatarCache(current.avatarUrl, current.avatarUrl);
      void savePersistentAvatar({
        pubkey: current.nostrPubkey,
        hostedUrl: null,
        dataUrl: current.avatarUrl,
        mimeType: null,
      });
    }
  }
}

function handleSelfProfileRestore(
  meta: IncomingProfileMetadata,
  get: StoreGet,
  set: StoreSet
): void {
  const current = get().profile;
  if (!current || current.nostrPubkey !== meta.pubkey) return;
  if (meta.updatedAt < lastSelfProfileEventTs) return;
  lastSelfProfileEventTs = meta.updatedAt;

  // Защита: никогда не перезаписываем существующий аватар пустым полем из kind: 0
  const nextAvatarUrl = meta.picture || current.avatarUrl;
  const nextNickname = meta.name?.trim().slice(0, 24) || current.nickname;
  const nextUserId = meta.andromedaId || current.userId;
  const nextColor = meta.avatarColor || current.avatarColor;
  const nextAbout = meta.about !== undefined ? meta.about : current.about;

  const changed =
    nextAvatarUrl !== current.avatarUrl ||
    nextNickname !== current.nickname ||
    nextUserId !== current.userId ||
    nextColor !== current.avatarColor ||
    nextAbout !== current.about;
  if (!changed) return;

  const userIdChanged = !sameId(nextUserId, current.userId);
  const updated: UserProfile = {
    ...current,
    userId: nextUserId,
    nickname: nextNickname,
    avatarColor: nextColor,
    avatarUrl: nextAvatarUrl,
    about: nextAbout,
  };

  writeProfileStorage(updated);
  set((prev) => ({
    profile: updated,
    participants: prev.participants.map((p) =>
      sameId(p.userId, current.userId)
        ? {
            ...p,
            userId: updated.userId,
            nickname: updated.nickname,
            avatarColor: updated.avatarColor,
            avatarUrl: updated.avatarUrl,
          }
        : p
    ),
  }));

  if (meta.picture) {
    const pictureUrl = meta.picture;
    const isHttp = /^https?:\/\//i.test(pictureUrl);
    if (isHttp) {
      void fetchImageForLocalCache(pictureUrl).then((cached) => {
        if (cached) {
          setLocalAvatarCache(pictureUrl, cached.dataUrl);
        }
        void savePersistentAvatar({
          pubkey: updated.nostrPubkey,
          hostedUrl: pictureUrl,
          dataUrl: cached?.dataUrl ?? null,
          mimeType: cached?.mimeType ?? null,
        });
      });
    } else {
      setLocalAvatarCache(pictureUrl, pictureUrl);
      void savePersistentAvatar({
        pubkey: updated.nostrPubkey,
        hostedUrl: null,
        dataUrl: pictureUrl,
        mimeType: null,
      });
    }
  }

  configureMeshForProfile(updated, get, set);
  const published = resolvePublishedPresence(
    get().selfStatus,
    get().activeRoomId
  );
  if (userIdChanged) {
    nostrSignaling.start(
      updated,
      get().networkSettings.relays,
      get().friends,
      published,
      { skipInitialProfilePublish: true }
    );
  } else {
    nostrSignaling.updateProfile(
      updated,
      published,
      get().selfStatus === "invisible" ? null : get().activeRoomId,
      false
    );
  }
}

async function hydratePersistentAppConfigOnStart(
  get: StoreGet,
  set: StoreSet
): Promise<void> {
  try {
    const diskCfg = await loadPersistentAppConfig();
    const current = get();

    if (!diskCfg) {
      // Первая миграция (например, обновление со старой версии v4.1.0):
      // сохраняем текущие данные в app_data_dir()/config.json (с шифрованием DPAPI на стороне Rust)
      // и СТРОГО ПОСЛЕ успешной записи удаляем старые открытые секреты из localStorage (Audit 10.2).
      setDiskConfigHydrated(true);
      set({ configHydrating: false });
      void setGameActivityEnabled(current.showGameActivity);
      const savedOk = await flushPersistentAppConfigNow(current);
      if (
        savedOk &&
        (hasLegacyLocalProfileSecret || hasLegacyLocalTurnCredential)
      ) {
        if (purgeLegacyPlaintextSecretsFromLocalStorage(current.networkSettings)) {
          blackBox.logApp(
            "INFO",
            "DPAPI secret migration completed (initial config.json created)"
          );
        }
      }
      return;
    }

    const hasLocalAudio = Boolean(localStorage.getItem(STORAGE_KEYS.audio));
    const diskAudio = isPlainObject(diskCfg.audioSettings)
      ? (diskCfg.audioSettings as Partial<AudioSettings>)
      : {};
    const mergedAudio: AudioSettings = {
      ...DEFAULT_AUDIO_SETTINGS,
      ...diskAudio,
      ...(hasLocalAudio ? current.audioSettings : {}),
    };

    const hasLocalNetwork = Boolean(localStorage.getItem(STORAGE_KEYS.network));
    const diskNet = isPlainObject(diskCfg.networkSettings)
      ? (diskCfg.networkSettings as Partial<NetworkSettings>)
      : {};
    const validDiskRelays = Array.isArray(diskNet.relays)
      ? diskNet.relays.filter(
          (r): r is string => typeof r === "string" && r.trim().length > 0
        )
      : [];
    // INVARIANT: Sanitized localStorage strips turnCredential to ""; always preserve DPAPI-decrypted diskNet.turnCredential (Audit 10.2).
    const resolvedTurnCredential =
      (typeof current.networkSettings.turnCredential === "string" &&
      current.networkSettings.turnCredential.trim().length > 0
        ? current.networkSettings.turnCredential
        : typeof diskNet.turnCredential === "string"
          ? diskNet.turnCredential
          : "") || DEFAULT_NETWORK_SETTINGS.turnCredential;
    const mergedNetwork: NetworkSettings = {
      relays:
        hasLocalNetwork && current.networkSettings.relays.length > 0
          ? current.networkSettings.relays
          : validDiskRelays.length > 0
            ? validDiskRelays
            : [...DEFAULT_NOSTR_RELAYS],
      turnEnabled:
        hasLocalNetwork
          ? current.networkSettings.turnEnabled
          : typeof diskNet.turnEnabled === "boolean"
            ? diskNet.turnEnabled
            : DEFAULT_NETWORK_SETTINGS.turnEnabled,
      turnUrls:
        hasLocalNetwork && current.networkSettings.turnUrls
          ? current.networkSettings.turnUrls
          : typeof diskNet.turnUrls === "string" && diskNet.turnUrls.trim()
            ? diskNet.turnUrls
            : DEFAULT_NETWORK_SETTINGS.turnUrls,
      turnUsername:
        hasLocalNetwork
          ? current.networkSettings.turnUsername
          : typeof diskNet.turnUsername === "string"
            ? diskNet.turnUsername
            : DEFAULT_NETWORK_SETTINGS.turnUsername,
      turnCredential: resolvedTurnCredential,
    };

    const hasLocalStream = Boolean(localStorage.getItem(STORAGE_KEYS.stream));
    const diskStream = isPlainObject(diskCfg.streamConfig)
      ? (diskCfg.streamConfig as Partial<StreamQualityConfig>)
      : {};
    const mergedStream = sanitizeStreamConfig({
      ...DEFAULT_STREAM_CONFIG,
      ...diskStream,
      ...(hasLocalStream ? current.streamConfig : {}),
    });

    const hasLocalOverlay = Boolean(localStorage.getItem(STORAGE_KEYS.overlay));
    const diskOverlay = isPlainObject(diskCfg.overlaySettings)
      ? (diskCfg.overlaySettings as Partial<OverlaySettings>)
      : {};
    const mergedOverlay = sanitizeOverlaySettings({
      ...diskOverlay,
      ...(hasLocalOverlay ? current.overlaySettings : {}),
    });

    const diskPeerVolumes: Record<string, number> = {};
    if (isPlainObject(diskCfg.peerVolumes)) {
      for (const [k, v] of Object.entries(diskCfg.peerVolumes)) {
        if (typeof v === "number" && Number.isFinite(v)) {
          diskPeerVolumes[k] = Math.max(0, Math.min(200, Math.round(v)));
        }
      }
    }
    const mergedPeerVolumes: Record<string, number> = {
      ...diskPeerVolumes,
      ...current.peerVolumes,
    };

    const mergedStreamVolume =
      localStorage.getItem(STORAGE_KEYS.streamVolume) !== null
        ? current.streamVolume
        : typeof diskCfg.streamVolume === "number" &&
            Number.isFinite(diskCfg.streamVolume)
          ? Math.max(0, Math.min(200, Math.round(diskCfg.streamVolume)))
          : current.streamVolume;

    const mergedSelfStatus: UserSelfStatus =
      localStorage.getItem(STORAGE_KEYS.selfStatus) !== null
        ? current.selfStatus
        : diskCfg.selfStatus === "dnd" || diskCfg.selfStatus === "invisible"
          ? diskCfg.selfStatus
          : current.selfStatus;

    const mergedShowGame =
      localStorage.getItem(STORAGE_KEYS.showGameActivity) !== null
        ? current.showGameActivity
        : typeof diskCfg.showGameActivity === "boolean"
          ? diskCfg.showGameActivity
          : current.showGameActivity;

    const mergedShowPerfBadge =
      localStorage.getItem(STORAGE_KEYS.showPerfBadge) !== null
        ? current.showPerfBadge
        : typeof diskCfg.showPerfBadge === "boolean"
          ? diskCfg.showPerfBadge
          : current.showPerfBadge;

    // Профиль: если localStorage пустой (например, после очистки кэша WebView), восстанавливаем из app_data_dir()
    let restoredProfile: UserProfile | null = current.profile;
    let profileRestoredFromDisk = false;
    if (!restoredProfile && isPlainObject(diskCfg.profile)) {
      const candidate = ensureProfileKeys(
        diskCfg.profile as Partial<UserProfile>
      );
      if (candidate) {
        restoredProfile = candidate;
        profileRestoredFromDisk = true;
        writeProfileStorage(candidate);
      }
    }

    // Друзья: объединяем список из localStorage и app_data_dir() без дубликатов
    const mergedFriends: FriendEntry[] = [...current.friends];
    const mergedRuntimePresence: Record<string, FriendRuntimePresence> = {
      ...current.friendRuntimePresence,
    };
    if (Array.isArray(diskCfg.friends)) {
      for (const raw of diskCfg.friends) {
        if (!isPlainObject(raw)) continue;
        const uid = typeof raw.userId === "string" ? raw.userId.trim() : "";
        if (!uid) continue;
        if (mergedFriends.some((f) => sameId(f.userId, uid))) continue;
        const startupPresence = resolveStartupFriendPresence(
          uid,
          typeof raw.lastSeenAt === "number" ? raw.lastSeenAt : null
        );
        const uidKey = normKey(uid);
        if (!mergedRuntimePresence[uidKey]) {
          mergedRuntimePresence[uidKey] = {
            status: startupPresence.status,
            lastSeenAt: startupPresence.lastSeenAt,
            roomId: null,
            currentGame: null,
          };
        }
        mergedFriends.push({
          userId: uid,
          nickname:
            typeof raw.nickname === "string" && raw.nickname.trim()
              ? raw.nickname
              : uid.split("#")[0] || uid,
          avatarColor:
            typeof raw.avatarColor === "string" ? raw.avatarColor : "#3b82f6",
          avatarUrl:
            typeof raw.avatarUrl === "string" ? raw.avatarUrl : undefined,
          about: typeof raw.about === "string" ? raw.about : undefined,
          nostrPubkey:
            typeof raw.nostrPubkey === "string" ? raw.nostrPubkey : undefined,
          status: "offline",
          roomId: null,
          currentGame: null,
          known: Boolean(raw.known),
          lastSeenAt: startupPresence.lastSeenAt,
          volume:
            typeof raw.volume === "number" && Number.isFinite(raw.volume)
              ? Math.max(0, Math.min(200, Math.round(raw.volume)))
              : 100,
        });
      }
    }

    writeStorage(STORAGE_KEYS.audio, mergedAudio);
    writeNetworkStorage(mergedNetwork);
    writeStorage(STORAGE_KEYS.stream, mergedStream);
    writeStorage(STORAGE_KEYS.overlay, mergedOverlay);
    writeStorage(STORAGE_KEYS.peerVolumes, mergedPeerVolumes);
    writeStorage(STORAGE_KEYS.streamVolume, mergedStreamVolume);
    writeStorage(STORAGE_KEYS.selfStatus, mergedSelfStatus);
    writeStorage(STORAGE_KEYS.showGameActivity, mergedShowGame);
    writeStorage(STORAGE_KEYS.showPerfBadge, mergedShowPerfBadge);
    if (mergedFriends.length > 0) {
      writeStorage(STORAGE_KEYS.friends, mergedFriends);
    }

    const diskEdges = sanitizePersistedEdgesMap(diskCfg.friendEdges);
    const mergedFriendEdges = mergeFriendEdgesMaps(current.friendEdges, diskEdges);
    const diskPending = sanitizePersistedQueuedActions(
      diskCfg.pendingFriendActions
    );
    const mergedPendingMap = new Map(
      diskPending.map((q) => [q.peerPubkey.toLowerCase(), q] as const)
    );
    for (const q of current.pendingFriendActions) {
      mergedPendingMap.set(q.peerPubkey.toLowerCase(), q);
    }
    const mergedPendingActions = Array.from(mergedPendingMap.values());
    const derivedRequests = buildDerivedFriendRequests(
      mergedFriendEdges,
      mergedFriends,
      mergedPendingActions
    );
    writeStorage(STORAGE_KEYS.friendEdges, mergedFriendEdges);
    writeStorage(STORAGE_KEYS.pendingFriendActions, mergedPendingActions);

    setDiskConfigHydrated(true);
    set({
      configHydrating: false,
      profile: restoredProfile,
      friends: mergedFriends,
      friendRuntimePresence: mergedRuntimePresence,
      friendEdges: mergedFriendEdges,
      incomingFriendRequests: derivedRequests.incoming,
      outgoingFriendRequests: derivedRequests.outgoing,
      pendingFriendActions: mergedPendingActions,
      audioSettings: mergedAudio,
      networkSettings: mergedNetwork,
      streamConfig: mergedStream,
      streamVolume: mergedStreamVolume,
      peerVolumes: mergedPeerVolumes,
      selfStatus: mergedSelfStatus,
      overlaySettings: mergedOverlay,
      showGameActivity: mergedShowGame,
      showPerfBadge: mergedShowPerfBadge,
    });

    void setPerfBadgeEnabled(mergedShowPerfBadge);
    void setGameActivityEnabled(mergedShowGame);
    void setPttConfig(mergedAudio.pttEnabled, mergedAudio.pttVkCode);
    void setGlobalHotkeysConfig(
      mergedAudio.muteHotkeyVk,
      mergedAudio.muteHotkeyMods,
      mergedAudio.deafenHotkeyVk,
      mergedAudio.deafenHotkeyMods
    );

    audioEngine.hydratePeerVolumes(mergedPeerVolumes);
    audioEngine.setStreamVolume(mergedStreamVolume);
    audioEngine.updateSettings(mergedAudio);
    meshManager.updateSettings(mergedAudio, mergedNetwork);
    meshManager.setStreamQualityConfig(mergedStream);
    soundFX.setOutputDevice(mergedAudio.outputDeviceId);
    soundFX.setUiSoundSettings(
      mergedAudio.uiSoundsVolume,
      mergedAudio.uiSoundsMuted
    );

    if (profileRestoredFromDisk && restoredProfile) {
      await hydrateLocalHistoryForProfile(
        restoredProfile.nostrPubkey,
        get,
        set,
        { replaceExisting: true }
      );
      nostrSignaling.setHistorySyncSinceSec(getLastHistorySyncSec());
      configureMeshForProfile(restoredProfile, get, set);
      nostrSignaling.start(
        restoredProfile,
        mergedNetwork.relays,
        mergedFriends,
        resolvePublishedPresence(mergedSelfStatus, get().activeRoomId),
        { skipInitialProfilePublish: !restoredProfile.avatarUrl }
      );
      void hydratePersistentAvatarOnStart(restoredProfile, get, set);
    }

    if (hasLegacyLocalProfileSecret || hasLegacyLocalTurnCredential) {
      const savedOk = await flushPersistentAppConfigNow(get());
      if (
        savedOk &&
        purgeLegacyPlaintextSecretsFromLocalStorage(get().networkSettings)
      ) {
        blackBox.logApp(
          "INFO",
          "DPAPI secret migration completed: purged legacy plaintext secrets from localStorage"
        );
      }
    } else {
      schedulePersistAppConfig(get(), true);
    }
  } finally {
    setDiskConfigHydrated(true);
    if (get().configHydrating) {
      set({ configHydrating: false });
    }
  }
}

export const createAuthProfileSlice: AppSliceCreator<AuthProfileSlice> = (
  set,
  get
) => ({
  profile: initialProfile,
  selfStatus: initialSelfStatus,
  selfCurrentGame: null,
  showGameActivity: initialShowGameActivity,
  initialized: false,
  configHydrating: isTauriRuntime() && !initialProfile,

  initializeApp: () => {
    if (get().initialized) return;
    set({ initialized: true });

    void getCurrentAppVersion().then((version) => {
      set({ appVersion: version });
      blackBox.setAppStateProvider(() => {
        const st = get();
        const winState: "fg" | "bg" | "tray" = st.mainWindowInTray
          ? "tray"
          : st.mainWindowMinimized ||
              !st.mainWindowFocused ||
              (typeof document !== "undefined" && document.hidden)
            ? "bg"
            : "fg";
        const hasStream =
          Boolean(st.localScreenStream) ||
          Object.keys(st.remoteScreens).length > 0;
        const callState: "idle" | "calling" | "in_call" | "streaming" =
          hasStream
            ? "streaming"
            : st.activeRoomId
              ? st.participants.length <= 1 && st.pendingCallTargets.length > 0
                ? "calling"
                : "in_call"
              : "idle";
        return { window: winState, call: callState };
      });
      blackBox.start(version);
      const migrationSummary = getLegacyMigrationSummary();
      if (migrationSummary) {
        blackBox.logApp(
          "INFO",
          `Legacy v1.x storage migration applied: ${migrationSummary}`
        );
      }
    });

    startUpdateCheckTimers(get);

    audioEngine.hydratePeerVolumes(get().peerVolumes);
    audioEngine.setStreamVolume(get().streamVolume);
    audioEngine.updateSettings(get().audioSettings);
    soundFX.setOutputDevice(get().audioSettings.outputDeviceId);
    soundFX.setUiSoundSettings(
      get().audioSettings.uiSoundsVolume,
      get().audioSettings.uiSoundsMuted
    );

    void setPttConfig(
      get().audioSettings.pttEnabled,
      get().audioSettings.pttVkCode
    );
    void setGlobalHotkeysConfig(
      get().audioSettings.muteHotkeyVk,
      get().audioSettings.muteHotkeyMods,
      get().audioSettings.deafenHotkeyVk,
      get().audioSettings.deafenHotkeyMods
    );
    void getUipiStatus().then((blocked) => {
      if (blocked) set({ uipiBlocked: true });
    });
    void setPerfBadgeEnabled(get().showPerfBadge);
    void setGameActivityEnabled(get().showGameActivity);

    audioEngine.onSpeakingChange((speakingMap) => {
      set({ speakingPeers: speakingMap });
    });

    // Автоматически обновляем deviceId при ротации идентификаторов WebView2,
    // сохраняя связку { deviceId, label, groupId } для следующего запуска
    audioEngine.onInputDeviceResolved((meta) => {
      const current = get().audioSettings;
      if (
        current.inputDeviceId === meta.deviceId &&
        current.inputDeviceMeta?.label === meta.label &&
        current.inputDeviceMeta?.groupId === meta.groupId
      ) {
        return;
      }
      const next = {
        ...current,
        inputDeviceId: meta.deviceId,
        inputDeviceMeta: meta,
      };
      writeStorage(STORAGE_KEYS.audio, next);
      set({ audioSettings: next });
    });

    // Автофолбэк на системное устройство вывода при отключении выбранной гарнитуры (Audit 4.3)
    audioEngine.onOutputDeviceFallback(({ previousLabel }) => {
      const current = get().audioSettings;
      if (current.outputDeviceId !== "default" || current.outputDeviceMeta) {
        const next = {
          ...current,
          outputDeviceId: "default",
          outputDeviceMeta: null,
        };
        writeStorage(STORAGE_KEYS.audio, next);
        set({ audioSettings: next });
      }
      get().pushToast(
        previousLabel
          ? `Устройство вывода «${previousLabel}» отключено — переключено на системное`
          : "Устройство вывода отключено — переключено на системное",
        "info"
      );
    });

    let hasConnectedRelaysOnce = false;
    nostrSignaling.onHealthChange((state, relays) => {
      const prevState = get().connectionState;
      set({ connectionState: state, relays });
      if (state === "connected") {
        flushPendingNostrDmQueue();
        flushPendingFriendActions(get, set);
        if (prevState !== "connected") {
          markPresenceResumeGrace(15_000);
          // При первом подключении ws.onopen уже шлёт подписку friend_relations — не дублируем REQ;
          // при повторном переподключении после обрыва сети принудительно досинхронизируемся.
          if (hasConnectedRelaysOnce) {
            nostrSignaling.requestFriendRelationsSyncNow();
          }
          hasConnectedRelaysOnce = true;
          const runtimeMap = get().friendRuntimePresence;
          for (const f of get().friends) {
            if (getFriendPresence(runtimeMap, f).status !== "offline") {
              scheduleDmPrewarm(f.userId, f.nickname, get);
            }
          }
        }
        if (
          get().activeRoomId &&
          (prevState !== "connected" || meshManager.hasDisconnectedCallPeers())
        ) {
          meshManager.handleSignalingRelaysRecovered();
        }
      }
    });

    nostrSignaling.onSignal((signal) => {
      handleIncomingSignal(signal, get, set);
    });

    nostrSignaling.onFriendRelationEdge((edge, meta) => {
      handleIncomingFriendRelationEdge(edge, meta, get, set);
    });

    nostrSignaling.onStatusBeacon((beacon) => {
      handleIncomingStatusBeacon(beacon, get, set);
    });

    nostrSignaling.onProfileMetadata((meta) => {
      handleIncomingProfileMetadata(meta, get, set);
    });

    nostrSignaling.onSelfProfileRestore((meta) => {
      handleSelfProfileRestore(meta, get, set);
    });

    nostrSignaling.onSelfContactsRestore((backup) => {
      handleSelfContactsRestore(backup, get, set);
    });

    nostrSignaling.onHistorySync((syncEvent) => {
      handleIncomingHistorySync(syncEvent, get, set);
    });

    nostrSignaling.onAppUpdateAvailable((payload) => {
      void get().handleRealtimeUpdateAvailable({
        version: payload.version,
        notes: payload.notes,
        source: "websocket",
      });
    });

    const onBeforeUnload = () => {
      const st = get();
      flushPresenceLastSeenCache();
      schedulePersistHistory(get, true);
      if (st.activeRoomId) {
        const sessionId = getActiveCallSessionId() ?? undefined;
        for (const p of st.participants) {
          if (st.profile && !sameId(p.userId, st.profile.userId)) {
            nostrSignaling.sendDirect(
              p.userId,
              {
                type: "room_leave",
                roomId: st.activeRoomId,
                sessionId,
              },
              p.nostrPubkey
            );
          }
        }
      }
      nostrSignaling.announceOfflineGracefully();
      meshManager.destroy();
      flushPendingVolumeStorage();
      void flushPersistentAppConfigNow(get());
    };
    window.addEventListener("beforeunload", onBeforeUnload);

    const onWindowOnline = () => {
      markPresenceResumeGrace(15_000);
      grantCallPeerRecoveryGrace(25_000);
      meshManager.resetSessionTurnPreference("online");
      nostrSignaling.reconnectDisconnectedRelaysImmediately();
      if (get().activeRoomId) {
        meshManager.handleSignalingRelaysRecovered();
        sendImmediateRoomPingToAllPeers(get);
      }
    };
    const onWindowOffline = () => {
      meshManager.closeIdleOfflineDmPeers();
    };
    window.addEventListener("online", onWindowOnline);
    window.addEventListener("offline", onWindowOffline);
    const navConn = (
      navigator as Navigator & {
        connection?: EventTarget;
        mozConnection?: EventTarget;
        webkitConnection?: EventTarget;
      }
    ).connection;
    if (navConn && typeof navConn.addEventListener === "function") {
      navConn.addEventListener("change", () => {
        grantCallPeerRecoveryGrace(25_000);
        meshManager.resetSessionTurnPreference("connection_change");
        if (get().activeRoomId) {
          sendImmediateRoomPingToAllPeers(get);
        }
      });
    }

    const onWindowBlur = () => {
      blackBox.setWindowObscured(true);
      set({ mainWindowObscured: true, mainWindowFocused: false });
    };
    const onWindowFocus = () => {
      if (!document.hidden) {
        blackBox.setWindowObscured(false);
        set({
          mainWindowObscured: false,
          mainWindowFocused: true,
          mainWindowMinimized: false,
          mainWindowInTray: false,
        });
      }
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        blackBox.setWindowObscured(true);
        set({ mainWindowObscured: true, mainWindowFocused: false });
        flushPresenceLastSeenCache();
        flushPendingVolumeStorage();
        schedulePersistHistory(get, true);
        void flushPersistentAppConfigNow(get());
      } else {
        blackBox.setWindowObscured(false);
        markPresenceResumeGrace(15_000);
        nostrSignaling.reconnectDisconnectedRelaysImmediately();
      }
    };
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("focus", onWindowFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);

    subscribeStore((nextState) => {
      syncGameOverlayNow(nextState, false);
      syncIncomingCallWindowNow(nextState, false);
      schedulePersistAppConfig(nextState, false);
    });

    void isMainWindowForeground()
      .then((isFg) => {
        blackBox.setWindowObscured(!isFg);
        set({
          mainWindowObscured: !isFg,
          mainWindowFocused: isFg,
          mainWindowInTray: false,
        });
      })
      .catch(() => {
        // Игнорируем ошибку IPC в не-Tauri среде
      });

    void onMainWindowVisibility(({ obscured, focused, minimized, inTray }) => {
      blackBox.setWindowObscured(obscured);
      set((prev) => ({
        mainWindowObscured: obscured,
        mainWindowFocused: focused ?? !obscured,
        mainWindowMinimized: minimized ?? (obscured ? prev.mainWindowMinimized : false),
        mainWindowInTray: inTray ?? (obscured ? prev.mainWindowInTray : false),
      }));
      if (!obscured) {
        markPresenceResumeGrace(15_000);
        nostrSignaling.broadcastPresencePing();
        nostrSignaling.probeAllFriends();
      }
    });

    void onPttKeyCaptureCancelled(() => {
      set({ capturingPttKey: false });
    });

    void onGlobalHotkeyCaptureCancelled(() => {
      set({ capturingHotkeyTarget: null });
    });

    void onGlobalHotkeyCaptured(({ target, vkCode, modifiers, label }) => {
      set({ capturingHotkeyTarget: null });
      if (target === "mute") {
        void get().updateAudioSettings({
          muteHotkeyVk: vkCode,
          muteHotkeyMods: modifiers,
          muteHotkeyLabel: label,
        });
        get().pushToast(`Клавиша микрофона (Mute): ${label}`, "success");
      } else {
        void get().updateAudioSettings({
          deafenHotkeyVk: vkCode,
          deafenHotkeyMods: modifiers,
          deafenHotkeyLabel: label,
        });
        get().pushToast(`Клавиша звука (Deafen): ${label}`, "success");
      }
    });

    void onGlobalHotkeyTriggered(({ action }) => {
      if (action === "toggle_mute") {
        get().toggleMute();
      } else if (action === "toggle_deafen") {
        get().toggleDeafen();
      }
    });

    void onPttUipiWarning(({ blocked }) => {
      set({ uipiBlocked: blocked });
    });

    void onNativeStreamEnded(({ reason }) => {
      if (!get().localScreenStream) return;
      blackBox.logRustCapture("WARN", `Native stream ended by backend: ${reason}`);
      get().stopScreenShare();
      if (reason && reason !== "stopped_by_user") {
        get().pushToast(
          reason === "window_closed" || reason === "target_closed"
            ? "Стрим завершён — захваченное окно было закрыто"
            : reason === "device_removed"
              ? "Стрим завершён — видеодрайвер перезагрузился (GPU TDR)"
              : "Стрим завершён — потеряно устройство захвата",
          "info"
        );
      }
    });

    // INVARIANT: Handle Windows Win+L (lock/unlock) and sleep/resume cleanly — release PTT and grant 25s peer grace (Audit 1.5).
    void onSystemPowerEvent(({ kind }) => {
      blackBox.logApp("INFO", `Windows system power/session event: ${kind}`);
      if (kind === "lock" || kind === "suspend") {
        set({ pttHeld: false });
        audioEngine.setPttActive(false);
        flushPresenceLastSeenCache();
        flushPendingVolumeStorage();
        schedulePersistHistory(get, true);
        void flushPersistentAppConfigNow(get());
      } else if (kind === "unlock" || kind === "resume") {
        markPresenceResumeGrace(15_000);
        grantCallPeerRecoveryGrace(25_000);
        nostrSignaling.reconnectDisconnectedRelaysImmediately();
        if (get().activeRoomId) {
          meshManager.handleSignalingRelaysRecovered();
          sendImmediateRoomPingToAllPeers(get);
        }
      }
    });

    void onGameOverlayReady(() => {
      syncGameOverlayNow(get(), true);
    });

    void onIncomingCallReady(() => {
      syncIncomingCallWindowNow(get(), true);
    });

    void onIncomingCallAction(({ action, roomId }) => {
      const current = get().incomingCall;
      if (!current || current.roomId !== roomId) return;
      if (action === "accept") {
        void focusMainWindow();
        get().acceptIncomingCall();
      } else {
        get().declineIncomingCall();
      }
    });

    void onPttState(({ active }) => {
      const st = get();
      if (!st.audioSettings.pttEnabled) return;
      set({ pttHeld: active });
      audioEngine.setPttActive(active);
      if (st.activeRoomId) {
        soundFX.playPttClick(active);
      }
    });

    void onPttKeyCaptured(({ vkCode, label }) => {
      set({ capturingPttKey: false });
      void get().updateAudioSettings({
        pttVkCode: vkCode,
        pttKeyLabel: label,
      });
      get().pushToast(`Клавиша Push-to-Talk: ${label}`, "success");
    });

    void onTrayAction(({ action }) => {
      if (action === "toggle_mute") {
        get().toggleMute();
      } else if (action === "toggle_deafen") {
        get().toggleDeafen();
      }
    });

    void onNotificationOpenChat(({ channelKey }) => {
      if (!channelKey) return;
      if (channelKey === "call") {
        get().openCallChat();
      } else {
        get().openDmChat(channelKey);
      }
    });

    void getCurrentGame().then((game) => {
      set({ selfCurrentGame: game });
      nostrSignaling.setCurrentGame(get().showGameActivity ? game : null);
    });

    void onGameActivityChanged(({ game }) => {
      set({ selfCurrentGame: game });
      nostrSignaling.setCurrentGame(get().showGameActivity ? game : null);
    });

    void onAppUpdateAvailable((payload) => {
      void get().handleRealtimeUpdateAvailable({
        version: payload.version,
        notes: payload.notes,
        source: payload.source ?? "backend_poller",
      });
    });

    startPresenceSweepTimer(get, set);

    // Автоматический запуск бессерверной сети Nostr и восстановление истории, аватарки и конфига из app_data_dir()
    // Подключение к 6 релеям запускаем строго после первого отрисованного кадра интерфейса (0 UI_LAG на старте).
    const scheduleAfterFirstPaint = (fn: () => void) => {
      if (
        typeof window !== "undefined" &&
        typeof window.requestAnimationFrame === "function" &&
        typeof document !== "undefined" &&
        document.visibilityState === "visible"
      ) {
        window.requestAnimationFrame(() => {
          window.requestAnimationFrame(() => {
            window.setTimeout(fn, 0);
          });
        });
      } else {
        window.setTimeout(fn, 0);
      }
    };

    const { profile } = get();
    if (profile) {
      nostrSignaling.setHistorySyncSinceSec(getLastHistorySyncSec());
      configureMeshForProfile(profile, get, set);
      scheduleAfterFirstPaint(() => {
        const latest = get();
        const activeProfile = latest.profile;
        if (!activeProfile) return;
        nostrSignaling.start(
          activeProfile,
          latest.networkSettings.relays,
          latest.friends,
          resolvePublishedPresence(latest.selfStatus, latest.activeRoomId),
          { skipInitialProfilePublish: !activeProfile.avatarUrl }
        );
        void hydrateLocalHistoryForProfile(activeProfile.nostrPubkey, get, set);
        void hydratePersistentAvatarOnStart(activeProfile, get, set);
      });
    }
    if (isTauriRuntime() && !profile) {
      // В Tauri после DPAPI-миграции профиль хранится только в зашифрованном config.json — гидратируем мгновенно
      void hydratePersistentAppConfigOnStart(get, set);
    } else {
      scheduleAfterFirstPaint(() => {
        void hydratePersistentAppConfigOnStart(get, set);
      });
    }
  },

  completeOnboarding: (nickname, avatarColor) => {
    lastSelfProfileEventTs = 0;
    setDiskConfigHydrated(true);
    const profile = generateUserProfile(nickname, avatarColor);
    markHistoryHydratedForNewAccount(profile.nostrPubkey);
    writeProfileStorage(profile);
    set({ profile, configHydrating: false });

    // Перезапускаем sweep-таймер присутствия (мог быть остановлен при logoutProfile, Audit 6.3)
    startPresenceSweepTimer(get, set);
    configureMeshForProfile(profile, get, set);
    nostrSignaling.start(
      profile,
      get().networkSettings.relays,
      get().friends,
      resolvePublishedPresence(get().selfStatus, get().activeRoomId)
    );

    void flushPersistentAppConfigNow(get());
    get().pushToast(`Готово! Ваш ID: ${profile.userId}`, "success");
  },

  loginWithSecretKey: async (rawKey) => {
    const { secretKeyHex, pubkey } = parseSecretKeyInput(rawKey);
    lastSelfProfileEventTs = 0;

    let profile = createProfileFromSecretKey(secretKeyHex, pubkey);
    const savedAvatar = await loadPersistentAvatar(pubkey);
    const restoredDiskAvatar =
      savedAvatar?.hostedUrl || savedAvatar?.dataUrl || undefined;
    if (restoredDiskAvatar) {
      profile = { ...profile, avatarUrl: restoredDiskAvatar };
      if (savedAvatar?.dataUrl) {
        setLocalAvatarCache(restoredDiskAvatar, savedAvatar.dataUrl);
      }
    }

    setDiskConfigHydrated(true);
    writeProfileStorage(profile);
    writeStorage(STORAGE_KEYS.friends, []);
    writeStorage(STORAGE_KEYS.friendEdges, {});
    writeStorage(STORAGE_KEYS.pendingFriendActions, []);
    clearFriendHeartbeatsOnly();

    set({
      profile,
      configHydrating: false,
      friends: [],
      friendRuntimePresence: {},
      friendEdges: {},
      incomingFriendRequests: [],
      outgoingFriendRequests: [],
      pendingFriendActions: [],
      friendActionInFlight: {},
      messagesByChannel: {},
      callLogs: [],
      unreadByChannel: {},
      dmReadyPeers: {},
      dmConnectionState: {},
    });

    await hydrateLocalHistoryForProfile(profile.nostrPubkey, get, set, {
      replaceExisting: true,
    });

    // Перезапускаем sweep-таймер присутствия (мог быть остановлен при logoutProfile, Audit 6.3)
    startPresenceSweepTimer(get, set);
    configureMeshForProfile(profile, get, set);
    // НЕ перезаписываем существующий kind: 0 и справочник пустым профилем — сперва подтягиваем данные с релеев
    nostrSignaling.start(
      profile,
      get().networkSettings.relays,
      [],
      resolvePublishedPresence(get().selfStatus, get().activeRoomId),
      { skipInitialProfilePublish: true, skipDirectoryPublishUntilRestore: true }
    );

    await flushPersistentAppConfigNow(get());
    get().pushToast(
      "Вход выполнен! Восстанавливаем профиль, аватар и контакты из Nostr...",
      "success"
    );
  },

  logoutProfile: async () => {
    const currentProfile = get().profile;
    if (get().activeRoomId) {
      get().leaveCall();
    }

    clearOverlayRuntimeOnLogout();
    clearAllCallRuntimeOnLogout();
    clearChatHistoryRuntimeOnLogout(get().messagesByChannel);
    clearPresenceRuntimeOnLogout();

    nostrSignaling.announceOfflineGracefully();
    nostrSignaling.stop();
    meshManager.destroy();

    writeProfileStorage(null);
    writeNetworkStorage(get().networkSettings);
    try {
      localStorage.removeItem(STORAGE_KEYS.profile);
      localStorage.removeItem(STORAGE_KEYS.legacyProfile);
      localStorage.removeItem(STORAGE_KEYS.friends);
      localStorage.removeItem(STORAGE_KEYS.legacyFriends);
      localStorage.removeItem(STORAGE_KEYS.friendEdges);
      localStorage.removeItem(STORAGE_KEYS.pendingFriendActions);
    } catch {
      // Игнорируем
    }

    clearLocalAvatarCache();
    await clearPersistentAvatar(currentProfile?.nostrPubkey);
    lastSelfProfileEventTs = 0;

    set({
      profile: null,
      friends: [],
      friendRuntimePresence: {},
      friendEdges: {},
      incomingFriendRequests: [],
      outgoingFriendRequests: [],
      pendingFriendActions: [],
      friendActionInFlight: {},
      connectionState: "disconnected",
      activeRoomId: null,
      callStartedAt: null,
      participants: [],
      pendingCallTargets: [],
      incomingCall: null,
      localScreenStream: null,
      remoteScreens: {},
      focusedStreamPeerId: null,
      chatOpen: false,
      activeChatChannel: "call",
      messagesByChannel: {},
      callLogs: [],
      unreadByChannel: {},
      dmReadyPeers: {},
      dmConnectionState: {},
      settingsOpen: false,
      logoutConfirmOpen: false,
      streamConfigOpen: false,
      inviteModalOpen: false,
      profileModalFriendId: null,
      overlayTestSecondsLeft: 0,
    });

    await flushPersistentAppConfigNow(get(), true);
    get().pushToast("Вы вышли из профиля Andromeda", "info");
  },

  updateProfile: (nickname, avatarColor, status, avatarUrl, about) => {
    const current = get().profile;
    if (!current) return;

    const nextAvatarUrl =
      avatarUrl === undefined
        ? current.avatarUrl
        : avatarUrl
          ? avatarUrl
          : undefined;

    const nextAbout =
      about === undefined ? current.about : about.trim().slice(0, 180);

    const updated: UserProfile = {
      ...current,
      nickname: nickname.trim().slice(0, 24) || current.nickname,
      avatarColor,
      avatarUrl: nextAvatarUrl,
      about: nextAbout,
    };
    const nextStatus = status ?? get().selfStatus;
    writeProfileStorage(updated);
    if (status !== undefined) {
      writeStorage(STORAGE_KEYS.selfStatus, nextStatus);
    }

    set((prev) => ({
      profile: updated,
      selfStatus: nextStatus,
      participants: prev.participants.map((p) =>
        sameId(p.userId, updated.userId)
          ? {
              ...p,
              nickname: updated.nickname,
              avatarColor: updated.avatarColor,
              avatarUrl: updated.avatarUrl,
              about: updated.about,
            }
          : p
      ),
    }));

    configureMeshForProfile(updated, get, set);
    const effectiveStatus = resolvePublishedPresence(
      nextStatus,
      get().activeRoomId
    );
    nostrSignaling.updateProfile(
      updated,
      effectiveStatus,
      nextStatus === "invisible" ? null : get().activeRoomId
    );
    const activePeerIds = get()
      .participants.map((p) => p.userId)
      .filter((id) => !sameId(id, updated.userId));
    nostrSignaling.broadcastProfileUpdate(
      updated,
      get().activeRoomId,
      activePeerIds
    );
  },

  setSelfStatus: (status) => {
    writeStorage(STORAGE_KEYS.selfStatus, status);
    set({ selfStatus: status });
    const st = get();
    const published = resolvePublishedPresence(status, st.activeRoomId);
    nostrSignaling.setCurrentGame(
      status === "invisible" || !st.showGameActivity ? null : st.selfCurrentGame
    );
    nostrSignaling.setSelfPresence(
      published,
      status === "invisible" ? null : st.activeRoomId
    );
  },

  setShowGameActivity: (enabled) => {
    writeStorage(STORAGE_KEYS.showGameActivity, enabled);
    set({ showGameActivity: enabled });
    void setGameActivityEnabled(enabled);
    const st = get();
    const publishedGame =
      enabled && st.selfStatus !== "invisible" ? st.selfCurrentGame : null;
    nostrSignaling.setCurrentGame(publishedGame);
  },

  setProfileAvatar: (avatarUrl, persistMeta) => {
    const current = get().profile;
    if (!current) return;
    get().updateProfile(
      current.nickname,
      current.avatarColor,
      undefined,
      avatarUrl ?? null
    );

    if (avatarUrl) {
      const isHttp = /^https?:\/\//i.test(avatarUrl);
      const localDataUrl = persistMeta?.dataUrl ?? (!isHttp ? avatarUrl : null);
      if (localDataUrl) {
        setLocalAvatarCache(avatarUrl, localDataUrl);
      }
      void savePersistentAvatar({
        pubkey: current.nostrPubkey,
        hostedUrl: isHttp ? avatarUrl : null,
        dataUrl: localDataUrl,
        mimeType: persistMeta?.mimeType ?? null,
      });
    } else {
      clearLocalAvatarCache();
      void clearPersistentAvatar(current.nostrPubkey);
    }
  },
});
