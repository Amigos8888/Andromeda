import { useEffect, useState } from "react";
import {
  ArrowLeft,
  Check,
  Copy,
  Eye,
  EyeOff,
  HeadphoneOff,
  MessageSquare,
  MicOff,
  Monitor,
  Phone,
  ShieldCheck,
  UserPlus,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { CreatorBadge } from "../features/profile/CreatorBadge";
import { writeClipboardText } from "../services/clipboardService";
import { useAppStore } from "../store/useAppStore";
import { formatCallDuration, getInitials } from "../utils/identity";
import { audioEngine } from "../webrtc/audioEngine";
import { StreamPlayer } from "./StreamPlayer";
import { UserAvatar } from "./UserAvatar";

interface CallStageProps {
  mobileMode?: boolean;
  onMobileBack?: () => void;
  onMobileOpenChat?: () => void;
}

export function CallStage({
  mobileMode = false,
  onMobileBack,
  onMobileOpenChat,
}: CallStageProps = {}) {
  const profile = useAppStore((s) => s.profile);
  const friends = useAppStore((s) => s.friends);
  const connectionState = useAppStore((s) => s.connectionState);
  const relays = useAppStore((s) => s.relays);

  const activeRoomId = useAppStore((s) => s.activeRoomId);
  const callStartedAt = useAppStore((s) => s.callStartedAt);
  const participants = useAppStore((s) => s.participants);
  const pendingCallTargets = useAppStore((s) => s.pendingCallTargets);
  const muted = useAppStore((s) => s.muted);
  const deafened = useAppStore((s) => s.deafened);
  const speakingPeers = useAppStore((s) => s.speakingPeers);
  const peerMeta = useAppStore((s) => s.peerMeta);
  const peerVolumes = useAppStore((s) => s.peerVolumes);

  const localScreenStream = useAppStore((s) => s.localScreenStream);
  const remoteScreens = useAppStore((s) => s.remoteScreens);
  const focusedStreamPeerId = useAppStore((s) => s.focusedStreamPeerId);
  const streamViewerVisible = useAppStore((s) => s.streamViewerVisible);
  const chatOpen = useAppStore((s) => s.chatOpen);
  const activeChatChannel = useAppStore((s) => s.activeChatChannel);
  const unreadByChannel = useAppStore((s) => s.unreadByChannel);

  const setFriendVolume = useAppStore((s) => s.setFriendVolume);
  const openStreamViewer = useAppStore((s) => s.openStreamViewer);
  const setStreamViewerVisible = useAppStore((s) => s.setStreamViewerVisible);
  const setInviteModalOpen = useAppStore((s) => s.setInviteModalOpen);
  const cancelOutgoingTarget = useAppStore((s) => s.cancelOutgoingTarget);
  const openCallChat = useAppStore((s) => s.openCallChat);
  const setChatOpen = useAppStore((s) => s.setChatOpen);
  const startCall = useAppStore((s) => s.startCall);
  const pushToast = useAppStore((s) => s.pushToast);

  const [now, setNow] = useState(Date.now());
  const [copiedId, setCopiedId] = useState(false);

  useEffect(() => {
    if (!activeRoomId) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [activeRoomId]);

  const hasAnyStream =
    Boolean(localScreenStream) || Object.keys(remoteScreens).length > 0;
  const callUnread = unreadByChannel["call"] ?? 0;

  // Главный экран вне звонка — работает сразу «из коробки»
  if (!activeRoomId) {
    const onlineFriends = friends.filter((f) => f.status !== "offline");
    const connectedRelays = relays.filter((r) => r.status === "connected").length;

    const handleCopy = async () => {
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
    };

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

          {onlineFriends.length > 0 ? (
            <div className="mt-5">
              <div className="mb-2.5 text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                Сейчас в сети — позвонить в 1 клик
              </div>
              <div className="flex flex-wrap justify-center gap-2">
                {onlineFriends.slice(0, 6).map((friend) => (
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
          ) : (
            <div className="mt-5 flex items-center justify-center gap-2 rounded-xl border border-white/[0.06] bg-[#0d0f12] px-3.5 py-2.5 text-xs text-zinc-400">
              <span
                className={`h-2 w-2 rounded-full ${
                  connectionState === "connected"
                    ? "bg-[#10b981]"
                    : "animate-pulse bg-amber-400"
                }`}
              />
              <span>
                {connectionState === "connected"
                  ? `Подключено к P2P-сети (${connectedRelays}/${relays.length} релеев Nostr)`
                  : "Автоподключение к релеям Nostr..."}
              </span>
            </div>
          )}
        </div>
      </div>
    );
  }

  const showStreamStage = hasAnyStream && streamViewerVisible;
  const activeStreamList = Object.values(remoteScreens);

  const gridColsClass = showStreamStage
    ? "flex gap-2.5 overflow-x-auto pb-1"
    : mobileMode
      ? "grid grid-cols-1 sm:grid-cols-2 gap-3 w-full"
      : participants.length + pendingCallTargets.length <= 2
        ? "grid grid-cols-2 gap-4 max-w-3xl mx-auto w-full"
        : "grid grid-cols-2 lg:grid-cols-3 gap-4 max-w-5xl mx-auto w-full";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header
        className={`flex shrink-0 items-center justify-between gap-2 border-b border-white/[0.06] ${
          mobileMode ? "safe-area-top min-h-[56px] px-3 py-2" : "h-14 px-5"
        }`}
      >
        <div className="flex min-w-0 items-center gap-2 md:gap-3">
          {mobileMode && onMobileBack && (
            <button
              type="button"
              onClick={onMobileBack}
              className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-3 text-xs font-semibold text-zinc-100 active:bg-white/[0.1]"
            >
              <ArrowLeft className="h-4 w-4" />
              <span>Назад</span>
            </button>
          )}
          <span className="flex shrink-0 items-center gap-1.5 rounded-full bg-[#10b981]/15 px-2.5 py-1 text-xs font-medium text-[#10b981]">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#10b981]" />
            {mobileMode ? formatCallDuration(callStartedAt, now) : "В звонке"}
          </span>
          {!mobileMode && (
            <>
              <span className="font-mono text-xs text-zinc-400">
                {formatCallDuration(callStartedAt, now)}
              </span>
              <span className="text-xs text-zinc-500">
                • {participants.length} / 6 участников
              </span>
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 md:gap-2">
          {hasAnyStream && (
            <button
              type="button"
              onClick={() => setStreamViewerVisible(!streamViewerVisible)}
              className={`inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/15 font-medium text-emerald-300 transition hover:bg-emerald-500/25 ${
                mobileMode ? "min-h-[44px] px-2.5 text-xs" : "px-3 py-1.5 text-xs"
              }`}
            >
              {streamViewerVisible ? (
                <>
                  <EyeOff className="h-3.5 w-3.5" />
                  {!mobileMode && "Скрыть стрим"}
                </>
              ) : (
                <>
                  <Eye className="h-3.5 w-3.5" />
                  {!mobileMode && "Показать стрим"}
                </>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={() => setInviteModalOpen(true)}
            disabled={participants.length >= 6}
            title="Пригласить в звонок"
            className={`inline-flex items-center justify-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.03] text-xs font-medium text-zinc-200 transition hover:bg-white/[0.07] disabled:opacity-40 ${
              mobileMode ? "h-11 w-11" : "px-3 py-1.5"
            }`}
          >
            <UserPlus className="h-4 w-4 text-[#3b82f6] md:h-3.5 md:w-3.5" />
            {!mobileMode && "Пригласить"}
          </button>

          <button
            type="button"
            onClick={() => {
              if (mobileMode && onMobileOpenChat) {
                onMobileOpenChat();
              } else if (chatOpen && activeChatChannel === "call") {
                setChatOpen(false);
              } else {
                openCallChat();
              }
            }}
            title="Чат звонка"
            className={`relative inline-flex items-center justify-center gap-1.5 rounded-lg border text-xs font-medium transition ${
              mobileMode ? "h-11 min-w-[44px] px-2.5" : "px-3 py-1.5"
            } ${
              chatOpen && activeChatChannel === "call"
                ? "border-[#3b82f6]/40 bg-[#3b82f6]/15 text-blue-300"
                : "border-white/[0.08] bg-white/[0.03] text-zinc-200 hover:bg-white/[0.07]"
            }`}
          >
            <MessageSquare className="h-4 w-4 md:h-3.5 md:w-3.5" />
            {!mobileMode && "Чат"}
            {callUnread > 0 && (
              <span className="rounded-full bg-[#3b82f6] px-1.5 text-[10px] font-semibold text-white">
                {callUnread}
              </span>
            )}
          </button>
        </div>
      </header>

      <div
        className={`flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto ${
          mobileMode ? "p-3" : "p-5"
        }`}
      >
        {showStreamStage && <StreamPlayer />}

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
            const isSpeaking = isSelf
              ? Boolean(speakingPeers["__self__"])
              : Boolean(speakingPeers[normId] ?? speakingPeers[p.userId]);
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

            const meta = peerMeta[normId] ?? peerMeta[p.userId];
            const friendRecord = friends.find(
              (f) => f.userId.trim().toLowerCase() === normId
            );
            const peerVolume =
              peerVolumes[normId] ?? friendRecord?.volume ?? 100;

            return (
              <div
                key={p.userId}
                className={`relative flex flex-col items-center justify-between rounded-2xl border border-white/[0.06] bg-[#14171c] transition duration-150 ${
                  isSpeaking ? "speaking-card" : ""
                } ${
                  showStreamStage
                    ? "w-56 shrink-0 px-3 py-3"
                    : "min-h-[220px] px-5 py-6"
                }`}
              >
                <div className="flex w-full items-center justify-between gap-2 text-[11px]">
                  <div className="flex items-center gap-1.5">
                    {isStreaming && (
                      <span className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/35 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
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
                  <UserAvatar
                    nickname={p.nickname}
                    avatarColor={p.avatarColor}
                    avatarUrl={
                      isSelf
                        ? profile?.avatarUrl
                        : (p.avatarUrl ?? friendRecord?.avatarUrl)
                    }
                    className={`transition-all duration-150 ${
                      isSpeaking ? "speaking-ring scale-[1.03]" : ""
                    } ${showStreamStage ? "h-11 w-11 text-sm" : "h-20 w-20 text-xl"}`}
                  />

                  <div className="mt-2.5 flex max-w-full flex-col items-center gap-1">
                    <div className="flex max-w-full items-center justify-center gap-1.5">
                      <span className="max-w-[160px] truncate text-sm font-medium text-zinc-100">
                        {p.nickname}
                        {isSelf ? " (Вы)" : ""}
                      </span>
                      {isMuted && (
                        <MicOff className="h-3.5 w-3.5 shrink-0 text-red-400" />
                      )}
                      {isDeafened && (
                        <HeadphoneOff className="h-3.5 w-3.5 shrink-0 text-red-400" />
                      )}
                    </div>
                    <CreatorBadge
                      pubkey={
                        isSelf
                          ? profile?.nostrPubkey
                          : (p.nostrPubkey ?? friendRecord?.nostrPubkey)
                      }
                      compact
                    />
                  </div>

                  {canWatchStream && (
                    <button
                      type="button"
                      onClick={() => {
                        if (isWatchingThisStream) {
                          setStreamViewerVisible(false);
                        } else {
                          openStreamViewer(streamTargetKey);
                        }
                      }}
                      className={`relative z-20 mt-2 inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition ${
                        isWatchingThisStream
                          ? "border border-white/10 bg-white/[0.06] text-zinc-200 hover:bg-white/[0.12]"
                          : "bg-[#10b981] text-[#06150f] shadow-[0_0_12px_rgba(16,185,129,0.35)] hover:bg-emerald-400"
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
                        setFriendVolume(p.userId, peerVolume > 0 ? 0 : 100);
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
                      onInput={(e) => {
                        void audioEngine.resumeContextIfNeeded();
                        setFriendVolume(
                          p.userId,
                          Number((e.target as HTMLInputElement).value)
                        );
                      }}
                      onChange={(e) => {
                        void audioEngine.resumeContextIfNeeded();
                        setFriendVolume(p.userId, Number(e.target.value));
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
          })}

          {pendingCallTargets.map((targetId) => {
            const name =
              friends.find(
                (f) => f.userId.toLowerCase() === targetId.toLowerCase()
              )?.nickname ??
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
                <div className="flex h-14 w-14 animate-pulse items-center justify-center rounded-full bg-white/[0.06] text-base font-semibold text-zinc-300">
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
}
