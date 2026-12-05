import { blackBox } from "../../features/diagnostics/blackBox";
import type {
  PeerRelationEdges,
  QueuedFriendAction,
} from "../../features/friends/friendProtocol";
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
  type FriendRuntimePresence,
  type NetworkSettings,
  type OverlayCorner,
  type OverlaySettings,
  type StreamQualityConfig,
  type UserProfile,
  type UserSelfStatus,
} from "../../types/app";
import type { PresenceStatus } from "../../types/signaling";
import { ensureProfileKeys } from "../../utils/identity";
import {
  resolveStreamPresetTier,
  sanitizeStreamConfig,
} from "../../webrtc/screenCapture";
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
  showPerfBadge: "sparta:showPerfBadge:v1",
  presenceCache: "sparta:presenceLastSeen:v1",
  migrationV201: "sparta:migration:v201",
  migrationV207Bitrate: "sparta:migration:v207_bitrate",
} as const;

export const MAX_OVERLAY_INLINE_AVATAR_LEN = 350_000;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || parsed === undefined) return fallback;
    return parsed as T;
  } catch {
    return fallback;
  }
}

export function readStorageObject<T extends object>(
  key: string,
  fallback: T
): T {
  const value = readStorage<unknown>(key, fallback);
  return isPlainObject(value) ? (value as T) : fallback;
}

export function readStorageArray<T>(key: string, fallback: T[] = []): T[] {
  const value = readStorage<unknown>(key, fallback);
  return Array.isArray(value) ? (value as T[]) : fallback;
}

const ACTIVE_STORAGE_KEY_SET = new Set<string>([
  STORAGE_KEYS.profile,
  STORAGE_KEYS.friends,
  STORAGE_KEYS.friendEdges,
  STORAGE_KEYS.pendingFriendActions,
  STORAGE_KEYS.audio,
  STORAGE_KEYS.network,
  STORAGE_KEYS.stream,
  STORAGE_KEYS.streamVolume,
  STORAGE_KEYS.peerVolumes,
  STORAGE_KEYS.selfStatus,
  STORAGE_KEYS.overlay,
  STORAGE_KEYS.showGameActivity,
  STORAGE_KEYS.showPerfBadge,
  STORAGE_KEYS.presenceCache,
  STORAGE_KEYS.migrationV201,
  "sparta:diag:last_logged_version",
  "sparta:preferredCameraId:v1",
]);

const ACTIVE_STORAGE_PREFIXES = ["sparta:history:v1:"] as const;

const LEGACY_KEYS_HANDLED_EXPLICITLY = new Set<string>([
  STORAGE_KEYS.legacyProfile,
  STORAGE_KEYS.legacyFriends,
  STORAGE_KEYS.legacyStream,
]);

let legacyMigrationSummary: string | null = null;

export function getLegacyMigrationSummary(): string | null {
  return legacyMigrationSummary;
}

/**
 * Безопасная одноразовая миграция и очистка несовместимых данных от v1.x при первом запуске v2.0.1:
 * - сохраняет валидный профиль (ключи nsec/npub), друзей и настройки пользователя;
 * - переносит устаревшие ключи `:v1` в `:v2` и удаляет неиспользуемые ключи `sparta:*` от прошлых версий;
 * - очищает повреждённый JSON, устаревшие профили кодировщика (gpu_h264/cpu_vp8) и зависшие хэндлы окон.
 */
function migrateLegacyV1StorageOnce(): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    if (localStorage.getItem(STORAGE_KEYS.migrationV201) === "1") {
      return;
    }

    const actions: string[] = [];
    const safeRemove = (key: string) => {
      try {
        if (localStorage.getItem(key) !== null) {
          localStorage.removeItem(key);
          actions.push(`rm:${key}`);
        }
      } catch {
        // Игнорируем сбой доступа к localStorage
      }
    };

    // 1. Удаляем любые устаревшие ключи `sparta:*` от v1.x, не входящие в актуальный список v2
    try {
      const keysToCheck: string[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k) keysToCheck.push(k);
      }
      for (const k of keysToCheck) {
        if (!k.startsWith("sparta:")) continue;
        if (ACTIVE_STORAGE_KEY_SET.has(k) || LEGACY_KEYS_HANDLED_EXPLICITLY.has(k)) {
          continue;
        }
        if (ACTIVE_STORAGE_PREFIXES.some((prefix) => k.startsWith(prefix))) {
          continue;
        }
        safeRemove(k);
      }
    } catch {
      // Игнорируем ошибку перечисления localStorage
    }

    // 2. Профиль: перенос sparta:profile:v1 -> sparta:profile:v2 и защита от битого JSON
    const rawV2Profile = readStorage<unknown>(STORAGE_KEYS.profile, null);
    const validV2Profile = isPlainObject(rawV2Profile)
      ? ensureProfileKeys(rawV2Profile as Partial<UserProfile>)
      : null;
    if (validV2Profile) {
      safeRemove(STORAGE_KEYS.legacyProfile);
    } else {
      if (localStorage.getItem(STORAGE_KEYS.profile) !== null) {
        safeRemove(STORAGE_KEYS.profile);
      }
      const rawV1Profile = readStorage<unknown>(STORAGE_KEYS.legacyProfile, null);
      const migratedProfile = isPlainObject(rawV1Profile)
        ? ensureProfileKeys(rawV1Profile as Partial<UserProfile>)
        : null;
      if (migratedProfile && !isTauriRuntime()) {
        localStorage.setItem(STORAGE_KEYS.profile, JSON.stringify(migratedProfile));
        actions.push("migrated:profile:v1->v2");
      }
      if (!isTauriRuntime()) {
        safeRemove(STORAGE_KEYS.legacyProfile);
      }
    }

    // 3. Друзья: перенос sparta:friends:v1 -> sparta:friends:v2 и фильтрация битых записей
    const rawV2Friends = readStorage<unknown>(STORAGE_KEYS.friends, null);
    if (Array.isArray(rawV2Friends)) {
      const cleaned = rawV2Friends.filter(
        (item) =>
          isPlainObject(item) &&
          typeof item.userId === "string" &&
          item.userId.trim().length > 0
      );
      if (cleaned.length !== rawV2Friends.length) {
        localStorage.setItem(STORAGE_KEYS.friends, JSON.stringify(cleaned));
        actions.push("sanitized:friends:v2");
      }
      safeRemove(STORAGE_KEYS.legacyFriends);
    } else {
      if (localStorage.getItem(STORAGE_KEYS.friends) !== null) {
        safeRemove(STORAGE_KEYS.friends);
      }
      const rawV1Friends = readStorage<unknown>(STORAGE_KEYS.legacyFriends, null);
      if (Array.isArray(rawV1Friends)) {
        const cleaned = rawV1Friends.filter(
          (item) =>
            isPlainObject(item) &&
            typeof item.userId === "string" &&
            item.userId.trim().length > 0
        );
        if (cleaned.length > 0) {
          localStorage.setItem(STORAGE_KEYS.friends, JSON.stringify(cleaned));
          actions.push("migrated:friends:v1->v2");
        }
      }
      safeRemove(STORAGE_KEYS.legacyFriends);
    }

    // 4. Настройки стрима: миграция v1.x кодировщиков и сброс устаревших хэндлов окон/мониторов
    const rawStreamV2 = readStorage<unknown>(STORAGE_KEYS.stream, null);
    const rawStreamV1 = readStorage<unknown>(STORAGE_KEYS.legacyStream, null);
    const streamSource = isPlainObject(rawStreamV2)
      ? rawStreamV2
      : isPlainObject(rawStreamV1)
        ? rawStreamV1
        : null;
    if (streamSource) {
      const sanitizedStream = sanitizeStreamConfig({
        ...DEFAULT_STREAM_CONFIG,
        ...(streamSource as Partial<Omit<StreamQualityConfig, "resolution" | "fps" | "encoder">> & {
          resolution?: string;
          fps?: number;
          encoder?: string;
        }),
        hwnd: null,
        hmonitor: null,
        targetPid: null,
      });
      localStorage.setItem(STORAGE_KEYS.stream, JSON.stringify(sanitizedStream));
      actions.push("sanitized:stream:v2");
    } else if (localStorage.getItem(STORAGE_KEYS.stream) !== null) {
      safeRemove(STORAGE_KEYS.stream);
    }
    safeRemove(STORAGE_KEYS.legacyStream);

    // 5. Проверка структурной целостности остальных ключей настроек
    for (const objKey of [
      STORAGE_KEYS.audio,
      STORAGE_KEYS.network,
      STORAGE_KEYS.overlay,
      STORAGE_KEYS.peerVolumes,
      STORAGE_KEYS.friendEdges,
      STORAGE_KEYS.presenceCache,
    ]) {
      const raw = localStorage.getItem(objKey);
      if (raw !== null) {
        const parsed = readStorage<unknown>(objKey, null);
        if (!isPlainObject(parsed)) {
          safeRemove(objKey);
        }
      }
    }
    if (localStorage.getItem(STORAGE_KEYS.pendingFriendActions) !== null) {
      const parsedPending = readStorage<unknown>(
        STORAGE_KEYS.pendingFriendActions,
        null
      );
      if (!Array.isArray(parsedPending)) {
        safeRemove(STORAGE_KEYS.pendingFriendActions);
      }
    }

    // 6. Очистка устаревших записей кэша онлайн-статусов (> 24 часов)
    const presenceRaw = readStorage<unknown>(STORAGE_KEYS.presenceCache, null);
    if (isPlainObject(presenceRaw)) {
      const cutoff = Date.now() - 24 * 60 * 60 * 1_000;
      const pruned: Record<string, number> = {};
      let dropped = 0;
      for (const [k, v] of Object.entries(presenceRaw)) {
        if (typeof v === "number" && Number.isFinite(v) && v >= cutoff) {
          pruned[k] = v;
        } else {
          dropped += 1;
        }
      }
      if (dropped > 0) {
        localStorage.setItem(STORAGE_KEYS.presenceCache, JSON.stringify(pruned));
        actions.push(`pruned:presence(${dropped})`);
      }
    }

    localStorage.setItem(STORAGE_KEYS.migrationV201, "1");
    if (actions.length > 0) {
      legacyMigrationSummary = actions.join(", ");
    }
  } catch {
    // Миграция никогда не должна мешать запуску приложения
  }
}

migrateLegacyV1StorageOnce();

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

// INVARIANT: Never persist nostrSecretKeyHex or nsec in localStorage in Tauri runtime — secrets live exclusively in Windows DPAPI (Audit 10.2).
export function writeProfileStorage(profile: UserProfile | null): void {
  if (isTauriRuntime()) {
    try {
      localStorage.removeItem(STORAGE_KEYS.profile);
      localStorage.removeItem(STORAGE_KEYS.legacyProfile);
    } catch {
      // Игнорируем сбой доступа к localStorage
    }
    return;
  }
  if (!profile) {
    try {
      localStorage.removeItem(STORAGE_KEYS.profile);
      localStorage.removeItem(STORAGE_KEYS.legacyProfile);
    } catch {
      // ignore
    }
    return;
  }
  writeStorage(STORAGE_KEYS.profile, profile);
}

// INVARIANT: Never persist turnCredential in plaintext localStorage in Tauri runtime — stored exclusively in Windows DPAPI (Audit 10.2).
export function writeNetworkStorage(network: NetworkSettings): void {
  if (isTauriRuntime()) {
    writeStorage(STORAGE_KEYS.network, {
      ...network,
      turnCredential: "",
    });
    return;
  }
  writeStorage(STORAGE_KEYS.network, network);
}

/**
 * Вызывается СТРОГО ПОСЛЕ успешного сохранения/шифрования секретов через Rust DPAPI:
 * безвозвратно удаляет старые открытые ключи (`nostrSecretKeyHex`, `turnCredential`) из localStorage.
 */
export function purgeLegacyPlaintextSecretsFromLocalStorage(
  currentNetwork: NetworkSettings
): boolean {
  if (!isTauriRuntime() || typeof window === "undefined" || !window.localStorage) {
    return false;
  }
  let purged = false;
  try {
    if (localStorage.getItem(STORAGE_KEYS.profile) !== null) {
      localStorage.removeItem(STORAGE_KEYS.profile);
      purged = true;
    }
    if (localStorage.getItem(STORAGE_KEYS.legacyProfile) !== null) {
      localStorage.removeItem(STORAGE_KEYS.legacyProfile);
      purged = true;
    }
    const rawNet = readStorageObject<Partial<NetworkSettings>>(
      STORAGE_KEYS.network,
      {}
    );
    if (
      typeof rawNet.turnCredential === "string" &&
      rawNet.turnCredential.trim().length > 0
    ) {
      writeNetworkStorage(currentNetwork);
      purged = true;
    }
  } catch {
    // Игнорируем ошибку localStorage
  }
  return purged;
}

export function normKey(id: string): string {
  return id.trim().toLowerCase();
}

export function sameId(a: string, b: string): boolean {
  return normKey(a) === normKey(b);
}

export const DEFAULT_OFFLINE_PRESENCE: FriendRuntimePresence = {
  status: "offline",
  lastSeenAt: null,
  currentGame: null,
  roomId: null,
  roomParticipantCount: undefined,
  roomParticipantIds: undefined,
};

/**
 * Возвращает актуальное эфемерное присутствие друга из `friendRuntimePresence`
 * (с обратным фолбэком на поля `FriendEntry` для совместимости и тестов).
 */
export function getFriendPresence(
  presenceMap: Record<string, FriendRuntimePresence> | undefined,
  friend: Pick<
    FriendEntry,
    | "userId"
    | "status"
    | "lastSeenAt"
    | "currentGame"
    | "roomId"
    | "roomParticipantCount"
    | "roomParticipantIds"
  >
): FriendRuntimePresence {
  const runtime = presenceMap?.[normKey(friend.userId)];
  if (runtime) return runtime;
  return {
    status: friend.status,
    lastSeenAt: friend.lastSeenAt,
    currentGame: friend.currentGame ?? null,
    roomId: friend.roomId ?? null,
    roomParticipantCount: friend.roomParticipantCount,
    roomParticipantIds: friend.roomParticipantIds,
  };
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
// (в Tauri секреты читаются из localStorage ТОЛЬКО одноразово для бесшовной
// автомиграции со старой v4.1.0 в Windows DPAPI и никогда не пишутся обратно).
// ---------------------------------------------------------------------------

const rawInitialProfileCandidate =
  readStorage<unknown>(STORAGE_KEYS.profile, null) ??
  readStorage<unknown>(STORAGE_KEYS.legacyProfile, null);
const rawInitialProfile = isPlainObject(rawInitialProfileCandidate)
  ? (rawInitialProfileCandidate as Partial<UserProfile>)
  : null;

export const hasLegacyLocalProfileSecret: boolean = Boolean(
  isTauriRuntime() &&
    rawInitialProfile &&
    typeof rawInitialProfile.nostrSecretKeyHex === "string" &&
    rawInitialProfile.nostrSecretKeyHex.trim().length === 64
);

export const initialProfile: UserProfile | null = rawInitialProfile
  ? ensureProfileKeys(rawInitialProfile)
  : null;
if (initialProfile && !isTauriRuntime()) {
  writeStorage(STORAGE_KEYS.profile, initialProfile);
}

export const initialAudio: AudioSettings = {
  ...DEFAULT_AUDIO_SETTINGS,
  ...readStorageObject<Partial<AudioSettings>>(STORAGE_KEYS.audio, {}),
};

const storedNetwork = readStorageObject<
  Partial<NetworkSettings> & { forceTurnRelay?: boolean }
>(STORAGE_KEYS.network, {});
export const hasLegacyLocalTurnCredential: boolean = Boolean(
  isTauriRuntime() &&
    typeof storedNetwork.turnCredential === "string" &&
    storedNetwork.turnCredential.trim().length > 0
);
const storedTurnUrls =
  typeof storedNetwork.turnUrls === "string"
    ? storedNetwork.turnUrls.trim()
    : "";
const needsDefaultTurnMigration = storedTurnUrls.length === 0;
const hadLegacyForceRelay = Boolean(
  storedNetwork.forceRelay || storedNetwork.forceTurnRelay
);
export const initialNetwork: NetworkSettings = {
  ...DEFAULT_NETWORK_SETTINGS,
  ...storedNetwork,
  relays:
    Array.isArray(storedNetwork.relays) && storedNetwork.relays.length > 0
      ? storedNetwork.relays.filter(
          (r): r is string => typeof r === "string" && r.trim().length > 0
        )
      : [...DEFAULT_NOSTR_RELAYS],
  ...(needsDefaultTurnMigration
    ? {
        turnEnabled: true,
        turnUrls: DEFAULT_NETWORK_SETTINGS.turnUrls,
        turnUsername:
          typeof storedNetwork.turnUsername === "string"
            ? storedNetwork.turnUsername
            : DEFAULT_NETWORK_SETTINGS.turnUsername,
        turnCredential:
          typeof storedNetwork.turnCredential === "string"
            ? storedNetwork.turnCredential
            : DEFAULT_NETWORK_SETTINGS.turnCredential,
      }
    : {}),
  // Принудительно сбрасываем устаревший ручной Force TURN Relay: переключение на TURN теперь 100% автоматическое
  forceRelay: false,
};
if ("forceTurnRelay" in initialNetwork) {
  delete (initialNetwork as { forceTurnRelay?: boolean }).forceTurnRelay;
}
if (initialNetwork.relays.length === 0) {
  initialNetwork.relays = [...DEFAULT_NOSTR_RELAYS];
}
if ((needsDefaultTurnMigration || hadLegacyForceRelay) && !isTauriRuntime()) {
  writeStorage(STORAGE_KEYS.network, initialNetwork);
}

const rawStoredStreamV2Raw = readStorage<unknown>(STORAGE_KEYS.stream, null);
const rawStoredStreamV2 = isPlainObject(rawStoredStreamV2Raw)
  ? (rawStoredStreamV2Raw as Partial<
      Omit<StreamQualityConfig, "resolution" | "fps" | "encoder">
    > & {
      resolution?: string;
      fps?: number;
      encoder?: string;
    })
  : null;
const rawLegacyStream = rawStoredStreamV2
  ? null
  : readStorageObject<
      Partial<Omit<StreamQualityConfig, "resolution" | "fps" | "encoder">> & {
        resolution?: string;
        fps?: number;
        encoder?: string;
      }
    >(STORAGE_KEYS.legacyStream, {});

function upgradeLegacyDefaultBitrateOnce(
  cfg: StreamQualityConfig
): { config: StreamQualityConfig; upgraded: boolean } {
  let alreadyMigrated = false;
  try {
    alreadyMigrated =
      localStorage.getItem(STORAGE_KEYS.migrationV207Bitrate) === "1";
  } catch {
    alreadyMigrated = true;
  }
  if (alreadyMigrated) {
    return { config: cfg, upgraded: false };
  }
  try {
    localStorage.setItem(STORAGE_KEYS.migrationV207Bitrate, "1");
  } catch {
    // ignore storage errors
  }
  const tier = resolveStreamPresetTier(cfg.resolution);
  const isLegacyDefault =
    cfg.fps === 60 && tier === "1080p" && cfg.bitrateMbps === 15;
  if (isLegacyDefault) {
    return { config: { ...cfg, bitrateMbps: 20 }, upgraded: true };
  }
  return { config: cfg, upgraded: false };
}

const sanitizedInitialStream: StreamQualityConfig = rawStoredStreamV2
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

const migratedInitialStream = upgradeLegacyDefaultBitrateOnce(
  sanitizedInitialStream
);
export const initialStream: StreamQualityConfig = migratedInitialStream.config;

if (
  !rawStoredStreamV2 ||
  migratedInitialStream.upgraded ||
  rawStoredStreamV2.resolution !== initialStream.resolution ||
  rawStoredStreamV2.encoder !== initialStream.encoder ||
  rawStoredStreamV2.fps !== initialStream.fps
) {
  writeStorage(STORAGE_KEYS.stream, initialStream);
}

const rawStreamVol = readStorage<unknown>(STORAGE_KEYS.streamVolume, 100);
export const initialStreamVolume =
  typeof rawStreamVol === "number" && Number.isFinite(rawStreamVol)
    ? Math.max(0, Math.min(200, Math.round(rawStreamVol)))
    : 100;

const rawInitialSelfStatus = readStorage<unknown>(
  STORAGE_KEYS.selfStatus,
  "online"
);
export const initialSelfStatus: UserSelfStatus =
  rawInitialSelfStatus === "dnd" || rawInitialSelfStatus === "invisible"
    ? rawInitialSelfStatus
    : "online";

export const initialOverlay: OverlaySettings = sanitizeOverlaySettings(
  readStorageObject<Partial<OverlaySettings>>(STORAGE_KEYS.overlay, {})
);

export const initialShowGameActivity: boolean =
  readStorage<unknown>(STORAGE_KEYS.showGameActivity, true) !== false;

export const initialShowPerfBadge: boolean =
  readStorage<unknown>(STORAGE_KEYS.showPerfBadge, true) !== false;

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
  showPerfBadge: boolean;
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
    friends: state.friends.map((f) => {
      const key = normKey(f.userId);
      const runtime = state.friendRuntimePresence[key];
      return {
        userId: f.userId,
        nickname: f.nickname,
        avatarColor: f.avatarColor,
        avatarUrl: f.avatarUrl,
        about: f.about,
        nostrPubkey: f.nostrPubkey,
        known: f.known,
        lastSeenAt: runtime?.lastSeenAt ?? f.lastSeenAt,
        volume: state.peerVolumes[key] ?? f.volume,
      };
    }),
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
    showPerfBadge: state.showPerfBadge,
    ...(explicitLogout ? { explicitLogout: true } : {}),
  };
}

export function flushPersistentAppConfigNow(
  state: AppStoreState,
  explicitLogout = false
): Promise<boolean> {
  if (!diskConfigHydrated && !explicitLogout) {
    return Promise.resolve(false);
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
    showPerfBadge: state.showPerfBadge,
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
    prev.showGameActivity === state.showGameActivity &&
    prev.showPerfBadge === state.showPerfBadge
  ) {
    return;
  }

  // Audit 2.6: дебаунсим запись громкости (peerVolumes / streamVolume) на 600 мс,
  // чтобы плавное перетаскивание ползунка не спамило запись config.json на диск.
  const onlyVolumeChanged =
    !immediate &&
    Boolean(prev) &&
    prev !== null &&
    prev.profile === state.profile &&
    prev.friends === state.friends &&
    prev.friendEdges === state.friendEdges &&
    prev.pendingFriendActions === state.pendingFriendActions &&
    prev.audioSettings === state.audioSettings &&
    prev.networkSettings === state.networkSettings &&
    prev.streamConfig === state.streamConfig &&
    prev.selfStatus === state.selfStatus &&
    prev.overlaySettings === state.overlaySettings &&
    prev.showGameActivity === state.showGameActivity &&
    prev.showPerfBadge === state.showPerfBadge;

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
    showPerfBadge: state.showPerfBadge,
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
    configPersistTimer = window.setTimeout(flush, onlyVolumeChanged ? 600 : 300);
  }
}
