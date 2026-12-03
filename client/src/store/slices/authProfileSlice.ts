import { blackBox } from "../../features/diagnostics/blackBox";
import {
  sanitizePersistedEdgesMap,
  sanitizePersistedQueuedActions,
} from "../../features/friends/friendProtocol";
import {
  consumeAndroidPendingCallAction,
  subscribeAndroidCallNotificationActions,
  subscribeAndroidForegroundServiceEvents,
} from "../../features/mobile/androidBridge";
import { isAndroidPlatform } from "../../features/mobile/platform";
import { multiDeviceCallGuard } from "../../features/nostr/multiDeviceSync";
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
  isMainWindowForeground,
  isTauriRuntime,
  loadPersistentAppConfig,
  loadPersistentAvatar,
  onAppUpdateAvailable,
  onGameActivityChanged,
  onGameOverlayReady,
  onIncomingCallAction,
  onIncomingCallReady,
  onMainWindowVisibility,
  onNotificationOpenChat,
  onPttKeyCaptured,
  onPttState,
  onTrayAction,
  savePersistentAvatar,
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
  handleIncomingSignal,
  handleSelfDeviceSync,
  setPendingAndroidAutoAnswer,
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
import {
  flushPersistentAppConfigNow,
  initialProfile,
  initialSelfStatus,
  initialShowGameActivity,
  resetAndroidSyncOnLogout,
  resolvePublishedPresence,
  sameId,
  sanitizeOverlaySettings,
  schedulePersistAppConfig,
  setDiskConfigHydrated,
  STORAGE_KEYS,
  subscribeStore,
  syncAndroidBackgroundRelayConfigIfNeeded,
  syncAndroidForegroundServiceIfNeeded,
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
    writeStorage(STORAGE_KEYS.profile, updated);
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

  writeStorage(STORAGE_KEYS.profile, updated);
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
      // Первая миграция (например, обновление со старой версии):
      // сохраняем все текущие данные из WebView в постоянный app_data_dir()/config.json
      setDiskConfigHydrated(true);
      set({ configHydrating: false });
      schedulePersistAppConfig(current, true);
      return;
    }

    const hasLocalAudio = Boolean(localStorage.getItem(STORAGE_KEYS.audio));
    const mergedAudio: AudioSettings = {
      ...DEFAULT_AUDIO_SETTINGS,
      ...((diskCfg.audioSettings ?? {}) as Partial<AudioSettings>),
      ...(hasLocalAudio ? current.audioSettings : {}),
    };

    const hasLocalNetwork = Boolean(localStorage.getItem(STORAGE_KEYS.network));
    const diskNet = (diskCfg.networkSettings ?? {}) as Partial<NetworkSettings>;
    const mergedNetwork: NetworkSettings = {
      ...DEFAULT_NETWORK_SETTINGS,
      ...diskNet,
      ...(hasLocalNetwork ? current.networkSettings : {}),
      relays:
        hasLocalNetwork && current.networkSettings.relays.length > 0
          ? current.networkSettings.relays
          : Array.isArray(diskNet.relays) && diskNet.relays.length > 0
            ? diskNet.relays
            : [...DEFAULT_NOSTR_RELAYS],
    };

    const hasLocalStream = Boolean(localStorage.getItem(STORAGE_KEYS.stream));
    const mergedStream = sanitizeStreamConfig({
      ...DEFAULT_STREAM_CONFIG,
      ...((diskCfg.streamConfig ?? {}) as Partial<StreamQualityConfig>),
      ...(hasLocalStream ? current.streamConfig : {}),
    });

    const hasLocalOverlay = Boolean(localStorage.getItem(STORAGE_KEYS.overlay));
    const mergedOverlay = sanitizeOverlaySettings({
      ...((diskCfg.overlaySettings ?? {}) as Partial<OverlaySettings>),
      ...(hasLocalOverlay ? current.overlaySettings : {}),
    });

    const mergedPeerVolumes: Record<string, number> = {
      ...(diskCfg.peerVolumes ?? {}),
      ...current.peerVolumes,
    };

    const mergedStreamVolume =
      localStorage.getItem(STORAGE_KEYS.streamVolume) !== null
        ? current.streamVolume
        : typeof diskCfg.streamVolume === "number"
          ? diskCfg.streamVolume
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

    // Профиль: если localStorage пустой (например, после очистки кэша WebView), восстанавливаем из app_data_dir()
    let restoredProfile: UserProfile | null = current.profile;
    let profileRestoredFromDisk = false;
    if (
      !restoredProfile &&
      diskCfg.profile &&
      typeof diskCfg.profile === "object"
    ) {
      const candidate = ensureProfileKeys(
        diskCfg.profile as Partial<UserProfile>
      );
      if (candidate) {
        restoredProfile = candidate;
        profileRestoredFromDisk = true;
        writeStorage(STORAGE_KEYS.profile, candidate);
      }
    }

    // Друзья: объединяем список из localStorage и app_data_dir() без дубликатов
    const mergedFriends: FriendEntry[] = [...current.friends];
    if (Array.isArray(diskCfg.friends)) {
      for (const raw of diskCfg.friends) {
        const uid = typeof raw.userId === "string" ? raw.userId.trim() : "";
        if (!uid) continue;
        if (mergedFriends.some((f) => sameId(f.userId, uid))) continue;
        const startupPresence = resolveStartupFriendPresence(
          uid,
          typeof raw.lastSeenAt === "number" ? raw.lastSeenAt : null
        );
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
          status: startupPresence.status,
          roomId: null,
          currentGame: null,
          known: Boolean(raw.known),
          lastSeenAt: startupPresence.lastSeenAt,
          volume: typeof raw.volume === "number" ? raw.volume : 100,
        });
      }
    }

    writeStorage(STORAGE_KEYS.audio, mergedAudio);
    writeStorage(STORAGE_KEYS.network, mergedNetwork);
    writeStorage(STORAGE_KEYS.stream, mergedStream);
    writeStorage(STORAGE_KEYS.overlay, mergedOverlay);
    writeStorage(STORAGE_KEYS.peerVolumes, mergedPeerVolumes);
    writeStorage(STORAGE_KEYS.streamVolume, mergedStreamVolume);
    writeStorage(STORAGE_KEYS.selfStatus, mergedSelfStatus);
    writeStorage(STORAGE_KEYS.showGameActivity, mergedShowGame);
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
    });

    audioEngine.hydratePeerVolumes(mergedPeerVolumes);
    audioEngine.setStreamVolume(mergedStreamVolume);
    audioEngine.updateSettings(mergedAudio);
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
      configureMeshForProfile(restoredProfile, get, set);
      nostrSignaling.start(
        restoredProfile,
        mergedNetwork.relays,
        mergedFriends,
        resolvePublishedPresence(mergedSelfStatus, get().activeRoomId),
        { skipInitialProfilePublish: !restoredProfile.avatarUrl }
      );
      syncAndroidForegroundServiceIfNeeded(get());
      syncAndroidBackgroundRelayConfigIfNeeded(get());
      void hydratePersistentAvatarOnStart(restoredProfile, get, set);
    }

    schedulePersistAppConfig(get(), true);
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
        const winState: "fg" | "bg" | "tray" =
          typeof document !== "undefined" && document.hidden
            ? "bg"
            : st.mainWindowObscured
              ? "tray"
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
    });

    const isAndroid = isAndroidPlatform();
    startUpdateCheckTimers(get);

    audioEngine.hydratePeerVolumes(get().peerVolumes);
    audioEngine.setStreamVolume(get().streamVolume);
    audioEngine.updateSettings(get().audioSettings);
    soundFX.setOutputDevice(get().audioSettings.outputDeviceId);
    soundFX.setInCall(Boolean(get().activeRoomId));
    soundFX.setUiSoundSettings(
      get().audioSettings.uiSoundsVolume,
      get().audioSettings.uiSoundsMuted
    );

    if (!isAndroid) {
      void setPttConfig(
        get().audioSettings.pttEnabled,
        get().audioSettings.pttVkCode
      );
    }

    audioEngine.onSpeakingChange((speakingMap) => {
      set({ speakingPeers: speakingMap });
    });

    nostrSignaling.onHealthChange((state, relays) => {
      const prevState = get().connectionState;
      set({ connectionState: state, relays });
      if (state === "connected") {
        flushPendingNostrDmQueue();
        flushPendingFriendActions(get, set);
        if (prevState !== "connected") {
          markPresenceResumeGrace(15_000);
          nostrSignaling.requestFriendRelationsSyncNow();
          for (const f of get().friends) {
            if (f.status !== "offline") {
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

    nostrSignaling.onSelfDeviceSync((sync) => {
      handleSelfDeviceSync(sync, get, set);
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
        for (const p of st.participants) {
          if (st.profile && !sameId(p.userId, st.profile.userId)) {
            nostrSignaling.sendDirect(p.userId, {
              type: "room_leave",
              roomId: st.activeRoomId,
            });
          }
        }
      }
      // На Android при смахивании UI НЕ выключаем фоновый сервис и НЕ шлём offline:
      // нативный NostrBackgroundWatcher продолжает ждать входящие звонки в фоне.
      if (!isAndroidPlatform()) {
        nostrSignaling.announceOfflineGracefully();
        meshManager.destroy();
      }
      void flushPersistentAppConfigNow(get());
    };
    window.addEventListener("beforeunload", onBeforeUnload);

    const onWindowOnline = () => {
      markPresenceResumeGrace(15_000);
      nostrSignaling.reconnectDisconnectedRelaysImmediately();
    };
    const onWindowOffline = () => {
      meshManager.closeIdleOfflineDmPeers();
    };
    window.addEventListener("online", onWindowOnline);
    window.addEventListener("offline", onWindowOffline);

    const onWindowBlur = () => {
      set({ mainWindowObscured: true });
    };
    const onWindowFocus = () => {
      if (!document.hidden) {
        set({ mainWindowObscured: false });
      }
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        set({ mainWindowObscured: true });
        flushPresenceLastSeenCache();
        schedulePersistHistory(get, true);
        void flushPersistentAppConfigNow(get());
      } else {
        markPresenceResumeGrace(15_000);
        nostrSignaling.reconnectDisconnectedRelaysImmediately();
        if (isAndroid) {
          const pending = consumeAndroidPendingCallAction();
          if (pending?.action === "answer_incoming_call") {
            const inc = get().incomingCall;
            if (inc && (!pending.roomId || inc.roomId === pending.roomId)) {
              get().acceptIncomingCall();
            } else if (pending.roomId || pending.callerPubkey) {
              setPendingAndroidAutoAnswer({
                roomId: pending.roomId,
                callerPubkey: pending.callerPubkey,
                expiresAt: Date.now() + 35_000,
              });
            }
          } else if (pending?.action === "reject_incoming_call") {
            const inc = get().incomingCall;
            if (inc && (!pending.roomId || inc.roomId === pending.roomId)) {
              get().declineIncomingCall();
            }
          } else if (pending?.action === "open_dm_chat" && pending.peerId) {
            if (pending.peerId === "call") {
              get().openCallChat();
            } else {
              get().openDmChat(pending.peerId);
            }
          }
        }
      }
    };
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("focus", onWindowFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);

    subscribeStore((nextState) => {
      soundFX.setInCall(Boolean(nextState.activeRoomId));
      syncGameOverlayNow(nextState, false);
      syncIncomingCallWindowNow(nextState, false);
      syncAndroidForegroundServiceIfNeeded(nextState);
      syncAndroidBackgroundRelayConfigIfNeeded(nextState);
      schedulePersistAppConfig(nextState, false);
    });

    const handleAndroidCallAction = (event: {
      action:
        | "toggle_mute"
        | "leave_call"
        | "answer_incoming_call"
        | "reject_incoming_call"
        | "open_dm_chat";
      roomId?: string;
      callerPubkey?: string;
      peerId?: string;
    }) => {
      if (event.action === "toggle_mute") {
        get().toggleMute();
      } else if (event.action === "leave_call") {
        get().leaveCall();
      } else if (event.action === "open_dm_chat" && event.peerId) {
        if (event.peerId === "call") {
          get().openCallChat();
        } else {
          get().openDmChat(event.peerId);
        }
      } else if (event.action === "answer_incoming_call") {
        const inc = get().incomingCall;
        if (inc && (!event.roomId || inc.roomId === event.roomId)) {
          setPendingAndroidAutoAnswer(null);
          get().acceptIncomingCall();
        } else if (event.roomId || event.callerPubkey) {
          setPendingAndroidAutoAnswer({
            roomId: event.roomId,
            callerPubkey: event.callerPubkey,
            expiresAt: Date.now() + 35_000,
          });
        }
      } else if (event.action === "reject_incoming_call") {
        setPendingAndroidAutoAnswer(null);
        const inc = get().incomingCall;
        if (inc && (!event.roomId || inc.roomId === event.roomId)) {
          get().declineIncomingCall();
        }
      }
    };

    subscribeAndroidCallNotificationActions(handleAndroidCallAction);
    if (isAndroid) {
      const initialPending = consumeAndroidPendingCallAction();
      if (initialPending) {
        handleAndroidCallAction(initialPending);
      }
    }

    subscribeAndroidForegroundServiceEvents();

    if (!isAndroid) {
      void isMainWindowForeground().then((isFg) => {
        set({ mainWindowObscured: !isFg });
      });

      void onMainWindowVisibility(({ obscured }) => {
        set({ mainWindowObscured: obscured });
        if (!obscured) {
          markPresenceResumeGrace(15_000);
          nostrSignaling.broadcastPresencePing();
          nostrSignaling.probeAllFriends();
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
    }

    startPresenceSweepTimer(get, set);

    // Автоматический запуск бессерверной сети Nostr и восстановление истории, аватарки и конфига из app_data_dir()
    const { profile, networkSettings, friends, selfStatus, activeRoomId } =
      get();
    if (profile) {
      nostrSignaling.setHistorySyncSinceSec(getLastHistorySyncSec());
      void hydrateLocalHistoryForProfile(profile.nostrPubkey, get, set);
      configureMeshForProfile(profile, get, set);
      nostrSignaling.start(
        profile,
        networkSettings.relays,
        friends,
        resolvePublishedPresence(selfStatus, activeRoomId),
        { skipInitialProfilePublish: !profile.avatarUrl }
      );
      syncAndroidForegroundServiceIfNeeded(get());
      syncAndroidBackgroundRelayConfigIfNeeded(get());
      void hydratePersistentAvatarOnStart(profile, get, set);
    }
    void hydratePersistentAppConfigOnStart(get, set);
  },

  completeOnboarding: (nickname, avatarColor) => {
    lastSelfProfileEventTs = 0;
    setDiskConfigHydrated(true);
    const profile = generateUserProfile(nickname, avatarColor);
    markHistoryHydratedForNewAccount(profile.nostrPubkey);
    writeStorage(STORAGE_KEYS.profile, profile);
    set({ profile, configHydrating: false });

    configureMeshForProfile(profile, get, set);
    nostrSignaling.start(
      profile,
      get().networkSettings.relays,
      get().friends,
      resolvePublishedPresence(get().selfStatus, get().activeRoomId)
    );

    schedulePersistAppConfig(get(), true);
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
    writeStorage(STORAGE_KEYS.profile, profile);
    writeStorage(STORAGE_KEYS.friends, []);
    writeStorage(STORAGE_KEYS.friendEdges, {});
    writeStorage(STORAGE_KEYS.pendingFriendActions, []);
    clearFriendHeartbeatsOnly();

    set({
      profile,
      configHydrating: false,
      friends: [],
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

    configureMeshForProfile(profile, get, set);
    // НЕ перезаписываем существующий kind: 0 и справочник пустым профилем — сперва подтягиваем данные с релеев
    nostrSignaling.start(
      profile,
      get().networkSettings.relays,
      [],
      resolvePublishedPresence(get().selfStatus, get().activeRoomId),
      { skipInitialProfilePublish: true, skipDirectoryPublishUntilRestore: true }
    );

    schedulePersistAppConfig(get(), true);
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

    resetAndroidSyncOnLogout();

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
    multiDeviceCallGuard.clear();
    await clearPersistentAvatar(currentProfile?.nostrPubkey);
    lastSelfProfileEventTs = 0;

    set({
      profile: null,
      friends: [],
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
    writeStorage(STORAGE_KEYS.profile, updated);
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
