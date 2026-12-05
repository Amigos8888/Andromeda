import { blackBox } from "../../features/diagnostics/blackBox";
import {
  buildCallLogChatMessage,
  chatMessageToSyncPayload,
  emptyPersistedHistorySnapshot,
  loadPersistedHistory,
  loadPersistedHistoryAsync,
  MAX_SYNCED_EVENT_IDS,
  mergeCallLogChronologically,
  mergeChatMessageChronologically,
  resolveCanonicalChannelKey,
  savePersistedHistoryAsync,
  syncedPayloadToChatMessage,
  type CallLogEntry,
  type IncomingHistorySyncEvent,
} from "../../features/nostr/historySync";
import { nostrSignaling } from "../../services/nostrSignaling";
import {
  isTauriRuntime,
  showSystemNotification,
} from "../../services/tauriBridge";
import type { ChatMessage } from "../../types/app";
import { soundFX } from "../../utils/sounds";
import { meshManager } from "../../webrtc/meshManager";
import { initialProfile, normKey, sameId, yieldUiFrame } from "./storeShared";
import type {
  AppSliceCreator,
  ChatHistorySlice,
  StoreGet,
  StoreSet,
} from "./types";

const DM_PREWARM_STEP_MS = 350;
const DM_PREWARM_MAX_PEERS = 8;
const MAX_MESSAGES_PER_CHANNEL = 300;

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

// В среде Tauri история загружается асинхронно с диска (app_data_dir()/history_<prefix>.json)
// с одноразовой миграцией из localStorage; вне Tauri (web dev) читается синхронно из localStorage.
const initialHistorySnapshot = isTauriRuntime()
  ? emptyPersistedHistorySnapshot()
  : loadPersistedHistory(initialProfile?.nostrPubkey);

const syncedHistoryEventIds = new Set<string>(
  initialHistorySnapshot.syncedEventIds
);
const publishedHistoryMsgIds = new Set<string>();
let lastHistorySyncSec = initialHistorySnapshot.lastSyncedSec;
let historyPersistTimer: number | null = null;
let historyHydratedPubkey: string | null = isTauriRuntime()
  ? null
  : (initialProfile?.nostrPubkey ?? null);
let historyHydrationGeneration = 0;
let historyDirtyBeforeHydration = false;

const notifiedMessageIds = new Set<string>();
const dmPrewarmQueue: Array<{ userId: string; nickname: string }> = [];
const dmPrewarmAttemptedAt = new Map<string, number>();
let dmPrewarmTimer: number | null = null;
const pendingNostrDmQueue: PendingNostrDmItem[] = [];
const pendingHistorySyncEvents: IncomingHistorySyncEvent[] = [];
let historySyncBatchTimer: number | null = null;

export function revokeBlobUrlIfNeeded(url?: string): void {
  if (url && url.startsWith("blob:")) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Игнорируем
    }
  }
}

export function revokeMessagesBlobUrls(
  messagesByChannel: Record<string, ChatMessage[]>
): void {
  for (const list of Object.values(messagesByChannel)) {
    for (const msg of list) {
      revokeBlobUrlIfNeeded(msg.attachment?.url);
    }
  }
}

export function appendBoundedMessage(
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

export function getLastHistorySyncSec(): number {
  return lastHistorySyncSec;
}

export function markHistoryHydratedForNewAccount(pubkey: string): void {
  historyHydrationGeneration += 1;
  historyHydratedPubkey = pubkey;
  historyDirtyBeforeHydration = false;
  syncedHistoryEventIds.clear();
  publishedHistoryMsgIds.clear();
  lastHistorySyncSec = 0;
  nostrSignaling.setHistorySyncSinceSec(0);
}

export function scheduleDmPrewarm(
  userId: string,
  nickname: string,
  get: StoreGet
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
      const friendPresence = friend
        ? curState.friendRuntimePresence[normKey(friend.userId)]
        : undefined;
      const friendStatus = friendPresence
        ? friendPresence.status
        : friend?.status;
      if (
        friend &&
        friendStatus !== "offline" &&
        !meshManager.isDmConnected(friend.userId)
      ) {
        dmPrewarmAttemptedAt.set(normKey(friend.userId), Date.now());
        void yieldUiFrame().then(() => {
          if (!meshManager.isDmConnected(friend.userId)) {
            meshManager.ensureDmConnection(
              friend.userId,
              friend.nickname,
              true,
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

export function flushPendingNostrDmQueue(): void {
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

export function notifyIncomingChatMessage(
  params: {
    msgId: string;
    channelKey: string;
    senderName: string;
    text: string;
    attachmentName?: string;
    isImage?: boolean;
  },
  get: StoreGet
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

  const playedWebAudio = shouldPlaySound ? soundFX.playMessageReceived() : false;
  void showSystemNotification({
    title: params.senderName,
    body: bodyText,
    channelKey: params.channelKey,
    silent: !shouldPlaySound || playedWebAudio,
  });
}

export function rememberSyncedHistoryEventId(eventId: string): void {
  syncedHistoryEventIds.add(eventId);
  while (syncedHistoryEventIds.size > MAX_SYNCED_EVENT_IDS) {
    const first = syncedHistoryEventIds.values().next().value;
    if (!first) break;
    syncedHistoryEventIds.delete(first);
  }
}

export function schedulePersistHistory(
  get: StoreGet,
  immediate = false
): void {
  const snapshotAtCall = get();
  const pubkey = snapshotAtCall.profile?.nostrPubkey;
  if (!pubkey) return;

  // Защита от гонки: не перезаписываем файл истории на диске до завершения стартовой загрузки/миграции
  if (isTauriRuntime() && historyHydratedPubkey !== pubkey) {
    historyDirtyBeforeHydration = true;
    return;
  }

  if (historyPersistTimer !== null) {
    window.clearTimeout(historyPersistTimer);
    historyPersistTimer = null;
  }

  const flush = () => {
    historyPersistTimer = null;
    const writeNow = () => {
      const current = get();
      if (isTauriRuntime() && historyHydratedPubkey !== pubkey) {
        historyDirtyBeforeHydration = true;
        return;
      }
      const snap =
        current.profile?.nostrPubkey === pubkey ? current : snapshotAtCall;
      void savePersistedHistoryAsync(pubkey, {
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
          requestIdleCallback: (
            cb: () => void,
            opts?: { timeout: number }
          ) => number;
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

export async function hydrateLocalHistoryForProfile(
  pubkey: string,
  get: StoreGet,
  set: StoreSet,
  options?: { replaceExisting?: boolean }
): Promise<void> {
  const gen = ++historyHydrationGeneration;
  historyHydratedPubkey = null;
  historyDirtyBeforeHydration = false;

  const snap = await loadPersistedHistoryAsync(pubkey);
  if (gen !== historyHydrationGeneration) return;
  if (get().profile?.nostrPubkey !== pubkey) return;

  const replace = Boolean(options?.replaceExisting);
  if (replace) {
    syncedHistoryEventIds.clear();
    publishedHistoryMsgIds.clear();
    lastHistorySyncSec = snap.lastSyncedSec;
  } else {
    lastHistorySyncSec = Math.max(lastHistorySyncSec, snap.lastSyncedSec);
  }

  for (const id of snap.syncedEventIds) {
    rememberSyncedHistoryEventId(id);
  }
  nostrSignaling.setHistorySyncSinceSec(lastHistorySyncSec);

  if (replace) {
    set({
      messagesByChannel: snap.messagesByChannel,
      callLogs: snap.callLogs,
    });
  } else {
    const friendsSnapshot = get().friends;
    set((prev) => {
      const nextMessages: Record<string, ChatMessage[]> = {
        ...prev.messagesByChannel,
      };
      for (const [rawChannel, list] of Object.entries(snap.messagesByChannel)) {
        const canonical = resolveCanonicalChannelKey(
          rawChannel,
          friendsSnapshot
        );
        let mergedList = nextMessages[canonical];
        for (const msg of list) {
          const normalized =
            msg.channelKey === canonical
              ? msg
              : { ...msg, channelKey: canonical };
          mergedList = mergeChatMessageChronologically(
            mergedList,
            normalized
          ).list;
        }
        if (mergedList && mergedList.length > 0) {
          nextMessages[canonical] = mergedList;
        }
      }

      let nextCallLogs = prev.callLogs;
      for (const entry of snap.callLogs) {
        nextCallLogs = mergeCallLogChronologically(nextCallLogs, entry).list;
      }

      return {
        messagesByChannel: nextMessages,
        callLogs: nextCallLogs,
      };
    });
  }

  historyHydratedPubkey = pubkey;
  if (historyDirtyBeforeHydration) {
    historyDirtyBeforeHydration = false;
    schedulePersistHistory(get, false);
  }
}

export function publishAndPersistChatMessage(
  msg: ChatMessage,
  get: StoreGet
): void {
  const st = get();
  schedulePersistHistory(get, false);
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
      schedulePersistHistory(get, false);
    }
  }, 0);
}

export function recordCallLogEntry(
  entry: CallLogEntry,
  get: StoreGet,
  set: StoreSet,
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
  schedulePersistHistory(get, false);
}

function flushHistorySyncBatch(get: StoreGet, set: StoreSet): void {
  historySyncBatchTimer = null;
  if (pendingHistorySyncEvents.length === 0) return;
  const batch = pendingHistorySyncEvents.splice(
    0,
    pendingHistorySyncEvents.length
  );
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
    schedulePersistHistory(get, false);
  }
}

export function handleIncomingHistorySync(
  syncEvent: IncomingHistorySyncEvent,
  get: StoreGet,
  set: StoreSet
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

export function clearChatHistoryRuntimeOnLogout(
  messagesByChannel: Record<string, ChatMessage[]>
): void {
  revokeMessagesBlobUrls(messagesByChannel);
  historyHydrationGeneration += 1;
  historyHydratedPubkey = null;
  historyDirtyBeforeHydration = false;
  if (historyPersistTimer !== null) {
    window.clearTimeout(historyPersistTimer);
    historyPersistTimer = null;
  }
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
}

export const createChatHistorySlice: AppSliceCreator<ChatHistorySlice> = (
  set,
  get
) => ({
  chatOpen: false,
  activeChatChannel: "call",
  messagesByChannel: initialHistorySnapshot.messagesByChannel,
  callLogs: initialHistorySnapshot.callLogs,
  unreadByChannel: {},
  dmReadyPeers: {},
  dmConnectionState: {},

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
    const nickname =
      friend?.nickname ?? (canonicalId.split("#")[0] || canonicalId);
    set((prev) => ({
      dmConnectionState: {
        ...prev.dmConnectionState,
        [canonicalId]: "connecting",
        [normKey(canonicalId)]: "connecting",
      },
    }));
    meshManager.ensureDmConnection(canonicalId, nickname, true, true);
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
      blackBox.logFriends(
        "WARN",
        `DM queued (relays offline, P2P closed) -> peer=${channelKey} | msgId=${msgId}`
      );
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
    } else {
      blackBox.logFriends(
        "INFO",
        `DM sent -> peer=${channelKey} | transport=${sentViaP2p && deliveredViaNostr ? "p2p+nostr" : sentViaP2p ? "p2p" : "nostr"} | msgId=${msgId}`
      );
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
      blackBox.logUiActionError("chat_send_file", err, {
        fileSize: file.size,
        mimeType: file.type,
      });
      get().pushToast(
        err instanceof Error ? err.message : "Ошибка отправки файла",
        "error"
      );
    }
  },
});
