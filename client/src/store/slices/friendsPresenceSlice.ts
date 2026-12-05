import { blackBox } from "../../features/diagnostics/blackBox";
import {
  deriveRelationState,
  extractLatestPeerSnapshot,
  isValidHexPubkey,
  parseFriendSearchInput,
  sanitizePersistedEdgesMap,
  sanitizePersistedQueuedActions,
  shouldReplaceEdge,
  type FriendActionEdge,
  type FriendActionPayload,
  type FriendPeerSnapshot,
  type FriendRelationAction,
  type FriendRequestEntry,
  type PeerRelationEdges,
  type QueuedFriendAction,
  type ResolvedUserProfile,
} from "../../features/friends/friendProtocol";
import { nostrSignaling } from "../../services/nostrSignaling";
import { showSystemNotification } from "../../services/tauriBridge";
import type { FriendEntry, FriendRuntimePresence } from "../../types/app";
import type {
  IncomingProfileMetadata,
  IncomingSelfContactsBackup,
  IncomingStatusBeacon,
} from "../../types/signaling";
import {
  startBackgroundInterval,
  type BackgroundTicker,
} from "../../utils/backgroundTimer";
import { soundFX } from "../../utils/sounds";
import { meshManager } from "../../webrtc/meshManager";
import { scheduleDmPrewarm } from "./chatHistorySlice";
import {
  getFriendPresence,
  initialNetwork,
  isPlainObject,
  normKey,
  readStorage,
  readStorageArray,
  resolvePublishedPresence,
  sameId,
  STORAGE_KEYS,
  writeStorage,
} from "./storeShared";
import type {
  AppSliceCreator,
  FriendSearchOutcome,
  FriendsPresenceSlice,
  SendFriendRequestResult,
  StoreGet,
  StoreSet,
} from "./types";

const PRESENCE_STALE_MS = 110_000;
const OPTIMISTIC_ONLINE_WINDOW_MS = 90_000;
const PRESENCE_PONG_DEDUP_MS = 1_500;
const PRESENCE_SWEEP_INTERVAL_MS = 5_000;
const DEFAULT_RESUME_GRACE_MS = 15_000;
const PRESENCE_MISMATCH_STARTUP_GRACE_MS = 5_000;

let presenceSessionStartedAt = Date.now();
let presenceResumeGraceUntil = 0;
let ownRelaysDisconnectedSince: number | null = null;
const notifiedFriendActionIds = new Set<string>();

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
let presenceSweepTicker: BackgroundTicker | null = null;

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

export function buildDerivedFriendRequests(
  friendEdges: Record<string, PeerRelationEdges>,
  friends: FriendEntry[],
  pendingActions: QueuedFriendAction[]
): {
  incoming: FriendRequestEntry[];
  outgoing: FriendRequestEntry[];
} {
  const incoming: FriendRequestEntry[] = [];
  const outgoing: FriendRequestEntry[] = [];
  const friendPubkeys = new Set(
    friends
      .map((f) => f.nostrPubkey?.toLowerCase() ?? "")
      .filter((pk) => pk.length === 64)
  );
  const queuedPubkeys = new Set(
    pendingActions.map((q) => q.peerPubkey.toLowerCase())
  );

  for (const [peerPk, edges] of Object.entries(friendEdges)) {
    const normPk = peerPk.toLowerCase();
    const state = deriveRelationState(edges, friendPubkeys.has(normPk));
    if (state === "incoming_pending" && edges.peerEdge) {
      const snap = extractLatestPeerSnapshot(edges) ?? edges.peerEdge.peer;
      incoming.push({
        peerPubkey: normPk,
        userId: snap.userId,
        nickname: snap.nickname,
        avatarColor: snap.avatarColor,
        avatarUrl: snap.avatarUrl,
        about: snap.about,
        direction: "incoming",
        status: "pending",
        actionId: edges.peerEdge.actionId,
        lamport: edges.peerEdge.lamport,
        ts: edges.peerEdge.ts,
      });
    } else if (state === "outgoing_pending" && edges.myEdge) {
      const snap = extractLatestPeerSnapshot(edges) ?? edges.myEdge.peer;
      outgoing.push({
        peerPubkey: normPk,
        userId: snap.userId,
        nickname: snap.nickname,
        avatarColor: snap.avatarColor,
        avatarUrl: snap.avatarUrl,
        about: snap.about,
        direction: "outgoing",
        status: "pending",
        actionId: edges.myEdge.actionId,
        lamport: edges.myEdge.lamport,
        ts: edges.myEdge.ts,
        queuedOffline: queuedPubkeys.has(normPk),
      });
    }
  }

  incoming.sort((a, b) => b.ts - a.ts);
  outgoing.sort((a, b) => b.ts - a.ts);
  return { incoming, outgoing };
}

export function mergeFriendEdgesMaps(
  base: Record<string, PeerRelationEdges>,
  incoming: Record<string, PeerRelationEdges>
): Record<string, PeerRelationEdges> {
  const merged: Record<string, PeerRelationEdges> = { ...base };
  for (const [pk, entry] of Object.entries(incoming)) {
    const normPk = pk.toLowerCase();
    const cur = merged[normPk];
    if (!cur) {
      merged[normPk] = entry;
      continue;
    }
    const nextMy =
      entry.myEdge && shouldReplaceEdge(cur.myEdge, entry.myEdge)
        ? entry.myEdge
        : cur.myEdge;
    const nextPeer =
      entry.peerEdge && shouldReplaceEdge(cur.peerEdge, entry.peerEdge)
        ? entry.peerEdge
        : cur.peerEdge;
    merged[normPk] = {
      peerPubkey: normPk,
      myEdge: nextMy,
      peerEdge: nextPeer,
    };
  }
  return merged;
}

const rawInitialFriends = readStorageArray<unknown>(
  STORAGE_KEYS.friends,
  readStorageArray<unknown>(STORAGE_KEYS.legacyFriends, [])
);
const initialFriendRuntimePresence: Record<string, FriendRuntimePresence> = {};
const initialFriends: FriendEntry[] = rawInitialFriends
  .filter(
    (item): item is Partial<FriendEntry> & { userId: string } =>
      isPlainObject(item) &&
      typeof item.userId === "string" &&
      item.userId.trim().length > 0
  )
  .map((f) => {
    const uid = f.userId.trim();
    const startupPresence = resolveStartupFriendPresence(
      uid,
      typeof f.lastSeenAt === "number" ? f.lastSeenAt : null
    );
    initialFriendRuntimePresence[normKey(uid)] = {
      status: startupPresence.status,
      lastSeenAt: startupPresence.lastSeenAt,
      roomId: null,
      currentGame: null,
    };
    return {
      userId: uid,
      nickname:
        typeof f.nickname === "string" && f.nickname.trim()
          ? f.nickname.trim()
          : uid.split("#")[0] || uid,
      avatarColor:
        typeof f.avatarColor === "string" && f.avatarColor.trim()
          ? f.avatarColor
          : "#3b82f6",
      avatarUrl: typeof f.avatarUrl === "string" ? f.avatarUrl : undefined,
      about: typeof f.about === "string" ? f.about : undefined,
      nostrPubkey:
        typeof f.nostrPubkey === "string" ? f.nostrPubkey : undefined,
      known: Boolean(f.known),
      status: "offline",
      lastSeenAt: startupPresence.lastSeenAt,
      roomId: null,
      currentGame: null,
      volume:
        typeof f.volume === "number" && Number.isFinite(f.volume)
          ? Math.max(0, Math.min(200, Math.round(f.volume)))
          : 100,
    };
  });

const initialFriendEdges: Record<string, PeerRelationEdges> =
  sanitizePersistedEdgesMap(readStorage<unknown>(STORAGE_KEYS.friendEdges, {}));

for (const edges of Object.values(initialFriendEdges)) {
  if (edges.peerEdge?.actionId) {
    notifiedFriendActionIds.add(edges.peerEdge.actionId);
  }
  if (edges.myEdge?.actionId) {
    notifiedFriendActionIds.add(edges.myEdge.actionId);
  }
}

const initialPendingFriendActions: QueuedFriendAction[] =
  sanitizePersistedQueuedActions(
    readStorage<unknown>(STORAGE_KEYS.pendingFriendActions, [])
  );

const initialDerivedRequests = buildDerivedFriendRequests(
  initialFriendEdges,
  initialFriends,
  initialPendingFriendActions
);

function createFriendEntryFromSnapshot(
  peer: FriendPeerSnapshot,
  existing?: FriendEntry
): FriendEntry {
  const startupPresence = resolveStartupFriendPresence(
    peer.userId,
    existing?.lastSeenAt ?? null
  );
  return {
    userId: peer.userId,
    nickname: peer.nickname || (peer.userId.split("#")[0] ?? peer.userId),
    avatarColor: peer.avatarColor || existing?.avatarColor || "#3b82f6",
    avatarUrl: peer.avatarUrl ?? existing?.avatarUrl,
    about: peer.about !== undefined ? peer.about : existing?.about,
    currentGame: existing?.currentGame ?? null,
    nostrPubkey: peer.nostrPubkey.toLowerCase(),
    status: existing ? existing.status : startupPresence.status,
    roomId: existing?.roomId ?? null,
    known: true,
    lastSeenAt: existing?.lastSeenAt ?? startupPresence.lastSeenAt,
    volume: existing?.volume ?? 100,
  };
}

function findFriendByPubkeyOrId(
  friends: FriendEntry[],
  peerPubkey: string,
  userId?: string
): FriendEntry | undefined {
  const normPk = peerPubkey.toLowerCase();
  return friends.find(
    (f) =>
      (f.nostrPubkey && f.nostrPubkey.toLowerCase() === normPk) ||
      (userId ? sameId(f.userId, userId) : false)
  );
}

function persistFriendState(
  friends: FriendEntry[],
  friendEdges: Record<string, PeerRelationEdges>,
  pendingFriendActions: QueuedFriendAction[]
): void {
  writeStorage(STORAGE_KEYS.friends, friends);
  writeStorage(STORAGE_KEYS.friendEdges, friendEdges);
  writeStorage(STORAGE_KEYS.pendingFriendActions, pendingFriendActions);
}

function createActionId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // Fallback ниже
  }
  return `fr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function dispatchLocalFriendAction(params: {
  action: FriendRelationAction;
  target: FriendPeerSnapshot;
  get: StoreGet;
  set: StoreSet;
}): { ok: boolean; offlineQueued: boolean; payload: FriendActionPayload | null } {
  const { action, target, get, set } = params;
  const st = get();
  const profile = st.profile;
  if (!profile) {
    return { ok: false, offlineQueued: false, payload: null };
  }

  const peerPk = target.nostrPubkey.trim().toLowerCase();
  const myPk = profile.nostrPubkey.toLowerCase();
  if (!isValidHexPubkey(peerPk) || peerPk === myPk) {
    return { ok: false, offlineQueued: false, payload: null };
  }

  const prevEdges = st.friendEdges[peerPk] ?? {
    peerPubkey: peerPk,
    myEdge: null,
    peerEdge: null,
  };
  const nextLamport =
    Math.max(prevEdges.myEdge?.lamport ?? 0, prevEdges.peerEdge?.lamport ?? 0) + 1;
  const seenPeerLamport = prevEdges.peerEdge?.lamport ?? 0;
  const nowMs = Math.max(
    Date.now(),
    (prevEdges.myEdge?.ts ?? 0) + 1,
    (prevEdges.peerEdge?.ts ?? 0) + 1
  );
  const actionId = createActionId();
  notifiedFriendActionIds.add(actionId);

  const cleanTarget: FriendPeerSnapshot = {
    userId: target.userId.trim(),
    nickname:
      target.nickname?.trim() || (target.userId.split("#")[0] ?? target.userId),
    avatarColor: target.avatarColor || "#3b82f6",
    avatarUrl: target.avatarUrl,
    about: target.about,
    nostrPubkey: peerPk,
  };

  const payload: FriendActionPayload = {
    v: 1,
    action,
    actionId,
    lamport: nextLamport,
    seenPeerLamport,
    ts: nowMs,
    from: {
      userId: profile.userId,
      nickname: profile.nickname,
      avatarColor: profile.avatarColor,
      avatarUrl: profile.avatarUrl,
      about: profile.about,
      nostrPubkey: myPk,
    },
    to: cleanTarget,
  };

  const myEdge: FriendActionEdge = {
    action,
    actionId,
    lamport: nextLamport,
    seenPeerLamport,
    ts: nowMs,
    createdAtSec: Math.floor(nowMs / 1000),
    authorPubkey: myPk,
    peerPubkey: peerPk,
    peer: cleanTarget,
  };

  const nextEdgesMap: Record<string, PeerRelationEdges> = {
    ...st.friendEdges,
    [peerPk]: {
      peerPubkey: peerPk,
      myEdge,
      peerEdge: prevEdges.peerEdge,
    },
  };

  let nextFriends = st.friends;
  let friendsChanged = false;
  let clearChatForUserId: string | null = null;

  if (action === "accept") {
    const existing = findFriendByPubkeyOrId(
      st.friends,
      peerPk,
      cleanTarget.userId
    );
    const entry = createFriendEntryFromSnapshot(cleanTarget, existing);
    if (existing) {
      nextFriends = st.friends.map((f) =>
        f === existing ? entry : f
      );
    } else {
      nextFriends = [...st.friends, entry];
    }
    friendsChanged = true;
  } else if (action === "unfriend") {
    const existing = findFriendByPubkeyOrId(
      st.friends,
      peerPk,
      cleanTarget.userId
    );
    if (existing) {
      clearChatForUserId = existing.userId;
      friendLastHeartbeatAt.delete(normKey(existing.userId));
      updatePresenceLastSeenCache(existing.userId, null);
      meshManager.closeDmPeersForUser(existing.userId);
      nextFriends = st.friends.filter((f) => f !== existing);
      friendsChanged = true;
    }
  }

  const sentNow = nostrSignaling.publishFriendAction(payload);
  let nextPending = st.pendingFriendActions.filter(
    (q) => q.peerPubkey.toLowerCase() !== peerPk
  );
  if (!sentNow) {
    nextPending = [
      ...nextPending,
      {
        peerPubkey: peerPk,
        action,
        actionId,
        lamport: nextLamport,
        seenPeerLamport,
        ts: nowMs,
        target: cleanTarget,
      },
    ];
  }

  const derived = buildDerivedFriendRequests(
    nextEdgesMap,
    nextFriends,
    nextPending
  );

  persistFriendState(nextFriends, nextEdgesMap, nextPending);

  set((prev) => {
    let nextRuntimePresence = prev.friendRuntimePresence;
    if (clearChatForUserId) {
      const k = normKey(clearChatForUserId);
      if (k in nextRuntimePresence) {
        nextRuntimePresence = { ...nextRuntimePresence };
        delete nextRuntimePresence[k];
      }
    }
    return {
      friends: nextFriends,
      friendRuntimePresence: nextRuntimePresence,
      friendEdges: nextEdgesMap,
      incomingFriendRequests: derived.incoming,
      outgoingFriendRequests: derived.outgoing,
      pendingFriendActions: nextPending,
      ...(clearChatForUserId &&
      sameId(prev.activeChatChannel, clearChatForUserId)
        ? { activeChatChannel: "call" }
        : {}),
      ...(clearChatForUserId &&
      prev.profileModalFriendId &&
      sameId(prev.profileModalFriendId, clearChatForUserId)
        ? { profileModalFriendId: null }
        : {}),
    };
  });

  if (friendsChanged) {
    nostrSignaling.syncFriends(nextFriends, action === "accept");
    nostrSignaling.publishContactsList(nextFriends);
  }

  blackBox.logFriends(
    sentNow ? "INFO" : "WARN",
    `Friend action "${action}" -> ${cleanTarget.userId} (lamport=${nextLamport}, delivery=${sentNow ? "sent" : "queued_offline"})`
  );

  return { ok: true, offlineQueued: !sentNow, payload };
}

export function handleIncomingFriendRelationEdge(
  edge: FriendActionEdge,
  meta: { isEphemeral: boolean },
  get: StoreGet,
  set: StoreSet
): void {
  const st = get();
  const profile = st.profile;
  if (!profile) return;

  const myPk = profile.nostrPubkey.toLowerCase();
  const peerPk = edge.peerPubkey.toLowerCase();
  if (!isValidHexPubkey(peerPk) || peerPk === myPk) return;

  const isMine = edge.authorPubkey.toLowerCase() === myPk;
  const prevEdges = st.friendEdges[peerPk] ?? {
    peerPubkey: peerPk,
    myEdge: null,
    peerEdge: null,
  };

  if (isMine) {
    if (!shouldReplaceEdge(prevEdges.myEdge, edge)) return;
  } else {
    if (!shouldReplaceEdge(prevEdges.peerEdge, edge)) return;
    blackBox.logFriends(
      "INFO",
      `Incoming friend action "${edge.action}" from ${edge.peer.userId} (lamport=${edge.lamport})`
    );
  }

  const existingFriend = findFriendByPubkeyOrId(
    st.friends,
    peerPk,
    edge.peer.userId
  );
  const prevState = deriveRelationState(prevEdges, Boolean(existingFriend));

  const nextPeerEdges: PeerRelationEdges = {
    peerPubkey: peerPk,
    myEdge: isMine ? edge : prevEdges.myEdge,
    peerEdge: isMine ? prevEdges.peerEdge : edge,
  };
  const nextEdgesMap: Record<string, PeerRelationEdges> = {
    ...st.friendEdges,
    [peerPk]: nextPeerEdges,
  };

  // Если пришло более свежее подтверждённое ребро с другого нашего устройства, убираем устаревший элемент очереди
  const nextPending = isMine
    ? st.pendingFriendActions.filter((q) => {
        if (q.peerPubkey.toLowerCase() !== peerPk) return true;
        return q.lamport > edge.lamport;
      })
    : st.pendingFriendActions;

  const nextState = deriveRelationState(nextPeerEdges, Boolean(existingFriend));
  const peerSnap = extractLatestPeerSnapshot(nextPeerEdges) ?? edge.peer;

  let nextFriends = st.friends;
  let friendsChanged = false;
  let probeNewFriend = false;
  let clearChatForUserId: string | null = null;

  if (nextState === "friends") {
    const updatedEntry = createFriendEntryFromSnapshot(peerSnap, existingFriend);
    if (!existingFriend) {
      nextFriends = [...st.friends, updatedEntry];
      friendsChanged = true;
      probeNewFriend = true;
    } else if (
      existingFriend.userId !== updatedEntry.userId ||
      existingFriend.nickname !== updatedEntry.nickname ||
      existingFriend.nostrPubkey !== updatedEntry.nostrPubkey ||
      (updatedEntry.avatarUrl && !existingFriend.avatarUrl)
    ) {
      nextFriends = st.friends.map((f) =>
        f === existingFriend ? updatedEntry : f
      );
      friendsChanged = true;
    }
  } else if (
    existingFriend &&
    nextState === "none" &&
    edge.action === "unfriend"
  ) {
    clearChatForUserId = existingFriend.userId;
    friendLastHeartbeatAt.delete(normKey(existingFriend.userId));
    updatePresenceLastSeenCache(existingFriend.userId, null);
    meshManager.closeDmPeersForUser(existingFriend.userId);
    nextFriends = st.friends.filter((f) => f !== existingFriend);
    friendsChanged = true;
  }

  const derived = buildDerivedFriendRequests(
    nextEdgesMap,
    nextFriends,
    nextPending
  );

  persistFriendState(nextFriends, nextEdgesMap, nextPending);

  set((prev) => {
    let nextRuntimePresence = prev.friendRuntimePresence;
    if (clearChatForUserId) {
      const k = normKey(clearChatForUserId);
      if (k in nextRuntimePresence) {
        nextRuntimePresence = { ...nextRuntimePresence };
        delete nextRuntimePresence[k];
      }
    }
    return {
      friends: nextFriends,
      friendRuntimePresence: nextRuntimePresence,
      friendEdges: nextEdgesMap,
      incomingFriendRequests: derived.incoming,
      outgoingFriendRequests: derived.outgoing,
      pendingFriendActions: nextPending,
      ...(clearChatForUserId &&
      sameId(prev.activeChatChannel, clearChatForUserId)
        ? { activeChatChannel: "call" }
        : {}),
      ...(clearChatForUserId &&
      prev.profileModalFriendId &&
      sameId(prev.profileModalFriendId, clearChatForUserId)
        ? { profileModalFriendId: null }
        : {}),
    };
  });

  if (friendsChanged) {
    nostrSignaling.syncFriends(nextFriends, probeNewFriend);
    nostrSignaling.publishContactsList(nextFriends);
  }

  // Реактивные уведомления (без дублей при перезапуске/реконнекте)
  const isFreshAction = !notifiedFriendActionIds.has(edge.actionId);
  if (isFreshAction) {
    notifiedFriendActionIds.add(edge.actionId);
  }

  const isRecentOrLive = meta.isEphemeral || Date.now() - edge.ts < 90_000;
  if (!isMine && isFreshAction && isRecentOrLive) {
    if (nextState === "incoming_pending" && prevState !== "incoming_pending") {
      if (st.selfStatus !== "dnd") {
        soundFX.playMessageReceived();
      }
      st.pushToast(
        `Новая заявка в друзья от ${peerSnap.nickname} (${peerSnap.userId})`,
        "info"
      );
      if (st.mainWindowObscured) {
        void showSystemNotification({
          title: `Заявка в друзья · ${peerSnap.nickname}`,
          body: `${peerSnap.userId} хочет добавить вас в друзья`,
          channelKey: "call",
          silent: st.selfStatus === "dnd" || st.audioSettings.uiSoundsMuted,
        });
      }
    } else if (nextState === "friends" && prevState !== "friends") {
      if (st.selfStatus !== "dnd") {
        soundFX.playFriendOnline();
      }
      if (edge.action === "request" && prevState === "outgoing_pending") {
        st.pushToast(
          `Встречная заявка! ${peerSnap.nickname} теперь у вас в друзьях`,
          "success"
        );
      } else {
        st.pushToast(
          `${peerSnap.nickname} принял(а) заявку в друзья`,
          "success"
        );
      }
    } else if (
      prevState === "outgoing_pending" &&
      nextState === "none" &&
      edge.action === "reject"
    ) {
      st.pushToast(
        `${peerSnap.nickname} отклонил(а) заявку в друзья`,
        "info"
      );
    } else if (
      prevState === "friends" &&
      nextState === "none" &&
      edge.action === "unfriend"
    ) {
      st.pushToast(`${peerSnap.nickname} удалил(а) вас из друзей`, "info");
    }
  }
}

export function flushPendingFriendActions(
  get: StoreGet,
  set: StoreSet
): void {
  const st = get();
  const profile = st.profile;
  if (!profile || st.pendingFriendActions.length === 0) return;
  if (nostrSignaling.getConnectedCount() === 0) return;

  const myPk = profile.nostrPubkey.toLowerCase();
  const remaining: QueuedFriendAction[] = [];
  let flushedCount = 0;

  for (const item of st.pendingFriendActions) {
    const payload: FriendActionPayload = {
      v: 1,
      action: item.action,
      actionId: item.actionId,
      lamport: item.lamport,
      seenPeerLamport: item.seenPeerLamport,
      ts: item.ts,
      from: {
        userId: profile.userId,
        nickname: profile.nickname,
        avatarColor: profile.avatarColor,
        avatarUrl: profile.avatarUrl,
        about: profile.about,
        nostrPubkey: myPk,
      },
      to: item.target,
    };

    const sent = nostrSignaling.publishFriendAction(payload);
    if (sent) {
      flushedCount += 1;
    } else {
      remaining.push(item);
    }
  }

  if (flushedCount > 0) {
    const derived = buildDerivedFriendRequests(
      st.friendEdges,
      st.friends,
      remaining
    );
    writeStorage(STORAGE_KEYS.pendingFriendActions, remaining);
    set({
      pendingFriendActions: remaining,
      incomingFriendRequests: derived.incoming,
      outgoingFriendRequests: derived.outgoing,
    });
    nostrSignaling.publishContactsList(get().friends);
    blackBox.addBreadcrumb(`friends: flushed ${flushedCount} offline actions`);
  }
}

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
  const publishedRoomId =
    st.selfStatus === "invisible" ? null : st.activeRoomId;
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
      roomId: publishedRoomId,
      ...(publishedRoomId
        ? {
            roomParticipantCount: Math.max(1, st.participants.length),
            roomParticipantIds: st.participants
              .map((p) => p.userId)
              .slice(0, 6),
          }
        : {}),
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
  let nextPresence: Record<string, FriendRuntimePresence> | null = null;

  for (const f of st.friends) {
    const key = normKey(f.userId);
    const cur = getFriendPresence(st.friendRuntimePresence, f);
    if (cur.status === "offline") continue;

    // Собеседник в нашем текущем активном звонке считается онлайн только при живом WebRTC-канале,
    // чтобы при обрыве сети или падении процесса его статус не зависал навсегда.
    if (
      st.activeRoomId &&
      st.participants.some((p) => normKey(p.userId) === key) &&
      meshManager.isCallPeerConnected(key)
    ) {
      friendLastHeartbeatAt.set(key, now);
      continue;
    }

    // Если открыт живой прямой P2P DataChannel с другом — друг точно в сети
    if (meshManager.isDmConnected(key)) {
      friendLastHeartbeatAt.set(key, now);
      updatePresenceLastSeenCache(key, now);
      continue;
    }

    const lastBeat = friendLastHeartbeatAt.get(key) ?? cur.lastSeenAt;
    if (lastBeat === null || now - lastBeat > PRESENCE_STALE_MS) {
      changed = true;
      friendLastHeartbeatAt.delete(key);
      if (!nextPresence) {
        nextPresence = { ...st.friendRuntimePresence };
      }
      nextPresence[key] = {
        status: "offline",
        lastSeenAt: cur.lastSeenAt,
        roomId: null,
        roomParticipantCount: undefined,
        roomParticipantIds: undefined,
        currentGame: null,
      };
    }
  }

  if (changed && nextPresence) {
    // Audit 2.6: обновляем только эфемерную карту присутствия — config.json на диск не пишется
    set({ friendRuntimePresence: nextPresence });
  }
}

export function touchFriendHeartbeat(
  userId: string,
  get: StoreGet,
  set: StoreSet,
  options?: { promoteIfOffline?: boolean; roomId?: string | null }
): void {
  const key = normKey(userId);
  if (!key) return;
  const now = Date.now();
  friendLastHeartbeatAt.set(key, now);
  updatePresenceLastSeenCache(key, now);

  const st = get();
  const existing = st.friends.find((f) => normKey(f.userId) === key);
  if (!existing) return;

  const existingKey = normKey(existing.userId);
  if (existingKey !== key) {
    friendLastHeartbeatAt.set(existingKey, now);
    updatePresenceLastSeenCache(existingKey, now);
  }

  const curPresence = getFriendPresence(st.friendRuntimePresence, existing);
  const shouldPromote =
    Boolean(options?.promoteIfOffline) && curPresence.status === "offline";
  const nextStatus = shouldPromote
    ? options?.roomId
      ? ("in_call" as const)
      : ("online" as const)
    : curPresence.status;

  if (shouldPromote) {
    const withinStartupGrace =
      now - presenceSessionStartedAt < PRESENCE_MISMATCH_STARTUP_GRACE_MS;
    if (
      !withinStartupGrace &&
      existing.known &&
      curPresence.lastSeenAt !== null &&
      now - curPresence.lastSeenAt < PRESENCE_STALE_MS * 2
    ) {
      blackBox.logPresenceMismatch("live_traffic_while_marked_offline", {
        friendId: key,
        silentMs: now - curPresence.lastSeenAt,
        dmConnected: meshManager.isDmConnected(key),
      });
    }
    scheduleDmPrewarm(existing.userId, existing.nickname, get);
  }

  const nextRoomId =
    options?.roomId !== undefined ? options.roomId : curPresence.roomId;
  const roomIdChanged = nextRoomId !== curPresence.roomId;

  if (
    !shouldPromote &&
    !roomIdChanged &&
    curPresence.lastSeenAt !== null &&
    now - curPresence.lastSeenAt < 5_000
  ) {
    return;
  }

  const resolvedStatus =
    options?.roomId === null && curPresence.status === "in_call"
      ? ("online" as const)
      : options?.roomId
        ? ("in_call" as const)
        : nextStatus;

  set((prev) => ({
    friendRuntimePresence: {
      ...prev.friendRuntimePresence,
      [existingKey]: {
        status: resolvedStatus,
        roomId: nextRoomId,
        roomParticipantCount:
          nextRoomId === null ? undefined : curPresence.roomParticipantCount,
        roomParticipantIds:
          nextRoomId === null ? undefined : curPresence.roomParticipantIds,
        currentGame: curPresence.currentGame ?? null,
        lastSeenAt: now,
      },
    },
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
    roomParticipantCount?: number;
    roomParticipantIds?: string[];
  },
  get: StoreGet,
  set: StoreSet
): void {
  const st = get();
  const existing = st.friends.find((f) => sameId(f.userId, peer.userId));
  if (!existing) return;

  // INVARIANT: Key Pinning (TOFU) — never overwrite a pinned friend's nostrPubkey or accept presence from a mismatched pubkey (Audit 10.4).
  if (
    existing.nostrPubkey &&
    isValidHexPubkey(existing.nostrPubkey) &&
    peer.nostrPubkey &&
    isValidHexPubkey(peer.nostrPubkey) &&
    existing.nostrPubkey.toLowerCase() !== peer.nostrPubkey.toLowerCase()
  ) {
    blackBox.logNostr(
      "WARN",
      `KEY_PIN_MISMATCH rejected presence update for ${existing.userId}`
    );
    return;
  }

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

  const curPresence = getFriendPresence(st.friendRuntimePresence, existing);
  const wasOffline = curPresence.status === "offline";
  const nowOnline = peer.status === "online";

  if (wasOffline && nowOnline) {
    if (st.selfStatus !== "dnd") {
      soundFX.playFriendOnline();
    }
    st.pushToast(`${peer.nickname} в сети`, "info");
  }

  if (peer.status !== "offline") {
    scheduleDmPrewarm(peer.userId, peer.nickname, get);
  }

  const nextRoomId = peer.status === "offline" ? null : peer.roomId;
  const nextCurrentGame =
    peer.status === "offline"
      ? null
      : peer.currentGame !== undefined
        ? peer.currentGame
        : (curPresence.currentGame ?? null);
  const nextRoomCount =
    peer.status === "offline" || !peer.roomId
      ? undefined
      : typeof peer.roomParticipantCount === "number" &&
          Number.isFinite(peer.roomParticipantCount)
        ? Math.max(1, Math.min(6, Math.floor(peer.roomParticipantCount)))
        : curPresence.roomId === peer.roomId
          ? (curPresence.roomParticipantCount ?? 1)
          : 1;
  const nextRoomIds =
    peer.status === "offline" || !peer.roomId
      ? undefined
      : Array.isArray(peer.roomParticipantIds) &&
          peer.roomParticipantIds.length > 0
        ? peer.roomParticipantIds.slice(0, 6)
        : curPresence.roomId === peer.roomId
          ? curPresence.roomParticipantIds
          : [peer.userId];
  const nextLastSeenAt =
    peer.status === "offline" ? curPresence.lastSeenAt : now;

  const sameRoomIds =
    curPresence.roomParticipantIds === nextRoomIds ||
    (Array.isArray(curPresence.roomParticipantIds) &&
      Array.isArray(nextRoomIds) &&
      curPresence.roomParticipantIds.length === nextRoomIds.length &&
      curPresence.roomParticipantIds.every((id, idx) => id === nextRoomIds[idx]));

  const presenceVisualChanged =
    curPresence.status !== peer.status ||
    curPresence.roomId !== nextRoomId ||
    (curPresence.currentGame ?? null) !== (nextCurrentGame ?? null) ||
    curPresence.roomParticipantCount !== nextRoomCount ||
    !sameRoomIds;
  const shouldUpdatePresence =
    presenceVisualChanged ||
    !st.friendRuntimePresence[peerKey] ||
    (nextLastSeenAt !== null &&
      (curPresence.lastSeenAt === null ||
        nextLastSeenAt - curPresence.lastSeenAt >= 5_000));

  const nextAvatarUrl = peer.avatarCleared
    ? undefined
    : (peer.avatarUrl ?? existing.avatarUrl);
  const nextAbout = peer.about !== undefined ? peer.about : existing.about;
  const nextPubkey =
    existing.nostrPubkey && isValidHexPubkey(existing.nostrPubkey)
      ? existing.nostrPubkey
      : (peer.nostrPubkey ?? existing.nostrPubkey);

  // Audit 2.6: меняем массив `friends` (и пишем в localStorage/config.json) ТОЛЬКО при изменении
  // постоянных полей профиля, а не при каждом heartbeat/presence-событии.
  const profileChanged =
    existing.userId !== peer.userId ||
    existing.nickname !== peer.nickname ||
    existing.avatarColor !== peer.avatarColor ||
    existing.avatarUrl !== nextAvatarUrl ||
    existing.about !== nextAbout ||
    existing.nostrPubkey !== nextPubkey ||
    !existing.known;

  let nextFriends: FriendEntry[] | null = null;
  if (profileChanged) {
    nextFriends = st.friends.map((f) =>
      sameId(f.userId, peer.userId)
        ? {
            ...f,
            userId: peer.userId, // Канонический регистр ID друга
            nickname: peer.nickname,
            avatarColor: peer.avatarColor,
            avatarUrl: nextAvatarUrl,
            about: nextAbout,
            nostrPubkey: nextPubkey,
            known: true,
          }
        : f
    );
    writeStorage(STORAGE_KEYS.friends, nextFriends);
  }

  const participantNeedsUpdate = st.participants.some((p) => {
    if (!sameId(p.userId, peer.userId)) return false;
    const pAvatar = peer.avatarCleared
      ? undefined
      : (peer.avatarUrl ?? p.avatarUrl);
    return (
      p.nickname !== peer.nickname ||
      p.avatarColor !== peer.avatarColor ||
      p.avatarUrl !== pAvatar
    );
  });

  if (!shouldUpdatePresence && !profileChanged && !participantNeedsUpdate) {
    return;
  }

  set((prev) => ({
    ...(nextFriends ? { friends: nextFriends } : {}),
    ...(shouldUpdatePresence
      ? {
          friendRuntimePresence: {
            ...prev.friendRuntimePresence,
            [peerKey]: {
              status: peer.status,
              currentGame: nextCurrentGame,
              roomId: nextRoomId,
              roomParticipantCount: nextRoomCount,
              roomParticipantIds: nextRoomIds,
              lastSeenAt: nextLastSeenAt,
            },
          },
        }
      : {}),
    ...(participantNeedsUpdate
      ? {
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
        }
      : {}),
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
      roomParticipantCount: beacon.roomParticipantCount,
      roomParticipantIds: beacon.roomParticipantIds,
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
  const st = get();
  const current = st.profile;
  if (!current || current.nostrPubkey !== backup.pubkey) return;

  const existing = st.friends;
  const merged = [...existing];
  let addedAny = false;

  for (const contact of backup.contacts) {
    if (sameId(contact.userId, current.userId)) continue;
    if (
      contact.nostrPubkey &&
      contact.nostrPubkey.toLowerCase() === current.nostrPubkey.toLowerCase()
    ) {
      continue;
    }
    if (merged.some((f) => sameId(f.userId, contact.userId))) continue;

    // Не воскрешаем удалённого друга, если по нему уже зафиксировано более новое действие unfriend
    if (isValidHexPubkey(contact.nostrPubkey)) {
      const pk = contact.nostrPubkey.toLowerCase();
      const edges = st.friendEdges[pk];
      if (edges && deriveRelationState(edges, true) === "none") {
        continue;
      }
    }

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
  presenceSessionStartedAt = Date.now();
  if (presenceSweepTicker !== null) {
    presenceSweepTicker.stop();
    presenceSweepTicker = null;
  }
  presenceSweepTicker = startBackgroundInterval(() => {
    runPresenceStalenessSweep(get, set);
  }, PRESENCE_SWEEP_INTERVAL_MS);
}

export function clearFriendHeartbeatsOnly(): void {
  friendLastHeartbeatAt.clear();
}

export function clearPresenceRuntimeOnLogout(): void {
  presenceSessionStartedAt = Date.now();
  if (presenceSweepTicker !== null) {
    presenceSweepTicker.stop();
    presenceSweepTicker = null;
  }
  friendLastHeartbeatAt.clear();
  lastPresencePongSentAt.clear();
  notifiedFriendActionIds.clear();
}

export const createFriendsPresenceSlice: AppSliceCreator<
  FriendsPresenceSlice
> = (set, get) => ({
  friends: initialFriends,
  friendRuntimePresence: initialFriendRuntimePresence,
  friendEdges: initialFriendEdges,
  incomingFriendRequests: initialDerivedRequests.incoming,
  outgoingFriendRequests: initialDerivedRequests.outgoing,
  pendingFriendActions: initialPendingFriendActions,
  friendActionInFlight: {},
  connectionState: "disconnected",
  relays: initialNetwork.relays.map((url) => ({
    url,
    status: "disconnected",
    latencyMs: null,
  })),
  profileModalFriendId: null,

  openFriendProfile: (userId) => set({ profileModalFriendId: userId }),

  searchUserForFriend: async (rawQuery): Promise<FriendSearchOutcome> => {
    const profile = get().profile;
    if (!profile) return { status: "not_found" };

    const parsed = parseFriendSearchInput(rawQuery);
    if (parsed.kind === "empty" || parsed.kind === "invalid") {
      return { status: "not_found" };
    }

    const myPk = profile.nostrPubkey.toLowerCase();
    if (
      (parsed.kind === "callsign" && sameId(parsed.normalized, profile.userId)) ||
      (parsed.kind === "pubkey" && parsed.pubkey === myPk)
    ) {
      return { status: "self" };
    }

    const lookup = await nostrSignaling.lookupUserProfile(rawQuery);
    blackBox.logFriends(
      lookup.status === "offline" ? "WARN" : "INFO",
      `Callsign search "${rawQuery.trim().slice(0, 48)}" -> status=${lookup.status}${
        lookup.status === "found" ? ` (${lookup.profile.userId})` : ""
      }`
    );

    if (lookup.status === "offline") {
      // В офлайне проверяем только уже подтверждённые локальные записи (без создания призраков)
      const st = get();
      const localFriend = st.friends.find((f) => {
        if (!isValidHexPubkey(f.nostrPubkey)) return false;
        return parsed.kind === "callsign"
          ? sameId(f.userId, parsed.normalized)
          : f.nostrPubkey.toLowerCase() === parsed.pubkey;
      });
      if (localFriend && isValidHexPubkey(localFriend.nostrPubkey)) {
        const pk = localFriend.nostrPubkey.toLowerCase();
        return {
          status: "found",
          profile: {
            userId: localFriend.userId,
            nickname: localFriend.nickname,
            avatarColor: localFriend.avatarColor,
            avatarUrl: localFriend.avatarUrl,
            about: localFriend.about,
            nostrPubkey: pk,
            source: "local",
          },
          relationState: "friends",
        };
      }
      for (const [pk, edges] of Object.entries(st.friendEdges)) {
        const snap = extractLatestPeerSnapshot(edges);
        if (!snap) continue;
        const matched =
          parsed.kind === "callsign"
            ? sameId(snap.userId, parsed.normalized)
            : pk.toLowerCase() === parsed.pubkey;
        if (matched) {
          return {
            status: "found",
            profile: { ...snap, source: "local" },
            relationState: deriveRelationState(edges, false),
          };
        }
      }
      return { status: "offline" };
    }

    if (lookup.status !== "found") {
      return { status: "not_found" };
    }

    const found = lookup.profile;
    const foundPk = found.nostrPubkey.toLowerCase();
    if (foundPk === myPk || sameId(found.userId, profile.userId)) {
      return { status: "self" };
    }

    const st = get();
    const isFriend = Boolean(findFriendByPubkeyOrId(st.friends, foundPk, found.userId));
    const relationState = deriveRelationState(st.friendEdges[foundPk], isFriend);

    return {
      status: "found",
      profile: found,
      relationState,
    };
  },

  sendFriendRequest: async (
    target: ResolvedUserProfile
  ): Promise<SendFriendRequestResult> => {
    const st = get();
    const profile = st.profile;
    if (!profile) {
      return { ok: false, outcome: "error" };
    }

    const peerPk = target.nostrPubkey.trim().toLowerCase();
    const myPk = profile.nostrPubkey.toLowerCase();
    if (!isValidHexPubkey(peerPk)) {
      get().pushToast("Такого пользователя не существует", "error");
      return { ok: false, outcome: "error" };
    }
    if (peerPk === myPk || sameId(target.userId, profile.userId)) {
      get().pushToast("Нельзя отправить заявку самому себе", "error");
      return { ok: false, outcome: "self" };
    }

    // Защита от двойного клика и дублей
    if (st.friendActionInFlight[peerPk]) {
      return { ok: false, outcome: "busy" };
    }

    const existingFriend = findFriendByPubkeyOrId(
      st.friends,
      peerPk,
      target.userId
    );
    const currentRelation = deriveRelationState(
      st.friendEdges[peerPk],
      Boolean(existingFriend)
    );

    if (currentRelation === "friends") {
      get().pushToast(`${target.userId} уже в списке друзей`, "info");
      nostrSignaling.probeFriend(target.userId);
      return { ok: false, outcome: "already_friends" };
    }
    if (currentRelation === "outgoing_pending") {
      get().pushToast("Запрос уже отправлен", "info");
      return { ok: false, outcome: "already_sent" };
    }

    set((prev) => ({
      friendActionInFlight: { ...prev.friendActionInFlight, [peerPk]: true },
    }));

    try {
      // Встречная заявка: если Б уже отправил заявку А, а А отправляет заявку Б — подтверждаем автоматически
      const isCounterRequest = currentRelation === "incoming_pending";
      const action: FriendRelationAction = isCounterRequest
        ? "accept"
        : "request";

      const result = dispatchLocalFriendAction({
        action,
        target: {
          userId: target.userId,
          nickname: target.nickname,
          avatarColor: target.avatarColor,
          avatarUrl: target.avatarUrl,
          about: target.about,
          nostrPubkey: peerPk,
        },
        get,
        set,
      });

      if (!result.ok) {
        return { ok: false, outcome: "error" };
      }

      if (isCounterRequest) {
        get().pushToast(
          result.offlineQueued
            ? `Встречная заявка принята офлайн — синхронизируется при подключении`
            : `Встречная заявка! ${target.nickname} теперь у вас в друзьях`,
          "success"
        );
        return {
          ok: true,
          outcome: "accepted_mutual",
          offlineQueued: result.offlineQueued,
        };
      }

      get().pushToast(
        result.offlineQueued
          ? "Нет сети — заявка сохранена и отправится при подключении"
          : `Заявка в друзья отправлена: ${target.nickname}`,
        result.offlineQueued ? "info" : "success"
      );
      return {
        ok: true,
        outcome: "sent",
        offlineQueued: result.offlineQueued,
      };
    } finally {
      set((prev) => {
        const next = { ...prev.friendActionInFlight };
        delete next[peerPk];
        return { friendActionInFlight: next };
      });
    }
  },

  acceptFriendRequest: async (rawPeerPubkey: string): Promise<boolean> => {
    const peerPk = rawPeerPubkey.trim().toLowerCase();
    const st = get();
    if (!isValidHexPubkey(peerPk) || st.friendActionInFlight[peerPk]) {
      return false;
    }

    const req = st.incomingFriendRequests.find(
      (r) => r.peerPubkey.toLowerCase() === peerPk
    );
    const snap =
      req ??
      extractLatestPeerSnapshot(st.friendEdges[peerPk]);
    if (!snap) return false;

    set((prev) => ({
      friendActionInFlight: { ...prev.friendActionInFlight, [peerPk]: true },
    }));

    try {
      const result = dispatchLocalFriendAction({
        action: "accept",
        target: {
          userId: snap.userId,
          nickname: snap.nickname,
          avatarColor: snap.avatarColor,
          avatarUrl: snap.avatarUrl,
          about: snap.about,
          nostrPubkey: peerPk,
        },
        get,
        set,
      });
      if (result.ok) {
        get().pushToast(
          result.offlineQueued
            ? `${snap.nickname} добавлен(а) в друзья (синхронизируется при подключении)`
            : `${snap.nickname} теперь у вас в друзьях`,
          "success"
        );
      }
      return result.ok;
    } finally {
      set((prev) => {
        const next = { ...prev.friendActionInFlight };
        delete next[peerPk];
        return { friendActionInFlight: next };
      });
    }
  },

  rejectFriendRequest: async (rawPeerPubkey: string): Promise<boolean> => {
    const peerPk = rawPeerPubkey.trim().toLowerCase();
    const st = get();
    if (!isValidHexPubkey(peerPk) || st.friendActionInFlight[peerPk]) {
      return false;
    }

    const req = st.incomingFriendRequests.find(
      (r) => r.peerPubkey.toLowerCase() === peerPk
    );
    const snap =
      req ??
      extractLatestPeerSnapshot(st.friendEdges[peerPk]);
    if (!snap) return false;

    set((prev) => ({
      friendActionInFlight: { ...prev.friendActionInFlight, [peerPk]: true },
    }));

    try {
      const result = dispatchLocalFriendAction({
        action: "reject",
        target: {
          userId: snap.userId,
          nickname: snap.nickname,
          avatarColor: snap.avatarColor,
          avatarUrl: snap.avatarUrl,
          about: snap.about,
          nostrPubkey: peerPk,
        },
        get,
        set,
      });
      if (result.ok) {
        get().pushToast(
          result.offlineQueued
            ? "Заявка отклонена (синхронизируется при подключении)"
            : `Заявка от ${snap.nickname} отклонена`,
          "info"
        );
      }
      return result.ok;
    } finally {
      set((prev) => {
        const next = { ...prev.friendActionInFlight };
        delete next[peerPk];
        return { friendActionInFlight: next };
      });
    }
  },

  cancelOutgoingFriendRequest: async (
    rawPeerPubkey: string
  ): Promise<boolean> => {
    const peerPk = rawPeerPubkey.trim().toLowerCase();
    const st = get();
    if (!isValidHexPubkey(peerPk) || st.friendActionInFlight[peerPk]) {
      return false;
    }

    const req = st.outgoingFriendRequests.find(
      (r) => r.peerPubkey.toLowerCase() === peerPk
    );
    const snap =
      req ??
      extractLatestPeerSnapshot(st.friendEdges[peerPk]);
    if (!snap) return false;

    set((prev) => ({
      friendActionInFlight: { ...prev.friendActionInFlight, [peerPk]: true },
    }));

    try {
      const result = dispatchLocalFriendAction({
        action: "cancel",
        target: {
          userId: snap.userId,
          nickname: snap.nickname,
          avatarColor: snap.avatarColor,
          avatarUrl: snap.avatarUrl,
          about: snap.about,
          nostrPubkey: peerPk,
        },
        get,
        set,
      });
      if (result.ok) {
        get().pushToast(
          result.offlineQueued
            ? "Заявка отменена (синхронизируется при подключении)"
            : `Заявка для ${snap.nickname} отменена`,
          "info"
        );
      }
      return result.ok;
    } finally {
      set((prev) => {
        const next = { ...prev.friendActionInFlight };
        delete next[peerPk];
        return { friendActionInFlight: next };
      });
    }
  },

  removeFriend: (targetId) => {
    const st = get();
    const existing = st.friends.find((f) => sameId(f.userId, targetId));
    if (!existing) return;

    if (isValidHexPubkey(existing.nostrPubkey)) {
      const result = dispatchLocalFriendAction({
        action: "unfriend",
        target: {
          userId: existing.userId,
          nickname: existing.nickname,
          avatarColor: existing.avatarColor,
          avatarUrl: existing.avatarUrl,
          about: existing.about,
          nostrPubkey: existing.nostrPubkey.toLowerCase(),
        },
        get,
        set,
      });
      if (result.ok) {
        get().pushToast(
          result.offlineQueued
            ? `${existing.nickname} удалён(а) из друзей (синхронизируется при подключении)`
            : `${existing.nickname} удалён(а) из друзей`,
          "info"
        );
      }
      return;
    }

    // Обратная совместимость для legacy-контакта v1.4.6 без известного pubkey
    friendLastHeartbeatAt.delete(normKey(existing.userId));
    updatePresenceLastSeenCache(existing.userId, null);
    meshManager.closeDmPeersForUser(existing.userId);
    const nextFriends = st.friends.filter((f) => !sameId(f.userId, targetId));
    writeStorage(STORAGE_KEYS.friends, nextFriends);
    set((prev) => {
      const k = normKey(existing.userId);
      let nextPresence = prev.friendRuntimePresence;
      if (k in nextPresence) {
        nextPresence = { ...nextPresence };
        delete nextPresence[k];
      }
      return {
        friends: nextFriends,
        friendRuntimePresence: nextPresence,
        activeChatChannel: sameId(prev.activeChatChannel, targetId)
          ? "call"
          : prev.activeChatChannel,
        profileModalFriendId:
          prev.profileModalFriendId &&
          sameId(prev.profileModalFriendId, targetId)
            ? null
            : prev.profileModalFriendId,
      };
    });
    nostrSignaling.syncFriends(nextFriends, false);
    nostrSignaling.publishContactsList(nextFriends);
  },

  refreshFriendsPresence: () => {
    nostrSignaling.requestFriendRelationsSyncNow();
    nostrSignaling.broadcastPresencePing();
    nostrSignaling.probeAllFriends();
  },
});
