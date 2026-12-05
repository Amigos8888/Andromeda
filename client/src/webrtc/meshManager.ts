import {
  blackBox,
  formatDiagnosticError,
  type DiagnosticTelemetrySnapshot,
} from "../features/diagnostics/blackBox";
import {
  getActiveLocalNativeDecoder,
  getActiveNativeStreamStats,
  NativeH264CanvasDecoder,
  requestNativeStreamKeyframe,
  sendNativeStreamNetworkFeedback,
  splitNativeVideoFrameIntoChunks,
  stopNativeStreamSession,
  updateActiveNativeStreamLive,
  type NativeEncodedFrame,
} from "../features/video/nativeStreamBridge";
import {
  startNativeSystemAudioTrack,
  stopNativeSystemAudioTrack,
} from "../features/video/systemAudioBridge";
import { nostrSignaling } from "../services/nostrSignaling";
import {
  DEFAULT_NETWORK_SETTINGS,
  DEFAULT_STREAM_CONFIG,
  type AudioSettings,
  type ChatMessage,
  type NetworkSettings,
  type PeerConnectionMeta,
  type RemoteScreenStream,
  type StreamQualityConfig,
  type StreamTelemetry,
} from "../types/app";
import type {
  RTCIceCandidatePayload,
  RTCSessionDescriptionPayload,
  SignalScope,
} from "../types/signaling";
import {
  startBackgroundInterval,
  type BackgroundTicker,
} from "../utils/backgroundTimer";
import { audioEngine } from "./audioEngine";
import { P2PDataChannelSession } from "./dataChannel";
import {
  applyScreenAudioSenderParameters,
  applyVoiceSenderParameters,
  captureNativeScreenStream,
  collectPeerLinkMetrics,
  computeDeltaCounter,
  computeDeltaPacketLossPct,
  getDynamicStreamBitrates,
  getSourceDimensionsFromConfig,
  resolveLockedTargetDimensions,
  type CapturedScreenResult,
  type PeerCandidateType,
} from "./screenCapture";
import { hasActiveMediaSection, tuneSdpForSparta } from "./sdpUtils";

const DEFAULT_STUN_SERVERS: RTCIceServer[] = [
  {
    urls: [
      "stun:stun.relay.metered.ca:80",
      "stun:stun.l.google.com:19302",
      "stun:stun1.l.google.com:19302",
      "stun:stun.cloudflare.com:3478",
    ],
  },
];

const ICE_RESTART_FAILED_DELAY_MS = 0;
const ICE_RESTART_DISCONNECTED_DELAY_MS = 2_500;
const ICE_RESTART_MIN_COOLDOWN_MS = 4_000;
const MAX_ICE_RESTART_ATTEMPTS = 5;
const MAX_CALL_RECREATE_ATTEMPTS = 3;
const NETWORK_CHANGE_SETTLE_MS = 650;
const RELAY_RECOVERY_DEBOUNCE_MS = 350;
const POLITE_INITIAL_OFFER_FALLBACK_MS = 1_100;
const POLITE_RECOVERY_OFFER_FALLBACK_MS = 450;
const POLITE_DM_OFFER_FALLBACK_MS = 1_500;
const CALL_TURN_FALLBACK_TIMEOUT_MS = 8_500;
const DM_CONNECT_TIMEOUT_MS = 8_500;
const TURN_FALLBACK_FOLLOWUP_DELAY_MS = 6_000;
const NATIVE_VIDEO_TX_DROP_DELTA_BYTES = 262_144; // 256 KB — сбрасываем P-кадры до раздутия очереди TURN
const NATIVE_VIDEO_TX_DROP_KEYFRAME_BYTES = 786_432; // 768 KB — сбрасываем и keyframe при критическом заторе
const NATIVE_VIDEO_TX_RESUME_IDR_BYTES = 131_072; // 128 KB — буфер очистился, запрашиваем свежий IDR
const NATIVE_VIDEO_TX_IDR_COOLDOWN_MS = 1_500;

export type DmConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "relay_fallback"
  | "failed";

interface NetworkInformationLike extends EventTarget {
  type?: string;
  effectiveType?: string;
  onchange?: ((this: NetworkInformationLike, ev: Event) => unknown) | null;
}

interface NavigatorWithConnection extends Navigator {
  connection?: NetworkInformationLike;
  mozConnection?: NetworkInformationLike;
  webkitConnection?: NetworkInformationLike;
}

function getNetworkConnection(): NetworkInformationLike | null {
  if (typeof navigator === "undefined") return null;
  const nav = navigator as NavigatorWithConnection;
  return nav.connection ?? nav.mozConnection ?? nav.webkitConnection ?? null;
}

function computeIceRestartBackoffMs(attempt: number): number {
  const exp = Math.pow(1.6, Math.max(0, attempt - 1));
  return Math.max(
    ICE_RESTART_MIN_COOLDOWN_MS,
    Math.round(ICE_RESTART_MIN_COOLDOWN_MS * exp)
  );
}

function peerKey(peerId: string): string {
  return peerId.trim().toLowerCase();
}

export interface MeshManagerCallbacks {
  onPeerMetaChange: (peerId: string, meta: PeerConnectionMeta) => void;
  onPeerIceStateChange?: (peerId: string, state: RTCIceConnectionState) => void;
  onRemoteScreenAdded: (screen: RemoteScreenStream) => void;
  onRemoteScreenRemoved: (peerId: string) => void;
  onLocalScreenEnded: () => void;
  onChatMessage: (peerId: string, message: ChatMessage) => void;
  onFileProgress: (
    channelKey: string,
    fileId: string,
    progress: number,
    status: "sending" | "receiving" | "completed" | "failed",
    objectUrl?: string
  ) => void;
  onDmReadyChange: (peerId: string, ready: boolean) => void;
  onDmStateChange?: (peerId: string, state: DmConnectionState) => void;
}

interface ManagedPeer {
  peerId: string;
  peerName: string;
  scope: SignalScope;
  roomId?: string;
  pc: RTCPeerConnection;
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteDescription: boolean;
  suppressNegotiation: boolean;
  needsRenegotiation: boolean;
  pendingIceRestart: boolean;
  signalingChain: Promise<void>;
  pendingIceCandidates: RTCIceCandidateInit[];
  dataChannel: RTCDataChannel | null;
  dataSession: P2PDataChannelSession | null;
  nativeVideoChannel: RTCDataChannel | null;
  nativeVideoFallbackTimer: number | null;
  remoteNativeDecoder: NativeH264CanvasDecoder | null;
  awaitingNativeKeyframe: boolean;
  voiceSender: RTCRtpSender | null;
  screenAudioSender: RTCRtpSender | null;
  expectedScreenStreamId: string | null;
  remoteVoiceStreamId: string | null;
  remoteScreenStream: MediaStream | null;
  remoteScreenAudioStreamId: string | null;
  iceRestartTimer: number | null;
  iceDisconnectedDebounceTimer: number | null;
  iceRestartGeneration: number;
  iceRestartAttempts: number;
  lastIceRestartAt: number;
  lastOfferSentAt: number;
  callRecreateCount: number;
  iceRestartStartedAt: number | null;
  initialOfferFallbackTimer: number | null;
  usingRelayOnly: boolean;
  callConnectTimeoutTimer: number | null;
  callRelayFallbackTried: boolean;
  dmConnectTimeoutTimer: number | null;
  dmRelayFallbackTried: boolean;
  backgroundPrewarm: boolean;
  lastKnownCandidateType: PeerCandidateType;
  lastNetSliceAt: number;
  lastVoiceNetLogAt: number;
  lastNativeTxBackpressureLogAt: number;
  lastNativeTxBackpressureAction: string;
  lastNativeSendErrorLogAt: number;
  maxRemoteFractionLostInSlice: number;
  nativeOutboundBytesInSlice: number;
}

/**
 * Центральный WebRTC-менеджер Sparta:
 * - Hybrid P2P Mesh до 6 участников в голосовом/видео звонке (STUN -> резервный TURN)
 * - Бессерверный шифрованный обмен SDP/ICE поверх публичных Nostr-релеев (NIP-44)
 * - Отдельные data-only P2P соединения для личного чата и передачи файлов вне звонка
 * - Perfect Negotiation (0 конфликтов SDP при старте/остановке 4K-стрима)
 * - Автоматический ICE Restart при обрывах Wi-Fi/мобильной сети
 */
export class WebRtcMeshManager {
  private localUserId = "";
  private localNickname = "";
  private localAvatarColor = "#3b82f6";
  private localNostrPubkey = "";
  private activeRoomId: string | null = null;

  private audioSettings: AudioSettings | null = null;
  private networkSettings: NetworkSettings | null = null;
  private callbacks: MeshManagerCallbacks | null = null;

  private callPeers = new Map<string, ManagedPeer>();
  private dmPeers = new Map<string, ManagedPeer>();
  private earlyIceCandidates = new Map<string, RTCIceCandidateInit[]>();
  /**
   * In-memory память на текущую сессию приложения (без записи на диск):
   * хранит пиров, для которых уже сработал автофолбэк на TURN Relay, чтобы
   * повторные звонки в этой же сессии не ждали 8.5с; сбрасывается при смене сети.
   */
  private sessionTurnPreferred = new Set<string>();
  private callSessionEpoch = 0;
  private localMicPromise: Promise<MediaStream | null> | null = null;
  private localMicEpoch = -1;

  private localScreenStream: MediaStream | null = null;
  private localScreenConfig: StreamQualityConfig | null = null;
  private preferredStreamConfig: StreamQualityConfig = { ...DEFAULT_STREAM_CONFIG };
  private lockedScreenDimensions: { width: number; height: number } | null = null;
  private screenWatchdogTicker: BackgroundTicker | null = null;
  private micRecoveryInFlight = false;
  private statsTicker: BackgroundTicker | null = null;
  private networkChangeSettleTimer: number | null = null;
  private relayRecoveryTimer: number | null = null;
  private pendingOnlineRecovery = false;
  private lastKnownConnectionType = "";
  private networkCleanupHooks: Array<() => void> = [];

  public configure(params: {
    userId: string;
    nickname: string;
    avatarColor: string;
    nostrPubkey: string;
    audioSettings: AudioSettings;
    networkSettings: NetworkSettings;
    streamConfig?: StreamQualityConfig;
    callbacks: MeshManagerCallbacks;
  }): void {
    this.localUserId = params.userId;
    this.localNickname = params.nickname;
    this.localAvatarColor = params.avatarColor;
    this.localNostrPubkey = params.nostrPubkey;
    this.audioSettings = params.audioSettings;
    this.networkSettings = { ...params.networkSettings, forceRelay: false };
    if (params.streamConfig) {
      this.preferredStreamConfig = { ...params.streamConfig };
    }
    this.callbacks = params.callbacks;
  }

  public setStreamQualityConfig(config: StreamQualityConfig): void {
    this.preferredStreamConfig = { ...config };
  }

  private resolveEffectiveScreenTargets(isRelay = false) {
    const cfg = this.localScreenConfig ?? this.preferredStreamConfig;
    const base = getDynamicStreamBitrates(
      cfg.resolution,
      cfg.fps,
      this.lockedScreenDimensions
    );
    if (isRelay) {
      return {
        minBitrate: Math.min(base.minBitrate, 2_000_000),
        startBitrate: Math.min(base.startBitrate, 3_500_000),
        maxBitrate: Math.min(base.maxBitrate, 4_500_000),
      };
    }
    return base;
  }

  private isNetworkReadyForSignaling(): boolean {
    const online =
      typeof navigator === "undefined" || navigator.onLine !== false;
    return online && nostrSignaling.getConnectedCount() > 0;
  }

  private isCallSignalingOrRecoveringForPeer(peerId: string): boolean {
    if (!this.activeRoomId) return false;
    const callPeer = this.callPeers.get(peerKey(peerId));
    if (!callPeer || callPeer.pc.signalingState === "closed") return false;
    const ice = callPeer.pc.iceConnectionState;
    const conn = callPeer.pc.connectionState;
    const healthy =
      (ice === "connected" || ice === "completed") &&
      conn !== "disconnected" &&
      conn !== "failed" &&
      conn !== "closed";
    return (
      !healthy ||
      callPeer.makingOffer ||
      callPeer.pc.signalingState !== "stable" ||
      callPeer.iceRestartTimer !== null ||
      callPeer.iceDisconnectedDebounceTimer !== null ||
      Date.now() - callPeer.lastOfferSentAt < 2_500
    );
  }

  public isCallPeerConnected(peerId: string): boolean {
    if (!this.activeRoomId) return false;
    const peer = this.callPeers.get(peerKey(peerId));
    if (!peer || peer.pc.signalingState === "closed") return false;
    const ice = peer.pc.iceConnectionState;
    const conn = peer.pc.connectionState;
    return (
      (ice === "connected" || ice === "completed") &&
      conn !== "disconnected" &&
      conn !== "failed" &&
      conn !== "closed"
    );
  }

  public isCallPeerFailed(peerId: string): boolean {
    if (!this.activeRoomId) return false;
    const peer = this.callPeers.get(peerKey(peerId));
    if (!peer || peer.pc.signalingState === "closed") return true;
    return (
      peer.pc.iceConnectionState === "failed" ||
      peer.pc.connectionState === "failed"
    );
  }

  public getCallPeerState(peerId: string): RTCIceConnectionState | null {
    if (!this.activeRoomId) return null;
    const peer = this.callPeers.get(peerKey(peerId));
    if (!peer) return null;
    if (peer.pc.signalingState === "closed") return "closed";
    return peer.pc.iceConnectionState;
  }

  public hasDisconnectedCallPeers(): boolean {
    if (!this.activeRoomId) return false;
    for (const peer of this.callPeers.values()) {
      if (peer.pc.signalingState === "closed") continue;
      const ice = peer.pc.iceConnectionState;
      const conn = peer.pc.connectionState;
      const healthy =
        (ice === "connected" || ice === "completed") &&
        conn !== "disconnected" &&
        conn !== "failed" &&
        conn !== "closed";
      if (!healthy) return true;
    }
    return false;
  }

  public closeIdleOfflineDmPeers(): void {
    if (this.activeRoomId) return;
    for (const [mapKey, dm] of Array.from(this.dmPeers.entries())) {
      const ice = dm.pc.iceConnectionState;
      const conn = dm.pc.connectionState;
      if (
        ice === "disconnected" ||
        ice === "failed" ||
        conn === "disconnected" ||
        conn === "failed" ||
        !dm.dataSession?.isOpen()
      ) {
        const peerId = dm.peerId;
        this.teardownPeer(dm);
        this.dmPeers.delete(mapKey);
        if (!this.isDmConnected(peerId)) {
          this.callbacks?.onDmReadyChange(peerId, false);
          this.callbacks?.onDmStateChange?.(peerId, "idle");
        }
      }
    }
  }

  public updateSettings(
    audioSettings: AudioSettings,
    networkSettings: NetworkSettings
  ): void {
    const prevNet = this.networkSettings;
    this.audioSettings = audioSettings;
    this.networkSettings = { ...networkSettings, forceRelay: false };
    audioEngine.updateSettings(audioSettings);

    const iceConfigChanged =
      prevNet !== null &&
      (prevNet.turnEnabled !== networkSettings.turnEnabled ||
        prevNet.turnUrls !== networkSettings.turnUrls ||
        prevNet.turnUsername !== networkSettings.turnUsername ||
        prevNet.turnCredential !== networkSettings.turnCredential);

    if (iceConfigChanged) {
      this.resetSessionTurnPreference("settings_changed");
      if (this.callPeers.size > 0) {
        const nextConfig = this.buildIceConfiguration(false);
        for (const peer of this.callPeers.values()) {
          if (peer.pc.signalingState === "closed") continue;
          peer.usingRelayOnly = false;
          peer.callRelayFallbackTried = false;
          try {
            peer.pc.setConfiguration(nextConfig);
          } catch (err) {
            blackBox.logWebRtcNet(
              "WARN",
              `Failed to update ICE configuration (${peer.peerId}): ${formatDiagnosticError(err)}`
            );
          }
          if (
            peer.pc.iceConnectionState !== "connected" &&
            peer.pc.iceConnectionState !== "completed"
          ) {
            this.armCallConnectTimeout(peer);
          }
          void this.enqueueSignaling(peer, () => this.negotiateOffer(peer, true));
        }
      }
    }
  }

  public resetSessionTurnPreference(reason = "network_change"): void {
    if (this.sessionTurnPreferred.size === 0) return;
    this.sessionTurnPreferred.clear();
    blackBox.logWebRtcNet(
      "INFO",
      `Session TURN preference reset (reason=${reason})`
    );
  }

  private hasConfiguredTurnServers(): boolean {
    const net = this.networkSettings ?? DEFAULT_NETWORK_SETTINGS;
    if (!net.turnEnabled) return false;
    const rawTurnUrls =
      net.turnUrls.trim() || DEFAULT_NETWORK_SETTINGS.turnUrls;
    if (!rawTurnUrls) return false;
    const effectiveUsername =
      net.turnUrls.trim().length > 0
        ? net.turnUsername.trim()
        : DEFAULT_NETWORK_SETTINGS.turnUsername;
    const effectiveCredential =
      net.turnUrls.trim().length > 0
        ? net.turnCredential.trim()
        : DEFAULT_NETWORK_SETTINGS.turnCredential;
    // INVARIANT: Never treat TURN as configured when credentials are empty (Audit 10.1).
    if (!effectiveUsername || !effectiveCredential) return false;
    return rawTurnUrls
      .split(/[\n,;]+/)
      .map((s) => s.trim().replace(/^['"]+|['"]+$/g, ""))
      .some((s) => /^turns?:/i.test(s));
  }

  public buildIceConfiguration(forceRelayOverride = false): RTCConfiguration {
    const iceServers: RTCIceServer[] = [...DEFAULT_STUN_SERVERS];
    let hasCustomTurn = false;

    // Объединяем базовые STUN-серверы и пользовательский TURN (только при наличии кредов, Audit 10.1)
    const net = this.networkSettings ?? DEFAULT_NETWORK_SETTINGS;
    const rawTurnUrls =
      net.turnUrls.trim() ||
      (net.turnEnabled ? DEFAULT_NETWORK_SETTINGS.turnUrls : "");
    const effectiveUsername =
      net.turnUrls.trim().length > 0
        ? net.turnUsername.trim()
        : DEFAULT_NETWORK_SETTINGS.turnUsername;
    const effectiveCredential =
      net.turnUrls.trim().length > 0
        ? net.turnCredential.trim()
        : DEFAULT_NETWORK_SETTINGS.turnCredential;

    if (net.turnEnabled && rawTurnUrls.length > 0) {
      const parsedUrls = rawTurnUrls
        .split(/[\n,;]+/)
        .map((s) => s.trim().replace(/^['"]+|['"]+$/g, ""))
        .filter((s) => /^(turn|turns|stun|stuns):/i.test(s));

      const turnUrls = parsedUrls.filter((u) => /^turns?:/i.test(u));
      const customStunUrls = parsedUrls.filter((u) => /^stuns?:/i.test(u));

      if (customStunUrls.length > 0) {
        iceServers.push({ urls: customStunUrls });
      }

      if (turnUrls.length > 0 && effectiveUsername && effectiveCredential) {
        hasCustomTurn = true;
        iceServers.push({
          urls: turnUrls,
          username: effectiveUsername,
          credential: effectiveCredential,
        });
      }
    }

    // Всегда держим TURN-серверы в iceServers с iceTransportPolicy: "all" (и увеличенным пулом кандидатов),
    // чтобы relay-кандидаты собирались и отправлялись сразу с t=0 параллельно с P2P без ожидания таймаута.
    const useRelayOnly = forceRelayOverride && hasCustomTurn;

    return {
      iceServers,
      iceCandidatePoolSize: 6,
      bundlePolicy: "max-bundle",
      rtcpMuxPolicy: "require",
      iceTransportPolicy: useRelayOnly ? "relay" : "all",
    };
  }

  private earlyIceKey(
    scope: SignalScope,
    roomId: string | undefined,
    peerId: string
  ): string {
    return `${scope}:${roomId ?? ""}:${peerKey(peerId)}`;
  }

  private takeEarlyIceCandidates(
    scope: SignalScope,
    roomId: string | undefined,
    peerId: string
  ): RTCIceCandidateInit[] {
    const key = this.earlyIceKey(scope, roomId, peerId);
    const list = this.earlyIceCandidates.get(key);
    if (!list || list.length === 0) return [];
    this.earlyIceCandidates.delete(key);
    return [...list];
  }

  /**
   * Гарантирует однократный захват локального микрофона на всю комнату (до 6 пиров)
   * строго ДО создания любого Offer/Answer. Все пиры переиспользуют один MediaStream.
   */
  public async ensureLocalMicReady(
    expectedEpoch = this.callSessionEpoch
  ): Promise<MediaStream | null> {
    const existing = audioEngine.getProcessedMicStream();
    if (
      existing &&
      existing.getAudioTracks().some((t) => t.readyState === "live")
    ) {
      return existing;
    }

    if (this.localMicPromise && this.localMicEpoch === expectedEpoch) {
      return this.localMicPromise;
    }

    if (!this.audioSettings) {
      return null;
    }

    const settings = this.audioSettings;
    this.localMicEpoch = expectedEpoch;
    this.localMicPromise = (async () => {
      try {
        const stream = await audioEngine.startMicrophone(settings, true);
        if (this.callSessionEpoch !== expectedEpoch) {
          audioEngine.stopMicrophone();
          return null;
        }
        return stream;
      } catch (err) {
        blackBox.logVoice(
          "WARN",
          `Failed to capture microphone, joining in listen-only mode: ${formatDiagnosticError(err)}`
        );
        return null;
      } finally {
        if (this.localMicEpoch === expectedEpoch) {
          this.localMicPromise = null;
        }
      }
    })();

    return this.localMicPromise;
  }

  private clearEarlyIceForRoom(roomId: string): void {
    const prefix = `call:${roomId}:`;
    for (const key of Array.from(this.earlyIceCandidates.keys())) {
      if (key.startsWith(prefix)) {
        this.earlyIceCandidates.delete(key);
      }
    }
  }

  public async enterCallRoom(
    roomId: string,
    peers: Array<{ userId: string; nickname: string }>
  ): Promise<void> {
    // Гарантируем чистую сессию без попыток реанимировать старый RTCPeerConnection
    if (this.activeRoomId !== roomId || this.callPeers.size > 0) {
      for (const peer of this.callPeers.values()) {
        this.teardownPeer(peer);
      }
      this.callPeers.clear();
      this.clearEarlyIceForRoom(roomId);
      nostrSignaling.clearIceBuckets(roomId);
      this.callSessionEpoch += 1;
      this.activeRoomId = roomId;
    } else {
      this.callSessionEpoch += 1;
    }
    const epoch = this.callSessionEpoch;

    // Строго захватываем микрофон ДО создания любых RTCPeerConnection и Offer/Answer
    await this.ensureLocalMicReady(epoch);

    if (this.callSessionEpoch !== epoch || this.activeRoomId !== roomId) {
      return;
    }

    for (const peer of peers) {
      if (peer.userId.toLowerCase() === this.localUserId.toLowerCase()) continue;
      this.ensureCallPeer(roomId, peer.userId, peer.nickname);
    }

    audioEngine.startCallAudioWatchdog((reason) => {
      void this.recoverMicrophoneAfterGameInterrupt(reason);
    });
    this.installNetworkRecoveryListeners();
    this.startConnectionStatsMonitor();
    blackBox.setTelemetryCollector(() => this.collectDiagnosticSnapshot());
    blackBox.startCallTelemetry();
  }

  /**
   * Принудительно очищает возможную зависшую (ghost) сессию того же userId
   * и поднимает полностью новый RTCPeerConnection с актуальными ICE/TURN Metered.
   */
  public replaceCallPeerFresh(peerId: string, peerName: string): void {
    if (
      !this.activeRoomId ||
      peerId.toLowerCase() === this.localUserId.toLowerCase()
    ) {
      return;
    }
    const roomId = this.activeRoomId;
    const key = peerKey(peerId);
    const existing = this.callPeers.get(key);
    this.earlyIceCandidates.delete(this.earlyIceKey("call", roomId, peerId));
    nostrSignaling.clearIceBuckets(roomId, peerId);
    if (existing) {
      this.teardownPeer(existing);
      this.callPeers.delete(key);
      audioEngine.detachRemoteVoice(existing.peerId);
      audioEngine.detachRemoteStreamAudio(existing.peerId);
      this.callbacks?.onRemoteScreenRemoved(existing.peerId);
    }

    const epoch = this.callSessionEpoch;
    void this.ensureLocalMicReady(epoch).then(() => {
      if (this.callSessionEpoch !== epoch || this.activeRoomId !== roomId) {
        return;
      }
      const prev = this.callPeers.get(key);
      if (prev) {
        this.teardownPeer(prev);
        this.callPeers.delete(key);
      }
      this.createPeerConnection("call", peerId, peerName, roomId);
    });
  }

  public addCallPeer(peerId: string, peerName: string): void {
    if (
      !this.activeRoomId ||
      peerId.toLowerCase() === this.localUserId.toLowerCase()
    ) {
      return;
    }
    const roomId = this.activeRoomId;
    const epoch = this.callSessionEpoch;

    void this.ensureLocalMicReady(epoch).then(() => {
      if (this.callSessionEpoch !== epoch || this.activeRoomId !== roomId) {
        return;
      }
      this.ensureCallPeer(roomId, peerId, peerName);
    });
  }

  public removeCallPeer(peerId: string): void {
    const key = peerKey(peerId);
    const peer = this.callPeers.get(key);
    if (this.activeRoomId) {
      this.earlyIceCandidates.delete(
        this.earlyIceKey("call", this.activeRoomId, peerId)
      );
    }
    if (!peer) return;
    this.teardownPeer(peer);
    this.callPeers.delete(key);
    audioEngine.detachRemoteVoice(peer.peerId);
    audioEngine.detachRemoteStreamAudio(peer.peerId);
    this.callbacks?.onRemoteScreenRemoved(peer.peerId);

    // Если последний удалённый собеседник вышел из звонка — автоматически останавливаем
    // активный нативный стрим, чтобы захват экрана и NVENC не работали в пустоту.
    if (this.callPeers.size === 0 && this.localScreenStream) {
      blackBox.logRustCapture(
        "INFO",
        `Auto-stopping native stream: last remote peer left (${peer.peerId})`
      );
      if (this.callbacks) {
        this.callbacks.onLocalScreenEnded();
      } else {
        this.stopScreenShare();
      }
    }
  }

  public leaveCallRoom(): void {
    const prevRoomId = this.activeRoomId;
    this.callSessionEpoch += 1;
    this.localMicPromise = null;
    this.localMicEpoch = -1;

    this.stopScreenShare();
    this.stopConnectionStatsMonitor();
    this.removeNetworkRecoveryListeners();
    blackBox.stopCallTelemetry();
    audioEngine.stopCallAudioWatchdog();

    for (const peer of this.callPeers.values()) {
      this.teardownPeer(peer);
    }
    this.callPeers.clear();
    this.earlyIceCandidates.clear();
    nostrSignaling.clearIceBuckets(prevRoomId ?? undefined);
    this.activeRoomId = null;

    audioEngine.stopMicrophone();
    audioEngine.detachAllRemotes();
    void audioEngine.releaseContextIfIdle();
  }

  private async recoverMicrophoneAfterGameInterrupt(
    reason: string
  ): Promise<void> {
    if (!this.activeRoomId || !this.audioSettings || this.micRecoveryInFlight) {
      return;
    }
    this.micRecoveryInFlight = true;
    const epoch = this.callSessionEpoch;
    try {
      const stream = await audioEngine.startMicrophone(
        this.audioSettings,
        false
      );
      if (this.callSessionEpoch !== epoch || !this.activeRoomId) {
        audioEngine.stopMicrophone();
        return;
      }
      const newTrack = stream.getAudioTracks()[0] ?? null;
      if (!newTrack) return;

      for (const peer of this.callPeers.values()) {
        if (peer.pc.signalingState === "closed") continue;
        if (peer.voiceSender) {
          await peer.voiceSender.replaceTrack(newTrack).catch((err) => {
            blackBox.logVoice(
              "WARN",
              `Voice replaceTrack failed during recovery (${peer.peerId}): ${formatDiagnosticError(err)}`
            );
          });
          await applyVoiceSenderParameters(
            peer.voiceSender,
            this.audioSettings.opusBitrateKbps
          );
        } else {
          this.ensureLocalAudioTrackAttached(peer);
        }
      }
    } catch (err) {
      const retryScheduled = audioEngine.scheduleMicRecoveryRetry(reason);
      if (retryScheduled) {
        blackBox.logVoice(
          "WARN",
          `Mic recovery attempt failed (${reason}): ${err instanceof Error ? err.message : String(err)} — scheduled backoff retry`
        );
      } else {
        blackBox.logError(
          "MIC_RECOVERY_FAILED",
          err instanceof Error ? err.message : String(err),
          { reason }
        );
      }
    } finally {
      this.micRecoveryInFlight = false;
    }
  }

  public async restartMicrophoneWithSettings(
    settings: AudioSettings
  ): Promise<void> {
    this.audioSettings = settings;
    if (!this.activeRoomId) {
      audioEngine.updateSettings(settings);
      return;
    }

    const stream = await audioEngine.startMicrophone(settings);
    const newTrack = stream.getAudioTracks()[0] ?? null;

    for (const peer of this.callPeers.values()) {
      if (peer.voiceSender) {
        await peer.voiceSender.replaceTrack(newTrack).catch((err) => {
          blackBox.logUiActionError("webrtc_replace_voice_track", err, {
            peerId: peer.peerId,
          });
        });
      } else if (newTrack) {
        peer.voiceSender = peer.pc.addTrack(newTrack, stream);
      }
    }
  }

  public async startScreenShare(
    config: StreamQualityConfig
  ): Promise<CapturedScreenResult> {
    if (!this.activeRoomId) {
      throw new Error("Стрим экрана доступен только внутри активного звонка");
    }

    this.stopScreenShare();

    let initialIsRelay = false;
    let initialViewerCount = 0;
    for (const peer of this.callPeers.values()) {
      if (peer.pc.signalingState === "closed") continue;
      initialViewerCount += 1;
      if (peer.usingRelayOnly || peer.lastKnownCandidateType === "relay") {
        initialIsRelay = true;
      }
    }

    const captureRes = await captureNativeScreenStream(
      config,
      (frame) => {
        this.broadcastNativeVideoFrame(frame);
      },
      {
        isRelay: initialIsRelay,
        viewerCount: Math.max(1, initialViewerCount),
      }
    );
    const { stream } = captureRes;
    this.localScreenStream = stream;
    this.localScreenConfig = { ...config };
    this.preferredStreamConfig = { ...config };
    this.lockedScreenDimensions = resolveLockedTargetDimensions(
      config.resolution,
      getSourceDimensionsFromConfig(config)
    );

    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      videoTrack.onended = () => {
        this.stopScreenShare();
        this.callbacks?.onLocalScreenEnded();
      };
    }

    for (const peer of this.callPeers.values()) {
      peer.awaitingNativeKeyframe = true;
      peer.nativeOutboundBytesInSlice = 0;
      peer.lastNetSliceAt = Date.now();
      await this.attachLocalScreenToPeer(peer, stream, config, true);
    }

    requestNativeStreamKeyframe();
    this.startNativeAbrFeedbackLoop();

    return captureRes;
  }

  public stopScreenShare(): void {
    this.stopNativeAbrFeedbackLoop();
    this.lockedScreenDimensions = null;
    stopNativeStreamSession();
    stopNativeSystemAudioTrack();
    blackBox.clearActiveVideoTelemetry();
    if (!this.localScreenStream) return;

    const stream = this.localScreenStream;
    this.localScreenStream = null;
    this.localScreenConfig = null;

    for (const peer of this.callPeers.values()) {
      peer.awaitingNativeKeyframe = false;
      peer.nativeOutboundBytesInSlice = 0;
      let removedAny = false;
      peer.suppressNegotiation = true;
      try {
        if (
          peer.screenAudioSender &&
          peer.screenAudioSender !== peer.voiceSender
        ) {
          try {
            peer.pc.removeTrack(peer.screenAudioSender);
            removedAny = true;
          } catch (err) {
            blackBox.logWebRtcNet(
              "WARN",
              `removeTrack(screenAudio) warning (${peer.peerId}): ${formatDiagnosticError(err)}`
            );
          }
          peer.screenAudioSender = null;
        }
      } finally {
        peer.suppressNegotiation = false;
      }

      // Гарантируем неприкосновенность голосового канала микрофона после остановки стрима
      this.ensureLocalAudioTrackAttached(peer);
      peer.dataSession?.sendStreamMeta(null, false);
      if (removedAny && peer.pc.signalingState !== "closed") {
        void this.enqueueSignaling(peer, () => this.negotiateOffer(peer));
      }
    }

    for (const track of stream.getTracks()) {
      track.stop();
    }
  }

  private lastTxBackpressureIdrRequestAt = 0;

  private requestBackpressureIdrThrottled(): void {
    const now = Date.now();
    if (now - this.lastTxBackpressureIdrRequestAt < NATIVE_VIDEO_TX_IDR_COOLDOWN_MS) {
      return;
    }
    this.lastTxBackpressureIdrRequestAt = now;
    requestNativeStreamKeyframe();
  }

  private broadcastNativeVideoFrame(frame: NativeEncodedFrame): void {
    if (!this.localScreenStream || this.callPeers.size === 0) return;

    let chunks: ArrayBuffer[] | null = null;
    for (const peer of this.callPeers.values()) {
      const dc = peer.nativeVideoChannel;
      if (!dc || dc.readyState !== "open") continue;

      // GOP-aware backpressure: при росте bufferedAmount > 256 КБ сбрасываем неключевые (P) кадры,
      // чтобы не забивать TURN-канал устаревшими кадрами; при > 768 КБ пропускаем и keyframe с запросом IDR.
      if (dc.bufferedAmount > NATIVE_VIDEO_TX_DROP_DELTA_BYTES) {
        if (!frame.isKeyframe) {
          peer.awaitingNativeKeyframe = true;
          this.logNativeVideoTxBackpressure(peer, dc.bufferedAmount, "drop_delta");
          continue;
        }
        if (dc.bufferedAmount > NATIVE_VIDEO_TX_DROP_KEYFRAME_BYTES) {
          peer.awaitingNativeKeyframe = true;
          this.logNativeVideoTxBackpressure(
            peer,
            dc.bufferedAmount,
            "drop_keyframe_request_idr"
          );
          this.requestBackpressureIdrThrottled();
          continue;
        }
      }

      if (peer.awaitingNativeKeyframe) {
        if (!frame.isKeyframe) {
          if (dc.bufferedAmount <= NATIVE_VIDEO_TX_RESUME_IDR_BYTES) {
            this.requestBackpressureIdrThrottled();
          }
          continue;
        }
        peer.awaitingNativeKeyframe = false;
      }

      if (!chunks) {
        chunks = splitNativeVideoFrameIntoChunks(frame);
      }
      if (chunks.length === 0) continue;

      try {
        for (const chunk of chunks) {
          dc.send(chunk);
          peer.nativeOutboundBytesInSlice += chunk.byteLength;
        }
      } catch (err) {
        peer.awaitingNativeKeyframe = true;
        const now = Date.now();
        if (now - peer.lastNativeSendErrorLogAt >= 5_000) {
          peer.lastNativeSendErrorLogAt = now;
          blackBox.logWebRtcNet(
            "WARN",
            `Native video dc.send failed (${peer.peerId}): label=${dc.label} state=${dc.readyState} buffered=${dc.bufferedAmount}B err=${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }
  }

  private logNativeVideoTxBackpressure(
    peer: ManagedPeer,
    bufferedBytes: number,
    action: "drop_delta" | "drop_keyframe_request_idr"
  ): void {
    const now = Date.now();
    if (
      action === peer.lastNativeTxBackpressureAction &&
      now - peer.lastNativeTxBackpressureLogAt < 5_000
    ) {
      return;
    }
    peer.lastNativeTxBackpressureLogAt = now;
    peer.lastNativeTxBackpressureAction = action;
    blackBox.logWebRtcNet(
      "WARN",
      `Native video tx backpressure (${peer.peerId}): buffered=${bufferedBytes}B action=${action}`
    );
  }

  private startNativeAbrFeedbackLoop(): void {
    this.stopNativeAbrFeedbackLoop();
    // Web Worker интервал не троттлится WebView2 при сворачивании главного окна в трей;
    // шаг 1 сек позволяет ABR оперативно снижать битрейт при росте buffered > 200 КБ.
    this.screenWatchdogTicker = startBackgroundInterval(() => {
      if (!this.localScreenStream) {
        this.stopNativeAbrFeedbackLoop();
        return;
      }
      void this.tickNativeStreamAbrAndTelemetry();
    }, 1_000);
  }

  private stopNativeAbrFeedbackLoop(): void {
    if (this.screenWatchdogTicker !== null) {
      this.screenWatchdogTicker.stop();
      this.screenWatchdogTicker = null;
    }
  }

  private async tickNativeStreamAbrAndTelemetry(): Promise<void> {
    let worstRtt = 0;
    let worstLoss = 0;
    let maxBuffered = 0;
    let anyRelay = false;
    let viewerCount = 0;
    const now = Date.now();

    for (const peer of this.callPeers.values()) {
      if (peer.pc.signalingState === "closed") continue;
      viewerCount += 1;
      try {
        const metrics = await collectPeerLinkMetrics(peer.pc, "abr_2s");
        if (metrics.candidateType !== "unknown") {
          peer.lastKnownCandidateType = metrics.candidateType;
        }
        const buffered = peer.nativeVideoChannel?.bufferedAmount ?? 0;
        worstRtt = Math.max(worstRtt, metrics.rttMs);
        worstLoss = Math.max(worstLoss, metrics.packetLossPct);
        maxBuffered = Math.max(maxBuffered, buffered);
        peer.maxRemoteFractionLostInSlice = Math.max(
          peer.maxRemoteFractionLostInSlice,
          metrics.remoteFractionLostPct
        );
        if (
          peer.usingRelayOnly ||
          metrics.candidateType === "relay" ||
          peer.lastKnownCandidateType === "relay"
        ) {
          anyRelay = true;
        }

        // Каждые 5 секунд фиксируем срез сетевых метрик стрима в Чёрный ящик v2 ([WEBRTC-NET])
        const sliceElapsedMs = now - peer.lastNetSliceAt;
        if (sliceElapsedMs >= 5_000) {
          const outboundKbps = Math.round(
            (peer.nativeOutboundBytesInSlice * 8) / Math.max(1, sliceElapsedMs)
          );
          const slicePacketLossPct = computeDeltaPacketLossPct(
            peer.pc,
            "webrtc_net_5s",
            metrics.rawPacketsLost,
            metrics.rawPacketsReceived,
            peer.maxRemoteFractionLostInSlice
          );
          peer.maxRemoteFractionLostInSlice = 0;
          peer.nativeOutboundBytesInSlice = 0;
          peer.lastNetSliceAt = now;
          blackBox.logWebRtcNet(
            "INFO",
            `peer=${peer.peerId} ice=${metrics.candidateType} rtt=${metrics.rttMs}ms jitter=${metrics.jitterMs}ms packet_loss=${slicePacketLossPct}% outbound=${outboundKbps}kbps buffered=${buffered}B`
          );
        }
      } catch {
        // Пир закрыт
      }
    }

    if (viewerCount > 0) {
      await sendNativeStreamNetworkFeedback({
        rttMs: worstRtt,
        packetLossPct: worstLoss,
        bufferedBytes: maxBuffered,
        isRelay: anyRelay,
        viewerCount,
      });
    }
  }

  /**
   * Возвращает активный нативный WebCodecs-декодер для прямого рендера в видимый <canvas>
   * (без фонового <video> и canvas.captureStream()).
   */
  public getNativeDecoder(
    peerIdOrSelf: string
  ): NativeH264CanvasDecoder | null {
    if (peerIdOrSelf === "__self__") {
      return getActiveLocalNativeDecoder();
    }
    const peer = this.callPeers.get(peerKey(peerIdOrSelf));
    return peer?.remoteNativeDecoder ?? null;
  }

  /**
   * Обновляет параметры активного нативного Rust-стрима на лету:
   * битрейт, FPS, разрешение (пересоздание MFT с IDR) и динамическое включение/выключение WASAPI звука (Audit 3.4).
   */
  public async updateActiveScreenShareConfig(
    config: StreamQualityConfig
  ): Promise<void> {
    const prevConfig = this.localScreenConfig;
    this.localScreenConfig = { ...config };
    this.preferredStreamConfig = { ...config };
    if (!this.localScreenStream) return;

    const dims = resolveLockedTargetDimensions(
      config.resolution,
      getSourceDimensionsFromConfig(config)
    );
    this.lockedScreenDimensions = dims;
    updateActiveNativeStreamLive(
      config.bitrateMbps,
      config.fps,
      dims.width,
      dims.height
    );

    const prevIncludeAudio = prevConfig?.includeAudio ?? false;
    const nextIncludeAudio = Boolean(config.includeAudio);
    if (prevIncludeAudio === nextIncludeAudio) {
      return;
    }

    const stream = this.localScreenStream;
    if (nextIncludeAudio) {
      const targetPid =
        config.sourceKind === "window" ? (config.targetPid ?? null) : null;
      const nativeAudio = await startNativeSystemAudioTrack(targetPid);
      if (!nativeAudio || this.localScreenStream !== stream) {
        if (nativeAudio) {
          stopNativeSystemAudioTrack();
        }
        return;
      }
      for (const oldTrack of stream.getAudioTracks()) {
        stream.removeTrack(oldTrack);
        try {
          oldTrack.stop();
        } catch {
          // ignore
        }
      }
      stream.addTrack(nativeAudio.track);
      for (const peer of this.callPeers.values()) {
        if (peer.pc.signalingState === "closed") continue;
        await this.attachLocalScreenToPeer(peer, stream, config, true);
      }
    } else {
      stopNativeSystemAudioTrack();
      for (const oldTrack of stream.getAudioTracks()) {
        stream.removeTrack(oldTrack);
        try {
          oldTrack.stop();
        } catch {
          // ignore
        }
      }
      for (const peer of this.callPeers.values()) {
        if (peer.pc.signalingState === "closed") continue;
        let removedAny = false;
        peer.suppressNegotiation = true;
        try {
          if (
            peer.screenAudioSender &&
            peer.screenAudioSender !== peer.voiceSender
          ) {
            try {
              await peer.screenAudioSender.replaceTrack(null);
            } catch {
              // ignore
            }
            try {
              peer.pc.removeTrack(peer.screenAudioSender);
              removedAny = true;
            } catch {
              // ignore
            }
            peer.screenAudioSender = null;
          }
        } finally {
          peer.suppressNegotiation = false;
        }
        peer.dataSession?.sendStreamMeta(stream.id, false, Date.now());
        if (removedAny) {
          await this.enqueueSignaling(peer, () => this.negotiateOffer(peer));
        }
      }
    }
  }

  private findDmPeersForUser(peerId: string): ManagedPeer[] {
    const targetKey = peerKey(peerId);
    const out: ManagedPeer[] = [];
    for (const peer of this.dmPeers.values()) {
      if (peerKey(peer.peerId) === targetKey) {
        out.push(peer);
      }
    }
    return out;
  }

  public ensureDmConnection(
    peerId: string,
    peerName: string,
    initiateSignal = true,
    forceReconnect = false,
    backgroundPrewarm = false
  ): void {
    if (peerId.toLowerCase() === this.localUserId.toLowerCase()) return;

    const mapKey = peerKey(peerId);
    const existing = this.dmPeers.get(mapKey);

    if (forceReconnect) {
      if (existing) {
        this.teardownPeer(existing);
        this.dmPeers.delete(mapKey);
      }
      this.callbacks?.onDmReadyChange(peerId, false);
    } else if (existing) {
      if (existing.dataSession?.isOpen()) {
        this.callbacks?.onDmReadyChange(peerId, true);
        this.callbacks?.onDmStateChange?.(peerId, "connected");
        return;
      }
      if (
        existing.pc.connectionState !== "failed" &&
        existing.pc.connectionState !== "closed"
      ) {
        if (!backgroundPrewarm) {
          existing.backgroundPrewarm = false;
        }
        if (
          !existing.dataSession?.isOpen() &&
          !existing.polite &&
          existing.pc.signalingState === "stable"
        ) {
          void this.enqueueSignaling(existing, () =>
            this.negotiateOffer(existing, false)
          );
        }
        return;
      }
      this.teardownPeer(existing);
      this.dmPeers.delete(mapKey);
    }

    if (initiateSignal) {
      nostrSignaling.sendDirect(peerId, {
        type: "dm_peer_request",
        from: {
          userId: this.localUserId,
          nickname: this.localNickname,
          avatarColor: this.localAvatarColor,
          nostrPubkey: this.localNostrPubkey,
        },
      });
    }

    if (!backgroundPrewarm) {
      this.callbacks?.onDmStateChange?.(peerId, "connecting");
    }
    const created = this.createPeerConnection("dm", peerId, peerName, undefined);
    created.backgroundPrewarm = backgroundPrewarm;
  }

  public isDmConnected(peerId: string): boolean {
    return this.resolveDirectDataSessions(peerId).length > 0;
  }

  public sendChatText(
    channelKey: string,
    text: string,
    preset?: { id?: string; timestamp?: number }
  ): ChatMessage | null {
    const trimmed = text.trim();
    if (!trimmed) return null;

    const id = preset?.id || crypto.randomUUID();
    const timestamp = preset?.timestamp ?? Date.now();
    const payload = {
      id,
      channel: (channelKey === "call" ? "call" : "dm") as "call" | "dm",
      text: trimmed,
      senderName: this.localNickname,
      senderColor: this.localAvatarColor,
      timestamp,
    };

    if (channelKey === "call") {
      for (const peer of this.callPeers.values()) {
        peer.dataSession?.sendTextMessage(payload);
      }
    } else {
      const targetSessions = this.resolveDirectDataSessions(channelKey);
      if (targetSessions.length === 0) {
        return null;
      }
      for (const session of targetSessions) {
        session.sendTextMessage(payload);
      }
    }

    return {
      id,
      channelKey,
      senderId: this.localUserId,
      senderName: this.localNickname,
      senderColor: this.localAvatarColor,
      text: trimmed,
      timestamp,
    };
  }

  public async sendFileOrScreenshot(
    channelKey: string,
    file: File
  ): Promise<ChatMessage> {
    const messageId = crypto.randomUUID();
    const fileId = crypto.randomUUID();
    const timestamp = Date.now();

    const sessions: P2PDataChannelSession[] = [];
    if (channelKey === "call") {
      for (const peer of this.callPeers.values()) {
        if (peer.dataSession?.isOpen()) {
          sessions.push(peer.dataSession);
        }
      }
    } else {
      sessions.push(...this.resolveDirectDataSessions(channelKey));
    }

    if (sessions.length === 0) {
      throw new Error(
        channelKey === "call"
          ? "В звонке пока нет подключенных собеседников"
          : "P2P-канал с другом не установлен (друг должен быть в сети)"
      );
    }

    const localPreviewUrl = URL.createObjectURL(file);

    const message: ChatMessage = {
      id: messageId,
      channelKey,
      senderId: this.localUserId,
      senderName: this.localNickname,
      senderColor: this.localAvatarColor,
      text: "",
      timestamp,
      attachment: {
        fileId,
        name: file.name || "screenshot.png",
        mimeType: file.type || "application/octet-stream",
        size: file.size,
        url: localPreviewUrl,
        progress: 0,
        status: "sending",
      },
    };

    void Promise.all(
      sessions.map((session) =>
        session.sendFile({
          messageId,
          fileId,
          channel: channelKey === "call" ? "call" : "dm",
          file,
          senderName: this.localNickname,
          senderColor: this.localAvatarColor,
          timestamp,
          onProgress: (percent) => {
            this.callbacks?.onFileProgress(
              channelKey,
              fileId,
              percent,
              percent >= 100 ? "completed" : "sending",
              localPreviewUrl
            );
          },
        })
      )
    )
      .then(() => {
        this.callbacks?.onFileProgress(
          channelKey,
          fileId,
          100,
          "completed",
          localPreviewUrl
        );
      })
      .catch(() => {
        this.callbacks?.onFileProgress(channelKey, fileId, 0, "failed");
      });

    return message;
  }

  public async handleRemoteOffer(
    scope: SignalScope,
    fromId: string,
    roomId: string | undefined,
    sdp: RTCSessionDescriptionPayload
  ): Promise<void> {
    if (fromId.trim().toLowerCase() === this.localUserId.trim().toLowerCase()) {
      return;
    }
    if (scope === "call") {
      if (!this.activeRoomId || roomId !== this.activeRoomId) return;
      const epoch = this.callSessionEpoch;
      // Критично: гарантируем захват локального микрофона ДО создания peer и createAnswer()
      await this.ensureLocalMicReady(epoch);
      if (this.callSessionEpoch !== epoch || this.activeRoomId !== roomId) {
        return;
      }
    }

    const peer = this.getOrCreatePeerForSignal(scope, fromId, roomId);
    if (!peer) return;
    await this.enqueueSignaling(peer, () =>
      this.processRemoteDescription(peer, sdp)
    );
  }

  public async handleRemoteAnswer(
    scope: SignalScope,
    fromId: string,
    roomId: string | undefined,
    sdp: RTCSessionDescriptionPayload
  ): Promise<void> {
    if (fromId.trim().toLowerCase() === this.localUserId.trim().toLowerCase()) {
      return;
    }
    const peer = this.getPeerByScope(scope, fromId, roomId);
    if (!peer) return;
    await this.enqueueSignaling(peer, () =>
      this.processRemoteDescription(peer, sdp)
    );
  }

  public async handleRemoteIceBatch(
    scope: SignalScope,
    fromId: string,
    roomId: string | undefined,
    candidates: RTCIceCandidatePayload[]
  ): Promise<void> {
    if (candidates.length === 0) return;
    if (fromId.trim().toLowerCase() === this.localUserId.trim().toLowerCase()) {
      return;
    }

    if (scope === "call" && (!this.activeRoomId || roomId !== this.activeRoomId)) {
      return;
    }

    const normalizedBatch: RTCIceCandidateInit[] = candidates.map((c) => ({
      candidate: c.candidate,
      sdpMid: c.sdpMid ?? undefined,
      sdpMLineIndex: c.sdpMLineIndex ?? undefined,
      usernameFragment: c.usernameFragment ?? undefined,
    }));

    const peer = this.getPeerByScope(scope, fromId, roomId);
    if (!peer) {
      // Пир ещё не создан (например, идёт getUserMedia или Offer в пути) —
      // буферизуем в изолированную очередь, НЕ создавая преждевременный RTCPeerConnection без микрофона
      const earlyKey = this.earlyIceKey(scope, roomId, fromId);
      const existing = this.earlyIceCandidates.get(earlyKey) ?? [];
      existing.push(...normalizedBatch);
      this.earlyIceCandidates.set(earlyKey, existing);
      return;
    }

    await this.enqueueSignaling(peer, async () => {
      for (const init of normalizedBatch) {
        if (peer.pc.signalingState === "closed") return;
        if (!peer.pc.remoteDescription || peer.isSettingRemoteDescription) {
          peer.pendingIceCandidates.push(init);
          continue;
        }

        try {
          await peer.pc.addIceCandidate(init);
        } catch (err) {
          // Устаревшие/битые ICE-кандидаты (OperationError/InvalidStateError при стабильном remoteDescription)
          // не зацикливаем бесконечно; сохраняем только если remoteDescription пропал в процессе rollback (Audit 5.3).
          if (
            (peer.pc.signalingState as RTCSignalingState) !== "closed" &&
            (!peer.pc.remoteDescription || peer.isSettingRemoteDescription)
          ) {
            peer.pendingIceCandidates.push(init);
          } else {
            const msg = err instanceof Error ? err.message : String(err);
            blackBox.logWebRtcNet(
              "WARN",
              `Dropped invalid/stale ICE candidate (${peer.peerId}): ${msg}`
            );
          }
        }
      }
    });
  }

  public async getStreamTelemetry(
    peerId: string | "__self__"
  ): Promise<StreamTelemetry | null> {
    if (peerId === "__self__") {
      const nativeStats = getActiveNativeStreamStats();
      const firstPeer = this.callPeers.values().next().value as
        | ManagedPeer
        | undefined;
      let rttMs = 0;
      let transportType: "p2p" | "turn" | "unknown" = "unknown";
      if (firstPeer && firstPeer.pc.signalingState !== "closed") {
        const link = await collectPeerLinkMetrics(firstPeer.pc, "ui");
        rttMs = link.rttMs;
        transportType = link.transportType;
      }
      if (!nativeStats.active) return null;
      return {
        width: nativeStats.width,
        height: nativeStats.height,
        fps: nativeStats.fps,
        bitrateMbps: nativeStats.bitrateMbps,
        codec: "H264",
        implementation: nativeStats.encoderName || "NativeRust",
        hardwareMode: nativeStats.hardwareMode,
        rttMs,
        transportType,
        captureMethod: nativeStats.captureMethod,
        droppedFrames: nativeStats.droppedFrames,
      };
    }

    const peer = this.callPeers.get(peerKey(peerId));
    if (!peer) return null;
    const link = await collectPeerLinkMetrics(peer.pc, "ui");
    if (peer.remoteNativeDecoder) {
      const dec = peer.remoteNativeDecoder.getTelemetry();
      return {
        width: dec.width,
        height: dec.height,
        fps: dec.fps,
        bitrateMbps: dec.bitrateMbps,
        codec: "H264",
        implementation: dec.encoderName || "WebCodecs",
        hardwareMode: dec.hardwareMode,
        rttMs: link.rttMs,
        transportType: link.transportType,
        droppedFrames: dec.droppedFrames,
      };
    }
    return {
      width: 0,
      height: 0,
      fps: 0,
      bitrateMbps: 0,
      codec: "H264",
      implementation: "NativeRust",
      hardwareMode: "GPU",
      rttMs: link.rttMs,
      transportType: link.transportType,
    };
  }

  public async collectDiagnosticSnapshot(): Promise<DiagnosticTelemetrySnapshot> {
    const audioDiag = audioEngine.getDiagnosticState();
    const peers: DiagnosticTelemetrySnapshot["peers"] = [];
    const nativeStats = getActiveNativeStreamStats();

    for (const [key, peer] of this.callPeers.entries()) {
      let outboundVideo: DiagnosticTelemetrySnapshot["peers"][number]["outboundVideo"];
      let inboundVideo: DiagnosticTelemetrySnapshot["peers"][number]["inboundVideo"];
      let rttMs = 0;
      let transportType = "unknown";

      if (peer.pc.signalingState !== "closed") {
        try {
          const link = await collectPeerLinkMetrics(peer.pc, "ui");
          rttMs = link.rttMs;
          transportType = link.candidateType;
          if (link.candidateType !== "unknown") {
            peer.lastKnownCandidateType = link.candidateType;
          }

          if (this.localScreenStream && nativeStats.active) {
            outboundVideo = {
              width: nativeStats.width,
              height: nativeStats.height,
              fps: nativeStats.fps,
              bitrateMbps: nativeStats.bitrateMbps,
              codec: `H264 (${nativeStats.encoderName})`,
              hardwareMode: nativeStats.hardwareMode,
              qualityLimitationReason: "none",
            };
          }
          if (peer.remoteNativeDecoder) {
            const dec = peer.remoteNativeDecoder.getTelemetry();
            if (dec.width > 0 || dec.fps > 0) {
              inboundVideo = {
                width: dec.width,
                height: dec.height,
                fps: dec.fps,
                bitrateMbps: dec.bitrateMbps,
                codec: `H264 (${dec.encoderName})`,
                hardwareMode: dec.hardwareMode,
              };
            }
          }
        } catch (err) {
          blackBox.logWebRtcNet(
            "WARN",
            `Stats snapshot warning: ${formatDiagnosticError(err)}`
          );
        }
      }

      peers.push({
        peerKey: key,
        iceState: peer.pc.iceConnectionState,
        transportType,
        rttMs,
        ...(outboundVideo ? { outboundVideo } : {}),
        ...(inboundVideo ? { inboundVideo } : {}),
      });
    }

    return {
      ...audioDiag,
      inCall: Boolean(this.activeRoomId),
      screenSharing: Boolean(this.localScreenStream),
      peers,
    };
  }

  public closeDmPeersForUser(peerId: string): void {
    const targetKey = peerKey(peerId);
    let closedAny = false;
    for (const [mapKey, dm] of Array.from(this.dmPeers.entries())) {
      if (peerKey(dm.peerId) === targetKey) {
        this.teardownPeer(dm);
        this.dmPeers.delete(mapKey);
        closedAny = true;
      }
    }
    if (!closedAny) return;
    this.callbacks?.onDmReadyChange(peerId, false);
    this.callbacks?.onDmStateChange?.(peerId, "idle");
  }

  public destroy(): void {
    this.leaveCallRoom();
    for (const dm of this.dmPeers.values()) {
      this.teardownPeer(dm);
    }
    this.dmPeers.clear();
    this.sessionTurnPreferred.clear();
  }

  private resolveDirectDataSessions(peerId: string): P2PDataChannelSession[] {
    const sessions: P2PDataChannelSession[] = [];
    for (const dmPeer of this.findDmPeersForUser(peerId)) {
      if (dmPeer.dataSession?.isOpen()) {
        sessions.push(dmPeer.dataSession);
      }
    }
    const callPeer = this.callPeers.get(peerKey(peerId));
    if (
      callPeer?.dataSession?.isOpen() &&
      !sessions.includes(callPeer.dataSession)
    ) {
      sessions.push(callPeer.dataSession);
    }
    return sessions;
  }

  private ensureCallPeer(
    roomId: string,
    peerId: string,
    peerName: string
  ): ManagedPeer {
    const key = peerKey(peerId);
    const existing = this.callPeers.get(key);
    if (existing && existing.roomId === roomId) {
      existing.peerName = peerName;
      return existing;
    }
    if (existing) {
      this.teardownPeer(existing);
      this.callPeers.delete(key);
    }
    return this.createPeerConnection("call", peerId, peerName, roomId);
  }

  private getPeerByScope(
    scope: SignalScope,
    peerId: string,
    roomId?: string
  ): ManagedPeer | undefined {
    const key = peerKey(peerId);
    if (scope === "call") {
      const peer = this.callPeers.get(key);
      if (peer && peer.roomId === roomId) return peer;
      return undefined;
    }
    return this.dmPeers.get(key);
  }

  private getOrCreatePeerForSignal(
    scope: SignalScope,
    peerId: string,
    roomId?: string
  ): ManagedPeer | null {
    if (scope === "call") {
      if (!this.activeRoomId || roomId !== this.activeRoomId) {
        return null;
      }
      return this.ensureCallPeer(roomId, peerId, peerId.split("#")[0] ?? peerId);
    }

    const key = peerKey(peerId);
    const existing = this.dmPeers.get(key);
    if (
      existing &&
      existing.pc.connectionState !== "failed" &&
      existing.pc.connectionState !== "closed"
    ) {
      return existing;
    }
    if (existing) {
      this.teardownPeer(existing);
      this.dmPeers.delete(key);
    }
    return this.createPeerConnection(
      "dm",
      peerId,
      peerId.split("#")[0] ?? peerId,
      undefined
    );
  }

  private computeIsPolite(peerId: string): boolean {
    // INVARIANT: Perfect Negotiation symmetry — ALWAYS compare canonical normalized userId on both sides
    // (never mix nostrPubkey vs userId conditionally, Audit 5.1).
    return this.localUserId.trim().toLowerCase() < peerId.trim().toLowerCase();
  }

  private enqueueSignaling(
    peer: ManagedPeer,
    task: () => Promise<void>,
    options?: { blockIfUnstable?: boolean }
  ): Promise<void> {
    if (options?.blockIfUnstable && peer.pc.signalingState !== "stable") {
      return peer.signalingChain;
    }
    const run = peer.signalingChain
      .catch((err) => {
        blackBox.logUiActionError("webrtc_signaling_chain", err, {
          peerId: peer.peerId,
        });
      })
      .then(async () => {
        if (peer.pc.signalingState === "closed") return;
        if (options?.blockIfUnstable && peer.pc.signalingState !== "stable") {
          return;
        }
        await task();
      });
    peer.signalingChain = run;
    return run;
  }

  /**
   * Гарантирует, что перед вызовом createOffer() / setLocalDescription() в RTCPeerConnection
   * присутствует хотя бы одна активная m=-секция (DataChannel `sparta-dm-data` / `sparta-call-data`
   * или audio-трансивер), чтобы при `bundlePolicy: "max-bundle"` никогда не возникала ошибка
   * `OperationError: Failed to set local offer sdp: max-bundle configured but session description has no BUNDLE group`.
   */
  private ensurePeerHasMediaOrDataSection(peer: ManagedPeer): void {
    if (peer.pc.signalingState === "closed") return;

    if (peer.scope === "call") {
      this.ensureLocalAudioTrackAttached(peer);
      const hasActiveTransceiver = peer.pc
        .getTransceivers()
        .some((t) => t.direction !== "stopped" && t.currentDirection !== "stopped");
      const hasActiveDc =
        peer.dataChannel !== null && peer.dataChannel.readyState !== "closed";
      if (!hasActiveTransceiver && !hasActiveDc) {
        const prevSuppress = peer.suppressNegotiation;
        peer.suppressNegotiation = true;
        try {
          const dc = peer.pc.createDataChannel("sparta-call-data", {
            ordered: true,
          });
          this.bindDataChannel(peer, dc);
          if (
            !peer.nativeVideoChannel ||
            peer.nativeVideoChannel.readyState === "closed"
          ) {
            const videoDc = peer.pc.createDataChannel("sparta-native-video", {
              ordered: true,
            });
            this.bindNativeVideoChannel(peer, videoDc);
          }
        } finally {
          peer.suppressNegotiation = prevSuppress;
        }
      }
      return;
    }

    // DM scope: гарантируем живой DataChannel `sparta-dm-data` до createOffer()
    const hasActiveDmDc =
      peer.dataChannel !== null && peer.dataChannel.readyState !== "closed";
    const hasActiveTransceiver = peer.pc
      .getTransceivers()
      .some((t) => t.direction !== "stopped" && t.currentDirection !== "stopped");
    if (!hasActiveDmDc && !hasActiveTransceiver) {
      const prevSuppress = peer.suppressNegotiation;
      peer.suppressNegotiation = true;
      try {
        const dc = peer.pc.createDataChannel("sparta-dm-data", {
          ordered: true,
        });
        this.bindDataChannel(peer, dc);
      } finally {
        peer.suppressNegotiation = prevSuppress;
      }
    }
  }

  /**
   * Гарантирует привязку единого локального аудиотрека и явное направление sendrecv
   * на аудиотрансивере до вызова createOffer() / createAnswer().
   */
  private ensureLocalAudioTrackAttached(peer: ManagedPeer): void {
    if (peer.scope !== "call" || peer.pc.signalingState === "closed") return;

    const micStream = audioEngine.getProcessedMicStream();
    const micTrack = micStream
      ?.getAudioTracks()
      .find((t) => t.readyState === "live");

    if (micStream && micTrack) {
      if (!peer.voiceSender) {
        // Проверяем, нет ли уже свободного audio-трансивера (например, созданного remote offer)
        const existingAudioTransceiver = peer.pc
          .getTransceivers()
          .find(
            (t) =>
              t.receiver.track?.kind === "audio" &&
              t.sender !== peer.screenAudioSender &&
              !t.sender.track
          );
        if (existingAudioTransceiver) {
          void existingAudioTransceiver.sender.replaceTrack(micTrack).catch((err) => {
            blackBox.logUiActionError("webrtc_attach_existing_audio_track", err, {
              peerId: peer.peerId,
            });
          });
          existingAudioTransceiver.direction = "sendrecv";
          peer.voiceSender = existingAudioTransceiver.sender;
        } else {
          peer.voiceSender = peer.pc.addTrack(micTrack, micStream);
        }
      }

      // Явно фиксируем двустороннее направление sendrecv и максимальный сетевой приоритет на голосовом трансивере
      for (const transceiver of peer.pc.getTransceivers()) {
        if (transceiver.sender === peer.voiceSender) {
          if (transceiver.direction !== "sendrecv") {
            transceiver.direction = "sendrecv";
          }
          break;
        }
      }
      if (peer.voiceSender) {
        void applyVoiceSenderParameters(
          peer.voiceSender,
          this.audioSettings?.opusBitrateKbps ?? 96
        );
      }
    } else {
      // Режим слушателя (микрофон недоступен): гарантируем хотя бы recvonly audio-трансивер
      const hasAudioTransceiver = peer.pc
        .getTransceivers()
        .some((t) => t.receiver.track?.kind === "audio");
      if (!hasAudioTransceiver) {
        try {
          peer.pc.addTransceiver("audio", { direction: "recvonly" });
        } catch (err) {
          blackBox.logUiActionError("webrtc_add_recvonly_audio_transceiver", err, {
            peerId: peer.peerId,
          });
        }
      }
    }
  }

  private createPeerConnection(
    scope: SignalScope,
    peerId: string,
    peerName: string,
    roomId?: string,
    fastRecovery = false,
    forceRelayOverride = false
  ): ManagedPeer {
    const key = peerKey(peerId);
    const shouldForceRelay =
      this.hasConfiguredTurnServers() &&
      (forceRelayOverride || this.sessionTurnPreferred.has(key));
    const iceConfig = this.buildIceConfiguration(shouldForceRelay);
    const usingRelayOnly = iceConfig.iceTransportPolicy === "relay";
    const pc = new RTCPeerConnection(iceConfig);
    const polite = this.computeIsPolite(peerId);
    const earlyCandidates = this.takeEarlyIceCandidates(scope, roomId, peerId);

    const managed: ManagedPeer = {
      peerId,
      peerName,
      scope,
      roomId,
      pc,
      polite,
      makingOffer: false,
      ignoreOffer: false,
      isSettingRemoteDescription: false,
      suppressNegotiation: true,
      needsRenegotiation: false,
      pendingIceRestart: false,
      signalingChain: Promise.resolve(),
      pendingIceCandidates: [...earlyCandidates],
      dataChannel: null,
      dataSession: null,
      nativeVideoChannel: null,
      nativeVideoFallbackTimer: null,
      remoteNativeDecoder: null,
      awaitingNativeKeyframe: true,
      voiceSender: null,
      screenAudioSender: null,
      expectedScreenStreamId: null,
      remoteVoiceStreamId: null,
      remoteScreenStream: null,
      remoteScreenAudioStreamId: null,
      iceRestartTimer: null,
      iceDisconnectedDebounceTimer: null,
      iceRestartGeneration: 0,
      iceRestartAttempts: 0,
      lastIceRestartAt: 0,
      lastOfferSentAt: 0,
      callRecreateCount: 0,
      iceRestartStartedAt: null,
      initialOfferFallbackTimer: null,
      usingRelayOnly,
      callConnectTimeoutTimer: null,
      callRelayFallbackTried: usingRelayOnly,
      dmConnectTimeoutTimer: null,
      dmRelayFallbackTried: usingRelayOnly,
      backgroundPrewarm: false,
      lastKnownCandidateType: "unknown",
      lastNetSliceAt: Date.now(),
      lastVoiceNetLogAt: 0,
      lastNativeTxBackpressureLogAt: 0,
      lastNativeTxBackpressureAction: "",
      lastNativeSendErrorLogAt: 0,
      maxRemoteFractionLostInSlice: 0,
      nativeOutboundBytesInSlice: 0,
    };

    if (scope === "call") {
      this.callPeers.set(key, managed);
    } else {
      this.dmPeers.set(key, managed);
    }

    pc.ondatachannel = (event) => {
      if (event.channel.label === "sparta-native-video") {
        this.bindNativeVideoChannel(managed, event.channel);
      } else {
        this.bindDataChannel(managed, event.channel);
      }
    };

    if (!polite) {
      const dcLabel =
        scope === "call" ? "sparta-call-data" : "sparta-dm-data";
      const dc = pc.createDataChannel(dcLabel, { ordered: true });
      this.bindDataChannel(managed, dc);
      if (scope === "call") {
        const videoDc = pc.createDataChannel("sparta-native-video", {
          ordered: true,
        });
        this.bindNativeVideoChannel(managed, videoDc);
      }
    }

    const initialScreenStream =
      scope === "call" && this.localScreenStream && this.localScreenConfig
        ? { stream: this.localScreenStream, config: this.localScreenConfig }
        : null;

    if (scope === "call") {
      this.ensureLocalAudioTrackAttached(managed);
    }

    pc.onicecandidate = (event) => {
      if (!event.candidate) {
        // Сбор ICE-кандидатов завершён: немедленно отправляем остаток батча
        nostrSignaling.flushIceCandidates(
          managed.scope,
          managed.roomId,
          managed.peerId
        );
        return;
      }
      const candStr = event.candidate.candidate || "";
      const isRelayCandidate =
        event.candidate.type === "relay" || /\btyp\s+relay\b/i.test(candStr);
      nostrSignaling.queueIceCandidate(
        managed.scope,
        managed.roomId,
        managed.peerId,
        {
          candidate: candStr,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
          usernameFragment: event.candidate.usernameFragment,
        }
      );
      // Relay-кандидаты отправляем немедленно (без 140 мс задержки батча), чтобы TURN был готов с первых миллисекунд
      if (isRelayCandidate) {
        nostrSignaling.flushIceCandidates(
          managed.scope,
          managed.roomId,
          managed.peerId
        );
      }
    };

    pc.oniceconnectionstatechange = () => {
      this.handlePeerConnectivityChange(managed, "ice");
    };

    pc.onconnectionstatechange = () => {
      this.handlePeerConnectivityChange(managed, "connection");
    };

    pc.ontrack = (event) => {
      this.handleRemoteTrack(managed, event);
    };

    pc.onnegotiationneeded = () => {
      if (managed.suppressNegotiation) return;
      void this.enqueueSignaling(managed, () => this.negotiateOffer(managed));
    };

    managed.suppressNegotiation = false;

    // Стартовое согласование без встречного glare:
    // Если локальный стрим уже активен, привязываем его аудио-трансивер строго внутри signalingChain ДО Offer (Audit 5.3).
    if (initialScreenStream) {
      void this.enqueueSignaling(managed, () =>
        this.attachLocalScreenToPeer(
          managed,
          initialScreenStream.stream,
          initialScreenStream.config,
          false
        )
      );
    }

    // Impolite-пир сразу отправляет Offer; Polite-пир ждёт Offer (с резервным таймером на случай потери пакета).
    if (!polite) {
      void this.enqueueSignaling(managed, () => this.negotiateOffer(managed));
    } else {
      const fallbackDelay =
        scope === "call"
          ? fastRecovery
            ? POLITE_RECOVERY_OFFER_FALLBACK_MS
            : POLITE_INITIAL_OFFER_FALLBACK_MS
          : POLITE_DM_OFFER_FALLBACK_MS;
      managed.initialOfferFallbackTimer = window.setTimeout(() => {
        managed.initialOfferFallbackTimer = null;
        if (
          managed.pc.signalingState === "stable" &&
          !managed.pc.remoteDescription &&
          !managed.pc.localDescription
        ) {
          void this.enqueueSignaling(managed, () =>
            this.negotiateOffer(managed)
          );
        }
      }, fallbackDelay);
    }

    if (scope === "call") {
      if (!usingRelayOnly) {
        this.armCallConnectTimeout(managed);
      }
    } else {
      this.armDmConnectTimeout(managed);
    }

    return managed;
  }

  private clearCallConnectTimeout(peer: ManagedPeer): void {
    if (peer.callConnectTimeoutTimer !== null) {
      window.clearTimeout(peer.callConnectTimeoutTimer);
      peer.callConnectTimeoutTimer = null;
    }
  }

  private armCallConnectTimeout(peer: ManagedPeer): void {
    if (peer.scope !== "call") return;
    this.clearCallConnectTimeout(peer);
    if (peer.usingRelayOnly || peer.callRelayFallbackTried) return;
    if (!this.hasConfiguredTurnServers()) return;

    peer.callConnectTimeoutTimer = window.setTimeout(() => {
      peer.callConnectTimeoutTimer = null;
      if (peer.pc.signalingState === "closed") return;
      if (!this.activeRoomId || peer.roomId !== this.activeRoomId) return;
      if (this.callPeers.get(peerKey(peer.peerId)) !== peer) return;

      const ice = peer.pc.iceConnectionState;
      if (ice === "connected" || ice === "completed") return;
      if (!this.isNetworkReadyForSignaling()) return;

      // Пока signalingState !== "stable" (например, have-local-offer), НЕ ломаем PeerConnection
      if (peer.pc.signalingState !== "stable" || peer.makingOffer) {
        if (ice === "failed" || ice === "disconnected") {
          peer.needsRenegotiation = true;
          peer.pendingIceRestart = true;
        }
        return;
      }

      this.triggerCallTurnFallback(peer, "timeout");
    }, CALL_TURN_FALLBACK_TIMEOUT_MS);
  }

  private triggerCallTurnFallback(
    peer: ManagedPeer,
    reason: "timeout" | "ice_failed"
  ): boolean {
    if (peer.scope !== "call") return false;
    if (peer.pc.signalingState === "closed") return false;
    if (!this.activeRoomId || peer.roomId !== this.activeRoomId) return false;
    if (peer.usingRelayOnly || peer.callRelayFallbackTried) return false;
    if (!this.hasConfiguredTurnServers()) return false;
    if (!this.isNetworkReadyForSignaling()) return false;

    // Строгий запрет на разрушение/пересоздание PeerConnection при нестабильном signalingState
    if (peer.pc.signalingState !== "stable" || peer.makingOffer) {
      peer.needsRenegotiation = true;
      peer.pendingIceRestart = true;
      return false;
    }

    const relayCfg = this.buildIceConfiguration(true);
    if (relayCfg.iceTransportPolicy !== "relay") return false;

    this.clearCallConnectTimeout(peer);
    this.clearIceRestartTimers(peer);

    peer.callRelayFallbackTried = true;
    peer.usingRelayOnly = true;
    this.sessionTurnPreferred.add(peerKey(peer.peerId));

    blackBox.logWebRtcNet(
      "WARN",
      `WEBRTC_CALL_TURN_FALLBACK | peerId=${peer.peerId} reason=${reason} action=restart_ice`
    );

    this.callbacks?.onPeerMetaChange(peer.peerId, {
      state: "reconnecting",
      rttMs: 0,
      transportType: "turn",
    });

    if (peer.iceRestartStartedAt === null) {
      peer.iceRestartStartedAt = Date.now();
    }

    // Применяем relay-политику на лету (если поддерживается) и выполняем штатный restartIce() без разрушения PC
    try {
      peer.pc.setConfiguration(relayCfg);
    } catch {
      // TURN-серверы уже включены в iceServers ("all"), поэтому штатный restartIce() сразу соберёт relay-кандидаты
    }

    this.ensurePeerHasMediaOrDataSection(peer);
    peer.lastIceRestartAt = Date.now();
    void this.enqueueSignaling(peer, () => this.negotiateOffer(peer, true), {
      blockIfUnstable: true,
    });
    this.scheduleIceRestart(
      peer,
      TURN_FALLBACK_FOLLOWUP_DELAY_MS,
      "turn_fallback_followup",
      false
    );

    return true;
  }

  private triggerDmTurnFallback(
    peer: ManagedPeer,
    reason: "timeout" | "ice_failed"
  ): void {
    if (peer.scope !== "dm" || peer.pc.signalingState === "closed") return;
    // Блокируем повторный запуск DM TURN fallback при нестабильном signalingState
    if (peer.pc.signalingState !== "stable" || peer.makingOffer) {
      return;
    }
    peer.dmRelayFallbackTried = true;
    this.clearDmConnectTimeout(peer);

    const hasTurn = this.hasConfiguredTurnServers();
    if (hasTurn) {
      peer.usingRelayOnly = true;
      this.sessionTurnPreferred.add(peerKey(peer.peerId));
      this.callbacks?.onDmStateChange?.(peer.peerId, "relay_fallback");
      blackBox.logEvent(
        "WEBRTC_DM_TURN_FALLBACK",
        {
          peerId: peer.peerId,
          reason,
          iceState: peer.pc.iceConnectionState,
          connState: peer.pc.connectionState,
        },
        false
      );

      // Переводим зависшее DM-соединение на гарантированный TURN-релей и делаем ICE Restart
      const relayCfg = this.buildIceConfiguration(true);
      if (relayCfg.iceTransportPolicy === "relay") {
        try {
          peer.pc.setConfiguration(relayCfg);
        } catch {
          // Некоторые версии WebView игнорируют смену policy — всё равно делаем ICE Restart
        }
      }
    }

    // Гарантируем наличие DataChannel `sparta-dm-data` до createOffer(), даже если этот пир polite
    this.ensurePeerHasMediaOrDataSection(peer);

    if (!peer.pc.remoteDescription) {
      nostrSignaling.sendDirect(peer.peerId, {
        type: "dm_peer_request",
        from: {
          userId: this.localUserId,
          nickname: this.localNickname,
          avatarColor: this.localAvatarColor,
          nostrPubkey: this.localNostrPubkey,
        },
      });
    }
    void this.enqueueSignaling(peer, () => this.negotiateOffer(peer, true), {
      blockIfUnstable: true,
    });
    this.armDmConnectTimeout(peer);
  }

  private clearDmConnectTimeout(peer: ManagedPeer): void {
    if (peer.dmConnectTimeoutTimer !== null) {
      window.clearTimeout(peer.dmConnectTimeoutTimer);
      peer.dmConnectTimeoutTimer = null;
    }
  }

  private armDmConnectTimeout(peer: ManagedPeer): void {
    if (peer.scope !== "dm") return;
    this.clearDmConnectTimeout(peer);

    peer.dmConnectTimeoutTimer = window.setTimeout(() => {
      peer.dmConnectTimeoutTimer = null;
      if (peer.pc.signalingState === "closed") return;
      if (peer.dataSession?.isOpen() || this.isDmConnected(peer.peerId)) return;
      if (!this.isNetworkReadyForSignaling()) {
        this.teardownPeer(peer);
        this.dmPeers.delete(peerKey(peer.peerId));
        this.callbacks?.onDmReadyChange(peer.peerId, false);
        this.callbacks?.onDmStateChange?.(peer.peerId, "idle");
        return;
      }
      if (this.isCallSignalingOrRecoveringForPeer(peer.peerId)) {
        // Не мешаем активному восстановлению звонка с этим же пиром — проверим DM позже
        this.armDmConnectTimeout(peer);
        return;
      }

      if (!peer.dmRelayFallbackTried) {
        if (peer.pc.signalingState === "stable" && !peer.makingOffer) {
          this.triggerDmTurnFallback(peer, "timeout");
        } else if (peer.backgroundPrewarm && Date.now() - peer.lastOfferSentAt >= DM_CONNECT_TIMEOUT_MS) {
          // Фоновый прогрев DM не получил Answer от удалённого пира (например, он занят звонком/офлайн):
          // тихо закрываем фоновый прогрев БЕЗ разрушительного пересоздания в have-local-offer
          this.teardownPeer(peer);
          if (this.dmPeers.get(peerKey(peer.peerId)) === peer) {
            this.dmPeers.delete(peerKey(peer.peerId));
          }
          this.callbacks?.onDmStateChange?.(peer.peerId, "idle");
          this.callbacks?.onDmReadyChange(peer.peerId, false);
        } else {
          // Запрещено пересоздавать PeerConnection при signalingState !== "stable" (have-local-offer):
          // ставим в очередь штатный restartIce() после стабилизации и ждём Answer
          if (
            peer.pc.iceConnectionState === "failed" ||
            peer.pc.iceConnectionState === "disconnected"
          ) {
            peer.needsRenegotiation = true;
            peer.pendingIceRestart = true;
          }
          this.armDmConnectTimeout(peer);
        }
      } else if (!this.isDmConnected(peer.peerId)) {
        if (peer.backgroundPrewarm) {
          // Тихий сброс фонового прогрева — при открытии чата пользователь сразу получит свежую попытку
          this.teardownPeer(peer);
          this.dmPeers.delete(peerKey(peer.peerId));
          this.callbacks?.onDmStateChange?.(peer.peerId, "idle");
          this.callbacks?.onDmReadyChange(peer.peerId, false);
        } else {
          this.callbacks?.onDmStateChange?.(peer.peerId, "failed");
          this.callbacks?.onDmReadyChange(peer.peerId, false);
        }
      }
    }, DM_CONNECT_TIMEOUT_MS);
  }

  private bindDataChannel(peer: ManagedPeer, dc: RTCDataChannel): void {
    peer.dataSession?.dispose();
    peer.dataChannel = dc;

    const session = new P2PDataChannelSession(peer.peerId, dc, {
      onChatMessage: (peerId, msg) => {
        this.callbacks?.onChatMessage(peerId, msg);
      },
      onFileProgress: (channelKey, fileId, progress, status, objectUrl) => {
        this.callbacks?.onFileProgress(
          channelKey,
          fileId,
          progress,
          status,
          objectUrl
        );
      },
      onStreamMeta: (peerId, screenStreamId, hasAudio) => {
        const target = this.callPeers.get(peerKey(peerId));
        if (!target) return;
        target.expectedScreenStreamId = screenStreamId;
        if (!screenStreamId) {
          target.remoteNativeDecoder?.dispose();
          target.remoteNativeDecoder = null;
          target.remoteScreenStream = null;
          target.remoteScreenAudioStreamId = null;
          audioEngine.detachRemoteStreamAudio(target.peerId);
          blackBox.clearActiveVideoTelemetry();
          this.callbacks?.onRemoteScreenRemoved(target.peerId);
        } else if (target.remoteScreenStream) {
          this.callbacks?.onRemoteScreenAdded({
            peerId: target.peerId,
            peerName: target.peerName,
            stream: target.remoteScreenStream,
            hasAudio:
              hasAudio ||
              target.remoteScreenStream.getAudioTracks().length > 0,
          });
        }
      },
    });
    peer.dataSession = session;

    dc.onopen = () => {
      this.clearDmConnectTimeout(peer);
      if (peer.scope === "dm") {
        this.callbacks?.onDmReadyChange(peer.peerId, true);
        this.callbacks?.onDmStateChange?.(peer.peerId, "connected");
      }
      if (peer.scope === "call" && this.localScreenStream) {
        session.sendStreamMeta(
          this.localScreenStream.id,
          this.localScreenStream.getAudioTracks().length > 0
        );
      }
    };

    dc.onclose = () => {
      if (peer.scope === "dm") {
        const stillOpen = this.isDmConnected(peer.peerId);
        this.callbacks?.onDmReadyChange(peer.peerId, stillOpen);
        if (!stillOpen) {
          this.callbacks?.onDmStateChange?.(peer.peerId, "failed");
        }
      }
    };
  }

  private bindNativeVideoChannel(peer: ManagedPeer, dc: RTCDataChannel): void {
    if (peer.nativeVideoChannel && peer.nativeVideoChannel !== dc) {
      peer.nativeVideoChannel.onmessage = null;
      peer.nativeVideoChannel.onopen = null;
      peer.nativeVideoChannel.onerror = null;
      peer.nativeVideoChannel.onclose = null;
      try {
        peer.nativeVideoChannel.close();
      } catch {
        // Игнорируем
      }
    }
    dc.binaryType = "arraybuffer";
    peer.nativeVideoChannel = dc;
    peer.awaitingNativeKeyframe = true;

    dc.onopen = () => {
      if (peer.nativeVideoFallbackTimer !== null) {
        window.clearTimeout(peer.nativeVideoFallbackTimer);
        peer.nativeVideoFallbackTimer = null;
      }
      peer.awaitingNativeKeyframe = true;
      if (this.localScreenStream) {
        requestNativeStreamKeyframe();
      }
    };

    dc.onmessage = (event: MessageEvent) => {
      if (typeof event.data === "string") {
        if (event.data === "ANDR_IDR" && this.localScreenStream) {
          peer.awaitingNativeKeyframe = true;
          requestNativeStreamKeyframe();
        }
        return;
      }
      if (!(event.data instanceof ArrayBuffer)) return;
      if (!peer.remoteNativeDecoder) {
        const decoder = new NativeH264CanvasDecoder(
          1280,
          720,
          60,
          () => {
            const decodedStream = decoder.getStream();
            peer.remoteScreenStream = decodedStream;
            this.callbacks?.onRemoteScreenAdded({
              peerId: peer.peerId,
              peerName: peer.peerName,
              stream: decodedStream,
              hasAudio: Boolean(peer.remoteScreenAudioStreamId),
            });
          },
          peer.peerId,
          () => {
            if (dc.readyState === "open") {
              try {
                dc.send("ANDR_IDR");
                return true;
              } catch (err) {
                blackBox.logWebRtcNet(
                  "WARN",
                  `Native video dc.send(ANDR_IDR) failed (${peer.peerId}): label=${dc.label} state=${dc.readyState} err=${err instanceof Error ? err.message : String(err)}`
                );
                return false;
              }
            }
            return false;
          }
        );
        peer.remoteNativeDecoder = decoder;
        peer.remoteScreenStream = decoder.getStream();
        const isRelay =
          peer.usingRelayOnly || peer.lastKnownCandidateType === "relay";
        decoder.setNetworkConditions(isRelay, isRelay ? 120 : 30);
      }
      peer.remoteNativeDecoder.pushChunkPacket(event.data);
    };

    dc.onerror = (event: Event) => {
      const rtcErr = (event as RTCErrorEvent).error;
      const detail = rtcErr?.message || rtcErr?.errorDetail || "channel_error";
      blackBox.logWebRtcNet(
        "WARN",
        `Native video DataChannel error (${peer.peerId}): label=${dc.label} state=${dc.readyState} detail=${detail}`
      );
    };

    dc.onclose = () => {
      if (peer.nativeVideoChannel === dc) {
        peer.nativeVideoChannel = null;
        if (peer.remoteNativeDecoder) {
          peer.remoteNativeDecoder.dispose();
          peer.remoteNativeDecoder = null;
          peer.remoteScreenStream = null;
          peer.remoteScreenAudioStreamId = null;
          audioEngine.detachRemoteStreamAudio(peer.peerId);
          blackBox.clearActiveVideoTelemetry();
          this.callbacks?.onRemoteScreenRemoved(peer.peerId);
        }
        blackBox.logWebRtcNet(
          "WARN",
          `Native video DataChannel closed (${peer.peerId}): label=${dc.label} ice=${peer.pc.iceConnectionState}`
        );
      }
    };
  }

  private async attachLocalScreenToPeer(
    peer: ManagedPeer,
    stream: MediaStream,
    _config: StreamQualityConfig,
    triggerRenegotiation = true
  ): Promise<void> {
    if (peer.pc.signalingState === "closed") return;

    const audioTrack = stream.getAudioTracks()[0];

    peer.dataSession?.sendStreamMeta(stream.id, Boolean(audioTrack), Date.now());
    peer.awaitingNativeKeyframe = true;

    // Видеопоток передаётся напрямую из нативного Rust-энкодера (H.264) по выделенному
    // каналу `sparta-native-video`; системный звук игры (WASAPI Process Loopback без PID Andromeda)
    // идёт через выделенный Opus 192 kbps sendonly трансивер.
    peer.suppressNegotiation = true;
    try {
      if (audioTrack) {
        if (
          peer.screenAudioSender &&
          peer.screenAudioSender !== peer.voiceSender
        ) {
          try {
            peer.pc.removeTrack(peer.screenAudioSender);
          } catch (err) {
            blackBox.logWebRtcNet(
              "WARN",
              `removeTrack(old screenAudio) warning (${peer.peerId}): ${formatDiagnosticError(err)}`
            );
          }
          peer.screenAudioSender = null;
        }
        const screenAudioTransceiver = peer.pc.addTransceiver(audioTrack, {
          direction: "sendonly",
          streams: [stream],
        });
        peer.screenAudioSender = screenAudioTransceiver.sender;
        try {
          await applyScreenAudioSenderParameters(peer.screenAudioSender);
        } catch (err) {
          blackBox.logWebRtcNet(
            "WARN",
            `screenAudio parameters warning (${peer.peerId}): ${formatDiagnosticError(err)}`
          );
        }
      }
    } finally {
      peer.suppressNegotiation = false;
    }

    if (triggerRenegotiation && audioTrack) {
      await this.enqueueSignaling(peer, () => this.negotiateOffer(peer));
    }
  }

  private async negotiateOffer(
    peer: ManagedPeer,
    iceRestart = false
  ): Promise<void> {
    if (peer.pc.signalingState === "closed") return;

    if (peer.initialOfferFallbackTimer !== null) {
      window.clearTimeout(peer.initialOfferFallbackTimer);
      peer.initialOfferFallbackTimer = null;
    }

    // Не создаём локальный Offer, пока браузер офлайн или нет подключённых Nostr-релеев:
    // иначе RTCPeerConnection застрянет в have-local-offer с недоставленным Offer.
    if (!this.isNetworkReadyForSignaling()) {
      if (peer.scope === "call") {
        peer.needsRenegotiation = true;
        if (iceRestart) {
          peer.pendingIceRestart = true;
        }
      }
      return;
    }

    // Исключаем одновременный Offer по DM во время активного согласования/восстановления звонка с тем же peerId
    if (
      peer.scope === "dm" &&
      this.isCallSignalingOrRecoveringForPeer(peer.peerId)
    ) {
      return;
    }

    // Если сейчас уже идёт SDP-обмен — ставим в очередь, а не теряем renegotiation.
    // Особый случай при ICE Restart: если предыдущий локальный Offer потерялся в момент обрыва сети
    // (signalingState === "have-local-offer"), безопасно откатываем его, чтобы не заблокировать реконнект.
    if (
      iceRestart &&
      !peer.makingOffer &&
      peer.pc.signalingState === "have-local-offer"
    ) {
      try {
        await peer.pc.setLocalDescription({ type: "rollback" });
      } catch (rbErr) {
        blackBox.logWebRtcNet(
          "WARN",
          `Rollback before ICE restart skipped (${peer.peerId}): ${formatDiagnosticError(rbErr)}`
        );
      }
    }

    if (peer.makingOffer || peer.pc.signalingState !== "stable") {
      peer.needsRenegotiation = true;
      if (iceRestart) {
        peer.pendingIceRestart = true;
      }
      return;
    }

    try {
      peer.makingOffer = true;
      peer.needsRenegotiation = false;
      peer.pendingIceRestart = false;

      // Гарантируем хотя бы одну активную m=-секцию (audio transceiver или DataChannel)
      // строго ДО createOffer() / setLocalDescription(), исключая ошибку max-bundle без BUNDLE-группы.
      this.ensurePeerHasMediaOrDataSection(peer);

      if (iceRestart && typeof peer.pc.restartIce === "function") {
        try {
          peer.pc.restartIce();
        } catch (restartErr) {
          blackBox.logWebRtcNet(
            "WARN",
            `pc.restartIce() warning (${peer.peerId}): ${formatDiagnosticError(restartErr)}`
          );
        }
      }

      const offer = await peer.pc.createOffer(
        iceRestart ? { iceRestart: true } : undefined
      );
      if (!offer.sdp || !hasActiveMediaSection(offer.sdp)) {
        blackBox.logWebRtcNet(
          "WARN",
          `Skipping empty local offer without m= section (${peer.peerId}, scope=${peer.scope})`
        );
        return;
      }
      const targets = this.resolveEffectiveScreenTargets(
        peer.lastKnownCandidateType === "relay"
      );
      const activeCfg = this.localScreenConfig ?? this.preferredStreamConfig;
      const tunedSdp = offer.sdp
        ? tuneSdpForSparta(offer.sdp, {
            opusBitrateKbps: this.audioSettings?.opusBitrateKbps ?? 96,
            videoMinBitrateMbps: targets.minBitrate / 1_000_000,
            videoStartBitrateMbps: targets.startBitrate / 1_000_000,
            videoMaxBitrateMbps: targets.maxBitrate / 1_000_000,
            preferHardwareVideoCodecs: true,
            videoEncoderPreference: activeCfg.encoder,
            keepHighReceiveCeiling: !this.localScreenStream,
          })
        : "";

      try {
        await peer.pc.setLocalDescription({ type: "offer", sdp: tunedSdp });
      } catch (sdpErr) {
        blackBox.logUiActionError("webrtc_set_local_offer_sdp", sdpErr, {
          peerId: peer.peerId,
        });
        await peer.pc.setLocalDescription(offer);
      }

      if (peer.pc.localDescription?.sdp) {
        const sent = nostrSignaling.sendDirect(peer.peerId, {
          type: "rtc_offer",
          scope: peer.scope,
          roomId: peer.roomId,
          sdp: {
            type: "offer",
            sdp: peer.pc.localDescription.sdp,
          },
        });
        if (sent) {
          peer.lastOfferSentAt = Date.now();
        } else {
          // Ни один релей не принял Offer — откатываем localDescription, чтобы не остаться в have-local-offer
          if (
            (peer.pc.signalingState as RTCSignalingState) === "have-local-offer"
          ) {
            try {
              await peer.pc.setLocalDescription({ type: "rollback" });
            } catch {
              // Откат не удался — исправим при восстановлении релеев
            }
          }
          if (peer.scope === "call") {
            peer.needsRenegotiation = true;
            if (iceRestart) {
              peer.pendingIceRestart = true;
            }
          }
        }
      }
    } catch (err) {
      blackBox.logWebRtcNet(
        "WARN",
        `WebRTC offer generation error (${peer.peerId}): ${formatDiagnosticError(err)}`
      );
    } finally {
      peer.makingOffer = false;
      if (
        peer.needsRenegotiation &&
        peer.pc.signalingState === "stable" &&
        this.isNetworkReadyForSignaling()
      ) {
        const nextRestart = peer.pendingIceRestart;
        peer.needsRenegotiation = false;
        peer.pendingIceRestart = false;
        void this.enqueueSignaling(peer, () =>
          this.negotiateOffer(peer, nextRestart)
        );
      }
    }
  }

  private async processRemoteDescription(
    peer: ManagedPeer,
    description: RTCSessionDescriptionPayload
  ): Promise<void> {
    if (peer.pc.signalingState === "closed") return;

    if (peer.initialOfferFallbackTimer !== null) {
      window.clearTimeout(peer.initialOfferFallbackTimer);
      peer.initialOfferFallbackTimer = null;
    }

    try {
      const offerCollision =
        description.type === "offer" &&
        (peer.makingOffer || peer.pc.signalingState !== "stable");

      peer.ignoreOffer = !peer.polite && offerCollision;
      if (peer.ignoreOffer) {
        return;
      }

      if (offerCollision && peer.polite && peer.pc.signalingState !== "stable") {
        await peer.pc.setLocalDescription({ type: "rollback" });
      }

      if (
        description.type === "answer" &&
        peer.pc.signalingState !== "have-local-offer"
      ) {
        blackBox.logWebRtcNet(
          "WARN",
          `Ignoring unexpected Answer (${peer.peerId}) in signalingState=${peer.pc.signalingState}`
        );
        return;
      }

      peer.isSettingRemoteDescription = true;

      const targets = this.resolveEffectiveScreenTargets(
        peer.lastKnownCandidateType === "relay"
      );
      const activeCfg = this.localScreenConfig ?? this.preferredStreamConfig;
      const isRemoteAnswerForLocalSender =
        description.type === "answer" && Boolean(this.localScreenStream);

      const tunedRemoteSdp = tuneSdpForSparta(description.sdp, {
        opusBitrateKbps: this.audioSettings?.opusBitrateKbps ?? 96,
        videoMinBitrateMbps: targets.minBitrate / 1_000_000,
        videoStartBitrateMbps: targets.startBitrate / 1_000_000,
        videoMaxBitrateMbps: targets.maxBitrate / 1_000_000,
        preferHardwareVideoCodecs: true,
        videoEncoderPreference: activeCfg.encoder,
        keepHighReceiveCeiling: !isRemoteAnswerForLocalSender,
      });

      try {
        await peer.pc.setRemoteDescription({
          type: description.type,
          sdp: tunedRemoteSdp,
        });
      } catch (remoteErr) {
        blackBox.logUiActionError("webrtc_set_remote_sdp", remoteErr, {
          peerId: peer.peerId,
          type: description.type,
        });
        await peer.pc.setRemoteDescription({
          type: description.type,
          sdp: description.sdp,
        });
      }
      peer.isSettingRemoteDescription = false;

      // Строго после setRemoteDescription применяем все отложенные ICE-кандидаты (включая ранние TURN relay)
      const earlyCandidates = this.takeEarlyIceCandidates(
        peer.scope,
        peer.roomId,
        peer.peerId
      );
      const queued = [...earlyCandidates, ...peer.pendingIceCandidates.splice(0)];
      if (queued.length > 0) {
        for (const cand of queued) {
          try {
            await peer.pc.addIceCandidate(cand);
          } catch {
            // Устаревший кандидат от отката — пропускаем
          }
        }
      }

      if (description.type === "offer") {
        // Гарантируем локальный микрофон и направление sendrecv строго ДО createAnswer()
        this.ensureLocalAudioTrackAttached(peer);

        const answer = await peer.pc.createAnswer();
        const tunedAnswer = answer.sdp
          ? tuneSdpForSparta(answer.sdp, {
              opusBitrateKbps: this.audioSettings?.opusBitrateKbps ?? 96,
              videoMinBitrateMbps: targets.minBitrate / 1_000_000,
              videoStartBitrateMbps: targets.startBitrate / 1_000_000,
              videoMaxBitrateMbps: targets.maxBitrate / 1_000_000,
              preferHardwareVideoCodecs: true,
              videoEncoderPreference: activeCfg.encoder,
              keepHighReceiveCeiling: !this.localScreenStream,
            })
          : "";

        try {
          await peer.pc.setLocalDescription({
            type: "answer",
            sdp: tunedAnswer,
          });
        } catch (ansErr) {
          blackBox.logUiActionError("webrtc_set_local_answer_sdp", ansErr, {
            peerId: peer.peerId,
          });
          await peer.pc.setLocalDescription(answer);
        }

        if (peer.pc.localDescription?.sdp) {
          nostrSignaling.sendDirect(peer.peerId, {
            type: "rtc_answer",
            scope: peer.scope,
            roomId: peer.roomId,
            sdp: {
              type: "answer",
              sdp: peer.pc.localDescription.sdp,
            },
          });
        }
      }

      if (peer.voiceSender) {
        await applyVoiceSenderParameters(
          peer.voiceSender,
          this.audioSettings?.opusBitrateKbps ?? 96
        );
      }

      // Если во время обмена SDP накопилось новое согласование (например, старт стрима) — запускаем
      if (
        peer.needsRenegotiation &&
        peer.pc.signalingState === "stable" &&
        this.isNetworkReadyForSignaling()
      ) {
        const nextRestart = peer.pendingIceRestart;
        peer.needsRenegotiation = false;
        peer.pendingIceRestart = false;
        void this.enqueueSignaling(peer, () =>
          this.negotiateOffer(peer, nextRestart)
        );
      }
    } catch (err) {
      peer.isSettingRemoteDescription = false;
      blackBox.logWebRtcNet(
        "WARN",
        `SDP processing error (${peer.peerId}): ${formatDiagnosticError(err)}`
      );
    }
  }

  private handleRemoteTrack(peer: ManagedPeer, event: RTCTrackEvent): void {
    const stream = event.streams[0] ?? new MediaStream([event.track]);

    if (event.track.kind === "video") {
      peer.expectedScreenStreamId = stream.id;
      peer.remoteScreenStream = stream;

      const emitScreen = () => {
        if (peer.remoteScreenStream?.id !== stream.id) return;
        this.callbacks?.onRemoteScreenAdded({
          peerId: peer.peerId,
          peerName: peer.peerName,
          stream,
          hasAudio:
            stream.getAudioTracks().length > 0 ||
            peer.remoteScreenAudioStreamId === stream.id,
        });
      };

      const clearScreen = () => {
        if (peer.remoteScreenStream?.id === stream.id) {
          peer.remoteScreenStream = null;
          peer.remoteScreenAudioStreamId = null;
          audioEngine.detachRemoteStreamAudio(peer.peerId);
          this.callbacks?.onRemoteScreenRemoved(peer.peerId);
        }
      };

      event.track.onended = clearScreen;
      event.track.onunmute = emitScreen;
      stream.onremovetrack = (removeEv) => {
        if (removeEv.track.kind === "video") {
          clearScreen();
        }
      };

      if (peer.remoteVoiceStreamId === stream.id) {
        peer.remoteVoiceStreamId = null;
        audioEngine.detachRemoteVoice(peer.peerId);
        peer.remoteScreenAudioStreamId = stream.id;
        void audioEngine.attachRemoteStreamAudio(peer.peerId, stream);
      }

      emitScreen();
      return;
    }

    if (event.track.kind === "audio") {
      const isScreenAudio =
        (peer.expectedScreenStreamId !== null &&
          stream.id === peer.expectedScreenStreamId) ||
        (peer.remoteScreenStream !== null &&
          stream.id === peer.remoteScreenStream.id) ||
        (peer.remoteVoiceStreamId !== null &&
          peer.remoteVoiceStreamId !== stream.id);

      event.track.onunmute = () => {
        void audioEngine.resumeContextIfNeeded();
        if (!isScreenAudio) {
          void audioEngine.attachRemoteVoice(
            peer.peerId,
            stream,
            event.receiver
          );
        }
      };

      if (isScreenAudio) {
        peer.remoteScreenAudioStreamId = stream.id;
        void audioEngine.attachRemoteStreamAudio(peer.peerId, stream);
        if (peer.remoteScreenStream) {
          this.callbacks?.onRemoteScreenAdded({
            peerId: peer.peerId,
            peerName: peer.peerName,
            stream: peer.remoteScreenStream,
            hasAudio: true,
          });
        }
      } else {
        peer.remoteVoiceStreamId = stream.id;
        void audioEngine.attachRemoteVoice(peer.peerId, stream, event.receiver);
      }
    }
  }

  public handleSignalingRelaysRecovered(): void {
    if (!this.activeRoomId || !this.hasDisconnectedCallPeers()) return;
    if (this.relayRecoveryTimer !== null) {
      window.clearTimeout(this.relayRecoveryTimer);
    }
    this.relayRecoveryTimer = window.setTimeout(() => {
      this.relayRecoveryTimer = null;
      if (!this.activeRoomId) return;
      this.recoverActiveCallPeers("relays_recovered");
    }, RELAY_RECOVERY_DEBOUNCE_MS);
  }

  private recreateCallPeerConnection(
    peer: ManagedPeer,
    reason: string,
    forceRelayOverride = false
  ): void {
    if (
      peer.scope !== "call" ||
      !this.activeRoomId ||
      peer.roomId !== this.activeRoomId
    ) {
      return;
    }

    // Жёсткий запрет на пересоздание PeerConnection, пока signalingState !== "stable" (например, have-local-offer)
    if (peer.pc.signalingState !== "stable" || peer.makingOffer) {
      peer.needsRenegotiation = true;
      peer.pendingIceRestart = true;
      blackBox.logWebRtcNet(
        "INFO",
        `Deferred PeerConnection recreate for ${peer.peerId}: signalingState=${peer.pc.signalingState} makingOffer=${peer.makingOffer} reason=${reason} (queued restartIce)`
      );
      return;
    }

    const { peerId, peerName, roomId } = peer;
    const nextRecreateCount = peer.callRecreateCount + 1;
    const prevIceState = peer.pc.iceConnectionState;
    const prevSignalingState = peer.pc.signalingState;

    if (nextRecreateCount > MAX_CALL_RECREATE_ATTEMPTS) {
      blackBox.logEvent(
        "WEBRTC_ICE_RESTART_EXHAUSTED",
        {
          peerId,
          scope: "call",
          attempts: peer.iceRestartAttempts,
          recreateAttempts: peer.callRecreateCount,
          iceState: prevIceState,
          connectionState: peer.pc.connectionState,
          reason,
        },
        true
      );
      this.callbacks?.onPeerMetaChange(peerId, {
        state: "failed",
        rttMs: 0,
        transportType: "unknown",
      });
      return;
    }

    blackBox.logEvent(
      "WEBRTC_CALL_PEER_RECREATED",
      {
        peerId,
        reason,
        recreateAttempt: nextRecreateCount,
        maxRecreateAttempts: MAX_CALL_RECREATE_ATTEMPTS,
        prevIceState,
        prevSignalingState,
      },
      false
    );

    this.callbacks?.onPeerMetaChange(peerId, {
      state: "reconnecting",
      rttMs: 0,
      transportType: "unknown",
    });

    const key = peerKey(peerId);
    this.teardownPeer(peer);
    if (this.callPeers.get(key) === peer) {
      this.callPeers.delete(key);
    }

    const fresh = this.createPeerConnection(
      "call",
      peerId,
      peerName,
      roomId,
      true,
      forceRelayOverride
    );
    fresh.callRecreateCount = nextRecreateCount;
    fresh.iceRestartStartedAt = Date.now();
  }

  private recoverActiveCallPeers(
    trigger: "online" | "connection_change" | "relays_recovered"
  ): void {
    if (!this.activeRoomId || this.callPeers.size === 0) return;

    // Если сеть ещё не поднялась или ни один Nostr-релей ещё не подключён — ждём события
    // relays_recovered (не тратя попытки впустую и не уводя pc в have-local-offer).
    if (!this.isNetworkReadyForSignaling()) {
      if (trigger === "online" && this.relayRecoveryTimer === null) {
        this.relayRecoveryTimer = window.setTimeout(() => {
          this.relayRecoveryTimer = null;
          if (this.activeRoomId && this.isNetworkReadyForSignaling()) {
            this.recoverActiveCallPeers("relays_recovered");
          }
        }, 1_200);
      }
      return;
    }

    const conn = getNetworkConnection();
    const connType = conn?.type ?? "unknown";
    const isFreshNetworkRestore =
      trigger === "online" || trigger === "relays_recovered";

    for (const peer of Array.from(this.callPeers.values())) {
      if (peer.pc.signalingState === "closed") continue;

      const wasExhausted = peer.iceRestartAttempts >= MAX_ICE_RESTART_ATTEMPTS;
      if (isFreshNetworkRestore) {
        peer.iceRestartAttempts = 0;
        peer.callRecreateCount = 0;
      }

      const ice = peer.pc.iceConnectionState;
      const connState = peer.pc.connectionState;
      const sigState = peer.pc.signalingState;
      const isHealthy =
        (ice === "connected" || ice === "completed") &&
        connState !== "disconnected" &&
        connState !== "failed" &&
        connState !== "closed" &&
        sigState === "stable";

      // Игнорируем шумные колебания effectiveType (3g <-> 4g), когда тип интерфейса неизвестен, а звонок стабилен
      if (
        trigger === "connection_change" &&
        isHealthy &&
        (connType === "unknown" || connType === this.lastKnownConnectionType)
      ) {
        continue;
      }
      if (isHealthy && !trigger.startsWith("connection")) {
        continue;
      }

      if (
        isFreshNetworkRestore &&
        sigState === "stable" &&
        !peer.makingOffer &&
        wasExhausted
      ) {
        this.recreateCallPeerConnection(
          peer,
          `${trigger}_exhausted_${ice}_${sigState}`
        );
        continue;
      }

      const needsRestart =
        !isHealthy ||
        (trigger === "connection_change" &&
          connType !== "unknown" &&
          connType !== this.lastKnownConnectionType);

      if (needsRestart) {
        if (sigState !== "stable" || peer.makingOffer) {
          peer.needsRenegotiation = true;
          peer.pendingIceRestart = true;
          continue;
        }
        // Если после смены сети флаг sessionTurnPreferred сброшен — снова проверяем быстрый прямой P2P ("all")
        if (
          peer.usingRelayOnly &&
          !this.sessionTurnPreferred.has(peerKey(peer.peerId))
        ) {
          peer.usingRelayOnly = false;
          peer.callRelayFallbackTried = false;
          try {
            peer.pc.setConfiguration(this.buildIceConfiguration(false));
          } catch {
            // Если движок не принял смену policy на лету, оставляем текущий стек
          }
          this.armCallConnectTimeout(peer);
        }
        this.scheduleIceRestart(
          peer,
          0,
          trigger,
          true,
          isFreshNetworkRestore
        );
      }
    }
  }

  private installNetworkRecoveryListeners(): void {
    this.removeNetworkRecoveryListeners();
    if (typeof window === "undefined") return;

    this.lastKnownConnectionType = getNetworkConnection()?.type ?? "";

    const handleNetworkShift = (trigger: "online" | "connection_change") => {
      if (!this.activeRoomId || this.callPeers.size === 0) return;

      const isOnline =
        typeof navigator === "undefined" || navigator.onLine !== false;
      if (trigger === "connection_change" && !isOnline) {
        return;
      }

      // Sticky-флаг: если сработало online, последовавшее через 8 мс событие connection_change
      // НИКОГДА не должно затирать причину online и блокировать сброс счётчика попыток.
      if (trigger === "online") {
        this.pendingOnlineRecovery = true;
      }

      const conn = getNetworkConnection();
      const nextConnType = conn?.type ?? "unknown";
      blackBox.logEvent(
        "WEBRTC_NETWORK_CHANGE",
        {
          trigger,
          onLine: isOnline,
          connectionType: nextConnType,
          effectiveType: conn?.effectiveType ?? "unknown",
          peersCount: this.callPeers.size,
        },
        false
      );

      // При смене сети обязательно сбрасываем sessionTurnPreferred, чтобы снова проверить быстрый прямой P2P
      this.resetSessionTurnPreference(trigger);

      if (
        trigger === "connection_change" &&
        !this.pendingOnlineRecovery &&
        nextConnType === "unknown" &&
        !this.hasDisconnectedCallPeers()
      ) {
        return;
      }

      if (this.networkChangeSettleTimer !== null) {
        window.clearTimeout(this.networkChangeSettleTimer);
      }

      this.networkChangeSettleTimer = window.setTimeout(() => {
        this.networkChangeSettleTimer = null;
        const effectiveTrigger: "online" | "connection_change" =
          this.pendingOnlineRecovery ? "online" : "connection_change";
        this.pendingOnlineRecovery = false;
        if (!this.activeRoomId) return;
        this.recoverActiveCallPeers(effectiveTrigger);
        this.lastKnownConnectionType = getNetworkConnection()?.type ?? "";
      }, NETWORK_CHANGE_SETTLE_MS);
    };

    const onOnline = () => handleNetworkShift("online");
    window.addEventListener("online", onOnline);
    this.networkCleanupHooks.push(() =>
      window.removeEventListener("online", onOnline)
    );

    const onOffline = () => {
      for (const dm of this.dmPeers.values()) {
        this.clearIceRestartTimers(dm);
      }
      this.closeIdleOfflineDmPeers();
    };
    window.addEventListener("offline", onOffline);
    this.networkCleanupHooks.push(() =>
      window.removeEventListener("offline", onOffline)
    );

    const netConn = getNetworkConnection();
    if (netConn && typeof netConn.addEventListener === "function") {
      const onConnChange = () => handleNetworkShift("connection_change");
      netConn.addEventListener("change", onConnChange);
      this.networkCleanupHooks.push(() =>
        netConn.removeEventListener("change", onConnChange)
      );
    }
  }

  private removeNetworkRecoveryListeners(): void {
    if (this.networkChangeSettleTimer !== null) {
      window.clearTimeout(this.networkChangeSettleTimer);
      this.networkChangeSettleTimer = null;
    }
    if (this.relayRecoveryTimer !== null) {
      window.clearTimeout(this.relayRecoveryTimer);
      this.relayRecoveryTimer = null;
    }
    this.pendingOnlineRecovery = false;
    for (const fn of this.networkCleanupHooks) {
      fn();
    }
    this.networkCleanupHooks = [];
  }

  private async verifyPeerAudioAfterReconnect(peer: ManagedPeer): Promise<void> {
    if (peer.scope !== "call" || peer.pc.signalingState === "closed") return;

    await audioEngine.verifyRemoteVoicePlayback(peer.peerId);

    // Если после ICE Restart цепочка удалённого голоса отсутствовала, привязываем живой audio receiver заново
    if (!audioEngine.hasRemoteVoiceChain(peer.peerId)) {
      const voiceReceiver = peer.pc
        .getReceivers()
        .find((r) => r.track?.kind === "audio" && r.track.readyState === "live");
      if (voiceReceiver?.track) {
        const fallbackStream = new MediaStream([voiceReceiver.track]);
        peer.remoteVoiceStreamId = fallbackStream.id;
        await audioEngine.attachRemoteVoice(
          peer.peerId,
          fallbackStream,
          voiceReceiver
        );
      }
    }
  }

  private clearIceRestartTimers(peer: ManagedPeer): void {
    peer.iceRestartGeneration += 1;
    peer.pendingIceRestart = false;
    if (peer.iceRestartTimer !== null) {
      window.clearTimeout(peer.iceRestartTimer);
      peer.iceRestartTimer = null;
    }
    if (peer.iceDisconnectedDebounceTimer !== null) {
      window.clearTimeout(peer.iceDisconnectedDebounceTimer);
      peer.iceDisconnectedDebounceTimer = null;
    }
  }

  private scheduleIceRestart(
    peer: ManagedPeer,
    requestedDelayMs: number,
    reason: string,
    forceReschedule = false,
    bypassCooldown = false
  ): void {
    if (peer.pc.signalingState === "closed") return;
    if (peer.pc.signalingState !== "stable") return;
    if (peer.scope === "call" && !this.activeRoomId) return;

    // Разделение DM и Call:
    // 1) При офлайне или без релеев DM-канал не крутит пустые ICE-рестарты.
    // 2) Если к этому же peerId идёт согласование/восстановление звонка, DM уступает дорогу без гонки.
    if (peer.scope === "dm") {
      if (!this.isNetworkReadyForSignaling()) {
        this.clearIceRestartTimers(peer);
        if (!this.activeRoomId) {
          this.closeIdleOfflineDmPeers();
        }
        return;
      }
      if (this.isCallSignalingOrRecoveringForPeer(peer.peerId)) {
        this.clearIceRestartTimers(peer);
        peer.iceRestartTimer = window.setTimeout(() => {
          peer.iceRestartTimer = null;
          if (peer.pc.signalingState === "closed") return;
          if (
            peer.pc.iceConnectionState !== "connected" &&
            peer.pc.iceConnectionState !== "completed"
          ) {
            this.scheduleIceRestart(peer, 0, "dm_deferred_after_call", false);
          }
        }, 5_000);
        return;
      }
    }

    if (peer.iceRestartAttempts >= MAX_ICE_RESTART_ATTEMPTS) {
      if (
        peer.scope === "call" &&
        this.isNetworkReadyForSignaling() &&
        peer.callRecreateCount < MAX_CALL_RECREATE_ATTEMPTS
      ) {
        this.recreateCallPeerConnection(peer, `attempts_exhausted_${reason}`);
      }
      return;
    }

    const currentIce = peer.pc.iceConnectionState;
    if (
      reason !== "connection_change" &&
      (currentIce === "connected" || currentIce === "completed")
    ) {
      this.clearIceRestartTimers(peer);
      return;
    }

    if (peer.iceRestartTimer !== null) {
      if (!forceReschedule) return;
      window.clearTimeout(peer.iceRestartTimer);
      peer.iceRestartTimer = null;
    }

    const generation = ++peer.iceRestartGeneration;

    // Защита от шторма реконнектов: не чаще одного ICE restart раз в 4 секунды на одного пира,
    // но при свежем возврате интернета/релеев (bypassCooldown) запускаем мгновенно.
    const elapsedSinceLast = Date.now() - peer.lastIceRestartAt;
    const cooldownRemaining = bypassCooldown
      ? 0
      : Math.max(0, ICE_RESTART_MIN_COOLDOWN_MS - elapsedSinceLast);
    const effectiveDelay = Math.max(requestedDelayMs, cooldownRemaining);

    peer.iceRestartTimer = window.setTimeout(() => {
      peer.iceRestartTimer = null;
      if (generation !== peer.iceRestartGeneration) return;
      if (peer.pc.signalingState === "closed") return;
      if (peer.scope === "call" && !this.activeRoomId) return;

      const iceState = peer.pc.iceConnectionState;
      const connState = peer.pc.connectionState;
      const isIceConnected =
        iceState === "connected" || iceState === "completed";

      // Если ICE уже восстановился — немедленно отменяем любые попытки/таймеры и НЕ логируем EXHAUSTED
      if (isIceConnected && reason !== "connection_change") {
        this.clearIceRestartTimers(peer);
        peer.iceRestartAttempts = 0;
        peer.callRecreateCount = 0;
        peer.iceRestartStartedAt = null;
        return;
      }

      // Не сжигаем попытки ICE-рестарта, пока нет сети или подключённых Nostr-релеев
      if (!this.isNetworkReadyForSignaling()) {
        if (peer.scope === "dm") {
          this.clearIceRestartTimers(peer);
          if (!this.activeRoomId) {
            this.closeIdleOfflineDmPeers();
          }
          return;
        }
        this.callbacks?.onPeerMetaChange(peer.peerId, {
          state: "reconnecting",
          rttMs: 0,
          transportType: "unknown",
        });
        // Мягкий повтор проверки на случай, если сеть вернулась без события window.online
        this.scheduleIceRestart(peer, ICE_RESTART_MIN_COOLDOWN_MS, "waiting_network", false);
        return;
      }

      if (
        peer.scope === "dm" &&
        this.isCallSignalingOrRecoveringForPeer(peer.peerId)
      ) {
        this.scheduleIceRestart(peer, 5_000, "dm_deferred_after_call", false);
        return;
      }

      const allowRestart =
        reason === "connection_change"
          ? true
          : !isIceConnected &&
            (iceState === "disconnected" ||
              iceState === "failed" ||
              iceState === "checking" ||
              iceState === "new" ||
              connState === "disconnected" ||
              connState === "failed" ||
              connState === "connecting");

      if (!allowRestart) return;

      if (peer.iceRestartAttempts >= MAX_ICE_RESTART_ATTEMPTS) {
        if (peer.scope === "call") {
          this.recreateCallPeerConnection(peer, `max_attempts_${reason}`);
        } else {
          // Тихо закрываем повисший DM-пир вместо спама WEBRTC_ICE_RESTART_EXHAUSTED
          const targetId = peer.peerId;
          this.teardownPeer(peer);
          this.dmPeers.delete(peerKey(targetId));
          if (!this.isDmConnected(targetId)) {
            this.callbacks?.onDmReadyChange(targetId, false);
            this.callbacks?.onDmStateChange?.(targetId, "idle");
          }
        }
        return;
      }

      if (peer.pc.signalingState !== "stable" || peer.makingOffer) {
        // Откладываем штатный restartIce() до возврата signalingState в "stable"
        peer.needsRenegotiation = true;
        peer.pendingIceRestart = true;
        return;
      }

      peer.iceRestartAttempts += 1;
      peer.lastIceRestartAt = Date.now();
      if (peer.iceRestartStartedAt === null) {
        peer.iceRestartStartedAt = peer.lastIceRestartAt;
      }

      blackBox.logEvent(
        "WEBRTC_ICE_RESTART_TRIGGERED",
        {
          peerId: peer.peerId,
          scope: peer.scope,
          attempt: peer.iceRestartAttempts,
          maxAttempts: MAX_ICE_RESTART_ATTEMPTS,
          iceState,
          connectionState: connState,
          reason,
        },
        false
      );

      if (peer.scope === "call") {
        this.callbacks?.onPeerMetaChange(peer.peerId, {
          state: "reconnecting",
          rttMs: 0,
          transportType: "unknown",
        });
      }

      void this.enqueueSignaling(peer, () => this.negotiateOffer(peer, true), {
        blockIfUnstable: true,
      });

      if (peer.iceRestartAttempts < MAX_ICE_RESTART_ATTEMPTS) {
        const nextDelay = computeIceRestartBackoffMs(peer.iceRestartAttempts);
        this.scheduleIceRestart(peer, nextDelay, "exponential_retry", false);
      } else {
        // Финальная проверка исхода 5-й попытки: при активном звонке и рабочей сети
        // эскалируем к полному пересозданию RTCPeerConnection вместо вечного зависания.
        const finalCheckDelay = computeIceRestartBackoffMs(
          MAX_ICE_RESTART_ATTEMPTS
        );
        const finalGen = ++peer.iceRestartGeneration;
        peer.iceRestartTimer = window.setTimeout(() => {
          peer.iceRestartTimer = null;
          if (finalGen !== peer.iceRestartGeneration) return;
          if (peer.pc.signalingState === "closed") return;
          if (peer.scope === "call" && !this.activeRoomId) return;
          const finalIce = peer.pc.iceConnectionState;
          const finalConn = peer.pc.connectionState;
          if (finalIce === "connected" || finalIce === "completed") {
            peer.iceRestartAttempts = 0;
            peer.callRecreateCount = 0;
            peer.iceRestartStartedAt = null;
            return;
          }
          if (finalConn !== "connected") {
            if (peer.scope === "call") {
              if (this.isNetworkReadyForSignaling()) {
                this.recreateCallPeerConnection(peer, "ice_restart_escalated");
              } else {
                // Ждём возврата сети/релеев — recoverActiveCallPeers сбросит попытки и поднимет звонок
                this.callbacks?.onPeerMetaChange(peer.peerId, {
                  state: "reconnecting",
                  rttMs: 0,
                  transportType: "unknown",
                });
              }
            } else {
              const targetId = peer.peerId;
              this.teardownPeer(peer);
              this.dmPeers.delete(peerKey(targetId));
              if (!this.isDmConnected(targetId)) {
                this.callbacks?.onDmReadyChange(targetId, false);
                this.callbacks?.onDmStateChange?.(targetId, "idle");
              }
            }
          }
        }, finalCheckDelay);
      }
    }, effectiveDelay);
  }

  private handlePeerConnectivityChange(
    peer: ManagedPeer,
    source: "ice" | "connection"
  ): void {
    const iceState = peer.pc.iceConnectionState;
    const connState = peer.pc.connectionState;

    // Как только ICE перешёл в connected или completed (и соединение не failed/closed) —
    // немедленно сбрасываем ВСЕ таймеры рестарта и счётчик попыток, даже если connectionState
    // на пару миллисекунд отстаёт при смене маршрута host <-> relay.
    const isIceRestored =
      (iceState === "connected" || iceState === "completed") &&
      connState !== "failed" &&
      connState !== "closed";

    if (isIceRestored) {
      this.clearCallConnectTimeout(peer);
      this.clearIceRestartTimers(peer);

      const wasRecovering =
        peer.iceRestartStartedAt !== null ||
        peer.iceRestartAttempts > 0 ||
        peer.callRecreateCount > 0;
      const attemptsUsed = peer.iceRestartAttempts;
      const durationMs =
        peer.iceRestartStartedAt !== null
          ? Math.max(0, Date.now() - peer.iceRestartStartedAt)
          : 0;

      peer.iceRestartAttempts = 0;
      peer.callRecreateCount = 0;
      peer.iceRestartStartedAt = null;

      if (wasRecovering) {
        blackBox.logEvent(
          "WEBRTC_ICE_RESTART_RECOVERED",
          {
            peerId: peer.peerId,
            scope: peer.scope,
            attemptsUsed,
            durationMs,
            iceState,
            connectionState: connState,
          },
          false
        );
      }

      if (peer.scope === "call") {
        this.callbacks?.onPeerIceStateChange?.(peer.peerId, iceState);
        this.armNativeVideoFallbackWatchdog(peer);
        void this.verifyPeerAudioAfterReconnect(peer);
        void this.pollPeerLinkQuality(peer);
      }
      return;
    }

    if (iceState === "failed" || connState === "failed") {
      if (peer.scope === "call") {
        this.callbacks?.onPeerIceStateChange?.(peer.peerId, "failed");
      }
      if (peer.iceDisconnectedDebounceTimer !== null) {
        window.clearTimeout(peer.iceDisconnectedDebounceTimer);
        peer.iceDisconnectedDebounceTimer = null;
      }

      // Для idle DM в офлайне не спамим ошибками — тихо сбрасываем, при открытии чата создастся заново
      if (peer.scope === "dm" && !this.isNetworkReadyForSignaling()) {
        this.clearIceRestartTimers(peer);
        if (!this.activeRoomId) {
          this.closeIdleOfflineDmPeers();
        }
        return;
      }

      // Автоматический фолбэк на TURN Relay для звонка при первом failed ICE (если TURN настроен и пир ещё не на relay)
      if (
        peer.scope === "call" &&
        !peer.usingRelayOnly &&
        !peer.callRelayFallbackTried &&
        this.hasConfiguredTurnServers() &&
        this.isNetworkReadyForSignaling()
      ) {
        if (this.triggerCallTurnFallback(peer, "ice_failed")) {
          return;
        }
      }

      // Аналогичный автофолбэк на TURN Relay для DM при failed ICE
      if (
        peer.scope === "dm" &&
        !peer.usingRelayOnly &&
        !peer.dmRelayFallbackTried &&
        this.hasConfiguredTurnServers() &&
        this.isNetworkReadyForSignaling() &&
        !this.isCallSignalingOrRecoveringForPeer(peer.peerId)
      ) {
        this.triggerDmTurnFallback(peer, "ice_failed");
        return;
      }

      blackBox.logEvent(
        "WEBRTC_ICE_FAILED",
        {
          peerId: peer.peerId,
          scope: peer.scope,
          source,
          iceState,
          connectionState: connState,
        },
        true
      );
      if (peer.scope === "call") {
        this.callbacks?.onPeerMetaChange(peer.peerId, {
          state: "reconnecting",
          rttMs: 0,
          transportType: "unknown",
        });
      }
      // На failed запускаем ICE restart немедленно (с соблюдением 4-сек cooldown от шторма)
      this.scheduleIceRestart(
        peer,
        ICE_RESTART_FAILED_DELAY_MS,
        `${source}_failed`,
        true
      );
      return;
    }

    if (iceState === "disconnected" || connState === "disconnected") {
      if (peer.scope === "call") {
        this.callbacks?.onPeerIceStateChange?.(peer.peerId, "disconnected");
      }
      if (peer.scope === "dm" && !this.isNetworkReadyForSignaling()) {
        this.clearIceRestartTimers(peer);
        if (!this.activeRoomId) {
          this.closeIdleOfflineDmPeers();
        }
        return;
      }

      // Debounce 2.5 сек на кратковременный disconnected: если за 2.5с маршрут не восстановился,
      // запускаем штатный restartIce() без разрушения PeerConnection
      if (
        peer.iceDisconnectedDebounceTimer !== null ||
        peer.iceRestartTimer !== null
      ) {
        return;
      }
      const debounceGen = peer.iceRestartGeneration;
      peer.iceDisconnectedDebounceTimer = window.setTimeout(() => {
        peer.iceDisconnectedDebounceTimer = null;
        if (debounceGen !== peer.iceRestartGeneration) return;
        if (peer.pc.signalingState === "closed") return;
        if (peer.scope === "call" && !this.activeRoomId) return;

        const curIce = peer.pc.iceConnectionState;
        const curConn = peer.pc.connectionState;
        if (curIce === "connected" || curIce === "completed") {
          return;
        }
        if (
          curIce !== "disconnected" &&
          curIce !== "failed" &&
          curConn !== "disconnected" &&
          curConn !== "failed"
        ) {
          return;
        }

        if (peer.scope === "dm" && !this.isNetworkReadyForSignaling()) {
          if (!this.activeRoomId) {
            this.closeIdleOfflineDmPeers();
          }
          return;
        }

        blackBox.logEvent(
          "WEBRTC_ICE_DISCONNECTED",
          {
            peerId: peer.peerId,
            scope: peer.scope,
            source,
            iceState: curIce,
            connectionState: curConn,
          },
          false
        );
        if (peer.scope === "call") {
          this.callbacks?.onPeerMetaChange(peer.peerId, {
            state: "reconnecting",
            rttMs: 0,
            transportType: "unknown",
          });
        }
        this.scheduleIceRestart(peer, 0, `${source}_disconnected`, false);
      }, ICE_RESTART_DISCONNECTED_DELAY_MS);
    }
  }

  private startConnectionStatsMonitor(): void {
    this.stopConnectionStatsMonitor();
    this.statsTicker = startBackgroundInterval(() => {
      for (const peer of this.callPeers.values()) {
        if (
          peer.pc.iceConnectionState !== "connected" &&
          peer.pc.iceConnectionState !== "completed"
        ) {
          continue;
        }
        void this.pollPeerLinkQuality(peer);
      }
    }, 3_000);
  }

  private stopConnectionStatsMonitor(): void {
    if (this.statsTicker !== null) {
      this.statsTicker.stop();
      this.statsTicker = null;
    }
  }

  private async pollPeerLinkQuality(peer: ManagedPeer): Promise<void> {
    try {
      const link = await collectPeerLinkMetrics(peer.pc, "voice_poll");
      if (link.candidateType !== "unknown") {
        peer.lastKnownCandidateType = link.candidateType;
      }
      const isRelayLink =
        peer.usingRelayOnly ||
        link.candidateType === "relay" ||
        peer.lastKnownCandidateType === "relay";
      peer.remoteNativeDecoder?.setNetworkConditions(isRelayLink, link.rttMs);

      this.callbacks?.onPeerMetaChange(peer.peerId, {
        state: "connected",
        rttMs: link.rttMs,
        transportType: link.transportType,
      });

      const now = Date.now();
      if (now - peer.lastVoiceNetLogAt >= 15_000) {
        peer.lastVoiceNetLogAt = now;
        const voiceLossPct = computeDeltaPacketLossPct(
          peer.pc,
          "voice_15s",
          link.rawPacketsLost,
          link.rawPacketsReceived,
          link.remoteFractionLostPct
        );
        const peerAudioUnderruns = computeDeltaCounter(
          peer.pc,
          "voice_concealment_15s",
          link.rawConcealmentEvents
        );
        const audioHealth = audioEngine.getAudioHealthMetrics();
        const totalAudioUnderruns =
          peerAudioUnderruns + audioHealth.localUnderruns;
        blackBox.logVoice(
          audioHealth.loopbackLeakDetected ? "WARN" : "INFO",
          `Voice net stats (${peer.peerId}): ice=${link.candidateType} rtt=${link.rttMs}ms jitter=${link.jitterMs}ms packet_loss=${voiceLossPct}% audio_underruns=${totalAudioUnderruns} mic_peak_db=${audioHealth.micPeakDb.toFixed(1)} loopback_leak_detected=${audioHealth.loopbackLeakDetected}`
        );
      }
    } catch {
      // PeerConnection уже закрыт
    }
  }

  private armNativeVideoFallbackWatchdog(peer: ManagedPeer): void {
    if (peer.scope !== "call") return;
    if (
      peer.nativeVideoChannel &&
      peer.nativeVideoChannel.readyState === "open"
    ) {
      return;
    }
    if (peer.nativeVideoFallbackTimer !== null) return;
    // Фолбэк для защиты от потери динамического sparta-native-video при асимметрии с legacy-клиентами (Audit 5.1)
    peer.nativeVideoFallbackTimer = window.setTimeout(() => {
      peer.nativeVideoFallbackTimer = null;
      if (peer.pc.signalingState === "closed") return;
      if (
        peer.pc.iceConnectionState !== "connected" &&
        peer.pc.iceConnectionState !== "completed"
      ) {
        return;
      }
      if (
        peer.nativeVideoChannel &&
        peer.nativeVideoChannel.readyState === "open"
      ) {
        return;
      }
      try {
        const fallbackDc = peer.pc.createDataChannel("sparta-native-video", {
          ordered: true,
          negotiated: true,
          id: 7,
        });
        this.bindNativeVideoChannel(peer, fallbackDc);
        blackBox.logWebRtcNet(
          "INFO",
          `Opened pre-negotiated fallback sparta-native-video (id=7) for ${peer.peerId}`
        );
      } catch (err) {
        blackBox.logWebRtcNet(
          "WARN",
          `Pre-negotiated sparta-native-video fallback failed (${peer.peerId}): ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }, 2_500);
  }

  private teardownPeer(peer: ManagedPeer): void {
    this.clearCallConnectTimeout(peer);
    this.clearDmConnectTimeout(peer);
    if (peer.nativeVideoFallbackTimer !== null) {
      window.clearTimeout(peer.nativeVideoFallbackTimer);
      peer.nativeVideoFallbackTimer = null;
    }
    if (peer.initialOfferFallbackTimer !== null) {
      window.clearTimeout(peer.initialOfferFallbackTimer);
      peer.initialOfferFallbackTimer = null;
    }
    this.clearIceRestartTimers(peer);
    peer.pendingIceCandidates.length = 0;
    peer.remoteNativeDecoder?.dispose();
    peer.remoteNativeDecoder = null;
    if (peer.remoteScreenStream) {
      for (const track of peer.remoteScreenStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      peer.remoteScreenStream = null;
    }
    if (peer.scope === "call") {
      audioEngine.detachRemoteVoice(peer.peerId);
      audioEngine.detachRemoteStreamAudio(peer.peerId);
    }
    peer.voiceSender = null;
    peer.screenAudioSender = null;
    if (peer.nativeVideoChannel) {
      peer.nativeVideoChannel.onmessage = null;
      peer.nativeVideoChannel.onopen = null;
      peer.nativeVideoChannel.onerror = null;
      peer.nativeVideoChannel.onclose = null;
      try {
        peer.nativeVideoChannel.close();
      } catch {
        // Игнорируем
      }
      peer.nativeVideoChannel = null;
    }
    peer.dataSession?.dispose();
    peer.dataSession = null;
    if (peer.dataChannel) {
      peer.dataChannel.onopen = null;
      peer.dataChannel.onclose = null;
      try {
        peer.dataChannel.close();
      } catch {
        // Игнорируем
      }
      peer.dataChannel = null;
    }

    peer.pc.onnegotiationneeded = null;
    peer.pc.onicecandidate = null;
    peer.pc.oniceconnectionstatechange = null;
    peer.pc.onconnectionstatechange = null;
    peer.pc.ontrack = null;
    peer.pc.ondatachannel = null;
    try {
      peer.pc.close();
    } catch {
      // Игнорируем
    }
  }
}

export const meshManager = new WebRtcMeshManager();
