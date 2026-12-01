import { nostrSignaling } from "../services/nostrSignaling";
import type {
  AudioSettings,
  ChatMessage,
  NetworkSettings,
  PeerConnectionMeta,
  RemoteScreenStream,
  StreamQualityConfig,
  StreamTelemetry,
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
      "stun:stun.l.google.com:19302",
      "stun:stun1.l.google.com:19302",
      "stun:stun.cloudflare.com:3478",
    ],
  },
];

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
    this.audioSettings = audioSettings;
    this.networkSettings = networkSettings;
    audioEngine.updateSettings(audioSettings);
  }

  public buildIceConfiguration(): RTCConfiguration {
    const iceServers: RTCIceServer[] = [...DEFAULT_STUN_SERVERS];

    // Резервный TURN-сервер из настроек пользователя (Metered.ca / Cloudflare TURN / coturn)
    const net = this.networkSettings;
    if (net?.turnEnabled && net.turnUrls.trim()) {
      const urls = net.turnUrls
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (urls.length > 0) {
        iceServers.push({
          urls,
          username: net.turnUsername.trim() || undefined,
          credential: net.turnCredential.trim() || undefined,
        });
      }
    }

    return {
      iceServers,
      iceCandidatePoolSize: 4,
      bundlePolicy: "max-bundle",
      rtcpMuxPolicy: "require",
      iceTransportPolicy: net?.forceRelay ? "relay" : "all",
    };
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
    const peer = this.callPeers.get(peerId);
    if (!peer) return;
    this.teardownPeer(peer);
    this.callPeers.delete(peerId);
    audioEngine.detachRemoteVoice(peerId);
    audioEngine.detachRemoteStreamAudio(peerId);
    this.callbacks?.onRemoteScreenRemoved(peerId);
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
      await this.attachLocalScreenToPeer(peer, stream, config);
    }

    return stream;
  }

  public stopScreenShare(): void {
    if (!this.localScreenStream) return;

    const stream = this.localScreenStream;
    this.localScreenStream = null;
    this.localScreenConfig = null;

    for (const peer of this.callPeers.values()) {
      if (peer.screenVideoSender) {
        try {
          peer.pc.removeTrack(peer.screenVideoSender);
        } catch {
          // Игнорируем
        }
        peer.screenVideoSender = null;
      }
      if (peer.screenAudioSender) {
        try {
          peer.pc.removeTrack(peer.screenAudioSender);
        } catch {
          // Игнорируем
        }
        peer.screenAudioSender = null;
      }
      peer.dataSession?.sendStreamMeta(null, false);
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

    const existing = this.dmPeers.get(peerId);
    if (
      existing &&
      existing.pc.connectionState !== "failed" &&
      existing.pc.connectionState !== "closed"
    ) {
      return;
    }

    if (existing) {
      this.teardownPeer(existing);
      this.dmPeers.delete(peerId);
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
    const callPeer = this.callPeers.get(peerId);
    if (callPeer?.dataSession?.isOpen()) return true;
    const dmPeer = this.dmPeers.get(peerId);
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

    const peer = this.callPeers.get(peerId);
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
    const dmPeer = this.dmPeers.get(peerId);
    if (dmPeer?.dataSession?.isOpen()) {
      return dmPeer.dataSession;
    }
    const callPeer = this.callPeers.get(peerId);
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
    const existing = this.callPeers.get(peerId);
    if (existing && existing.roomId === roomId) {
      existing.peerName = peerName;
      return existing;
    }
    if (existing) {
      this.teardownPeer(existing);
      this.callPeers.delete(peerId);
    }
    return this.createPeerConnection("call", peerId, peerName, roomId);
  }

  private getPeerByScope(
    scope: SignalScope,
    peerId: string,
    roomId?: string
  ): ManagedPeer | undefined {
    if (scope === "call") {
      const peer = this.callPeers.get(peerId);
      if (peer && peer.roomId === roomId) return peer;
      return undefined;
    }
    return this.dmPeers.get(peerId);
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

    const existing = this.dmPeers.get(peerId);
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
      statsSnapshot: null,
    };

    if (scope === "call") {
      this.callPeers.set(peerId, managed);
    } else {
      this.dmPeers.set(peerId, managed);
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
          this.localScreenConfig
        );
      }
    }

    pc.onnegotiationneeded = () => {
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
        const target = this.callPeers.get(peerId);
        if (!target) return;
        target.expectedScreenStreamId = screenStreamId;
        if (!screenStreamId) {
          target.remoteScreenStream = null;
          target.remoteScreenAudioStreamId = null;
          audioEngine.detachRemoteStreamAudio(peerId);
          this.callbacks?.onRemoteScreenRemoved(peerId);
        } else if (target.remoteScreenStream) {
          this.callbacks?.onRemoteScreenAdded({
            peerId,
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
    config: StreamQualityConfig
  ): Promise<void> {
    const videoTrack = stream.getVideoTracks()[0];
    const audioTrack = stream.getAudioTracks()[0];

    peer.dataSession?.sendStreamMeta(stream.id, Boolean(audioTrack));

    if (videoTrack) {
      if (peer.screenVideoSender) {
        await peer.screenVideoSender.replaceTrack(videoTrack).catch(() => {});
      } else {
        peer.screenVideoSender = peer.pc.addTrack(videoTrack, stream);
      }
      if (peer.screenVideoSender) {
        await applyScreenVideoSenderParameters(peer.screenVideoSender, config);
      }
    }

    if (audioTrack) {
      if (peer.screenAudioSender) {
        await peer.screenAudioSender.replaceTrack(audioTrack).catch(() => {});
      } else {
        peer.screenAudioSender = peer.pc.addTrack(audioTrack, stream);
      }
      if (peer.screenAudioSender) {
        await applyScreenAudioSenderParameters(peer.screenAudioSender);
      }
    }
  }

  private async negotiateOffer(
    peer: ManagedPeer,
    iceRestart = false
  ): Promise<void> {
    if (peer.makingOffer) return;
    try {
      peer.makingOffer = true;
      const offer = await peer.pc.createOffer({ iceRestart });
      const tunedSdp = offer.sdp
        ? tuneSdpForSparta(offer.sdp, {
            opusBitrateKbps: this.audioSettings?.opusBitrateKbps ?? 96,
            videoMaxBitrateMbps: this.localScreenConfig?.bitrateMbps ?? 25,
            preferHardwareVideoCodecs: true,
          })
        : "";

      await peer.pc.setLocalDescription({ type: "offer", sdp: tunedSdp });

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
    }
  }

  private async processRemoteDescription(
    peer: ManagedPeer,
    description: RTCSessionDescriptionPayload
  ): Promise<void> {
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

      await peer.pc.setRemoteDescription({
        type: description.type,
        sdp: tunedRemoteSdp,
      });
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
        await peer.pc.setLocalDescription({
          type: "answer",
          sdp: tunedAnswer,
        });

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
        );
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

      event.track.onended = () => {
        if (peer.remoteScreenStream?.id === stream.id) {
          peer.remoteScreenStream = null;
          audioEngine.detachRemoteStreamAudio(peer.peerId);
          this.callbacks?.onRemoteScreenRemoved(peer.peerId);
        }
      };

      if (peer.remoteVoiceStreamId === stream.id) {
        peer.remoteVoiceStreamId = null;
        audioEngine.detachRemoteVoice(peer.peerId);
        peer.remoteScreenAudioStreamId = stream.id;
        void audioEngine.attachRemoteStreamAudio(peer.peerId, stream);
      }

      this.callbacks?.onRemoteScreenAdded({
        peerId: peer.peerId,
        peerName: peer.peerName,
        stream,
        hasAudio:
          stream.getAudioTracks().length > 0 ||
          peer.remoteScreenAudioStreamId === stream.id,
      });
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

  private handleIceStateChange(peer: ManagedPeer): void {
    const iceState = peer.pc.iceConnectionState;

    if (peer.iceRestartTimer !== null) {
      window.clearTimeout(peer.iceRestartTimer);
      peer.iceRestartTimer = null;
    }

    if (iceState === "connected" || iceState === "completed") {
      if (peer.scope === "call") {
        this.callbacks?.onPeerMetaChange(peer.peerId, {
          state: "connected",
          rttMs: 0,
          transportType: "unknown",
        });
      }
      return;
    }

    if (iceState === "disconnected") {
      if (peer.scope === "call") {
        this.callbacks?.onPeerMetaChange(peer.peerId, {
          state: "reconnecting",
          rttMs: 0,
          transportType: "unknown",
        });
      }
      peer.iceRestartTimer = window.setTimeout(() => {
        peer.iceRestartTimer = null;
        if (
          peer.pc.iceConnectionState === "disconnected" ||
          peer.pc.iceConnectionState === "failed"
        ) {
          void this.negotiateOffer(peer, true);
        }
      }, 3_500);
      return;
    }

    if (iceState === "failed") {
      if (peer.scope === "call") {
        this.callbacks?.onPeerMetaChange(peer.peerId, {
          state: "failed",
          rttMs: 0,
          transportType: "unknown",
        });
      }
      peer.iceRestartTimer = window.setTimeout(() => {
        peer.iceRestartTimer = null;
        if (peer.pc.iceConnectionState === "failed") {
          void this.negotiateOffer(peer, true);
        }
      }, 1_200);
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
