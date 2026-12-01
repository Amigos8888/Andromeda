import { nostrSignaling } from "../services/nostrSignaling";
import {
  DEFAULT_NETWORK_SETTINGS,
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
import { audioEngine } from "./audioEngine";
import { P2PDataChannelSession } from "./dataChannel";
import {
  applyScreenAudioSenderParameters,
  applyScreenVideoSenderParameters,
  captureScreenStream,
  collectStreamTelemetry,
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

const TURN_FALLBACK_TIMEOUT_MS = 2_500;
const ICE_RESTART_DELAY_MS = 3_000;
const ICE_RESTART_RETRY_MS = 6_000;
const MAX_ICE_RESTART_ATTEMPTS = 5;

function peerKey(peerId: string): string {
  return peerId.trim().toLowerCase();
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
  isSettingRemoteAnswerPending: boolean;
  suppressNegotiation: boolean;
  needsRenegotiation: boolean;
  pendingIceRestart: boolean;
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
  iceRestartAttempts: number;
  directConnectTimer: number | null;
  autoRelayFallback: boolean;
  statsSnapshot: StatsSnapshot | null;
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

  private localScreenStream: MediaStream | null = null;
  private localScreenConfig: StreamQualityConfig | null = null;
  private statsTimer: number | null = null;

  public configure(params: {
    userId: string;
    nickname: string;
    avatarColor: string;
    nostrPubkey: string;
    audioSettings: AudioSettings;
    networkSettings: NetworkSettings;
    callbacks: MeshManagerCallbacks;
  }): void {
    this.localUserId = params.userId;
    this.localNickname = params.nickname;
    this.localAvatarColor = params.avatarColor;
    this.localNostrPubkey = params.nostrPubkey;
    this.audioSettings = params.audioSettings;
    this.networkSettings = params.networkSettings;
    this.callbacks = params.callbacks;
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
        peer.autoRelayFallback = false;
        if (peer.directConnectTimer !== null) {
          window.clearTimeout(peer.directConnectTimer);
          peer.directConnectTimer = null;
        }
        try {
          peer.pc.setConfiguration(nextConfig);
        } catch (err) {
          console.warn(`Не удалось обновить ICE-конфигурацию для ${peer.peerId}:`, err);
        }
        void this.negotiateOffer(peer, true);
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
      (net.turnEnabled ? DEFAULT_NETWORK_SETTINGS.turnUrls : "");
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

    const useRelayOnly = (forceRelayOverride || net.forceRelay) && hasCustomTurn;

    return {
      iceServers,
      iceCandidatePoolSize: 4,
      bundlePolicy: "max-bundle",
      rtcpMuxPolicy: "require",
      iceTransportPolicy: useRelayOnly ? "relay" : "all",
    };
  }

  private hasConfiguredTurn(): boolean {
    const cfg = this.buildIceConfiguration(true);
    return cfg.iceTransportPolicy === "relay";
  }

  public async enterCallRoom(
    roomId: string,
    peers: Array<{ userId: string; nickname: string }>
  ): Promise<void> {
    this.activeRoomId = roomId;

    if (this.audioSettings) {
      try {
        await audioEngine.startMicrophone(this.audioSettings);
      } catch (err) {
        console.warn("Не удалось захватить микрофон, вход в режиме слушателя:", err);
      }
    }

    for (const peer of peers) {
      if (peer.userId.toLowerCase() === this.localUserId.toLowerCase()) continue;
      this.ensureCallPeer(roomId, peer.userId, peer.nickname);
    }

    this.startConnectionStatsMonitor();
  }

  public addCallPeer(peerId: string, peerName: string): void {
    if (
      !this.activeRoomId ||
      peerId.toLowerCase() === this.localUserId.toLowerCase()
    ) {
      return;
    }
    this.ensureCallPeer(this.activeRoomId, peerId, peerName);
  }

  public removeCallPeer(peerId: string): void {
    const key = peerKey(peerId);
    const peer = this.callPeers.get(key);
    if (!peer) return;
    this.teardownPeer(peer);
    this.callPeers.delete(key);
    audioEngine.detachRemoteVoice(peer.peerId);
    audioEngine.detachRemoteStreamAudio(peer.peerId);
    this.callbacks?.onRemoteScreenRemoved(peer.peerId);
  }

  public leaveCallRoom(): void {
    this.stopScreenShare();
    this.stopConnectionStatsMonitor();

    for (const peer of this.callPeers.values()) {
      this.teardownPeer(peer);
    }
    this.callPeers.clear();
    this.activeRoomId = null;

    audioEngine.stopMicrophone();
    audioEngine.detachAllRemotes();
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
        await peer.voiceSender.replaceTrack(newTrack).catch(() => {});
      } else if (newTrack) {
        peer.voiceSender = peer.pc.addTrack(newTrack, stream);
      }
    }
  }

  public async startScreenShare(
    config: StreamQualityConfig
  ): Promise<MediaStream> {
    if (!this.activeRoomId) {
      throw new Error("Стрим экрана доступен только внутри активного звонка");
    }

    this.stopScreenShare();

    const stream = await captureScreenStream(config);
    this.localScreenStream = stream;
    this.localScreenConfig = config;

    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      videoTrack.onended = () => {
        this.stopScreenShare();
        this.callbacks?.onLocalScreenEnded();
      };
    }

    for (const peer of this.callPeers.values()) {
      await this.attachLocalScreenToPeer(peer, stream, config, true);
    }

    return stream;
  }

  public stopScreenShare(): void {
    if (!this.localScreenStream) return;

    const stream = this.localScreenStream;
    this.localScreenStream = null;
    this.localScreenConfig = null;

    for (const peer of this.callPeers.values()) {
      let removedAny = false;
      peer.suppressNegotiation = true;
      try {
        if (peer.screenVideoSender) {
          try {
            peer.pc.removeTrack(peer.screenVideoSender);
            removedAny = true;
          } catch {
            // Игнорируем
          }
          peer.screenVideoSender = null;
        }
        if (peer.screenAudioSender) {
          try {
            peer.pc.removeTrack(peer.screenAudioSender);
            removedAny = true;
          } catch {
            // Игнорируем
          }
          peer.screenAudioSender = null;
        }
      } finally {
        peer.suppressNegotiation = false;
      }

      peer.dataSession?.sendStreamMeta(null, false);
      if (removedAny && peer.pc.signalingState !== "closed") {
        void this.negotiateOffer(peer);
      }
    }

    for (const track of stream.getTracks()) {
      track.stop();
    }
  }

  public getLocalScreenStream(): MediaStream | null {
    return this.localScreenStream;
  }

  public ensureDmConnection(
    peerId: string,
    peerName: string,
    initiateSignal = true
  ): void {
    if (peerId.toLowerCase() === this.localUserId.toLowerCase()) return;

    const key = peerKey(peerId);
    const existing = this.dmPeers.get(key);
    if (
      existing &&
      existing.pc.connectionState !== "failed" &&
      existing.pc.connectionState !== "closed"
    ) {
      return;
    }

    if (existing) {
      this.teardownPeer(existing);
      this.dmPeers.delete(key);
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

    this.createPeerConnection("dm", peerId, peerName, undefined);
  }

  public isDmConnected(peerId: string): boolean {
    const key = peerKey(peerId);
    const callPeer = this.callPeers.get(key);
    if (callPeer?.dataSession?.isOpen()) return true;
    const dmPeer = this.dmPeers.get(key);
    return Boolean(dmPeer?.dataSession?.isOpen());
  }

  public sendChatText(channelKey: string, text: string): ChatMessage | null {
    const trimmed = text.trim();
    if (!trimmed) return null;

    const id = crypto.randomUUID();
    const timestamp = Date.now();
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
      const targetSession = this.resolveDirectDataSession(channelKey);
      if (!targetSession) {
        return null;
      }
      targetSession.sendTextMessage(payload);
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
    const localPreviewUrl = URL.createObjectURL(file);

    const sessions: P2PDataChannelSession[] = [];
    if (channelKey === "call") {
      for (const peer of this.callPeers.values()) {
        if (peer.dataSession?.isOpen()) {
          sessions.push(peer.dataSession);
        }
      }
    } else {
      const dmSession = this.resolveDirectDataSession(channelKey);
      if (dmSession) {
        sessions.push(dmSession);
      }
    }

    if (sessions.length === 0) {
      throw new Error(
        channelKey === "call"
          ? "В звонке пока нет подключенных собеседников"
          : "P2P-канал с другом не установлен (друг должен быть в сети)"
      );
    }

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
    const peer = this.getOrCreatePeerForSignal(scope, fromId, roomId);
    if (!peer) return;
    await this.processRemoteDescription(peer, sdp);
  }

  public async handleRemoteAnswer(
    scope: SignalScope,
    fromId: string,
    roomId: string | undefined,
    sdp: RTCSessionDescriptionPayload
  ): Promise<void> {
    const peer = this.getPeerByScope(scope, fromId, roomId);
    if (!peer) return;
    await this.processRemoteDescription(peer, sdp);
  }

  public async handleRemoteIceBatch(
    scope: SignalScope,
    fromId: string,
    roomId: string | undefined,
    candidates: RTCIceCandidatePayload[]
  ): Promise<void> {
    const peer = this.getOrCreatePeerForSignal(scope, fromId, roomId);
    if (!peer) return;

    for (const candidate of candidates) {
      const init: RTCIceCandidateInit = {
        candidate: candidate.candidate,
        sdpMid: candidate.sdpMid ?? undefined,
        sdpMLineIndex: candidate.sdpMLineIndex ?? undefined,
        usernameFragment: candidate.usernameFragment ?? undefined,
      };

      if (!peer.pc.remoteDescription) {
        peer.pendingIceCandidates.push(init);
        continue;
      }

      try {
        await peer.pc.addIceCandidate(init);
      } catch {
        // Кандидат устарел — игнорируем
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
        firstPeer.statsSnapshot
      );
      firstPeer.statsSnapshot = res.nextSnapshot;
      return res.telemetry;
    }

    const peer = this.callPeers.get(peerKey(peerId));
    if (!peer) return null;
    const res = await collectStreamTelemetry(
      peer.pc,
      "inbound",
      peer.statsSnapshot
    );
    peer.statsSnapshot = res.nextSnapshot;
    return res.telemetry;
  }

  public destroy(): void {
    this.leaveCallRoom();
    for (const dm of this.dmPeers.values()) {
      this.teardownPeer(dm);
    }
    this.dmPeers.clear();
  }

  private resolveDirectDataSession(
    peerId: string
  ): P2PDataChannelSession | null {
    const key = peerKey(peerId);
    const dmPeer = this.dmPeers.get(key);
    if (dmPeer?.dataSession?.isOpen()) {
      return dmPeer.dataSession;
    }
    const callPeer = this.callPeers.get(key);
    if (callPeer?.dataSession?.isOpen()) {
      return callPeer.dataSession;
    }
    return null;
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
    if (existing) return existing;
    return this.createPeerConnection(
      "dm",
      peerId,
      peerId.split("#")[0] ?? peerId,
      undefined
    );
  }

  private createPeerConnection(
    scope: SignalScope,
    peerId: string,
    peerName: string,
    roomId?: string
  ): ManagedPeer {
    const pc = new RTCPeerConnection(this.buildIceConfiguration());
    const polite =
      this.localUserId.toLowerCase().localeCompare(peerId.toLowerCase()) < 0;

    const managed: ManagedPeer = {
      peerId,
      peerName,
      scope,
      roomId,
      pc,
      polite,
      makingOffer: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
      suppressNegotiation: false,
      needsRenegotiation: false,
      pendingIceRestart: false,
      pendingIceCandidates: [],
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
      iceRestartAttempts: 0,
      directConnectTimer: null,
      autoRelayFallback: false,
      statsSnapshot: null,
    };

    const key = peerKey(peerId);
    if (scope === "call") {
      this.callPeers.set(key, managed);
    } else {
      this.dmPeers.set(key, managed);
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
      const micStream = audioEngine.getProcessedMicStream();
      const micTrack = micStream?.getAudioTracks()[0];
      if (micStream && micTrack) {
        managed.voiceSender = pc.addTrack(micTrack, micStream);
      }

      if (this.localScreenStream && this.localScreenConfig) {
        void this.attachLocalScreenToPeer(
          managed,
          this.localScreenStream,
          this.localScreenConfig,
          false
        );
      }
    }

    pc.onnegotiationneeded = () => {
      if (managed.suppressNegotiation) return;
      void this.negotiateOffer(managed);
    };

    pc.onicecandidate = (event) => {
      if (!event.candidate) return;
      nostrSignaling.queueIceCandidate(
        managed.scope,
        managed.roomId,
        managed.peerId,
        {
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
          usernameFragment: event.candidate.usernameFragment,
        }
      );
    };

    pc.oniceconnectionstatechange = () => {
      this.handleIceStateChange(managed);
    };

    pc.ontrack = (event) => {
      this.handleRemoteTrack(managed, event);
    };

    return managed;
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
          audioEngine.detachRemoteStreamAudio(target.peerId);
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
      if (peer.scope === "dm") {
        this.callbacks?.onDmReadyChange(peer.peerId, true);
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
        this.callbacks?.onDmReadyChange(peer.peerId, false);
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
          } catch {
            // Игнорируем
          }
          peer.screenVideoSender = null;
        }
        peer.screenVideoSender = peer.pc.addTrack(videoTrack, stream);
        try {
          await applyScreenVideoSenderParameters(peer.screenVideoSender, config);
        } catch {
          // Применим параметры повторно после установки Answer
        }
      }

      if (audioTrack) {
        if (peer.screenAudioSender) {
          try {
            peer.pc.removeTrack(peer.screenAudioSender);
          } catch {
            // Игнорируем
          }
          peer.screenAudioSender = null;
        }
        peer.screenAudioSender = peer.pc.addTrack(audioTrack, stream);
        try {
          await applyScreenAudioSenderParameters(peer.screenAudioSender);
        } catch {
          // Игнорируем
        }
      }
    } finally {
      peer.suppressNegotiation = false;
    }

    // Явное повторное согласование SDP (createOffer -> setLocalDescription -> отправка offer через Nostr)
    if (triggerRenegotiation && (videoTrack || audioTrack)) {
      await this.negotiateOffer(peer);
    }
  }

  private async negotiateOffer(
    peer: ManagedPeer,
    iceRestart = false
  ): Promise<void> {
    if (peer.pc.signalingState === "closed") return;

    // Если сейчас уже идёт SDP-обмен — ставим в очередь, а не теряем renegotiation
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

      const offer = await peer.pc.createOffer(
        iceRestart ? { iceRestart: true } : undefined
      );
      const tunedSdp = offer.sdp
        ? tuneSdpForSparta(offer.sdp, {
            opusBitrateKbps: this.audioSettings?.opusBitrateKbps ?? 96,
            videoMaxBitrateMbps: this.localScreenConfig?.bitrateMbps ?? 25,
            preferHardwareVideoCodecs: true,
          })
        : "";

      try {
        await peer.pc.setLocalDescription({ type: "offer", sdp: tunedSdp });
      } catch (sdpErr) {
        // Если libwebrtc отклонил модифицированный SDP — применяем оригинальный offer без потери стрима
        console.warn(
          `Fallback на оригинальный SDP offer для ${peer.peerId}:`,
          sdpErr
        );
        await peer.pc.setLocalDescription(offer);
      }

      if (peer.pc.localDescription?.sdp) {
        nostrSignaling.sendDirect(peer.peerId, {
          type: "rtc_offer",
          scope: peer.scope,
          roomId: peer.roomId,
          sdp: {
            type: "offer",
            sdp: peer.pc.localDescription.sdp,
          },
        });
      }
    } catch (err) {
      console.warn(`Ошибка генерации WebRTC offer для ${peer.peerId}:`, err);
    } finally {
      peer.makingOffer = false;
      if (peer.needsRenegotiation && peer.pc.signalingState === "stable") {
        const nextRestart = peer.pendingIceRestart;
        peer.needsRenegotiation = false;
        peer.pendingIceRestart = false;
        void this.negotiateOffer(peer, nextRestart);
      }
    }
  }

  private async processRemoteDescription(
    peer: ManagedPeer,
    description: RTCSessionDescriptionPayload
  ): Promise<void> {
    if (peer.pc.signalingState === "closed") return;

    try {
      const readyForOffer =
        !peer.makingOffer &&
        (peer.pc.signalingState === "stable" ||
          peer.isSettingRemoteAnswerPending);
      const offerCollision = description.type === "offer" && !readyForOffer;

      peer.ignoreOffer = !peer.polite && offerCollision;
      if (peer.ignoreOffer) {
        return;
      }

      peer.isSettingRemoteAnswerPending = description.type === "answer";

      const tunedRemoteSdp = tuneSdpForSparta(description.sdp, {
        opusBitrateKbps: this.audioSettings?.opusBitrateKbps ?? 96,
        videoMaxBitrateMbps: 35,
        preferHardwareVideoCodecs: true,
      });

      try {
        await peer.pc.setRemoteDescription({
          type: description.type,
          sdp: tunedRemoteSdp,
        });
      } catch (remoteErr) {
        console.warn(
          `Fallback на оригинальный удаленный SDP от ${peer.peerId}:`,
          remoteErr
        );
        await peer.pc.setRemoteDescription({
          type: description.type,
          sdp: description.sdp,
        });
      }
      peer.isSettingRemoteAnswerPending = false;

      if (peer.pendingIceCandidates.length > 0) {
        const queued = peer.pendingIceCandidates.splice(0);
        for (const cand of queued) {
          await peer.pc.addIceCandidate(cand).catch(() => {});
        }
      }

      if (description.type === "offer") {
        const answer = await peer.pc.createAnswer();
        const tunedAnswer = answer.sdp
          ? tuneSdpForSparta(answer.sdp, {
              opusBitrateKbps: this.audioSettings?.opusBitrateKbps ?? 96,
              videoMaxBitrateMbps: 35,
              preferHardwareVideoCodecs: true,
            })
          : "";

        try {
          await peer.pc.setLocalDescription({
            type: "answer",
            sdp: tunedAnswer,
          });
        } catch (ansErr) {
          console.warn(
            `Fallback на оригинальный SDP answer для ${peer.peerId}:`,
            ansErr
          );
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

      if (peer.screenVideoSender && this.localScreenConfig) {
        await applyScreenVideoSenderParameters(
          peer.screenVideoSender,
          this.localScreenConfig
        ).catch(() => {});
      }

      // Запускаем 2.5-секундный таймер автоперехода на TURN, как только завершён обмен Offer/Answer
      if (
        peer.scope === "call" &&
        peer.pc.signalingState === "stable" &&
        peer.pc.iceConnectionState !== "connected" &&
        peer.pc.iceConnectionState !== "completed"
      ) {
        this.armDirectP2pTurnFallback(peer);
      }

      // Если во время обмена SDP накопилось новое согласование (например, старт стрима или ICE restart) — запускаем немедленно
      if (peer.needsRenegotiation && peer.pc.signalingState === "stable") {
        const nextRestart = peer.pendingIceRestart;
        peer.needsRenegotiation = false;
        peer.pendingIceRestart = false;
        void this.negotiateOffer(peer, nextRestart);
      }
    } catch (err) {
      peer.isSettingRemoteAnswerPending = false;
      console.warn(`Ошибка обработки SDP от ${peer.peerId}:`, err);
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
        void audioEngine.attachRemoteVoice(peer.peerId, stream);
      }
    }
  }

  /**
   * При включенном резервном TURN сначала пытается установить быстрое прямое P2P-соединение.
   * Если за 2.5 с прямой маршрут не прошёл (Starlink / CGNAT / мобильная сеть),
   * автоматически переключает соединение на TURN-ретрансляцию без зависания в «Реконнект...».
   */
  private armDirectP2pTurnFallback(peer: ManagedPeer): void {
    if (peer.scope !== "call") return;
    if (peer.autoRelayFallback || peer.directConnectTimer !== null) return;
    if (this.networkSettings?.forceRelay) return;
    if (!this.hasConfiguredTurn()) return;

    const delayMs = peer.polite
      ? TURN_FALLBACK_TIMEOUT_MS + 400
      : TURN_FALLBACK_TIMEOUT_MS;

    peer.directConnectTimer = window.setTimeout(() => {
      peer.directConnectTimer = null;
      if (peer.pc.signalingState === "closed") return;

      const state = peer.pc.iceConnectionState;
      if (state === "connected" || state === "completed") {
        return;
      }

      peer.autoRelayFallback = true;
      try {
        peer.pc.setConfiguration(this.buildIceConfiguration(true));
      } catch (err) {
        console.warn(
          `Не удалось переключить ${peer.peerId} в режим TURN-ретрансляции:`,
          err
        );
      }
      void this.negotiateOffer(peer, true);
    }, delayMs);
  }

  private scheduleIceRestart(peer: ManagedPeer, delayMs: number): void {
    if (peer.iceRestartTimer !== null) return;
    if (peer.iceRestartAttempts >= MAX_ICE_RESTART_ATTEMPTS) return;

    peer.iceRestartTimer = window.setTimeout(() => {
      peer.iceRestartTimer = null;
      if (peer.pc.signalingState === "closed") return;

      const state = peer.pc.iceConnectionState;
      if (state === "disconnected" || state === "failed") {
        peer.iceRestartAttempts += 1;
        if (!peer.autoRelayFallback && this.hasConfiguredTurn()) {
          peer.autoRelayFallback = true;
          try {
            peer.pc.setConfiguration(this.buildIceConfiguration(true));
          } catch {
            // Игнорируем
          }
        }
        void this.negotiateOffer(peer, true);
        if (peer.iceRestartAttempts < MAX_ICE_RESTART_ATTEMPTS) {
          this.scheduleIceRestart(peer, ICE_RESTART_RETRY_MS);
        }
      }
    }, delayMs);
  }

  private handleIceStateChange(peer: ManagedPeer): void {
    const iceState = peer.pc.iceConnectionState;

    if (iceState === "connected" || iceState === "completed") {
      if (peer.directConnectTimer !== null) {
        window.clearTimeout(peer.directConnectTimer);
        peer.directConnectTimer = null;
      }
      if (peer.iceRestartTimer !== null) {
        window.clearTimeout(peer.iceRestartTimer);
        peer.iceRestartTimer = null;
      }
      peer.iceRestartAttempts = 0;

      if (peer.scope === "call") {
        this.callbacks?.onPeerMetaChange(peer.peerId, {
          state: "connected",
          rttMs: 0,
          transportType: "unknown",
        });
      }
      return;
    }

    if (iceState === "checking") {
      this.armDirectP2pTurnFallback(peer);
      return;
    }

    if (iceState === "disconnected" || iceState === "failed") {
      if (peer.scope === "call") {
        this.callbacks?.onPeerMetaChange(peer.peerId, {
          state: iceState === "disconnected" ? "reconnecting" : "failed",
          rttMs: 0,
          transportType: "unknown",
        });
      }
      // Если прямой P2P ещё не падал на TURN — форсируем быстрый переход на TURN за 2.5 с
      if (!peer.autoRelayFallback && this.hasConfiguredTurn()) {
        this.armDirectP2pTurnFallback(peer);
      }
      // Автоматический ICE Restart через 3 секунды простоя в disconnected/failed (критично для Starlink / CGNAT)
      this.scheduleIceRestart(peer, ICE_RESTART_DELAY_MS);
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
      const stats = await peer.pc.getStats();
      const localCandidates = new Map<string, string>();
      let rttMs = 0;
      let transportType: "p2p" | "turn" | "unknown" = "unknown";

      stats.forEach((report) => {
        if (
          report.type === "local-candidate" &&
          typeof report.candidateType === "string"
        ) {
          localCandidates.set(report.id, report.candidateType);
        }
      });

      stats.forEach((report) => {
        if (
          report.type === "candidate-pair" &&
          (report.state === "succeeded" || report.nominated)
        ) {
          if (typeof report.currentRoundTripTime === "number") {
            rttMs = Math.round(report.currentRoundTripTime * 1_000);
          }
          const cType = localCandidates.get(
            String(report.localCandidateId ?? "")
          );
          if (cType === "relay") {
            transportType = "turn";
          } else if (cType) {
            transportType = "p2p";
          }
        }
      });

      this.callbacks?.onPeerMetaChange(peer.peerId, {
        state: "connected",
        rttMs,
        transportType,
      });
    } catch {
      // PeerConnection уже закрыт
    }
  }

  private teardownPeer(peer: ManagedPeer): void {
    if (peer.directConnectTimer !== null) {
      window.clearTimeout(peer.directConnectTimer);
      peer.directConnectTimer = null;
    }
    if (peer.iceRestartTimer !== null) {
      window.clearTimeout(peer.iceRestartTimer);
      peer.iceRestartTimer = null;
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
