import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { bytesToHex, hexToBytes } from "nostr-tools/utils";
import type { UserProfile } from "../types/app";

export const AVATAR_PALETTE = [
  "#3b82f6",
  "#10b981",
  "#8b5cf6",
  "#f59e0b",
  "#ec4899",
  "#06b6d4",
  "#ef4444",
  "#6366f1",
] as const;

export function sanitizeHandleBase(nickname: string): string {
  const cleaned = nickname
    .trim()
    .replace(/[^\p{L}\p{N}_-]/gu, "")
    .slice(0, 20);
  return cleaned.length >= 2 ? cleaned : "Andromeda";
}

export function generateUserProfile(
  nickname: string,
  avatarColor?: string
): UserProfile {
  const displayNick = nickname.trim().replace(/\s+/g, " ").slice(0, 24);
  const handleBase = sanitizeHandleBase(displayNick);
  const tagNum = Math.floor(1000 + Math.random() * 9000);
  const color =
    avatarColor ??
    AVATAR_PALETTE[Math.floor(Math.random() * AVATAR_PALETTE.length)] ??
    "#3b82f6";

  const secretKey = generateSecretKey();
  const nostrSecretKeyHex = bytesToHex(secretKey);
  const nostrPubkey = getPublicKey(secretKey);

  return {
    userId: `${handleBase}#${tagNum}`,
    nickname: displayNick.length >= 2 ? displayNick : handleBase,
    avatarColor: color,
    nostrSecretKeyHex,
    nostrPubkey,
    createdAt: Date.now(),
  };
}

/**
 * Гарантирует наличие криптографической пары ключей secp256k1 (Nostr / NIP-44)
 * при обновлении локального профиля со старых версий.
 */
export function ensureProfileKeys(raw: Partial<UserProfile>): UserProfile | null {
  if (!raw.userId || !raw.nickname) return null;
  let secretHex = raw.nostrSecretKeyHex;
  let pubkey = raw.nostrPubkey;

  if (!secretHex || secretHex.length !== 64 || !pubkey || pubkey.length !== 64) {
    const sk = generateSecretKey();
    secretHex = bytesToHex(sk);
    pubkey = getPublicKey(sk);
  } else {
    try {
      pubkey = getPublicKey(hexToBytes(secretHex));
    } catch {
      const sk = generateSecretKey();
      secretHex = bytesToHex(sk);
      pubkey = getPublicKey(sk);
    }
  }

  return {
    userId: raw.userId,
    nickname: raw.nickname,
    avatarColor: raw.avatarColor ?? "#3b82f6",
    nostrSecretKeyHex: secretHex,
    nostrPubkey: pubkey,
    createdAt: raw.createdAt ?? Date.now(),
  };
}

export function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) {
    return (parts[0] ?? "?").slice(0, 2).toUpperCase();
  }
  return `${(parts[0] ?? "")[0] ?? ""}${(parts[1] ?? "")[0] ?? ""}`.toUpperCase();
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

export function formatCallDuration(
  startedAt: number | null,
  now: number
): string {
  if (!startedAt) return "00:00";
  const totalSec = Math.max(0, Math.floor((now - startedAt) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return hrs > 0
    ? `${String(hrs).padStart(2, "0")}:${mm}:${ss}`
    : `${mm}:${ss}`;
}

export function formatTimeShort(ts: number): string {
  const date = new Date(ts);
  return date.toLocaleTimeString("ru-RU", {
    hour: "2-digit",
    minute: "2-digit",
  });
}
