import * as nip19 from "nostr-tools/nip19";
import { USER_ID_REGEX, type PeerProfile } from "../../types/signaling";

export const USER_DIRECTORY_EVENT_KIND = 30078;
export const USER_DIRECTORY_D_TAG = "andromeda-directory-v1";
export const USER_DIRECTORY_TAG = "andromeda-directory";
export const FRIEND_RELATION_EVENT_KIND = 30078;
export const FRIEND_RELATION_TAG = "andromeda-fr-v1";
export const CALLSIGN_TAG_PREFIX = "andromeda-id:";

export type FriendRelationAction =
  | "request"
  | "accept"
  | "reject"
  | "cancel"
  | "unfriend";

export type DerivedFriendRelationState =
  | "none"
  | "outgoing_pending"
  | "incoming_pending"
  | "friends";

export interface FriendPeerSnapshot {
  userId: string;
  nickname: string;
  avatarColor: string;
  avatarUrl?: string;
  about?: string;
  nostrPubkey: string;
}

export interface FriendActionPayload {
  v: 1;
  action: FriendRelationAction;
  actionId: string;
  lamport: number;
  seenPeerLamport: number;
  ts: number;
  from: FriendPeerSnapshot;
  to: {
    userId: string;
    nickname: string;
    avatarColor?: string;
    avatarUrl?: string;
    about?: string;
    nostrPubkey: string;
  };
}

export interface FriendActionEdge {
  action: FriendRelationAction;
  actionId: string;
  lamport: number;
  seenPeerLamport: number;
  ts: number;
  createdAtSec: number;
  authorPubkey: string;
  peerPubkey: string;
  peer: FriendPeerSnapshot;
}

export interface PeerRelationEdges {
  peerPubkey: string;
  myEdge: FriendActionEdge | null;
  peerEdge: FriendActionEdge | null;
}

export interface FriendRequestEntry {
  peerPubkey: string;
  userId: string;
  nickname: string;
  avatarColor: string;
  avatarUrl?: string;
  about?: string;
  direction: "incoming" | "outgoing";
  status: "pending";
  actionId: string;
  lamport: number;
  ts: number;
  queuedOffline?: boolean;
}

export interface QueuedFriendAction {
  peerPubkey: string;
  action: FriendRelationAction;
  actionId: string;
  lamport: number;
  seenPeerLamport: number;
  ts: number;
  target: FriendPeerSnapshot;
}

export interface ResolvedUserProfile {
  userId: string;
  nickname: string;
  avatarColor: string;
  avatarUrl?: string;
  about?: string;
  nostrPubkey: string;
  source: "directory" | "profile" | "presence" | "local";
}

export type ParsedFriendSearchQuery =
  | { kind: "empty" }
  | { kind: "callsign"; raw: string; normalized: string }
  | { kind: "pubkey"; raw: string; pubkey: string }
  | { kind: "invalid"; raw: string };

export const USER_NOT_FOUND_MESSAGE = "Такого пользователя не существует";

export function normalizeCallsign(raw: string): string {
  return raw.trim().toLowerCase();
}

export function buildCallsignTag(userId: string): string {
  return `${CALLSIGN_TAG_PREFIX}${normalizeCallsign(userId)}`;
}

export function buildFriendRelationDTag(peerPubkey: string): string {
  return `${FRIEND_RELATION_TAG}:${peerPubkey.trim().toLowerCase()}`;
}

export function isValidHexPubkey(raw: string | undefined | null): raw is string {
  return typeof raw === "string" && /^[0-9a-f]{64}$/i.test(raw.trim());
}

/**
 * Разбирает ввод поиска друга:
 * - удаляет пробелы по краям;
 * - поддерживает позывной Ник#цифры без учёта регистра;
 * - поддерживает прямой npub1... и 64-символьный hex публичный ключ;
 * - всё остальное (ввод без #цифр, опечатка формата, битый npub) считает невалидным.
 */
export function parseFriendSearchInput(rawInput: string): ParsedFriendSearchQuery {
  const cleaned = rawInput.trim();
  if (!cleaned) {
    return { kind: "empty" };
  }

  if (/^npub1[0-9a-z]+$/i.test(cleaned)) {
    try {
      const decoded = nip19.decode(cleaned.toLowerCase());
      if (
        decoded.type === "npub" &&
        typeof decoded.data === "string" &&
        isValidHexPubkey(decoded.data)
      ) {
        return {
          kind: "pubkey",
          raw: cleaned,
          pubkey: decoded.data.toLowerCase(),
        };
      }
    } catch {
      return { kind: "invalid", raw: cleaned };
    }
    return { kind: "invalid", raw: cleaned };
  }

  if (isValidHexPubkey(cleaned)) {
    return {
      kind: "pubkey",
      raw: cleaned,
      pubkey: cleaned.toLowerCase(),
    };
  }

  if (USER_ID_REGEX.test(cleaned)) {
    return {
      kind: "callsign",
      raw: cleaned,
      normalized: normalizeCallsign(cleaned),
    };
  }

  return { kind: "invalid", raw: cleaned };
}

export function isValidFriendRelationAction(
  value: unknown
): value is FriendRelationAction {
  return (
    value === "request" ||
    value === "accept" ||
    value === "reject" ||
    value === "cancel" ||
    value === "unfriend"
  );
}

export function isValidFriendActionPayload(
  raw: unknown
): raw is FriendActionPayload {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Partial<FriendActionPayload>;
  if (obj.v !== 1) return false;
  if (!isValidFriendRelationAction(obj.action)) return false;
  if (typeof obj.actionId !== "string" || !obj.actionId.trim()) return false;
  if (
    typeof obj.lamport !== "number" ||
    !Number.isFinite(obj.lamport) ||
    obj.lamport < 1
  ) {
    return false;
  }
  if (typeof obj.ts !== "number" || !Number.isFinite(obj.ts) || obj.ts <= 0) {
    return false;
  }
  if (!obj.from || typeof obj.from !== "object") return false;
  if (!obj.to || typeof obj.to !== "object") return false;
  if (
    typeof obj.from.userId !== "string" ||
    !obj.from.userId.trim() ||
    !isValidHexPubkey(obj.from.nostrPubkey)
  ) {
    return false;
  }
  if (
    typeof obj.to.userId !== "string" ||
    !obj.to.userId.trim() ||
    !isValidHexPubkey(obj.to.nostrPubkey)
  ) {
    return false;
  }
  return true;
}

/**
 * Сравнивает два ребра действий по (lamport, ts, createdAtSec, authorPubkey).
 * Возвращает > 0 если `a` новее `b`, < 0 если `b` новее `a`, 0 если равны.
 */
export function compareFriendEdges(
  a: FriendActionEdge,
  b: FriendActionEdge
): number {
  if (a.lamport !== b.lamport) return a.lamport - b.lamport;
  if (a.ts !== b.ts) return a.ts - b.ts;
  if (a.createdAtSec !== b.createdAtSec) {
    return a.createdAtSec - b.createdAtSec;
  }
  if (a.actionId !== b.actionId) {
    return a.actionId.localeCompare(b.actionId);
  }
  return a.authorPubkey.localeCompare(b.authorPubkey);
}

export function shouldReplaceEdge(
  existing: FriendActionEdge | null,
  incoming: FriendActionEdge
): boolean {
  if (!existing) return true;
  if (existing.actionId === incoming.actionId) return false;
  return compareFriendEdges(incoming, existing) > 0;
}

/**
 * Чистый детерминированный конечный автомат дружбы (CRDT с часами Лампорта).
 * Не зависит от рассинхрона часов между ПК и Android, корректно обрабатывает:
 * - обратную совместимость с друзьями из v1.4.6 (`isLegacyFriend`);
 * - отправку, отмену, отклонение и повторную отправку заявки;
 * - принятие заявки и взаимное добавление;
 * - встречную (одновременную) заявку A->B + B->A с авто-подтверждением дружбы;
 * - взаимное удаление из друзей с возможностью повторной заявки в будущем.
 */
export function deriveRelationState(
  edges: PeerRelationEdges | null | undefined,
  isLegacyFriend: boolean
): DerivedFriendRelationState {
  const myEdge = edges?.myEdge ?? null;
  const peerEdge = edges?.peerEdge ?? null;

  if (!myEdge && !peerEdge) {
    return isLegacyFriend ? "friends" : "none";
  }

  // Встречная заявка: обе стороны отправили "request", не зная о более свежей заявке друг друга
  if (myEdge?.action === "request" && peerEdge?.action === "request") {
    const mySeenPeer = myEdge.seenPeerLamport ?? 0;
    const peerSeenMe = peerEdge.seenPeerLamport ?? 0;
    if (myEdge.lamport > peerSeenMe && peerEdge.lamport > mySeenPeer) {
      return "friends";
    }
    return compareFriendEdges(myEdge, peerEdge) >= 0
      ? "outgoing_pending"
      : "incoming_pending";
  }

  let dominant: FriendActionEdge;
  let dominantIsMine: boolean;
  if (myEdge && peerEdge) {
    if (compareFriendEdges(myEdge, peerEdge) >= 0) {
      dominant = myEdge;
      dominantIsMine = true;
    } else {
      dominant = peerEdge;
      dominantIsMine = false;
    }
  } else if (myEdge) {
    dominant = myEdge;
    dominantIsMine = true;
  } else {
    dominant = peerEdge as FriendActionEdge;
    dominantIsMine = false;
  }

  switch (dominant.action) {
    case "accept":
      return "friends";
    case "request":
      return dominantIsMine ? "outgoing_pending" : "incoming_pending";
    case "reject":
    case "cancel":
    case "unfriend":
      return "none";
  }
}

export function extractLatestPeerSnapshot(
  edges: PeerRelationEdges | null | undefined
): FriendPeerSnapshot | null {
  if (!edges) return null;
  const myEdge = edges.myEdge;
  const peerEdge = edges.peerEdge;
  if (peerEdge && myEdge) {
    const latest = compareFriendEdges(peerEdge, myEdge) >= 0 ? peerEdge : myEdge;
    return {
      userId: peerEdge.peer.userId || myEdge.peer.userId,
      nickname:
        latest.peer.nickname || peerEdge.peer.nickname || myEdge.peer.nickname,
      avatarColor:
        peerEdge.peer.avatarColor || myEdge.peer.avatarColor || "#3b82f6",
      avatarUrl: peerEdge.peer.avatarUrl ?? myEdge.peer.avatarUrl,
      about: peerEdge.peer.about ?? myEdge.peer.about,
      nostrPubkey: edges.peerPubkey,
    };
  }
  return (peerEdge ?? myEdge)?.peer ?? null;
}

export function toPeerProfileSnapshot(
  profile: PeerProfile & { nostrPubkey: string }
): FriendPeerSnapshot {
  return {
    userId: profile.userId,
    nickname: profile.nickname || (profile.userId.split("#")[0] ?? profile.userId),
    avatarColor: profile.avatarColor || "#3b82f6",
    avatarUrl: profile.avatarUrl,
    about: profile.about,
    nostrPubkey: profile.nostrPubkey.toLowerCase(),
  };
}

export function sanitizePersistedEdgesMap(
  raw: unknown
): Record<string, PeerRelationEdges> {
  const out: Record<string, PeerRelationEdges> = {};
  if (!raw || typeof raw !== "object") return out;

  const sanitizeEdge = (
    item: unknown,
    expectedPeerPk: string
  ): FriendActionEdge | null => {
    if (!item || typeof item !== "object") return null;
    const e = item as Partial<FriendActionEdge>;
    if (
      !isValidFriendRelationAction(e.action) ||
      typeof e.actionId !== "string" ||
      !e.actionId.trim() ||
      typeof e.lamport !== "number" ||
      !Number.isFinite(e.lamport) ||
      e.lamport < 1 ||
      typeof e.ts !== "number" ||
      !Number.isFinite(e.ts) ||
      !isValidHexPubkey(e.authorPubkey) ||
      !e.peer ||
      typeof e.peer !== "object" ||
      typeof e.peer.userId !== "string" ||
      !e.peer.userId.trim()
    ) {
      return null;
    }
    return {
      action: e.action,
      actionId: e.actionId,
      lamport: Math.floor(e.lamport),
      seenPeerLamport:
        typeof e.seenPeerLamport === "number" &&
        Number.isFinite(e.seenPeerLamport) &&
        e.seenPeerLamport >= 0
          ? Math.floor(e.seenPeerLamport)
          : 0,
      ts: e.ts,
      createdAtSec:
        typeof e.createdAtSec === "number" && Number.isFinite(e.createdAtSec)
          ? Math.floor(e.createdAtSec)
          : Math.floor(e.ts / 1000),
      authorPubkey: e.authorPubkey.toLowerCase(),
      peerPubkey: expectedPeerPk,
      peer: {
        userId: e.peer.userId.trim(),
        nickname:
          typeof e.peer.nickname === "string" && e.peer.nickname.trim()
            ? e.peer.nickname.trim()
            : (e.peer.userId.split("#")[0] ?? e.peer.userId),
        avatarColor:
          typeof e.peer.avatarColor === "string" && e.peer.avatarColor.trim()
            ? e.peer.avatarColor.trim()
            : "#3b82f6",
        avatarUrl:
          typeof e.peer.avatarUrl === "string" && e.peer.avatarUrl.trim()
            ? e.peer.avatarUrl.trim()
            : undefined,
        about:
          typeof e.peer.about === "string" ? e.peer.about.slice(0, 180) : undefined,
        nostrPubkey: expectedPeerPk,
      },
    };
  };

  for (const [pk, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!isValidHexPubkey(pk) || !entry || typeof entry !== "object") continue;
    const normPk = pk.toLowerCase();
    const rec = entry as Partial<PeerRelationEdges>;
    const myEdge = sanitizeEdge(rec.myEdge, normPk);
    const peerEdge = sanitizeEdge(rec.peerEdge, normPk);
    if (!myEdge && !peerEdge) continue;
    out[normPk] = {
      peerPubkey: normPk,
      myEdge,
      peerEdge,
    };
  }
  return out;
}

export function sanitizePersistedQueuedActions(
  raw: unknown
): QueuedFriendAction[] {
  if (!Array.isArray(raw)) return [];
  const dedup = new Map<string, QueuedFriendAction>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const q = item as Partial<QueuedFriendAction>;
    if (
      !isValidHexPubkey(q.peerPubkey) ||
      !isValidFriendRelationAction(q.action) ||
      typeof q.actionId !== "string" ||
      !q.actionId.trim() ||
      typeof q.lamport !== "number" ||
      !Number.isFinite(q.lamport) ||
      q.lamport < 1 ||
      typeof q.ts !== "number" ||
      !Number.isFinite(q.ts) ||
      !q.target ||
      typeof q.target !== "object" ||
      typeof q.target.userId !== "string" ||
      !q.target.userId.trim()
    ) {
      continue;
    }
    const normPk = q.peerPubkey.toLowerCase();
    dedup.set(normPk, {
      peerPubkey: normPk,
      action: q.action,
      actionId: q.actionId,
      lamport: Math.floor(q.lamport),
      seenPeerLamport:
        typeof q.seenPeerLamport === "number" &&
        Number.isFinite(q.seenPeerLamport) &&
        q.seenPeerLamport >= 0
          ? Math.floor(q.seenPeerLamport)
          : 0,
      ts: q.ts,
      target: {
        userId: q.target.userId.trim(),
        nickname:
          typeof q.target.nickname === "string" && q.target.nickname.trim()
            ? q.target.nickname.trim()
            : (q.target.userId.split("#")[0] ?? q.target.userId),
        avatarColor:
          typeof q.target.avatarColor === "string" && q.target.avatarColor.trim()
            ? q.target.avatarColor.trim()
            : "#3b82f6",
        avatarUrl:
          typeof q.target.avatarUrl === "string" && q.target.avatarUrl.trim()
            ? q.target.avatarUrl.trim()
            : undefined,
        about:
          typeof q.target.about === "string"
            ? q.target.about.slice(0, 180)
            : undefined,
        nostrPubkey: normPk,
      },
    });
  }
  return Array.from(dedup.values());
}
