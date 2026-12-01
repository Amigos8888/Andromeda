import { useEffect, useState } from "react";
import {
  Check,
  Copy,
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
import { useAppStore } from "../store/useAppStore";
import { formatCallDuration, getInitials } from "../utils/identity";
import { StreamPlayer } from "./StreamPlayer";

export function CallStage() {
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

  const localScreenStream = useAppStore((s) => s.localScreenStream);
  const remoteScreens = useAppStore((s) => s.remoteScreens);
  const chatOpen = useAppStore((s) => s.chatOpen);
  const unreadByChannel = useAppStore((s) => s.unreadByChannel);

  const setFriendVolume = useAppStore((s) => s.setFriendVolume);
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
      try {
        await navigator.clipboard.writeText(profile.userId);
        setCopiedId(true);
        pushToast(`ID ${profile.userId} скопирован`, "success");
        window.setTimeout(() => setCopiedId(false), 1_600);
      } catch {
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
                    <span
                      className="flex h-5 w-5 items-center justify-center rounded-full text-[10px] font-semibold text-white"
                      style={{ backgroundColor: friend.avatarColor }}
                    >
                      {getInitials(friend.nickname)}
                    </span>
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

  const gridColsClass = hasAnyStream
    ? "flex gap-2.5 overflow-x-auto pb-1"
    : participants.length + pendingCallTargets.length <= 2
      ? "grid grid-cols-2 gap-4 max-w-3xl mx-auto w-full"
      : "grid grid-cols-2 lg:grid-cols-3 gap-4 max-w-5xl mx-auto w-full";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center justify-between border-b border-white/[0.06] px-5">
        <div className="flex items-center gap-3">
          <span className="flex items-center gap-1.5 rounded-full bg-[#10b981]/15 px-2.5 py-1 text-xs font-medium text-[#10b981]">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#10b981]" />
            В звонке
          </span>
          <span className="font-mono text-xs text-zinc-400">
            {formatCallDuration(callStartedAt, now)}
          </span>
          <span className="text-xs text-zinc-500">
            • {participants.length} / 6 участников
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setInviteModalOpen(true)}
            disabled={participants.length >= 6}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.03] px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.07] disabled:opacity-40"
          >
            <UserPlus className="h-3.5 w-3.5 text-[#3b82f6]" />
            Пригласить
          </button>

          <button
            type="button"
            onClick={() => (chatOpen ? setChatOpen(false) : openCallChat())}
            className={`relative inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
              chatOpen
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
        {hasAnyStream && <StreamPlayer />}

        <div
          className={`${gridColsClass} ${
            hasAnyStream ? "shrink-0" : "my-auto"
          }`}
        >
          {participants.map((p) => {
            const isSelf =
              profile !== null &&
              p.userId.toLowerCase() === profile.userId.toLowerCase();
            const isSpeaking = isSelf
              ? Boolean(speakingPeers["__self__"])
              : Boolean(speakingPeers[p.userId]);
            const isMuted = isSelf ? muted : p.muted;
            const isDeafened = isSelf ? deafened : p.deafened;
            const isStreaming = isSelf
              ? Boolean(localScreenStream)
              : p.screenSharing || Boolean(remoteScreens[p.userId]);
            const meta = peerMeta[p.userId];
            const friendRecord = friends.find(
              (f) => f.userId.toLowerCase() === p.userId.toLowerCase()
            );
            const peerVolume = friendRecord?.volume ?? 100;

            return (
              <div
                key={p.userId}
                className={`relative flex flex-col items-center justify-between rounded-2xl border border-white/[0.06] bg-[#14171c] transition duration-150 ${
                  isSpeaking ? "speaking-card" : ""
                } ${
                  hasAnyStream
                    ? "w-48 shrink-0 px-3 py-3"
                    : "min-h-[210px] px-5 py-6"
                }`}
              >
                <div className="flex w-full items-center justify-between text-[11px]">
                  <div className="flex items-center gap-1.5">
                    {isStreaming && (
                      <span className="inline-flex items-center gap-1 rounded-md bg-[#3b82f6]/15 px-1.5 py-0.5 font-medium text-blue-400">
                        <Monitor className="h-3 w-3" />
                        LIVE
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
                    className={`flex items-center justify-center rounded-full font-semibold text-white transition-all duration-150 ${
                      isSpeaking ? "speaking-ring scale-[1.03]" : ""
                    } ${hasAnyStream ? "h-11 w-11 text-sm" : "h-20 w-20 text-xl"}`}
                    style={{ backgroundColor: p.avatarColor }}
                  >
                    {getInitials(p.nickname)}
                  </div>

                  <div className="mt-2.5 flex items-center gap-1.5">
                    <span className="max-w-[140px] truncate text-sm font-medium text-zinc-100">
                      {p.nickname}
                      {isSelf ? " (Вы)" : ""}
                    </span>
                    {isMuted && <MicOff className="h-3.5 w-3.5 text-red-400" />}
                    {isDeafened && (
                      <HeadphoneOff className="h-3.5 w-3.5 text-red-400" />
                    )}
                  </div>
                </div>

                {!isSelf ? (
                  <div className="mt-2 flex w-full items-center gap-2 rounded-lg bg-[#0d0f12]/80 px-2.5 py-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        setFriendVolume(p.userId, peerVolume > 0 ? 0 : 100)
                      }
                      title="Заглушить / вернуть громкость"
                      className="text-zinc-400 transition hover:text-zinc-100"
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
                      step={5}
                      value={peerVolume}
                      onChange={(e) =>
                        setFriendVolume(p.userId, Number(e.target.value))
                      }
                      className="sparta-range flex-1"
                    />
                    <span className="w-8 text-right font-mono text-[10px] text-zinc-400">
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
                  hasAnyStream
                    ? "w-48 shrink-0 px-3 py-3"
                    : "min-h-[210px] px-5 py-6"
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
