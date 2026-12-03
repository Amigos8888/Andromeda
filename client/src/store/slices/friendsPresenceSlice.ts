import { blackBox } from "../../features/diagnostics/blackBox";
import { nostrSignaling } from "../../services/nostrSignaling";
import type { FriendEntry } from "../../types/app";
import type {
  IncomingProfileMetadata,
  IncomingSelfContactsBackup,
  IncomingStatusBeacon,
} from "../../types/signaling";
import { soundFX } from "../../utils/sounds";
import { meshManager } from "../../webrtc/meshManager";
import { scheduleDmPrewarm } from "./chatHistorySlice";
import {
  initialNetwork,
  normKey,
  readStorage,
  resolvePublishedPresence,
  sameId,
  STORAGE_KEYS,
  writeStorage,
} from "./storeShared";
import type {
  AppSliceCreator,
  FriendsPresenceSlice,
  StoreGet,
  StoreSet,
} from "./types";

const PRESENCE_STALE_MS = 110_000;
const OPTIMISTIC_ONLINE_WINDOW_MS = 90_000;
const PRESENCE_PONG_DEDUP_MS = 1_500;
const PRESENCE_SWEEP_INTERVAL_MS = 5_000;
const DEFAULT_RESUME_GRACE_MS = 15_000;

let presenceResumeGraceUntil = 0;
let ownRelaysDisconnectedSince: number | null = null;

/**
 * Продлевает защитное окно после восстановления сети/выхода из трея или фона,
 * чтобы статусы друзей не сбрасывались в офлайн до прихода `presence_pong`.
 */
export function markPresenceResumeGrace(
  durationMs = DEFAULT_RESUME_GRACE_MS
): void {
  presenceResumeGraceUntil = Math.max(
    presenceResumeGraceUntil,
    Date.now() + Math.max(3_000, durationMs)
  );
}

const presenceLastSeenCache: Record<string, number> = (() => {
  const raw = readStorage<Record<string, unknown>>(
    STORAGE_KEYS.presenceCache,
    {}
  );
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
const lastPresencePongSentAt = new Map<string, number>();
let presenceSweepTimer: number | null = null;

export function flushPresenceLastSeenCache(): void {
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

export function resolveStartupFriendPresence(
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

export function sendPresencePongIfNeeded(
  targetId: string,
  targetPubkey: string | undefined,
  get: StoreGet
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

export function runPresenceStalenessSweep(get: StoreGet, set: StoreSet): void {
  const st = get();
  const now = Date.now();

  // В защитном окне после возврата из трея/сна/разрыва сети ждём свежих `presence_pong`
  if (now < presenceResumeGraceUntil) {
    return;
  }

  // Если локальные Nostr-релеи сейчас недоступны — не сбрасываем друзей в офлайн
  // из-за собственного кратковременного разрыва сети (до истечения PRESENCE_STALE_MS).
  if (nostrSignaling.getConnectedCount() === 0) {
    if (ownRelaysDisconnectedSince === null) {
      ownRelaysDisconnectedSince = now;
    }
    if (now - ownRelaysDisconnectedSince < PRESENCE_STALE_MS) {
      return;
    }
  } else {
    ownRelaysDisconnectedSince = null;
  }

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

    // Если открыт живой прямой P2P DataChannel с другом — друг точно в сети
    if (meshManager.isDmConnected(f.userId)) {
      friendLastHeartbeatAt.set(key, now);
      updatePresenceLastSeenCache(f.userId, now);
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

export function touchFriendHeartbeat(
  userId: string,
  get: StoreGet,
  set: StoreSet,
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
    if (
      existing.known &&
      existing.lastSeenAt !== null &&
      now - existing.lastSeenAt < PRESENCE_STALE_MS * 2
    ) {
      blackBox.logPresenceMismatch("live_traffic_while_marked_offline", {
        friendId: key,
        silentMs: now - existing.lastSeenAt,
        dmConnected: meshManager.isDmConnected(existing.userId),
      });
    }
    scheduleDmPrewarm(existing.userId, existing.nickname, get);
  }

  if (
    !shouldPromote &&
    existing.lastSeenAt !== null &&
    now - existing.lastSeenAt < 5_000
  ) {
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

export function upsertFriendLivePresence(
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
  get: StoreGet,
  set: StoreSet
): void {
  const existing = get().friends.find((f) => sameId(f.userId, peer.userId));
  if (!existing) return;

  const peerKey = normKey(peer.userId);
  const now = Date.now();
  if (peer.status === "offline") {
    friendLastHeartbeatAt.delete(peerKey);
    updatePresenceLastSeenCache(peer.userId, null);
    meshManager.closeDmPeersForUser(peer.userId);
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

export function handleIncomingProfileMetadata(
  meta: IncomingProfileMetadata,
  get: StoreGet,
  set: StoreSet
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

export function handleIncomingStatusBeacon(
  beacon: IncomingStatusBeacon,
  get: StoreGet,
  set: StoreSet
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

export function handleSelfContactsRestore(
  backup: IncomingSelfContactsBackup,
  get: StoreGet,
  set: StoreSet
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
      nickname:
        contact.nickname || (contact.userId.split("#")[0] ?? contact.userId),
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

export function startPresenceSweepTimer(get: StoreGet, set: StoreSet): void {
  if (presenceSweepTimer !== null) {
    window.clearInterval(presenceSweepTimer);
  }
  presenceSweepTimer = window.setInterval(() => {
    runPresenceStalenessSweep(get, set);
  }, PRESENCE_SWEEP_INTERVAL_MS);
}

export function clearFriendHeartbeatsOnly(): void {
  friendLastHeartbeatAt.clear();
}

export function clearPresenceRuntimeOnLogout(): void {
  friendLastHeartbeatAt.clear();
  lastPresencePongSentAt.clear();
}

export const createFriendsPresenceSlice: AppSliceCreator<
  FriendsPresenceSlice
> = (set, get) => ({
  friends: initialFriends,
  connectionState: "disconnected",
  relays: initialNetwork.relays.map((url) => ({
    url,
    status: "disconnected",
    latencyMs: null,
  })),
  profileModalFriendId: null,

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
    const nextFriends = get().friends.filter(
      (f) => !sameId(f.userId, targetId)
    );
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

  refreshFriendsPresence: () => {
    nostrSignaling.broadcastPresencePing();
    nostrSignaling.probeAllFriends();
  },
});
