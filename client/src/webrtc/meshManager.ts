import {
  blackBox,
  type DiagnosticTelemetrySnapshot,
} from "../features/diagnostics/blackBox";
import { stopNativeSystemAudioTrack } from "../features/video/systemAudioBridge";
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
  applyLiveScreenTrackConstraints,
  applyScreenAudioSenderParameters,
  applyScreenVideoSenderParameters,
  applyVideoCodecPreferences,
  applyVoiceSenderParameters,
  captureScreenStream,
  collectPeerLinkMetrics,
  collectStreamTelemetry,
  computeEffectiveScreenSenderTargets,
  enforceScreenLockIfDrifted,
  resolveLockedTargetDimensions,
  type CapturedScreenResult,
  type PeerCandidateType,
  type StatsSnapshot,
} from "./screenCapture";
import { tuneSdpForSparta } from "./sdpUtils";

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
const ICE_RESTART_DISCONNECTED_DELAY_MS = 2_800;
const ICE_RESTART_MIN_COOLDOWN_MS = 4_000;
const MAX_ICE_RESTART_ATTEMPTS = 5;
const MAX_CALL_RECREATE_ATTEMPTS = 3;
const NETWORK_CHANGE_SETTLE_MS = 650;
const RELAY_RECOVERY_DEBOUNCE_MS = 350;
const POLITE_INITIAL_OFFER_FALLBACK_MS = 1_100;
const POLITE_RECOVERY_OFFER_FALLBACK_MS = 450;
const POLITE_DM_OFFER_FALLBACK_MS = 1_500;
const DM_CONNECT_TIMEOUT_MS = 9_000;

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

function dmSessionKey(peerId: string, remoteDeviceId?: string): string {
  const dev = remoteDeviceId?.trim() || "default";
  return `${peerKey(peerId)}::${dev}`;
}

export interface MeshManagerCallbacks {
  onPeerMetaChange: (peerId: string, meta: PeerConnectionMeta) => void;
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
  remoteDeviceId?: string;
  dmMapKey?: string;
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
  voiceSender: RTCRtpSender | null;
  screenVideoSender: RTCRtpSender | null;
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
  dmConnectTimeoutTimer: number | null;
  dmRelayFallbackTried: boolean;
  backgroundPrewarm: boolean;
  lastKnownCandidateType: PeerCandidateType;
  screenResolutionFloorProtected: boolean;
  outboundStatsSnapshot: StatsSnapshot | null;
  inboundStatsSnapshot: StatsSnapshot | null;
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
  private callSessionEpoch = 0;
  private localMicPromise: Promise<MediaStream | null> | null = null;
  private localMicEpoch = -1;

  private localScreenStream: MediaStream | null = null;
  private localScreenConfig: StreamQualityConfig | null = null;
  private preferredStreamConfig: StreamQualityConfig = { ...DEFAULT_STREAM_CONFIG };
  private lockedScreenDimensions: { width: number; height: number } | null = null;
  private screenShareStartedAt = 0;
  private screenWatchdogTicker: BackgroundTicker | null = null;
  private micRecoveryInFlight = false;
  private statsTimer: number | null = null;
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
    this.networkSettings = params.networkSettings;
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
    return computeEffectiveScreenSenderTargets(cfg, {
      isRelay,
      referenceDimensions: this.lockedScreenDimensions,
    });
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
    this.networkSettings = networkSettings;
    audioEngine.updateSettings(audioSettings);

    const iceConfigChanged =
      prevNet !== null &&
      (prevNet.turnEnabled !== networkSettings.turnEnabled ||
        prevNet.turnUrls !== networkSettings.turnUrls ||
        prevNet.turnUsername !== networkSettings.turnUsername ||
        prevNet.turnCredential !== networkSettings.turnCredential ||
        prevNet.forceRelay !== networkSettings.forceRelay);

    if (iceConfigChanged && this.callPeers.size > 0) {
      const nextConfig = this.buildIceConfiguration();
      for (const peer of this.callPeers.values()) {
        if (peer.pc.signalingState === "closed") continue;
        try {
          peer.pc.setConfiguration(nextConfig);
        } catch (err) {
          console.warn(
            `[WebRTC][${peer.peerId}] Не удалось обновить ICE-конфигурацию:`,
            err
          );
        }
        void this.enqueueSignaling(peer, () => this.negotiateOffer(peer, true));
      }
    }
  }

  public buildIceConfiguration(forceRelayOverride = false): RTCConfiguration {
    const iceServers: RTCIceServer[] = [...DEFAULT_STUN_SERVERS];
    let hasCustomTurn = false;

    // Объединяем базовые STUN-серверы и встроенный/пользовательский TURN (Metered / Starlink / CGNAT)
    const net = this.networkSettings ?? DEFAULT_NETWORK_SETTINGS;
    const rawTurnUrls =
      net.turnUrls.trim() ||
      (net.turnEnabled || forceRelayOverride ? DEFAULT_NETWORK_SETTINGS.turnUrls : "");
    const effectiveUsername =
      net.turnUrls.trim().length > 0
        ? net.turnUsername.trim()
        : DEFAULT_NETWORK_SETTINGS.turnUsername;
    const effectiveCredential =
      net.turnUrls.trim().length > 0
        ? net.turnCredential.trim()
        : DEFAULT_NETWORK_SETTINGS.turnCredential;

    if ((net.turnEnabled || net.forceRelay || forceRelayOverride) && rawTurnUrls.length > 0) {
      const parsedUrls = rawTurnUrls
        .split(/[\n,;]+/)
        .map((s) => s.trim().replace(/^['"]+|['"]+$/g, ""))
        .filter((s) => /^(turn|turns|stun|stuns):/i.test(s));

      const turnUrls = parsedUrls.filter((u) => /^turns?:/i.test(u));
      const customStunUrls = parsedUrls.filter((u) => /^stuns?:/i.test(u));

      if (customStunUrls.length > 0) {
        iceServers.push({ urls: customStunUrls });
      }

      if (turnUrls.length > 0) {
        hasCustomTurn = true;
        const turnEntry: RTCIceServer = { urls: turnUrls };
        if (effectiveUsername) {
          turnEntry.username = effectiveUsername;
        }
        if (effectiveCredential) {
          turnEntry.credential = effectiveCredential;
        }
        iceServers.push(turnEntry);
      }
    }

    const useRelayOnly = (net.forceRelay || forceRelayOverride) && hasCustomTurn;

    return {
      iceServers,
      iceCandidatePoolSize: 2,
      bundlePolicy: "max-bundle",
      rtcpMuxPolicy: "require",
      iceTransportPolicy: useRelayOnly ? "relay" : "all",
    };
  }

  private earlyIceKey(
    scope: SignalScope,
    roomId: string | undefined,
    peerId: string,
    remoteDeviceId?: string
  ): string {
    return `${scope}:${roomId ?? ""}:${peerKey(peerId)}:${remoteDeviceId?.trim() || ""}`;
  }

  private takeEarlyIceCandidates(
    scope: SignalScope,
    roomId: string | undefined,
    peerId: string,
    remoteDeviceId?: string
  ): RTCIceCandidateInit[] {
    const combined: RTCIceCandidateInit[] = [];
    if (remoteDeviceId?.trim()) {
      const devKey = this.earlyIceKey(scope, roomId, peerId, remoteDeviceId);
      const devList = this.earlyIceCandidates.get(devKey);
      if (devList && devList.length > 0) {
        this.earlyIceCandidates.delete(devKey);
        combined.push(...devList);
      }
    }
    const genericKey = this.earlyIceKey(scope, roomId, peerId, undefined);
    const genericList = this.earlyIceCandidates.get(genericKey);
    if (genericList && genericList.length > 0) {
      this.earlyIceCandidates.delete(genericKey);
      combined.push(...genericList);
    }
    return combined;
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
        console.warn(
          "[WebRTC][room] Не удалось захватить микрофон, вход в режиме слушателя:",
          err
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

  public async enterCallRoom(
    roomId: string,
    peers: Array<{ userId: string; nickname: string }>
  ): Promise<void> {
    if (this.activeRoomId !== roomId) {
      this.callSessionEpoch += 1;
      this.activeRoomId = roomId;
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

  public addCallPeer(
    peerId: string,
    peerName: string,
    remoteDeviceId?: string
  ): void {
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
      const peer = this.ensureCallPeer(roomId, peerId, peerName);
      if (remoteDeviceId) {
        peer.remoteDeviceId = remoteDeviceId;
      }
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
            console.warn(
              `[WebRTC][${peer.peerId}] voice replaceTrack failed during recovery:`,
              err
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
      blackBox.logError(
        "MIC_RECOVERY_FAILED",
        err instanceof Error ? err.message : String(err),
        { reason }
      );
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

    const { stream, audioFallback } = await captureScreenStream(config);
    this.localScreenStream = stream;
    this.localScreenConfig = { ...config };
    this.preferredStreamConfig = { ...config };
    this.screenShareStartedAt = Date.now();

    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      this.lockedScreenDimensions = resolveLockedTargetDimensions(
        config.resolution,
        videoTrack.getSettings()
      );
      videoTrack.onended = () => {
        this.stopScreenShare();
        this.callbacks?.onLocalScreenEnded();
      };
    }

    for (const peer of this.callPeers.values()) {
      peer.screenResolutionFloorProtected = false;
      peer.outboundStatsSnapshot = null;
      await this.attachLocalScreenToPeer(peer, stream, config, true);
    }

    this.startScreenWatchdog();

    return { stream, audioFallback };
  }

  public stopScreenShare(): void {
    this.stopScreenWatchdog();
    this.lockedScreenDimensions = null;
    this.screenShareStartedAt = 0;
    stopNativeSystemAudioTrack();
    blackBox.clearActiveVideoTelemetry();
    if (!this.localScreenStream) return;

    const stream = this.localScreenStream;
    this.localScreenStream = null;
    this.localScreenConfig = null;

    for (const peer of this.callPeers.values()) {
      peer.outboundStatsSnapshot = null;
      peer.screenResolutionFloorProtected = false;
      let removedAny = false;
      peer.suppressNegotiation = true;
      try {
        if (peer.screenVideoSender) {
          try {
            peer.pc.removeTrack(peer.screenVideoSender);
            removedAny = true;
          } catch (err) {
            console.warn(
              `[WebRTC][${peer.peerId}] removeTrack(screenVideo) warning:`,
              err
            );
          }
          peer.screenVideoSender = null;
        }
        if (peer.screenAudioSender && peer.screenAudioSender !== peer.voiceSender) {
          try {
            peer.pc.removeTrack(peer.screenAudioSender);
            removedAny = true;
          } catch (err) {
            console.warn(
              `[WebRTC][${peer.peerId}] removeTrack(screenAudio) warning:`,
              err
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

  private getCurrentScreenRampStage(): 0 | 1 | 2 {
    if (this.screenShareStartedAt <= 0) return 2;
    const elapsed = Date.now() - this.screenShareStartedAt;
    if (elapsed < 2_000) return 0;
    if (elapsed < 4_500) return 1;
    return 2;
  }

  private startScreenWatchdog(): void {
    this.stopScreenWatchdog();
    // Web Worker интервал не троттлится WebView2/Chromium при сворачивании главного окна в трей
    this.screenWatchdogTicker = startBackgroundInterval(() => {
      const stream = this.localScreenStream;
      const cfg = this.localScreenConfig;
      if (!stream || !cfg) {
        this.stopScreenWatchdog();
        return;
      }
      const videoTrack = stream.getVideoTracks()[0] ?? null;
      const rampStage = this.getCurrentScreenRampStage();
      for (const peer of this.callPeers.values()) {
        if (peer.screenVideoSender && peer.pc.signalingState !== "closed") {
          void enforceScreenLockIfDrifted(
            peer.screenVideoSender,
            cfg,
            videoTrack,
            this.lockedScreenDimensions,
            {
              rampStage,
              isRelay: peer.lastKnownCandidateType === "relay",
              referenceDimensions: this.lockedScreenDimensions,
              protectResolutionFloor: peer.screenResolutionFloorProtected,
            }
          );
        }
      }
    }, 1_500);
  }

  private stopScreenWatchdog(): void {
    if (this.screenWatchdogTicker !== null) {
      this.screenWatchdogTicker.stop();
      this.screenWatchdogTicker = null;
    }
  }

  public getLocalScreenStream(): MediaStream | null {
    return this.localScreenStream;
  }

  /**
   * Применяет смену пресета разрешения/FPS/битрейта/кодека на лету:
   * немедленно обновляет track.applyConstraints(), RTCRtpSender.setParameters()
   * и пересогласовывает SDP (x-google-min/start/max-bitrate, b=AS) без пересоздания RTCPeerConnection.
   */
  public async updateActiveScreenShareConfig(
    config: StreamQualityConfig
  ): Promise<void> {
    const prev = this.localScreenConfig;
    this.localScreenConfig = { ...config };
    this.preferredStreamConfig = { ...config };
    if (!this.localScreenStream) return;

    const needsSdpUpdate =
      !prev ||
      prev.resolution !== config.resolution ||
      prev.fps !== config.fps ||
      prev.bitrateMbps !== config.bitrateMbps ||
      prev.encoder !== config.encoder;
    const encoderChanged = !prev || prev.encoder !== config.encoder;

    const locked = await applyLiveScreenTrackConstraints(
      this.localScreenStream,
      config
    );
    if (locked) {
      this.lockedScreenDimensions = locked;
    }

    for (const peer of this.callPeers.values()) {
      if (peer.screenVideoSender && peer.pc.signalingState !== "closed") {
        if (encoderChanged) {
          applyVideoCodecPreferences(
            peer.pc,
            peer.screenVideoSender,
            config.encoder
          );
        }
        await applyScreenVideoSenderParameters(peer.screenVideoSender, config, {
          rampStage: this.getCurrentScreenRampStage(),
          isRelay: peer.lastKnownCandidateType === "relay",
          referenceDimensions: this.lockedScreenDimensions,
          protectResolutionFloor: peer.screenResolutionFloorProtected,
        }).catch((err) => {
          blackBox.logUiActionError("webrtc_apply_screen_params", err, {
            peerId: peer.peerId,
          });
        });
        if (needsSdpUpdate) {
          void this.enqueueSignaling(peer, () => this.negotiateOffer(peer));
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

  private bindDmPeerDeviceId(peer: ManagedPeer, remoteDeviceId?: string): void {
    const cleanDev = remoteDeviceId?.trim();
    if (!cleanDev || peer.scope !== "dm") return;
    if (peer.remoteDeviceId === cleanDev) return;

    const oldMapKey = peer.dmMapKey;
    const newMapKey = dmSessionKey(peer.peerId, cleanDev);
    peer.remoteDeviceId = cleanDev;
    peer.dmMapKey = newMapKey;
    if (oldMapKey && oldMapKey !== newMapKey && this.dmPeers.get(oldMapKey) === peer) {
      this.dmPeers.delete(oldMapKey);
    }
    this.dmPeers.set(newMapKey, peer);
  }

  public ensureDmConnection(
    peerId: string,
    peerName: string,
    initiateSignal = true,
    remoteDeviceId?: string,
    forceReconnect = false,
    backgroundPrewarm = false
  ): void {
    if (peerId.toLowerCase() === this.localUserId.toLowerCase()) return;

    const cleanDeviceId = remoteDeviceId?.trim() || undefined;

    if (forceReconnect) {
      for (const existing of this.findDmPeersForUser(peerId)) {
        if (cleanDeviceId && existing.remoteDeviceId && existing.remoteDeviceId !== cleanDeviceId) {
          continue;
        }
        this.teardownPeer(existing);
        if (existing.dmMapKey) {
          this.dmPeers.delete(existing.dmMapKey);
        }
      }
      this.callbacks?.onDmReadyChange(peerId, false);
    } else if (cleanDeviceId) {
      const exactKey = dmSessionKey(peerId, cleanDeviceId);
      const exact = this.dmPeers.get(exactKey);
      if (
        exact &&
        exact.pc.connectionState !== "failed" &&
        exact.pc.connectionState !== "closed"
      ) {
        if (!backgroundPrewarm) {
          exact.backgroundPrewarm = false;
        }
        if (
          !exact.dataSession?.isOpen() &&
          !exact.polite &&
          exact.pc.signalingState === "stable"
        ) {
          void this.enqueueSignaling(exact, () => this.negotiateOffer(exact, false));
        }
        return;
      }
      if (exact) {
        this.teardownPeer(exact);
        this.dmPeers.delete(exactKey);
      }
    } else {
      const existingList = this.findDmPeersForUser(peerId);
      const anyOpen = existingList.some((p) => p.dataSession?.isOpen());
      if (anyOpen) {
        this.callbacks?.onDmReadyChange(peerId, true);
        this.callbacks?.onDmStateChange?.(peerId, "connected");
        return;
      }
      const anyActive = existingList.some(
        (p) =>
          p.pc.connectionState !== "failed" &&
          p.pc.connectionState !== "closed"
      );
      if (anyActive) {
        if (!backgroundPrewarm) {
          for (const p of existingList) {
            p.backgroundPrewarm = false;
          }
        }
        return;
      }
      for (const stale of existingList) {
        this.teardownPeer(stale);
        if (stale.dmMapKey) {
          this.dmPeers.delete(stale.dmMapKey);
        }
      }
    }

    if (initiateSignal) {
      nostrSignaling.sendDirect(
        peerId,
        {
          type: "dm_peer_request",
          from: {
            userId: this.localUserId,
            nickname: this.localNickname,
            avatarColor: this.localAvatarColor,
            nostrPubkey: this.localNostrPubkey,
          },
        },
        undefined,
        cleanDeviceId
      );
    }

    if (!backgroundPrewarm) {
      this.callbacks?.onDmStateChange?.(peerId, "connecting");
    }
    const created = this.createPeerConnection(
      "dm",
      peerId,
      peerName,
      undefined,
      cleanDeviceId
    );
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
    sdp: RTCSessionDescriptionPayload,
    fromDeviceId?: string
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

    const peer = this.getOrCreatePeerForSignal(
      scope,
      fromId,
      roomId,
      fromDeviceId
    );
    if (!peer) return;
    if (fromDeviceId) {
      if (scope === "call") {
        if (peer.remoteDeviceId && peer.remoteDeviceId !== fromDeviceId) {
          return;
        }
        peer.remoteDeviceId = fromDeviceId;
      } else {
        this.bindDmPeerDeviceId(peer, fromDeviceId);
      }
    }
    await this.enqueueSignaling(peer, () =>
      this.processRemoteDescription(peer, sdp)
    );
  }

  public async handleRemoteAnswer(
    scope: SignalScope,
    fromId: string,
    roomId: string | undefined,
    sdp: RTCSessionDescriptionPayload,
    fromDeviceId?: string
  ): Promise<void> {
    if (fromId.trim().toLowerCase() === this.localUserId.trim().toLowerCase()) {
      return;
    }
    const peer = this.getPeerByScope(scope, fromId, roomId, fromDeviceId);
    if (!peer) return;
    if (fromDeviceId) {
      if (scope === "call") {
        if (peer.remoteDeviceId && peer.remoteDeviceId !== fromDeviceId) {
          return;
        }
        peer.remoteDeviceId = fromDeviceId;
      } else {
        this.bindDmPeerDeviceId(peer, fromDeviceId);
      }
    }
    await this.enqueueSignaling(peer, () =>
      this.processRemoteDescription(peer, sdp)
    );
  }

  public async handleRemoteIceBatch(
    scope: SignalScope,
    fromId: string,
    roomId: string | undefined,
    candidates: RTCIceCandidatePayload[],
    fromDeviceId?: string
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

    const peer = this.getPeerByScope(scope, fromId, roomId, fromDeviceId);
    if (!peer) {
      // Пир ещё не создан (например, идёт getUserMedia или Offer в пути) —
      // буферизуем в изолированную очередь, НЕ создавая преждевременный RTCPeerConnection без микрофона
      const earlyKey = this.earlyIceKey(scope, roomId, fromId, fromDeviceId);
      const existing = this.earlyIceCandidates.get(earlyKey) ?? [];
      existing.push(...normalizedBatch);
      this.earlyIceCandidates.set(earlyKey, existing);
      return;
    }
    if (
      scope === "call" &&
      fromDeviceId &&
      peer.remoteDeviceId &&
      peer.remoteDeviceId !== fromDeviceId
    ) {
      return;
    }
    if (scope === "dm" && fromDeviceId) {
      this.bindDmPeerDeviceId(peer, fromDeviceId);
    }

    for (const init of normalizedBatch) {
      if (
        !peer.pc.remoteDescription ||
        peer.isSettingRemoteDescription ||
        peer.pc.signalingState === "closed"
      ) {
        peer.pendingIceCandidates.push(init);
        continue;
      }

      try {
        await peer.pc.addIceCandidate(init);
      } catch {
        // Если SDP в процессе смены (rollback/renegotiation), сохраняем в очередь вместо отбрасывания
        if ((peer.pc.signalingState as RTCSignalingState) !== "closed") {
          peer.pendingIceCandidates.push(init);
        }
      }
    }
  }

  public async getStreamTelemetry(
    peerId: string | "__self__"
  ): Promise<StreamTelemetry | null> {
    if (peerId === "__self__") {
      const firstPeer = this.callPeers.values().next().value as
        | ManagedPeer
        | undefined;
      if (!firstPeer) return null;
      const res = await collectStreamTelemetry(
        firstPeer.pc,
        "outbound",
        firstPeer.outboundStatsSnapshot
      );
      firstPeer.outboundStatsSnapshot = res.nextSnapshot;
      return res.telemetry;
    }

    const peer = this.callPeers.get(peerKey(peerId));
    if (!peer) return null;
    const res = await collectStreamTelemetry(
      peer.pc,
      "inbound",
      peer.inboundStatsSnapshot
    );
    peer.inboundStatsSnapshot = res.nextSnapshot;
    return res.telemetry;
  }

  public async collectDiagnosticSnapshot(): Promise<DiagnosticTelemetrySnapshot> {
    const audioDiag = audioEngine.getDiagnosticState();
    const peers: DiagnosticTelemetrySnapshot["peers"] = [];

    for (const [key, peer] of this.callPeers.entries()) {
      let outboundVideo: DiagnosticTelemetrySnapshot["peers"][number]["outboundVideo"];
      let inboundVideo: DiagnosticTelemetrySnapshot["peers"][number]["inboundVideo"];
      let rttMs = 0;
      let transportType = "unknown";

      if (peer.pc.signalingState !== "closed") {
        try {
          if (this.localScreenStream) {
            const out = await collectStreamTelemetry(
              peer.pc,
              "outbound",
              peer.outboundStatsSnapshot
            );
            peer.outboundStatsSnapshot = out.nextSnapshot;
            rttMs = out.telemetry.rttMs;
            transportType = out.candidateType;
            peer.lastKnownCandidateType = out.candidateType;

            // Защита нижнего порога разрешения (не допускаем мыла 320x200 / 480x270 при bandwidth limit)
            if (
              this.lockedScreenDimensions &&
              out.telemetry.height > 0 &&
              out.telemetry.height <= this.lockedScreenDimensions.height * 0.56
            ) {
              peer.screenResolutionFloorProtected = true;
            } else if (
              out.qualityLimitationReason === "none" &&
              out.telemetry.bitrateMbps >= 4.5 &&
              this.lockedScreenDimensions &&
              out.telemetry.height >= this.lockedScreenDimensions.height * 0.75
            ) {
              peer.screenResolutionFloorProtected = false;
            }

            if (out.telemetry.width > 0 || out.telemetry.fps > 0) {
              outboundVideo = {
                width: out.telemetry.width,
                height: out.telemetry.height,
                fps: out.telemetry.fps,
                bitrateMbps: out.telemetry.bitrateMbps,
                codec: out.telemetry.codec,
                hardwareMode: out.telemetry.hardwareMode,
                qualityLimitationReason: out.qualityLimitationReason,
              };
            }
          }
          if (peer.remoteScreenStream) {
            const inp = await collectStreamTelemetry(
              peer.pc,
              "inbound",
              peer.inboundStatsSnapshot
            );
            peer.inboundStatsSnapshot = inp.nextSnapshot;
            if (rttMs === 0) rttMs = inp.telemetry.rttMs;
            if (transportType === "unknown") {
              transportType = inp.candidateType;
            }
            if (inp.candidateType !== "unknown") {
              peer.lastKnownCandidateType = inp.candidateType;
            }
            if (inp.telemetry.width > 0 || inp.telemetry.fps > 0) {
              inboundVideo = {
                width: inp.telemetry.width,
                height: inp.telemetry.height,
                fps: inp.telemetry.fps,
                bitrateMbps: inp.telemetry.bitrateMbps,
                codec: inp.telemetry.codec,
                hardwareMode: inp.telemetry.hardwareMode,
              };
            }
          }
          // Во время обычного голосового звонка (без видеострима) всегда собираем RTT и candidateType из активной пары ICE
          if (!this.localScreenStream && !peer.remoteScreenStream) {
            const link = await collectPeerLinkMetrics(peer.pc);
            rttMs = link.rttMs;
            transportType = link.candidateType;
            if (link.candidateType !== "unknown") {
              peer.lastKnownCandidateType = link.candidateType;
            }
          }
        } catch (err) {
          console.warn("[BlackBox] Stats snapshot warning:", err);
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
    roomId?: string,
    fromDeviceId?: string
  ): ManagedPeer | undefined {
    const key = peerKey(peerId);
    if (scope === "call") {
      const peer = this.callPeers.get(key);
      if (peer && peer.roomId === roomId) return peer;
      return undefined;
    }
    const cleanDev = fromDeviceId?.trim();
    if (cleanDev) {
      const exact = this.dmPeers.get(dmSessionKey(peerId, cleanDev));
      if (exact) return exact;
      // Если мы были инициатором без знания remoteDeviceId, привязываем pending-соединение
      const unbound = this.dmPeers.get(dmSessionKey(peerId, undefined));
      if (unbound && !unbound.remoteDeviceId) {
        this.bindDmPeerDeviceId(unbound, cleanDev);
        return unbound;
      }
      return undefined;
    }
    return (
      this.dmPeers.get(dmSessionKey(peerId, undefined)) ??
      this.findDmPeersForUser(peerId)[0]
    );
  }

  private getOrCreatePeerForSignal(
    scope: SignalScope,
    peerId: string,
    roomId?: string,
    fromDeviceId?: string
  ): ManagedPeer | null {
    if (scope === "call") {
      if (!this.activeRoomId || roomId !== this.activeRoomId) {
        return null;
      }
      return this.ensureCallPeer(roomId, peerId, peerId.split("#")[0] ?? peerId);
    }

    const existing = this.getPeerByScope("dm", peerId, undefined, fromDeviceId);
    if (
      existing &&
      existing.pc.connectionState !== "failed" &&
      existing.pc.connectionState !== "closed"
    ) {
      return existing;
    }
    if (existing) {
      this.teardownPeer(existing);
      if (existing.dmMapKey) {
        this.dmPeers.delete(existing.dmMapKey);
      }
    }
    return this.createPeerConnection(
      "dm",
      peerId,
      peerId.split("#")[0] ?? peerId,
      undefined,
      fromDeviceId
    );
  }

  private computeIsPolite(peerId: string): boolean {
    const remotePubkey = nostrSignaling.getPeerPubkey(peerId);
    if (
      this.localNostrPubkey.length === 64 &&
      remotePubkey &&
      remotePubkey.length === 64
    ) {
      return this.localNostrPubkey.toLowerCase() < remotePubkey.toLowerCase();
    }
    // Детерминированное сравнение без зависимости от локали ОС
    return this.localUserId.trim().toLowerCase() < peerId.trim().toLowerCase();
  }

  private enqueueSignaling(
    peer: ManagedPeer,
    task: () => Promise<void>
  ): Promise<void> {
    const run = peer.signalingChain
      .catch((err) => {
        blackBox.logUiActionError("webrtc_signaling_chain", err, {
          peerId: peer.peerId,
        });
      })
      .then(async () => {
        if (peer.pc.signalingState === "closed") return;
        await task();
      });
    peer.signalingChain = run;
    return run;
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
    remoteDeviceId?: string,
    fastRecovery = false
  ): ManagedPeer {
    const iceConfig = this.buildIceConfiguration(false);
    const pc = new RTCPeerConnection(iceConfig);
    const polite = this.computeIsPolite(peerId);
    const cleanDeviceId = remoteDeviceId?.trim() || undefined;
    const earlyCandidates = this.takeEarlyIceCandidates(
      scope,
      roomId,
      peerId,
      cleanDeviceId
    );
    const mapKey =
      scope === "dm" ? dmSessionKey(peerId, cleanDeviceId) : undefined;

    const managed: ManagedPeer = {
      peerId,
      peerName,
      remoteDeviceId: cleanDeviceId,
      dmMapKey: mapKey,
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
      voiceSender: null,
      screenVideoSender: null,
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
      dmConnectTimeoutTimer: null,
      dmRelayFallbackTried: false,
      backgroundPrewarm: false,
      lastKnownCandidateType: "unknown",
      screenResolutionFloorProtected: false,
      outboundStatsSnapshot: null,
      inboundStatsSnapshot: null,
    };

    const key = peerKey(peerId);
    if (scope === "call") {
      this.callPeers.set(key, managed);
    } else if (mapKey) {
      this.dmPeers.set(mapKey, managed);
    }

    if (!polite) {
      const dcLabel =
        scope === "call" ? "sparta-call-data" : "sparta-dm-data";
      const dc = pc.createDataChannel(dcLabel, { ordered: true });
      this.bindDataChannel(managed, dc);
    } else {
      pc.ondatachannel = (event) => {
        this.bindDataChannel(managed, event.channel);
      };
    }

    if (scope === "call") {
      this.ensureLocalAudioTrackAttached(managed);

      if (this.localScreenStream && this.localScreenConfig) {
        void this.attachLocalScreenToPeer(
          managed,
          this.localScreenStream,
          this.localScreenConfig,
          false
        );
      }
    }

    pc.onicecandidate = (event) => {
      if (!event.candidate) {
        // Сбор ICE-кандидатов завершён: немедленно отправляем остаток батча (включая поздние TURN relay-кандидаты)
        nostrSignaling.flushIceCandidates(
          managed.scope,
          managed.roomId,
          managed.peerId,
          managed.remoteDeviceId
        );
        return;
      }
      nostrSignaling.queueIceCandidate(
        managed.scope,
        managed.roomId,
        managed.peerId,
        {
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
          usernameFragment: event.candidate.usernameFragment,
        },
        managed.remoteDeviceId
      );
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

    if (scope === "dm") {
      this.armDmConnectTimeout(managed);
    }

    return managed;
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
        if (peer.dmMapKey) {
          this.dmPeers.delete(peer.dmMapKey);
        }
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
        peer.dmRelayFallbackTried = true;
        this.callbacks?.onDmStateChange?.(peer.peerId, "relay_fallback");
        blackBox.logEvent(
          "WEBRTC_DM_TURN_FALLBACK",
          {
            peerId: peer.peerId,
            iceState: peer.pc.iceConnectionState,
            connState: peer.pc.connectionState,
          },
          true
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
        if (!peer.pc.remoteDescription) {
          nostrSignaling.sendDirect(
            peer.peerId,
            {
              type: "dm_peer_request",
              from: {
                userId: this.localUserId,
                nickname: this.localNickname,
                avatarColor: this.localAvatarColor,
                nostrPubkey: this.localNostrPubkey,
              },
            },
            undefined,
            peer.remoteDeviceId
          );
        }
        void this.enqueueSignaling(peer, () => this.negotiateOffer(peer, true));
        this.armDmConnectTimeout(peer);
      } else if (!this.isDmConnected(peer.peerId)) {
        if (peer.backgroundPrewarm) {
          // Тихий сброс фонового прогрева — при открытии чата пользователь сразу получит свежую попытку
          this.teardownPeer(peer);
          if (peer.dmMapKey) {
            this.dmPeers.delete(peer.dmMapKey);
          }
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
          target.remoteScreenStream = null;
          target.remoteScreenAudioStreamId = null;
          target.inboundStatsSnapshot = null;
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

  private async attachLocalScreenToPeer(
    peer: ManagedPeer,
    stream: MediaStream,
    config: StreamQualityConfig,
    triggerRenegotiation = true
  ): Promise<void> {
    if (peer.pc.signalingState === "closed") return;

    const videoTrack = stream.getVideoTracks()[0];
    const audioTrack = stream.getAudioTracks()[0];

    peer.dataSession?.sendStreamMeta(stream.id, Boolean(audioTrack));

    // Подавляем промежуточные onnegotiationneeded, чтобы добавить видео+аудио единым Offer
    peer.suppressNegotiation = true;
    try {
      if (videoTrack) {
        if (peer.screenVideoSender) {
          try {
            peer.pc.removeTrack(peer.screenVideoSender);
          } catch (err) {
            console.warn(
              `[WebRTC][${peer.peerId}] removeTrack(old screenVideo) warning:`,
              err
            );
          }
          peer.screenVideoSender = null;
        }
        // Отдельный видеотрансивер для демонстрации экрана (никогда не пересекается с микрофоном)
        const videoTransceiver = peer.pc.addTransceiver(videoTrack, {
          direction: "sendonly",
          streams: [stream],
        });
        peer.screenVideoSender = videoTransceiver.sender;
        applyVideoCodecPreferences(
          peer.pc,
          peer.screenVideoSender,
          config.encoder
        );
        try {
          await applyScreenVideoSenderParameters(peer.screenVideoSender, config, {
            rampStage: this.getCurrentScreenRampStage(),
            isRelay: peer.lastKnownCandidateType === "relay",
            referenceDimensions: this.lockedScreenDimensions,
            protectResolutionFloor: peer.screenResolutionFloorProtected,
          });
        } catch {
          // Применим параметры повторно после установки Answer
        }
      }

      if (audioTrack) {
        if (
          peer.screenAudioSender &&
          peer.screenAudioSender !== peer.voiceSender
        ) {
          try {
            peer.pc.removeTrack(peer.screenAudioSender);
          } catch (err) {
            console.warn(
              `[WebRTC][${peer.peerId}] removeTrack(old screenAudio) warning:`,
              err
            );
          }
          peer.screenAudioSender = null;
        }
        // Выделенный sendonly аудио-трансивер для системного звука игры (изолирован от voiceSender микрофона)
        const screenAudioTransceiver = peer.pc.addTransceiver(audioTrack, {
          direction: "sendonly",
          streams: [stream],
        });
        peer.screenAudioSender = screenAudioTransceiver.sender;
        try {
          await applyScreenAudioSenderParameters(peer.screenAudioSender);
        } catch (err) {
          console.warn(
            `[WebRTC][${peer.peerId}] screenAudio parameters warning:`,
            err
          );
        }
      }
    } finally {
      peer.suppressNegotiation = false;
    }

    // Явное повторное согласование SDP (createOffer -> setLocalDescription -> отправка offer через Nostr)
    if (triggerRenegotiation && (videoTrack || audioTrack)) {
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
        console.warn(
          `[WebRTC][${peer.peerId}] rollback before ICE restart skipped:`,
          rbErr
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

      // Проверяем, что локальный аудиотрек привязан с направлением sendrecv до createOffer()
      this.ensureLocalAudioTrackAttached(peer);

      if (iceRestart && typeof peer.pc.restartIce === "function") {
        try {
          peer.pc.restartIce();
        } catch (restartErr) {
          console.warn(
            `[WebRTC][${peer.peerId}] pc.restartIce() warning:`,
            restartErr
          );
        }
      }

      const offer = await peer.pc.createOffer(
        iceRestart ? { iceRestart: true } : undefined
      );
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
        console.warn(
          `[WebRTC][${peer.peerId}] Fallback на оригинальный SDP offer:`,
          sdpErr
        );
        blackBox.logUiActionError("webrtc_set_local_offer_sdp", sdpErr, {
          peerId: peer.peerId,
        });
        await peer.pc.setLocalDescription(offer);
      }

      if (peer.pc.localDescription?.sdp) {
        const sent = nostrSignaling.sendDirect(
          peer.peerId,
          {
            type: "rtc_offer",
            scope: peer.scope,
            roomId: peer.roomId,
            sdp: {
              type: "offer",
              sdp: peer.pc.localDescription.sdp,
            },
          },
          undefined,
          peer.remoteDeviceId
        );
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
      console.warn(
        `[WebRTC][${peer.peerId}] Ошибка генерации WebRTC offer:`,
        err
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
        console.warn(
          `[WebRTC][${peer.peerId}] ignoring unexpected Answer in signalingState=${peer.pc.signalingState}`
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
        console.warn(
          `[WebRTC][${peer.peerId}] Fallback на оригинальный удаленный SDP:`,
          remoteErr
        );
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
        peer.peerId,
        peer.remoteDeviceId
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
          console.warn(
            `[WebRTC][${peer.peerId}] Fallback на оригинальный SDP answer:`,
            ansErr
          );
          blackBox.logUiActionError("webrtc_set_local_answer_sdp", ansErr, {
            peerId: peer.peerId,
          });
          await peer.pc.setLocalDescription(answer);
        }

        if (peer.pc.localDescription?.sdp) {
          nostrSignaling.sendDirect(
            peer.peerId,
            {
              type: "rtc_answer",
              scope: peer.scope,
              roomId: peer.roomId,
              sdp: {
                type: "answer",
                sdp: peer.pc.localDescription.sdp,
              },
            },
            undefined,
            peer.remoteDeviceId
          );
        }
      }

      if (peer.voiceSender) {
        await applyVoiceSenderParameters(
          peer.voiceSender,
          this.audioSettings?.opusBitrateKbps ?? 96
        );
      }

      if (peer.screenVideoSender && this.localScreenConfig) {
        await applyScreenVideoSenderParameters(
          peer.screenVideoSender,
          this.localScreenConfig,
          {
            rampStage: this.getCurrentScreenRampStage(),
            isRelay: peer.lastKnownCandidateType === "relay",
            referenceDimensions: this.lockedScreenDimensions,
            protectResolutionFloor: peer.screenResolutionFloorProtected,
          }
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
      console.warn(`[WebRTC][${peer.peerId}] Ошибка обработки SDP:`, err);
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

  private recreateCallPeerConnection(peer: ManagedPeer, reason: string): void {
    if (
      peer.scope !== "call" ||
      !this.activeRoomId ||
      peer.roomId !== this.activeRoomId
    ) {
      return;
    }

    const { peerId, peerName, roomId, remoteDeviceId } = peer;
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
      true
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
      remoteDeviceId,
      true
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

      const stuckLocalOffer =
        sigState === "have-local-offer" &&
        !peer.makingOffer &&
        Date.now() - peer.lastOfferSentAt > 4_000;

      if (
        isFreshNetworkRestore &&
        (wasExhausted ||
          ice === "failed" ||
          connState === "failed" ||
          stuckLocalOffer)
      ) {
        this.recreateCallPeerConnection(
          peer,
          `${trigger}_${wasExhausted ? "exhausted" : ice}_${sigState}`
        );
        continue;
      }

      const needsRestart =
        !isHealthy ||
        (trigger === "connection_change" &&
          connType !== "unknown" &&
          connType !== this.lastKnownConnectionType);

      if (needsRestart) {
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
          const mapKey = peer.dmMapKey;
          this.teardownPeer(peer);
          if (mapKey) {
            this.dmPeers.delete(mapKey);
          }
          if (!this.isDmConnected(targetId)) {
            this.callbacks?.onDmReadyChange(targetId, false);
            this.callbacks?.onDmStateChange?.(targetId, "idle");
          }
        }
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
        true
      );

      if (peer.scope === "call") {
        this.callbacks?.onPeerMetaChange(peer.peerId, {
          state: "reconnecting",
          rttMs: 0,
          transportType: "unknown",
        });
      }

      void this.enqueueSignaling(peer, () => this.negotiateOffer(peer, true));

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
              const mapKey = peer.dmMapKey;
              this.teardownPeer(peer);
              if (mapKey) {
                this.dmPeers.delete(mapKey);
              }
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
        void this.verifyPeerAudioAfterReconnect(peer);
        void this.pollPeerLinkQuality(peer);
      }
      return;
    }

    if (iceState === "failed" || connState === "failed") {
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
      if (peer.scope === "dm" && !this.isNetworkReadyForSignaling()) {
        this.clearIceRestartTimers(peer);
        if (!this.activeRoomId) {
          this.closeIdleOfflineDmPeers();
        }
        return;
      }

      // Debounce 2.8 сек на кратковременный disconnected: WebRTC часто восстанавливает маршрут
      // самостоятельно без создания нового offer/answer и без всплесков RTT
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
          true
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
    this.statsTimer = window.setInterval(() => {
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
    if (this.statsTimer !== null) {
      window.clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }

  private async pollPeerLinkQuality(peer: ManagedPeer): Promise<void> {
    try {
      const link = await collectPeerLinkMetrics(peer.pc);
      if (link.candidateType !== "unknown") {
        peer.lastKnownCandidateType = link.candidateType;
      }

      this.callbacks?.onPeerMetaChange(peer.peerId, {
        state: "connected",
        rttMs: link.rttMs,
        transportType: link.transportType,
      });
    } catch {
      // PeerConnection уже закрыт
    }
  }

  private teardownPeer(peer: ManagedPeer): void {
    this.clearDmConnectTimeout(peer);
    if (peer.initialOfferFallbackTimer !== null) {
      window.clearTimeout(peer.initialOfferFallbackTimer);
      peer.initialOfferFallbackTimer = null;
    }
    this.clearIceRestartTimers(peer);
    peer.pendingIceCandidates.length = 0;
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
