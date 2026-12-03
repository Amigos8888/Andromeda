import {
  dismissAndroidIncomingCallNotification,
  showAndroidIncomingCallNotification,
} from "../../features/mobile/androidBridge";
import { isAndroidPlatform } from "../../features/mobile/platform";
import {
  mergeChatMessageChronologically,
  resolveCanonicalChannelKey,
} from "../../features/nostr/historySync";
import {
  multiDeviceCallGuard,
  type SelfDeviceSyncPayload,
} from "../../features/nostr/multiDeviceSync";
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

interface ActiveCallTrackingMeta {
  roomId: string;
  direction: "incoming" | "outgoing";
  startedAt: number;
  answeredAt: number | null;
  remotePeers: Map<string, { userId: string; nickname: string }>;
  pendingTargets: Map<string, { userId: string; nickname: string }>;
}

let pendingAndroidAutoAnswer: {
  roomId?: string;
  callerPubkey?: string;
  expiresAt: number;
} | null = null;

let activeCallMeta: ActiveCallTrackingMeta | null = null;
let lastIncomingCallWinVisible = false;
let lastIncomingCallRoomId = "";
const ringTimeouts = new Map<string, number>();
const ringRepeatTimers = new Map<string, number>();
let incomingExpireTimer: number | null = null;

export function setPendingAndroidAutoAnswer(
  pending: {
    roomId?: string;
    callerPubkey?: string;
    expiresAt: number;
  } | null
): void {
  pendingAndroidAutoAnswer = pending;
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

export function dismissIncomingCallArtifacts(): void {
  clearIncomingExpireTimer();
  soundFX.stopRingtone();
  dismissAndroidIncomingCallNotification();
  if (lastIncomingCallWinVisible) {
    lastIncomingCallWinVisible = false;
    lastIncomingCallRoomId = "";
    void setIncomingCallWindowVisible(false);
  }
}

export function clearAllCallRuntimeOnLogout(): void {
  clearAllRingTimeouts();
  dismissIncomingCallArtifacts();
  soundFX.stopDialtone();
  activeCallMeta = null;
  pendingAndroidAutoAnswer = null;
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
      after.leaveCall();
    }
  }, CALL_INVITE_TTL_MS);

  ringTimeouts.set(key, handle);
}

export function handleSelfDeviceSync(
  sync: SelfDeviceSyncPayload,
  get: StoreGet,
  set: StoreSet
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

export function handleIncomingSignal(
  signal: IncomingVerifiedSignal,
  get: StoreGet,
  set: StoreSet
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
        if (
          !sameId(peer.userId, profile.userId) &&
          activeCallMeta?.roomId === body.roomId
        ) {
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
      .then(() => audioEngine.resumeContextIfNeeded());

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
    const remotePeersMap = new Map<
      string,
      { userId: string; nickname: string }
    >();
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
});
