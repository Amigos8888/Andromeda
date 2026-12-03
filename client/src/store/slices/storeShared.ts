import { blackBox } from "../../features/diagnostics/blackBox";
import type {
  PeerRelationEdges,
  QueuedFriendAction,
} from "../../features/friends/friendProtocol";
import {
  clearAndroidBackgroundRelayConfig,
  saveAndroidBackgroundRelayConfig,
  syncAndroidForegroundService,
} from "../../features/mobile/androidBridge";
import { isAndroidPlatform } from "../../features/mobile/platform";
import {
  clampOverlayOpacity,
  clampOverlayScalePercent,
} from "../../features/overlay/overlayMetrics";
import { getCachedLocalAvatar } from "../../features/profile/localAvatarCache";
import { nostrSignaling } from "../../services/nostrSignaling";
import {
  isTauriRuntime,
  savePersistentAppConfig,
  type PersistedAppConfigSnapshot,
} from "../../services/tauriBridge";
import {
  DEFAULT_AUDIO_SETTINGS,
  DEFAULT_NETWORK_SETTINGS,
  DEFAULT_NOSTR_RELAYS,
  DEFAULT_OVERLAY_SETTINGS,
  DEFAULT_STREAM_CONFIG,
  type AudioSettings,
  type FriendEntry,
  type NetworkSettings,
  type OverlayCorner,
  type OverlaySettings,
  type StreamQualityConfig,
  type UserProfile,
  type UserSelfStatus,
} from "../../types/app";
import type { PresenceStatus } from "../../types/signaling";
import { ensureProfileKeys } from "../../utils/identity";
import { sanitizeStreamConfig } from "../../webrtc/screenCapture";
import type { AppStoreState } from "./types";

export const STORAGE_KEYS = {
  profile: "sparta:profile:v2",
  legacyProfile: "sparta:profile:v1",
  friends: "sparta:friends:v2",
  legacyFriends: "sparta:friends:v1",
  friendEdges: "sparta:friendEdges:v1",
  pendingFriendActions: "sparta:pendingFriendActions:v1",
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

export const MAX_OVERLAY_INLINE_AVATAR_LEN = 350_000;

export function readStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function writeStorage(key: string, value: unknown): void {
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

export function normKey(id: string): string {
  return id.trim().toLowerCase();
}

export function sameId(a: string, b: string): boolean {
  return normKey(a) === normKey(b);
}

export function resolvePublishedPresence(
  selfStatus: UserSelfStatus,
  activeRoomId: string | null
): PresenceStatus {
  if (selfStatus === "invisible") return "offline";
  if (activeRoomId) return "in_call";
  return selfStatus;
}

export function yieldUiFrame(): Promise<void> {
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

/**
 * Выбирает компактный URL аватара для IPC-передачи в окно game-overlay:
 * - Если есть https:// ссылка — передаём её (~60 байт, браузер кэширует на диске),
 *   исключая многомегабайтную сериализацию base64 GIF на каждом VAD-тике речи.
 * - Локальный data-URL передаём только если нет https:// или он <= 350 КБ.
 */
export function resolveOverlayAvatarUrl(rawUrl?: string): string | undefined {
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

export function broadcastMediaStateToRoom(state: AppStoreState): void {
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

export function sanitizeOverlaySettings(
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

// ---------------------------------------------------------------------------
// Начальные значения, восстанавливаемые из localStorage при холодном старте
// ---------------------------------------------------------------------------

const rawInitialProfile =
  readStorage<Partial<UserProfile> | null>(STORAGE_KEYS.profile, null) ??
  readStorage<Partial<UserProfile> | null>(STORAGE_KEYS.legacyProfile, null);

export const initialProfile: UserProfile | null = rawInitialProfile
  ? ensureProfileKeys(rawInitialProfile)
  : null;
if (initialProfile) {
  writeStorage(STORAGE_KEYS.profile, initialProfile);
}

export const initialAudio: AudioSettings = {
  ...DEFAULT_AUDIO_SETTINGS,
  ...readStorage<Partial<AudioSettings>>(STORAGE_KEYS.audio, {}),
};

const storedNetwork = readStorage<Partial<NetworkSettings>>(
  STORAGE_KEYS.network,
  {}
);
const storedTurnUrls = (storedNetwork.turnUrls ?? "").trim();
const needsDefaultTurnMigration = storedTurnUrls.length === 0;
export const initialNetwork: NetworkSettings = {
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

export const initialStream: StreamQualityConfig = rawStoredStreamV2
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

export const initialStreamVolume = readStorage<number>(
  STORAGE_KEYS.streamVolume,
  100
);

const rawInitialSelfStatus = readStorage<string>(
  STORAGE_KEYS.selfStatus,
  "online"
);
export const initialSelfStatus: UserSelfStatus =
  rawInitialSelfStatus === "dnd" || rawInitialSelfStatus === "invisible"
    ? rawInitialSelfStatus
    : "online";

export const initialOverlay: OverlaySettings = sanitizeOverlaySettings(
  readStorage<Partial<OverlaySettings>>(STORAGE_KEYS.overlay, {})
);

export const initialShowGameActivity: boolean =
  readStorage<boolean>(STORAGE_KEYS.showGameActivity, true) !== false;

// ---------------------------------------------------------------------------
// Регистрация subscribe без циклической зависимости на useAppStore.ts
// ---------------------------------------------------------------------------

type StoreListener = (state: AppStoreState) => void;
let storeSubscribeImpl: ((listener: StoreListener) => () => void) | null = null;

export function registerStoreSubscribe(
  fn: (listener: StoreListener) => () => void
): void {
  storeSubscribeImpl = fn;
}

export function subscribeStore(listener: StoreListener): () => void {
  if (!storeSubscribeImpl) return () => {};
  return storeSubscribeImpl(listener);
}

// ---------------------------------------------------------------------------
// Постоянное атомарное сохранение config.json в app_data_dir()
// ---------------------------------------------------------------------------

let configPersistTimer: number | null = null;
let diskConfigHydrated = !isTauriRuntime();
let lastPersistedConfigRefs: {
  profile: UserProfile | null;
  friends: FriendEntry[];
  friendEdges: Record<string, PeerRelationEdges>;
  pendingFriendActions: QueuedFriendAction[];
  audioSettings: AudioSettings;
  networkSettings: NetworkSettings;
  streamConfig: StreamQualityConfig;
  streamVolume: number;
  peerVolumes: Record<string, number>;
  selfStatus: UserSelfStatus;
  overlaySettings: OverlaySettings;
  showGameActivity: boolean;
} | null = null;

export function setDiskConfigHydrated(hydrated: boolean): void {
  diskConfigHydrated = hydrated;
}

export function buildPersistedConfigSnapshot(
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
    friendEdges: state.friendEdges as unknown as Record<string, unknown>,
    pendingFriendActions: state.pendingFriendActions as unknown as Array<
      Record<string, unknown>
    >,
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

export function flushPersistentAppConfigNow(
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
    friendEdges: state.friendEdges,
    pendingFriendActions: state.pendingFriendActions,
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

export function schedulePersistAppConfig(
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
    prev.friendEdges === state.friendEdges &&
    prev.pendingFriendActions === state.pendingFriendActions &&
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
    friendEdges: state.friendEdges,
    pendingFriendActions: state.pendingFriendActions,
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

// ---------------------------------------------------------------------------
// Синхронизация фонового сервиса и релейного конфига Android
// ---------------------------------------------------------------------------

let lastAndroidFgServiceSig = "";
let lastAndroidBgConfigSig = "";

export function syncAndroidForegroundServiceIfNeeded(
  state: AppStoreState
): void {
  if (!isAndroidPlatform()) return;

  if (!state.profile) {
    if (lastAndroidFgServiceSig !== "off") {
      lastAndroidFgServiceSig = "off";
      syncAndroidForegroundService({ mode: "off" });
    }
    return;
  }

  const totalRelays = Math.max(
    1,
    state.relays.length || DEFAULT_NOSTR_RELAYS.length
  );
  const connectedRelays = state.relays.filter(
    (r) => r.status === "connected"
  ).length;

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

export function syncAndroidBackgroundRelayConfigIfNeeded(
  state: AppStoreState
): void {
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

export function resetAndroidSyncOnLogout(): void {
  if (!isAndroidPlatform()) return;
  lastAndroidBgConfigSig = "";
  clearAndroidBackgroundRelayConfig();
  lastAndroidFgServiceSig = "off";
  syncAndroidForegroundService({ mode: "off" });
}
