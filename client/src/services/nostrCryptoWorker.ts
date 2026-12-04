import { sha256 } from "@noble/hashes/sha2.js";
import * as nip44 from "nostr-tools/nip44";
import { verifyEvent, type Event as NostrEvent } from "nostr-tools/pure";
import { hexToBytes, utf8Encoder } from "nostr-tools/utils";

const SPARTA_EVENT_KIND = 24242;
const PROFILE_EVENT_KIND = 0;
const CONTACTS_EVENT_KIND = 3;
const CONTACTS_SET_EVENT_KIND = 30000;
const CONTACTS_SET_D_TAG = "andromeda-friends";
const FRIEND_RELATION_EVENT_KIND = 30078;
const FRIEND_RELATION_TAG = "andromeda-fr-v1";
const HISTORY_SYNC_EVENT_KIND = 4444;
const HISTORY_SYNC_TAG = "andromeda-hist-v1";

const INBOX_SUB_ID = "sparta-inbox";
const STATUS_SUB_ID = "sparta-status";
const LOOKUP_SUB_PREFIX = "sparta-lookup-";
const APP_UPDATE_SUB_ID = "sparta-app-update";
const APP_UPDATE_TAG = "andromeda-app-update";
const PING_SUB_ID = "sparta-ping";

const EVENT_MAX_AGE_SEC = 120;
const SEEN_IDS_LIMIT = 1_800;

export type NostrWorkerInMessage =
  | {
      type: "config";
      sessionGen: number;
      secretKeyHex: string;
      selfPubkey: string;
      selfUserId: string;
      friendHashToId: Array<[string, string]>;
    }
  | {
      type: "sync_friends";
      friendHashToId: Array<[string, string]>;
    }
  | {
      type: "mark_seen";
      eventId: string;
    }
  | {
      type: "raw_batch";
      sessionGen: number;
      frames: Array<{ relayUrl: string; raw: string }>;
    }
  | {
      type: "reset";
      sessionGen: number;
    };

export type NostrWorkerProcessedItem =
  | { type: "ping_eose"; relayUrl: string }
  | { type: "lookup_eose"; relayUrl: string; subId: string }
  | { type: "lookup_event"; subId: string; event: NostrEvent }
  | { type: "profile_metadata"; event: NostrEvent; isSelf: boolean }
  | { type: "self_contacts"; event: NostrEvent }
  | {
      type: "friend_relation";
      event: NostrEvent;
      isSelfAuthor: boolean;
      parsedPayload: unknown;
    }
  | { type: "history_sync"; event: NostrEvent; parsedPayload: unknown }
  | { type: "app_update"; event: NostrEvent }
  | {
      type: "status_beacon";
      event: NostrEvent;
      friendUserId: string;
      parsedPayload: unknown;
    }
  | {
      type: "direct_signal";
      event: NostrEvent;
      encMode: "nip44" | "id";
      parsedEnvelope: unknown;
    };

export interface NostrWorkerOutMessage {
  type: "batch_result";
  sessionGen: number;
  items: NostrWorkerProcessedItem[];
}

let activeSessionGen = 0;
let secretKey: Uint8Array | null = null;
let selfPubkey = "";
let selfPubkeyLower = "";
let selfUserId = "";
let selfBootstrapKey: Uint8Array | null = null;

const friendHashToId = new Map<string, string>();
const statusKeyCache = new Map<string, Uint8Array>();
const conversationKeyCache = new Map<string, Uint8Array>();
const seenEventIds = new Set<string>();

function normalizeId(userId: string): string {
  return userId.trim().toLowerCase();
}

function isValidHexPubkey(raw: string | undefined): raw is string {
  return typeof raw === "string" && /^[0-9a-f]{64}$/i.test(raw.trim());
}

function sha256Bytes(text: string): Uint8Array {
  return sha256(utf8Encoder.encode(text));
}

function getStatusKey(userId: string): Uint8Array {
  const norm = normalizeId(userId);
  let key = statusKeyCache.get(norm);
  if (!key) {
    key = sha256Bytes(`sparta:v2:status-key:${norm}`);
    statusKeyCache.set(norm, key);
  }
  return key;
}

function getConversationKey(peerPubkey: string): Uint8Array | null {
  if (!secretKey || peerPubkey.length !== 64) return null;
  const norm = peerPubkey.toLowerCase();
  let key = conversationKeyCache.get(norm);
  if (!key) {
    key = nip44.getConversationKey(secretKey, norm);
    conversationKeyCache.set(norm, key);
  }
  return key;
}

function rememberSeenEventId(id: string): void {
  seenEventIds.add(id);
  if (seenEventIds.size > SEEN_IDS_LIMIT) {
    const first = seenEventIds.values().next().value;
    if (first) {
      seenEventIds.delete(first);
    }
  }
}

function processRawFrame(
  relayUrl: string,
  raw: string,
  out: NostrWorkerProcessedItem[]
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }

  if (!Array.isArray(parsed) || parsed.length < 2) {
    return;
  }

  if (parsed[0] === "EOSE" && parsed[1] === PING_SUB_ID) {
    out.push({ type: "ping_eose", relayUrl });
    return;
  }

  if (
    parsed[0] === "EOSE" &&
    typeof parsed[1] === "string" &&
    parsed[1].startsWith(LOOKUP_SUB_PREFIX)
  ) {
    out.push({ type: "lookup_eose", relayUrl, subId: parsed[1] });
    return;
  }

  if (parsed[0] !== "EVENT" || parsed.length < 3) {
    return;
  }

  const subId = parsed[1];
  const event = parsed[2] as NostrEvent;
  if (!event || typeof event.id !== "string" || typeof event.pubkey !== "string") {
    return;
  }

  // События временного поиска верифицируем сразу в воркере без seenEventIds
  if (typeof subId === "string" && subId.startsWith(LOOKUP_SUB_PREFIX)) {
    if (!isValidHexPubkey(event.pubkey)) return;
    if (!verifyEvent(event)) return;
    out.push({ type: "lookup_event", subId, event });
    return;
  }

  if (!secretKey || !selfPubkey) return;
  if (seenEventIds.has(event.id)) return;
  rememberSeenEventId(event.id);

  // 1. Собственные события (профиль, контакты, исходящие friend_relations, история)
  if (event.pubkey === selfPubkey) {
    if (event.kind === PROFILE_EVENT_KIND) {
      if (!verifyEvent(event)) return;
      out.push({ type: "profile_metadata", event, isSelf: true });
      return;
    }
    if (
      event.kind === CONTACTS_EVENT_KIND ||
      event.kind === CONTACTS_SET_EVENT_KIND
    ) {
      if (event.kind === CONTACTS_SET_EVENT_KIND) {
        const dTag = event.tags?.find((t) => t[0] === "d")?.[1];
        if (dTag && dTag !== CONTACTS_SET_D_TAG) return;
      }
      if (!verifyEvent(event)) return;
      out.push({ type: "self_contacts", event });
      return;
    }
    if (event.kind === FRIEND_RELATION_EVENT_KIND) {
      const hasFrTag = event.tags?.some(
        (t) => t[0] === "t" && t[1] === FRIEND_RELATION_TAG
      );
      if (!hasFrTag) return;
      const pTag = event.tags?.find((t) => t[0] === "p")?.[1]?.trim().toLowerCase();
      if (!isValidHexPubkey(pTag) || pTag === selfPubkeyLower) return;
      if (!verifyEvent(event)) return;
      try {
        const convKey = getConversationKey(pTag);
        if (!convKey) return;
        const plaintext = nip44.decrypt(event.content, convKey);
        const parsedPayload = JSON.parse(plaintext) as unknown;
        out.push({
          type: "friend_relation",
          event,
          isSelfAuthor: true,
          parsedPayload,
        });
      } catch {
        // Игнорируем нерасшифрованное событие
      }
      return;
    }
    if (event.kind === HISTORY_SYNC_EVENT_KIND) {
      const hasTag = event.tags?.some(
        (t) => t[0] === "t" && t[1] === HISTORY_SYNC_TAG
      );
      if (!hasTag) return;
      if (!verifyEvent(event)) return;
      try {
        const convKey = getConversationKey(selfPubkey);
        if (!convKey) return;
        const plaintext = nip44.decrypt(event.content, convKey);
        const parsedPayload = JSON.parse(plaintext) as unknown;
        out.push({ type: "history_sync", event, parsedPayload });
      } catch {
        // Игнорируем
      }
      return;
    }
    return;
  }

  // 2. Входящие friend_relations от других пользователей
  if (event.kind === FRIEND_RELATION_EVENT_KIND) {
    const hasFrTag = event.tags?.some(
      (t) => t[0] === "t" && t[1] === FRIEND_RELATION_TAG
    );
    if (!hasFrTag) return;
    const pTag = event.tags?.find((t) => t[0] === "p")?.[1]?.trim().toLowerCase();
    const peerPubkey = event.pubkey.toLowerCase();
    if (
      !isValidHexPubkey(pTag) ||
      pTag !== selfPubkeyLower ||
      !isValidHexPubkey(peerPubkey) ||
      peerPubkey === selfPubkeyLower
    ) {
      return;
    }
    if (!verifyEvent(event)) return;
    try {
      const convKey = getConversationKey(peerPubkey);
      if (!convKey) return;
      const plaintext = nip44.decrypt(event.content, convKey);
      const parsedPayload = JSON.parse(plaintext) as unknown;
      out.push({
        type: "friend_relation",
        event,
        isSelfAuthor: false,
        parsedPayload,
      });
    } catch {
      // Игнорируем
    }
    return;
  }

  // 3. Метаданные профиля друзей (kind: 0)
  if (event.kind === PROFILE_EVENT_KIND) {
    if (!verifyEvent(event)) return;
    out.push({ type: "profile_metadata", event, isSelf: false });
    return;
  }

  // 4. Эфемерные события Andromeda (kind: 24242)
  if (event.kind !== SPARTA_EVENT_KIND) {
    return;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const hasAppUpdateTag = event.tags?.some(
    (t) => t[0] === "t" && t[1] === APP_UPDATE_TAG
  );
  if (subId === APP_UPDATE_SUB_ID || hasAppUpdateTag) {
    if (Math.abs(nowSec - event.created_at) <= 300 && verifyEvent(event)) {
      out.push({ type: "app_update", event });
    }
    return;
  }

  if (Math.abs(nowSec - event.created_at) > EVENT_MAX_AGE_SEC) {
    return;
  }

  const encTag = event.tags?.find((t) => t[0] === "enc")?.[1];

  if (subId === STATUS_SUB_ID || encTag === "status") {
    const pTag = event.tags?.find((t) => t[0] === "p")?.[1];
    if (!pTag) return;
    const friendUserId = friendHashToId.get(pTag);
    if (!friendUserId) return;
    if (!verifyEvent(event)) return;
    try {
      const plaintext = nip44.decrypt(event.content, getStatusKey(friendUserId));
      const parsedPayload = JSON.parse(plaintext) as unknown;
      out.push({
        type: "status_beacon",
        event,
        friendUserId,
        parsedPayload,
      });
    } catch {
      // Игнорируем
    }
    return;
  }

  if (subId === INBOX_SUB_ID || encTag === "nip44" || encTag === "id") {
    if (!verifyEvent(event)) return;
    const encMode: "nip44" | "id" = encTag === "nip44" ? "nip44" : "id";
    try {
      const key =
        encMode === "nip44"
          ? getConversationKey(event.pubkey)
          : selfBootstrapKey;
      if (!key) return;
      const plaintext = nip44.decrypt(event.content, key);
      const parsedEnvelope = JSON.parse(plaintext) as unknown;
      out.push({
        type: "direct_signal",
        event,
        encMode,
        parsedEnvelope,
      });
    } catch {
      // Игнорируем
    }
  }
}

self.onmessage = (ev: MessageEvent<NostrWorkerInMessage>) => {
  const msg = ev.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "reset") {
    activeSessionGen = msg.sessionGen;
    secretKey = null;
    selfPubkey = "";
    selfPubkeyLower = "";
    selfUserId = "";
    selfBootstrapKey = null;
    friendHashToId.clear();
    statusKeyCache.clear();
    conversationKeyCache.clear();
    seenEventIds.clear();
    return;
  }

  if (msg.type === "config") {
    activeSessionGen = msg.sessionGen;
    secretKey = hexToBytes(msg.secretKeyHex);
    selfPubkey = msg.selfPubkey;
    selfPubkeyLower = msg.selfPubkey.toLowerCase();
    selfUserId = msg.selfUserId;
    selfBootstrapKey = sha256Bytes(
      `sparta:v2:bootstrap-key:${normalizeId(selfUserId)}`
    );
    conversationKeyCache.clear();
    seenEventIds.clear();
    friendHashToId.clear();
    for (const [h, uid] of msg.friendHashToId) {
      friendHashToId.set(h, uid);
    }
    return;
  }

  if (msg.type === "sync_friends") {
    friendHashToId.clear();
    for (const [h, uid] of msg.friendHashToId) {
      friendHashToId.set(h, uid);
    }
    return;
  }

  if (msg.type === "mark_seen") {
    rememberSeenEventId(msg.eventId);
    return;
  }

  if (msg.type === "raw_batch") {
    if (msg.sessionGen !== activeSessionGen) return;
    const items: NostrWorkerProcessedItem[] = [];
    for (const frame of msg.frames) {
      processRawFrame(frame.relayUrl, frame.raw, items);
    }
    if (items.length > 0) {
      const response: NostrWorkerOutMessage = {
        type: "batch_result",
        sessionGen: msg.sessionGen,
        items,
      };
      self.postMessage(response);
    }
  }
};
