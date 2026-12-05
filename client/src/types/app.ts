import type { PeerProfile, PresenceStatus, RoomParticipant } from "./signaling";

export type UserSelfStatus = "online" | "dnd" | "invisible";

export interface UserProfile {
  userId: string;
  nickname: string;
  avatarColor: string;
  avatarUrl?: string;
  about?: string;
  nostrSecretKeyHex: string;
  nostrPubkey: string;
  createdAt: number;
}

export interface FriendRuntimePresence {
  status: PresenceStatus;
  lastSeenAt: number | null;
  currentGame?: string | null;
  roomId: string | null;
  roomParticipantCount?: number;
  roomParticipantIds?: string[];
}

export interface FriendEntry {
  userId: string;
  nickname: string;
  avatarColor: string;
  avatarUrl?: string;
  about?: string;
  currentGame?: string | null;
  nostrPubkey?: string;
  status: PresenceStatus;
  roomId: string | null;
  roomParticipantCount?: number;
  roomParticipantIds?: string[];
  known: boolean;
  lastSeenAt: number | null;
  volume: number; // 0..200 (%)
}

export interface AudioDeviceDescriptor {
  deviceId: string;
  label: string;
  groupId: string;
}

export interface AudioSettings {
  inputDeviceId: string;
  inputDeviceMeta?: AudioDeviceDescriptor | null;
  outputDeviceId: string;
  outputDeviceMeta?: AudioDeviceDescriptor | null;
  opusBitrateKbps: 64 | 96 | 128;
  noiseSuppression: boolean;
  echoCancellation: boolean;
  autoGainControl: boolean;
  noiseGateEnabled: boolean;
  noiseGateThresholdDb: number;
  pttEnabled: boolean;
  pttVkCode: number;
  pttKeyLabel: string;
  pttReleaseDelayMs: number;
  muteHotkeyVk: number; // 0 = не назначено (Audit 12.2)
  muteHotkeyMods: number; // 1=Ctrl, 2=Alt, 4=Shift
  muteHotkeyLabel: string;
  deafenHotkeyVk: number; // 0 = не назначено (Audit 12.2)
  deafenHotkeyMods: number; // 1=Ctrl, 2=Alt, 4=Shift
  deafenHotkeyLabel: string;
  uiSoundsVolume: number; // 0..100 (%), по умолчанию 80
  uiSoundsMuted: boolean; // Отключить все звуки интерфейса
}

export interface NetworkSettings {
  relays: string[];
  turnEnabled: boolean;
  turnUrls: string;
  turnUsername: string;
  turnCredential: string;
}

export type StreamResolution = "native" | "1080p" | "2k" | "4k" | "720p";
export type StreamFps = 30 | 60;
export type StreamEncoderPreference =
  | "auto"
  | "nvenc"
  | "amf"
  | "qsv"
  | "software";

export interface StreamQualityConfig {
  resolution: StreamResolution;
  fps: StreamFps;
  bitrateMbps: number; // 2..20
  encoder: StreamEncoderPreference;
  includeAudio: boolean;
  sourceKind?: "monitor" | "window";
  sourceId?: string;
  sourceName?: string;
  hwnd?: number | null;
  hmonitor?: number | null;
  targetPid?: number | null;
  sourceWidth?: number | null;
  sourceHeight?: number | null;
}

export interface StreamTelemetry {
  width: number;
  height: number;
  fps: number;
  bitrateMbps: number;
  codec: string;
  implementation: string;
  encoderFriendlyName?: string;
  hardwareMode: "GPU" | "CPU";
  rttMs: number;
  transportType: "p2p" | "turn" | "unknown";
  captureMethod?: string;
  droppedFrames?: number;
}

export interface RemoteScreenStream {
  peerId: string;
  peerName: string;
  stream: MediaStream;
  hasAudio: boolean;
}

export interface ChatAttachment {
  fileId: string;
  name: string;
  mimeType: string;
  size: number;
  url?: string;
  progress: number; // 0..100
  status: "sending" | "receiving" | "completed" | "failed";
}

export interface ChatMessageCallLogMeta {
  direction: "incoming" | "outgoing";
  outcome: "answered" | "missed" | "declined" | "cancelled";
  durationSec: number;
}

export interface ChatMessage {
  id: string;
  channelKey: string; // "call" или friendUserId для личного P2P чата
  senderId: string;
  senderName: string;
  senderColor: string;
  senderAvatarUrl?: string;
  text: string;
  timestamp: number;
  attachment?: ChatAttachment;
  callLog?: ChatMessageCallLogMeta;
}

export interface IncomingCallState {
  roomId: string;
  from: PeerProfile;
  participants: RoomParticipant[];
  expiresAt: number;
}

export interface IncomingCallWindowPayload {
  roomId: string;
  callerUserId: string;
  callerNickname: string;
  callerAvatarColor: string;
  callerAvatarUrl?: string;
  extraParticipants: number;
  expiresAt: number;
}

export type PeerLinkState =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "failed";

export interface PeerConnectionMeta {
  state: PeerLinkState;
  rttMs: number;
  transportType: "p2p" | "turn" | "unknown";
  jitterMs?: number;
  packetLossPct?: number;
  audioCodec?: string;
  audioBitrateKbps?: number;
}

export interface RelayHealth {
  url: string;
  status: "connecting" | "connected" | "disconnected";
  latencyMs: number | null;
}

export interface CaptureMonitor {
  id: string;
  hmonitor: number;
  name: string;
  width: number;
  height: number;
  isPrimary: boolean;
}

export interface CaptureWindow {
  hwnd: number;
  pid: number;
  title: string;
  processName: string;
  width: number;
  height: number;
}

export interface CaptureSourcesResponse {
  monitors: CaptureMonitor[];
  windows: CaptureWindow[];
}

export interface ProcessMemoryInfo {
  workingSetMb: number;
  peakWorkingSetMb: number;
}

export type OverlayCorner =
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right";

export type OverlayDisplayMode = "all" | "speaking";
export type OverlayScale = "compact" | "normal";

export interface OverlaySettings {
  enabled: boolean;
  corner: OverlayCorner;
  offsetX: number; // 8..64 px
  offsetY: number; // 8..64 px
  displayMode: OverlayDisplayMode;
  scale: OverlayScale;
  scalePercent: number; // 80..130 (%), шаг 1, центр 100
  opacity: number; // 0..100 (%)
}

export interface OverlayParticipantItem {
  userId: string;
  pubkey?: string;
  nickname: string;
  avatarColor: string;
  avatarUrl?: string;
  muted: boolean;
  deafened: boolean;
  isSpeaking: boolean;
  isSelf: boolean;
}

export interface HardwareProfileInfo {
  os: string;
  osVersion: string;
  cpuModel: string;
  cpuCores: number;
  ramTotalMb: number;
  gpuAdapters: string[];
  gpuDrivers?: string[];
  hagsStatus?: string;
  monitors?: string[];
  audioOutputs?: string[];
  audioInputs?: string[];
  appVersion: string;
}

export interface GameOverlayPayload {
  settings: OverlaySettings;
  participants: OverlayParticipantItem[];
  isTestMode: boolean;
}

/**
 * Проверенные бесплатные публичные Nostr-релеи, поддерживающие мгновенные
 * эфемерные события (NIP-01 kind 24242) без регистрации и API-ключей.
 */
export const DEFAULT_NOSTR_RELAYS: string[] = [
  "wss://nostr.mom",
  "wss://nos.lol",
  "wss://relay.angor.io",
  "wss://relay.nostr.net",
  "wss://nostr.bitcoiner.social",
  "wss://offchain.pub",
];

export const DEFAULT_AUDIO_SETTINGS: AudioSettings = {
  inputDeviceId: "default",
  inputDeviceMeta: null,
  outputDeviceId: "default",
  outputDeviceMeta: null,
  opusBitrateKbps: 96,
  noiseSuppression: true,
  echoCancellation: true,
  autoGainControl: true,
  noiseGateEnabled: true,
  noiseGateThresholdDb: -58,
  pttEnabled: false,
  pttVkCode: 0x56, // V
  pttKeyLabel: "V",
  pttReleaseDelayMs: 160,
  muteHotkeyVk: 0,
  muteHotkeyMods: 0,
  muteHotkeyLabel: "",
  deafenHotkeyVk: 0,
  deafenHotkeyMods: 0,
  deafenHotkeyLabel: "",
  uiSoundsVolume: 100,
  uiSoundsMuted: false,
};

export const DEFAULT_TURN_URLS =
  "turn:standard.relay.metered.ca:80, turn:standard.relay.metered.ca:80?transport=tcp, turn:standard.relay.metered.ca:443, turns:standard.relay.metered.ca:443?transport=tcp";

// INVARIANT: Never hardcode TURN credentials in source or JS bundle (Audit 10.1).
// User-configured TURN credentials are stored exclusively via Windows DPAPI in Rust.
export const DEFAULT_TURN_USERNAME = "";
export const DEFAULT_TURN_CREDENTIAL = "";

export const DEFAULT_NETWORK_SETTINGS: NetworkSettings = {
  relays: [...DEFAULT_NOSTR_RELAYS],
  turnEnabled: true,
  turnUrls: DEFAULT_TURN_URLS,
  turnUsername: DEFAULT_TURN_USERNAME,
  turnCredential: DEFAULT_TURN_CREDENTIAL,
};

export const DEFAULT_STREAM_CONFIG: StreamQualityConfig = {
  resolution: "native",
  fps: 60,
  bitrateMbps: 20,
  encoder: "auto",
  includeAudio: true,
};

export const DEFAULT_OVERLAY_SETTINGS: OverlaySettings = {
  enabled: true,
  corner: "top-left",
  offsetX: 20,
  offsetY: 20,
  displayMode: "all",
  scale: "normal",
  scalePercent: 100,
  opacity: 75,
};
