import { blackBox } from "../../features/diagnostics/blackBox";
import {
  mergeChatMessageChronologically,
  resolveCanonicalChannelKey,
} from "../../features/nostr/historySync";
import {
  deriveActiveRoomsFromFriends,
  getRoomRuntimeTimings,
  logRoomDiagnostic,
  ROOM_CLOSED_SOLO_TIMEOUT_MESSAGE,
  ROOM_PEER_ICE_FAILED_EVICT_MS,
  type RoomClosedReason,
} from "../../features/rooms/persistentRooms";
import { nostrSignaling } from "../../services/nostrSignaling";
import {
  emitIncomingCallState,
  isMainWindowForeground,
  setIncomingCallWindowVisible,
  setScreenSharePriority,
  updateCallRuntimeState,
} from "../../services/tauriBridge";
import type {
  ChatMessage,
  IncomingCallWindowPayload,
  UserProfile,
} from "../../types/app";
import {
  CALL_INVITE_TTL_MS,
  MAX_ROOM_PARTICIPANTS,
  type IncomingVerifiedSignal,
  type RoomParticipant,
} from "../../types/signaling";
import {
  startBackgroundInterval,
  type BackgroundTicker,
} from "../../utils/backgroundTimer";
import { soundFX } from "../../utils/sounds";
import { audioEngine } from "../../webrtc/audioEngine";
import { meshManager } from "../../webrtc/meshManager";
import {
  notifyIncomingChatMessage,
  publishAndPersistChatMessage,
  recordCallLogEntry,
} from "./chatHistorySlice";
import {
  sendPresencePongIfNeeded,
  touchFriendHeartbeat,
  upsertFriendLivePresence,
} from "./friendsPresenceSlice";
import {
  normKey,
  resolveOverlayAvatarUrl,
  resolvePublishedPresence,
  sameId,
  STORAGE_KEYS,
  writeStorage,
  yieldUiFrame,
} from "./storeShared";
import type {
  AppSliceCreator,
  AppStoreState,
  CallWebRtcSlice,
  StoreGet,
  StoreSet,
} from "./types";

const OUTGOING_INVITE_REPEAT_MS = 4_000;
const HANDLED_INVITE_STORAGE_KEY = "sparta:handled_room_invites:v1";

const handledRoomInviteCutoffs = new Map<string, number>();

function hydrateHandledInviteCutoffs(): void {
  if (typeof window === "undefined" || !window.sessionStorage) return;
  try {
    const raw = window.sessionStorage.getItem(HANDLED_INVITE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const now = Date.now();
    for (const [roomId, ts] of Object.entries(parsed)) {
      if (typeof ts === "number" && Number.isFinite(ts) && now - ts < 180_000) {
        handledRoomInviteCutoffs.set(roomId, ts);
      }
    }
  } catch {
    // Игнорируем ошибку чтения sessionStorage
  }
}

hydrateHandledInviteCutoffs();

function markRoomInviteHandled(roomId: string): void {
  const clean = roomId.trim();
  if (!clean) return;
  const now = Date.now();
  handledRoomInviteCutoffs.set(clean, now);
  if (typeof window === "undefined" || !window.sessionStorage) return;
  try {
    const obj: Record<string, number> = {};
    for (const [k, v] of handledRoomInviteCutoffs.entries()) {
      if (now - v < 180_000) {
        obj[k] = v;
      } else {
        handledRoomInviteCutoffs.delete(k);
      }
    }
    window.sessionStorage.setItem(HANDLED_INVITE_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // Игнорируем ошибку записи sessionStorage
  }
}

function isStaleHandledRoomInvite(roomId: string, expiresAt: number): boolean {
  const cutoff = handledRoomInviteCutoffs.get(roomId.trim());
  if (cutoff === undefined) return false;
  const inviteCreatedAtApprox = expiresAt - CALL_INVITE_TTL_MS;
  return inviteCreatedAtApprox <= cutoff + 2_000;
}

interface ActiveCallTrackingMeta {
  roomId: string;
  direction: "incoming" | "outgoing";
  startedAt: number;
  answeredAt: number | null;
  remotePeers: Map<string, { userId: string; nickname: string }>;
  pendingTargets: Map<string, { userId: string; nickname: string }>;
}

let activeCallMeta: ActiveCallTrackingMeta | null = null;
let activeSessionId: string | null = null;
let lastIncomingCallWinVisible = false;
let lastIncomingCallRoomId = "";
const ringTimeouts = new Map<string, number>();
const ringRepeatTimers = new Map<string, number>();
let incomingExpireTimer: number | null = null;

// Состояние постоянной комнаты: 3-минутный таймер одиночества, 10с ping/pong и защита от ghost-сессий
let soloTimerTimeout: number | null = null;
let soloTimerWatcher: BackgroundTicker | null = null;
let soloTimerActiveRoomId: string | null = null;
let soloTimerEndsAtLocal: number | null = null;
let roomHeartbeatTicker: BackgroundTicker | null = null;
let joinHandshakeConfirmed = false;
// INVARIANT: Use monotonic performance.now() for peer heartbeat timeouts + recovery grace window (Audit 1.5, 1.11).
const peerLastHeartbeatAt = new Map<string, number>();
const peerSessionIds = new Map<string, string>();
const visitedRoomIds = new Set<string>();
const roomFormerPeers = new Set<string>();
const recentRoomJoinTargets = new Map<string, number>(); // `${roomId}:${normPeerId}` -> performance.now()
let callPeerRecoveryGraceUntilMono = 0;
let wasHeartbeatNetworkOnline = true;

function monoNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function markRecentRoomJoinTarget(roomId: string, peerId: string): void {
  const nowMono = monoNow();
  recentRoomJoinTargets.set(`${roomId}:${normKey(peerId)}`, nowMono);
  for (const [k, ts] of recentRoomJoinTargets.entries()) {
    if (nowMono - ts > 15_000) {
      recentRoomJoinTargets.delete(k);
    }
  }
}

function wasRecentRoomJoinTarget(roomId: string, peerId: string): boolean {
  const key = `${roomId}:${normKey(peerId)}`;
  const ts = recentRoomJoinTargets.get(key);
  if (ts === undefined) return false;
  if (monoNow() - ts > 15_000) {
    recentRoomJoinTargets.delete(key);
    return false;
  }
  return true;
}

// INVARIANT: Verify signal sender authorization for call_invite, chat_notify, room_closed, room_full, room_sync (Audit 10.4).
function isConfirmedFriendSender(
  state: AppStoreState,
  fromId: string,
  fromPubkey: string
): boolean {
  const pk = fromPubkey.trim().toLowerCase();
  const matched = state.friends.find(
    (f) =>
      sameId(f.userId, fromId) ||
      (Boolean(f.nostrPubkey) && f.nostrPubkey?.trim().toLowerCase() === pk)
  );
  if (!matched) return false;
  if (
    matched.nostrPubkey &&
    matched.nostrPubkey.trim().length === 64 &&
    matched.nostrPubkey.trim().toLowerCase() !== pk
  ) {
    return false;
  }
  return true;
}

function isAuthorizedRoomControlSender(
  state: AppStoreState,
  roomId: string,
  fromId: string,
  fromPubkey: string
): boolean {
  if (!roomId || state.activeRoomId !== roomId) return false;
  const pk = fromPubkey.trim().toLowerCase();
  const matchedParticipant = state.participants.find((p) =>
    sameId(p.userId, fromId)
  );
  if (matchedParticipant) {
    if (
      matchedParticipant.nostrPubkey &&
      matchedParticipant.nostrPubkey.trim().length === 64 &&
      matchedParticipant.nostrPubkey.trim().toLowerCase() !== pk
    ) {
      return false;
    }
    return true;
  }
  if (
    state.pendingCallTargets.some((id) => sameId(id, fromId)) &&
    isConfirmedFriendSender(state, fromId, fromPubkey)
  ) {
    return true;
  }
  if (wasRecentRoomJoinTarget(roomId, fromId)) {
    return true;
  }
  return false;
}

export function grantCallPeerRecoveryGrace(durationMs = 25_000): void {
  const nowMono = monoNow();
  callPeerRecoveryGraceUntilMono = Math.max(
    callPeerRecoveryGraceUntilMono,
    nowMono + Math.max(5_000, durationMs)
  );
  for (const key of peerLastHeartbeatAt.keys()) {
    peerLastHeartbeatAt.set(key, nowMono);
  }
}

export function sendImmediateRoomPingToAllPeers(get: StoreGet): void {
  const st = get();
  const profile = st.profile;
  const roomId = st.activeRoomId;
  if (!profile || !roomId || !activeSessionId) return;
  const now = Date.now();
  for (const peer of st.participants) {
    if (sameId(peer.userId, profile.userId)) continue;
    nostrSignaling.sendDirect(
      peer.userId,
      {
        type: "room_ping",
        roomId,
        sessionId: activeSessionId,
        ts: now,
      },
      peer.nostrPubkey
    );
  }
}

export function getActiveCallSessionId(): string | null {
  return activeSessionId;
}

function createRoomSessionId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // Fallback ниже
  }
  return `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function publishRoomPresence(get: StoreGet): void {
  const st = get();
  const roomId = st.selfStatus === "invisible" ? null : st.activeRoomId;
  const participantIds = st.participants
    .map((p) => p.userId)
    .slice(0, MAX_ROOM_PARTICIPANTS);
  nostrSignaling.setSelfPresence(
    resolvePublishedPresence(st.selfStatus, st.activeRoomId),
    roomId,
    roomId
      ? {
          participantCount: Math.max(1, st.participants.length),
          participantIds,
        }
      : undefined
  );
}

function clearSoloTimer(
  reason: "peer_joined" | "room_emptied" | "timeout" | "reset",
  set?: StoreSet,
  roomIdOverride?: string
): void {
  const prevRoomId = soloTimerActiveRoomId;
  if (soloTimerTimeout !== null) {
    window.clearTimeout(soloTimerTimeout);
    soloTimerTimeout = null;
  }
  if (soloTimerWatcher !== null) {
    soloTimerWatcher.stop();
    soloTimerWatcher = null;
  }
  soloTimerActiveRoomId = null;
  soloTimerEndsAtLocal = null;

  if (prevRoomId && reason === "peer_joined") {
    logRoomDiagnostic("solo_timer_cancelled", {
      roomId: roomIdOverride ?? prevRoomId,
      reason,
    });
  }
  if (set) {
    set({ soloTimerEndsAt: null });
  }
}

function stopRoomHeartbeatLoop(): void {
  if (roomHeartbeatTicker !== null) {
    roomHeartbeatTicker.stop();
    roomHeartbeatTicker = null;
  }
}

function clearRoomTrackingMaps(): void {
  peerLastHeartbeatAt.clear();
  peerSessionIds.clear();
  roomFormerPeers.clear();
  recentRoomJoinTargets.clear();
  callPeerRecoveryGraceUntilMono = 0;
  wasHeartbeatNetworkOnline = true;
  joinHandshakeConfirmed = false;
  activeSessionId = null;
}

function teardownLocalRoomSession(get: StoreGet, set: StoreSet): void {
  activeCallMeta = null;
  clearAllRingTimeouts();
  clearSoloTimer("room_emptied", set);
  stopRoomHeartbeatLoop();
  clearRoomTrackingMaps();
  soundFX.stopDialtone();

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
    soloTimerEndsAt: null,
    participants: [],
    pendingCallTargets: [],
    peerMeta: {},
    localScreenStream: null,
    remoteScreens: {},
    focusedStreamPeerId: null,
    streamViewerVisible: true,
    pttHeld: false,
    uipiBlocked: false,
    micErrorBanner: null,
    streamErrorBanner: null,
  });
}

function handleRoomClosed(
  roomId: string,
  reason: RoomClosedReason,
  get: StoreGet,
  set: StoreSet,
  fromPeerId?: string
): void {
  const st = get();
  if (st.activeRoomId !== roomId) return;

  if (reason === "solo_timeout") {
    clearSoloTimer("timeout", set, roomId);
    logRoomDiagnostic("room_closed_solo_timeout", {
      roomId,
      reason: "solo_timeout",
    });
    soundFX.playPeerLeft();
    teardownLocalRoomSession(get, set);
    get().pushToast(ROOM_CLOSED_SOLO_TIMEOUT_MESSAGE, "info");
    return;
  }

  if (reason === "room_full") {
    soundFX.playPeerLeft();
    teardownLocalRoomSession(get, set);
    get().pushToast(
      `Комната заполнена (максимум ${MAX_ROOM_PARTICIPANTS} участников)`,
      "error"
    );
    return;
  }

  // reason === "empty": удалённый пир уже вышел из этой комнаты
  if (fromPeerId) {
    touchFriendHeartbeat(fromPeerId, get, set, { roomId: null });
    if (
      joinHandshakeConfirmed &&
      st.participants.some((p) => sameId(p.userId, fromPeerId))
    ) {
      evictRemoteParticipant(roomId, fromPeerId, "leave_room", get, set);
      return;
    }
    const key = normKey(fromPeerId);
    peerLastHeartbeatAt.delete(key);
    peerSessionIds.delete(key);
    set((prev) => {
      const nextMeta = { ...prev.peerMeta };
      delete nextMeta[key];
      delete nextMeta[fromPeerId];
      return {
        participants: prev.participants.filter(
          (p) => !sameId(p.userId, fromPeerId)
        ),
        peerMeta: nextMeta,
      };
    });
    meshManager.removeCallPeer(fromPeerId);
  }

  const after = get();
  if (!joinHandshakeConfirmed && after.participants.length <= 1) {
    soundFX.playPeerLeft();
    teardownLocalRoomSession(get, set);
    get().pushToast("Комната уже закрыта", "info");
    return;
  }

  publishRoomPresence(get);
  ensureSoloTimerState(get, set);
}

function ensureSoloTimerState(get: StoreGet, set: StoreSet): void {
  const st = get();
  if (!st.activeRoomId || st.participants.length === 0) {
    clearSoloTimer("room_emptied", set);
    return;
  }

  if (st.participants.length >= 2) {
    if (soloTimerActiveRoomId !== null) {
      clearSoloTimer("peer_joined", set, st.activeRoomId);
    } else if (st.soloTimerEndsAt !== null) {
      set({ soloTimerEndsAt: null });
    }
    return;
  }

  // Ровно 1 участник (participants.length === 1) — запускаем 180-секундный таймер одиночества
  const roomId = st.activeRoomId;
  if (soloTimerActiveRoomId === roomId && soloTimerEndsAtLocal !== null) {
    if (st.soloTimerEndsAt !== soloTimerEndsAtLocal) {
      set({ soloTimerEndsAt: soloTimerEndsAtLocal });
    }
    return;
  }

  clearSoloTimer("reset");
  const { soloTimeoutMs } = getRoomRuntimeTimings();
  const endsAt = Date.now() + soloTimeoutMs;
  soloTimerActiveRoomId = roomId;
  soloTimerEndsAtLocal = endsAt;
  set({ soloTimerEndsAt: endsAt });

  logRoomDiagnostic("solo_timer_started", {
    roomId,
    timeoutSec: Math.round(soloTimeoutMs / 1000),
  });

  const fireIfExpired = () => {
    const cur = get();
    if (cur.activeRoomId !== roomId || soloTimerActiveRoomId !== roomId) {
      return;
    }
    if (cur.participants.length !== 1) {
      clearSoloTimer("peer_joined", set, roomId);
      return;
    }
    if (soloTimerEndsAtLocal !== null && Date.now() >= soloTimerEndsAtLocal) {
      handleRoomClosed(roomId, "solo_timeout", get, set);
    }
  };

  soloTimerTimeout = window.setTimeout(fireIfExpired, soloTimeoutMs);
  // Web Worker проверка гарантирует точное срабатывание через 3 минуты даже при свёрнутом в трей окне
  const checkIntervalMs = Math.min(1_000, Math.max(250, Math.floor(soloTimeoutMs / 4)));
  soloTimerWatcher = startBackgroundInterval(fireIfExpired, checkIntervalMs);
}

function evictRemoteParticipant(
  roomId: string,
  peerId: string,
  reason: "leave_room" | "heartbeat_timeout",
  get: StoreGet,
  set: StoreSet
): void {
  const st = get();
  if (st.activeRoomId !== roomId) return;
  if (!st.participants.some((p) => sameId(p.userId, peerId))) return;

  const key = normKey(peerId);
  peerLastHeartbeatAt.delete(key);
  peerSessionIds.delete(key);
  roomFormerPeers.add(key);

  const hadLocalScreen = Boolean(st.localScreenStream);

  set((prev) => {
    const nextMeta = { ...prev.peerMeta };
    delete nextMeta[key];
    delete nextMeta[peerId];
    return {
      participants: prev.participants.filter((p) => !sameId(p.userId, peerId)),
      peerMeta: nextMeta,
    };
  });

  meshManager.removeCallPeer(peerId);
  soundFX.playPeerLeft();

  const after = get();
  logRoomDiagnostic("user_left", {
    roomId,
    userId: peerId,
    reason,
    remaining: after.participants.length,
  });

  if (after.participants.length <= 1) {
    if (after.localScreenStream) {
      blackBox.logRustCapture(
        "INFO",
        `Auto-stopping native stream: no remote peers left in room=${roomId} (peers=${after.participants.length})`
      );
      after.stopScreenShare();
    }
    if (hadLocalScreen && !get().localScreenStream) {
      after.pushToast(
        "Стрим остановлен — в звонке не осталось собеседников",
        "info"
      );
    }
  }

  if (
    reason === "heartbeat_timeout" &&
    !joinHandshakeConfirmed &&
    after.participants.length <= 1
  ) {
    teardownLocalRoomSession(get, set);
    get().pushToast("Комната уже закрыта", "info");
    return;
  }

  publishRoomPresence(get);
  ensureSoloTimerState(get, set);
}

function startRoomHeartbeatLoop(
  roomId: string,
  get: StoreGet,
  set: StoreSet
): void {
  stopRoomHeartbeatLoop();
  const { heartbeatIntervalMs, peerHeartbeatTimeoutMs, peerHardTimeoutMs } =
    getRoomRuntimeTimings();
  wasHeartbeatNetworkOnline =
    (typeof navigator === "undefined" || navigator.onLine !== false) &&
    nostrSignaling.getConnectedCount() > 0;

  roomHeartbeatTicker = startBackgroundInterval(() => {
    const st = get();
    const profile = st.profile;
    if (!profile || st.activeRoomId !== roomId || !activeSessionId) {
      stopRoomHeartbeatLoop();
      return;
    }

    const nowWall = Date.now();
    const nowMono = monoNow();
    const networkOnline =
      (typeof navigator === "undefined" || navigator.onLine !== false) &&
      nostrSignaling.getConnectedCount() > 0;

    // При переходе сети offline -> online выдаём 25с grace-окно без эвикции пиров (Audit 1.11)
    if (networkOnline && !wasHeartbeatNetworkOnline) {
      grantCallPeerRecoveryGrace(25_000);
    }
    wasHeartbeatNetworkOnline = networkOnline;

    const remotePeers = st.participants.filter(
      (p) => !sameId(p.userId, profile.userId)
    );

    if (networkOnline) {
      for (const peer of remotePeers) {
        nostrSignaling.sendDirect(
          peer.userId,
          {
            type: "room_ping",
            roomId,
            sessionId: activeSessionId,
            ts: nowWall,
          },
          peer.nostrPubkey
        );
      }

      const inRecoveryGrace = nowMono < callPeerRecoveryGraceUntilMono;
      if (inRecoveryGrace) {
        return;
      }

      for (const peer of remotePeers) {
        const key = normKey(peer.userId);
        let lastSeenMono = peerLastHeartbeatAt.get(key);
        if (lastSeenMono === undefined) {
          lastSeenMono = nowMono;
          peerLastHeartbeatAt.set(key, nowMono);
        }
        const silentMs = nowMono - lastSeenMono;
        const iceAlive = meshManager.isCallPeerConnected(peer.userId);
        const iceFailed = meshManager.isCallPeerFailed(peer.userId);
        if (
          (iceFailed && silentMs >= ROOM_PEER_ICE_FAILED_EVICT_MS) ||
          (!iceAlive && silentMs >= peerHeartbeatTimeoutMs) ||
          silentMs >= peerHardTimeoutMs
        ) {
          touchFriendHeartbeat(peer.userId, get, set, { roomId: null });
          evictRemoteParticipant(
            roomId,
            peer.userId,
            "heartbeat_timeout",
            get,
            set
          );
        }
      }
    }
  }, heartbeatIntervalMs);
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

export function clearAllRingTimeouts(): void {
  for (const handle of ringTimeouts.values()) {
    window.clearTimeout(handle);
  }
  ringTimeouts.clear();
  for (const repeatHandle of ringRepeatTimers.values()) {
    window.clearInterval(repeatHandle);
  }
  ringRepeatTimers.clear();
}

function clearIncomingExpireTimer(): void {
  if (incomingExpireTimer !== null) {
    window.clearTimeout(incomingExpireTimer);
    incomingExpireTimer = null;
  }
}

function buildIncomingCallWindowPayload(
  state: AppStoreState
): IncomingCallWindowPayload | null {
  const inc = state.incomingCall;
  if (!inc) return null;
  const friendRecord = state.friends.find((f) =>
    sameId(f.userId, inc.from.userId)
  );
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

export function syncIncomingCallWindowNow(
  state: AppStoreState,
  force = false
): void {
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

export function dismissIncomingCallArtifacts(): void {
  clearIncomingExpireTimer();
  soundFX.stopRingtone();
  if (lastIncomingCallWinVisible) {
    lastIncomingCallWinVisible = false;
    lastIncomingCallRoomId = "";
    void setIncomingCallWindowVisible(false);
  }
}

export function clearAllCallRuntimeOnLogout(): void {
  clearAllRingTimeouts();
  clearSoloTimer("reset");
  stopRoomHeartbeatLoop();
  clearRoomTrackingMaps();
  visitedRoomIds.clear();
  dismissIncomingCallArtifacts();
  soundFX.stopDialtone();
  activeCallMeta = null;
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
  get: StoreGet
): void {
  const key = targetId.trim().toLowerCase();
  const prev = ringRepeatTimers.get(key);
  if (prev !== undefined) {
    window.clearInterval(prev);
    ringRepeatTimers.delete(key);
  }

  // Повторяем call_invite каждые 4 сек во время дозвона:
  // клиенты дедуплицируют по roomId, а переподключившийся клиент сразу подхватит приглашение.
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
  get: StoreGet,
  set: StoreSet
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
      ensureSoloTimerState(get, set);
    }
  }, CALL_INVITE_TTL_MS);

  ringTimeouts.set(key, handle);
}

export function handleIncomingSignal(
  signal: IncomingVerifiedSignal,
  get: StoreGet,
  set: StoreSet
): void {
  const { fromId, fromPubkey, body } = signal;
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
          roomParticipantCount: body.roomParticipantCount,
          roomParticipantIds: body.roomParticipantIds,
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
          roomParticipantCount: body.roomParticipantCount,
          roomParticipantIds: body.roomParticipantIds,
        },
        get,
        set
      );
      return;
    }

    case "call_invite":
    case "call_incoming": {
      // INVARIANT: Only accept call invites from confirmed friends matching pinned pubkey (Audit 10.4).
      if (!isConfirmedFriendSender(st, fromId, fromPubkey)) {
        blackBox.logEvent("UNAUTHORIZED_SIGNAL_DROPPED", {
          signalType: body.type,
          fromId,
        });
        return;
      }
      touchFriendHeartbeat(fromId, get, set, {
        promoteIfOffline: true,
        roomId: body.roomId,
      });
      if (Date.now() > body.expiresAt) return;
      if (isStaleHandledRoomInvite(body.roomId, body.expiresAt)) return;
      if (st.activeRoomId === body.roomId) return;
      if (st.incomingCall?.roomId === body.roomId) return;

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

      set({
        incomingCall: {
          roomId: body.roomId,
          from: callerWithAvatar,
          participants: body.participants,
          expiresAt: normalizedExpiresAt,
        },
      });

      // На Windows в режиме «Не беспокоить» входящий звонок приходит без рингтона
      if (st.selfStatus !== "dnd") {
        soundFX.startRingtone();
      }
      // Если главное окно свёрнуто, в трее или не в фокусе — лениво открываем плавающее окно входящего вызова
      void isMainWindowForeground()
        .then((isFg) => {
          set({ mainWindowObscured: !isFg });
          syncIncomingCallWindowNow(get(), true);
        })
        .catch(() => {
          // Игнорируем сбой IPC при закрытии окна
        });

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

      const peerWithKey: RoomParticipant = {
        ...body.peer,
        nostrPubkey: fromPubkey,
      };

      const existingIdx = st.participants.findIndex(
        (p) =>
          sameId(p.userId, peerWithKey.userId) ||
          sameId(p.userId, fromId) ||
          (p.nostrPubkey && p.nostrPubkey === fromPubkey)
      );
      if (existingIdx === -1 && st.participants.length >= MAX_ROOM_PARTICIPANTS) {
        nostrSignaling.sendDirect(
          peerWithKey.userId,
          {
            type: "room_closed",
            roomId: body.roomId,
            reason: "room_full",
          },
          fromPubkey
        );
        return;
      }

      soundFX.playPeerJoined();
      joinHandshakeConfirmed = true;
      const peerNorm = normKey(peerWithKey.userId);
      peerLastHeartbeatAt.set(peerNorm, monoNow());
      if (peerWithKey.sessionId) {
        peerSessionIds.set(peerNorm, peerWithKey.sessionId);
      }
      roomFormerPeers.delete(peerNorm);

      if (activeCallMeta && activeCallMeta.roomId === body.roomId) {
        if (activeCallMeta.answeredAt === null) {
          activeCallMeta.answeredAt = Date.now();
        }
        activeCallMeta.pendingTargets.delete(peerNorm);
        activeCallMeta.pendingTargets.delete(normKey(fromId));
        activeCallMeta.remotePeers.set(peerNorm, {
          userId: peerWithKey.userId,
          nickname: peerWithKey.nickname,
        });
      }

      const nextParticipants =
        existingIdx !== -1
          ? st.participants.map((p, idx) => (idx === existingIdx ? peerWithKey : p))
          : [...st.participants, peerWithKey];

      set((prev) => ({
        participants: nextParticipants,
        pendingCallTargets: prev.pendingCallTargets.filter(
          (id) => !sameId(id, fromId)
        ),
      }));

      if (existingIdx !== -1) {
        meshManager.replaceCallPeerFresh(
          peerWithKey.userId,
          peerWithKey.nickname
        );
      } else {
        meshManager.addCallPeer(peerWithKey.userId, peerWithKey.nickname);
      }

      ensureSoloTimerState(get, set);
      publishRoomPresence(get);

      // Синхронизируем полный список участников на случай одновременного входа 2 друзей
      nostrSignaling.sendDirect(
        peerWithKey.userId,
        {
          type: "room_sync",
          roomId: body.roomId,
          participants: nextParticipants,
          roomCreatedAt: get().callStartedAt ?? Date.now(),
        },
        fromPubkey
      );
      return;
    }

    case "room_join": {
      touchFriendHeartbeat(fromId, get, set, {
        promoteIfOffline: true,
        roomId: body.roomId,
      });
      if (st.activeRoomId !== body.roomId) {
        // Отвечаем "комната закрыта" только на свежий запрос входа (защита от реплея релеев)
        const joinedAt =
          typeof body.peer?.joinedAt === "number" ? body.peer.joinedAt : 0;
        if (joinedAt > 0 && Math.abs(Date.now() - joinedAt) <= 15_000) {
          nostrSignaling.sendDirect(
            fromId,
            {
              type: "room_closed",
              roomId: body.roomId,
              reason: "empty",
            },
            fromPubkey
          );
        }
        return;
      }

      const peerWithKey: RoomParticipant = {
        ...body.peer,
        nostrPubkey: fromPubkey,
        sessionId: body.sessionId,
      };
      const peerNorm = normKey(peerWithKey.userId);
      const existingIdx = st.participants.findIndex(
        (p) =>
          sameId(p.userId, peerWithKey.userId) ||
          sameId(p.userId, fromId) ||
          (p.nostrPubkey && p.nostrPubkey === fromPubkey)
      );

      // Строгий лимит 6 человек в постоянной комнате
      if (existingIdx === -1 && st.participants.length >= MAX_ROOM_PARTICIPANTS) {
        nostrSignaling.sendDirect(
          peerWithKey.userId,
          {
            type: "room_full",
            roomId: body.roomId,
            maxParticipants: MAX_ROOM_PARTICIPANTS,
          },
          fromPubkey
        );
        nostrSignaling.sendDirect(
          peerWithKey.userId,
          {
            type: "room_closed",
            roomId: body.roomId,
            reason: "room_full",
          },
          fromPubkey
        );
        return;
      }

      const ghostCleaned = existingIdx !== -1;
      const prevParticipant = ghostCleaned ? st.participants[existingIdx] : null;
      const prevSessionId = peerSessionIds.get(peerNorm);
      const existingIceState = meshManager.getCallPeerState(peerWithKey.userId);
      const isSameSession =
        ghostCleaned &&
        ((Boolean(body.sessionId) && prevSessionId === body.sessionId) ||
          (!body.sessionId &&
            (existingIceState === "connected" ||
              existingIceState === "completed")));
      const isHealthyExistingPc =
        existingIceState !== null &&
        existingIceState !== "failed" &&
        existingIceState !== "closed";
      const reuseHealthyPeer = isSameSession && isHealthyExistingPc;
      const wasFormer = roomFormerPeers.delete(peerNorm);

      clearRingTimeout(fromId);
      soundFX.stopDialtone();
      if (!reuseHealthyPeer) {
        soundFX.playPeerJoined();
      }
      joinHandshakeConfirmed = true;
      peerLastHeartbeatAt.set(peerNorm, monoNow());
      if (body.sessionId) {
        peerSessionIds.set(peerNorm, body.sessionId);
      }

      if (activeCallMeta && activeCallMeta.roomId === body.roomId) {
        if (activeCallMeta.answeredAt === null) {
          activeCallMeta.answeredAt = Date.now();
        }
        activeCallMeta.pendingTargets.delete(peerNorm);
        activeCallMeta.pendingTargets.delete(normKey(fromId));
        activeCallMeta.remotePeers.set(peerNorm, {
          userId: peerWithKey.userId,
          nickname: peerWithKey.nickname,
        });
      }

      const nextParticipants = ghostCleaned
        ? st.participants.map((p, idx) => (idx === existingIdx ? peerWithKey : p))
        : [...st.participants, peerWithKey];

      set((prev) => ({
        participants: nextParticipants,
        pendingCallTargets: prev.pendingCallTargets.filter(
          (id) => !sameId(id, fromId) && !sameId(id, peerWithKey.userId)
        ),
      }));

      // Устранение шторма room_join: пересоздаём RTCPeerConnection только при смене sessionId или упавшем PC (Audit 5.2)
      if (reuseHealthyPeer) {
        meshManager.addCallPeer(peerWithKey.userId, peerWithKey.nickname);
      } else {
        meshManager.replaceCallPeerFresh(
          peerWithKey.userId,
          peerWithKey.nickname
        );
      }

      logRoomDiagnostic("user_rejoined", {
        roomId: body.roomId,
        userId: peerWithKey.userId,
        ghostCleaned,
        reused: reuseHealthyPeer,
        returning: wasFormer,
        peers: nextParticipants.length,
      });

      ensureSoloTimerState(get, set);
      publishRoomPresence(get);

      const roomCreatedAt = get().callStartedAt ?? Date.now();
      nostrSignaling.sendDirect(
        peerWithKey.userId,
        {
          type: "room_sync",
          roomId: body.roomId,
          participants: nextParticipants,
          roomCreatedAt,
        },
        fromPubkey
      );
      const participantsChanged =
        !ghostCleaned ||
        (Boolean(body.sessionId) && body.sessionId !== prevSessionId) ||
        prevParticipant?.nickname !== peerWithKey.nickname;
      if (participantsChanged) {
        for (const other of nextParticipants) {
          if (
            sameId(other.userId, profile.userId) ||
            sameId(other.userId, peerWithKey.userId)
          ) {
            continue;
          }
          nostrSignaling.sendDirect(
            other.userId,
            {
              type: "room_sync",
              roomId: body.roomId,
              participants: nextParticipants,
              roomCreatedAt,
            },
            other.nostrPubkey
          );
        }
      }
      return;
    }

    case "room_sync": {
      if (st.activeRoomId !== body.roomId) return;
      // INVARIANT: Only accept room_sync from current room participants, pending targets, recent room_join targets, or confirmed friends (Audit 10.4).
      if (
        !isAuthorizedRoomControlSender(st, body.roomId, fromId, fromPubkey) &&
        !isConfirmedFriendSender(st, fromId, fromPubkey)
      ) {
        blackBox.logEvent("UNAUTHORIZED_SIGNAL_DROPPED", {
          signalType: "room_sync",
          fromId,
          roomId: body.roomId,
        });
        return;
      }
      touchFriendHeartbeat(fromId, get, set, {
        promoteIfOffline: true,
        roomId: body.roomId,
      });
      const nowMono = monoNow();
      joinHandshakeConfirmed = true;
      peerLastHeartbeatAt.set(normKey(fromId), nowMono);

      const merged = [...st.participants];
      const newlyDiscovered: RoomParticipant[] = [];
      for (const peer of body.participants) {
        nostrSignaling.rememberPeerPubkey(peer.userId, peer.nostrPubkey);
        const pNorm = normKey(peer.userId);
        if (
          !sameId(peer.userId, profile.userId) &&
          activeCallMeta?.roomId === body.roomId
        ) {
          activeCallMeta.remotePeers.set(pNorm, {
            userId: peer.userId,
            nickname: peer.nickname,
          });
        }
        const idx = merged.findIndex((p) => sameId(p.userId, peer.userId));
        if (idx !== -1) {
          if (!sameId(peer.userId, profile.userId)) {
            merged[idx] = {
              ...merged[idx],
              ...peer,
              nostrPubkey: merged[idx].nostrPubkey ?? peer.nostrPubkey,
            };
            peerLastHeartbeatAt.set(pNorm, nowMono);
            if (peer.sessionId) {
              peerSessionIds.set(pNorm, peer.sessionId);
            }
          }
          continue;
        }
        if (merged.length >= MAX_ROOM_PARTICIPANTS) continue;
        merged.push(peer);
        if (!sameId(peer.userId, profile.userId)) {
          peerLastHeartbeatAt.set(pNorm, nowMono);
          if (peer.sessionId) {
            peerSessionIds.set(pNorm, peer.sessionId);
          }
          newlyDiscovered.push(peer);
          meshManager.addCallPeer(peer.userId, peer.nickname);
        }
      }

      const nextCallStartedAt =
        typeof body.roomCreatedAt === "number" &&
        Number.isFinite(body.roomCreatedAt) &&
        body.roomCreatedAt > 0 &&
        (st.callStartedAt === null || body.roomCreatedAt < st.callStartedAt)
          ? body.roomCreatedAt
          : st.callStartedAt;

      set({ participants: merged, callStartedAt: nextCallStartedAt });

      // Оповещаем вновь обнаруженных участников в групповой комнате (3..6 чел.), чтобы они подняли Full-Mesh
      if (newlyDiscovered.length > 0 && activeSessionId) {
        const selfParticipant = merged.find((p) =>
          sameId(p.userId, profile.userId)
        );
        if (selfParticipant) {
          for (const discovered of newlyDiscovered) {
            if (sameId(discovered.userId, fromId)) continue;
            markRecentRoomJoinTarget(body.roomId, discovered.userId);
            nostrSignaling.sendDirect(
              discovered.userId,
              {
                type: "room_join",
                roomId: body.roomId,
                peer: selfParticipant,
                sessionId: activeSessionId,
              },
              discovered.nostrPubkey
            );
          }
        }
      }

      ensureSoloTimerState(get, set);
      publishRoomPresence(get);
      return;
    }

    case "room_ping": {
      touchFriendHeartbeat(fromId, get, set, { promoteIfOffline: true });
      // Защита от реплея Nostr-релеев: на чужие/устаревшие ping не отвечаем;
      // если пир действительно отвалился или перезагрузился без возврата, его вычистит heartbeat watchdog.
      if (st.activeRoomId !== body.roomId) {
        return;
      }
      if (Math.abs(Date.now() - body.ts) > 30_000) {
        return;
      }
      const inRoom = st.participants.some((p) => sameId(p.userId, fromId));
      if (!inRoom) {
        return;
      }
      const key = normKey(fromId);
      peerLastHeartbeatAt.set(key, monoNow());
      joinHandshakeConfirmed = true;
      if (body.sessionId) {
        peerSessionIds.set(key, body.sessionId);
      }
      nostrSignaling.sendDirect(
        fromId,
        {
          type: "room_pong",
          roomId: body.roomId,
          sessionId: activeSessionId ?? "",
          ts: body.ts,
        },
        fromPubkey
      );
      return;
    }

    case "room_pong": {
      touchFriendHeartbeat(fromId, get, set, {
        promoteIfOffline: true,
        roomId: body.roomId,
      });
      if (st.activeRoomId !== body.roomId) return;
      if (Math.abs(Date.now() - body.ts) > 30_000) return;
      const key = normKey(fromId);
      peerLastHeartbeatAt.set(key, monoNow());
      joinHandshakeConfirmed = true;
      if (body.sessionId) {
        peerSessionIds.set(key, body.sessionId);
      }
      return;
    }

    case "room_closed": {
      // INVARIANT: Only accept room_closed from authorized room participants or recent room_join targets (Audit 10.4).
      if (!isAuthorizedRoomControlSender(st, body.roomId, fromId, fromPubkey)) {
        blackBox.logEvent("UNAUTHORIZED_SIGNAL_DROPPED", {
          signalType: "room_closed",
          fromId,
          roomId: body.roomId,
        });
        return;
      }
      handleRoomClosed(body.roomId, body.reason, get, set, fromId);
      return;
    }

    case "room_full": {
      // INVARIANT: Only accept room_full from authorized room participants or recent room_join targets (Audit 10.4).
      if (!isAuthorizedRoomControlSender(st, body.roomId, fromId, fromPubkey)) {
        blackBox.logEvent("UNAUTHORIZED_SIGNAL_DROPPED", {
          signalType: "room_full",
          fromId,
          roomId: body.roomId,
        });
        return;
      }
      handleRoomClosed(body.roomId, "room_full", get, set, fromId);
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
      blackBox.logVoice(
        "INFO",
        `Call rejected/missed: room=${body.roomId} | peer=${fromId} | reason=${body.reason || "declined"}`
      );
      st.pushToast(reasonText, "info");

      const after = get();
      if (
        after.participants.length <= 1 &&
        after.pendingCallTargets.length === 0
      ) {
        soundFX.stopDialtone();
        ensureSoloTimerState(get, set);
      }
      return;
    }

    case "room_leave": {
      if (st.activeRoomId === body.roomId && body.sessionId) {
        const currentPeerSession = peerSessionIds.get(normKey(fromId));
        if (currentPeerSession && currentPeerSession !== body.sessionId) {
          // Игнорируем запоздалый room_leave от уже очищенной старой ghost-сессии
          return;
        }
      }
      touchFriendHeartbeat(fromId, get, set, { roomId: null });
      if (st.activeRoomId !== body.roomId) return;
      blackBox.logVoice(
        "INFO",
        `Peer left call: room=${body.roomId} | peer=${fromId}`
      );
      evictRemoteParticipant(body.roomId, fromId, "leave_room", get, set);
      return;
    }

    case "media_state_update": {
      touchFriendHeartbeat(fromId, get, set, {
        promoteIfOffline: true,
        roomId: body.roomId,
      });
      if (st.activeRoomId !== body.roomId) return;
      peerLastHeartbeatAt.set(normKey(fromId), monoNow());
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
      if (body.scope === "call" && body.roomId && body.roomId === st.activeRoomId) {
        peerLastHeartbeatAt.set(normKey(fromId), monoNow());
        joinHandshakeConfirmed = true;
      }
      void meshManager.handleRemoteOffer(
        body.scope,
        fromId,
        body.roomId,
        body.sdp
      );
      return;
    }

    case "rtc_answer": {
      touchFriendHeartbeat(fromId, get, set, { promoteIfOffline: true });
      if (body.scope === "call" && body.roomId && body.roomId === st.activeRoomId) {
        peerLastHeartbeatAt.set(normKey(fromId), monoNow());
        joinHandshakeConfirmed = true;
      }
      void meshManager.handleRemoteAnswer(
        body.scope,
        fromId,
        body.roomId,
        body.sdp
      );
      return;
    }

    case "rtc_ice_batch": {
      touchFriendHeartbeat(fromId, get, set, { promoteIfOffline: true });
      if (body.scope === "call" && body.roomId && body.roomId === st.activeRoomId) {
        peerLastHeartbeatAt.set(normKey(fromId), monoNow());
      }
      void meshManager.handleRemoteIceBatch(
        body.scope,
        fromId,
        body.roomId,
        body.candidates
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
        false
      );
      return;
    }

    case "chat_notify": {
      // INVARIANT: Only accept chat_notify from confirmed friends or active room participants (Audit 10.4).
      const inCurrentRoom = st.participants.some((p) =>
        sameId(p.userId, fromId)
      );
      if (!isConfirmedFriendSender(st, fromId, fromPubkey) && !inCurrentRoom) {
        blackBox.logEvent("UNAUTHORIZED_SIGNAL_DROPPED", {
          signalType: "chat_notify",
          fromId,
        });
        return;
      }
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
          senderColor:
            body.senderColor || matchedFriend?.avatarColor || "#3b82f6",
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
      const senderPk = fromPubkey.trim().toLowerCase();
      const existingFriend = st.friends.find((f) => sameId(f.userId, fromId));
      // INVARIANT: Key Pinning (TOFU) — never apply profile_update or overwrite nostrPubkey on key mismatch (Audit 10.4).
      if (
        existingFriend?.nostrPubkey &&
        existingFriend.nostrPubkey.trim().length === 64 &&
        existingFriend.nostrPubkey.trim().toLowerCase() !== senderPk
      ) {
        blackBox.logEvent("KEY_PIN_MISMATCH", {
          scope: "profile_update",
          fromId,
        });
        return;
      }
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
          nostrPubkey: f.nostrPubkey || fromPubkey,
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

export function configureMeshForProfile(
  profile: UserProfile,
  get: StoreGet,
  set: StoreSet
): void {
  meshManager.configure({
    userId: profile.userId,
    nickname: profile.nickname,
    avatarColor: profile.avatarColor,
    nostrPubkey: profile.nostrPubkey,
    audioSettings: get().audioSettings,
    networkSettings: get().networkSettings,
    streamConfig: get().streamConfig,
    callbacks: {
      onPeerMetaChange: (peerId, meta) => {
        const key = normKey(peerId);
        set((prev) => ({
          peerMeta: { ...prev.peerMeta, [key]: meta },
        }));
      },
      onPeerIceStateChange: (peerId, iceState) => {
        const st = get();
        const roomId = st.activeRoomId;
        if (!roomId || !activeSessionId) return;
        if (iceState === "disconnected" || iceState === "failed") {
          const matchedPeer = st.participants.find((p) =>
            sameId(p.userId, peerId)
          );
          if (matchedPeer) {
            nostrSignaling.sendDirect(
              matchedPeer.userId,
              {
                type: "room_ping",
                roomId,
                sessionId: activeSessionId,
                ts: Date.now(),
              },
              matchedPeer.nostrPubkey
            );
          }
        }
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

export const createCallWebRtcSlice: AppSliceCreator<CallWebRtcSlice> = (
  set,
  get
) => ({
  activeRoomId: null,
  callStartedAt: null,
  soloTimerEndsAt: null,
  participants: [],
  pendingCallTargets: [],
  incomingCall: null,
  peerMeta: {},

  startCall: (targetIds) => {
    const st = get();
    const profile = st.profile;
    if (!profile) return;

    void audioEngine
      .ensureContext(st.audioSettings.outputDeviceId)
      .then(() => audioEngine.resumeContextIfNeeded())
      .catch((err) => {
        blackBox.logUiActionError("start_call_audio_ctx", err);
      });

    if (st.connectionState !== "connected") {
      st.pushToast(
        "Идет подключение к релеям Nostr, подождите секунду...",
        "info"
      );
      return;
    }

    const targets = targetIds
      .filter((id) => !sameId(id, profile.userId))
      .slice(0, MAX_ROOM_PARTICIPANTS - 1);
    if (targets.length === 0) return;

    // Если звоним 1 другу, который уже в активной постоянной комнате (< 6 чел.) — сразу подключаемся к ней
    if (targets.length === 1 && !st.activeRoomId) {
      const targetFriend = st.friends.find((f) => sameId(f.userId, targets[0]));
      if (targetFriend && targetFriend.status !== "offline" && targetFriend.roomId) {
        const activeRooms = deriveActiveRoomsFromFriends(st.friends, null);
        const existingRoom = activeRooms.find(
          (r) => r.roomId === targetFriend.roomId
        );
        if (existingRoom) {
          if (existingRoom.isFull) {
            st.pushToast(
              `Комната заполнена (максимум ${MAX_ROOM_PARTICIPANTS} участников)`,
              "error"
            );
            return;
          }
          st.joinRoom(existingRoom.roomId);
          return;
        }
      }
    }

    if (st.activeRoomId) {
      st.leaveCall();
    }

    const roomId = crypto.randomUUID();
    const sessionId = createRoomSessionId();
    const now = Date.now();
    clearRoomTrackingMaps();
    activeSessionId = sessionId;
    joinHandshakeConfirmed = true;
    visitedRoomIds.add(roomId);
    markRoomInviteHandled(roomId);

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
      sessionId,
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
      soloTimerEndsAt: null,
      participants: [selfParticipant],
      pendingCallTargets: targets,
      activeChatChannel: "call",
    });

    publishRoomPresence(get);
    void updateCallRuntimeState(true, get().muted, get().deafened);
    logRoomDiagnostic("room_created", {
      roomId,
      creator: profile.userId,
      targets: targets.join(","),
    });
    blackBox.logVoice(
      "INFO",
      `Outgoing call initiated: room=${roomId} | targets=${targets.join(",")}`
    );

    startRoomHeartbeatLoop(roomId, get, set);
    ensureSoloTimerState(get, set);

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
      })
      .catch((err) => {
        blackBox.logUiActionError("start_call_enter_room", err, { roomId });
        if (get().activeRoomId === roomId) {
          teardownLocalRoomSession(get, set);
          get().pushToast(
            "Не удалось инициализировать звонок — проверьте аудиоустройства",
            "error"
          );
        }
      });
  },

  joinRoom: (roomId) => {
    const cleanRoomId = roomId.trim();
    if (!cleanRoomId) return;
    const st = get();
    const profile = st.profile;
    if (!profile) return;

    void audioEngine
      .ensureContext(st.audioSettings.outputDeviceId)
      .then(() => audioEngine.resumeContextIfNeeded())
      .catch((err) => {
        blackBox.logUiActionError("start_call_audio_ctx", err);
      });

    if (st.connectionState !== "connected") {
      st.pushToast(
        "Идет подключение к релеям Nostr, подождите секунду...",
        "info"
      );
      return;
    }

    if (st.activeRoomId === cleanRoomId) return;
    if (st.activeRoomId) {
      st.leaveCall();
    }

    const latest = get();
    const activeRooms = deriveActiveRoomsFromFriends(
      latest.friends,
      null,
      latest.friendRuntimePresence
    );
    const roomSummary = activeRooms.find((r) => r.roomId === cleanRoomId);
    if (roomSummary?.isFull) {
      latest.pushToast(
        `Комната заполнена (максимум ${MAX_ROOM_PARTICIPANTS} участников)`,
        "error"
      );
      return;
    }

    const now = Date.now();
    const peerMap = new Map<string, RoomParticipant>();

    const friendsInRoom = latest.friends.filter((f) => {
      const p = latest.friendRuntimePresence[normKey(f.userId)];
      const status = p ? p.status : f.status;
      const rId = p ? p.roomId : f.roomId;
      return status !== "offline" && rId === cleanRoomId;
    });
    for (const friend of friendsInRoom) {
      if (sameId(friend.userId, profile.userId)) continue;
      peerMap.set(normKey(friend.userId), {
        userId: friend.userId,
        nickname: friend.nickname,
        avatarColor: friend.avatarColor,
        avatarUrl: friend.avatarUrl,
        nostrPubkey: friend.nostrPubkey,
        muted: false,
        deafened: false,
        screenSharing: false,
        joinedAt: now,
      });
    }

    if (roomSummary) {
      for (const participantId of roomSummary.knownParticipantIds) {
        if (sameId(participantId, profile.userId)) continue;
        const pNorm = normKey(participantId);
        if (peerMap.has(pNorm)) continue;
        const matchedFriend = latest.friends.find((f) =>
          sameId(f.userId, participantId)
        );
        peerMap.set(pNorm, {
          userId: matchedFriend?.userId ?? participantId,
          nickname:
            matchedFriend?.nickname ??
            (participantId.split("#")[0] || participantId),
          avatarColor: matchedFriend?.avatarColor ?? "#3b82f6",
          avatarUrl: matchedFriend?.avatarUrl,
          nostrPubkey: matchedFriend?.nostrPubkey,
          muted: false,
          deafened: false,
          screenSharing: false,
          joinedAt: now,
        });
      }
    }

    const initialRemotePeers = Array.from(peerMap.values()).slice(
      0,
      MAX_ROOM_PARTICIPANTS - 1
    );
    if (initialRemotePeers.length === 0) {
      latest.pushToast("Комната уже закрыта", "info");
      return;
    }

    const sessionId = createRoomSessionId();
    const wasReturning = visitedRoomIds.has(cleanRoomId);
    clearRoomTrackingMaps();
    activeSessionId = sessionId;
    joinHandshakeConfirmed = false;
    visitedRoomIds.add(cleanRoomId);
    markRoomInviteHandled(cleanRoomId);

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
      sessionId,
    };

    const remotePeersMetaMap = new Map<
      string,
      { userId: string; nickname: string }
    >();
    const nowMono = monoNow();
    for (const p of initialRemotePeers) {
      const pNorm = normKey(p.userId);
      peerLastHeartbeatAt.set(pNorm, nowMono);
      nostrSignaling.rememberPeerPubkey(p.userId, p.nostrPubkey);
      remotePeersMetaMap.set(pNorm, {
        userId: p.userId,
        nickname: p.nickname,
      });
    }

    activeCallMeta = {
      roomId: cleanRoomId,
      direction: "outgoing",
      startedAt: now,
      answeredAt: now,
      remotePeers: remotePeersMetaMap,
      pendingTargets: new Map(),
    };

    const allParticipants = [...initialRemotePeers, selfParticipant];

    dismissIncomingCallArtifacts();
    set({
      incomingCall: null,
      activeRoomId: cleanRoomId,
      callStartedAt: now,
      soloTimerEndsAt: null,
      participants: allParticipants,
      pendingCallTargets: [],
      activeChatChannel: "call",
    });

    publishRoomPresence(get);
    void updateCallRuntimeState(true, get().muted, get().deafened);
    soundFX.playPeerJoined();
    logRoomDiagnostic("user_rejoined", {
      roomId: cleanRoomId,
      userId: profile.userId,
      returning: wasReturning,
      knownPeers: initialRemotePeers.length,
    });

    startRoomHeartbeatLoop(cleanRoomId, get, set);

    // Создаём полностью новый RTCPeerConnection с актуальными ICE/TURN Metered и заново захватываем потоки
    void yieldUiFrame()
      .then(() => {
        if (get().activeRoomId !== cleanRoomId) return;
        return meshManager.enterCallRoom(cleanRoomId, allParticipants);
      })
      .then(() => {
        if (get().activeRoomId !== cleanRoomId) return;
        for (const peer of initialRemotePeers) {
          markRecentRoomJoinTarget(cleanRoomId, peer.userId);
          nostrSignaling.sendDirect(
            peer.userId,
            {
              type: "room_join",
              roomId: cleanRoomId,
              peer: selfParticipant,
              sessionId,
            },
            peer.nostrPubkey
          );
        }
      })
      .catch((err) => {
        blackBox.logUiActionError("join_room_enter_room", err, {
          roomId: cleanRoomId,
        });
        if (get().activeRoomId === cleanRoomId) {
          teardownLocalRoomSession(get, set);
          get().pushToast(
            "Не удалось подключиться к комнате — попробуйте снова",
            "error"
          );
        }
      });
  },

  inviteToCall: (targetId) => {
    const st = get();
    const { activeRoomId, profile, participants } = st;
    if (!activeRoomId || !profile) return;
    if (participants.length >= MAX_ROOM_PARTICIPANTS) {
      st.pushToast(
        `Лимит группового звонка — ${MAX_ROOM_PARTICIPANTS} чел.`,
        "error"
      );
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
    st.pushToast(
      `Отправлено приглашение ${friend?.nickname ?? targetId}`,
      "info"
    );
  },

  acceptIncomingCall: () => {
    const st = get();
    const { incomingCall, profile } = st;
    if (!incomingCall || !profile) return;

    // Разблокируем AudioContext прямо внутри пользовательского клика «Принять»
    void audioEngine
      .ensureContext(st.audioSettings.outputDeviceId)
      .then(() => audioEngine.resumeContextIfNeeded())
      .catch((err) => {
        blackBox.logUiActionError("start_call_audio_ctx", err);
      });

    dismissIncomingCallArtifacts();
    set({ incomingCall: null });

    const existingPeers = incomingCall.participants.filter(
      (p) => !sameId(p.userId, profile.userId)
    );
    if (existingPeers.length >= MAX_ROOM_PARTICIPANTS) {
      st.pushToast(
        `Комната заполнена (максимум ${MAX_ROOM_PARTICIPANTS} участников)`,
        "error"
      );
      return;
    }

    if (st.activeRoomId && st.activeRoomId !== incomingCall.roomId) {
      st.leaveCall();
    }

    const now = Date.now();
    const sessionId = createRoomSessionId();
    clearRoomTrackingMaps();
    activeSessionId = sessionId;
    joinHandshakeConfirmed = true;
    visitedRoomIds.add(incomingCall.roomId);
    markRoomInviteHandled(incomingCall.roomId);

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
      sessionId,
    };

    const remotePeersMap = new Map<
      string,
      { userId: string; nickname: string }
    >();
    const nowMono = monoNow();
    for (const p of existingPeers) {
      const pNorm = normKey(p.userId);
      peerLastHeartbeatAt.set(pNorm, nowMono);
      if (p.sessionId) {
        peerSessionIds.set(pNorm, p.sessionId);
      }
      nostrSignaling.rememberPeerPubkey(p.userId, p.nostrPubkey);
      remotePeersMap.set(pNorm, {
        userId: p.userId,
        nickname: p.nickname,
      });
    }
    if (remotePeersMap.size === 0) {
      peerLastHeartbeatAt.set(normKey(incomingCall.from.userId), nowMono);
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
      soloTimerEndsAt: null,
      participants: allParticipants,
      pendingCallTargets: [],
      activeChatChannel: "call",
    });

    publishRoomPresence(get);
    void updateCallRuntimeState(true, get().muted, get().deafened);
    soundFX.playPeerJoined();
    blackBox.logVoice(
      "INFO",
      `Incoming call accepted: room=${incomingCall.roomId} | from=${incomingCall.from.userId} | peers=${allParticipants.length}`
    );

    startRoomHeartbeatLoop(incomingCall.roomId, get, set);
    ensureSoloTimerState(get, set);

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
      })
      .catch((err) => {
        blackBox.logUiActionError("accept_call_enter_room", err, {
          roomId: incomingCall.roomId,
        });
        if (get().activeRoomId === incomingCall.roomId) {
          teardownLocalRoomSession(get, set);
          get().pushToast(
            "Не удалось принять звонок — проверьте аудиоустройства",
            "error"
          );
        }
      });
  },

  declineIncomingCall: () => {
    const { incomingCall, profile } = get();
    if (!incomingCall) return;

    markRoomInviteHandled(incomingCall.roomId);
    dismissIncomingCallArtifacts();
    set({ incomingCall: null });
    blackBox.logVoice(
      "INFO",
      `Incoming call declined: room=${incomingCall.roomId} | from=${incomingCall.from.userId}`
    );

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
    const leavingSessionId = activeSessionId ?? undefined;

    soundFX.playPeerLeft();

    if (activeRoomId) {
      markRoomInviteHandled(activeRoomId);
      const durationSec = meta?.answeredAt
        ? Math.max(1, Math.round((Date.now() - meta.answeredAt) / 1000))
        : 0;
      const remainingAfterLeave = Math.max(0, participants.length - 1);
      logRoomDiagnostic("user_left", {
        roomId: activeRoomId,
        userId: profile?.userId,
        reason: "local_leave",
        remaining: remainingAfterLeave,
      });
      blackBox.logVoice(
        "INFO",
        `Call ended locally: room=${activeRoomId} | peers=${participants.length} | duration=${durationSec}s`
      );
      if (meta) {
        const now = Date.now();
        if (meta.remotePeers.size > 0) {
          const answeredDurationSec = Math.max(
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
                durationSec: answeredDurationSec,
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

      // Локальный выход (`leave-room`): оповещаем остальных, НЕ закрывая комнату для них
      for (const peer of participants) {
        if (profile && sameId(peer.userId, profile.userId)) continue;
        nostrSignaling.sendDirect(
          peer.userId,
          {
            type: "room_leave",
            roomId: activeRoomId,
            sessionId: leavingSessionId,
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

    teardownLocalRoomSession(get, set);
  },
});
