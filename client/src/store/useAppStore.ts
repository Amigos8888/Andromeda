import type { Update } from "@tauri-apps/plugin-updater";
import { create } from "zustand";
import { blackBox } from "../features/diagnostics/blackBox";
import {
  clearAndroidBackgroundRelayConfig,
  consumeAndroidPendingCallAction,
  dismissAndroidIncomingCallNotification,
  saveAndroidBackgroundRelayConfig,
  showAndroidIncomingCallNotification,
  showAndroidMessageNotification,
  subscribeAndroidCallNotificationActions,
  subscribeAndroidForegroundServiceEvents,
  syncAndroidForegroundService,
  type AndroidUpdateProgressPayload,
} from "../features/mobile/androidBridge";
import {
  checkAndroidReleaseUpdate,
  downloadAndInstallAndroidApk,
  type AndroidReleaseInfo,
} from "../features/mobile/androidUpdater";
import { isAndroidPlatform } from "../features/mobile/platform";
import {
  buildCallLogChatMessage,
  chatMessageToSyncPayload,
  loadPersistedHistory,
  MAX_SYNCED_EVENT_IDS,
  mergeCallLogChronologically,
  mergeChatMessageChronologically,
  resolveCanonicalChannelKey,
  savePersistedHistory,
  syncedPayloadToChatMessage,
  type CallLogEntry,
  type IncomingHistorySyncEvent,
} from "../features/nostr/historySync";
import {
  multiDeviceCallGuard,
  type SelfDeviceSyncPayload,
} from "../features/nostr/multiDeviceSync";
import {
  clampOverlayOpacity,
  clampOverlayScalePercent,
} from "../features/overlay/overlayMetrics";
import { fetchImageForLocalCache } from "../features/profile/avatarUploader";
import {
  clearLocalAvatarCache,
  getCachedLocalAvatar,
  setLocalAvatarCache,
} from "../features/profile/localAvatarCache";
import {
  nostrSignaling,
  type RelayConnectionState,
} from "../services/nostrSignaling";
import {
  clearPersistentAvatar,
  configureGameOverlay,
  emitGameOverlayState,
  emitIncomingCallState,
  focusMainWindow,
  getCurrentGame,
  isMainWindowForeground,
  isTauriRuntime,
  loadPersistentAppConfig,
  loadPersistentAvatar,
  onGameActivityChanged,
  onGameOverlayReady,
  onIncomingCallAction,
  onIncomingCallReady,
  onMainWindowVisibility,
  onNotificationOpenChat,
  onPttKeyCaptured,
  onPttState,
  onTrayAction,
  savePersistentAppConfig,
  savePersistentAvatar,
  setGameOverlayVisible,
  setIncomingCallWindowVisible,
  setPttConfig,
  setScreenSharePriority,
  showSystemNotification,
  updateCallRuntimeState,
  type OverlayWindowConfig,
  type PersistedAppConfigSnapshot,
} from "../services/tauriBridge";
import {
  FALLBACK_APP_VERSION,
  checkForAppUpdate,
  downloadAndInstallUpdate,
  fetchLatestManifestNotes,
  getCurrentAppVersion,
} from "../services/updaterService";
import {
  DEFAULT_AUDIO_SETTINGS,
  DEFAULT_NETWORK_SETTINGS,
  DEFAULT_NOSTR_RELAYS,
  DEFAULT_OVERLAY_SETTINGS,
  DEFAULT_STREAM_CONFIG,
  type AudioSettings,
  type ChatMessage,
  type FriendEntry,
  type GameOverlayPayload,
  type IncomingCallState,
  type IncomingCallWindowPayload,
  type NetworkSettings,
  type OverlayCorner,
  type OverlayParticipantItem,
  type OverlaySettings,
  type PeerConnectionMeta,
  type RelayHealth,
  type RemoteScreenStream,
  type StreamQualityConfig,
  type UserProfile,
  type UserSelfStatus,
} from "../types/app";
import {
  CALL_INVITE_TTL_MS,
  MAX_ROOM_PARTICIPANTS,
  type IncomingProfileMetadata,
  type IncomingSelfContactsBackup,
  type IncomingStatusBeacon,
  type IncomingVerifiedSignal,
  type PresenceStatus,
  type RoomParticipant,
} from "../types/signaling";
import {
  createProfileFromSecretKey,
  ensureProfileKeys,
  generateUserProfile,
  parseSecretKeyInput,
} from "../utils/identity";
import { soundFX } from "../utils/sounds";
import { audioEngine } from "../webrtc/audioEngine";
import { meshManager, type DmConnectionState } from "../webrtc/meshManager";
import {
  getResolutionLabel,
  getTargetBitrateMbps,
  sanitizeStreamConfig,
} from "../webrtc/screenCapture";

const STORAGE_KEYS = {
  profile: "sparta:profile:v2",
  legacyProfile: "sparta:profile:v1",
  friends: "sparta:friends:v2",
  legacyFriends: "sparta:friends:v1",
  audio: "sparta:audio:v1",
  network: "sparta:network:v2",
  stream: "sparta:stream:v2",
  legacyStream: "sparta:stream:v1",
  streamVolume: "sparta:streamVolume:v1",
  peerVolumes: "sparta:peerVolumes:v1",
  selfStatus: "sparta:selfStatus:v1",
  overlay: "sparta:overlay:v1",
  showGameActivity: "sparta:showGameActivity:v1",
  presenceCache: "sparta:presenceLastSeen:v1",
} as const;

const PRESENCE_STALE_MS = 48_000;
const OPTIMISTIC_ONLINE_WINDOW_MS = 30_000;
const PRESENCE_PONG_DEDUP_MS = 1_500;
const PRESENCE_SWEEP_INTERVAL_MS = 5_000;
const DM_PREWARM_STEP_MS = 350;
const DM_PREWARM_MAX_PEERS = 8;
const OUTGOING_INVITE_REPEAT_MS = 4_000;
const UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1_000; // Каждые 15 минут
const STARTUP_UPDATE_CHECK_DELAY_MS = 3_000; // Через 3 секунды после запуска
const MAX_MESSAGES_PER_CHANNEL = 300;
const MAX_OVERLAY_INLINE_AVATAR_LEN = 350_000;

function revokeBlobUrlIfNeeded(url?: string): void {
  if (url && url.startsWith("blob:")) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Игнорируем
    }
  }
}

function revokeMessagesBlobUrls(
  messagesByChannel: Record<string, ChatMessage[]>
): void {
  for (const list of Object.values(messagesByChannel)) {
    for (const msg of list) {
      revokeBlobUrlIfNeeded(msg.attachment?.url);
    }
  }
}

function appendBoundedMessage(
  existing: ChatMessage[] | undefined,
  nextMessage: ChatMessage
): ChatMessage[] {
  const prev = existing ?? [];
  if (prev.length < MAX_MESSAGES_PER_CHANNEL) {
    return [...prev, nextMessage];
  }
  const overflow = prev.length - MAX_MESSAGES_PER_CHANNEL + 1;
  for (let i = 0; i < overflow; i += 1) {
    revokeBlobUrlIfNeeded(prev[i]?.attachment?.url);
  }
  return [...prev.slice(overflow), nextMessage];
}

function readStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeStorage(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    console.warn(`[Storage] Failed to persist ${key}:`, err);
    blackBox.logError(
      "STORAGE_WRITE_ERROR",
      err instanceof Error ? err.message : String(err),
      { key }
    );
  }
}

function normKey(id: string): string {
  return id.trim().toLowerCase();
}

function sameId(a: string, b: string): boolean {
  return normKey(a) === normKey(b);
}

function resolvePublishedPresence(
  selfStatus: UserSelfStatus,
  activeRoomId: string | null
): PresenceStatus {
  if (selfStatus === "invisible") return "offline";
  if (activeRoomId) return "in_call";
  return selfStatus;
}

export interface ToastNotice {
  id: string;
  text: string;
  tone: "info" | "success" | "error";
}

interface AppStoreState {
  profile: UserProfile | null;
  selfStatus: UserSelfStatus;
  selfCurrentGame: string | null;
  showGameActivity: boolean;
  friends: FriendEntry[];
  audioSettings: AudioSettings;
  networkSettings: NetworkSettings;
  streamConfig: StreamQualityConfig;
  streamVolume: number;
  overlaySettings: OverlaySettings;
  overlayTestSecondsLeft: number;
  mainWindowObscured: boolean;

  connectionState: RelayConnectionState;
  relays: RelayHealth[];

  activeRoomId: string | null;
  callStartedAt: number | null;
  participants: RoomParticipant[];
  pendingCallTargets: string[];
  incomingCall: IncomingCallState | null;
  muted: boolean;
  deafened: boolean;
  pttHeld: boolean;
  speakingPeers: Record<string, boolean>;
  peerMeta: Record<string, PeerConnectionMeta>;
  peerVolumes: Record<string, number>;

  localScreenStream: MediaStream | null;
  remoteScreens: Record<string, RemoteScreenStream>;
  focusedStreamPeerId: string | null;
  streamViewerVisible: boolean;

  chatOpen: boolean;
  activeChatChannel: string;
  messagesByChannel: Record<string, ChatMessage[]>;
  callLogs: CallLogEntry[];
  unreadByChannel: Record<string, number>;
  dmReadyPeers: Record<string, boolean>;
  dmConnectionState: Record<string, DmConnectionState>;

  settingsOpen: boolean;
  logoutConfirmOpen: boolean;
  streamConfigOpen: boolean;
  inviteModalOpen: boolean;
  profileModalFriendId: string | null;
  capturingPttKey: boolean;
  toasts: ToastNotice[];

  // Автообновление OTA (tauri-plugin-updater)
  appVersion: string;
  updateStatus:
    | "idle"
    | "checking"
    | "available"
    | "downloading"
    | "installing"
    | "up_to_date"
    | "error";
  availableUpdate: Update | null;
  updateVersion: string | null;
  updateNotes: string | null;
  updateProgress: number;
  updateDownloadedBytes: number;
  updateTotalBytes: number;
  updateError: string | null;

  androidUpdateRelease: AndroidReleaseInfo | null;
  androidUpdateChecking: boolean;
  androidUpdateProgress: AndroidUpdateProgressPayload | null;

  initialized: boolean;
  configHydrating: boolean;
  initializeApp: () => void;

  checkForUpdates: (silent?: boolean) => Promise<boolean>;
  installAvailableUpdate: () => Promise<void>;
  checkForAndroidUpdates: (silent?: boolean) => Promise<boolean>;
  installAndroidUpdate: () => void;

  completeOnboarding: (nickname: string, avatarColor: string) => void;
  loginWithSecretKey: (rawKey: string) => Promise<void>;
  logoutProfile: () => Promise<void>;
  updateProfile: (
    nickname: string,
    avatarColor: string,
    status?: UserSelfStatus,
    avatarUrl?: string | null,
    about?: string
  ) => void;
  setSelfStatus: (status: UserSelfStatus) => void;
  setShowGameActivity: (enabled: boolean) => void;
  setProfileAvatar: (
    avatarUrl: string | undefined,
    persistMeta?: { dataUrl?: string | null; mimeType?: string | null }
  ) => void;
  openFriendProfile: (userId: string | null) => void;
  addFriend: (targetId: string) => void;
  removeFriend: (targetId: string) => void;
  setFriendVolume: (userId: string, volume: number) => void;
  refreshFriendsPresence: () => void;

  updateAudioSettings: (
    patch: Partial<AudioSettings>,
    restartMic?: boolean
  ) => Promise<void>;
  updateNetworkSettings: (patch: Partial<NetworkSettings>) => void;
  setStreamConfig: (patch: Partial<StreamQualityConfig>) => void;
  updateLiveStreamConfig: (patch: Partial<StreamQualityConfig>) => Promise<void>;
  setStreamVolume: (volume: number) => void;
  updateOverlaySettings: (patch: Partial<OverlaySettings>) => void;
  triggerOverlayTest: () => void;

  startCall: (targetIds: string[]) => void;
  inviteToCall: (targetId: string) => void;
  acceptIncomingCall: () => void;
  declineIncomingCall: () => void;
  cancelOutgoingTarget: (targetId: string) => void;
  leaveCall: () => void;

  toggleMute: () => void;
  toggleDeafen: () => void;
  startScreenShare: (config: StreamQualityConfig) => Promise<void>;
  stopScreenShare: () => void;
  setFocusedStreamPeerId: (peerId: string | null) => void;
  openStreamViewer: (peerId: string) => void;
  setStreamViewerVisible: (visible: boolean) => void;

  setChatOpen: (open: boolean) => void;
  openDmChat: (friendUserId: string) => void;
  reconnectDmChat: (friendUserId: string) => void;
  openCallChat: () => void;
  sendChatText: (text: string) => void;
  sendChatFile: (file: File) => Promise<void>;

  setSettingsOpen: (open: boolean) => void;
  setLogoutConfirmOpen: (open: boolean) => void;
  setStreamConfigOpen: (open: boolean) => void;
  setInviteModalOpen: (open: boolean) => void;
  setCapturingPttKey: (capturing: boolean) => void;
  pushToast: (text: string, tone?: ToastNotice["tone"]) => void;
  dismissToast: (id: string) => void;
}

const rawInitialProfile =
  readStorage<Partial<UserProfile> | null>(STORAGE_KEYS.profile, null) ??
  readStorage<Partial<UserProfile> | null>(STORAGE_KEYS.legacyProfile, null);
const initialProfile = rawInitialProfile
  ? ensureProfileKeys(rawInitialProfile)
  : null;
if (initialProfile) {
  writeStorage(STORAGE_KEYS.profile, initialProfile);
}

const presenceLastSeenCache: Record<string, number> = (() => {
  const raw = readStorage<Record<string, unknown>>(STORAGE_KEYS.presenceCache, {});
  const clean: Record<string, number> = {};
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) {
        clean[normKey(k)] = v;
      }
    }
  }
  return clean;
})();
let presenceCachePersistTimer: number | null = null;
const friendLastHeartbeatAt = new Map<string, number>();

function flushPresenceLastSeenCache(): void {
  if (presenceCachePersistTimer !== null) {
    window.clearTimeout(presenceCachePersistTimer);
    presenceCachePersistTimer = null;
  }
  writeStorage(STORAGE_KEYS.presenceCache, presenceLastSeenCache);
}

function updatePresenceLastSeenCache(userId: string, ts: number | null): void {
  const key = normKey(userId);
  if (ts === null) {
    if (!(key in presenceLastSeenCache)) return;
    delete presenceLastSeenCache[key];
  } else {
    const prev = presenceLastSeenCache[key] ?? 0;
    if (ts - prev < 1_000) return;
    presenceLastSeenCache[key] = ts;
  }
  if (presenceCachePersistTimer === null && typeof window !== "undefined") {
    presenceCachePersistTimer = window.setTimeout(() => {
      flushPresenceLastSeenCache();
    }, 1_500);
  }
}

function resolveStartupFriendPresence(
  userId: string,
  storedLastSeenAt: number | null | undefined
): { status: "online" | "offline"; lastSeenAt: number | null } {
  const key = normKey(userId);
  const cachedTs = presenceLastSeenCache[key] ?? 0;
  const diskTs =
    typeof storedLastSeenAt === "number" && Number.isFinite(storedLastSeenAt)
      ? storedLastSeenAt
      : 0;
  const effectiveTs = Math.max(cachedTs, diskTs);
  if (effectiveTs <= 0) {
    return { status: "offline", lastSeenAt: null };
  }
  if (Date.now() - effectiveTs < OPTIMISTIC_ONLINE_WINDOW_MS) {
    friendLastHeartbeatAt.set(key, effectiveTs);
    return { status: "online", lastSeenAt: effectiveTs };
  }
  return { status: "offline", lastSeenAt: effectiveTs };
}

const rawInitialFriends = readStorage<FriendEntry[]>(
  STORAGE_KEYS.friends,
  readStorage<FriendEntry[]>(STORAGE_KEYS.legacyFriends, [])
);
const initialFriends: FriendEntry[] = rawInitialFriends.map((f) => {
  const startupPresence = resolveStartupFriendPresence(f.userId, f.lastSeenAt);
  return {
    ...f,
    status: startupPresence.status,
    lastSeenAt: startupPresence.lastSeenAt,
    roomId: null,
    currentGame: null,
    volume: typeof f.volume === "number" ? f.volume : 100,
  };
});

const initialHistorySnapshot = loadPersistedHistory(initialProfile?.nostrPubkey);
const syncedHistoryEventIds = new Set<string>(
  initialHistorySnapshot.syncedEventIds
);
const publishedHistoryMsgIds = new Set<string>();
let lastHistorySyncSec = initialHistorySnapshot.lastSyncedSec;
let historyPersistTimer: number | null = null;
const notifiedMessageIds = new Set<string>();
const lastPresencePongSentAt = new Map<string, number>();
const dmPrewarmQueue: Array<{ userId: string; nickname: string }> = [];
const dmPrewarmAttemptedAt = new Map<string, number>();
let dmPrewarmTimer: number | null = null;
interface PendingNostrDmItem {
  channelKey: string;
  msgId: string;
  senderName: string;
  senderColor: string;
  text: string;
  timestamp: number;
  friendPubkey?: string;
  queuedAt: number;
}
const pendingNostrDmQueue: PendingNostrDmItem[] = [];
const pendingHistorySyncEvents: IncomingHistorySyncEvent[] = [];
let historySyncBatchTimer: number | null = null;
let screenShareStartInFlight = false;
let lastAndroidBgConfigSig = "";

function scheduleDmPrewarm(
  userId: string,
  nickname: string,
  get: () => AppStoreState
): void {
  const st = get();
  if (!st.profile || sameId(st.profile.userId, userId)) return;
  if (nostrSignaling.getConnectedCount() === 0) return;
  if (meshManager.isDmConnected(userId)) return;

  const key = normKey(userId);
  const now = Date.now();
  const lastAttempt = dmPrewarmAttemptedAt.get(key) ?? 0;
  if (now - lastAttempt < 25_000) return;
  if (dmPrewarmQueue.some((item) => normKey(item.userId) === key)) return;
  if (dmPrewarmQueue.length >= DM_PREWARM_MAX_PEERS) return;

  dmPrewarmQueue.push({ userId, nickname });

  if (dmPrewarmTimer !== null) return;
  const drainNext = () => {
    dmPrewarmTimer = null;
    if (dmPrewarmQueue.length === 0) return;
    if (nostrSignaling.getConnectedCount() === 0) {
      dmPrewarmQueue.length = 0;
      return;
    }
    const next = dmPrewarmQueue.shift();
    if (next) {
      const curState = get();
      const friend = curState.friends.find((f) => sameId(f.userId, next.userId));
      if (
        friend &&
        friend.status !== "offline" &&
        !meshManager.isDmConnected(friend.userId)
      ) {
        dmPrewarmAttemptedAt.set(normKey(friend.userId), Date.now());
        void yieldUiFrame().then(() => {
          if (!meshManager.isDmConnected(friend.userId)) {
            meshManager.ensureDmConnection(
              friend.userId,
              friend.nickname,
              true,
              undefined,
              false,
              true
            );
          }
        });
      }
    }
    if (dmPrewarmQueue.length > 0) {
      dmPrewarmTimer = window.setTimeout(drainNext, DM_PREWARM_STEP_MS);
    }
  };
  dmPrewarmTimer = window.setTimeout(drainNext, DM_PREWARM_STEP_MS);
}

function flushPendingNostrDmQueue(): void {
  if (pendingNostrDmQueue.length === 0) return;
  if (nostrSignaling.getConnectedCount() === 0) return;
  const now = Date.now();
  const remaining: PendingNostrDmItem[] = [];
  for (const item of pendingNostrDmQueue) {
    if (now - item.queuedAt > 120_000) continue;
    const sent = nostrSignaling.sendDirect(
      item.channelKey,
      {
        type: "chat_notify",
        msgId: item.msgId,
        channelKey: item.channelKey,
        senderName: item.senderName,
        senderColor: item.senderColor,
        text: item.text,
        timestamp: item.timestamp,
      },
      item.friendPubkey
    );
    if (!sent) {
      remaining.push(item);
    }
  }
  pendingNostrDmQueue.length = 0;
  pendingNostrDmQueue.push(...remaining);
}

function sendPresencePongIfNeeded(
  targetId: string,
  targetPubkey: string | undefined,
  get: () => AppStoreState
): void {
  const st = get();
  const profile = st.profile;
  if (!profile) return;
  const key = normKey(targetId);
  const now = Date.now();
  const prev = lastPresencePongSentAt.get(key) ?? 0;
  if (now - prev < PRESENCE_PONG_DEDUP_MS) return;
  lastPresencePongSentAt.set(key, now);

  const myStatus = resolvePublishedPresence(st.selfStatus, st.activeRoomId);
  const myGame =
    st.selfStatus === "invisible" || !st.showGameActivity
      ? null
      : st.selfCurrentGame;
  nostrSignaling.sendDirect(
    targetId,
    {
      type: "presence_pong",
      from: {
        userId: profile.userId,
        nickname: profile.nickname,
        avatarColor: profile.avatarColor,
        avatarUrl: profile.avatarUrl,
        about: profile.about,
        currentGame: myGame,
        nostrPubkey: profile.nostrPubkey,
      },
      status: myStatus,
      roomId: st.selfStatus === "invisible" ? null : st.activeRoomId,
      currentGame: myGame,
    },
    targetPubkey
  );
}

function yieldUiFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function" &&
      typeof document !== "undefined" &&
      document.visibilityState === "visible"
    ) {
      window.requestAnimationFrame(() => {
        window.setTimeout(resolve, 0);
      });
    } else {
      window.setTimeout(resolve, 0);
    }
  });
}

function notifyIncomingChatMessage(
  params: {
    msgId: string;
    channelKey: string;
    senderName: string;
    text: string;
    attachmentName?: string;
    isImage?: boolean;
  },
  get: () => AppStoreState
): void {
  if (notifiedMessageIds.has(params.msgId)) return;
  notifiedMessageIds.add(params.msgId);
  if (notifiedMessageIds.size > 400) {
    const first = notifiedMessageIds.values().next().value;
    if (first) notifiedMessageIds.delete(first);
  }

  const st = get();
  const isChatVisible =
    typeof document !== "undefined" &&
    !document.hidden &&
    !st.mainWindowObscured &&
    st.chatOpen &&
    sameId(st.activeChatChannel, params.channelKey);

  const shouldPlaySound =
    st.selfStatus !== "dnd" &&
    !st.deafened &&
    !st.audioSettings.uiSoundsMuted &&
    st.audioSettings.uiSoundsVolume > 0;

  const cleanText = params.text.trim();
  const bodyText = cleanText
    ? cleanText.slice(0, 240)
    : params.isImage
      ? "Отправил(а) изображение"
      : params.attachmentName
        ? `Отправил(а) файл: ${params.attachmentName}`
        : "Новое сообщение";

  if (isChatVisible) {
    if (shouldPlaySound) {
      soundFX.playMessageReceived();
    }
    return;
  }

  if (isAndroidPlatform()) {
    const shownNative = showAndroidMessageNotification({
      peerId: params.channelKey,
      senderName: params.senderName,
      bodyText,
      playSound: shouldPlaySound,
    });
    if (!shownNative && shouldPlaySound) {
      soundFX.playMessageReceived();
    }
    return;
  }

  const playedWebAudio = shouldPlaySound ? soundFX.playMessageReceived() : false;
  void showSystemNotification({
    title: params.senderName,
    body: bodyText,
    channelKey: params.channelKey,
    silent: !shouldPlaySound || playedWebAudio,
  });
}
let pendingAndroidAutoAnswer: {
  roomId?: string;
  callerPubkey?: string;
  expiresAt: number;
} | null = null;

interface ActiveCallTrackingMeta {
  roomId: string;
  direction: "incoming" | "outgoing";
  startedAt: number;
  answeredAt: number | null;
  remotePeers: Map<string, { userId: string; nickname: string }>;
  pendingTargets: Map<string, { userId: string; nickname: string }>;
}
let activeCallMeta: ActiveCallTrackingMeta | null = null;

const initialAudio: AudioSettings = {
  ...DEFAULT_AUDIO_SETTINGS,
  ...readStorage<Partial<AudioSettings>>(STORAGE_KEYS.audio, {}),
};

const storedNetwork = readStorage<Partial<NetworkSettings>>(
  STORAGE_KEYS.network,
  {}
);
const storedTurnUrls = (storedNetwork.turnUrls ?? "").trim();
const needsDefaultTurnMigration = storedTurnUrls.length === 0;
const initialNetwork: NetworkSettings = {
  ...DEFAULT_NETWORK_SETTINGS,
  ...storedNetwork,
  relays:
    Array.isArray(storedNetwork.relays) && storedNetwork.relays.length > 0
      ? storedNetwork.relays
      : [...DEFAULT_NOSTR_RELAYS],
  ...(needsDefaultTurnMigration
    ? {
        turnEnabled: true,
        turnUrls: DEFAULT_NETWORK_SETTINGS.turnUrls,
        turnUsername: DEFAULT_NETWORK_SETTINGS.turnUsername,
        turnCredential: DEFAULT_NETWORK_SETTINGS.turnCredential,
      }
    : {}),
};
if (needsDefaultTurnMigration) {
  writeStorage(STORAGE_KEYS.network, initialNetwork);
}

const rawStoredStreamV2 = readStorage<
  (Partial<Omit<StreamQualityConfig, "resolution" | "fps">> & {
    resolution?: string;
    fps?: number;
  }) | null
>(STORAGE_KEYS.stream, null);
const rawLegacyStream = rawStoredStreamV2
  ? null
  : readStorage<
      Partial<Omit<StreamQualityConfig, "resolution" | "fps">> & {
        resolution?: string;
        fps?: number;
      }
    >(STORAGE_KEYS.legacyStream, {});
const initialStream: StreamQualityConfig = rawStoredStreamV2
  ? sanitizeStreamConfig({
      ...DEFAULT_STREAM_CONFIG,
      ...rawStoredStreamV2,
    })
  : sanitizeStreamConfig({
      ...DEFAULT_STREAM_CONFIG,
      ...(rawLegacyStream ?? {}),
      // При миграции с v1 пересчитываем целевой битрейт по новой динамической таблице
      bitrateMbps: undefined,
    });
if (
  !rawStoredStreamV2 ||
  rawStoredStreamV2.resolution !== initialStream.resolution ||
  rawStoredStreamV2.encoder !== initialStream.encoder ||
  rawStoredStreamV2.fps !== initialStream.fps
) {
  writeStorage(STORAGE_KEYS.stream, initialStream);
}
const initialStreamVolume = readStorage<number>(STORAGE_KEYS.streamVolume, 100);
const storedPeerVolumes = readStorage<Record<string, number>>(
  STORAGE_KEYS.peerVolumes,
  {}
);
const initialPeerVolumes: Record<string, number> = {};
for (const [k, v] of Object.entries(storedPeerVolumes)) {
  if (typeof v === "number" && Number.isFinite(v)) {
    initialPeerVolumes[normKey(k)] = Math.max(0, Math.min(200, Math.round(v)));
  }
}
for (const f of initialFriends) {
  const k = normKey(f.userId);
  if (initialPeerVolumes[k] === undefined) {
    initialPeerVolumes[k] = f.volume;
  }
}

const rawInitialSelfStatus = readStorage<string>(
  STORAGE_KEYS.selfStatus,
  "online"
);
const initialSelfStatus: UserSelfStatus =
  rawInitialSelfStatus === "dnd" || rawInitialSelfStatus === "invisible"
    ? rawInitialSelfStatus
    : "online";

function sanitizeOverlaySettings(
  raw: Partial<OverlaySettings>
): OverlaySettings {
  const validCorners: OverlayCorner[] = [
    "top-left",
    "top-right",
    "bottom-left",
    "bottom-right",
  ];
  const corner: OverlayCorner =
    raw.corner && validCorners.includes(raw.corner)
      ? raw.corner
      : DEFAULT_OVERLAY_SETTINGS.corner;
  const offsetX =
    typeof raw.offsetX === "number" && Number.isFinite(raw.offsetX)
      ? Math.max(8, Math.min(64, Math.round(raw.offsetX)))
      : DEFAULT_OVERLAY_SETTINGS.offsetX;
  const offsetY =
    typeof raw.offsetY === "number" && Number.isFinite(raw.offsetY)
      ? Math.max(8, Math.min(64, Math.round(raw.offsetY)))
      : DEFAULT_OVERLAY_SETTINGS.offsetY;
  const opacity = clampOverlayOpacity(
    raw.opacity,
    DEFAULT_OVERLAY_SETTINGS.opacity
  );
  const fallbackScalePct = raw.scale === "compact" ? 85 : 100;
  const scalePercent = clampOverlayScalePercent(
    raw.scalePercent,
    fallbackScalePct
  );
  return {
    enabled:
      typeof raw.enabled === "boolean"
        ? raw.enabled
        : DEFAULT_OVERLAY_SETTINGS.enabled,
    corner,
    offsetX,
    offsetY,
    displayMode: raw.displayMode === "speaking" ? "speaking" : "all",
    scale: scalePercent < 90 ? "compact" : "normal",
    scalePercent,
    opacity,
  };
}

const initialOverlay: OverlaySettings = sanitizeOverlaySettings(
  readStorage<Partial<OverlaySettings>>(STORAGE_KEYS.overlay, {})
);
const initialShowGameActivity: boolean =
  readStorage<boolean>(STORAGE_KEYS.showGameActivity, true) !== false;

let presenceSweepTimer: number | null = null;
let startupUpdateTimer: number | null = null;
let updateCheckTimer: number | null = null;
let overlayTestTimer: number | null = null;
let lastOverlayVisible = false;
let lastAndroidFgServiceSig = "";

function syncAndroidForegroundServiceIfNeeded(state: AppStoreState): void {
  if (!isAndroidPlatform()) return;

  if (!state.profile) {
    if (lastAndroidFgServiceSig !== "off") {
      lastAndroidFgServiceSig = "off";
      syncAndroidForegroundService({ mode: "off" });
    }
    return;
  }

  const totalRelays = Math.max(1, state.relays.length || DEFAULT_NOSTR_RELAYS.length);
  const connectedRelays = state.relays.filter((r) => r.status === "connected").length;

  if (state.activeRoomId) {
    const others = state.participants
      .filter((p) => !state.profile || !sameId(p.userId, state.profile.userId))
      .map((p) => p.nickname)
      .slice(0, 3);
    const title =
      others.length > 0
        ? `Andromeda • Идёт разговор (${others.join(", ")})`
        : "Andromeda • Идёт разговор";
    const subtitle = state.muted
      ? "Микрофон выключен"
      : "Микрофон активен • Свёрнутый режим";
    const startedAt = state.callStartedAt ?? Date.now();
    const sig = `in_call|${state.activeRoomId}|${state.muted ? 1 : 0}|${title}|${startedAt}|${connectedRelays}/${totalRelays}`;
    if (sig === lastAndroidFgServiceSig) return;
    lastAndroidFgServiceSig = sig;

    syncAndroidForegroundService({
      mode: "in_call",
      title,
      subtitle,
      muted: state.muted,
      startedAtMs: startedAt,
      connectedRelays,
      totalRelays,
    });
    return;
  }

  const subtitle =
    connectedRelays > 0
      ? `Подключено релеев: ${connectedRelays}/${totalRelays} • Ожидание звонков и сообщений`
      : `Подключение к релеям: 0/${totalRelays} • Ожидание звонков и сообщений`;
  const sig = `online|${connectedRelays}/${totalRelays}`;
  if (sig === lastAndroidFgServiceSig) return;
  lastAndroidFgServiceSig = sig;

  syncAndroidForegroundService({
    mode: "online",
    title: "Andromeda • В сети",
    subtitle,
    connectedRelays,
    totalRelays,
  });
}

function syncAndroidBackgroundRelayConfigIfNeeded(state: AppStoreState): void {
  if (!isAndroidPlatform()) return;
  if (!state.profile) {
    if (lastAndroidBgConfigSig !== "") {
      lastAndroidBgConfigSig = "";
      clearAndroidBackgroundRelayConfig();
    }
    return;
  }

  const inboxTagHash = nostrSignaling.computeInboxTagHash(state.profile.userId);
  const relays =
    state.networkSettings.relays.length > 0
      ? state.networkSettings.relays
      : DEFAULT_NOSTR_RELAYS;
  const friendPubkeys = state.friends
    .map((f) => f.nostrPubkey ?? "")
    .filter((pk) => pk.length === 64);
  const msgSoundsMuted =
    state.selfStatus === "dnd" ||
    state.audioSettings.uiSoundsMuted ||
    state.audioSettings.uiSoundsVolume <= 0;
  const friendsSig = state.friends
    .filter((f) => f.nostrPubkey && f.nostrPubkey.length === 64)
    .map((f) => `${f.nostrPubkey}:${f.nickname}`)
    .sort()
    .join("|");
  const sig = `${inboxTagHash}|${state.profile.nostrPubkey}|${state.profile.userId}|${relays.join(",")}|${friendsSig}|${msgSoundsMuted ? 1 : 0}`;
  if (sig === lastAndroidBgConfigSig) return;
  lastAndroidBgConfigSig = sig;

  const { bootstrapKeyHex, convKeysByPubkey } =
    nostrSignaling.exportBackgroundCryptoKeys(friendPubkeys);

  saveAndroidBackgroundRelayConfig({
    inboxTagHash,
    selfPubkey: state.profile.nostrPubkey,
    userId: state.profile.userId,
    relays,
    friends: state.friends,
    bootstrapKeyHex,
    convKeysByPubkey,
    msgSoundsMuted,
  });
}

function rememberSyncedHistoryEventId(eventId: string): void {
  syncedHistoryEventIds.add(eventId);
  while (syncedHistoryEventIds.size > MAX_SYNCED_EVENT_IDS) {
    const first = syncedHistoryEventIds.values().next().value;
    if (!first) break;
    syncedHistoryEventIds.delete(first);
  }
}

function schedulePersistHistory(state: AppStoreState, immediate = false): void {
  const pubkey = state.profile?.nostrPubkey;
  if (!pubkey) return;
  if (historyPersistTimer !== null) {
    window.clearTimeout(historyPersistTimer);
    historyPersistTimer = null;
  }
  const flush = () => {
    historyPersistTimer = null;
    const writeNow = () => {
      const current = useAppStore.getState();
      const snap = current.profile?.nostrPubkey === pubkey ? current : state;
      savePersistedHistory(pubkey, {
        messagesByChannel: snap.messagesByChannel,
        callLogs: snap.callLogs,
        syncedEventIds: Array.from(syncedHistoryEventIds),
        lastSyncedSec: lastHistorySyncSec,
      });
    };
    if (
      !immediate &&
      typeof window !== "undefined" &&
      "requestIdleCallback" in window
    ) {
      (
        window as Window & {
          requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => number;
        }
      ).requestIdleCallback(writeNow, { timeout: 1_200 });
    } else {
      writeNow();
    }
  };
  if (immediate) {
    flush();
  } else {
    historyPersistTimer = window.setTimeout(flush, 350);
  }
}

function hydrateLocalHistoryForProfile(
  pubkey: string,
  set: (
    partial:
      | Partial<AppStoreState>
      | ((s: AppStoreState) => Partial<AppStoreState>)
  ) => void
): void {
  const snap = loadPersistedHistory(pubkey);
  syncedHistoryEventIds.clear();
  for (const id of snap.syncedEventIds) {
    syncedHistoryEventIds.add(id);
  }
  lastHistorySyncSec = snap.lastSyncedSec;
  nostrSignaling.setHistorySyncSinceSec(lastHistorySyncSec);
  set({
    messagesByChannel: snap.messagesByChannel,
    callLogs: snap.callLogs,
  });
}

function publishAndPersistChatMessage(
  msg: ChatMessage,
  get: () => AppStoreState
): void {
  const st = get();
  schedulePersistHistory(st, false);
  if (!st.profile || publishedHistoryMsgIds.has(msg.id)) return;
  const payload = chatMessageToSyncPayload(msg);
  if (!payload) return;
  publishedHistoryMsgIds.add(msg.id);
  if (publishedHistoryMsgIds.size > 1_000) {
    const first = publishedHistoryMsgIds.values().next().value;
    if (first) publishedHistoryMsgIds.delete(first);
  }
  // Отдаём кадр отрисовке сообщения, затем выполняем self-NIP-44 публикацию kind: 4444
  window.setTimeout(() => {
    const eventId = nostrSignaling.publishHistorySyncRecord(payload);
    if (eventId) {
      rememberSyncedHistoryEventId(eventId);
      const nowSec = Math.floor(Date.now() / 1000);
      if (nowSec > lastHistorySyncSec) {
        lastHistorySyncSec = nowSec;
      }
      schedulePersistHistory(get(), false);
    }
  }, 0);
}

function recordCallLogEntry(
  entry: CallLogEntry,
  get: () => AppStoreState,
  set: (
    partial:
      | Partial<AppStoreState>
      | ((s: AppStoreState) => Partial<AppStoreState>)
  ) => void,
  publishToNostr = true
): void {
  const st = get();
  const canonicalChannel = resolveCanonicalChannelKey(entry.peerId, st.friends);
  const callMsg = buildCallLogChatMessage(entry, canonicalChannel);

  set((prev) => {
    const mergedLogs = mergeCallLogChronologically(prev.callLogs, entry);
    const mergedMsgs = mergeChatMessageChronologically(
      prev.messagesByChannel[canonicalChannel],
      callMsg
    );
    if (!mergedLogs.addedOrUpdated && !mergedMsgs.added) {
      return {};
    }
    return {
      callLogs: mergedLogs.list,
      messagesByChannel: {
        ...prev.messagesByChannel,
        [canonicalChannel]: mergedMsgs.list,
      },
    };
  });

  if (publishToNostr && st.profile) {
    const eventId = nostrSignaling.publishHistorySyncRecord({
      v: 1,
      kind: "call_log",
      entry,
    });
    if (eventId) {
      rememberSyncedHistoryEventId(eventId);
      const nowSec = Math.floor(Date.now() / 1000);
      if (nowSec > lastHistorySyncSec) {
        lastHistorySyncSec = nowSec;
      }
    }
  }
  schedulePersistHistory(get(), false);
}

function runPresenceStalenessSweep(
  get: () => AppStoreState,
  set: (
    partial:
      | Partial<AppStoreState>
      | ((s: AppStoreState) => Partial<AppStoreState>)
  ) => void
): void {
  const st = get();
  const now = Date.now();
  let changed = false;

  const updated = st.friends.map((f) => {
    if (f.status === "offline") return f;
    const key = normKey(f.userId);

    // Собеседник в нашем текущем активном звонке всегда считается онлайн
    if (
      st.activeRoomId &&
      st.participants.some((p) => sameId(p.userId, f.userId))
    ) {
      friendLastHeartbeatAt.set(key, now);
      return f;
    }

    const lastBeat = friendLastHeartbeatAt.get(key) ?? f.lastSeenAt;
    if (lastBeat === null || now - lastBeat > PRESENCE_STALE_MS) {
      changed = true;
      friendLastHeartbeatAt.delete(key);
      return {
        ...f,
        status: "offline" as const,
        roomId: null,
        currentGame: null,
      };
    }
    return f;
  });

  if (changed) {
    set({ friends: updated });
  }
}

function touchFriendHeartbeat(
  userId: string,
  get: () => AppStoreState,
  set: (
    partial:
      | Partial<AppStoreState>
      | ((s: AppStoreState) => Partial<AppStoreState>)
  ) => void,
  options?: { promoteIfOffline?: boolean; roomId?: string | null }
): void {
  const key = normKey(userId);
  const now = Date.now();
  friendLastHeartbeatAt.set(key, now);
  updatePresenceLastSeenCache(userId, now);

  const st = get();
  const existing = st.friends.find((f) => sameId(f.userId, userId));
  if (!existing) return;

  const shouldPromote =
    Boolean(options?.promoteIfOffline) && existing.status === "offline";
  const nextStatus = shouldPromote
    ? options?.roomId
      ? ("in_call" as const)
      : ("online" as const)
    : existing.status;

  if (shouldPromote) {
    scheduleDmPrewarm(existing.userId, existing.nickname, get);
  }

  if (!shouldPromote && existing.lastSeenAt !== null && now - existing.lastSeenAt < 5_000) {
    return;
  }

  set((prev) => ({
    friends: prev.friends.map((f) =>
      sameId(f.userId, userId)
        ? {
            ...f,
            status: nextStatus,
            roomId: options?.roomId !== undefined ? options.roomId : f.roomId,
            lastSeenAt: now,
          }
        : f
    ),
  }));
}
let configPersistTimer: number | null = null;
let diskConfigHydrated = !isTauriRuntime();
let lastPersistedConfigRefs: {
  profile: UserProfile | null;
  friends: FriendEntry[];
  audioSettings: AudioSettings;
  networkSettings: NetworkSettings;
  streamConfig: StreamQualityConfig;
  streamVolume: number;
  peerVolumes: Record<string, number>;
  selfStatus: UserSelfStatus;
  overlaySettings: OverlaySettings;
  showGameActivity: boolean;
} | null = null;

function buildPersistedConfigSnapshot(
  state: AppStoreState,
  explicitLogout = false
): PersistedAppConfigSnapshot {
  return {
    profile: state.profile
      ? (state.profile as unknown as Record<string, unknown>)
      : null,
    friends: state.friends.map((f) => ({
      userId: f.userId,
      nickname: f.nickname,
      avatarColor: f.avatarColor,
      avatarUrl: f.avatarUrl,
      about: f.about,
      nostrPubkey: f.nostrPubkey,
      known: f.known,
      lastSeenAt: f.lastSeenAt,
      volume: f.volume,
    })),
    audioSettings: state.audioSettings as unknown as Record<string, unknown>,
    networkSettings: state.networkSettings as unknown as Record<
      string,
      unknown
    >,
    streamConfig: state.streamConfig as unknown as Record<string, unknown>,
    streamVolume: state.streamVolume,
    peerVolumes: state.peerVolumes,
    selfStatus: state.selfStatus,
    overlaySettings: state.overlaySettings as unknown as Record<
      string,
      unknown
    >,
    showGameActivity: state.showGameActivity,
    ...(explicitLogout ? { explicitLogout: true } : {}),
  };
}

function flushPersistentAppConfigNow(
  state: AppStoreState,
  explicitLogout = false
): Promise<void> {
  if (!diskConfigHydrated && !explicitLogout) {
    return Promise.resolve();
  }
  if (configPersistTimer !== null) {
    window.clearTimeout(configPersistTimer);
    configPersistTimer = null;
  }
  lastPersistedConfigRefs = {
    profile: state.profile,
    friends: state.friends,
    audioSettings: state.audioSettings,
    networkSettings: state.networkSettings,
    streamConfig: state.streamConfig,
    streamVolume: state.streamVolume,
    peerVolumes: state.peerVolumes,
    selfStatus: state.selfStatus,
    overlaySettings: state.overlaySettings,
    showGameActivity: state.showGameActivity,
  };
  return savePersistentAppConfig(
    buildPersistedConfigSnapshot(state, explicitLogout)
  );
}

function schedulePersistAppConfig(
  state: AppStoreState,
  immediate = false,
  explicitLogout = false
): void {
  // Никогда не перезаписываем config.json на диске до завершения стартовой гидратации
  if (!diskConfigHydrated && !explicitLogout) {
    return;
  }

  const prev = lastPersistedConfigRefs;
  if (
    !immediate &&
    prev &&
    prev.profile === state.profile &&
    prev.friends === state.friends &&
    prev.audioSettings === state.audioSettings &&
    prev.networkSettings === state.networkSettings &&
    prev.streamConfig === state.streamConfig &&
    prev.streamVolume === state.streamVolume &&
    prev.peerVolumes === state.peerVolumes &&
    prev.selfStatus === state.selfStatus &&
    prev.overlaySettings === state.overlaySettings &&
    prev.showGameActivity === state.showGameActivity
  ) {
    return;
  }

  lastPersistedConfigRefs = {
    profile: state.profile,
    friends: state.friends,
    audioSettings: state.audioSettings,
    networkSettings: state.networkSettings,
    streamConfig: state.streamConfig,
    streamVolume: state.streamVolume,
    peerVolumes: state.peerVolumes,
    selfStatus: state.selfStatus,
    overlaySettings: state.overlaySettings,
    showGameActivity: state.showGameActivity,
  };

  if (configPersistTimer !== null) {
    window.clearTimeout(configPersistTimer);
    configPersistTimer = null;
  }

  const flush = () => {
    configPersistTimer = null;
    void savePersistentAppConfig(
      buildPersistedConfigSnapshot(state, explicitLogout)
    );
  };

  if (immediate) {
    flush();
  } else {
    configPersistTimer = window.setTimeout(flush, 300);
  }
}

async function hydratePersistentAppConfigOnStart(
  get: () => AppStoreState,
  set: (
    partial:
      | Partial<AppStoreState>
      | ((s: AppStoreState) => Partial<AppStoreState>)
  ) => void
): Promise<void> {
  try {
    const diskCfg = await loadPersistentAppConfig();
    const current = get();

    if (!diskCfg) {
      // Первая миграция (например, обновление со старой версии):
      // сохраняем все текущие данные из WebView в постоянный app_data_dir()/config.json
      diskConfigHydrated = true;
      set({ configHydrating: false });
      schedulePersistAppConfig(current, true);
      return;
    }

    // Восстанавливаем настройки (deep merge с дефолтами), если localStorage был очищен при обновлении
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
    if (!restoredProfile && diskCfg.profile && typeof diskCfg.profile === "object") {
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
          avatarUrl: typeof raw.avatarUrl === "string" ? raw.avatarUrl : undefined,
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

    diskConfigHydrated = true;
    set({
      configHydrating: false,
      profile: restoredProfile,
      friends: mergedFriends,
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
    soundFX.setOutputDevice(mergedAudio.outputDeviceId);
    soundFX.setUiSoundSettings(
      mergedAudio.uiSoundsVolume,
      mergedAudio.uiSoundsMuted
    );

    if (profileRestoredFromDisk && restoredProfile) {
      hydrateLocalHistoryForProfile(restoredProfile.nostrPubkey, set);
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
    diskConfigHydrated = true;
    if (get().configHydrating) {
      set({ configHydrating: false });
    }
  }
}
let lastOverlayConfigKey = "";
let lastOverlayPayloadSig = "";
let lastIncomingCallWinVisible = false;
let lastIncomingCallRoomId = "";
let lastSelfProfileEventTs = 0;
const ringTimeouts = new Map<string, number>();
const ringRepeatTimers = new Map<string, number>();
let incomingExpireTimer: number | null = null;

/**
 * Выбирает компактный URL аватара для IPC-передачи в окно game-overlay:
 * - Если есть https:// ссылка — передаём её (~60 байт, браузер кэширует на диске),
 *   исключая многомегабайтную сериализацию base64 GIF на каждом VAD-тике речи.
 * - Локальный data-URL передаём только если нет https:// или он <= 350 КБ.
 */
function resolveOverlayAvatarUrl(rawUrl?: string): string | undefined {
  if (!rawUrl) return undefined;
  if (/^https?:\/\//i.test(rawUrl)) {
    return rawUrl;
  }
  const cached = getCachedLocalAvatar(rawUrl);
  if (cached && cached.length <= MAX_OVERLAY_INLINE_AVATAR_LEN) {
    return cached;
  }
  return rawUrl.length <= MAX_OVERLAY_INLINE_AVATAR_LEN ? rawUrl : undefined;
}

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

function syncGameOverlayNow(state: AppStoreState, force = false): void {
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

function clearRingTimeout(targetId: string): void {
  const key = targetId.trim().toLowerCase();
  const handle = ringTimeouts.get(key);
  if (handle !== undefined) {
    window.clearTimeout(handle);
    ringTimeouts.delete(key);
  }
  const repeatHandle = ringRepeatTimers.get(key);
  if (repeatHandle !== undefined) {
    window.clearInterval(repeatHandle);
    ringRepeatTimers.delete(key);
  }
}

function clearAllRingTimeouts(): void {
  for (const handle of ringTimeouts.values()) {
    window.clearTimeout(handle);
  }
  ringTimeouts.clear();
  for (const repeatHandle of ringRepeatTimers.values()) {
    window.clearInterval(repeatHandle);
  }
  ringRepeatTimers.clear();
}

function buildIncomingCallWindowPayload(
  state: AppStoreState
): IncomingCallWindowPayload | null {
  const inc = state.incomingCall;
  if (!inc) return null;
  const friendRecord = state.friends.find((f) => sameId(f.userId, inc.from.userId));
  return {
    roomId: inc.roomId,
    callerUserId: inc.from.userId,
    callerNickname: inc.from.nickname,
    callerAvatarColor: inc.from.avatarColor,
    callerAvatarUrl: resolveOverlayAvatarUrl(
      inc.from.avatarUrl ?? friendRecord?.avatarUrl
    ),
    extraParticipants: Math.max(0, inc.participants.length - 1),
    expiresAt: inc.expiresAt,
  };
}

function syncIncomingCallWindowNow(state: AppStoreState, force = false): void {
  if (isAndroidPlatform()) return;
  const shouldShow = state.incomingCall !== null && state.mainWindowObscured;

  if (!shouldShow) {
    if (lastIncomingCallWinVisible) {
      lastIncomingCallWinVisible = false;
      lastIncomingCallRoomId = "";
      void setIncomingCallWindowVisible(false);
    }
    return;
  }

  const payload = buildIncomingCallWindowPayload(state);
  if (!payload) return;

  if (force || !lastIncomingCallWinVisible) {
    lastIncomingCallWinVisible = true;
    lastIncomingCallRoomId = payload.roomId;
    void setIncomingCallWindowVisible(true);
    void emitIncomingCallState(payload);
  } else if (lastIncomingCallRoomId !== payload.roomId) {
    lastIncomingCallRoomId = payload.roomId;
    void emitIncomingCallState(payload);
  }
}

function dismissIncomingCallArtifacts(): void {
  clearIncomingExpireTimer();
  soundFX.stopRingtone();
  dismissAndroidIncomingCallNotification();
  if (lastIncomingCallWinVisible) {
    lastIncomingCallWinVisible = false;
    lastIncomingCallRoomId = "";
    void setIncomingCallWindowVisible(false);
  }
}

function clearIncomingExpireTimer(): void {
  if (incomingExpireTimer !== null) {
    window.clearTimeout(incomingExpireTimer);
    incomingExpireTimer = null;
  }
}

export const useAppStore = create<AppStoreState>((set, get) => ({
  profile: initialProfile,
  selfStatus: initialSelfStatus,
  selfCurrentGame: null,
  showGameActivity: initialShowGameActivity,
  friends: initialFriends,
  audioSettings: initialAudio,
  networkSettings: initialNetwork,
  streamConfig: initialStream,
  streamVolume: initialStreamVolume,
  overlaySettings: initialOverlay,
  overlayTestSecondsLeft: 0,
  mainWindowObscured: false,

  connectionState: "disconnected",
  relays: initialNetwork.relays.map((url) => ({
    url,
    status: "disconnected",
    latencyMs: null,
  })),

  activeRoomId: null,
  callStartedAt: null,
  participants: [],
  pendingCallTargets: [],
  incomingCall: null,
  muted: false,
  deafened: false,
  pttHeld: false,
  speakingPeers: {},
  peerMeta: {},
  peerVolumes: initialPeerVolumes,

  localScreenStream: null,
  remoteScreens: {},
  focusedStreamPeerId: null,
  streamViewerVisible: true,

  chatOpen: false,
  activeChatChannel: "call",
  messagesByChannel: initialHistorySnapshot.messagesByChannel,
  callLogs: initialHistorySnapshot.callLogs,
  unreadByChannel: {},
  dmReadyPeers: {},
  dmConnectionState: {},

  settingsOpen: false,
  logoutConfirmOpen: false,
  streamConfigOpen: false,
  inviteModalOpen: false,
  profileModalFriendId: null,
  capturingPttKey: false,
  toasts: [],

  appVersion: FALLBACK_APP_VERSION,
  updateStatus: "idle",
  availableUpdate: null,
  updateVersion: null,
  updateNotes: null,
  updateProgress: 0,
  updateDownloadedBytes: 0,
  updateTotalBytes: 0,
  updateError: null,

  androidUpdateRelease: null,
  androidUpdateChecking: false,
  androidUpdateProgress: null,

  initialized: false,
  configHydrating: isTauriRuntime() && !initialProfile,

  initializeApp: () => {
    if (get().initialized) return;
    set({ initialized: true });

    // Читаем актуальную версию приложения из метаданных Tauri, запускаем «Чёрный ящик» и тихие проверки OTA (3 сек + каждые 15 мин) только на ПК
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
    }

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
        if (prevState !== "connected") {
          // Фоновый прогрев P2P-каналов для уже известных онлайн-друзей
          for (const f of get().friends) {
            if (f.status !== "offline") {
              scheduleDmPrewarm(f.userId, f.nickname, get);
            }
          }
        }
      }
    });

    nostrSignaling.onSignal((signal) => {
      handleIncomingSignal(signal, get, set);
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

    const onBeforeUnload = () => {
      const st = get();
      flushPresenceLastSeenCache();
      schedulePersistHistory(st, true);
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
      }
      void flushPersistentAppConfigNow(get());
    };
    window.addEventListener("beforeunload", onBeforeUnload);

    const onWindowOnline = () => {
      runPresenceStalenessSweep(get, set);
    };
    window.addEventListener("online", onWindowOnline);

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
        schedulePersistHistory(get(), true);
        void flushPersistentAppConfigNow(get());
      } else {
        runPresenceStalenessSweep(get, set);
        if (isAndroid) {
          const pending = consumeAndroidPendingCallAction();
          if (pending?.action === "answer_incoming_call") {
            const inc = get().incomingCall;
            if (inc && (!pending.roomId || inc.roomId === pending.roomId)) {
              get().acceptIncomingCall();
            } else if (pending.roomId || pending.callerPubkey) {
              pendingAndroidAutoAnswer = {
                roomId: pending.roomId,
                callerPubkey: pending.callerPubkey,
                expiresAt: Date.now() + 35_000,
              };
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

    useAppStore.subscribe((nextState) => {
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
          pendingAndroidAutoAnswer = null;
          get().acceptIncomingCall();
        } else if (event.roomId || event.callerPubkey) {
          // Холодный старт WebView после ответа с экрана блокировки: авто-принимаем ближайший call_invite
          pendingAndroidAutoAnswer = {
            roomId: event.roomId,
            callerPubkey: event.callerPubkey,
            expiresAt: Date.now() + 35_000,
          };
        }
      } else if (event.action === "reject_incoming_call") {
        pendingAndroidAutoAnswer = null;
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
    }

    // Периодическая проверка устаревших онлайн-статусов (каждые 5 сек с порогом 48 сек)
    if (presenceSweepTimer !== null) {
      window.clearInterval(presenceSweepTimer);
    }
    presenceSweepTimer = window.setInterval(() => {
      runPresenceStalenessSweep(get, set);
    }, PRESENCE_SWEEP_INTERVAL_MS);

    // Автоматический запуск бессерверной сети Nostr и восстановление вечной аватарки и конфига из app_data_dir()
    const { profile, networkSettings, friends, selfStatus, activeRoomId } =
      get();
    if (profile) {
      nostrSignaling.setHistorySyncSinceSec(lastHistorySyncSec);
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
    diskConfigHydrated = true;
    const profile = generateUserProfile(nickname, avatarColor);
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

    diskConfigHydrated = true;
    writeStorage(STORAGE_KEYS.profile, profile);
    writeStorage(STORAGE_KEYS.friends, []);
    friendLastHeartbeatAt.clear();
    publishedHistoryMsgIds.clear();
    const restoredHistory = loadPersistedHistory(profile.nostrPubkey);
    syncedHistoryEventIds.clear();
    for (const id of restoredHistory.syncedEventIds) {
      syncedHistoryEventIds.add(id);
    }
    lastHistorySyncSec = restoredHistory.lastSyncedSec;
    nostrSignaling.setHistorySyncSinceSec(lastHistorySyncSec);

    set({
      profile,
      configHydrating: false,
      friends: [],
      messagesByChannel: restoredHistory.messagesByChannel,
      callLogs: restoredHistory.callLogs,
      unreadByChannel: {},
      dmReadyPeers: {},
      dmConnectionState: {},
    });

    configureMeshForProfile(profile, get, set);
    // НЕ перезаписываем существующий kind: 0 пустым профилем — сперва подтягиваем данные с релеев
    nostrSignaling.start(
      profile,
      get().networkSettings.relays,
      [],
      resolvePublishedPresence(get().selfStatus, get().activeRoomId),
      { skipInitialProfilePublish: true }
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

    clearAllRingTimeouts();
    dismissIncomingCallArtifacts();
    soundFX.stopDialtone();
    revokeMessagesBlobUrls(get().messagesByChannel);
    activeCallMeta = null;
    pendingAndroidAutoAnswer = null;
    friendLastHeartbeatAt.clear();
    lastPresencePongSentAt.clear();
    dmPrewarmQueue.length = 0;
    dmPrewarmAttemptedAt.clear();
    if (dmPrewarmTimer !== null) {
      window.clearTimeout(dmPrewarmTimer);
      dmPrewarmTimer = null;
    }
    pendingNostrDmQueue.length = 0;
    pendingHistorySyncEvents.length = 0;
    if (historySyncBatchTimer !== null) {
      window.clearTimeout(historySyncBatchTimer);
      historySyncBatchTimer = null;
    }
    syncedHistoryEventIds.clear();
    publishedHistoryMsgIds.clear();
    lastHistorySyncSec = 0;

    nostrSignaling.announceOfflineGracefully();
    nostrSignaling.stop();
    meshManager.destroy();

    if (isAndroidPlatform()) {
      lastAndroidBgConfigSig = "";
      clearAndroidBackgroundRelayConfig();
      lastAndroidFgServiceSig = "off";
      syncAndroidForegroundService({ mode: "off" });
    }

    try {
      localStorage.removeItem(STORAGE_KEYS.profile);
      localStorage.removeItem(STORAGE_KEYS.legacyProfile);
      localStorage.removeItem(STORAGE_KEYS.friends);
      localStorage.removeItem(STORAGE_KEYS.legacyFriends);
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

  openFriendProfile: (userId) => set({ profileModalFriendId: userId }),

  addFriend: (rawTargetId) => {
    const targetId = rawTargetId.trim();
    const selfId = get().profile?.userId;
    if (!targetId) return;
    if (selfId && sameId(targetId, selfId)) {
      get().pushToast("Нельзя добавить самого себя", "error");
      return;
    }

    const exists = get().friends.some((f) => sameId(f.userId, targetId));
    if (exists) {
      get().pushToast(`${targetId} уже в списке друзей`, "info");
      nostrSignaling.probeFriend(targetId);
      return;
    }

    const optimistic: FriendEntry = {
      userId: targetId,
      nickname: targetId.split("#")[0] ?? targetId,
      avatarColor: "#64748b",
      status: "offline",
      roomId: null,
      known: false,
      lastSeenAt: null,
      volume: 100,
    };

    const nextFriends = [...get().friends, optimistic];
    writeStorage(STORAGE_KEYS.friends, nextFriends);
    set({ friends: nextFriends });

    // Подписываемся на статус, обновляем резервный список контактов (kind: 3) и опрашиваем друга
    nostrSignaling.syncFriends(nextFriends, true);
    nostrSignaling.publishContactsList(nextFriends);
    get().pushToast(`Поиск ${targetId} в сети...`, "info");
  },

  removeFriend: (targetId) => {
    const nextFriends = get().friends.filter((f) => !sameId(f.userId, targetId));
    writeStorage(STORAGE_KEYS.friends, nextFriends);
    set((prev) => ({
      friends: nextFriends,
      activeChatChannel: sameId(prev.activeChatChannel, targetId)
        ? "call"
        : prev.activeChatChannel,
    }));
    nostrSignaling.syncFriends(nextFriends, false);
    nostrSignaling.publishContactsList(nextFriends);
  },

  setFriendVolume: (userId, volume) => {
    const key = normKey(userId);
    const clamped = Math.max(0, Math.min(200, Math.round(volume)));
    audioEngine.setPeerVolume(userId, clamped);

    const nextPeerVolumes = {
      ...get().peerVolumes,
      [key]: clamped,
    };
    writeStorage(STORAGE_KEYS.peerVolumes, nextPeerVolumes);

    const hasFriend = get().friends.some((f) => sameId(f.userId, userId));
    if (hasFriend) {
      const nextFriends = get().friends.map((f) =>
        sameId(f.userId, userId) ? { ...f, volume: clamped } : f
      );
      writeStorage(STORAGE_KEYS.friends, nextFriends);
      set({ peerVolumes: nextPeerVolumes, friends: nextFriends });
    } else {
      set({ peerVolumes: nextPeerVolumes });
    }
  },

  refreshFriendsPresence: () => {
    nostrSignaling.broadcastPresencePing();
    nostrSignaling.probeAllFriends();
  },

  updateAudioSettings: async (patch, restartMic = false) => {
    const next: AudioSettings = {
      ...get().audioSettings,
      ...patch,
    };
    writeStorage(STORAGE_KEYS.audio, next);
    set({ audioSettings: next });

    if (
      patch.uiSoundsVolume !== undefined ||
      patch.uiSoundsMuted !== undefined
    ) {
      soundFX.setUiSoundSettings(next.uiSoundsVolume, next.uiSoundsMuted);
    }
    if (patch.outputDeviceId !== undefined) {
      soundFX.setOutputDevice(next.outputDeviceId);
    }

    if (patch.pttEnabled !== undefined || patch.pttVkCode !== undefined) {
      await setPttConfig(next.pttEnabled, next.pttVkCode);
      if (!next.pttEnabled) {
        set({ pttHeld: false });
      }
    }

    if (restartMic && get().activeRoomId) {
      try {
        await meshManager.restartMicrophoneWithSettings(next);
      } catch {
        get().pushToast("Не удалось применить настройки микрофона", "error");
      }
    } else {
      meshManager.updateSettings(next, get().networkSettings);
    }
  },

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

    const relaysChanged =
      prev.relays.join("|") !== next.relays.join("|");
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

  setStreamConfig: (patch) => {
    const next = sanitizeStreamConfig({ ...get().streamConfig, ...patch });
    writeStorage(STORAGE_KEYS.stream, next);
    set({ streamConfig: next });
  },

  updateLiveStreamConfig: async (patch) => {
    const prev = get().streamConfig;
    const merged = sanitizeStreamConfig({ ...prev, ...patch });
    const next: StreamQualityConfig =
      (patch.fps !== undefined || patch.resolution !== undefined) &&
      patch.bitrateMbps === undefined
        ? {
            ...merged,
            bitrateMbps: getTargetBitrateMbps(merged.resolution, merged.fps),
          }
        : merged;
    writeStorage(STORAGE_KEYS.stream, next);
    set({ streamConfig: next });
    if (get().localScreenStream) {
      await meshManager.updateActiveScreenShareConfig(next);
      get().pushToast(
        `Стрим обновлён на лету: ${next.fps} FPS · ${next.bitrateMbps} Мбит/с · ${
          next.priority === "clarity" ? "Качество" : "Плавность"
        }`,
        "info"
      );
    }
  },

  setStreamVolume: (volume) => {
    const clamped = Math.max(0, Math.min(200, Math.round(volume)));
    audioEngine.setStreamVolume(clamped);
    writeStorage(STORAGE_KEYS.streamVolume, clamped);
    set({ streamVolume: clamped });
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

  startCall: (targetIds) => {
    const st = get();
    const profile = st.profile;
    if (!profile) return;

    void audioEngine
      .ensureContext(st.audioSettings.outputDeviceId)
      .then(() => audioEngine.resumeContextIfNeeded());

    if (st.connectionState !== "connected") {
      st.pushToast("Идет подключение к релеям Nostr, подождите секунду...", "info");
      return;
    }

    const targets = targetIds
      .filter((id) => !sameId(id, profile.userId))
      .slice(0, MAX_ROOM_PARTICIPANTS - 1);
    if (targets.length === 0) return;

    if (st.activeRoomId) {
      st.leaveCall();
    }

    const roomId = crypto.randomUUID();
    const now = Date.now();
    const selfParticipant: RoomParticipant = {
      userId: profile.userId,
      nickname: profile.nickname,
      avatarColor: profile.avatarColor,
      avatarUrl: profile.avatarUrl,
      nostrPubkey: profile.nostrPubkey,
      muted: get().muted,
      deafened: get().deafened,
      screenSharing: false,
      joinedAt: now,
    };

    const pendingTargetsMap = new Map<
      string,
      { userId: string; nickname: string }
    >();
    for (const tid of targets) {
      const fr = st.friends.find((f) => sameId(f.userId, tid));
      pendingTargetsMap.set(normKey(tid), {
        userId: fr?.userId ?? tid,
        nickname: fr?.nickname ?? (tid.split("#")[0] || tid),
      });
    }
    activeCallMeta = {
      roomId,
      direction: "outgoing",
      startedAt: now,
      answeredAt: null,
      remotePeers: new Map(),
      pendingTargets: pendingTargetsMap,
    };

    set({
      activeRoomId: roomId,
      callStartedAt: now,
      participants: [selfParticipant],
      pendingCallTargets: targets,
      activeChatChannel: "call",
    });

    nostrSignaling.publishSelfDeviceSync("call_started", roomId);
    nostrSignaling.setSelfPresence(
      resolvePublishedPresence(get().selfStatus, roomId),
      get().selfStatus === "invisible" ? null : roomId
    );
    void updateCallRuntimeState(true, get().muted, get().deafened);

    const expiresAt = now + CALL_INVITE_TTL_MS;
    // Отдаём первый кадр рендеру экрана звонка, затем асинхронно поднимаем аудио-тракт и шлём приглашения
    void yieldUiFrame()
      .then(() => {
        if (get().activeRoomId !== roomId) return;
        soundFX.startDialtone();
        return meshManager.enterCallRoom(roomId, [selfParticipant]);
      })
      .then(() => {
        if (get().activeRoomId !== roomId) return;
        for (const targetId of targets) {
          const friend = get().friends.find((f) => sameId(f.userId, targetId));
          const callerProfile = {
            userId: profile.userId,
            nickname: profile.nickname,
            avatarColor: profile.avatarColor,
            avatarUrl: profile.avatarUrl,
            nostrPubkey: profile.nostrPubkey,
          };
          nostrSignaling.sendDirect(
            targetId,
            {
              type: "call_invite",
              roomId,
              from: callerProfile,
              participants: [selfParticipant],
              expiresAt,
            },
            friend?.nostrPubkey
          );
          // Обратная совместимость с клиентами <= v1.3.2 (v1.3.3 дедуплицирует по roomId)
          nostrSignaling.sendDirect(
            targetId,
            {
              type: "call_incoming",
              roomId,
              from: callerProfile,
              participants: [selfParticipant],
              expiresAt,
            },
            friend?.nostrPubkey
          );
          scheduleOutgoingRingTimeout(roomId, targetId, get, set);
          scheduleOutgoingInviteRepeat(
            roomId,
            targetId,
            callerProfile,
            expiresAt,
            friend?.nostrPubkey,
            get
          );
        }
      });
  },

  inviteToCall: (targetId) => {
    const st = get();
    const { activeRoomId, profile, participants } = st;
    if (!activeRoomId || !profile) return;
    if (participants.length >= MAX_ROOM_PARTICIPANTS) {
      st.pushToast(`Лимит группового звонка — ${MAX_ROOM_PARTICIPANTS} чел.`, "error");
      return;
    }
    if (participants.some((p) => sameId(p.userId, targetId))) return;

    const friend = st.friends.find((f) => sameId(f.userId, targetId));
    const expiresAt = Date.now() + CALL_INVITE_TTL_MS;
    const callerProfile = {
      userId: profile.userId,
      nickname: profile.nickname,
      avatarColor: profile.avatarColor,
      avatarUrl: profile.avatarUrl,
      nostrPubkey: profile.nostrPubkey,
    };

    if (activeCallMeta && activeCallMeta.roomId === activeRoomId) {
      activeCallMeta.pendingTargets.set(normKey(targetId), {
        userId: friend?.userId ?? targetId,
        nickname: friend?.nickname ?? (targetId.split("#")[0] || targetId),
      });
    }

    nostrSignaling.sendDirect(
      targetId,
      {
        type: "call_invite",
        roomId: activeRoomId,
        from: callerProfile,
        participants,
        expiresAt,
      },
      friend?.nostrPubkey
    );
    nostrSignaling.sendDirect(
      targetId,
      {
        type: "call_incoming",
        roomId: activeRoomId,
        from: callerProfile,
        participants,
        expiresAt,
      },
      friend?.nostrPubkey
    );

    set((prev) => ({
      pendingCallTargets: prev.pendingCallTargets.some((id) =>
        sameId(id, targetId)
      )
        ? prev.pendingCallTargets
        : [...prev.pendingCallTargets, targetId],
    }));

    scheduleOutgoingRingTimeout(activeRoomId, targetId, get, set);
    scheduleOutgoingInviteRepeat(
      activeRoomId,
      targetId,
      callerProfile,
      expiresAt,
      friend?.nostrPubkey,
      get
    );
    st.pushToast(`Отправлено приглашение ${friend?.nickname ?? targetId}`, "info");
  },

  acceptIncomingCall: () => {
    const st = get();
    const { incomingCall, profile } = st;
    if (!incomingCall || !profile) return;

    // Разблокируем AudioContext прямо внутри пользовательского клика «Принять»
    void audioEngine
      .ensureContext(st.audioSettings.outputDeviceId)
      .then(() => audioEngine.resumeContextIfNeeded());

    dismissIncomingCallArtifacts();
    set({ incomingCall: null });

    // Мгновенно уведомляем другие наши устройства (ПК / телефон), чтобы они остановили звонок
    nostrSignaling.publishSelfDeviceSync("call_answered", incomingCall.roomId);

    if (st.activeRoomId && st.activeRoomId !== incomingCall.roomId) {
      st.leaveCall();
    }

    const now = Date.now();
    const selfParticipant: RoomParticipant = {
      userId: profile.userId,
      nickname: profile.nickname,
      avatarColor: profile.avatarColor,
      avatarUrl: profile.avatarUrl,
      nostrPubkey: profile.nostrPubkey,
      muted: get().muted,
      deafened: get().deafened,
      screenSharing: false,
      joinedAt: now,
    };

    const existingPeers = incomingCall.participants.filter(
      (p) => !sameId(p.userId, profile.userId)
    );
    const remotePeersMap = new Map<string, { userId: string; nickname: string }>();
    for (const p of existingPeers) {
      nostrSignaling.rememberPeerPubkey(p.userId, p.nostrPubkey);
      remotePeersMap.set(normKey(p.userId), {
        userId: p.userId,
        nickname: p.nickname,
      });
    }
    if (remotePeersMap.size === 0) {
      remotePeersMap.set(normKey(incomingCall.from.userId), {
        userId: incomingCall.from.userId,
        nickname: incomingCall.from.nickname,
      });
    }
    activeCallMeta = {
      roomId: incomingCall.roomId,
      direction: "incoming",
      startedAt: now,
      answeredAt: now,
      remotePeers: remotePeersMap,
      pendingTargets: new Map(),
    };

    const allParticipants = [...existingPeers, selfParticipant];

    set({
      activeRoomId: incomingCall.roomId,
      callStartedAt: now,
      participants: allParticipants,
      pendingCallTargets: [],
      activeChatChannel: "call",
    });

    nostrSignaling.setSelfPresence(
      resolvePublishedPresence(get().selfStatus, incomingCall.roomId),
      get().selfStatus === "invisible" ? null : incomingCall.roomId
    );
    void updateCallRuntimeState(true, get().muted, get().deafened);
    soundFX.playPeerJoined();

    // Строго сначала захватываем микрофон и поднимаем локальные RTCPeerConnection,
    // отдавая первый кадр рендеру интерфейса (без UI_LAG фриза), и только затем отправляем call_accept
    void yieldUiFrame()
      .then(() => {
        if (get().activeRoomId !== incomingCall.roomId) return;
        return meshManager.enterCallRoom(incomingCall.roomId, allParticipants);
      })
      .then(() => {
        if (get().activeRoomId !== incomingCall.roomId) return;
        for (const peer of existingPeers) {
          nostrSignaling.sendDirect(
            peer.userId,
            {
              type: "call_accept",
              roomId: incomingCall.roomId,
              peer: selfParticipant,
            },
            peer.nostrPubkey
          );
        }
      });
  },

  declineIncomingCall: () => {
    const { incomingCall, profile } = get();
    if (!incomingCall) return;

    dismissIncomingCallArtifacts();
    set({ incomingCall: null });

    recordCallLogEntry(
      {
        id: `${incomingCall.roomId}:${normKey(incomingCall.from.userId)}`,
        roomId: incomingCall.roomId,
        peerId: incomingCall.from.userId,
        peerName: incomingCall.from.nickname,
        direction: "incoming",
        outcome: "declined",
        startedAt: Date.now(),
        durationSec: 0,
      },
      get,
      set
    );

    nostrSignaling.publishSelfDeviceSync("call_declined", incomingCall.roomId);

    for (const peer of incomingCall.participants) {
      if (profile && sameId(peer.userId, profile.userId)) continue;
      nostrSignaling.sendDirect(
        peer.userId,
        {
          type: "call_reject",
          roomId: incomingCall.roomId,
          reason: "declined",
        },
        peer.nostrPubkey
      );
      nostrSignaling.sendDirect(
        peer.userId,
        {
          type: "call_decline",
          roomId: incomingCall.roomId,
          reason: "declined",
        },
        peer.nostrPubkey
      );
    }
  },

  cancelOutgoingTarget: (targetId) => {
    const roomId = get().activeRoomId;
    if (!roomId) return;

    clearRingTimeout(targetId);
    nostrSignaling.sendDirect(targetId, {
      type: "call_cancel",
      roomId,
    });

    if (activeCallMeta && activeCallMeta.roomId === roomId) {
      const targetInfo = activeCallMeta.pendingTargets.get(normKey(targetId));
      activeCallMeta.pendingTargets.delete(normKey(targetId));
      if (targetInfo) {
        recordCallLogEntry(
          {
            id: `${roomId}:${normKey(targetInfo.userId)}`,
            roomId,
            peerId: targetInfo.userId,
            peerName: targetInfo.nickname,
            direction: "outgoing",
            outcome: "cancelled",
            startedAt: activeCallMeta.startedAt,
            durationSec: 0,
          },
          get,
          set
        );
      }
    }

    set((prev) => ({
      pendingCallTargets: prev.pendingCallTargets.filter(
        (id) => !sameId(id, targetId)
      ),
    }));

    if (
      get().participants.length <= 1 &&
      get().pendingCallTargets.length === 0
    ) {
      soundFX.stopDialtone();
    }
  },

  leaveCall: () => {
    const { activeRoomId, participants, pendingCallTargets, profile } = get();
    const meta =
      activeCallMeta && activeCallMeta.roomId === activeRoomId
        ? activeCallMeta
        : null;
    activeCallMeta = null;

    clearAllRingTimeouts();
    soundFX.stopDialtone();
    soundFX.playPeerLeft();

    if (activeRoomId) {
      if (meta) {
        const now = Date.now();
        if (meta.remotePeers.size > 0) {
          const durationSec = Math.max(
            1,
            Math.round((now - (meta.answeredAt ?? meta.startedAt)) / 1000)
          );
          for (const peer of meta.remotePeers.values()) {
            recordCallLogEntry(
              {
                id: `${activeRoomId}:${normKey(peer.userId)}`,
                roomId: activeRoomId,
                peerId: peer.userId,
                peerName: peer.nickname,
                direction: meta.direction,
                outcome: "answered",
                startedAt: meta.startedAt,
                durationSec,
              },
              get,
              set
            );
          }
        }
        for (const target of meta.pendingTargets.values()) {
          if (meta.remotePeers.has(normKey(target.userId))) continue;
          recordCallLogEntry(
            {
              id: `${activeRoomId}:${normKey(target.userId)}`,
              roomId: activeRoomId,
              peerId: target.userId,
              peerName: target.nickname,
              direction: "outgoing",
              outcome: "cancelled",
              startedAt: meta.startedAt,
              durationSec: 0,
            },
            get,
            set
          );
        }
      }

      nostrSignaling.publishSelfDeviceSync("call_ended", activeRoomId);
      for (const peer of participants) {
        if (profile && sameId(peer.userId, profile.userId)) continue;
        nostrSignaling.sendDirect(
          peer.userId,
          {
            type: "room_leave",
            roomId: activeRoomId,
          },
          peer.nostrPubkey
        );
      }

      for (const targetId of pendingCallTargets) {
        nostrSignaling.sendDirect(targetId, {
          type: "call_cancel",
          roomId: activeRoomId,
        });
      }
    }

    meshManager.leaveCallRoom();
    void setScreenSharePriority(false);
    nostrSignaling.setSelfPresence(
      resolvePublishedPresence(get().selfStatus, null),
      null
    );
    void updateCallRuntimeState(false, get().muted, get().deafened);

    set({
      activeRoomId: null,
      callStartedAt: null,
      participants: [],
      pendingCallTargets: [],
      peerMeta: {},
      localScreenStream: null,
      remoteScreens: {},
      focusedStreamPeerId: null,
      streamViewerVisible: true,
      pttHeld: false,
    });
  },

  toggleMute: () => {
    const nextMuted = !get().muted;
    const nextDeafened = nextMuted ? get().deafened : false;
    set({ muted: nextMuted, deafened: nextDeafened });

    audioEngine.setMuted(nextMuted);
    if (!nextDeafened) {
      audioEngine.setDeafened(false);
      soundFX.setDeafened(false);
    }
    soundFX.playMuteToggle(nextMuted);
    void updateCallRuntimeState(
      Boolean(get().activeRoomId),
      nextMuted,
      nextDeafened
    );

    broadcastMediaStateToRoom(get());
  },

  toggleDeafen: () => {
    const nextDeafened = !get().deafened;
    const nextMuted = nextDeafened ? true : get().muted;
    set({ deafened: nextDeafened, muted: nextMuted });

    audioEngine.setDeafened(nextDeafened);
    audioEngine.setMuted(nextMuted);
    soundFX.setDeafened(nextDeafened);
    if (!nextDeafened) {
      soundFX.playMuteToggle(false);
    }
    void updateCallRuntimeState(
      Boolean(get().activeRoomId),
      nextMuted,
      nextDeafened
    );

    broadcastMediaStateToRoom(get());
  },

  startScreenShare: async (config) => {
    if (screenShareStartInFlight) return;
    screenShareStartInFlight = true;
    const safeConfig = sanitizeStreamConfig(config);
    get().setStreamConfig(safeConfig);
    try {
      const { stream, audioFallback } =
        await meshManager.startScreenShare(safeConfig);
      void setScreenSharePriority(true);
      set({
        localScreenStream: stream,
        focusedStreamPeerId: "__self__",
        streamViewerVisible: true,
        streamConfigOpen: false,
      });

      broadcastMediaStateToRoom(get());

      if (audioFallback) {
        get().pushToast(
          "Системный звук недоступен для выбранного окна/устройства — стрим запущен без звука",
          "info"
        );
      } else {
        get().pushToast(
          `Стрим запущен: ${getResolutionLabel(safeConfig.resolution)} @ ${safeConfig.fps} FPS (${safeConfig.bitrateMbps} Мбит/с)`,
          "success"
        );
      }
    } catch (err) {
      void setScreenSharePriority(false);
      const msg =
        err instanceof Error && err.name === "NotAllowedError"
          ? "Выбор окна отменен"
          : "Не удалось запустить захват экрана";
      if (!(err instanceof Error && err.name === "NotAllowedError")) {
        blackBox.logError(
          "SCREEN_SHARE_START_ERROR",
          err instanceof Error ? err.message : String(err)
        );
      }
      get().pushToast(msg, "info");
    } finally {
      screenShareStartInFlight = false;
    }
  },

  stopScreenShare: () => {
    meshManager.stopScreenShare();
    void setScreenSharePriority(false);
    set((prev) => {
      const remainingRemote = Object.keys(prev.remoteScreens)[0] ?? null;
      return {
        localScreenStream: null,
        focusedStreamPeerId:
          prev.focusedStreamPeerId === "__self__"
            ? remainingRemote
            : prev.focusedStreamPeerId,
      };
    });

    broadcastMediaStateToRoom(get());
  },

  setFocusedStreamPeerId: (peerId) => {
    set({ focusedStreamPeerId: peerId });
  },

  openStreamViewer: (peerId) => {
    const key = peerId === "__self__" ? "__self__" : normKey(peerId);
    set({
      focusedStreamPeerId: key,
      streamViewerVisible: true,
    });
  },

  setStreamViewerVisible: (visible) => {
    set({ streamViewerVisible: visible });
  },

  setChatOpen: (open) => {
    set((prev) => {
      if (!open) return { chatOpen: false };
      const channel = prev.activeChatChannel;
      const nextUnread = { ...prev.unreadByChannel };
      delete nextUnread[channel];
      return { chatOpen: true, unreadByChannel: nextUnread };
    });
  },

  openDmChat: (friendUserId) => {
    const friend = get().friends.find((f) => sameId(f.userId, friendUserId));
    const canonicalChannel = friend?.userId ?? friendUserId;
    set((prev) => {
      const nextUnread = { ...prev.unreadByChannel };
      delete nextUnread[canonicalChannel];
      delete nextUnread[friendUserId];
      return {
        chatOpen: true,
        activeChatChannel: canonicalChannel,
        unreadByChannel: nextUnread,
      };
    });

    if (friend && !meshManager.isDmConnected(friend.userId)) {
      // Отдаём кадр мгновенной отрисовке панели чата, затем в фоне поднимаем P2P-канал
      void yieldUiFrame().then(() => {
        const st = get();
        const cur = st.friends.find((f) => sameId(f.userId, canonicalChannel));
        if (
          cur &&
          !meshManager.isDmConnected(cur.userId) &&
          (cur.status !== "offline" || st.connectionState === "connected")
        ) {
          meshManager.ensureDmConnection(cur.userId, cur.nickname, true);
        }
      });
    }
  },

  reconnectDmChat: (friendUserId) => {
    const friend = get().friends.find((f) => sameId(f.userId, friendUserId));
    const canonicalId = friend?.userId ?? friendUserId;
    const nickname = friend?.nickname ?? (canonicalId.split("#")[0] || canonicalId);
    set((prev) => ({
      dmConnectionState: {
        ...prev.dmConnectionState,
        [canonicalId]: "connecting",
        [normKey(canonicalId)]: "connecting",
      },
    }));
    meshManager.ensureDmConnection(canonicalId, nickname, true, undefined, true);
  },

  openCallChat: () => {
    set((prev) => {
      const nextUnread = { ...prev.unreadByChannel };
      delete nextUnread["call"];
      return {
        chatOpen: true,
        activeChatChannel: "call",
        unreadByChannel: nextUnread,
      };
    });
  },

  sendChatText: (text) => {
    const st = get();
    const profile = st.profile;
    const trimmed = text.trim();
    if (!trimmed || !profile) return;

    const channelKey = resolveCanonicalChannelKey(
      st.activeChatChannel,
      st.friends
    );
    const msgId = crypto.randomUUID();
    const timestamp = Date.now();

    if (channelKey === "call") {
      const sent = meshManager.sendChatText(channelKey, trimmed, {
        id: msgId,
        timestamp,
      });
      if (!sent) {
        st.pushToast(
          "В звонке пока нет собеседников для доставки сообщения",
          "error"
        );
        return;
      }
      const committedMsg: ChatMessage = { ...sent, channelKey };
      set((prev) => {
        const merged = mergeChatMessageChronologically(
          prev.messagesByChannel[channelKey],
          committedMsg
        );
        return {
          messagesByChannel: {
            ...prev.messagesByChannel,
            [channelKey]: merged.list,
          },
        };
      });
      publishAndPersistChatMessage(committedMsg, get);
      return;
    }

    // Гибридная мгновенная доставка (Optimistic UI):
    // 1. Рендерим сообщение в ленте на 0-й мс без ожидания WebRTC DataChannel
    const optimisticMsg: ChatMessage = {
      id: msgId,
      channelKey,
      senderId: profile.userId,
      senderName: profile.nickname,
      senderColor: profile.avatarColor,
      text: trimmed,
      timestamp,
    };

    set((prev) => {
      const merged = mergeChatMessageChronologically(
        prev.messagesByChannel[channelKey],
        optimisticMsg
      );
      return {
        messagesByChannel: {
          ...prev.messagesByChannel,
          [channelKey]: merged.list,
        },
      };
    });

    // 2. Если прямой P2P DataChannel уже открыт — мгновенно шлём по WebRTC
    const sentViaP2p = Boolean(
      meshManager.sendChatText(channelKey, trimmed, { id: msgId, timestamp })
    );

    // 3. Параллельно (или как основной транспорт, пока P2P греется) отправляем NIP-44 через Nostr
    //    с тем же msgId — получатель гарантированно дедуплицирует по msgId без дублей.
    const friend = st.friends.find((f) => sameId(f.userId, channelKey));
    const nostrText = sentViaP2p
      ? trimmed.slice(0, 600)
      : trimmed.slice(0, 8_000);
    const deliveredViaNostr = nostrSignaling.sendDirect(
      channelKey,
      {
        type: "chat_notify",
        msgId,
        channelKey,
        senderName: profile.nickname,
        senderColor: profile.avatarColor,
        text: nostrText,
        timestamp,
      },
      friend?.nostrPubkey
    );

    // Если в момент отправки релеи ещё переподключаются и P2P не открыт — дошлём при первом подключении релея
    if (!sentViaP2p && !deliveredViaNostr) {
      pendingNostrDmQueue.push({
        channelKey,
        msgId,
        senderName: profile.nickname,
        senderColor: profile.avatarColor,
        text: nostrText,
        timestamp,
        friendPubkey: friend?.nostrPubkey,
        queuedAt: timestamp,
      });
      if (pendingNostrDmQueue.length > 20) {
        pendingNostrDmQueue.shift();
      }
      nostrSignaling.reconnectDisconnectedRelaysImmediately();
    }

    publishAndPersistChatMessage(optimisticMsg, get);
  },

  sendChatFile: async (file) => {
    const st = get();
    const profile = st.profile;
    const channelKey = resolveCanonicalChannelKey(
      st.activeChatChannel,
      st.friends
    );
    try {
      const msg = await meshManager.sendFileOrScreenshot(channelKey, file);
      const normalizedMsg: ChatMessage = { ...msg, channelKey };
      set((prev) => ({
        messagesByChannel: {
          ...prev.messagesByChannel,
          [channelKey]: appendBoundedMessage(
            prev.messagesByChannel[channelKey],
            normalizedMsg
          ),
        },
      }));
      if (channelKey !== "call" && profile) {
        const friend = st.friends.find((f) => sameId(f.userId, channelKey));
        nostrSignaling.sendDirect(
          channelKey,
          {
            type: "chat_notify",
            msgId: normalizedMsg.id,
            channelKey,
            senderName: profile.nickname,
            senderColor: profile.avatarColor,
            text: "",
            attachmentName: file.name || "file",
            isImage: file.type.startsWith("image/"),
            timestamp: normalizedMsg.timestamp,
          },
          friend?.nostrPubkey
        );
      }
      if (normalizedMsg.attachment?.status === "completed") {
        publishAndPersistChatMessage(normalizedMsg, get);
      }
    } catch (err) {
      get().pushToast(
        err instanceof Error ? err.message : "Ошибка отправки файла",
        "error"
      );
    }
  },

  setSettingsOpen: (open) => set({ settingsOpen: open }),
  setLogoutConfirmOpen: (open) => set({ logoutConfirmOpen: open }),
  setStreamConfigOpen: (open) => set({ streamConfigOpen: open }),
  setInviteModalOpen: (open) => set({ inviteModalOpen: open }),
  setCapturingPttKey: (capturing) => set({ capturingPttKey: capturing }),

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

  checkForAndroidUpdates: async (silent = false) => {
    if (get().androidUpdateChecking) {
      return Boolean(get().androidUpdateRelease);
    }
    set({ androidUpdateChecking: true });
    try {
      const currentVersion = await getCurrentAppVersion();
      const release = await checkAndroidReleaseUpdate(currentVersion);
      if (release) {
        set({
          androidUpdateRelease: release,
          androidUpdateChecking: false,
        });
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
    // Перед установкой APK корректно завершаем активный звонок, чтобы у собеседника не зависал ICE
    if (get().activeRoomId) {
      get().leaveCall();
    }
    void flushPersistentAppConfigNow(get());
    set({
      androidUpdateProgress: {
        phase: "downloading",
        percent: 0,
        downloadedBytes: 0,
        totalBytes: release.apkSizeBytes,
      },
    });
    downloadAndInstallAndroidApk(release, (progress) => {
      set({ androidUpdateProgress: progress });
      if (progress.phase === "error" && progress.error) {
        get().pushToast(progress.error, "error");
      } else if (progress.phase === "permission_required" && progress.error) {
        get().pushToast(progress.error, "info");
      }
    });
  },

  checkForUpdates: async (silent = false) => {
    const current = get().updateStatus;
    if (
      current === "checking" ||
      current === "downloading" ||
      current === "installing"
    ) {
      return Boolean(get().availableUpdate);
    }

    if (!silent) {
      set({ updateStatus: "checking", updateError: null });
    }

    try {
      const prevUpdate = get().availableUpdate;
      const update = await checkForAppUpdate();

      if (update) {
        if (prevUpdate && prevUpdate !== update) {
          void prevUpdate.close().catch(() => {});
        }
        const resolvedNotes =
          update.body && update.body.trim()
            ? update.body.trim()
            : await fetchLatestManifestNotes();
        set({
          updateStatus: "available",
          availableUpdate: update,
          updateVersion: update.version,
          updateNotes: resolvedNotes,
          updateProgress: 0,
          updateDownloadedBytes: 0,
          updateTotalBytes: 0,
          updateError: null,
        });
        if (!silent) {
          get().pushToast(`Найдена новая версия v${update.version}`, "success");
        }
        return true;
      } else {
        set({
          updateStatus: "up_to_date",
          availableUpdate: null,
          updateVersion: null,
          updateNotes: null,
          updateError: null,
        });
        if (!silent) {
          get().pushToast(
            `Установлена последняя версия v${get().appVersion}`,
            "success"
          );
        }
        return false;
      }
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Не удалось проверить обновления";
      if (silent) {
        // При тихой фоновой проверке не сбрасываем уже найденное обновление
        if (!get().availableUpdate) {
          set({ updateStatus: "idle", updateError: null });
        }
      } else {
        set({
          updateStatus: "error",
          updateError: message,
        });
        get().pushToast("Не удалось проверить обновления", "error");
      }
      return false;
    }
  },

  installAvailableUpdate: async () => {
    const update = get().availableUpdate;
    if (!update) return;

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
          schedulePersistHistory(get(), true);
          await flushPersistentAppConfigNow(get());
          await new Promise<void>((resolve) => {
            window.setTimeout(resolve, hadCall ? 350 : 120);
          });
        }
      );
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Ошибка установки обновления";
      set({
        updateStatus: "error",
        updateError: message,
      });
      get().pushToast("Ошибка загрузки обновления", "error");
    }
  },
}));

function broadcastMediaStateToRoom(state: AppStoreState): void {
  const { activeRoomId, participants, profile, muted, deafened, localScreenStream } =
    state;
  if (!activeRoomId || !profile) return;

  for (const peer of participants) {
    if (sameId(peer.userId, profile.userId)) continue;
    nostrSignaling.sendDirect(
      peer.userId,
      {
        type: "media_state_update",
        roomId: activeRoomId,
        muted,
        deafened,
        screenSharing: Boolean(localScreenStream),
      },
      peer.nostrPubkey
    );
  }
}

function scheduleOutgoingInviteRepeat(
  roomId: string,
  targetId: string,
  callerProfile: {
    userId: string;
    nickname: string;
    avatarColor: string;
    avatarUrl?: string;
    nostrPubkey: string;
  },
  expiresAt: number,
  explicitPubkey: string | undefined,
  get: () => AppStoreState
): void {
  const key = targetId.trim().toLowerCase();
  const prev = ringRepeatTimers.get(key);
  if (prev !== undefined) {
    window.clearInterval(prev);
    ringRepeatTimers.delete(key);
  }

  // Повторяем call_invite каждые 4 сек во время дозвона:
  // клиенты дедуплицируют по roomId, а проснувшийся после смахивания Android-клиент
  // мгновенно подхватывает приглашение и авто-соединяется без повторного звонка.
  const intervalId = window.setInterval(() => {
    const st = get();
    if (
      Date.now() >= expiresAt ||
      st.activeRoomId !== roomId ||
      !st.pendingCallTargets.some((id) => sameId(id, targetId))
    ) {
      window.clearInterval(intervalId);
      if (ringRepeatTimers.get(key) === intervalId) {
        ringRepeatTimers.delete(key);
      }
      return;
    }
    nostrSignaling.sendDirect(
      targetId,
      {
        type: "call_invite",
        roomId,
        from: callerProfile,
        participants: st.participants,
        expiresAt,
      },
      explicitPubkey
    );
  }, OUTGOING_INVITE_REPEAT_MS);

  ringRepeatTimers.set(key, intervalId);
}

function scheduleOutgoingRingTimeout(
  roomId: string,
  targetId: string,
  get: () => AppStoreState,
  set: (
    partial:
      | Partial<AppStoreState>
      | ((state: AppStoreState) => Partial<AppStoreState>)
  ) => void
): void {
  clearRingTimeout(targetId);
  const key = targetId.trim().toLowerCase();
  const handle = window.setTimeout(() => {
    ringTimeouts.delete(key);
    const repeat = ringRepeatTimers.get(key);
    if (repeat !== undefined) {
      window.clearInterval(repeat);
      ringRepeatTimers.delete(key);
    }
    const st = get();
    if (st.activeRoomId !== roomId) return;
    if (!st.pendingCallTargets.some((id) => sameId(id, targetId))) return;

    nostrSignaling.sendDirect(targetId, {
      type: "call_cancel",
      roomId,
    });

    const friend = st.friends.find((f) => sameId(f.userId, targetId));
    const name = friend?.nickname ?? targetId;

    if (activeCallMeta && activeCallMeta.roomId === roomId) {
      activeCallMeta.pendingTargets.delete(normKey(targetId));
    }
    recordCallLogEntry(
      {
        id: `${roomId}:${normKey(friend?.userId ?? targetId)}`,
        roomId,
        peerId: friend?.userId ?? targetId,
        peerName: name,
        direction: "outgoing",
        outcome: "missed",
        startedAt: activeCallMeta?.startedAt ?? Date.now(),
        durationSec: 0,
      },
      get,
      set
    );

    set((prev) => ({
      pendingCallTargets: prev.pendingCallTargets.filter(
        (id) => !sameId(id, targetId)
      ),
    }));

    st.pushToast(`${name} не ответил(а)`, "info");

    const after = get();
    if (
      after.participants.length <= 1 &&
      after.pendingCallTargets.length === 0
    ) {
      soundFX.stopDialtone();
      after.leaveCall();
    }
  }, CALL_INVITE_TTL_MS);

  ringTimeouts.set(key, handle);
}

function flushHistorySyncBatch(
  get: () => AppStoreState,
  set: (
    partial:
      | Partial<AppStoreState>
      | ((state: AppStoreState) => Partial<AppStoreState>)
  ) => void
): void {
  historySyncBatchTimer = null;
  if (pendingHistorySyncEvents.length === 0) return;
  const batch = pendingHistorySyncEvents.splice(0, pendingHistorySyncEvents.length);
  const friendsSnapshot = get().friends;

  let changedAny = false;
  set((prev) => {
    let nextMessages = prev.messagesByChannel;
    let nextCallLogs = prev.callLogs;
    let clonedMessages = false;

    for (const syncEvent of batch) {
      const payload = syncEvent.payload;
      if (payload.kind === "chat_msg") {
        const canonicalChannel = resolveCanonicalChannelKey(
          payload.channelKey,
          friendsSnapshot
        );
        const msg = syncedPayloadToChatMessage(payload, canonicalChannel);
        publishedHistoryMsgIds.add(msg.id);

        const merged = mergeChatMessageChronologically(
          nextMessages[canonicalChannel],
          msg
        );
        if (merged.added || merged.list !== nextMessages[canonicalChannel]) {
          if (!clonedMessages) {
            nextMessages = { ...nextMessages };
            clonedMessages = true;
          }
          nextMessages[canonicalChannel] = merged.list;
          changedAny = true;
        }
      } else if (payload.kind === "call_log") {
        const entry = payload.entry;
        const canonicalChannel = resolveCanonicalChannelKey(
          entry.peerId,
          friendsSnapshot
        );
        const callMsg = buildCallLogChatMessage(entry, canonicalChannel);
        const mergedLogs = mergeCallLogChronologically(nextCallLogs, entry);
        const mergedMsgs = mergeChatMessageChronologically(
          nextMessages[canonicalChannel],
          callMsg
        );
        if (mergedLogs.addedOrUpdated) {
          nextCallLogs = mergedLogs.list;
          changedAny = true;
        }
        if (mergedMsgs.added) {
          if (!clonedMessages) {
            nextMessages = { ...nextMessages };
            clonedMessages = true;
          }
          nextMessages[canonicalChannel] = mergedMsgs.list;
          changedAny = true;
        }
      }
    }

    if (!changedAny) return {};
    return {
      messagesByChannel: nextMessages,
      callLogs: nextCallLogs,
    };
  });

  if (changedAny) {
    schedulePersistHistory(get(), false);
  }
}

function handleIncomingHistorySync(
  syncEvent: IncomingHistorySyncEvent,
  get: () => AppStoreState,
  set: (
    partial:
      | Partial<AppStoreState>
      | ((state: AppStoreState) => Partial<AppStoreState>)
  ) => void
): void {
  if (syncedHistoryEventIds.has(syncEvent.eventId)) return;
  rememberSyncedHistoryEventId(syncEvent.eventId);

  if (syncEvent.createdAtSec > lastHistorySyncSec) {
    lastHistorySyncSec = syncEvent.createdAtSec;
  }

  // Группируем входящие события истории в единый батчевый set() раз в 60 мс (0 лишних ререндеров)
  pendingHistorySyncEvents.push(syncEvent);
  if (historySyncBatchTimer === null) {
    historySyncBatchTimer = window.setTimeout(() => {
      flushHistorySyncBatch(get, set);
    }, 60);
  }
}

async function hydratePersistentAvatarOnStart(
  profile: UserProfile,
  get: () => AppStoreState,
  set: (
    partial:
      | Partial<AppStoreState>
      | ((state: AppStoreState) => Partial<AppStoreState>)
  ) => void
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

  // Если аватарка есть по https://, но локального бинарного кэша ещё нет — докэшируем в app_config_dir()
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
  get: () => AppStoreState,
  set: (
    partial:
      | Partial<AppStoreState>
      | ((state: AppStoreState) => Partial<AppStoreState>)
  ) => void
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

function handleSelfContactsRestore(
  backup: IncomingSelfContactsBackup,
  get: () => AppStoreState,
  set: (
    partial:
      | Partial<AppStoreState>
      | ((state: AppStoreState) => Partial<AppStoreState>)
  ) => void
): void {
  const current = get().profile;
  if (!current || current.nostrPubkey !== backup.pubkey) return;

  const existing = get().friends;
  const merged = [...existing];
  let addedAny = false;

  for (const contact of backup.contacts) {
    if (sameId(contact.userId, current.userId)) continue;
    if (merged.some((f) => sameId(f.userId, contact.userId))) continue;
    addedAny = true;
    merged.push({
      userId: contact.userId,
      nickname: contact.nickname || (contact.userId.split("#")[0] ?? contact.userId),
      avatarColor: contact.avatarColor ?? "#64748b",
      nostrPubkey: contact.nostrPubkey,
      status: "offline",
      roomId: null,
      known: Boolean(contact.nostrPubkey),
      lastSeenAt: null,
      volume: 100,
    });
  }

  if (!addedAny) return;
  writeStorage(STORAGE_KEYS.friends, merged);
  set({ friends: merged });
  nostrSignaling.syncFriends(merged, true);
}

function upsertFriendLivePresence(
  peer: {
    userId: string;
    nickname: string;
    avatarColor: string;
    avatarUrl?: string;
    avatarCleared?: boolean;
    about?: string;
    currentGame?: string | null;
    nostrPubkey?: string;
    status: "offline" | "online" | "in_call" | "dnd";
    roomId: string | null;
  },
  get: () => AppStoreState,
  set: (
    partial:
      | Partial<AppStoreState>
      | ((state: AppStoreState) => Partial<AppStoreState>)
  ) => void
): void {
  const existing = get().friends.find((f) => sameId(f.userId, peer.userId));
  if (!existing) return;

  const peerKey = normKey(peer.userId);
  const now = Date.now();
  if (peer.status === "offline") {
    friendLastHeartbeatAt.delete(peerKey);
    updatePresenceLastSeenCache(peer.userId, null);
  } else {
    friendLastHeartbeatAt.set(peerKey, now);
    updatePresenceLastSeenCache(peer.userId, now);
  }

  const wasOffline = existing.status === "offline";
  const nowOnline = peer.status === "online";

  if (wasOffline && nowOnline) {
    if (get().selfStatus !== "dnd") {
      soundFX.playFriendOnline();
    }
    get().pushToast(`${peer.nickname} в сети`, "info");
  }

  if (peer.status !== "offline") {
    scheduleDmPrewarm(peer.userId, peer.nickname, get);
  }

  const nextFriends = get().friends.map((f) =>
    sameId(f.userId, peer.userId)
      ? {
          ...f,
          userId: peer.userId, // Канонический регистр ID друга
          nickname: peer.nickname,
          avatarColor: peer.avatarColor,
          avatarUrl: peer.avatarCleared
            ? undefined
            : (peer.avatarUrl ?? f.avatarUrl),
          about: peer.about !== undefined ? peer.about : f.about,
          currentGame:
            peer.status === "offline"
              ? null
              : peer.currentGame !== undefined
                ? peer.currentGame
                : f.currentGame,
          nostrPubkey: peer.nostrPubkey ?? f.nostrPubkey,
          status: peer.status,
          roomId: peer.roomId,
          known: true,
          lastSeenAt: peer.status === "offline" ? f.lastSeenAt : Date.now(),
        }
      : f
  );

  writeStorage(STORAGE_KEYS.friends, nextFriends);
  set((prev) => ({
    friends: nextFriends,
    participants: prev.participants.map((p) =>
      sameId(p.userId, peer.userId)
        ? {
            ...p,
            nickname: peer.nickname,
            avatarColor: peer.avatarColor,
            avatarUrl: peer.avatarCleared
              ? undefined
              : (peer.avatarUrl ?? p.avatarUrl),
          }
        : p
    ),
  }));
}

function handleIncomingProfileMetadata(
  meta: IncomingProfileMetadata,
  get: () => AppStoreState,
  set: (
    partial:
      | Partial<AppStoreState>
      | ((state: AppStoreState) => Partial<AppStoreState>)
  ) => void
): void {
  if (
    !meta.picture &&
    !meta.pictureCleared &&
    !meta.name &&
    meta.about === undefined
  ) {
    return;
  }

  let changedFriend = false;
  const nextFriends = get().friends.map((f) => {
    if (f.nostrPubkey !== meta.pubkey) return f;
    const nextAvatar = meta.pictureCleared
      ? undefined
      : (meta.picture ?? f.avatarUrl);
    const nextAbout = meta.about !== undefined ? meta.about : f.about;
    if (nextAvatar === f.avatarUrl && nextAbout === f.about) return f;
    changedFriend = true;
    return { ...f, avatarUrl: nextAvatar, about: nextAbout };
  });

  if (changedFriend) {
    writeStorage(STORAGE_KEYS.friends, nextFriends);
  }

  set((prev) => ({
    ...(changedFriend ? { friends: nextFriends } : {}),
    participants: prev.participants.map((p) => {
      if (p.nostrPubkey !== meta.pubkey) return p;
      if (meta.pictureCleared) {
        return { ...p, avatarUrl: undefined };
      }
      if (meta.picture) {
        return { ...p, avatarUrl: meta.picture };
      }
      return p;
    }),
  }));
}

function handleIncomingStatusBeacon(
  beacon: IncomingStatusBeacon,
  get: () => AppStoreState,
  set: (
    partial:
      | Partial<AppStoreState>
      | ((state: AppStoreState) => Partial<AppStoreState>)
  ) => void
): void {
  upsertFriendLivePresence(
    {
      userId: beacon.userId,
      nickname: beacon.nickname,
      avatarColor: beacon.avatarColor,
      avatarUrl: beacon.avatarUrl,
      avatarCleared: beacon.avatarCleared,
      about: beacon.about,
      currentGame: beacon.currentGame,
      nostrPubkey: beacon.pubkey,
      status: beacon.status,
      roomId: beacon.roomId,
    },
    get,
    set
  );

  // Получили широковещательный presence_ping — моментально отвечаем presence_pong без задержки таймера
  if (beacon.isPing && beacon.status !== "offline") {
    sendPresencePongIfNeeded(beacon.userId, beacon.pubkey, get);
  }
}

function handleSelfDeviceSync(
  sync: SelfDeviceSyncPayload,
  get: () => AppStoreState,
  set: (
    partial:
      | Partial<AppStoreState>
      | ((state: AppStoreState) => Partial<AppStoreState>)
  ) => void
): void {
  multiDeviceCallGuard.recordRemoteDeviceAction(sync.action, sync.roomId);
  const st = get();

  if (sync.action === "call_answered" || sync.action === "call_started") {
    if (st.incomingCall?.roomId === sync.roomId) {
      dismissIncomingCallArtifacts();
      set({ incomingCall: null });
      st.pushToast("Звонок принят на другом вашем устройстве", "info");
    }

    // Если оба устройства успели принять вызов почти одновременно —
    // мягко отключаем текущее локально БЕЗ отправки room_leave собеседникам
    if (st.activeRoomId === sync.roomId) {
      activeCallMeta = null;
      clearAllRingTimeouts();
      soundFX.stopDialtone();
      meshManager.leaveCallRoom();
      void updateCallRuntimeState(false, st.muted, st.deafened);
      set({
        activeRoomId: null,
        callStartedAt: null,
        participants: [],
        pendingCallTargets: [],
        peerMeta: {},
        localScreenStream: null,
        remoteScreens: {},
        focusedStreamPeerId: null,
        streamViewerVisible: true,
        pttHeld: false,
      });
      st.pushToast("Звонок активен на другом вашем устройстве", "info");
    }
    return;
  }

  if (sync.action === "call_declined") {
    if (st.incomingCall?.roomId === sync.roomId) {
      dismissIncomingCallArtifacts();
      set({ incomingCall: null });
    }
  }
}

function handleIncomingSignal(
  signal: IncomingVerifiedSignal,
  get: () => AppStoreState,
  set: (
    partial:
      | Partial<AppStoreState>
      | ((state: AppStoreState) => Partial<AppStoreState>)
  ) => void
): void {
  const { fromId, fromPubkey, fromDeviceId, body } = signal;
  const st = get();
  const profile = st.profile;
  if (!profile) return;

  // Строгая защита от эхо-сигналов от собственного pubkey или собственного ID
  if (fromPubkey === profile.nostrPubkey || sameId(fromId, profile.userId)) {
    return;
  }

  // Мгновенный триггер активности: ЛЮБОЕ входящее событие от пира (сообщение, ICE-кандидат, звонок и т.д.)
  // сразу обновляет его статус на «В сети» и сбрасывает таймер оффлайна
  const isExplicitOfflinePresence =
    (body.type === "presence_ping" ||
      body.type === "presence_probe" ||
      body.type === "presence_pong") &&
    body.status === "offline";
  if (!isExplicitOfflinePresence) {
    touchFriendHeartbeat(fromId, get, set, { promoteIfOffline: true });
  }

  switch (body.type) {
    case "presence_ping":
    case "presence_probe": {
      // Обновляем статус, игру, «О себе» и аватар отправителя, если он уже у нас в списке друзей
      upsertFriendLivePresence(
        {
          userId: body.from.userId,
          nickname: body.from.nickname,
          avatarColor: body.from.avatarColor,
          avatarUrl: body.from.avatarUrl,
          about: body.from.about,
          currentGame: body.currentGame ?? body.from.currentGame,
          nostrPubkey: fromPubkey,
          status: body.status,
          roomId: body.roomId,
        },
        get,
        set
      );

      // Мгновенно отвечаем своим публикуемым статусом без задержки таймера
      sendPresencePongIfNeeded(fromId, fromPubkey, get);
      return;
    }

    case "presence_pong": {
      upsertFriendLivePresence(
        {
          userId: body.from.userId,
          nickname: body.from.nickname,
          avatarColor: body.from.avatarColor,
          avatarUrl: body.from.avatarUrl,
          about: body.from.about,
          currentGame: body.currentGame ?? body.from.currentGame,
          nostrPubkey: fromPubkey,
          status: body.status,
          roomId: body.roomId,
        },
        get,
        set
      );
      return;
    }

    case "call_invite":
    case "call_incoming": {
      touchFriendHeartbeat(fromId, get, set, {
        promoteIfOffline: true,
        roomId: body.roomId,
      });
      if (Date.now() > body.expiresAt) return;
      if (st.activeRoomId === body.roomId) return;
      if (st.incomingCall?.roomId === body.roomId) return;
      if (multiDeviceCallGuard.isRoomHandledByOtherDevice(body.roomId)) return;

      clearIncomingExpireTimer();
      const remainingMs = Math.min(
        CALL_INVITE_TTL_MS,
        Math.max(1_000, body.expiresAt - Date.now())
      );
      const normalizedExpiresAt = Date.now() + remainingMs;
      const matchedFriend = st.friends.find((f) =>
        sameId(f.userId, body.from.userId)
      );
      const callerWithAvatar = {
        ...body.from,
        avatarUrl: body.from.avatarUrl ?? matchedFriend?.avatarUrl,
        nostrPubkey: fromPubkey,
      };
      const extraCount = Math.max(0, body.participants.length - 1);

      set({
        incomingCall: {
          roomId: body.roomId,
          from: callerWithAvatar,
          participants: body.participants,
          expiresAt: normalizedExpiresAt,
        },
      });

      const isAndroid = isAndroidPlatform();
      if (
        isAndroid &&
        pendingAndroidAutoAnswer &&
        Date.now() <= pendingAndroidAutoAnswer.expiresAt &&
        ((pendingAndroidAutoAnswer.roomId &&
          pendingAndroidAutoAnswer.roomId === body.roomId) ||
          (pendingAndroidAutoAnswer.callerPubkey &&
            pendingAndroidAutoAnswer.callerPubkey.toLowerCase() ===
              fromPubkey.toLowerCase()))
      ) {
        pendingAndroidAutoAnswer = null;
        get().acceptIncomingCall();
        return;
      }

      if (isAndroid) {
        if (st.selfStatus !== "dnd") {
          if (document.hidden) {
            // В фоне на Android показываем системное IMPORTANCE_HIGH уведомление (рингтон + вибрация + Full-Screen Intent)
            const shown = showAndroidIncomingCallNotification({
              roomId: body.roomId,
              callerName: callerWithAvatar.nickname,
              subtitle:
                extraCount > 0
                  ? `Приглашает в групповой звонок (+${extraCount} уч.)`
                  : "Входящий голосовой вызов Andromeda",
              timeoutMs: remainingMs,
            });
            if (!shown) {
              soundFX.startRingtone();
            }
          } else {
            soundFX.startRingtone();
          }
        }
      } else {
        // На Windows в режиме «Не беспокоить» входящий звонок приходит без рингтона
        if (st.selfStatus !== "dnd") {
          soundFX.startRingtone();
        }
        // Если главное окно свёрнуто, в трее или не в фокусе — лениво открываем плавающее окно входящего вызова
        void isMainWindowForeground().then((isFg) => {
          set({ mainWindowObscured: !isFg });
          syncIncomingCallWindowNow(get(), true);
        });
      }

      incomingExpireTimer = window.setTimeout(() => {
        incomingExpireTimer = null;
        const currentInc = get().incomingCall;
        if (currentInc?.roomId === body.roomId) {
          dismissIncomingCallArtifacts();
          set({ incomingCall: null });
          recordCallLogEntry(
            {
              id: `${body.roomId}:${normKey(currentInc.from.userId)}`,
              roomId: body.roomId,
              peerId: currentInc.from.userId,
              peerName: currentInc.from.nickname,
              direction: "incoming",
              outcome: "missed",
              startedAt: Date.now(),
              durationSec: 0,
            },
            get,
            set
          );
        }
      }, remainingMs);
      return;
    }

    case "call_cancel": {
      if (st.incomingCall?.roomId === body.roomId) {
        const missedFrom = st.incomingCall.from;
        dismissIncomingCallArtifacts();
        set({ incomingCall: null });
        recordCallLogEntry(
          {
            id: `${body.roomId}:${normKey(missedFrom.userId)}`,
            roomId: body.roomId,
            peerId: missedFrom.userId,
            peerName: missedFrom.nickname,
            direction: "incoming",
            outcome: "missed",
            startedAt: Date.now(),
            durationSec: 0,
          },
          get,
          set
        );
      }
      return;
    }

    case "call_accept": {
      touchFriendHeartbeat(fromId, get, set, {
        promoteIfOffline: true,
        roomId: body.roomId,
      });
      if (st.activeRoomId !== body.roomId) return;
      clearRingTimeout(fromId);
      soundFX.stopDialtone();
      soundFX.playPeerJoined();

      const peerWithKey: RoomParticipant = {
        ...body.peer,
        nostrPubkey: fromPubkey,
      };

      if (activeCallMeta && activeCallMeta.roomId === body.roomId) {
        if (activeCallMeta.answeredAt === null) {
          activeCallMeta.answeredAt = Date.now();
        }
        activeCallMeta.pendingTargets.delete(normKey(peerWithKey.userId));
        activeCallMeta.pendingTargets.delete(normKey(fromId));
        activeCallMeta.remotePeers.set(normKey(peerWithKey.userId), {
          userId: peerWithKey.userId,
          nickname: peerWithKey.nickname,
        });
      }

      const alreadyInRoom = st.participants.some((p) =>
        sameId(p.userId, peerWithKey.userId)
      );
      const nextParticipants = alreadyInRoom
        ? st.participants.map((p) =>
            sameId(p.userId, peerWithKey.userId) ? peerWithKey : p
          )
        : [...st.participants, peerWithKey];

      set((prev) => ({
        participants: nextParticipants,
        pendingCallTargets: prev.pendingCallTargets.filter(
          (id) => !sameId(id, fromId)
        ),
      }));

      meshManager.addCallPeer(
        peerWithKey.userId,
        peerWithKey.nickname,
        fromDeviceId
      );

      // Синхронизируем полный список участников на случай одновременного входа 2 друзей
      nostrSignaling.sendDirect(
        peerWithKey.userId,
        {
          type: "room_sync",
          roomId: body.roomId,
          participants: nextParticipants,
        },
        fromPubkey
      );
      return;
    }

    case "room_sync": {
      touchFriendHeartbeat(fromId, get, set, {
        promoteIfOffline: true,
        roomId: body.roomId,
      });
      if (st.activeRoomId !== body.roomId) return;
      const merged = [...st.participants];
      for (const peer of body.participants) {
        nostrSignaling.rememberPeerPubkey(peer.userId, peer.nostrPubkey);
        if (!sameId(peer.userId, profile.userId) && activeCallMeta?.roomId === body.roomId) {
          activeCallMeta.remotePeers.set(normKey(peer.userId), {
            userId: peer.userId,
            nickname: peer.nickname,
          });
        }
        if (!merged.some((p) => sameId(p.userId, peer.userId))) {
          merged.push(peer);
          if (!sameId(peer.userId, profile.userId)) {
            meshManager.addCallPeer(peer.userId, peer.nickname);
          }
        }
      }
      set({ participants: merged });
      return;
    }

    case "call_reject":
    case "call_decline": {
      touchFriendHeartbeat(fromId, get, set, { promoteIfOffline: true });
      if (st.activeRoomId !== body.roomId) return;
      if (!st.pendingCallTargets.some((id) => sameId(id, fromId))) return;
      clearRingTimeout(fromId);

      const matchedFriend = st.friends.find((f) => sameId(f.userId, fromId));
      const name = matchedFriend?.nickname ?? fromId;
      if (activeCallMeta && activeCallMeta.roomId === body.roomId) {
        activeCallMeta.pendingTargets.delete(normKey(fromId));
      }
      recordCallLogEntry(
        {
          id: `${body.roomId}:${normKey(matchedFriend?.userId ?? fromId)}`,
          roomId: body.roomId,
          peerId: matchedFriend?.userId ?? fromId,
          peerName: name,
          direction: "outgoing",
          outcome: body.reason === "timeout" ? "missed" : "declined",
          startedAt: activeCallMeta?.startedAt ?? Date.now(),
          durationSec: 0,
        },
        get,
        set
      );

      set((prev) => ({
        pendingCallTargets: prev.pendingCallTargets.filter(
          (id) => !sameId(id, fromId)
        ),
      }));

      const reasonText =
        body.reason === "busy"
          ? `${name} в режиме «Не беспокоить»`
          : body.reason === "timeout"
            ? `${name} не ответил(а)`
            : `${name} отклонил(а) вызов`;
      st.pushToast(reasonText, "info");

      const after = get();
      if (
        after.participants.length <= 1 &&
        after.pendingCallTargets.length === 0
      ) {
        soundFX.stopDialtone();
        after.leaveCall();
      }
      return;
    }

    case "room_leave": {
      touchFriendHeartbeat(fromId, get, set, { roomId: null });
      if (st.activeRoomId !== body.roomId) return;
      soundFX.playPeerLeft();
      meshManager.removeCallPeer(fromId);

      set((prev) => {
        const key = normKey(fromId);
        const nextMeta = { ...prev.peerMeta };
        delete nextMeta[key];
        delete nextMeta[fromId];
        return {
          participants: prev.participants.filter(
            (p) => !sameId(p.userId, fromId)
          ),
          peerMeta: nextMeta,
        };
      });
      return;
    }

    case "media_state_update": {
      touchFriendHeartbeat(fromId, get, set, {
        promoteIfOffline: true,
        roomId: body.roomId,
      });
      if (st.activeRoomId !== body.roomId) return;
      set((prev) => ({
        participants: prev.participants.map((p) =>
          sameId(p.userId, fromId)
            ? {
                ...p,
                muted: body.muted,
                deafened: body.deafened,
                screenSharing: body.screenSharing,
              }
            : p
        ),
      }));
      return;
    }

    case "rtc_offer": {
      touchFriendHeartbeat(fromId, get, set, { promoteIfOffline: true });
      void meshManager.handleRemoteOffer(
        body.scope,
        fromId,
        body.roomId,
        body.sdp,
        fromDeviceId
      );
      return;
    }

    case "rtc_answer": {
      touchFriendHeartbeat(fromId, get, set, { promoteIfOffline: true });
      void meshManager.handleRemoteAnswer(
        body.scope,
        fromId,
        body.roomId,
        body.sdp,
        fromDeviceId
      );
      return;
    }

    case "rtc_ice_batch": {
      touchFriendHeartbeat(fromId, get, set, { promoteIfOffline: true });
      void meshManager.handleRemoteIceBatch(
        body.scope,
        fromId,
        body.roomId,
        body.candidates,
        fromDeviceId
      );
      return;
    }

    case "dm_peer_request": {
      upsertFriendLivePresence(
        {
          userId: body.from.userId,
          nickname: body.from.nickname,
          avatarColor: body.from.avatarColor,
          avatarUrl: body.from.avatarUrl,
          nostrPubkey: fromPubkey,
          status: "online",
          roomId: null,
        },
        get,
        set
      );
      meshManager.ensureDmConnection(
        body.from.userId,
        body.from.nickname,
        false,
        fromDeviceId
      );
      return;
    }

    case "chat_notify": {
      touchFriendHeartbeat(fromId, get, set, { promoteIfOffline: true });
      const canonicalChannel = resolveCanonicalChannelKey(fromId, st.friends);
      const matchedFriend = st.friends.find((f) => sameId(f.userId, fromId));
      const senderName =
        body.senderName?.trim() ||
        matchedFriend?.nickname ||
        (fromId.split("#")[0] || fromId);

      // Если пришёл текст через Nostr (например, DataChannel ещё не открыт), сразу добавляем в ленту без дублей
      if (body.text && body.text.trim()) {
        const incomingMsg: ChatMessage = {
          id: body.msgId,
          channelKey: canonicalChannel,
          senderId: canonicalChannel,
          senderName,
          senderColor: body.senderColor || matchedFriend?.avatarColor || "#3b82f6",
          senderAvatarUrl: matchedFriend?.avatarUrl,
          text: body.text.trim(),
          timestamp: body.timestamp || Date.now(),
        };
        let wasAdded = false;
        set((prev) => {
          const merged = mergeChatMessageChronologically(
            prev.messagesByChannel[canonicalChannel],
            incomingMsg
          );
          if (!merged.added) return {};
          wasAdded = true;
          const isVisible =
            !document.hidden &&
            !prev.mainWindowObscured &&
            prev.chatOpen &&
            sameId(prev.activeChatChannel, canonicalChannel);
          const nextUnread = { ...prev.unreadByChannel };
          if (!isVisible) {
            nextUnread[canonicalChannel] =
              (nextUnread[canonicalChannel] ?? 0) + 1;
          }
          return {
            messagesByChannel: {
              ...prev.messagesByChannel,
              [canonicalChannel]: merged.list,
            },
            unreadByChannel: nextUnread,
          };
        });
        if (wasAdded) {
          publishAndPersistChatMessage(incomingMsg, get);
        }
      }

      notifyIncomingChatMessage(
        {
          msgId: body.msgId,
          channelKey: canonicalChannel,
          senderName,
          text: body.text || "",
          attachmentName: body.attachmentName,
          isImage: body.isImage,
        },
        get
      );
      return;
    }

    case "profile_update": {
      touchFriendHeartbeat(fromId, get, set, { promoteIfOffline: true });
      const nextAvatarUrl = body.avatarUrl ?? undefined;
      let changedFriend = false;
      const nextFriends = get().friends.map((f) => {
        if (!sameId(f.userId, fromId)) return f;
        changedFriend = true;
        return {
          ...f,
          nickname: body.nickname || f.nickname,
          avatarColor: body.avatarColor || f.avatarColor,
          avatarUrl: nextAvatarUrl,
          about: body.about !== undefined ? body.about : f.about,
          nostrPubkey: fromPubkey || f.nostrPubkey,
        };
      });
      if (changedFriend) {
        writeStorage(STORAGE_KEYS.friends, nextFriends);
      }
      set((prev) => ({
        ...(changedFriend ? { friends: nextFriends } : {}),
        participants: prev.participants.map((p) =>
          sameId(p.userId, fromId)
            ? {
                ...p,
                nickname: body.nickname || p.nickname,
                avatarColor: body.avatarColor || p.avatarColor,
                avatarUrl: nextAvatarUrl,
              }
            : p
        ),
      }));
      return;
    }
  }
}

function configureMeshForProfile(
  profile: UserProfile,
  get: () => AppStoreState,
  set: (
    partial:
      | Partial<AppStoreState>
      | ((state: AppStoreState) => Partial<AppStoreState>)
  ) => void
): void {
  meshManager.configure({
    userId: profile.userId,
    nickname: profile.nickname,
    avatarColor: profile.avatarColor,
    nostrPubkey: profile.nostrPubkey,
    audioSettings: get().audioSettings,
    networkSettings: get().networkSettings,
    callbacks: {
      onPeerMetaChange: (peerId, meta) => {
        const key = normKey(peerId);
        set((prev) => ({
          peerMeta: { ...prev.peerMeta, [key]: meta },
        }));
      },
      onRemoteScreenAdded: (screen) => {
        const key = normKey(screen.peerId);
        const isNewlyStarted = !get().remoteScreens[key];
        if (isNewlyStarted && get().selfStatus !== "dnd") {
          soundFX.playStreamStarted();
        }
        set((prev) => {
          const matchedParticipant = prev.participants.find((p) =>
            sameId(p.userId, screen.peerId)
          );
          const matchedFriend = prev.friends.find((f) =>
            sameId(f.userId, screen.peerId)
          );
          const resolvedName =
            matchedParticipant?.nickname ??
            matchedFriend?.nickname ??
            screen.peerName;
          const isNewStream = !prev.remoteScreens[key];

          return {
            remoteScreens: {
              ...prev.remoteScreens,
              [key]: {
                ...screen,
                peerId: key,
                peerName: resolvedName,
              },
            },
            participants: prev.participants.map((p) =>
              sameId(p.userId, screen.peerId)
                ? { ...p, screenSharing: true }
                : p
            ),
            focusedStreamPeerId: prev.focusedStreamPeerId ?? key,
            streamViewerVisible: isNewStream
              ? prev.streamViewerVisible || !prev.focusedStreamPeerId
              : prev.streamViewerVisible,
          };
        });
      },
      onRemoteScreenRemoved: (peerId) => {
        const key = normKey(peerId);
        set((prev) => {
          const next = { ...prev.remoteScreens };
          delete next[key];
          const fallback =
            Object.keys(next)[0] ?? (prev.localScreenStream ? "__self__" : null);
          return {
            remoteScreens: next,
            participants: prev.participants.map((p) =>
              sameId(p.userId, peerId) ? { ...p, screenSharing: false } : p
            ),
            focusedStreamPeerId:
              prev.focusedStreamPeerId === key
                ? fallback
                : prev.focusedStreamPeerId,
          };
        });
      },
      onLocalScreenEnded: () => {
        get().stopScreenShare();
      },
      onChatMessage: (peerId, message) => {
        touchFriendHeartbeat(peerId, get, set, { promoteIfOffline: true });
        const canonicalChannel = resolveCanonicalChannelKey(
          message.channelKey,
          get().friends
        );
        const normalizedMsg: ChatMessage = {
          ...message,
          channelKey: canonicalChannel,
        };
        set((prev) => {
          const merged = mergeChatMessageChronologically(
            prev.messagesByChannel[canonicalChannel],
            normalizedMsg
          );
          const isVisible =
            !document.hidden &&
            !prev.mainWindowObscured &&
            prev.chatOpen &&
            sameId(prev.activeChatChannel, canonicalChannel);
          const nextUnread = { ...prev.unreadByChannel };
          if (merged.added && !isVisible) {
            nextUnread[canonicalChannel] =
              (nextUnread[canonicalChannel] ?? 0) + 1;
          }
          if (
            !merged.added &&
            merged.list === prev.messagesByChannel[canonicalChannel]
          ) {
            return {};
          }
          return {
            messagesByChannel: {
              ...prev.messagesByChannel,
              [canonicalChannel]: merged.list,
            },
            unreadByChannel: nextUnread,
          };
        });
        notifyIncomingChatMessage(
          {
            msgId: normalizedMsg.id,
            channelKey: canonicalChannel,
            senderName: normalizedMsg.senderName,
            text: normalizedMsg.text,
            attachmentName: normalizedMsg.attachment?.name,
            isImage: normalizedMsg.attachment?.mimeType.startsWith("image/"),
          },
          get
        );
        publishAndPersistChatMessage(normalizedMsg, get);
      },
      onFileProgress: (channelKey, fileId, progress, status, objectUrl) => {
        const canonicalChannel = resolveCanonicalChannelKey(
          channelKey,
          get().friends
        );
        if (canonicalChannel !== "call") {
          touchFriendHeartbeat(canonicalChannel, get, set, {
            promoteIfOffline: true,
          });
        }
        let completedMsg: ChatMessage | null = null;
        set((prev) => {
          const list =
            prev.messagesByChannel[canonicalChannel] ??
            prev.messagesByChannel[channelKey];
          if (!list) return {};
          const updated = list.map((m) => {
            if (m.attachment?.fileId !== fileId) return m;
            const nextMsg: ChatMessage = {
              ...m,
              channelKey: canonicalChannel,
              attachment: {
                ...m.attachment,
                progress,
                status,
                url: objectUrl ?? m.attachment.url,
              },
            };
            if (status === "completed") {
              completedMsg = nextMsg;
            }
            return nextMsg;
          });
          return {
            messagesByChannel: {
              ...prev.messagesByChannel,
              [canonicalChannel]: updated,
            },
          };
        });
        if (completedMsg) {
          publishAndPersistChatMessage(completedMsg, get);
        }
      },
      onDmReadyChange: (peerId, ready) => {
        if (ready) {
          touchFriendHeartbeat(peerId, get, set, { promoteIfOffline: true });
        }
        const canonical = resolveCanonicalChannelKey(peerId, get().friends);
        set((prev) => ({
          dmReadyPeers: {
            ...prev.dmReadyPeers,
            [peerId]: ready,
            [canonical]: ready,
            [normKey(peerId)]: ready,
          },
        }));
      },
      onDmStateChange: (peerId, state) => {
        const canonical = resolveCanonicalChannelKey(peerId, get().friends);
        set((prev) => ({
          dmConnectionState: {
            ...prev.dmConnectionState,
            [peerId]: state,
            [canonical]: state,
            [normKey(peerId)]: state,
          },
        }));
      },
    },
  });
}

if (import.meta.env.DEV && typeof window !== "undefined") {
  (window as unknown as Record<string, unknown>).__ANDROMEDA_STORE__ =
    useAppStore;
}
