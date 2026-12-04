import type { FriendActionPayload } from "../features/friends/friendProtocol";

export const MAX_ROOM_PARTICIPANTS = 6;
export const CALL_INVITE_TTL_MS = 30_000;
export const USER_ID_REGEX = /^[\p{L}\p{N}_-]{2,24}#\d{4}$/u;

export type PresenceStatus = "offline" | "online" | "in_call" | "dnd";
export type SignalScope = "call" | "dm";

export interface PeerProfile {
  userId: string;
  nickname: string;
  avatarColor: string;
  avatarUrl?: string;
  about?: string;
  currentGame?: string | null;
  nostrPubkey?: string;
}

export interface MediaState {
  muted: boolean;
  deafened: boolean;
  screenSharing: boolean;
}

export interface RoomParticipant extends PeerProfile, MediaState {
  joinedAt: number;
  sessionId?: string;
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

export interface StatusBeaconPayload {
  kind: "status_beacon" | "presence_ping";
  userId: string;
  nickname: string;
  avatarColor: string;
  avatarUrl?: string;
  avatarCleared?: boolean;
  about?: string;
  currentGame?: string | null;
  status: PresenceStatus;
  roomId: string | null;
  roomParticipantCount?: number;
  roomParticipantIds?: string[];
  ts: number;
}

export type DirectSignalBody =
  | {
      type: "presence_ping";
      from: PeerProfile;
      status: PresenceStatus;
      roomId: string | null;
      roomParticipantCount?: number;
      roomParticipantIds?: string[];
      currentGame?: string | null;
    }
  | {
      type: "presence_probe";
      from: PeerProfile;
      status: PresenceStatus;
      roomId: string | null;
      roomParticipantCount?: number;
      roomParticipantIds?: string[];
      currentGame?: string | null;
    }
  | {
      type: "presence_pong";
      from: PeerProfile;
      status: PresenceStatus;
      roomId: string | null;
      roomParticipantCount?: number;
      roomParticipantIds?: string[];
      currentGame?: string | null;
    }
  | {
      type: "call_invite";
      roomId: string;
      from: PeerProfile;
      participants: RoomParticipant[];
      expiresAt: number;
    }
  | {
      type: "call_incoming";
      roomId: string;
      from: PeerProfile;
      participants: RoomParticipant[];
      expiresAt: number;
    }
  | {
      type: "call_accept";
      roomId: string;
      peer: RoomParticipant;
    }
  | {
      type: "call_reject";
      roomId: string;
      reason: "declined" | "busy" | "timeout";
    }
  | {
      type: "call_decline";
      roomId: string;
      reason: "declined" | "busy" | "timeout";
    }
  | {
      type: "call_cancel";
      roomId: string;
    }
  | {
      type: "room_join";
      roomId: string;
      peer: RoomParticipant;
      sessionId: string;
    }
  | {
      type: "room_leave";
      roomId: string;
      sessionId?: string;
    }
  | {
      type: "room_sync";
      roomId: string;
      participants: RoomParticipant[];
      roomCreatedAt?: number;
    }
  | {
      type: "room_ping";
      roomId: string;
      sessionId: string;
      ts: number;
    }
  | {
      type: "room_pong";
      roomId: string;
      sessionId: string;
      ts: number;
    }
  | {
      type: "room_closed";
      roomId: string;
      reason: "solo_timeout" | "empty" | "room_full";
    }
  | {
      type: "room_full";
      roomId: string;
      maxParticipants: number;
    }
  | {
      type: "media_state_update";
      roomId: string;
      muted: boolean;
      deafened: boolean;
      screenSharing: boolean;
    }
  | {
      type: "rtc_offer";
      scope: SignalScope;
      roomId?: string;
      sdp: RTCSessionDescriptionPayload;
    }
  | {
      type: "rtc_answer";
      scope: SignalScope;
      roomId?: string;
      sdp: RTCSessionDescriptionPayload;
    }
  | {
      type: "rtc_ice_batch";
      scope: SignalScope;
      roomId?: string;
      candidates: RTCIceCandidatePayload[];
    }
  | {
      type: "dm_peer_request";
      from: PeerProfile;
    }
  | {
      type: "chat_notify";
      msgId: string;
      channelKey: string;
      senderName: string;
      senderColor: string;
      text: string;
      attachmentName?: string;
      isImage?: boolean;
      timestamp: number;
    }
  | {
      type: "profile_update";
      roomId: string | null;
      nickname: string;
      avatarColor: string;
      avatarUrl: string | null;
      about?: string;
    }
  | {
      type: "friend_action";
      payload: FriendActionPayload;
    };

export interface DirectSignalEnvelope {
  v: 2;
  fromId: string;
  toId: string;
  ts: number;
  body: DirectSignalBody;
}

export interface IncomingVerifiedSignal {
  fromId: string;
  fromPubkey: string;
  encryptedMode: "nip44" | "id";
  body: DirectSignalBody;
}

export interface IncomingStatusBeacon {
  userId: string;
  pubkey: string;
  nickname: string;
  avatarColor: string;
  avatarUrl?: string;
  avatarCleared?: boolean;
  about?: string;
  currentGame?: string | null;
  status: PresenceStatus;
  roomId: string | null;
  roomParticipantCount?: number;
  roomParticipantIds?: string[];
  ts: number;
  isPing?: boolean;
}

export interface IncomingProfileMetadata {
  pubkey: string;
  name?: string;
  picture?: string;
  pictureCleared?: boolean;
  about?: string;
  andromedaId?: string;
  avatarColor?: string;
  updatedAt: number;
}

export interface RestoredContactEntry {
  userId: string;
  nickname: string;
  avatarColor?: string;
  nostrPubkey?: string;
}

export interface IncomingSelfContactsBackup {
  pubkey: string;
  contacts: RestoredContactEntry[];
  updatedAt: number;
}
