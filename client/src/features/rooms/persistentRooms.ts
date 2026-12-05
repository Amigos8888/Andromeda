import { isTauriRuntime } from "../../services/tauriBridge";
import type { FriendEntry, FriendRuntimePresence } from "../../types/app";
import { MAX_ROOM_PARTICIPANTS } from "../../types/signaling";
import { blackBox } from "../diagnostics/blackBox";

export const PERSISTENT_ROOM_MAX_PARTICIPANTS = MAX_ROOM_PARTICIPANTS;
export const SOLO_ROOM_TIMEOUT_MS = 180_000; // 3 минуты (180 секунд)
export const ROOM_HEARTBEAT_INTERVAL_MS = 10_000; // 10 секунд (быстрый ping/pong, Audit 5.4)
export const ROOM_PEER_HEARTBEAT_TIMEOUT_MS = 22_000; // ~2.2 цикла без pong при отсутствии ICE (Audit 5.4)
export const ROOM_PEER_ICE_FAILED_EVICT_MS = 14_000; // Ускоренная эвикция при ICE failed + тишине pong (Audit 5.4)
export const ROOM_PEER_HARD_TIMEOUT_MS = 50_000; // Жёсткий порог без единого pong
export const ROOM_CLOSED_SOLO_TIMEOUT_MESSAGE =
  "Разговор завершён, так как в комнате никого не осталось";

export type RoomClosedReason = "solo_timeout" | "empty" | "room_full";

export type PersistentRoomDiagnosticEvent =
  | "room_created"
  | "user_left"
  | "solo_timer_started"
  | "solo_timer_cancelled"
  | "user_rejoined"
  | "room_closed_solo_timeout";

export interface PersistentRoomRuntimeTimings {
  soloTimeoutMs: number;
  heartbeatIntervalMs: number;
  peerHeartbeatTimeoutMs: number;
  peerHardTimeoutMs: number;
}

declare global {
  interface Window {
    __ANDROMEDA_ROOM_TIMINGS__?: Partial<PersistentRoomRuntimeTimings>;
  }
}

/**
 * Возвращает тайминги постоянных комнат.
 * В боевой сборке Tauri жёстко зафиксированы: 180с solo timeout и 20с ping/pong.
 * В браузерной E2E-среде (Playwright) допускается переопределение через window.__ANDROMEDA_ROOM_TIMINGS__.
 */
export function getRoomRuntimeTimings(): PersistentRoomRuntimeTimings {
  const defaults: PersistentRoomRuntimeTimings = {
    soloTimeoutMs: SOLO_ROOM_TIMEOUT_MS,
    heartbeatIntervalMs: ROOM_HEARTBEAT_INTERVAL_MS,
    peerHeartbeatTimeoutMs: ROOM_PEER_HEARTBEAT_TIMEOUT_MS,
    peerHardTimeoutMs: ROOM_PEER_HARD_TIMEOUT_MS,
  };

  if (isTauriRuntime() || typeof window === "undefined") {
    return defaults;
  }

  const override = window.__ANDROMEDA_ROOM_TIMINGS__;
  if (!override || typeof override !== "object") {
    return defaults;
  }

  const pick = (val: unknown, fallback: number, min: number): number =>
    typeof val === "number" && Number.isFinite(val) && val >= min
      ? Math.round(val)
      : fallback;

  return {
    soloTimeoutMs: pick(override.soloTimeoutMs, defaults.soloTimeoutMs, 500),
    heartbeatIntervalMs: pick(
      override.heartbeatIntervalMs,
      defaults.heartbeatIntervalMs,
      300
    ),
    peerHeartbeatTimeoutMs: pick(
      override.peerHeartbeatTimeoutMs,
      defaults.peerHeartbeatTimeoutMs,
      800
    ),
    peerHardTimeoutMs: pick(
      override.peerHardTimeoutMs,
      defaults.peerHardTimeoutMs,
      1_200
    ),
  };
}

export interface ActiveRoomSummary {
  roomId: string;
  friends: FriendEntry[];
  knownParticipantIds: string[];
  participantCount: number;
  maxParticipants: number;
  isFull: boolean;
  canJoin: boolean;
}

function normUserId(userId: string): string {
  return userId.trim().toLowerCase();
}

/**
 * Группирует друзей в активных постоянных комнатах по `roomId`.
 * Исключает комнату, в которой уже находится сам пользователь.
 */
export function deriveActiveRoomsFromFriends(
  friends: FriendEntry[],
  currentActiveRoomId: string | null,
  presenceMap?: Record<string, FriendRuntimePresence>
): ActiveRoomSummary[] {
  const grouped = new Map<
    string,
    {
      friends: FriendEntry[];
      participantIds: Map<string, string>;
      reportedCount: number;
    }
  >();

  for (const friend of friends) {
    const runtime = presenceMap?.[normUserId(friend.userId)];
    const status = runtime ? runtime.status : friend.status;
    if (status === "offline") continue;
    const roomId = (runtime ? runtime.roomId : friend.roomId)?.trim();
    if (!roomId) continue;
    if (currentActiveRoomId && roomId === currentActiveRoomId) continue;

    let bucket = grouped.get(roomId);
    if (!bucket) {
      bucket = {
        friends: [],
        participantIds: new Map<string, string>(),
        reportedCount: 1,
      };
      grouped.set(roomId, bucket);
    }

    bucket.friends.push(friend);
    bucket.participantIds.set(normUserId(friend.userId), friend.userId);

    const participantIds = runtime
      ? runtime.roomParticipantIds
      : friend.roomParticipantIds;
    if (Array.isArray(participantIds)) {
      for (const rawId of participantIds) {
        if (typeof rawId !== "string") continue;
        const clean = rawId.trim();
        if (!clean) continue;
        const key = normUserId(clean);
        if (!bucket.participantIds.has(key)) {
          bucket.participantIds.set(key, clean);
        }
      }
    }

    const reportedCount = runtime
      ? runtime.roomParticipantCount
      : friend.roomParticipantCount;
    if (
      typeof reportedCount === "number" &&
      Number.isFinite(reportedCount) &&
      reportedCount > bucket.reportedCount
    ) {
      bucket.reportedCount = Math.floor(reportedCount);
    }
  }

  const rooms: ActiveRoomSummary[] = [];
  for (const [roomId, bucket] of grouped.entries()) {
    const participantCount = Math.max(
      1,
      Math.min(
        PERSISTENT_ROOM_MAX_PARTICIPANTS,
        Math.max(
          bucket.friends.length,
          bucket.participantIds.size,
          bucket.reportedCount
        )
      )
    );
    const isFull = participantCount >= PERSISTENT_ROOM_MAX_PARTICIPANTS;
    rooms.push({
      roomId,
      friends: bucket.friends,
      knownParticipantIds: Array.from(bucket.participantIds.values()),
      participantCount,
      maxParticipants: PERSISTENT_ROOM_MAX_PARTICIPANTS,
      isFull,
      canJoin: !isFull,
    });
  }

  rooms.sort((a, b) => b.participantCount - a.participantCount);
  return rooms;
}

export function getActiveRoomForFriend(
  friend: FriendEntry,
  allFriends: FriendEntry[],
  currentActiveRoomId: string | null,
  presenceMap?: Record<string, FriendRuntimePresence>
): ActiveRoomSummary | null {
  const runtime = presenceMap?.[normUserId(friend.userId)];
  const status = runtime ? runtime.status : friend.status;
  const roomId = runtime ? runtime.roomId : friend.roomId;
  if (status === "offline" || !roomId) return null;
  if (currentActiveRoomId && roomId === currentActiveRoomId) return null;
  const rooms = deriveActiveRoomsFromFriends(
    allFriends,
    currentActiveRoomId,
    presenceMap
  );
  return rooms.find((r) => r.roomId === roomId) ?? null;
}

/**
 * Форматирует остаток времени 3-минутного таймера одиночества в MM:SS.
 */
export function formatSoloCountdown(
  soloTimerEndsAt: number | null,
  nowMs: number
): string | null {
  if (soloTimerEndsAt === null) return null;
  const remainingSec = Math.max(0, Math.ceil((soloTimerEndsAt - nowMs) / 1000));
  const m = Math.floor(remainingSec / 60);
  const s = remainingSec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/**
 * Лёгкое логирование ключевых событий постоянной комнаты в «Чёрный ящик v2»
 * (нулевая нагрузка на CPU, фиксированные теги событий).
 */
export function logRoomDiagnostic(
  event: PersistentRoomDiagnosticEvent,
  details: Record<string, string | number | boolean | undefined>
): void {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(details)) {
    if (v === undefined || v === "") continue;
    parts.push(`${k}=${v}`);
  }
  const suffix = parts.length > 0 ? ` | ${parts.join(" ")}` : "";
  blackBox.logVoice("INFO", `${event}${suffix}`);
}
