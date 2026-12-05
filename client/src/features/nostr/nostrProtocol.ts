import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8Encoder } from "nostr-tools/utils";

/**
 * Единые константы протокола Nostr и чистые крипто-хелперы (без DOM-зависимостей),
 * общие для основного потока (`nostrSignaling.ts`) и фонового воркера (`nostrCryptoWorker.ts`).
 */
export const SPARTA_EVENT_KIND = 24242; // NIP-01 Ephemeral Event (мгновенный fan-out)
export const PROFILE_EVENT_KIND = 0; // NIP-01 Replaceable Metadata Event (picture / name)
export const CONTACTS_EVENT_KIND = 3; // NIP-02 Contact List (резервная копия списка друзей)
export const CONTACTS_SET_EVENT_KIND = 30000; // NIP-51 Follow Set
export const CONTACTS_SET_D_TAG = "andromeda-friends";
export const FRIEND_RELATION_EVENT_KIND = 30078; // NIP-78 Lamport CRDT friend edges
export const FRIEND_RELATION_TAG = "andromeda-fr-v1";
export const HISTORY_SYNC_EVENT_KIND = 4444; // Self-NIP-44 encrypted history backup
export const HISTORY_SYNC_TAG = "andromeda-history-v1";

export const INBOX_SUB_ID = "sparta-inbox";
export const STATUS_SUB_ID = "sparta-status";
export const LOOKUP_SUB_PREFIX = "sparta-lookup-";
export const APP_UPDATE_SUB_ID = "sparta-app-update";
export const APP_UPDATE_TAG = "andromeda-app-update";
export const PING_SUB_ID = "sparta-ping";

// INVARIANT: Official CI release announcer pubkey (64-hex) for app:update_available verification (Audit 10.3).
// When set to a non-empty 64-hex key, any app:update_available event signed by another pubkey MUST be dropped.
export const OFFICIAL_RELEASE_ANNOUNCER_PUBKEY = "";

export const EVENT_MAX_AGE_SEC = 120;

export function normalizeId(userId: string): string {
  return userId.trim().toLowerCase();
}

export function isValidHexPubkey(raw: string | undefined | null): raw is string {
  return typeof raw === "string" && /^[0-9a-f]{64}$/i.test(raw.trim());
}

export function isTrustedReleaseAnnouncerPubkey(
  pubkey: string | undefined | null
): boolean {
  if (!isValidHexPubkey(pubkey)) return false;
  const pinned = OFFICIAL_RELEASE_ANNOUNCER_PUBKEY.trim().toLowerCase();
  if (!pinned) {
    // Совместимость с v4.1.0 до прописывания постоянного ключа NOSTR_RELEASE_BOT_NSEC в GitHub Secrets
    return true;
  }
  return pubkey.trim().toLowerCase() === pinned;
}

export function sha256Bytes(text: string): Uint8Array {
  return sha256(utf8Encoder.encode(text));
}

export function sha256Hex(text: string): string {
  return bytesToHex(sha256Bytes(text));
}

export function inboxTagHash(userId: string): string {
  return sha256Hex(`sparta:v2:inbox:${normalizeId(userId)}`);
}

export function statusTagHash(userId: string): string {
  return sha256Hex(`sparta:v2:status:${normalizeId(userId)}`);
}

export function bootstrapEncryptionKey(userId: string): Uint8Array {
  return sha256Bytes(`sparta:v2:bootstrap-key:${normalizeId(userId)}`);
}

export function statusEncryptionKey(userId: string): Uint8Array {
  return sha256Bytes(`sparta:v2:status-key:${normalizeId(userId)}`);
}
