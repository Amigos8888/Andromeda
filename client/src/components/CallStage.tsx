import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Eye,
  EyeOff,
  HeadphoneOff,
  MessageSquare,
  MicOff,
  Monitor,
  Phone,
  RefreshCw,
  ShieldCheck,
  UserPlus,
  Volume2,
  VolumeX,
  WifiOff,
  X,
} from "lucide-react";
import { CreatorBadge } from "../features/profile/CreatorBadge";
import {
  deriveActiveRoomsFromFriends,
  formatSoloCountdown,
} from "../features/rooms/persistentRooms";
import { ConnectionQualityBadge } from "../features/voice/ConnectionQualityBadge";
import { writeClipboardText } from "../services/clipboardService";
import { nostrSignaling } from "../services/nostrSignaling";
import { getFriendPresence } from "../store/slices/storeShared";
import { useAppStore } from "../store/useAppStore";
import type { FriendEntry } from "../types/app";
import type { RoomParticipant } from "../types/signaling";
import { formatCallDuration, getInitials } from "../utils/identity";
import { audioEngine } from "../webrtc/audioEngine";
import { UserAvatar } from "./UserAvatar";

const StreamPlayer = lazy(() =>
  import("./StreamPlayer").then((m) => ({ default: m.StreamPlayer }))
);

/**
 * Изолированный 1-секундный таймер длительности звонка и обратного отсчёта одиночества (Audit 2.7):
 * снимает ежесекундный ререндер со всей сцены звонка и карточек участников.
 */
const CallDurationClock = memo(function CallDurationClock({
  callStartedAt,
  soloTimerEndsAt,
  participantsCount,
}: {
  callStartedAt: number | null;
  soloTimerEndsAt: number | null;
  participantsCount: number;
}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [callStartedAt, soloTimerEndsAt]);

  const soloCountdown = formatSoloCountdown(soloTimerEndsAt, now);

  return (
    <>
      <span className="font-mono text-xs text-zinc-400">
        {formatCallDuration(callStartedAt, now)}
      </span>
      <span className="text-xs text-zinc-500">
        • {participantsCount} / 6 участников
      </span>
      {soloCountdown !== null && (
        <span
          data-testid="solo-timeout-badge"
          className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 font-mono text-[11px] text-amber-300"
          title="Если никто не подключится, комната закроется автоматически"
        >
          Автовыход через {soloCountdown}
        </span>
      )}
    </>
  );
});

interface ParticipantTileProps {
  participant: RoomParticipant;
  normId: string;
  isSelf: boolean;
  isMuted: boolean;
  isDeafened: boolean;
  isStreaming: boolean;
  canWatchStream: boolean;
  isWatchingThisStream: boolean;
  streamTargetKey: string;
  showStreamStage: boolean;
  avatarUrl: string | undefined;
  nostrPubkey: string | undefined;
  fallbackVolume: number;
  onSetFriendVolume: (userId: string, volume: number) => void;
  onOpenStreamViewer: (peerKey: string) => void;
  onHideStreamViewer: () => void;
}

/**
 * Мемоизированная карточка участника звонка с точечной подпиской на speaking/peerMeta/peerVolume (Audit 2.7):
 * активность голоса, пинг или громкость одного участника перерисовывает только его плитку.
 */
const ParticipantTile = memo(function ParticipantTile({
  participant: p,
  normId,
  isSelf,
  isMuted,
  isDeafened,
  isStreaming,
  canWatchStream,
  isWatchingThisStream,
  streamTargetKey,
  showStreamStage,
  avatarUrl,
  nostrPubkey,
  fallbackVolume,
  onSetFriendVolume,
  onOpenStreamViewer,
  onHideStreamViewer,
}: ParticipantTileProps) {
  const isSpeaking = useAppStore((s) =>
    isSelf
      ? Boolean(s.speakingPeers["__self__"])
      : Boolean(s.speakingPeers[normId] ?? s.speakingPeers[p.userId])
  );
  const meta = useAppStore((s) =>
    isSelf ? undefined : (s.peerMeta[normId] ?? s.peerMeta[p.userId])
  );
  const peerVolume = useAppStore((s) =>
    isSelf ? 100 : (s.peerVolumes[normId] ?? fallbackVolume)
  );

  return (
    <div
      className={`relative flex flex-col items-center justify-between rounded-2xl border border-white/[0.06] bg-[#14171c] ${
        showStreamStage ? "w-56 shrink-0 px-3 py-3" : "min-h-[220px] px-5 py-6"
      }`}
    >
      <div
        aria-hidden="true"
        className={`speaking-layer pointer-events-none absolute inset-0 rounded-2xl border-2 border-[#10b981]/70 transition-opacity duration-150 ${
          isSpeaking ? "opacity-100" : "opacity-0"
        }`}
      />
      <div className="flex w-full items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-1.5">
          {isStreaming && (
            <span className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/35 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
              В эфире
            </span>
          )}
        </div>

        {!isSelf && meta && (
          <span
            className={`font-mono text-[10px] ${
              meta.state === "connected"
                ? "text-zinc-500"
                : meta.state === "reconnecting"
                  ? "text-amber-400"
                  : "text-red-400"
            }`}
          >
            {meta.state === "connected"
              ? `${meta.transportType === "turn" ? "TURN" : "P2P"}${
                  meta.rttMs > 0 ? ` · ${meta.rttMs}ms` : ""
                }`
              : meta.state === "reconnecting"
                ? "Реконнект..."
                : "Нет связи"}
          </span>
        )}
      </div>

      <div className="my-2 flex flex-col items-center">
        <div
          className={`speaking-layer relative rounded-full transition-transform duration-150 ${
            isSpeaking ? "scale-[1.04]" : "scale-100"
          }`}
        >
          <span
            aria-hidden="true"
            className={`speaking-layer pointer-events-none absolute -inset-[3px] rounded-full border-[2.5px] border-[#10b981] transition-opacity duration-150 ${
              isSpeaking ? "opacity-100" : "opacity-0"
            }`}
          />
          <UserAvatar
            nickname={p.nickname}
            avatarColor={p.avatarColor}
            avatarUrl={avatarUrl}
            className={
              showStreamStage ? "h-11 w-11 text-sm" : "h-20 w-20 text-xl"
            }
          />
        </div>

        <div className="mt-2.5 flex max-w-full flex-col items-center gap-1">
          <div className="flex max-w-full items-center justify-center gap-1.5">
            <span className="max-w-[160px] truncate text-sm font-medium text-zinc-100">
              {p.nickname}
              {isSelf ? " (Вы)" : ""}
            </span>
            {isMuted && <MicOff className="h-3.5 w-3.5 shrink-0 text-red-400" />}
            {isDeafened && (
              <HeadphoneOff className="h-3.5 w-3.5 shrink-0 text-red-400" />
            )}
          </div>
          <CreatorBadge pubkey={nostrPubkey} compact />
        </div>

        {canWatchStream && (
          <button
            type="button"
            onClick={() => {
              if (isWatchingThisStream) {
                onHideStreamViewer();
              } else {
                onOpenStreamViewer(streamTargetKey);
              }
            }}
            className={`relative z-20 mt-2 inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors ${
              isWatchingThisStream
                ? "border border-white/10 bg-white/[0.06] text-zinc-200 hover:bg-white/[0.12]"
                : "bg-[#10b981] text-[#06150f] hover:bg-emerald-400"
            }`}
          >
            {isWatchingThisStream ? (
              <>
                <EyeOff className="h-3 w-3" />
                Скрыть стрим
              </>
            ) : (
              <>
                <Monitor className="h-3 w-3" />
                Смотреть стрим
              </>
            )}
          </button>
        )}
      </div>

      {!isSelf ? (
        <div
          onMouseDown={(e) => {
            e.stopPropagation();
            void audioEngine.resumeContextIfNeeded();
          }}
          onPointerDown={(e) => {
            e.stopPropagation();
            void audioEngine.resumeContextIfNeeded();
          }}
          className="pointer-events-auto relative z-30 mt-2 flex w-full items-center gap-2 rounded-lg border border-white/[0.05] bg-[#0d0f12]/95 px-2.5 py-1.5"
        >
          <button
            type="button"
            onClick={() => {
              void audioEngine.resumeContextIfNeeded();
              onSetFriendVolume(p.userId, peerVolume > 0 ? 0 : 100);
            }}
            title="Заглушить / вернуть громкость"
            className="shrink-0 text-zinc-400 transition hover:text-zinc-100"
          >
            {peerVolume === 0 ? (
              <VolumeX className="h-3.5 w-3.5 text-red-400" />
            ) : (
              <Volume2 className="h-3.5 w-3.5" />
            )}
          </button>
          <input
            type="range"
            min={0}
            max={200}
            step={1}
            value={peerVolume}
            aria-label={`Громкость ${p.nickname}`}
            onChange={(e) => {
              void audioEngine.resumeContextIfNeeded();
              onSetFriendVolume(p.userId, Number(e.target.value));
            }}
            className="sparta-range pointer-events-auto relative z-30 min-w-0 flex-1 cursor-pointer"
          />
          <span className="w-9 shrink-0 text-right font-mono text-[10px] text-zinc-300">
            {peerVolume}%
          </span>
        </div>
      ) : (
        <div className="mt-2 h-7 text-[11px] text-zinc-500">
          {isSpeaking ? "Говорите..." : "На связи"}
        </div>
      )}
    </div>
  );
});

export const CallStage = memo(function CallStage() {
  const profile = useAppStore((s) => s.profile);
  const friends = useAppStore((s) => s.friends);
  const idleFriendRuntimePresence = useAppStore((s) =>
    s.activeRoomId ? null : s.friendRuntimePresence
  );
  const connectionState = useAppStore((s) => s.connectionState);
  const connectedRelays = useAppStore((s) => {
    let count = 0;
    for (const r of s.relays) {
      if (r.status === "connected") count += 1;
    }
    return count;
  });
  const totalRelays = useAppStore((s) => s.relays.length);

  const activeRoomId = useAppStore((s) => s.activeRoomId);
  const callStartedAt = useAppStore((s) => s.callStartedAt);
  const soloTimerEndsAt = useAppStore((s) => s.soloTimerEndsAt);
  const participants = useAppStore((s) => s.participants);
  const pendingCallTargets = useAppStore((s) => s.pendingCallTargets);
  const muted = useAppStore((s) => s.muted);
  const deafened = useAppStore((s) => s.deafened);

  const localScreenStream = useAppStore((s) => s.localScreenStream);
  const remoteScreens = useAppStore((s) => s.remoteScreens);
  const focusedStreamPeerId = useAppStore((s) => s.focusedStreamPeerId);
  const streamViewerVisible = useAppStore((s) => s.streamViewerVisible);
  const chatOpen = useAppStore((s) => s.chatOpen);
  const activeChatChannel = useAppStore((s) => s.activeChatChannel);
  const callUnread = useAppStore((s) => s.unreadByChannel["call"] ?? 0);
  const uipiBlocked = useAppStore((s) => s.uipiBlocked);
  const micErrorBanner = useAppStore((s) => s.micErrorBanner);
  const streamErrorBanner = useAppStore((s) => s.streamErrorBanner);

  const setFriendVolume = useAppStore((s) => s.setFriendVolume);
  const openStreamViewer = useAppStore((s) => s.openStreamViewer);
  const setStreamViewerVisible = useAppStore((s) => s.setStreamViewerVisible);
  const setStreamConfigOpen = useAppStore((s) => s.setStreamConfigOpen);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const setMicErrorBanner = useAppStore((s) => s.setMicErrorBanner);
  const setStreamErrorBanner = useAppStore((s) => s.setStreamErrorBanner);
  const setInviteModalOpen = useAppStore((s) => s.setInviteModalOpen);
  const cancelOutgoingTarget = useAppStore((s) => s.cancelOutgoingTarget);
  const openCallChat = useAppStore((s) => s.openCallChat);
  const setChatOpen = useAppStore((s) => s.setChatOpen);
  const startCall = useAppStore((s) => s.startCall);
  const joinRoom = useAppStore((s) => s.joinRoom);
  const pushToast = useAppStore((s) => s.pushToast);

  const [copiedId, setCopiedId] = useState(false);

  const hasAnyStream =
    Boolean(localScreenStream) || Object.keys(remoteScreens).length > 0;

  const friendsById = useMemo(() => {
    const map = new Map<string, FriendEntry>();
    for (const f of friends) {
      map.set(f.userId.trim().toLowerCase(), f);
    }
    return map;
  }, [friends]);

  const { activeRooms, idleOnlineFriends } = useMemo(() => {
    if (activeRoomId) {
      return { activeRooms: [], idleOnlineFriends: [] };
    }
    const presenceMap = idleFriendRuntimePresence ?? undefined;
    const online = friends.filter(
      (f) => getFriendPresence(presenceMap, f).status !== "offline"
    );
    const rooms = deriveActiveRoomsFromFriends(friends, null, presenceMap);
    const inRooms = new Set(
      rooms.flatMap((r) => r.friends.map((f) => f.userId.toLowerCase()))
    );
    return {
      activeRooms: rooms,
      idleOnlineFriends: online.filter(
        (f) => !inRooms.has(f.userId.toLowerCase())
      ),
    };
  }, [activeRoomId, friends, idleFriendRuntimePresence]);

  const handleHideStreamViewer = useCallback(
    () => setStreamViewerVisible(false),
    [setStreamViewerVisible]
  );

  const handleCopy = useCallback(async () => {
    if (!profile) return;
    const res = await writeClipboardText(
      profile.userId,
      "call_stage_copy_user_id"
    );
    if (res.ok) {
      setCopiedId(true);
      pushToast(`ID ${profile.userId} скопирован`, "success");
      window.setTimeout(() => setCopiedId(false), 1_600);
    } else {
      pushToast("Не удалось скопировать ID", "error");
    }
  }, [profile, pushToast]);

  // Главный экран вне звонка — работает сразу «из коробки»
  if (!activeRoomId) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-8">
        <div className="w-full max-w-md rounded-2xl border border-white/[0.06] bg-[#14171c] p-7 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-[#10b981]/20 to-[#3b82f6]/20 ring-1 ring-white/[0.08]">
            <ShieldCheck className="h-6 w-6 text-[#10b981]" />
          </div>

          <h1 className="mt-4 text-lg font-semibold text-zinc-100">
            Andromeda готова к звонкам
          </h1>
          <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">
            Отправьте свой ID друзьям или добавьте их ID слева — связь идет
            напрямую P2P с шифрованием NIP-44.
          </p>

          {/* Карточка собственного ID */}
          {profile && (
            <div className="mt-5 flex items-center justify-between rounded-xl border border-white/[0.08] bg-[#0d0f12] px-4 py-3">
              <div className="text-left">
                <div className="text-[10px] uppercase tracking-wider text-zinc-500">
                  Ваш постоянный ID
                </div>
                <div className="mt-0.5 font-mono text-sm font-semibold text-zinc-100">
                  {profile.userId}
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#3b82f6] px-3 py-1.5 text-xs font-medium text-white transition hover:bg-blue-500"
              >
                {copiedId ? (
                  <>
                    <Check className="h-3.5 w-3.5" />
                    Скопировано
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    Копировать
                  </>
                )}
              </button>
            </div>
          )}

          {activeRooms.length > 0 && (
            <div className="mt-5 text-left" data-testid="active-rooms-section">
              <div className="mb-2 text-center text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                Активные комнаты
              </div>
              <div className="space-y-2">
                {activeRooms.map((room) => (
                  <div
                    key={room.roomId}
                    data-testid="active-room-card"
                    className="flex items-center justify-between gap-3 rounded-xl border border-[#10b981]/25 bg-[#0d0f12] px-3.5 py-2.5"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <div className="flex -space-x-1.5">
                        {room.friends.slice(0, 3).map((member) => (
                          <UserAvatar
                            key={member.userId}
                            nickname={member.nickname}
                            avatarColor={member.avatarColor}
                            avatarUrl={member.avatarUrl}
                            className="h-6 w-6 text-[10px] ring-2 ring-[#0d0f12]"
                          />
                        ))}
                      </div>
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium text-zinc-100">
                          {room.friends.map((f) => f.nickname).join(", ")}
                        </div>
                        <div className="font-mono text-[10px] text-zinc-400">
                          {room.participantCount} / {room.maxParticipants}{" "}
                          участников
                        </div>
                      </div>
                    </div>

                    {room.canJoin ? (
                      <button
                        type="button"
                        data-testid="join-room-btn"
                        disabled={connectionState !== "connected"}
                        onClick={() => joinRoom(room.roomId)}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[#10b981] px-3 py-1.5 text-xs font-semibold text-[#051811] transition hover:bg-emerald-400 disabled:opacity-40"
                      >
                        <Phone className="h-3.5 w-3.5" />
                        Подключиться
                      </button>
                    ) : (
                      <span className="shrink-0 rounded-lg border border-white/[0.08] bg-white/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-zinc-500">
                        Заполнена (6/6)
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {idleOnlineFriends.length > 0 ? (
            <div className="mt-5">
              <div className="mb-2.5 text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                Сейчас в сети — позвонить в 1 клик
              </div>
              <div className="flex flex-wrap justify-center gap-2">
                {idleOnlineFriends.slice(0, 6).map((friend) => (
                  <button
                    key={friend.userId}
                    type="button"
                    onClick={() => startCall([friend.userId])}
                    className="inline-flex items-center gap-2 rounded-xl border border-white/[0.06] bg-[#0d0f12] px-3 py-2 text-xs font-medium text-zinc-200 transition hover:border-[#10b981]/40 hover:bg-white/[0.04]"
                  >
                    <UserAvatar
                      nickname={friend.nickname}
                      avatarColor={friend.avatarColor}
                      avatarUrl={friend.avatarUrl}
                      className="h-5 w-5 text-[10px]"
                    />
                    <span>{friend.nickname}</span>
                    <Phone className="h-3 w-3 text-[#10b981]" />
                  </button>
                ))}
              </div>
            </div>
          ) : activeRooms.length === 0 ? (
            <div className="mt-5 flex items-center justify-center gap-2 rounded-xl border border-white/[0.06] bg-[#0d0f12] px-3.5 py-2.5 text-xs text-zinc-400">
              <span
                className={`h-2 w-2 rounded-full ${
                  connectionState === "connected"
                    ? "bg-[#10b981]"
                    : "bg-amber-400"
                }`}
              />
              <span>
                {connectionState === "connected"
                  ? `Подключено к P2P-сети (${connectedRelays}/${totalRelays} релеев Nostr)`
                  : "Автоподключение к релеям Nostr..."}
              </span>
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  const showStreamStage = hasAnyStream && streamViewerVisible;
  const activeStreamList = Object.values(remoteScreens);

  const gridColsClass = showStreamStage
    ? "flex gap-2.5 overflow-x-auto pb-1"
    : participants.length + pendingCallTargets.length <= 2
      ? "grid grid-cols-2 gap-4 max-w-3xl mx-auto w-full"
      : "grid grid-cols-2 lg:grid-cols-3 gap-4 max-w-5xl mx-auto w-full";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-white/[0.06] px-5">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex shrink-0 items-center gap-1.5 rounded-full bg-[#10b981]/15 px-2.5 py-1 text-xs font-medium text-[#10b981]">
            <span className="h-1.5 w-1.5 rounded-full bg-[#10b981]" />
            В звонке
          </span>
          <CallDurationClock
            callStartedAt={callStartedAt}
            soloTimerEndsAt={soloTimerEndsAt}
            participantsCount={participants.length}
          />
          <ConnectionQualityBadge />
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {hasAnyStream && (
            <button
              type="button"
              onClick={() => setStreamViewerVisible(!streamViewerVisible)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/15 px-3 py-1.5 text-xs font-medium text-emerald-300 transition hover:bg-emerald-500/25"
            >
              {streamViewerVisible ? (
                <>
                  <EyeOff className="h-3.5 w-3.5" />
                  Скрыть стрим
                </>
              ) : (
                <>
                  <Eye className="h-3.5 w-3.5" />
                  Показать стрим
                </>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={() => setInviteModalOpen(true)}
            disabled={participants.length >= 6}
            title="Пригласить в звонок"
            className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.03] px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.07] disabled:opacity-40"
          >
            <UserPlus className="h-3.5 w-3.5 text-[#3b82f6]" />
            Пригласить
          </button>

          <button
            type="button"
            onClick={() => {
              if (chatOpen && activeChatChannel === "call") {
                setChatOpen(false);
              } else {
                openCallChat();
              }
            }}
            title="Чат звонка"
            className={`relative inline-flex items-center justify-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
              chatOpen && activeChatChannel === "call"
                ? "border-[#3b82f6]/40 bg-[#3b82f6]/15 text-blue-300"
                : "border-white/[0.08] bg-white/[0.03] text-zinc-200 hover:bg-white/[0.07]"
            }`}
          >
            <MessageSquare className="h-3.5 w-3.5" />
            Чат
            {callUnread > 0 && (
              <span className="rounded-full bg-[#3b82f6] px-1.5 text-[10px] font-semibold text-white">
                {callUnread}
              </span>
            )}
          </button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
        {/* Неблокирующие статус-баннеры (Audit 9.1 & 12.6): UIPI / микрофон / стрим / релеи */}
        {(uipiBlocked ||
          micErrorBanner ||
          streamErrorBanner ||
          (connectionState !== "connected" && connectedRelays === 0)) && (
          <div className="mx-auto flex w-full max-w-4xl shrink-0 flex-col gap-2">
            {uipiBlocked && (
              <div
                data-testid="uipi-warning-banner"
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-200"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                  <span>
                    Игра запущена от администратора — для работы Push-to-Talk и
                    глобальных клавиш запустите Andromeda от имени
                    администратора.
                  </span>
                </div>
              </div>
            )}

            {micErrorBanner && (
              <div
                data-testid="mic-error-banner"
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2 text-xs text-red-200"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <MicOff className="h-4 w-4 shrink-0 text-red-400" />
                  <span>{micErrorBanner}</span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setSettingsOpen(true)}
                    className="rounded-lg border border-red-400/30 bg-red-500/20 px-2.5 py-1 text-[11px] font-medium text-red-100 transition hover:bg-red-500/30"
                  >
                    Настройки звука
                  </button>
                  <button
                    type="button"
                    aria-label="Скрыть предупреждение"
                    onClick={() => setMicErrorBanner(null)}
                    className="rounded-md p-1 text-red-300/80 transition hover:bg-white/[0.08] hover:text-white"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            )}

            {streamErrorBanner && (
              <div
                data-testid="stream-error-banner"
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-200"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <Monitor className="h-4 w-4 shrink-0 text-amber-400" />
                  <span>{streamErrorBanner}</span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setStreamErrorBanner(null);
                      setStreamConfigOpen(true);
                    }}
                    className="rounded-lg border border-amber-400/30 bg-amber-500/20 px-2.5 py-1 text-[11px] font-medium text-amber-100 transition hover:bg-amber-500/30"
                  >
                    Повторить
                  </button>
                  <button
                    type="button"
                    aria-label="Скрыть предупреждение"
                    onClick={() => setStreamErrorBanner(null)}
                    className="rounded-md p-1 text-amber-300/80 transition hover:bg-white/[0.08] hover:text-white"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            )}

            {connectionState !== "connected" && connectedRelays === 0 && (
              <div
                data-testid="relays-offline-banner"
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.1] bg-white/[0.04] px-3.5 py-2 text-xs text-zinc-300"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <WifiOff className="h-4 w-4 shrink-0 text-amber-400" />
                  <span>
                    Переподключение к релеям Nostr — текущий P2P-звонок
                    продолжает работать.
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    nostrSignaling.reconnectDisconnectedRelaysImmediately()
                  }
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/[0.1] bg-white/[0.06] px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition hover:bg-white/[0.12]"
                >
                  <RefreshCw className="h-3 w-3" />
                  Повторить
                </button>
              </div>
            )}
          </div>
        )}

        {showStreamStage && (
          <Suspense fallback={null}>
            <StreamPlayer />
          </Suspense>
        )}

        {hasAnyStream && !streamViewerVisible && (
          <div className="mx-auto flex w-full max-w-3xl shrink-0 items-center justify-between gap-3 rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-4 py-2.5">
            <div className="flex items-center gap-2 text-xs text-emerald-200">
              <Monitor className="h-4 w-4 text-emerald-400" />
              <span>
                {activeStreamList.length > 0
                  ? `В эфире: ${activeStreamList.map((s) => s.peerName).join(", ")}`
                  : "Идёт ваша трансляция экрана (окно просмотра скрыто)"}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setStreamViewerVisible(true)}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[#10b981] px-3 py-1.5 text-xs font-semibold text-[#06150f] transition hover:bg-emerald-400"
            >
              <Eye className="h-3.5 w-3.5" />
              Показать стрим
            </button>
          </div>
        )}

        <div
          className={`${gridColsClass} ${
            showStreamStage ? "shrink-0" : "my-auto"
          }`}
        >
          {participants.map((p) => {
            const normId = p.userId.trim().toLowerCase();
            const isSelf =
              profile !== null &&
              normId === profile.userId.trim().toLowerCase();
            const isMuted = isSelf ? muted : p.muted;
            const isDeafened = isSelf ? deafened : p.deafened;
            const remoteScreen = !isSelf
              ? (remoteScreens[normId] ?? remoteScreens[p.userId] ?? null)
              : null;
            const canWatchStream = isSelf
              ? Boolean(localScreenStream)
              : Boolean(remoteScreen);
            const isStreaming = isSelf
              ? Boolean(localScreenStream)
              : p.screenSharing || Boolean(remoteScreen);
            const streamTargetKey = isSelf ? "__self__" : normId;
            const isWatchingThisStream =
              showStreamStage &&
              (focusedStreamPeerId === streamTargetKey ||
                (!focusedStreamPeerId &&
                  activeStreamList[0]?.peerId === streamTargetKey));

            const friendRecord = friendsById.get(normId);

            return (
              <ParticipantTile
                key={p.userId}
                participant={p}
                normId={normId}
                isSelf={isSelf}
                isMuted={isMuted}
                isDeafened={isDeafened}
                isStreaming={isStreaming}
                canWatchStream={canWatchStream}
                isWatchingThisStream={isWatchingThisStream}
                streamTargetKey={streamTargetKey}
                showStreamStage={showStreamStage}
                avatarUrl={
                  isSelf
                    ? profile?.avatarUrl
                    : (p.avatarUrl ?? friendRecord?.avatarUrl)
                }
                nostrPubkey={
                  isSelf
                    ? profile?.nostrPubkey
                    : (p.nostrPubkey ?? friendRecord?.nostrPubkey)
                }
                fallbackVolume={friendRecord?.volume ?? 100}
                onSetFriendVolume={setFriendVolume}
                onOpenStreamViewer={openStreamViewer}
                onHideStreamViewer={handleHideStreamViewer}
              />
            );
          })}

          {pendingCallTargets.map((targetId) => {
            const name =
              friendsById.get(targetId.trim().toLowerCase())?.nickname ??
              targetId.split("#")[0] ??
              targetId;
            return (
              <div
                key={targetId}
                className={`relative flex flex-col items-center justify-center rounded-2xl border border-dashed border-white/[0.1] bg-[#14171c]/50 ${
                  showStreamStage
                    ? "w-56 shrink-0 px-3 py-3"
                    : "min-h-[220px] px-5 py-6"
                }`}
              >
                <button
                  type="button"
                  onClick={() => cancelOutgoingTarget(targetId)}
                  title="Отменить вызов"
                  className="absolute right-2.5 top-2.5 rounded-md p-1 text-zinc-500 transition hover:bg-white/[0.06] hover:text-zinc-200"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
                <div className="flex h-14 w-14 items-center justify-center rounded-full border border-white/[0.1] bg-white/[0.06] text-base font-semibold text-zinc-300">
                  {getInitials(name)}
                </div>
                <span className="mt-2.5 text-sm font-medium text-zinc-300">
                  {name}
                </span>
                <span className="mt-1 text-xs text-zinc-500">Вызов...</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
});
