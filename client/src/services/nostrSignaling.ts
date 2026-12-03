import { sha256 } from "@noble/hashes/sha2.js";
import * as nip44 from "nostr-tools/nip44";
import {
  finalizeEvent,
  verifyEvent,
  type Event as NostrEvent,
} from "nostr-tools/pure";
import { bytesToHex, hexToBytes, utf8Encoder } from "nostr-tools/utils";
import { blackBox } from "../features/diagnostics/blackBox";
import {
  HISTORY_SYNC_EVENT_KIND,
  HISTORY_SYNC_TAG,
  isValidHistorySyncPayload,
  type HistorySyncPayload,
  type IncomingHistorySyncEvent,
} from "../features/nostr/historySync";
import {
  CURRENT_DEVICE_ID,
  type SelfDeviceSyncAction,
  type SelfDeviceSyncPayload,
} from "../features/nostr/multiDeviceSync";
import {
  DEFAULT_NOSTR_RELAYS,
  type RelayHealth,
  type UserProfile,
} from "../types/app";
import type {
  DirectSignalBody,
  DirectSignalEnvelope,
  IncomingProfileMetadata,
  IncomingSelfContactsBackup,
  IncomingStatusBeacon,
  IncomingVerifiedSignal,
  PresenceStatus,
  RestoredContactEntry,
  RTCIceCandidatePayload,
  SignalScope,
  StatusBeaconPayload,
} from "../types/signaling";
import { isValidAvatarUrl } from "../utils/avatar";
import {
  startBackgroundInterval,
  type BackgroundTicker,
} from "../utils/backgroundTimer";

const SPARTA_EVENT_KIND = 24242; // NIP-01 Ephemeral Event (не хранится в БД релеев, мгновенный fan-out)
const PROFILE_EVENT_KIND = 0; // NIP-01 Replaceable Metadata Event (picture / name)
const CONTACTS_EVENT_KIND = 3; // NIP-02 Contact List (резервная копия списка друзей)
const CONTACTS_SET_EVENT_KIND = 30000; // NIP-51 Follow Set (доп. резервная копия списка друзей)
const CONTACTS_SET_D_TAG = "andromeda-friends";
const INBOX_SUB_ID = "sparta-inbox";
const STATUS_SUB_ID = "sparta-status";
const PROFILE_SUB_ID = "sparta-profiles";
const SELF_RESTORE_SUB_ID = "sparta-self-restore";
const HISTORY_SYNC_SUB_ID = "sparta-history-sync";
const APP_UPDATE_SUB_ID = "sparta-app-update";
const APP_UPDATE_TAG = "andromeda-app-update";
const APP_UPDATE_EVENT_NAME = "app:update_available";
const PING_SUB_ID = "sparta-ping";

const PRESENCE_BEACON_INTERVAL_MS = 18_000;
const RELAY_KEEPALIVE_INTERVAL_MS = 20_000;
const RELAY_ZOMBIE_TIMEOUT_MS = 65_000;
const RELAY_PING_PROBE_TIMEOUT_MS = 12_000;
const RESUME_PROBE_COOLDOWN_MS = 4_000;
const HISTORY_INITIAL_LOOKBACK_SEC = 30 * 24 * 60 * 60;
const ICE_BATCH_DELAY_MS = 140;
const ICE_BATCH_MAX_SIZE = 12;
const EVENT_MAX_AGE_SEC = 120;
const SEEN_IDS_LIMIT = 1_200;
const MAX_INLINE_AVATAR_LEN = 45_000; // Безопасный лимит для NIP-44 (< 65 KB plaintext)
const MAX_KIND0_AVATAR_LEN = 360_000; // Лимит для kind: 0 (вмещает GIF data-URL до 250 КБ)

export type RelayConnectionState = "disconnected" | "connecting" | "connected";

export interface AppUpdatePushPayload {
  event: "app:update_available";
  version: string;
  tag?: string;
  notes?: string;
  pubDate?: string;
}

type SignalListener = (signal: IncomingVerifiedSignal) => void;
type StatusBeaconListener = (beacon: IncomingStatusBeacon) => void;
type ProfileMetadataListener = (meta: IncomingProfileMetadata) => void;
type SelfContactsRestoreListener = (backup: IncomingSelfContactsBackup) => void;
type SelfDeviceSyncListener = (sync: SelfDeviceSyncPayload) => void;
type HistorySyncListener = (event: IncomingHistorySyncEvent) => void;
type AppUpdateListener = (payload: AppUpdatePushPayload) => void;
type RelayHealthListener = (
  state: RelayConnectionState,
  relays: RelayHealth[]
) => void;

interface ManagedRelaySocket {
  url: string;
  ws: WebSocket | null;
  status: "connecting" | "connected" | "disconnected";
  latencyMs: number | null;
  reconnectAttempts: number;
  reconnectTimer: number | null;
  connectedAt: number;
  lastActivityAt: number;
  lastPingSentAt: number;
  pendingPingSince: number;
}

interface IceBatchBucket {
  scope: SignalScope;
  roomId?: string;
  targetId: string;
  targetDeviceId?: string;
  candidates: RTCIceCandidatePayload[];
  timer: number | null;
}

function normalizeId(userId: string): string {
  return userId.trim().toLowerCase();
}

function sha256Bytes(text: string): Uint8Array {
  return sha256(utf8Encoder.encode(text));
}

function sha256Hex(text: string): string {
  return bytesToHex(sha256Bytes(text));
}

function inboxTagHash(userId: string): string {
  return sha256Hex(`sparta:v2:inbox:${normalizeId(userId)}`);
}

function statusTagHash(userId: string): string {
  return sha256Hex(`sparta:v2:status:${normalizeId(userId)}`);
}

function bootstrapEncryptionKey(userId: string): Uint8Array {
  return sha256Bytes(`sparta:v2:bootstrap-key:${normalizeId(userId)}`);
}

function statusEncryptionKey(userId: string): Uint8Array {
  return sha256Bytes(`sparta:v2:status-key:${normalizeId(userId)}`);
}

/**
 * Бессерверный транспорт сигналинга и онлайн-статусов поверх публичных релеев Nostr.
 * - Работает «из коробки» сразу после запуска .exe (0 регистраций, 0 серверов, 0 URL)
 * - Параллельное подключение к 6 проверенным публичным релеям (отказоустойчивость + 50–100 мс доставка)
 * - Шифрование NIP-44 v2 (авто-апгрейд до ECDH secp256k1 при получении публичного ключа друга)
 * - Коалесцирование ICE-кандидатов в батчи (0 rate-limit от публичных релеев)
 */
export class NostrSignalingTransport {
  private profile: UserProfile | null = null;
  private secretKey: Uint8Array | null = null;
  private selfInboxHash = "";
  private selfStatusHash = "";
  private selfStatus: PresenceStatus = "online";
  private selfRoomId: string | null = null;
  private selfCurrentGame: string | null = null;

  private relayUrls: string[] = [...DEFAULT_NOSTR_RELAYS];
  private relays = new Map<string, ManagedRelaySocket>();
  private friendIds = new Map<string, string>(); // normalizedId -> display userId
  private friendHashToId = new Map<string, string>(); // statusTagHash -> display userId
  private knownPubkeys = new Map<string, string>(); // normalizedId -> 64-hex pubkey

  private seenEventIds = new Set<string>();
  private conversationKeyCache = new Map<string, Uint8Array>();
  private historyDecryptQueue: NostrEvent[] = [];
  private historyDecryptTimer: number | null = null;
  private iceBatches = new Map<string, IceBatchBucket>();
  private startupTimers = new Set<number>();
  private beaconTicker: BackgroundTicker | null = null;
  private keepAliveTicker: BackgroundTicker | null = null;
  private lastKeepAliveTickAt = 0;
  private resumeHooksBound = false;
  private running = false;
  private lastResumeProbeAt = 0;
  private historySyncSinceSec = 0;

  private isBrowserOffline(): boolean {
    return typeof navigator !== "undefined" && navigator.onLine === false;
  }

  private readonly handleOnlineResume = () => {
    if (!this.running) return;
    // Переподключаем релеи немедленно при восстановлении сети даже в свёрнутом окне / трее
    this.reconnectDisconnectedRelaysImmediately();
  };

  private readonly handleNetworkOffline = () => {
    if (!this.running) return;
    for (const managed of this.relays.values()) {
      if (managed.reconnectTimer !== null) {
        window.clearTimeout(managed.reconnectTimer);
        managed.reconnectTimer = null;
      }
    }
  };

  private readonly handleVisibilityResume = () => {
    if (!this.running) return;
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden"
    ) {
      // В фоне сокеты и keep-alive продолжают работать без принудительного реконнекта
      return;
    }
    this.reconnectDisconnectedRelaysImmediately();
  };
  private skipInitialProfilePublish = false;

  private signalListeners = new Set<SignalListener>();
  private statusListeners = new Set<StatusBeaconListener>();
  private profileListeners = new Set<ProfileMetadataListener>();
  private selfProfileRestoreListeners = new Set<ProfileMetadataListener>();
  private selfContactsRestoreListeners = new Set<SelfContactsRestoreListener>();
  private selfDeviceSyncListeners = new Set<SelfDeviceSyncListener>();
  private historySyncListeners = new Set<HistorySyncListener>();
  private appUpdateListeners = new Set<AppUpdateListener>();
  private announcedUpdateVersions = new Set<string>();
  private healthListeners = new Set<RelayHealthListener>();

  public onAppUpdateAvailable(listener: AppUpdateListener): () => void {
    this.appUpdateListeners.add(listener);
    return () => {
      this.appUpdateListeners.delete(listener);
    };
  }

  public onHistorySync(listener: HistorySyncListener): () => void {
    this.historySyncListeners.add(listener);
    return () => {
      this.historySyncListeners.delete(listener);
    };
  }

  public setHistorySyncSinceSec(sinceSec: number): void {
    const clean =
      typeof sinceSec === "number" && Number.isFinite(sinceSec) && sinceSec > 0
        ? Math.floor(sinceSec)
        : 0;
    this.historySyncSinceSec = clean;
  }

  public getSelfInboxHash(): string {
    return this.selfInboxHash;
  }

  public computeInboxTagHash(userId: string): string {
    return inboxTagHash(userId);
  }

  private getCachedConversationKey(peerPubkey: string): Uint8Array | null {
    if (!this.secretKey || peerPubkey.length !== 64) return null;
    const norm = peerPubkey.toLowerCase();
    const cached = this.conversationKeyCache.get(norm);
    if (cached) return cached;
    const derived = nip44.getConversationKey(this.secretKey, norm);
    this.conversationKeyCache.set(norm, derived);
    return derived;
  }

  /**
   * Экспортирует парные NIP-44 conversation keys друзей и bootstrap-ключ (БЕЗ секретного nsec)
   * для защищённого хранения в AndroidKeyStore нативного NostrBackgroundWatcher.
   */
  public exportBackgroundCryptoKeys(friendPubkeys: string[]): {
    bootstrapKeyHex: string;
    convKeysByPubkey: Record<string, string>;
  } {
    if (!this.profile || !this.secretKey) {
      return { bootstrapKeyHex: "", convKeysByPubkey: {} };
    }
    const bootstrapKeyHex = bytesToHex(
      bootstrapEncryptionKey(this.profile.userId)
    );
    const convKeysByPubkey: Record<string, string> = {};
    for (const rawPk of friendPubkeys) {
      const pk = rawPk.trim().toLowerCase();
      if (pk.length !== 64 || pk === this.profile.nostrPubkey.toLowerCase()) {
        continue;
      }
      const key = this.getCachedConversationKey(pk);
      if (key) {
        convKeysByPubkey[pk] = bytesToHex(key);
      }
    }
    return { bootstrapKeyHex, convKeysByPubkey };
  }

  public onSignal(listener: SignalListener): () => void {
    this.signalListeners.add(listener);
    return () => {
      this.signalListeners.delete(listener);
    };
  }

  public onStatusBeacon(listener: StatusBeaconListener): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  public onProfileMetadata(listener: ProfileMetadataListener): () => void {
    this.profileListeners.add(listener);
    return () => {
      this.profileListeners.delete(listener);
    };
  }

  public onSelfProfileRestore(listener: ProfileMetadataListener): () => void {
    this.selfProfileRestoreListeners.add(listener);
    return () => {
      this.selfProfileRestoreListeners.delete(listener);
    };
  }

  public onSelfContactsRestore(
    listener: SelfContactsRestoreListener
  ): () => void {
    this.selfContactsRestoreListeners.add(listener);
    return () => {
      this.selfContactsRestoreListeners.delete(listener);
    };
  }

  public onSelfDeviceSync(listener: SelfDeviceSyncListener): () => void {
    this.selfDeviceSyncListeners.add(listener);
    return () => {
      this.selfDeviceSyncListeners.delete(listener);
    };
  }

  public onHealthChange(listener: RelayHealthListener): () => void {
    this.healthListeners.add(listener);
    listener(this.computeOverallState(), this.getRelaySnapshot());
    return () => {
      this.healthListeners.delete(listener);
    };
  }

  public getConnectedCount(): number {
    let count = 0;
    for (const r of this.relays.values()) {
      if (r.status === "connected") count += 1;
    }
    return count;
  }

  public getRelaySnapshot(): RelayHealth[] {
    return Array.from(this.relays.values()).map((r) => ({
      url: r.url,
      status: r.status,
      latencyMs: r.latencyMs,
    }));
  }

  public start(
    profile: UserProfile,
    relays: string[],
    initialFriends: Array<{ userId: string; nostrPubkey?: string }>,
    initialSelfStatus: PresenceStatus = "online",
    options?: { skipInitialProfilePublish?: boolean }
  ): void {
    this.stop();

    this.profile = profile;
    this.secretKey = hexToBytes(profile.nostrSecretKeyHex);
    this.selfInboxHash = inboxTagHash(profile.userId);
    this.selfStatusHash = statusTagHash(profile.userId);
    this.selfStatus = initialSelfStatus;
    this.skipInitialProfilePublish = Boolean(
      options?.skipInitialProfilePublish
    );
    this.running = true;

    const cleanRelays = relays
      .map((u) => u.trim())
      .filter((u) => u.startsWith("wss://") || u.startsWith("ws://"));
    this.relayUrls =
      cleanRelays.length > 0 ? Array.from(new Set(cleanRelays)) : [...DEFAULT_NOSTR_RELAYS];

    this.syncFriends(initialFriends, false);

    for (const url of this.relayUrls) {
      const managed: ManagedRelaySocket = {
        url,
        ws: null,
        status: "connecting",
        latencyMs: null,
        reconnectAttempts: 0,
        reconnectTimer: null,
        connectedAt: 0,
        lastActivityAt: 0,
        lastPingSentAt: 0,
        pendingPingSince: 0,
      };
      this.relays.set(url, managed);
      this.connectRelay(managed);
    }

    this.bindResumeListeners();
    this.startKeepAliveLoop();
    this.emitHealth();
    this.startStatusBeaconLoop();
  }

  private bindResumeListeners(): void {
    if (this.resumeHooksBound || typeof window === "undefined") return;
    this.resumeHooksBound = true;
    window.addEventListener("online", this.handleOnlineResume);
    window.addEventListener("offline", this.handleNetworkOffline);
    document.addEventListener("visibilitychange", this.handleVisibilityResume);
    const navConn = (
      navigator as Navigator & {
        connection?: EventTarget;
      }
    ).connection;
    navConn?.addEventListener?.("change", this.handleOnlineResume);
  }

  private unbindResumeListeners(): void {
    if (!this.resumeHooksBound || typeof window === "undefined") return;
    this.resumeHooksBound = false;
    window.removeEventListener("online", this.handleOnlineResume);
    window.removeEventListener("offline", this.handleNetworkOffline);
    document.removeEventListener("visibilitychange", this.handleVisibilityResume);
    const navConn = (
      navigator as Navigator & {
        connection?: EventTarget;
      }
    ).connection;
    navConn?.removeEventListener?.("change", this.handleOnlineResume);
  }

  private startKeepAliveLoop(): void {
    if (this.keepAliveTicker !== null) {
      this.keepAliveTicker.stop();
      this.keepAliveTicker = null;
    }
    this.lastKeepAliveTickAt = Date.now();
    // Web Worker интервал защищает keep-alive WebSocket-релеев от жёсткого фонового троттлинга WebView2 в трее
    this.keepAliveTicker = startBackgroundInterval(() => {
      if (!this.running) return;
      const now = Date.now();
      const tickGap =
        this.lastKeepAliveTickAt > 0
          ? now - this.lastKeepAliveTickAt
          : RELAY_KEEPALIVE_INTERVAL_MS;
      this.lastKeepAliveTickAt = now;

      if (this.isBrowserOffline()) {
        return;
      }

      // Если ОС/браузер всё-таки заморозили поток (например, сон ПК / системный троттлинг > 35 сек),
      // НИКОГДА не обрываем все 6 релеев мгновенно по старой метке lastActivityAt — сначала шлём
      // свежий ping-зонд и даём сокетам честные 12 сек на ответ.
      const timerWasThrottled = tickGap > RELAY_KEEPALIVE_INTERVAL_MS * 1.75;

      for (const managed of this.relays.values()) {
        if (managed.status === "connected" && managed.ws) {
          if (managed.ws.readyState !== WebSocket.OPEN) {
            this.forceReconnectRelay(managed);
            continue;
          }
          if (
            !timerWasThrottled &&
            managed.pendingPingSince > 0 &&
            now - managed.pendingPingSince > RELAY_PING_PROBE_TIMEOUT_MS &&
            managed.lastActivityAt > 0 &&
            now - managed.lastActivityAt > RELAY_ZOMBIE_TIMEOUT_MS
          ) {
            this.forceReconnectRelay(managed);
            continue;
          }
          try {
            managed.lastPingSentAt = now;
            if (timerWasThrottled || managed.pendingPingSince === 0) {
              managed.pendingPingSince = now;
            }
            managed.ws.send(
              JSON.stringify([
                "REQ",
                PING_SUB_ID,
                {
                  kinds: [SPARTA_EVENT_KIND],
                  ids: [
                    "0000000000000000000000000000000000000000000000000000000000000000",
                  ],
                  limit: 1,
                },
              ])
            );
          } catch {
            this.forceReconnectRelay(managed);
          }
        }
      }
    }, RELAY_KEEPALIVE_INTERVAL_MS);
  }

  private forceReconnectRelay(managed: ManagedRelaySocket): void {
    if (managed.reconnectTimer !== null) {
      window.clearTimeout(managed.reconnectTimer);
      managed.reconnectTimer = null;
    }
    if (managed.ws) {
      const oldWs = managed.ws;
      managed.ws = null;
      oldWs.onopen = null;
      oldWs.onmessage = null;
      oldWs.onerror = null;
      oldWs.onclose = null;
      try {
        oldWs.close(1000, "Reconnect");
      } catch {
        // Игнорируем
      }
    }
    managed.status = "disconnected";
    managed.reconnectAttempts = 0;
    if (this.running) {
      this.connectRelay(managed);
    }
  }

  public reconnectDisconnectedRelaysImmediately(): void {
    if (!this.running || this.isBrowserOffline()) return;
    let reconnectedAny = false;
    let openRelaysCount = 0;
    for (const managed of this.relays.values()) {
      const ws = managed.ws;
      const isBroken =
        managed.status === "disconnected" ||
        !ws ||
        ws.readyState === WebSocket.CLOSED ||
        ws.readyState === WebSocket.CLOSING;
      if (isBroken) {
        reconnectedAny = true;
        this.forceReconnectRelay(managed);
      } else if (ws.readyState === WebSocket.OPEN) {
        openRelaysCount += 1;
        // Быстрая проверка «живости» и принудительное восстановление подписок после сна/сети
        try {
          const pingNow = Date.now();
          managed.lastPingSentAt = pingNow;
          if (managed.pendingPingSince === 0) {
            managed.pendingPingSince = pingNow;
          }
          ws.send(
            JSON.stringify([
              "REQ",
              PING_SUB_ID,
              {
                kinds: [SPARTA_EVENT_KIND],
                ids: [
                  "0000000000000000000000000000000000000000000000000000000000000000",
                ],
                limit: 1,
              },
            ])
          );
          this.subscribeOwnInbox(ws);
          this.subscribeFriendStatuses(ws);
          this.subscribeSelfHistorySync(ws);
          this.subscribeAppUpdatePush(ws);
        } catch {
          reconnectedAny = true;
          this.forceReconnectRelay(managed);
        }
      }
    }
    const now = Date.now();
    if (
      openRelaysCount > 0 &&
      now - this.lastResumeProbeAt >= RESUME_PROBE_COOLDOWN_MS
    ) {
      this.lastResumeProbeAt = now;
      if (this.selfStatus !== "offline") {
        this.broadcastPresencePing();
      }
      this.probeAllFriends();
    }
    if (reconnectedAny) {
      blackBox.addBreadcrumb("nostr: instant reconnect");
    }
  }

  public updateProfile(
    profile: UserProfile,
    status: PresenceStatus,
    roomId: string | null,
    publishMetadata = true
  ): void {
    this.profile = profile;
    this.secretKey = hexToBytes(profile.nostrSecretKeyHex);
    this.selfInboxHash = inboxTagHash(profile.userId);
    this.selfStatusHash = statusTagHash(profile.userId);
    this.selfStatus = status;
    this.selfRoomId = roomId;
    if (publishMetadata) {
      this.skipInitialProfilePublish = false;
      this.publishProfileMetadata();
    }
    this.publishOwnStatus(status, roomId);
  }

  public setSelfPresence(status: PresenceStatus, roomId: string | null): void {
    this.selfStatus = status;
    this.selfRoomId = roomId;
    this.publishOwnStatus(status, roomId);
  }

  public setCurrentGame(game: string | null): void {
    const cleaned = game?.trim() ? game.trim().slice(0, 64) : null;
    if (this.selfCurrentGame === cleaned) return;
    this.selfCurrentGame = cleaned;
    if (this.running && this.selfStatus !== "offline") {
      this.publishOwnStatus(this.selfStatus, this.selfRoomId);
    }
  }

  public rememberPeerPubkey(userId: string, pubkey?: string): void {
    if (!pubkey || pubkey.length !== 64) return;
    const norm = normalizeId(userId);
    const prev = this.knownPubkeys.get(norm);
    this.knownPubkeys.set(norm, pubkey);
    if (prev !== pubkey) {
      for (const managed of this.relays.values()) {
        if (managed.ws && managed.ws.readyState === WebSocket.OPEN) {
          this.subscribeFriendProfiles(managed.ws);
        }
      }
    }
  }

  public getPeerPubkey(userId: string): string | undefined {
    return this.knownPubkeys.get(normalizeId(userId));
  }

  public syncFriends(
    friends: Array<{ userId: string; nostrPubkey?: string }>,
    probeNew = true
  ): void {
    const prevSet = new Set(this.friendIds.keys());
    this.friendIds.clear();
    this.friendHashToId.clear();

    const newlyAdded: string[] = [];

    for (const f of friends) {
      const norm = normalizeId(f.userId);
      this.friendIds.set(norm, f.userId);
      this.friendHashToId.set(statusTagHash(f.userId), f.userId);
      if (f.nostrPubkey && f.nostrPubkey.length === 64) {
        this.knownPubkeys.set(norm, f.nostrPubkey);
      }
      if (!prevSet.has(norm)) {
        newlyAdded.push(f.userId);
      }
    }

    // Обновляем подписку на статусы и профили (kind: 0) друзей на всех активных релеях
    for (const managed of this.relays.values()) {
      if (managed.ws && managed.ws.readyState === WebSocket.OPEN) {
        this.subscribeFriendStatuses(managed.ws);
        this.subscribeFriendProfiles(managed.ws);
      }
    }

    if (probeNew && newlyAdded.length > 0) {
      for (const targetId of newlyAdded) {
        this.probeFriend(targetId);
      }
    }
  }

  private getSafeInlineAvatarUrl(): string | undefined {
    const raw = this.profile?.avatarUrl;
    if (!isValidAvatarUrl(raw)) return undefined;
    return raw.length <= MAX_INLINE_AVATAR_LEN ? raw : undefined;
  }

  private getSafeKind0AvatarUrl(): string {
    const raw = this.profile?.avatarUrl;
    if (!isValidAvatarUrl(raw)) return "";
    return raw.length <= MAX_KIND0_AVATAR_LEN ? raw : "";
  }

  /**
   * Мгновенно рассылает обновлённый аватар / никнейм всем участникам активного звонка
   * и известным друзьям, чтобы новая GIF-аватарка или удаление отображались без перезапуска.
   */
  public broadcastProfileUpdate(
    profile: UserProfile,
    roomId: string | null,
    extraTargetIds: string[] = []
  ): void {
    if (!this.running) return;
    const targets = new Map<string, string>();
    for (const [norm, displayId] of this.friendIds.entries()) {
      targets.set(norm, displayId);
    }
    for (const id of extraTargetIds) {
      const norm = normalizeId(id);
      if (norm && norm !== normalizeId(profile.userId)) {
        targets.set(norm, id);
      }
    }

    const avatarUrl = this.getSafeInlineAvatarUrl() ?? null;
    for (const targetId of targets.values()) {
      this.sendDirect(targetId, {
        type: "profile_update",
        roomId,
        nickname: profile.nickname,
        avatarColor: profile.avatarColor,
        avatarUrl,
        about: profile.about ?? "",
      });
    }
  }

  public probeFriend(targetId: string): void {
    if (!this.profile) return;
    this.sendDirect(targetId, {
      type: "presence_probe",
      from: {
        userId: this.profile.userId,
        nickname: this.profile.nickname,
        avatarColor: this.profile.avatarColor,
        avatarUrl: this.getSafeInlineAvatarUrl(),
        about: this.profile.about,
        currentGame:
          this.selfStatus === "offline" ? null : this.selfCurrentGame,
        nostrPubkey: this.profile.nostrPubkey,
      },
      status: this.selfStatus,
      roomId: this.selfStatus === "offline" ? null : this.selfRoomId,
      currentGame: this.selfStatus === "offline" ? null : this.selfCurrentGame,
    });
  }

  public probeAllFriends(): void {
    for (const userId of this.friendIds.values()) {
      this.probeFriend(userId);
    }
  }

  /**
   * Отправляет зашифрованный NIP-44 сигнал конкретному пользователю по его ID (Ник#1234).
   */
  public sendDirect(
    targetId: string,
    body: DirectSignalBody,
    explicitPubkey?: string,
    targetDeviceId?: string
  ): boolean {
    if (!this.profile || !this.secretKey || !this.running) return false;

    const normTarget = normalizeId(targetId);
    if (normTarget === normalizeId(this.profile.userId)) return false;

    const targetPubkey = explicitPubkey ?? this.knownPubkeys.get(normTarget);
    if (targetPubkey && targetPubkey === this.profile.nostrPubkey) return false;

    const envelope: DirectSignalEnvelope = {
      v: 2,
      fromId: this.profile.userId,
      toId: targetId,
      fromDeviceId: CURRENT_DEVICE_ID,
      ...(targetDeviceId ? { toDeviceId: targetDeviceId } : {}),
      ts: Date.now(),
      body,
    };

    const plaintext = JSON.stringify(envelope);
    let ciphertext: string;
    let encMode: "nip44" | "id";

    if (targetPubkey && targetPubkey.length === 64) {
      const convKey =
        this.getCachedConversationKey(targetPubkey) ??
        nip44.getConversationKey(this.secretKey, targetPubkey);
      ciphertext = nip44.encrypt(plaintext, convKey);
      encMode = "nip44";
    } else {
      const key = bootstrapEncryptionKey(targetId);
      ciphertext = nip44.encrypt(plaintext, key);
      encMode = "id";
    }

    const tags: string[][] = [
      ["p", inboxTagHash(targetId)],
      ["enc", encMode],
    ];
    if (body.type === "call_invite") {
      tags.push(["t", "andromeda-call"]);
      tags.push(["room", body.roomId]);
    } else if (body.type === "call_cancel") {
      tags.push(["t", "andromeda-call-end"]);
      tags.push(["room", body.roomId]);
    } else if (body.type === "chat_notify") {
      tags.push(["t", "andromeda-msg"]);
    }

    const event = finalizeEvent(
      {
        kind: SPARTA_EVENT_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags,
        content: ciphertext,
      },
      this.secretKey
    );

    return this.broadcastEvent(event);
  }

  /**
   * Батчинг ICE-кандидатов (140 мс окно): вместо 20 событий на пир уходит 1–2,
   * полностью исключая rate-limit на публичных Nostr-релеях.
   */
  public queueIceCandidate(
    scope: SignalScope,
    roomId: string | undefined,
    targetId: string,
    candidate: RTCIceCandidatePayload,
    targetDeviceId?: string
  ): void {
    const key = `${scope}:${roomId ?? ""}:${normalizeId(targetId)}:${targetDeviceId ?? ""}`;
    let bucket = this.iceBatches.get(key);
    if (!bucket) {
      bucket = {
        scope,
        roomId,
        targetId,
        targetDeviceId,
        candidates: [],
        timer: null,
      };
      this.iceBatches.set(key, bucket);
    } else if (targetDeviceId) {
      bucket.targetDeviceId = targetDeviceId;
    }

    bucket.candidates.push(candidate);

    if (bucket.candidates.length >= ICE_BATCH_MAX_SIZE) {
      this.flushIceBucket(key);
      return;
    }

    if (bucket.timer === null) {
      bucket.timer = window.setTimeout(() => {
        this.flushIceBucket(key);
      }, ICE_BATCH_DELAY_MS);
    }
  }

  /**
   * Немедленно отправляет накопленные ICE-кандидаты (вызывается при event.candidate === null,
   * чтобы поздние TURN relay-кандидаты уходили без задержки батчинга).
   */
  public flushIceCandidates(
    scope: SignalScope,
    roomId: string | undefined,
    targetId: string,
    targetDeviceId?: string
  ): void {
    const key = `${scope}:${roomId ?? ""}:${normalizeId(targetId)}:${targetDeviceId ?? ""}`;
    this.flushIceBucket(key);
  }

  /**
   * Очищает незавершенные батчи ICE-кандидатов при выходе из звонка,
   * чтобы кандидаты от старого соединения не утекли при перезвоне.
   */
  public clearIceBuckets(roomId?: string): void {
    for (const [key, bucket] of Array.from(this.iceBatches.entries())) {
      if (roomId && bucket.roomId !== roomId) continue;
      if (bucket.timer !== null) {
        window.clearTimeout(bucket.timer);
      }
      this.iceBatches.delete(key);
    }
  }

  /**
   * Публикует метаданные профиля Nostr (kind: 0) с полем picture (URL аватара/GIF или data-URL),
   * а также ID и цветом профиля для полного восстановления при входе по ключу nsec.
   */
  public publishProfileMetadata(): void {
    if (!this.profile || !this.secretKey || !this.running) return;
    const picture = this.getSafeKind0AvatarUrl();
    const customAbout = this.profile.about?.trim() ?? "";
    const content = JSON.stringify({
      name: this.profile.nickname,
      display_name: this.profile.nickname,
      picture,
      about: customAbout || "Andromeda P2P Messenger",
      andromeda_id: this.profile.userId,
      andromeda_color: this.profile.avatarColor,
    });

    const event = finalizeEvent(
      {
        kind: PROFILE_EVENT_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [],
        content,
      },
      this.secretKey
    );

    this.broadcastEvent(event);
  }

  /**
   * Публикует список контактов (NIP-02 kind: 3) для восстановления друзей при входе по nsec.
   */
  public publishContactsList(
    friends: Array<{
      userId: string;
      nickname: string;
      avatarColor: string;
      nostrPubkey?: string;
    }>
  ): void {
    if (!this.profile || !this.secretKey || !this.running) return;

    const tags: string[][] = [];
    for (const f of friends) {
      if (f.nostrPubkey && f.nostrPubkey.length === 64) {
        tags.push(["p", f.nostrPubkey, "", f.userId]);
      }
    }

    const backupPayload = {
      v: 1,
      friends: friends.map((f) => ({
        userId: f.userId,
        nickname: f.nickname,
        avatarColor: f.avatarColor,
        nostrPubkey: f.nostrPubkey,
      })),
    };

    const event = finalizeEvent(
      {
        kind: CONTACTS_EVENT_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags,
        content: JSON.stringify(backupPayload),
      },
      this.secretKey
    );

    this.broadcastEvent(event);

    // Дополнительно публикуем NIP-51 kind: 30000 (Follow Set) для синхронизации между ПК и телефоном
    const setEvent = finalizeEvent(
      {
        kind: CONTACTS_SET_EVENT_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [["d", CONTACTS_SET_D_TAG], ...tags],
        content: JSON.stringify(backupPayload),
      },
      this.secretKey
    );

    this.broadcastEvent(setEvent);
  }

  /**
   * Синхронизирует состояние звонка между несколькими устройствами одного аккаунта npub
   * (например, ПК + телефон), чтобы при ответе на первом второе мгновенно остановило звонок.
   */
  public publishSelfDeviceSync(
    action: SelfDeviceSyncAction,
    roomId: string
  ): boolean {
    if (!this.profile || !this.secretKey || !this.running || !this.selfInboxHash) {
      return false;
    }

    const payload: SelfDeviceSyncPayload = {
      kind: "self_device_sync",
      deviceId: CURRENT_DEVICE_ID,
      action,
      roomId,
      ts: Date.now(),
    };

    const convKey =
      this.getCachedConversationKey(this.profile.nostrPubkey) ??
      nip44.getConversationKey(this.secretKey, this.profile.nostrPubkey);
    const ciphertext = nip44.encrypt(JSON.stringify(payload), convKey);

    const tags: string[][] = [
      ["p", this.selfInboxHash],
      ["enc", "self_sync"],
      ["room", roomId],
    ];
    if (action === "call_answered" || action === "call_declined") {
      tags.push(["t", "andromeda-call-end"]);
    }

    const event = finalizeEvent(
      {
        kind: SPARTA_EVENT_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags,
        content: ciphertext,
      },
      this.secretKey
    );

    return this.broadcastEvent(event);
  }

  /**
   * Публикует зашифрованную NIP-44 запись истории сообщений или журнала звонков
   * (постоянный NIP-01 kind: 4444) для автоматической кросс-девайсной синхронизации ПК ↔ Android.
   */
  public publishHistorySyncRecord(payload: HistorySyncPayload): string | null {
    if (!this.profile || !this.secretKey || !this.running) {
      return null;
    }

    try {
      const convKey =
        this.getCachedConversationKey(this.profile.nostrPubkey) ??
        nip44.getConversationKey(this.secretKey, this.profile.nostrPubkey);
      const ciphertext = nip44.encrypt(JSON.stringify(payload), convKey);
      const createdAtSec = Math.floor(Date.now() / 1000);

      const event = finalizeEvent(
        {
          kind: HISTORY_SYNC_EVENT_KIND,
          created_at: createdAtSec,
          tags: [
            ["p", this.profile.nostrPubkey],
            ["t", HISTORY_SYNC_TAG],
          ],
          content: ciphertext,
        },
        this.secretKey
      );

      this.rememberSeenEventId(event.id);
      if (createdAtSec > this.historySyncSinceSec) {
        this.historySyncSinceSec = createdAtSec;
      }
      this.broadcastEvent(event);
      return event.id;
    } catch (err) {
      console.warn("[Nostr] Failed to publish history sync record:", err);
      return null;
    }
  }

  public requestHistorySyncNow(): void {
    if (!this.running) return;
    for (const managed of this.relays.values()) {
      if (managed.ws && managed.ws.readyState === WebSocket.OPEN) {
        this.subscribeSelfHistorySync(managed.ws);
      }
    }
  }

  public publishOwnStatus(
    status: PresenceStatus,
    roomId: string | null = this.selfRoomId,
    kind: "status_beacon" | "presence_ping" = "status_beacon"
  ): void {
    if (!this.profile || !this.secretKey || !this.running) return;

    const inlineAvatar = this.getSafeInlineAvatarUrl();
    const payload: StatusBeaconPayload = {
      kind,
      userId: this.profile.userId,
      nickname: this.profile.nickname,
      avatarColor: this.profile.avatarColor,
      avatarUrl: inlineAvatar,
      avatarCleared: !this.profile.avatarUrl,
      about: this.profile.about,
      currentGame: status === "offline" ? null : this.selfCurrentGame,
      status,
      roomId: status === "offline" ? null : roomId,
      ts: Date.now(),
    };

    const key = statusEncryptionKey(this.profile.userId);
    const ciphertext = nip44.encrypt(JSON.stringify(payload), key);

    const event = finalizeEvent(
      {
        kind: SPARTA_EVENT_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ["p", this.selfStatusHash],
          ["enc", "status"],
        ],
        content: ciphertext,
      },
      this.secretKey
    );

    this.broadcastEvent(event);
  }

  /**
   * Отправляет лёгкий широковещательный запрос `presence_ping` на канал статусов:
   * все онлайн-друзья, подписанные на наш statusHash, мгновенно обновляют наш статус
   * и без задержки таймера отвечают `presence_pong`.
   */
  public broadcastPresencePing(): void {
    if (!this.profile || !this.secretKey || !this.running) return;
    this.publishOwnStatus(this.selfStatus, this.selfRoomId, "presence_ping");
  }

  /**
   * Мгновенно оповещает подключённые клиенты по постоянным WebSocket-релеям
   * о подтверждённом выходе новой версии (`app:update_available`), отправляя не более
   * одного анонса на версию за сессию. Получатели всегда перепроверяют релиз на GitHub.
   */
  public publishAppUpdateAvailable(
    version: string,
    notes?: string | null
  ): boolean {
    if (!this.profile || !this.secretKey || !this.running) return false;
    const cleanVersion = version.trim().replace(/^v/i, "");
    if (!/^\d+\.\d+\.\d+/.test(cleanVersion)) return false;
    if (this.announcedUpdateVersions.has(cleanVersion)) return false;
    this.announcedUpdateVersions.add(cleanVersion);

    const payload: AppUpdatePushPayload = {
      event: APP_UPDATE_EVENT_NAME,
      version: cleanVersion,
      tag: `v${cleanVersion}`,
      ...(notes && notes.trim() ? { notes: notes.trim().slice(0, 1200) } : {}),
      pubDate: new Date().toISOString(),
    };

    const event = finalizeEvent(
      {
        kind: SPARTA_EVENT_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ["t", APP_UPDATE_TAG],
          ["event", APP_UPDATE_EVENT_NAME],
          ["v", cleanVersion],
        ],
        content: JSON.stringify(payload),
      },
      this.secretKey
    );

    this.rememberSeenEventId(event.id);
    return this.broadcastEvent(event);
  }

  public announceOfflineGracefully(): void {
    if (!this.running) return;
    this.publishOwnStatus("offline", null);
  }

  public stop(): void {
    this.running = false;
    this.unbindResumeListeners();
    if (this.keepAliveTicker !== null) {
      this.keepAliveTicker.stop();
      this.keepAliveTicker = null;
    }
    if (this.beaconTicker !== null) {
      this.beaconTicker.stop();
      this.beaconTicker = null;
    }
    this.lastKeepAliveTickAt = 0;
    for (const timer of this.startupTimers) {
      window.clearTimeout(timer);
    }
    this.startupTimers.clear();

    for (const bucket of this.iceBatches.values()) {
      if (bucket.timer !== null) {
        window.clearTimeout(bucket.timer);
      }
    }
    this.iceBatches.clear();

    for (const managed of this.relays.values()) {
      if (managed.reconnectTimer !== null) {
        window.clearTimeout(managed.reconnectTimer);
        managed.reconnectTimer = null;
      }
      if (managed.ws) {
        managed.ws.onopen = null;
        managed.ws.onmessage = null;
        managed.ws.onerror = null;
        managed.ws.onclose = null;
        try {
          managed.ws.close(1000, "Sparta stop");
        } catch {
          // Игнорируем
        }
        managed.ws = null;
      }
      managed.status = "disconnected";
    }
    this.relays.clear();
    this.seenEventIds.clear();
    this.conversationKeyCache.clear();
    this.historyDecryptQueue.length = 0;
    if (this.historyDecryptTimer !== null) {
      window.clearTimeout(this.historyDecryptTimer);
      this.historyDecryptTimer = null;
    }
    this.emitHealth();
  }

  private flushIceBucket(key: string): void {
    const bucket = this.iceBatches.get(key);
    if (!bucket) return;
    if (bucket.timer !== null) {
      window.clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    this.iceBatches.delete(key);

    if (bucket.candidates.length === 0) return;

    this.sendDirect(
      bucket.targetId,
      {
        type: "rtc_ice_batch",
        scope: bucket.scope,
        roomId: bucket.roomId,
        candidates: bucket.candidates,
      },
      undefined,
      bucket.targetDeviceId
    );
  }

  private connectRelay(managed: ManagedRelaySocket): void {
    if (!this.running) return;
    if (this.isBrowserOffline()) {
      managed.status = "disconnected";
      this.emitHealth();
      return;
    }

    const startedAt = performance.now();
    managed.status = "connecting";
    this.emitHealth();

    let ws: WebSocket;
    try {
      ws = new WebSocket(managed.url);
    } catch (err) {
      blackBox.logUiActionError("nostr_ws_construct", err, { relay: managed.url });
      managed.status = "disconnected";
      this.scheduleRelayReconnect(managed);
      return;
    }

    managed.ws = ws;

    ws.onopen = () => {
      if (!this.running || managed.ws !== ws) return;
      const wasFirstConnected = this.getConnectedCount() === 0;
      managed.status = "connected";
      managed.latencyMs = Math.round(performance.now() - startedAt);
      managed.reconnectAttempts = 0;
      managed.connectedAt = Date.now();
      managed.lastActivityAt = managed.connectedAt;
      managed.lastPingSentAt = 0;
      managed.pendingPingSince = 0;

      this.subscribeOwnInbox(ws);
      this.subscribeFriendStatuses(ws);
      this.subscribeFriendProfiles(ws);
      this.subscribeSelfRestore(ws);
      this.subscribeSelfHistorySync(ws);
      this.subscribeAppUpdatePush(ws);
      this.emitHealth();

      // Моментально при подключении ПЕРВОГО же релея (без ожидания остальных 5 и без 250 мс таймера)
      // шлём широковещательный presence_ping + прямой опрос друзей, чтобы статусы обновились мгновенно
      if (wasFirstConnected) {
        this.broadcastPresencePing();
        this.probeAllFriends();

        const t1 = window.setTimeout(() => {
          this.startupTimers.delete(t1);
          if (!this.running) return;
          if (!this.skipInitialProfilePublish) {
            this.publishProfileMetadata();
          }
        }, 250);
        this.startupTimers.add(t1);
        // Повторный опрос через 1.8 сек, когда подключатся остальные резервные релеи
        const t2 = window.setTimeout(() => {
          this.startupTimers.delete(t2);
          if (!this.running) return;
          this.broadcastPresencePing();
          this.probeAllFriends();
        }, 1_800);
        this.startupTimers.add(t2);
      } else {
        this.publishOwnStatus(this.selfStatus, this.selfRoomId);
      }
    };

    ws.onmessage = (event) => {
      if (!this.running || managed.ws !== ws) return;
      if (typeof event.data !== "string") return;
      managed.lastActivityAt = Date.now();
      managed.pendingPingSince = 0;
      this.handleRelayMessage(event.data, managed);
    };

    ws.onerror = () => {
      // Переподключение выполняется в onclose
    };

    ws.onclose = () => {
      if (managed.ws !== ws) return;
      const wasConnected = managed.status === "connected";
      managed.ws = null;
      managed.status = "disconnected";
      managed.latencyMs = null;
      this.emitHealth();

      if (wasConnected && this.running) {
        blackBox.logEvent(
          "NOSTR_RELAY_DISCONNECTED",
          {
            relay: managed.url,
            remainingConnected: this.getConnectedCount(),
            browserOffline: this.isBrowserOffline(),
          },
          this.getConnectedCount() === 0 && !this.isBrowserOffline()
        );
      }

      if (this.running && !this.isBrowserOffline()) {
        this.scheduleRelayReconnect(managed);
      }
    };
  }

  private scheduleRelayReconnect(managed: ManagedRelaySocket): void {
    if (managed.reconnectTimer !== null) {
      window.clearTimeout(managed.reconnectTimer);
      managed.reconnectTimer = null;
    }
    if (this.isBrowserOffline()) {
      return;
    }
    const baseDelay =
      managed.reconnectAttempts === 0
        ? 350 + Math.random() * 500
        : Math.min(
            1_500 * Math.pow(1.7, managed.reconnectAttempts),
            20_000
          ) +
          Math.random() * 600;
    managed.reconnectAttempts += 1;

    managed.reconnectTimer = window.setTimeout(() => {
      managed.reconnectTimer = null;
      if (this.running && !this.isBrowserOffline()) {
        this.connectRelay(managed);
      }
    }, Math.round(baseDelay));
  }

  private subscribeOwnInbox(ws: WebSocket): void {
    if (!this.selfInboxHash || ws.readyState !== WebSocket.OPEN) return;
    const since = Math.floor(Date.now() / 1000) - 120;
    try {
      ws.send(
        JSON.stringify([
          "REQ",
          INBOX_SUB_ID,
          {
            kinds: [SPARTA_EVENT_KIND],
            "#p": [this.selfInboxHash],
            since,
          },
        ])
      );
    } catch (err) {
      console.warn("[Nostr] Failed to subscribe own inbox:", err);
    }
  }

  private subscribeFriendStatuses(ws: WebSocket): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const hashes = Array.from(this.friendHashToId.keys());
    if (hashes.length === 0) {
      try {
        ws.send(JSON.stringify(["CLOSE", STATUS_SUB_ID]));
      } catch (err) {
        console.warn("[Nostr] Failed to close status subscription:", err);
      }
      return;
    }

    // Запрашиваем свежие presence-события за последние 120 секунд для мгновенного отображения онлайн-друзей
    const since = Math.floor(Date.now() / 1000) - 120;
    try {
      ws.send(
        JSON.stringify([
          "REQ",
          STATUS_SUB_ID,
          {
            kinds: [SPARTA_EVENT_KIND],
            "#p": hashes,
            since,
          },
        ])
      );
    } catch (err) {
      console.warn("[Nostr] Failed to subscribe friend statuses:", err);
    }
  }

  private subscribeFriendProfiles(ws: WebSocket): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const authors = Array.from(new Set(this.knownPubkeys.values())).filter(
      (pk) => pk.length === 64
    );
    if (authors.length === 0) return;

    try {
      ws.send(
        JSON.stringify([
          "REQ",
          PROFILE_SUB_ID,
          {
            kinds: [PROFILE_EVENT_KIND],
            authors,
          },
        ])
      );
    } catch (err) {
      console.warn("[Nostr] Failed to subscribe friend profiles:", err);
    }
  }

  private subscribeSelfRestore(ws: WebSocket): void {
    if (!this.profile?.nostrPubkey || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(
        JSON.stringify([
          "REQ",
          SELF_RESTORE_SUB_ID,
          {
            kinds: [
              PROFILE_EVENT_KIND,
              CONTACTS_EVENT_KIND,
              CONTACTS_SET_EVENT_KIND,
            ],
            authors: [this.profile.nostrPubkey],
            limit: 8,
          },
        ])
      );
    } catch (err) {
      console.warn("[Nostr] Failed to subscribe self restore:", err);
    }
  }

  private subscribeSelfHistorySync(ws: WebSocket): void {
    if (!this.profile?.nostrPubkey || ws.readyState !== WebSocket.OPEN) return;
    const nowSec = Math.floor(Date.now() / 1000);
    // При наличии локальной отметки запрашиваем дельту с запасом 60 сек на рассинхрон часов
    const since =
      this.historySyncSinceSec > 0
        ? Math.max(0, this.historySyncSinceSec - 60)
        : Math.max(0, nowSec - HISTORY_INITIAL_LOOKBACK_SEC);

    try {
      ws.send(
        JSON.stringify([
          "REQ",
          HISTORY_SYNC_SUB_ID,
          {
            kinds: [HISTORY_SYNC_EVENT_KIND],
            authors: [this.profile.nostrPubkey],
            "#t": [HISTORY_SYNC_TAG],
            since,
            limit: 250,
          },
        ])
      );
    } catch (err) {
      console.warn("[Nostr] Failed to subscribe history sync:", err);
    }
  }

  private subscribeAppUpdatePush(ws: WebSocket): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const since = Math.floor(Date.now() / 1000) - 180;
    try {
      ws.send(
        JSON.stringify([
          "REQ",
          APP_UPDATE_SUB_ID,
          {
            kinds: [SPARTA_EVENT_KIND],
            "#t": [APP_UPDATE_TAG],
            since,
          },
        ])
      );
    } catch (err) {
      console.warn("[Nostr] Failed to subscribe app update push:", err);
    }
  }

  private broadcastEvent(event: NostrEvent): boolean {
    const serialized = JSON.stringify(["EVENT", event]);
    let sentCount = 0;

    for (const managed of this.relays.values()) {
      if (managed.ws && managed.ws.readyState === WebSocket.OPEN) {
        try {
          managed.ws.send(serialized);
          sentCount += 1;
        } catch (err) {
          console.warn(`[Nostr] Send error on ${managed.url}:`, err);
        }
      }
    }

    return sentCount > 0;
  }

  private handleRelayMessage(raw: string, managed?: ManagedRelaySocket): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }

    if (!Array.isArray(parsed) || parsed.length < 2) {
      return;
    }

    // Ответ keep-alive ping: обновляем пинг релея и закрываем пустую подписку
    if (parsed[0] === "EOSE" && parsed[1] === PING_SUB_ID && managed) {
      if (managed.lastPingSentAt > 0) {
        const rtt = Math.max(1, Date.now() - managed.lastPingSentAt);
        if (rtt < 15_000) {
          managed.latencyMs = rtt;
        }
        managed.lastPingSentAt = 0;
      }
      if (managed.ws && managed.ws.readyState === WebSocket.OPEN) {
        try {
          managed.ws.send(JSON.stringify(["CLOSE", PING_SUB_ID]));
        } catch {
          // Игнорируем
        }
      }
      return;
    }

    if (parsed[0] !== "EVENT" || parsed.length < 3) {
      return;
    }

    const subId = parsed[1];
    const event = parsed[2] as NostrEvent;
    if (!event || typeof event.id !== "string") {
      return;
    }

    if (!this.profile || !this.secretKey) return;

    if (this.seenEventIds.has(event.id)) return;
    this.rememberSeenEventId(event.id);

    // Собственные события:
    // - kind: 0 и kind: 3 / 30000 используем для восстановления профиля/аватара/друзей
    // - kind: 24242 с enc=self_sync используем только для меж-устройственной синхронизации звонков
    // - ВСЕ остальные эхо-сигналы (WebRTC Offer/Answer/ICE, статусы) от собственного pubkey строго игнорируем
    if (event.pubkey === this.profile.nostrPubkey) {
      if (event.kind === PROFILE_EVENT_KIND) {
        if (!verifyEvent(event)) return;
        this.handleIncomingProfileMetadata(event, true);
      } else if (
        event.kind === CONTACTS_EVENT_KIND ||
        event.kind === CONTACTS_SET_EVENT_KIND
      ) {
        if (event.kind === CONTACTS_SET_EVENT_KIND) {
          const dTag = event.tags.find((t) => t[0] === "d")?.[1];
          if (dTag && dTag !== CONTACTS_SET_D_TAG) return;
        }
        if (!verifyEvent(event)) return;
        this.handleIncomingSelfContacts(event);
      } else if (event.kind === HISTORY_SYNC_EVENT_KIND) {
        const hasTag = event.tags.some(
          (t) => t[0] === "t" && t[1] === HISTORY_SYNC_TAG
        );
        if (hasTag) {
          this.enqueueHistorySyncDecrypt(event);
        }
      } else if (event.kind === SPARTA_EVENT_KIND) {
        const encTag = event.tags.find((t) => t[0] === "enc")?.[1];
        if (encTag === "self_sync") {
          const nowSec = Math.floor(Date.now() / 1000);
          if (Math.abs(nowSec - event.created_at) <= EVENT_MAX_AGE_SEC) {
            if (verifyEvent(event)) {
              this.handleIncomingSelfDeviceSync(event);
            }
          }
        }
      }
      return;
    }

    // Обработка метаданных профиля друзей (NIP-01 kind: 0 -> picture / name)
    if (event.kind === PROFILE_EVENT_KIND) {
      if (!verifyEvent(event)) return;
      this.handleIncomingProfileMetadata(event, false);
      return;
    }

    if (event.kind !== SPARTA_EVENT_KIND) {
      return;
    }

    const hasAppUpdateTag = event.tags.some(
      (t) => t[0] === "t" && t[1] === APP_UPDATE_TAG
    );
    if (subId === APP_UPDATE_SUB_ID || hasAppUpdateTag) {
      const nowSec = Math.floor(Date.now() / 1000);
      if (Math.abs(nowSec - event.created_at) <= 300 && verifyEvent(event)) {
        this.handleIncomingAppUpdatePush(event);
      }
      return;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - event.created_at) > EVENT_MAX_AGE_SEC) {
      return;
    }

    if (!verifyEvent(event)) {
      return;
    }

    const encTag = event.tags.find((t) => t[0] === "enc")?.[1];

    if (subId === STATUS_SUB_ID || encTag === "status") {
      this.handleIncomingStatusEvent(event);
      return;
    }

    if (subId === INBOX_SUB_ID || encTag === "nip44" || encTag === "id") {
      this.handleIncomingDirectEvent(event, encTag === "nip44" ? "nip44" : "id");
    }
  }

  private handleIncomingAppUpdatePush(event: NostrEvent): void {
    let parsed: Partial<AppUpdatePushPayload>;
    try {
      parsed = JSON.parse(event.content) as Partial<AppUpdatePushPayload>;
    } catch {
      return;
    }

    if (parsed.event !== APP_UPDATE_EVENT_NAME) return;
    const rawVersion =
      typeof parsed.version === "string"
        ? parsed.version.trim().replace(/^v/i, "")
        : "";
    if (!/^\d+\.\d+\.\d+/.test(rawVersion)) return;

    const payload: AppUpdatePushPayload = {
      event: APP_UPDATE_EVENT_NAME,
      version: rawVersion,
      tag: typeof parsed.tag === "string" ? parsed.tag.trim() : `v${rawVersion}`,
      notes: typeof parsed.notes === "string" ? parsed.notes.trim() : undefined,
      pubDate:
        typeof parsed.pubDate === "string" ? parsed.pubDate.trim() : undefined,
    };

    for (const listener of this.appUpdateListeners) {
      listener(payload);
    }
  }

  private handleIncomingSelfDeviceSync(event: NostrEvent): void {
    if (!this.profile || !this.secretKey) return;

    let plaintext: string;
    try {
      const convKey =
        this.getCachedConversationKey(this.profile.nostrPubkey) ??
        nip44.getConversationKey(this.secretKey, this.profile.nostrPubkey);
      plaintext = nip44.decrypt(event.content, convKey);
    } catch {
      return;
    }

    let payload: SelfDeviceSyncPayload;
    try {
      payload = JSON.parse(plaintext) as SelfDeviceSyncPayload;
    } catch {
      return;
    }

    if (
      payload.kind !== "self_device_sync" ||
      typeof payload.deviceId !== "string" ||
      typeof payload.roomId !== "string"
    ) {
      return;
    }

    // Игнорируем собственное эхо от этого же устройства
    if (payload.deviceId === CURRENT_DEVICE_ID) {
      return;
    }

    for (const listener of this.selfDeviceSyncListeners) {
      listener(payload);
    }
  }

  private enqueueHistorySyncDecrypt(event: NostrEvent): void {
    this.historyDecryptQueue.push(event);
    if (this.historyDecryptTimer !== null) return;
    const drainBatch = () => {
      this.historyDecryptTimer = null;
      if (!this.running || !this.profile || !this.secretKey) {
        this.historyDecryptQueue.length = 0;
        return;
      }
      // Расшифровываем по 6 событий за тик с отдачей управления рендеру (0 UI_LAG фризов)
      const batch = this.historyDecryptQueue.splice(0, 6);
      for (const ev of batch) {
        if (verifyEvent(ev)) {
          this.handleIncomingHistorySync(ev);
        }
      }
      if (this.historyDecryptQueue.length > 0) {
        this.historyDecryptTimer = window.setTimeout(drainBatch, 8);
      }
    };
    this.historyDecryptTimer = window.setTimeout(drainBatch, 0);
  }

  private handleIncomingHistorySync(event: NostrEvent): void {
    if (!this.profile || !this.secretKey) return;

    let plaintext: string;
    try {
      const convKey =
        this.getCachedConversationKey(this.profile.nostrPubkey) ??
        nip44.getConversationKey(this.secretKey, this.profile.nostrPubkey);
      plaintext = nip44.decrypt(event.content, convKey);
    } catch {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(plaintext);
    } catch {
      return;
    }

    if (!isValidHistorySyncPayload(parsed)) {
      return;
    }

    if (event.created_at > this.historySyncSinceSec) {
      this.historySyncSinceSec = event.created_at;
    }

    const syncEvent: IncomingHistorySyncEvent = {
      eventId: event.id,
      createdAtSec: event.created_at,
      payload: parsed,
    };

    for (const listener of this.historySyncListeners) {
      listener(syncEvent);
    }
  }

  private handleIncomingDirectEvent(
    event: NostrEvent,
    encMode: "nip44" | "id"
  ): void {
    if (!this.profile || !this.secretKey) return;
    // Защита от эхо-сигналов собственного аккаунта
    if (event.pubkey === this.profile.nostrPubkey) return;

    let plaintext: string;
    try {
      const key =
        encMode === "nip44"
          ? (this.getCachedConversationKey(event.pubkey) ??
            nip44.getConversationKey(this.secretKey, event.pubkey))
          : bootstrapEncryptionKey(this.profile.userId);
      plaintext = nip44.decrypt(event.content, key);
    } catch {
      return;
    }

    let envelope: DirectSignalEnvelope;
    try {
      envelope = JSON.parse(plaintext) as DirectSignalEnvelope;
    } catch {
      return;
    }

    if (
      envelope.v !== 2 ||
      typeof envelope.fromId !== "string" ||
      typeof envelope.toId !== "string" ||
      normalizeId(envelope.toId) !== normalizeId(this.profile.userId)
    ) {
      return;
    }

    // Дополнительная защита от эхо (один и тот же ID или deviceId) и адресации на другое наше устройство
    if (normalizeId(envelope.fromId) === normalizeId(this.profile.userId)) {
      return;
    }
    if (envelope.fromDeviceId && envelope.fromDeviceId === CURRENT_DEVICE_ID) {
      return;
    }
    if (envelope.toDeviceId && envelope.toDeviceId !== CURRENT_DEVICE_ID) {
      return;
    }

    // Сохраняем реальный публичный ключ отправителя для последующего ECDH NIP-44
    this.knownPubkeys.set(normalizeId(envelope.fromId), event.pubkey);

    const verified: IncomingVerifiedSignal = {
      fromId: envelope.fromId,
      fromPubkey: event.pubkey,
      fromDeviceId: envelope.fromDeviceId,
      encryptedMode: encMode,
      body: envelope.body,
    };

    for (const listener of this.signalListeners) {
      listener(verified);
    }
  }

  private handleIncomingStatusEvent(event: NostrEvent): void {
    const pTag = event.tags.find((t) => t[0] === "p")?.[1];
    if (!pTag) return;

    const friendUserId = this.friendHashToId.get(pTag);
    if (!friendUserId) return;

    let plaintext: string;
    try {
      const key = statusEncryptionKey(friendUserId);
      plaintext = nip44.decrypt(event.content, key);
    } catch {
      return;
    }

    let payload: StatusBeaconPayload;
    try {
      payload = JSON.parse(plaintext) as StatusBeaconPayload;
    } catch {
      return;
    }

    if (
      (payload.kind !== "status_beacon" && payload.kind !== "presence_ping") ||
      normalizeId(payload.userId) !== normalizeId(friendUserId)
    ) {
      return;
    }

    this.knownPubkeys.set(normalizeId(payload.userId), event.pubkey);

    const beacon: IncomingStatusBeacon = {
      userId: payload.userId,
      pubkey: event.pubkey,
      nickname: payload.nickname,
      avatarColor: payload.avatarColor,
      avatarUrl: isValidAvatarUrl(payload.avatarUrl)
        ? payload.avatarUrl
        : undefined,
      avatarCleared: Boolean(payload.avatarCleared),
      about:
        typeof payload.about === "string"
          ? payload.about.slice(0, 180)
          : undefined,
      currentGame:
        payload.status === "offline"
          ? null
          : typeof payload.currentGame === "string" &&
              payload.currentGame.trim().length > 0
            ? payload.currentGame.trim().slice(0, 64)
            : null,
      status: payload.status,
      roomId: payload.roomId,
      ts: payload.ts,
      isPing: payload.kind === "presence_ping",
    };

    for (const listener of this.statusListeners) {
      listener(beacon);
    }
  }

  private handleIncomingProfileMetadata(
    event: NostrEvent,
    isSelf = false
  ): void {
    let parsed: {
      name?: unknown;
      display_name?: unknown;
      picture?: unknown;
      about?: unknown;
      andromeda_id?: unknown;
      andromeda_color?: unknown;
    };
    try {
      parsed = JSON.parse(event.content) as {
        name?: unknown;
        display_name?: unknown;
        picture?: unknown;
        about?: unknown;
        andromeda_id?: unknown;
        andromeda_color?: unknown;
      };
    } catch {
      return;
    }

    const pictureCleared =
      typeof parsed.picture === "string" && parsed.picture.trim() === "";
    const picture =
      typeof parsed.picture === "string" && isValidAvatarUrl(parsed.picture)
        ? parsed.picture
        : undefined;
    const name =
      typeof parsed.display_name === "string" && parsed.display_name.trim()
        ? parsed.display_name.trim()
        : typeof parsed.name === "string" && parsed.name.trim()
          ? parsed.name.trim()
          : undefined;
    const rawAbout =
      typeof parsed.about === "string" ? parsed.about.trim().slice(0, 180) : undefined;
    const about =
      rawAbout && rawAbout !== "Andromeda P2P Messenger" ? rawAbout : undefined;
    const andromedaId =
      typeof parsed.andromeda_id === "string" && parsed.andromeda_id.trim()
        ? parsed.andromeda_id.trim()
        : undefined;
    const avatarColor =
      typeof parsed.andromeda_color === "string" &&
      /^#[0-9a-f]{6}$/i.test(parsed.andromeda_color.trim())
        ? parsed.andromeda_color.trim()
        : undefined;

    if (
      !picture &&
      !pictureCleared &&
      !name &&
      !andromedaId &&
      about === undefined
    ) {
      return;
    }

    const meta: IncomingProfileMetadata = {
      pubkey: event.pubkey,
      name,
      picture,
      pictureCleared,
      about,
      andromedaId,
      avatarColor,
      updatedAt: event.created_at * 1_000,
    };

    const listeners = isSelf
      ? this.selfProfileRestoreListeners
      : this.profileListeners;
    for (const listener of listeners) {
      listener(meta);
    }
  }

  private handleIncomingSelfContacts(event: NostrEvent): void {
    const restoredMap = new Map<string, RestoredContactEntry>();

    // 1. Читаем JSON-бэкап друзей из content (если был сохранён Andromeda)
    if (event.content && event.content.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(event.content) as {
          friends?: Array<{
            userId?: unknown;
            nickname?: unknown;
            avatarColor?: unknown;
            nostrPubkey?: unknown;
          }>;
        };
        if (Array.isArray(parsed.friends)) {
          for (const item of parsed.friends) {
            if (typeof item?.userId !== "string" || !item.userId.trim()) {
              continue;
            }
            const userId = item.userId.trim();
            const norm = normalizeId(userId);
            restoredMap.set(norm, {
              userId,
              nickname:
                typeof item.nickname === "string" && item.nickname.trim()
                  ? item.nickname.trim()
                  : (userId.split("#")[0] ?? userId),
              avatarColor:
                typeof item.avatarColor === "string"
                  ? item.avatarColor
                  : undefined,
              nostrPubkey:
                typeof item.nostrPubkey === "string" &&
                item.nostrPubkey.length === 64
                  ? item.nostrPubkey
                  : undefined,
            });
          }
        }
      } catch {
        // Игнорируем не-JSON content сторонних Nostr-клиентов
      }
    }

    // 2. Дополняем из стандартных тегов ["p", pubkey, relay, petname]
    for (const tag of event.tags) {
      if (tag[0] !== "p" || !tag[1] || tag[1].length !== 64) continue;
      const pk = tag[1];
      const petname = typeof tag[3] === "string" ? tag[3].trim() : "";
      if (!petname) continue;
      const norm = normalizeId(petname);
      if (!restoredMap.has(norm)) {
        restoredMap.set(norm, {
          userId: petname,
          nickname: petname.split("#")[0] ?? petname,
          nostrPubkey: pk,
        });
      }
    }

    const contacts = Array.from(restoredMap.values());
    if (contacts.length === 0) return;

    const backup: IncomingSelfContactsBackup = {
      pubkey: event.pubkey,
      contacts,
      updatedAt: event.created_at * 1_000,
    };

    for (const listener of this.selfContactsRestoreListeners) {
      listener(backup);
    }
  }

  private startStatusBeaconLoop(): void {
    if (this.beaconTicker !== null) {
      this.beaconTicker.stop();
      this.beaconTicker = null;
    }
    this.beaconTicker = startBackgroundInterval(() => {
      if (!this.running || this.getConnectedCount() === 0) return;
      // В режиме «Невидимый» не шлём периодические онлайн-маяки
      if (this.selfStatus === "offline") return;
      this.publishOwnStatus(this.selfStatus, this.selfRoomId);
    }, PRESENCE_BEACON_INTERVAL_MS);
  }

  private rememberSeenEventId(id: string): void {
    this.seenEventIds.add(id);
    if (this.seenEventIds.size > SEEN_IDS_LIMIT) {
      const first = this.seenEventIds.values().next().value;
      if (first) {
        this.seenEventIds.delete(first);
      }
    }
  }

  private computeOverallState(): RelayConnectionState {
    if (!this.running || this.relays.size === 0) return "disconnected";
    let connected = 0;
    let connecting = 0;
    for (const r of this.relays.values()) {
      if (r.status === "connected") connected += 1;
      else if (r.status === "connecting") connecting += 1;
    }
    if (connected > 0) return "connected";
    if (connecting > 0) return "connecting";
    return "disconnected";
  }

  private emitHealth(): void {
    const state = this.computeOverallState();
    const snapshot = this.getRelaySnapshot();
    for (const listener of this.healthListeners) {
      listener(state, snapshot);
    }
  }
}

export const nostrSignaling = new NostrSignalingTransport();
