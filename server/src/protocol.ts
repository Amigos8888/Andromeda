export const MAX_ROOM_PARTICIPANTS = 6;
export const MAX_FRIENDS_SYNC = 200;
export const MAX_MESSAGE_BYTES = 65_536;
export const CALL_INVITE_TTL_MS = 45_000;

export const USER_ID_REGEX = /^[\p{L}\p{N}_-]{2,24}#\d{4}$/u;
export const HEX_COLOR_REGEX = /^#[0-9a-fA-F]{6}$/;

export type PresenceStatus = "offline" | "online" | "in_call" | "dnd";
export type OnlineStatus = Exclude<PresenceStatus, "offline">;
export type SignalScope = "call" | "dm";

export interface PeerProfile {
  userId: string;
  nickname: string;
  avatarColor: string;
}

export interface MediaState {
  muted: boolean;
  deafened: boolean;
  screenSharing: boolean;
}

export interface PeerPresence extends PeerProfile {
  status: PresenceStatus;
  roomId: string | null;
  known: boolean;
  lastSeenAt: number | null;
}

export interface RoomParticipant extends PeerProfile, MediaState {
  joinedAt: number;
}

export interface SessionAttachment extends PeerProfile, MediaState {
  status: OnlineStatus;
  roomId: string | null;
  connectedAt: number;
}

export interface RTCSessionDescriptionPayload {
  type: "offer" | "answer" | "pranswer" | "rollback";
  sdp: string;
}

export interface RTCIceCandidatePayload {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

export type ClientMessage =
  | { type: "heartbeat" }
  | { type: "sync_friends"; friendIds: string[] }
  | { type: "friend_add"; targetId: string }
  | { type: "friend_remove"; targetId: string }
  | {
      type: "profile_update";
      nickname: string;
      avatarColor: string;
      status?: "online" | "dnd";
    }
  | { type: "call_initiate"; targetIds: string[] }
  | { type: "call_invite"; roomId: string; targetId: string }
  | { type: "call_accept"; roomId: string }
  | { type: "call_decline"; roomId: string; reason?: "declined" | "busy" }
  | { type: "call_cancel"; roomId: string; targetId?: string }
  | { type: "room_leave"; roomId: string }
  | {
      type: "media_state_update";
      muted: boolean;
      deafened: boolean;
      screenSharing: boolean;
    }
  | {
      type: "rtc_offer";
      scope: SignalScope;
      roomId?: string;
      targetId: string;
      sdp: RTCSessionDescriptionPayload;
    }
  | {
      type: "rtc_answer";
      scope: SignalScope;
      roomId?: string;
      targetId: string;
      sdp: RTCSessionDescriptionPayload;
    }
  | {
      type: "rtc_ice";
      scope: SignalScope;
      roomId?: string;
      targetId: string;
      candidate: RTCIceCandidatePayload;
    }
  | { type: "dm_peer_request"; targetId: string };

export type ServerMessage =
  | {
      type: "welcome";
      self: SessionAttachment;
      maxRoomParticipants: number;
      serverTime: number;
    }
  | { type: "presence_snapshot"; friends: PeerPresence[] }
  | { type: "presence_update"; peer: PeerPresence }
  | { type: "friend_added"; peer: PeerPresence }
  | { type: "friend_added_by"; from: PeerProfile }
  | {
      type: "room_joined";
      roomId: string;
      participants: RoomParticipant[];
      pendingTargets: string[];
    }
  | { type: "room_peer_joined"; roomId: string; peer: RoomParticipant }
  | { type: "room_peer_left"; roomId: string; userId: string }
  | {
      type: "peer_media_state";
      roomId: string;
      userId: string;
      muted: boolean;
      deafened: boolean;
      screenSharing: boolean;
    }
  | {
      type: "call_incoming";
      roomId: string;
      from: PeerProfile;
      participants: RoomParticipant[];
      expiresAt: number;
    }
  | {
      type: "call_ringing";
      roomId: string;
      targetId: string;
      status: "ringing" | "offline" | "busy" | "already_in_room";
    }
  | {
      type: "call_declined";
      roomId: string;
      targetId: string;
      reason: "declined" | "busy" | "timeout";
    }
  | { type: "call_cancelled"; roomId: string; fromUserId: string }
  | {
      type: "rtc_offer";
      scope: SignalScope;
      roomId?: string;
      fromId: string;
      sdp: RTCSessionDescriptionPayload;
    }
  | {
      type: "rtc_answer";
      scope: SignalScope;
      roomId?: string;
      fromId: string;
      sdp: RTCSessionDescriptionPayload;
    }
  | {
      type: "rtc_ice";
      scope: SignalScope;
      roomId?: string;
      fromId: string;
      candidate: RTCIceCandidatePayload;
    }
  | { type: "dm_peer_request"; from: PeerProfile }
  | { type: "heartbeat_ack"; serverTime: number }
  | { type: "error"; code: string; message: string };

export function isValidUserId(value: unknown): value is string {
  return typeof value === "string" && USER_ID_REGEX.test(value.trim());
}

export function sanitizeNickname(raw: unknown, fallbackUserId: string): string {
  if (typeof raw === "string") {
    const cleaned = raw.trim().replace(/\s+/g, " ").slice(0, 24);
    if (cleaned.length >= 2) {
      return cleaned;
    }
  }
  const hashIdx = fallbackUserId.lastIndexOf("#");
  return hashIdx > 0 ? fallbackUserId.slice(0, hashIdx) : fallbackUserId;
}

export function sanitizeAvatarColor(raw: unknown): string {
  if (typeof raw === "string" && HEX_COLOR_REGEX.test(raw)) {
    return raw.toLowerCase();
  }
  return "#3b82f6";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSignalScope(value: unknown): value is SignalScope {
  return value === "call" || value === "dm";
}

function isNonEmptyString(value: unknown, maxLen = 128): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLen;
}

function parseSdpPayload(value: unknown): RTCSessionDescriptionPayload | null {
  if (!isRecord(value)) return null;
  const { type, sdp } = value;
  if (
    type !== "offer" &&
    type !== "answer" &&
    type !== "pranswer" &&
    type !== "rollback"
  ) {
    return null;
  }
  if (typeof sdp !== "string" || sdp.length > 48_000) {
    return null;
  }
  return { type, sdp };
}

function parseIceCandidatePayload(value: unknown): RTCIceCandidatePayload | null {
  if (!isRecord(value)) return null;
  const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = value;
  if (typeof candidate !== "string" || candidate.length > 4_096) {
    return null;
  }
  if (sdpMid !== undefined && sdpMid !== null && typeof sdpMid !== "string") {
    return null;
  }
  if (
    sdpMLineIndex !== undefined &&
    sdpMLineIndex !== null &&
    typeof sdpMLineIndex !== "number"
  ) {
    return null;
  }
  if (
    usernameFragment !== undefined &&
    usernameFragment !== null &&
    typeof usernameFragment !== "string"
  ) {
    return null;
  }
  return {
    candidate,
    sdpMid: sdpMid ?? null,
    sdpMLineIndex: sdpMLineIndex ?? null,
    usernameFragment: usernameFragment ?? null,
  };
}

export function parseClientMessage(raw: string): ClientMessage | null {
  if (raw.length > MAX_MESSAGE_BYTES) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!isRecord(parsed) || typeof parsed.type !== "string") {
    return null;
  }

  switch (parsed.type) {
    case "heartbeat":
      return { type: "heartbeat" };

    case "sync_friends": {
      if (!Array.isArray(parsed.friendIds)) return null;
      const validIds: string[] = [];
      const seen = new Set<string>();
      for (const item of parsed.friendIds) {
        if (validIds.length >= MAX_FRIENDS_SYNC) break;
        if (isValidUserId(item)) {
          const normalized = item.trim();
          if (!seen.has(normalized)) {
            seen.add(normalized);
            validIds.push(normalized);
          }
        }
      }
      return { type: "sync_friends", friendIds: validIds };
    }

    case "friend_add": {
      if (!isValidUserId(parsed.targetId)) return null;
      return { type: "friend_add", targetId: parsed.targetId.trim() };
    }

    case "friend_remove": {
      if (!isValidUserId(parsed.targetId)) return null;
      return { type: "friend_remove", targetId: parsed.targetId.trim() };
    }

    case "profile_update": {
      if (typeof parsed.nickname !== "string") return null;
      const nickname = parsed.nickname.trim().replace(/\s+/g, " ").slice(0, 24);
      if (nickname.length < 2) return null;
      const avatarColor = sanitizeAvatarColor(parsed.avatarColor);
      const status =
        parsed.status === "online" || parsed.status === "dnd"
          ? parsed.status
          : undefined;
      return { type: "profile_update", nickname, avatarColor, status };
    }

    case "call_initiate": {
      if (!Array.isArray(parsed.targetIds)) return null;
      const targetIds: string[] = [];
      const seen = new Set<string>();
      for (const id of parsed.targetIds) {
        if (targetIds.length >= MAX_ROOM_PARTICIPANTS - 1) break;
        if (isValidUserId(id)) {
          const normalized = id.trim();
          if (!seen.has(normalized)) {
            seen.add(normalized);
            targetIds.push(normalized);
          }
        }
      }
      if (targetIds.length === 0) return null;
      return { type: "call_initiate", targetIds };
    }

    case "call_invite": {
      if (!isNonEmptyString(parsed.roomId, 64) || !isValidUserId(parsed.targetId)) {
        return null;
      }
      return {
        type: "call_invite",
        roomId: parsed.roomId,
        targetId: parsed.targetId.trim(),
      };
    }

    case "call_accept": {
      if (!isNonEmptyString(parsed.roomId, 64)) return null;
      return { type: "call_accept", roomId: parsed.roomId };
    }

    case "call_decline": {
      if (!isNonEmptyString(parsed.roomId, 64)) return null;
      const reason =
        parsed.reason === "busy" || parsed.reason === "declined"
          ? parsed.reason
          : "declined";
      return { type: "call_decline", roomId: parsed.roomId, reason };
    }

    case "call_cancel": {
      if (!isNonEmptyString(parsed.roomId, 64)) return null;
      const targetId = isValidUserId(parsed.targetId)
        ? parsed.targetId.trim()
        : undefined;
      return { type: "call_cancel", roomId: parsed.roomId, targetId };
    }

    case "room_leave": {
      if (!isNonEmptyString(parsed.roomId, 64)) return null;
      return { type: "room_leave", roomId: parsed.roomId };
    }

    case "media_state_update": {
      if (
        typeof parsed.muted !== "boolean" ||
        typeof parsed.deafened !== "boolean" ||
        typeof parsed.screenSharing !== "boolean"
      ) {
        return null;
      }
      return {
        type: "media_state_update",
        muted: parsed.muted,
        deafened: parsed.deafened,
        screenSharing: parsed.screenSharing,
      };
    }

    case "rtc_offer": {
      if (!isSignalScope(parsed.scope) || !isValidUserId(parsed.targetId)) {
        return null;
      }
      const sdp = parseSdpPayload(parsed.sdp);
      if (!sdp) return null;
      const roomId = isNonEmptyString(parsed.roomId, 64)
        ? parsed.roomId
        : undefined;
      if (parsed.scope === "call" && !roomId) return null;
      return {
        type: "rtc_offer",
        scope: parsed.scope,
        roomId,
        targetId: parsed.targetId.trim(),
        sdp,
      };
    }

    case "rtc_answer": {
      if (!isSignalScope(parsed.scope) || !isValidUserId(parsed.targetId)) {
        return null;
      }
      const sdp = parseSdpPayload(parsed.sdp);
      if (!sdp) return null;
      const roomId = isNonEmptyString(parsed.roomId, 64)
        ? parsed.roomId
        : undefined;
      if (parsed.scope === "call" && !roomId) return null;
      return {
        type: "rtc_answer",
        scope: parsed.scope,
        roomId,
        targetId: parsed.targetId.trim(),
        sdp,
      };
    }

    case "rtc_ice": {
      if (!isSignalScope(parsed.scope) || !isValidUserId(parsed.targetId)) {
        return null;
      }
      const candidate = parseIceCandidatePayload(parsed.candidate);
      if (!candidate) return null;
      const roomId = isNonEmptyString(parsed.roomId, 64)
        ? parsed.roomId
        : undefined;
      if (parsed.scope === "call" && !roomId) return null;
      return {
        type: "rtc_ice",
        scope: parsed.scope,
        roomId,
        targetId: parsed.targetId.trim(),
        candidate,
      };
    }

    case "dm_peer_request": {
      if (!isValidUserId(parsed.targetId)) return null;
      return { type: "dm_peer_request", targetId: parsed.targetId.trim() };
    }

    default:
      return null;
  }
}
