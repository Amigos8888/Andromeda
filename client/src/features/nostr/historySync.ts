import { blackBox } from "../diagnostics/blackBox";
import {
  isTauriRuntime,
  loadPersistentHistory,
  savePersistentHistory,
} from "../../services/tauriBridge";
import type { ChatMessage, FriendEntry } from "../../types/app";

/**
 * Постоянный тип события Nostr (NIP-01 regular storable event, диапазон 1000..9999)
 * для резервного сохранения и восстановления истории чатов и журнала звонков
 * под одним аккаунтом (pubkey / nsec). Полезная нагрузка строго шифруется NIP-44
 * на собственную пару ключей (self-encryption): публичные релеи видят только шифротекст.
 */
import {
  HISTORY_SYNC_EVENT_KIND,
  HISTORY_SYNC_TAG,
} from "./nostrProtocol";
export { HISTORY_SYNC_EVENT_KIND, HISTORY_SYNC_TAG };
export const MAX_PERSISTED_MESSAGES_PER_CHANNEL = 300;
export const MAX_PERSISTED_CALL_LOGS = 200;
export const MAX_SYNCED_EVENT_IDS = 1_500;

export type CallLogDirection = "incoming" | "outgoing";
export type CallLogOutcome = "answered" | "missed" | "declined" | "cancelled";

export interface CallLogEntry {
  id: string;
  roomId: string;
  peerId: string;
  peerName: string;
  direction: CallLogDirection;
  outcome: CallLogOutcome;
  startedAt: number;
  durationSec: number;
}

export interface SyncedChatMessagePayload {
  v: 1;
  kind: "chat_msg";
  msgId: string;
  channelKey: string;
  senderId: string;
  senderName: string;
  senderColor: string;
  text: string;
  timestamp: number;
  attachmentMeta?: {
    fileId: string;
    name: string;
    mimeType: string;
    size: number;
  };
}

export interface SyncedCallLogPayload {
  v: 1;
  kind: "call_log";
  entry: CallLogEntry;
}

export type HistorySyncPayload =
  | SyncedChatMessagePayload
  | SyncedCallLogPayload;

export interface IncomingHistorySyncEvent {
  eventId: string;
  createdAtSec: number;
  payload: HistorySyncPayload;
}

export interface PersistedHistorySnapshot {
  messagesByChannel: Record<string, ChatMessage[]>;
  callLogs: CallLogEntry[];
  syncedEventIds: string[];
  lastSyncedSec: number;
}

function storageKeyForPubkey(pubkey: string): string {
  return `sparta:history:v1:${pubkey.trim().toLowerCase()}`;
}

function normId(id: string): string {
  return id.trim().toLowerCase();
}

export function resolveCanonicalChannelKey(
  rawChannelKey: string,
  friends: FriendEntry[]
): string {
  const trimmed = rawChannelKey.trim();
  if (!trimmed || trimmed.toLowerCase() === "call") return "call";
  const matched = friends.find((f) => normId(f.userId) === normId(trimmed));
  return matched ? matched.userId : trimmed;
}

import { formatCallDurationShort } from "../../utils/formatTime";

export { formatCallDurationShort };

export function formatCallLogSummary(entry: {
  direction: CallLogDirection;
  outcome: CallLogOutcome;
  durationSec: number;
}): string {
  if (entry.outcome === "answered") {
    const dir = entry.direction === "incoming" ? "Входящий звонок" : "Исходящий звонок";
    return entry.durationSec > 0
      ? `${dir} · ${formatCallDurationShort(entry.durationSec)}`
      : dir;
  }
  if (entry.outcome === "missed") {
    return entry.direction === "incoming"
      ? "Пропущенный входящий звонок"
      : "Собеседник не ответил";
  }
  if (entry.outcome === "declined") {
    return entry.direction === "incoming"
      ? "Входящий звонок отклонён"
      : "Звонок отклонён собеседником";
  }
  return "Исходящий звонок отменён";
}

export function buildCallLogChatMessage(
  entry: CallLogEntry,
  canonicalChannelKey: string
): ChatMessage {
  return {
    id: `calllog:${entry.id}`,
    channelKey: canonicalChannelKey,
    senderId: entry.direction === "incoming" ? entry.peerId : "__self_call__",
    senderName: entry.peerName,
    senderColor: entry.outcome === "missed" || entry.outcome === "declined" ? "#ef4444" : "#10b981",
    text: formatCallLogSummary(entry),
    timestamp: entry.startedAt,
    callLog: {
      direction: entry.direction,
      outcome: entry.outcome,
      durationSec: entry.durationSec,
    },
  };
}

export function chatMessageToSyncPayload(
  msg: ChatMessage
): SyncedChatMessagePayload | null {
  if (msg.callLog) return null;
  const cleanText = msg.text.trim();
  const hasCompletedAttachment =
    msg.attachment && msg.attachment.status === "completed";
  if (!cleanText && !hasCompletedAttachment) return null;

  return {
    v: 1,
    kind: "chat_msg",
    msgId: msg.id,
    channelKey: msg.channelKey,
    senderId: msg.senderId,
    senderName: msg.senderName,
    senderColor: msg.senderColor,
    text: cleanText.slice(0, 8_000),
    timestamp: msg.timestamp,
    ...(hasCompletedAttachment && msg.attachment
      ? {
          attachmentMeta: {
            fileId: msg.attachment.fileId,
            name: msg.attachment.name.slice(0, 180),
            mimeType: msg.attachment.mimeType.slice(0, 100),
            size: msg.attachment.size,
          },
        }
      : {}),
  };
}

export function syncedPayloadToChatMessage(
  payload: SyncedChatMessagePayload,
  canonicalChannelKey: string
): ChatMessage {
  return {
    id: payload.msgId,
    channelKey: canonicalChannelKey,
    senderId: payload.senderId,
    senderName: payload.senderName,
    senderColor: payload.senderColor || "#3b82f6",
    text: payload.text || "",
    timestamp: payload.timestamp,
    ...(payload.attachmentMeta
      ? {
          attachment: {
            fileId: payload.attachmentMeta.fileId,
            name: payload.attachmentMeta.name,
            mimeType: payload.attachmentMeta.mimeType,
            size: payload.attachmentMeta.size,
            progress: 100,
            status: "completed" as const,
          },
        }
      : {}),
  };
}

function revokeEvictedBlobUrl(url?: string): void {
  if (
    url &&
    url.startsWith("blob:") &&
    typeof URL !== "undefined" &&
    typeof URL.revokeObjectURL === "function"
  ) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Игнорируем ошибку освобождения ObjectURL
    }
  }
}

export function mergeChatMessageChronologically(
  existing: ChatMessage[] | undefined,
  incoming: ChatMessage
): { list: ChatMessage[]; added: boolean } {
  const prev = existing ?? [];
  const exactIndex = prev.findIndex((m) => m.id === incoming.id);
  if (exactIndex >= 0) {
    const cur = prev[exactIndex];
    // Не затираем локальный blob: URL уже существующего файла метаданными из синхронизации
    if (cur.attachment?.url && !incoming.attachment?.url) {
      return { list: prev, added: false };
    }
    // Если сначала пришло сокращённое уведомление Nostr, а затем полный текст по P2P DataChannel — аккуратно обновляем без дубля
    if (
      !cur.callLog &&
      !incoming.callLog &&
      incoming.text.length > cur.text.length
    ) {
      const upgraded = prev.map((m, i) =>
        i === exactIndex ? { ...m, text: incoming.text } : m
      );
      return { list: upgraded, added: false };
    }
    return { list: prev, added: false };
  }

  // Защита от дублей по отправителю + тексту + близкому timestamp (в пределах 1.5с)
  if (!incoming.callLog && !incoming.attachment) {
    const dup = prev.some(
      (m) =>
        !m.callLog &&
        !m.attachment &&
        normId(m.senderId) === normId(incoming.senderId) &&
        m.text === incoming.text &&
        Math.abs(m.timestamp - incoming.timestamp) <= 1_500
    );
    if (dup) return { list: prev, added: false };
  }

  const next = [...prev, incoming].sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
    return a.id.localeCompare(b.id);
  });

  if (next.length > MAX_PERSISTED_MESSAGES_PER_CHANNEL) {
    const overflow = next.length - MAX_PERSISTED_MESSAGES_PER_CHANNEL;
    const evicted = next.slice(0, overflow);
    const bounded = next.slice(overflow);
    const retainedBlobUrls = new Set<string>();
    for (const msg of bounded) {
      const u = msg.attachment?.url;
      if (u && u.startsWith("blob:")) {
        retainedBlobUrls.add(u);
      }
    }
    // INVARIANT: Revoke evicted blob: ObjectURLs when messages fall out of the 300-message ring cache (Audit 1.8).
    for (const msg of evicted) {
      const u = msg.attachment?.url;
      if (u && u.startsWith("blob:") && !retainedBlobUrls.has(u)) {
        revokeEvictedBlobUrl(u);
      }
    }
    return { list: bounded, added: true };
  }

  return { list: next, added: true };
}

export function mergeCallLogChronologically(
  existing: CallLogEntry[],
  incoming: CallLogEntry
): { list: CallLogEntry[]; addedOrUpdated: boolean } {
  const idx = existing.findIndex((c) => c.id === incoming.id);
  if (idx >= 0) {
    const cur = existing[idx];
    // Если пришла более полная запись (например, answered с длительностью поверх cancelled/missed)
    const shouldUpgrade =
      (incoming.outcome === "answered" && cur.outcome !== "answered") ||
      incoming.durationSec > cur.durationSec;
    if (!shouldUpgrade) {
      return { list: existing, addedOrUpdated: false };
    }
    const next = existing.map((c, i) => (i === idx ? incoming : c));
    next.sort((a, b) => b.startedAt - a.startedAt);
    return { list: next, addedOrUpdated: true };
  }

  const next = [...existing, incoming].sort((a, b) => b.startedAt - a.startedAt);
  const bounded =
    next.length > MAX_PERSISTED_CALL_LOGS
      ? next.slice(0, MAX_PERSISTED_CALL_LOGS)
      : next;
  return { list: bounded, addedOrUpdated: true };
}

function stripTransientBlobUrls(
  messagesByChannel: Record<string, ChatMessage[]>
): Record<string, ChatMessage[]> {
  const clean: Record<string, ChatMessage[]> = {};
  for (const [channel, list] of Object.entries(messagesByChannel)) {
    if (!Array.isArray(list) || list.length === 0) continue;
    clean[channel] = list
      .slice(-MAX_PERSISTED_MESSAGES_PER_CHANNEL)
      .map((msg) => {
        if (!msg.attachment) return msg;
        const url = msg.attachment.url;
        const safeUrl = url && !url.startsWith("blob:") ? url : undefined;
        return {
          ...msg,
          attachment: {
            ...msg.attachment,
            url: safeUrl,
            status:
              msg.attachment.status === "sending" ||
              msg.attachment.status === "receiving"
                ? "failed"
                : msg.attachment.status,
          },
        };
      });
  }
  return clean;
}

export function emptyPersistedHistorySnapshot(): PersistedHistorySnapshot {
  return {
    messagesByChannel: {},
    callLogs: [],
    syncedEventIds: [],
    lastSyncedSec: 0,
  };
}

export function normalizePersistedHistorySnapshot(
  raw: unknown
): PersistedHistorySnapshot {
  if (!raw || typeof raw !== "object") {
    return emptyPersistedHistorySnapshot();
  }
  const parsed = raw as Partial<PersistedHistorySnapshot>;
  const messagesByChannel =
    parsed.messagesByChannel && typeof parsed.messagesByChannel === "object"
      ? stripTransientBlobUrls(parsed.messagesByChannel)
      : {};
  const callLogs = Array.isArray(parsed.callLogs)
    ? parsed.callLogs
        .filter(
          (c): c is CallLogEntry =>
            Boolean(c) &&
            typeof c.id === "string" &&
            typeof c.peerId === "string" &&
            typeof c.startedAt === "number"
        )
        .slice(0, MAX_PERSISTED_CALL_LOGS)
    : [];
  const syncedEventIds = Array.isArray(parsed.syncedEventIds)
    ? parsed.syncedEventIds
        .filter((id): id is string => typeof id === "string")
        .slice(-MAX_SYNCED_EVENT_IDS)
    : [];
  const lastSyncedSec =
    typeof parsed.lastSyncedSec === "number" &&
    Number.isFinite(parsed.lastSyncedSec) &&
    parsed.lastSyncedSec > 0
      ? Math.floor(parsed.lastSyncedSec)
      : 0;

  return {
    messagesByChannel,
    callLogs,
    syncedEventIds,
    lastSyncedSec,
  };
}

export function preparePersistedHistoryPayload(
  snapshot: PersistedHistorySnapshot
): PersistedHistorySnapshot {
  return {
    messagesByChannel: stripTransientBlobUrls(snapshot.messagesByChannel),
    callLogs: snapshot.callLogs.slice(0, MAX_PERSISTED_CALL_LOGS),
    syncedEventIds: snapshot.syncedEventIds.slice(-MAX_SYNCED_EVENT_IDS),
    lastSyncedSec: Math.max(0, Math.floor(snapshot.lastSyncedSec)),
  };
}

function readLegacyLocalStorageHistory(
  pubkey: string
): PersistedHistorySnapshot | null {
  try {
    const raw = localStorage.getItem(storageKeyForPubkey(pubkey));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return normalizePersistedHistorySnapshot(parsed);
  } catch (err) {
    blackBox.logUiActionError("history_read_legacy_localstorage", err);
    return null;
  }
}

function clearLegacyLocalStorageHistory(pubkey: string): void {
  try {
    localStorage.removeItem(storageKeyForPubkey(pubkey));
  } catch (err) {
    blackBox.logUiActionError("history_clear_legacy_localstorage", err);
  }
}

function writeLocalStorageHistoryFallback(
  pubkey: string,
  payload: PersistedHistorySnapshot
): boolean {
  try {
    localStorage.setItem(storageKeyForPubkey(pubkey), JSON.stringify(payload));
    return true;
  } catch {
    // При переполнении квоты localStorage пробуем урезанную версию (последние 80 сообщений на канал)
    try {
      const compactChannels: Record<string, ChatMessage[]> = {};
      for (const [k, list] of Object.entries(payload.messagesByChannel)) {
        compactChannels[k] = list.slice(-80);
      }
      localStorage.setItem(
        storageKeyForPubkey(pubkey),
        JSON.stringify({
          messagesByChannel: stripTransientBlobUrls(compactChannels),
          callLogs: payload.callLogs.slice(0, 80),
          syncedEventIds: payload.syncedEventIds.slice(-600),
          lastSyncedSec: Math.max(0, Math.floor(payload.lastSyncedSec)),
        })
      );
      return true;
    } catch (err) {
      blackBox.logUiActionError("history_write_localstorage_fallback", err);
      return false;
    }
  }
}

/**
 * Загружает историю чатов и журнал звонков с диска (`app_data_dir()/history_<prefix>.json`).
 * Выполняет одноразовую автоматическую миграцию: если файла истории на диске ещё нет,
 * а в `localStorage` сохранился ключ `sparta:history:v1:<pubkey>`, переносит данные
 * на диск атомарной записью и очищает устаревший ключ из `localStorage`.
 */
export async function loadPersistedHistoryAsync(
  pubkey: string | undefined | null
): Promise<PersistedHistorySnapshot> {
  if (!pubkey || pubkey.length !== 64) {
    return emptyPersistedHistorySnapshot();
  }

  if (isTauriRuntime()) {
    const diskRecord = await loadPersistentHistory(pubkey);
    if (diskRecord !== null) {
      return normalizePersistedHistorySnapshot(diskRecord);
    }

    const legacy = readLegacyLocalStorageHistory(pubkey);
    if (legacy !== null) {
      const payload = preparePersistedHistoryPayload(legacy);
      const migrated = await savePersistentHistory(pubkey, {
        messagesByChannel: payload.messagesByChannel,
        callLogs: payload.callLogs,
        syncedEventIds: payload.syncedEventIds,
        lastSyncedSec: payload.lastSyncedSec,
      });
      if (migrated) {
        clearLegacyLocalStorageHistory(pubkey);
      }
      return payload;
    }

    return emptyPersistedHistorySnapshot();
  }

  return (
    readLegacyLocalStorageHistory(pubkey) ?? emptyPersistedHistorySnapshot()
  );
}

/**
 * Атомарно сохраняет историю чатов и журнал звонков на диск (`app_data_dir()/history_<prefix>.json`).
 * Вне среды Tauri (отладка в обычном браузере) использует резервный `localStorage`.
 */
export async function savePersistedHistoryAsync(
  pubkey: string | undefined | null,
  snapshot: PersistedHistorySnapshot
): Promise<boolean> {
  if (!pubkey || pubkey.length !== 64) return false;
  const payload = preparePersistedHistoryPayload(snapshot);

  if (isTauriRuntime()) {
    return savePersistentHistory(pubkey, {
      messagesByChannel: payload.messagesByChannel,
      callLogs: payload.callLogs,
      syncedEventIds: payload.syncedEventIds,
      lastSyncedSec: payload.lastSyncedSec,
    });
  }

  return writeLocalStorageHistoryFallback(pubkey, payload);
}

export function loadPersistedHistory(
  pubkey: string | undefined | null
): PersistedHistorySnapshot {
  if (!pubkey || pubkey.length !== 64) {
    return emptyPersistedHistorySnapshot();
  }
  return (
    readLegacyLocalStorageHistory(pubkey) ?? emptyPersistedHistorySnapshot()
  );
}

export function isValidHistorySyncPayload(
  raw: unknown
): raw is HistorySyncPayload {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1) return false;

  if (obj.kind === "chat_msg") {
    return (
      typeof obj.msgId === "string" &&
      obj.msgId.length > 0 &&
      typeof obj.channelKey === "string" &&
      obj.channelKey.length > 0 &&
      typeof obj.senderId === "string" &&
      typeof obj.senderName === "string" &&
      typeof obj.text === "string" &&
      typeof obj.timestamp === "number" &&
      Number.isFinite(obj.timestamp)
    );
  }

  if (obj.kind === "call_log") {
    const e = obj.entry as Record<string, unknown> | undefined;
    if (!e || typeof e !== "object") return false;
    return (
      typeof e.id === "string" &&
      e.id.length > 0 &&
      typeof e.roomId === "string" &&
      typeof e.peerId === "string" &&
      typeof e.peerName === "string" &&
      (e.direction === "incoming" || e.direction === "outgoing") &&
      (e.outcome === "answered" ||
        e.outcome === "missed" ||
        e.outcome === "declined" ||
        e.outcome === "cancelled") &&
      typeof e.startedAt === "number" &&
      typeof e.durationSec === "number"
    );
  }

  return false;
}
