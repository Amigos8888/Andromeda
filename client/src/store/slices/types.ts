import type { Update } from "@tauri-apps/plugin-updater";
import type { StateCreator } from "zustand";
import type {
  DerivedFriendRelationState,
  FriendRequestEntry,
  PeerRelationEdges,
  QueuedFriendAction,
  ResolvedUserProfile,
} from "../../features/friends/friendProtocol";
import type { CallLogEntry } from "../../features/nostr/historySync";
import type { RelayConnectionState } from "../../services/nostrSignaling";
import type {
  AudioSettings,
  ChatMessage,
  FriendEntry,
  FriendRuntimePresence,
  IncomingCallState,
  NetworkSettings,
  OverlaySettings,
  PeerConnectionMeta,
  RelayHealth,
  RemoteScreenStream,
  StreamQualityConfig,
  UserProfile,
  UserSelfStatus,
} from "../../types/app";
import type { RoomParticipant } from "../../types/signaling";
import type { DmConnectionState } from "../../webrtc/meshManager";

export interface ToastNotice {
  id: string;
  text: string;
  tone: "info" | "success" | "error";
}

export interface AuthProfileSlice {
  profile: UserProfile | null;
  selfStatus: UserSelfStatus;
  selfCurrentGame: string | null;
  showGameActivity: boolean;
  initialized: boolean;
  configHydrating: boolean;

  initializeApp: () => void;
  completeOnboarding: (nickname: string, avatarColor: string) => void;
  loginWithSecretKey: (rawKey: string) => Promise<void>;
  logoutProfile: () => Promise<void>;
  updateProfile: (
    nickname: string,
    avatarColor: string,
    status?: UserSelfStatus,
    avatarUrl?: string | null,
    about?: string
  ) => void;
  setSelfStatus: (status: UserSelfStatus) => void;
  setShowGameActivity: (enabled: boolean) => void;
  setProfileAvatar: (
    avatarUrl: string | undefined,
    persistMeta?: { dataUrl?: string | null; mimeType?: string | null }
  ) => void;
}

export type FriendSearchOutcome =
  | {
      status: "found";
      profile: ResolvedUserProfile;
      relationState: DerivedFriendRelationState;
    }
  | { status: "self" }
  | { status: "not_found" }
  | { status: "offline" };

export interface SendFriendRequestResult {
  ok: boolean;
  outcome:
    | "sent"
    | "accepted_mutual"
    | "already_friends"
    | "already_sent"
    | "self"
    | "busy"
    | "error";
  offlineQueued?: boolean;
}

export interface FriendsPresenceSlice {
  friends: FriendEntry[];
  friendRuntimePresence: Record<string, FriendRuntimePresence>;
  friendEdges: Record<string, PeerRelationEdges>;
  incomingFriendRequests: FriendRequestEntry[];
  outgoingFriendRequests: FriendRequestEntry[];
  pendingFriendActions: QueuedFriendAction[];
  friendActionInFlight: Record<string, boolean>;
  connectionState: RelayConnectionState;
  relays: RelayHealth[];
  profileModalFriendId: string | null;

  openFriendProfile: (userId: string | null) => void;
  searchUserForFriend: (rawQuery: string) => Promise<FriendSearchOutcome>;
  sendFriendRequest: (
    target: ResolvedUserProfile
  ) => Promise<SendFriendRequestResult>;
  acceptFriendRequest: (peerPubkey: string) => Promise<boolean>;
  rejectFriendRequest: (peerPubkey: string) => Promise<boolean>;
  cancelOutgoingFriendRequest: (peerPubkey: string) => Promise<boolean>;
  removeFriend: (targetId: string) => void;
  refreshFriendsPresence: () => void;
}

export interface VoiceAudioSlice {
  audioSettings: AudioSettings;
  streamVolume: number;
  muted: boolean;
  deafened: boolean;
  pttHeld: boolean;
  speakingPeers: Record<string, boolean>;
  peerVolumes: Record<string, number>;
  capturingPttKey: boolean;
  capturingHotkeyTarget: "mute" | "deafen" | null;
  uipiBlocked: boolean;
  micErrorBanner: string | null;

  setFriendVolume: (userId: string, volume: number) => void;
  updateAudioSettings: (
    patch: Partial<AudioSettings>,
    restartMic?: boolean
  ) => Promise<void>;
  setStreamVolume: (volume: number) => void;
  toggleMute: () => void;
  toggleDeafen: () => void;
  setCapturingPttKey: (capturing: boolean) => void;
  setCapturingHotkeyTarget: (target: "mute" | "deafen" | null) => void;
  clearGlobalHotkey: (target: "mute" | "deafen") => Promise<void>;
  setMicErrorBanner: (message: string | null) => void;
}

export interface CallWebRtcSlice {
  activeRoomId: string | null;
  callStartedAt: number | null;
  soloTimerEndsAt: number | null;
  participants: RoomParticipant[];
  pendingCallTargets: string[];
  incomingCall: IncomingCallState | null;
  peerMeta: Record<string, PeerConnectionMeta>;

  startCall: (targetIds: string[]) => void;
  joinRoom: (roomId: string) => void;
  inviteToCall: (targetId: string) => void;
  acceptIncomingCall: () => void;
  declineIncomingCall: () => void;
  cancelOutgoingTarget: (targetId: string) => void;
  leaveCall: () => void;
}

export interface ScreenStreamSlice {
  streamConfig: StreamQualityConfig;
  localScreenStream: MediaStream | null;
  remoteScreens: Record<string, RemoteScreenStream>;
  focusedStreamPeerId: string | null;
  streamViewerVisible: boolean;
  streamConfigOpen: boolean;
  streamErrorBanner: string | null;

  setStreamConfig: (patch: Partial<StreamQualityConfig>) => void;
  updateLiveStreamConfig: (patch: Partial<StreamQualityConfig>) => Promise<void>;
  startScreenShare: (config: StreamQualityConfig) => Promise<void>;
  stopScreenShare: () => void;
  setFocusedStreamPeerId: (peerId: string | null) => void;
  openStreamViewer: (peerId: string) => void;
  setStreamViewerVisible: (visible: boolean) => void;
  setStreamConfigOpen: (open: boolean) => void;
  setStreamErrorBanner: (message: string | null) => void;
}

export interface ChatHistorySlice {
  chatOpen: boolean;
  activeChatChannel: string;
  messagesByChannel: Record<string, ChatMessage[]>;
  callLogs: CallLogEntry[];
  unreadByChannel: Record<string, number>;
  dmReadyPeers: Record<string, boolean>;
  dmConnectionState: Record<string, DmConnectionState>;

  setChatOpen: (open: boolean) => void;
  openDmChat: (friendUserId: string) => void;
  reconnectDmChat: (friendUserId: string) => void;
  openCallChat: () => void;
  sendChatText: (text: string) => void;
  sendChatFile: (file: File) => Promise<void>;
}

export interface SettingsUiSlice {
  networkSettings: NetworkSettings;
  overlaySettings: OverlaySettings;
  overlayTestSecondsLeft: number;
  mainWindowObscured: boolean;
  mainWindowFocused: boolean;
  mainWindowMinimized: boolean;
  mainWindowInTray: boolean;
  showPerfBadge: boolean;

  settingsOpen: boolean;
  logoutConfirmOpen: boolean;
  inviteModalOpen: boolean;
  toasts: ToastNotice[];

  appVersion: string;
  updateStatus:
    | "idle"
    | "checking"
    | "available"
    | "downloading"
    | "installing"
    | "up_to_date"
    | "error";
  availableUpdate: Update | null;
  updateVersion: string | null;
  updateNotes: string | null;
  updateDownloadUrl: string | null;
  updateProgress: number;
  updateDownloadedBytes: number;
  updateTotalBytes: number;
  updateError: string | null;

  updateModalOpen: boolean;
  dismissedUpdateModalVersion: string | null;

  updateNetworkSettings: (patch: Partial<NetworkSettings>) => void;
  updateOverlaySettings: (patch: Partial<OverlaySettings>) => void;
  setShowPerfBadge: (enabled: boolean) => void;
  triggerOverlayTest: () => void;
  setSettingsOpen: (open: boolean) => void;
  setLogoutConfirmOpen: (open: boolean) => void;
  setInviteModalOpen: (open: boolean) => void;
  setUpdateModalOpen: (open: boolean) => void;
  dismissUpdateModal: () => void;
  pushToast: (text: string, tone?: ToastNotice["tone"]) => void;
  dismissToast: (id: string) => void;

  checkForUpdates: (
    silent?: boolean,
    options?: { autoOpenModal?: boolean }
  ) => Promise<boolean>;
  installAvailableUpdate: () => Promise<void>;
  handleRealtimeUpdateAvailable: (payload: {
    version: string;
    notes?: string | null;
    source: "websocket" | "backend_poller";
  }) => Promise<void>;
}

export type AppStoreState = AuthProfileSlice &
  FriendsPresenceSlice &
  VoiceAudioSlice &
  CallWebRtcSlice &
  ScreenStreamSlice &
  ChatHistorySlice &
  SettingsUiSlice;

export type AppSliceCreator<TSlice> = StateCreator<
  AppStoreState,
  [],
  [],
  TSlice
>;

export type StoreGet = () => AppStoreState;

export type StoreSet = (
  partial:
    | Partial<AppStoreState>
    | ((state: AppStoreState) => Partial<AppStoreState>)
) => void;
