import { useEffect, useState } from "react";
import { Check, Copy, Gamepad2, MessageSquare, Phone, X } from "lucide-react";
import { UserAvatar } from "../../components/UserAvatar";
import { writeClipboardText } from "../../services/clipboardService";
import type { FriendEntry, FriendRuntimePresence } from "../../types/app";
import { formatLastSeen } from "../../utils/identity";
import type { ActiveRoomSummary } from "../rooms/persistentRooms";
import { CreatorBadge } from "./CreatorBadge";
import { getSaoRoleBadge } from "./saoBadges";

interface FriendProfileModalProps {
  friend: FriendEntry | null;
  presence?: FriendRuntimePresence | null;
  inActiveCall: boolean;
  friendActiveRoom: ActiveRoomSummary | null;
  connected: boolean;
  onClose: () => void;
  onMessage: (userId: string) => void;
  onCall: (userId: string) => void;
  onJoinRoom: (roomId: string) => void;
  onCopied?: (message: string) => void;
}

function resolveStatusBadge(
  status: FriendEntry["status"],
  lastSeenAt: number | null
): {
  dotClass: string;
  textClass: string;
  label: string;
} {
  switch (status) {
    case "online":
      return {
        dotClass: "bg-[#10b981]",
        textClass: "text-[#34d399]",
        label: "В сети",
      };
    case "in_call":
      return {
        dotClass: "bg-[#3b82f6]",
        textClass: "text-blue-300",
        label: "В звонке",
      };
    case "dnd":
      return {
        dotClass: "bg-red-500",
        textClass: "text-red-300",
        label: "Не беспокоить",
      };
    default:
      return {
        dotClass: "bg-zinc-600",
        textClass: "text-zinc-400",
        label: formatLastSeen(lastSeenAt),
      };
  }
}

export function FriendProfileModal({
  friend,
  presence,
  inActiveCall,
  friendActiveRoom,
  connected,
  onClose,
  onMessage,
  onCall,
  onJoinRoom,
  onCopied,
}: FriendProfileModalProps) {
  const [copiedId, setCopiedId] = useState(false);

  useEffect(() => {
    if (!friend) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [friend, onClose]);

  useEffect(() => {
    setCopiedId(false);
  }, [friend?.userId]);

  if (!friend) return null;

  const effectiveStatus = presence ? presence.status : friend.status;
  const effectiveLastSeenAt = presence ? presence.lastSeenAt : friend.lastSeenAt;
  const effectiveCurrentGame = presence
    ? (presence.currentGame ?? null)
    : (friend.currentGame ?? null);
  const statusInfo = resolveStatusBadge(effectiveStatus, effectiveLastSeenAt);
  const showGame =
    effectiveStatus !== "offline" && Boolean(effectiveCurrentGame);
  const hasSaoBadge = Boolean(getSaoRoleBadge(friend.nostrPubkey));

  const handleCopyId = async () => {
    const res = await writeClipboardText(
      friend.userId,
      "friend_profile_copy_id"
    );
    if (res.ok) {
      setCopiedId(true);
      onCopied?.(`ID ${friend.userId} скопирован`);
      window.setTimeout(() => setCopiedId(false), 1_600);
    } else {
      onCopied?.("Не удалось скопировать ID");
    }
  };

  return (
    <div
      onClick={onClose}
      className="safe-area-top safe-area-bottom fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="max-h-[90dvh] w-full max-w-sm overflow-y-auto rounded-2xl border border-white/[0.09] bg-[#14171c] shadow-2xl"
      >
        {/* Верхний баннер */}
        <div
          className="relative h-20 w-full"
          style={{
            background: `linear-gradient(135deg, ${friend.avatarColor}44 0%, #101318 100%)`,
          }}
        >
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть профиль"
            className="absolute right-2.5 top-2.5 flex h-10 w-10 items-center justify-center rounded-xl bg-black/65 text-zinc-300 transition-colors hover:bg-black/85 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Тело карточки */}
        <div className="-mt-11 px-5 pb-5">
          <div className="flex items-end justify-between">
            <div className="relative rounded-full ring-4 ring-[#14171c]">
              <UserAvatar
                nickname={friend.nickname}
                avatarColor={friend.avatarColor}
                avatarUrl={friend.avatarUrl}
                className="h-20 w-20 text-2xl"
              />
              <span
                className={`absolute bottom-0.5 right-0.5 h-4 w-4 rounded-full border-[3px] border-[#14171c] ${statusInfo.dotClass}`}
              />
            </div>
          </div>

          <div className="mt-3 min-w-0">
            <h3 className="truncate text-base font-semibold leading-snug text-zinc-100">
              {friend.nickname}
            </h3>

            <button
              type="button"
              onClick={() => void handleCopyId()}
              className="mt-0.5 inline-flex max-w-full items-center gap-1.5 font-mono text-xs text-zinc-400 transition hover:text-zinc-200"
              title="Скопировать ID друга"
            >
              <span className="truncate">{friend.userId}</span>
              {copiedId ? (
                <Check className="h-3 w-3 shrink-0 text-[#10b981]" />
              ) : (
                <Copy className="h-3 w-3 shrink-0 opacity-60" />
              )}
            </button>

            {hasSaoBadge && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <CreatorBadge pubkey={friend.nostrPubkey} />
              </div>
            )}

            {/* Статус и текущая игра */}
            <div className="mt-2.5 space-y-1.5">
              <div className="flex items-center gap-2 text-xs">
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${statusInfo.dotClass}`}
                />
                <span className={statusInfo.textClass}>{statusInfo.label}</span>
              </div>

              {showGame && effectiveCurrentGame && (
                <div className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-[#10b981]/30 bg-[#10b981]/10 px-2.5 py-1 text-xs font-medium text-emerald-200">
                  <Gamepad2 className="h-3.5 w-3.5 shrink-0 text-[#10b981]" />
                  <span className="truncate">
                    Играет в {effectiveCurrentGame}
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* О себе (Nostr kind: 0 about) */}
          <div className="mt-4 rounded-xl border border-white/[0.06] bg-[#0d0f12] p-3">
            <div className="text-[10px] font-medium uppercase tracking-wider text-zinc-500">
              О себе
            </div>
            <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-relaxed text-zinc-300">
              {friend.about && friend.about.trim().length > 0
                ? friend.about
                : "Пользователь пока не заполнил описание профиля."}
            </p>
          </div>

          {/* Быстрые действия */}
          <div className="mt-4 grid grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => {
                onMessage(friend.userId);
                onClose();
              }}
              className="inline-flex min-h-[42px] items-center justify-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.05] px-3 py-2 text-xs font-semibold text-zinc-100 transition hover:bg-white/[0.1]"
            >
              <MessageSquare className="h-4 w-4 text-[#3b82f6]" />
              Написать
            </button>

            {!inActiveCall && friendActiveRoom ? (
              <button
                type="button"
                disabled={!connected || friendActiveRoom.isFull}
                onClick={() => {
                  onJoinRoom(friendActiveRoom.roomId);
                  onClose();
                }}
                className="inline-flex min-h-[42px] items-center justify-center gap-2 rounded-xl bg-[#10b981] px-3 py-2 text-xs font-semibold text-[#051811] transition hover:bg-emerald-400 disabled:opacity-45"
              >
                <Phone className="h-4 w-4" />
                {friendActiveRoom.isFull ? "Заполнена (6/6)" : "Подключиться"}
              </button>
            ) : (
              <button
                type="button"
                disabled={!connected}
                onClick={() => {
                  onCall(friend.userId);
                  onClose();
                }}
                className="inline-flex min-h-[42px] items-center justify-center gap-2 rounded-xl bg-[#10b981] px-3 py-2 text-xs font-semibold text-[#051811] transition hover:bg-emerald-400 disabled:opacity-45"
              >
                <Phone className="h-4 w-4" />
                {inActiveCall ? "Пригласить" : "Позвонить"}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
