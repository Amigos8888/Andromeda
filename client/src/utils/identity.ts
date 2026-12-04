import * as nip19 from "nostr-tools/nip19";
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
export function ensureProfileKeys(raw: Partial<UserProfile> | null | undefined): UserProfile | null {
  if (!raw || typeof raw !== "object") return null;
  const userId = typeof raw.userId === "string" ? raw.userId.trim() : "";
  const nickname = typeof raw.nickname === "string" ? raw.nickname.trim() : "";
  if (!userId || !nickname) return null;
  let secretHex = typeof raw.nostrSecretKeyHex === "string" ? raw.nostrSecretKeyHex.trim() : "";
  let pubkey = typeof raw.nostrPubkey === "string" ? raw.nostrPubkey.trim() : "";

  if (
    secretHex.length !== 64 ||
    !/^[0-9a-f]{64}$/i.test(secretHex) ||
    pubkey.length !== 64
  ) {
    const sk = generateSecretKey();
    secretHex = bytesToHex(sk);
    pubkey = getPublicKey(sk);
  } else {
    try {
      secretHex = secretHex.toLowerCase();
      pubkey = getPublicKey(hexToBytes(secretHex));
    } catch {
      const sk = generateSecretKey();
      secretHex = bytesToHex(sk);
      pubkey = getPublicKey(sk);
    }
  }

  return {
    userId,
    nickname: nickname.slice(0, 24),
    avatarColor:
      typeof raw.avatarColor === "string" && raw.avatarColor.trim()
        ? raw.avatarColor
        : "#3b82f6",
    avatarUrl:
      typeof raw.avatarUrl === "string" && raw.avatarUrl.trim()
        ? raw.avatarUrl
        : undefined,
    about: typeof raw.about === "string" ? raw.about.slice(0, 180) : undefined,
    nostrSecretKeyHex: secretHex,
    nostrPubkey: pubkey,
    createdAt:
      typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)
        ? raw.createdAt
        : Date.now(),
  };
}

export function encodeNsec(secretKeyHex: string): string {
  try {
    return nip19.nsecEncode(hexToBytes(secretKeyHex));
  } catch {
    return secretKeyHex;
  }
}

export function encodeNpub(pubkeyHex: string): string {
  try {
    return nip19.npubEncode(pubkeyHex.trim().toLowerCase());
  } catch {
    return pubkeyHex;
  }
}

export function formatLastSeen(ts: number | null): string {
  if (!ts || !Number.isFinite(ts)) {
    return "Давно не был(а) в сети";
  }
  const diffMs = Math.max(0, Date.now() - ts);
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return "Был(а) в сети только что";
  if (diffMin < 60) return `Был(а) в сети ${diffMin} мин назад`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `Был(а) в сети ${diffHours} ч назад`;
  const date = new Date(ts);
  const day = date.toLocaleDateString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
  });
  const time = date.toLocaleTimeString("ru-RU", {
    hour: "2-digit",
    minute: "2-digit",
  });
  return `Был(а) в сети ${day} в ${time}`;
}

export function parseSecretKeyInput(rawInput: string): {
  secretKeyHex: string;
  pubkey: string;
  nsec: string;
} {
  const cleaned = rawInput.trim();
  if (!cleaned) {
    throw new Error("Введите секретный ключ nsec1... или 64-символьный hex");
  }

  let secretBytes: Uint8Array;
  if (/^nsec1[0-9a-z]+$/i.test(cleaned)) {
    try {
      const decoded = nip19.decode(cleaned.toLowerCase());
      if (decoded.type !== "nsec" || !(decoded.data instanceof Uint8Array)) {
        throw new Error("Неверный формат ключа nsec");
      }
      secretBytes = decoded.data;
    } catch {
      throw new Error("Некорректный ключ nsec1... — проверьте правильность копирования");
    }
  } else if (/^[0-9a-f]{64}$/i.test(cleaned)) {
    secretBytes = hexToBytes(cleaned.toLowerCase());
  } else {
    throw new Error(
      "Ключ должен начинаться с nsec1... или состоять из 64 hex-символов"
    );
  }

  try {
    const secretKeyHex = bytesToHex(secretBytes);
    const pubkey = getPublicKey(secretBytes);
    const nsec = nip19.nsecEncode(secretBytes);
    return { secretKeyHex, pubkey, nsec };
  } catch {
    throw new Error("Не удалось проверить криптографический ключ Nostr");
  }
}

export function createProfileFromSecretKey(
  secretKeyHex: string,
  pubkey: string
): UserProfile {
  const numericSeed = Number.parseInt(pubkey.slice(0, 6), 16) || 1000;
  const tagNum = 1000 + (numericSeed % 9000);
  const color =
    AVATAR_PALETTE[numericSeed % AVATAR_PALETTE.length] ?? "#3b82f6";
  const defaultName = `User_${pubkey.slice(0, 6)}`;

  return {
    userId: `${defaultName}#${tagNum}`,
    nickname: defaultName,
    avatarColor: color,
    nostrSecretKeyHex: secretKeyHex,
    nostrPubkey: pubkey,
    createdAt: Date.now(),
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
