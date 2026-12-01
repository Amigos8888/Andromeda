import { useEffect, useState } from "react";
import {
  Check,
  Copy,
  Gamepad2,
  KeyRound,
  MessageSquare,
  Phone,
  X,
} from "lucide-react";
import { UserAvatar } from "../../components/UserAvatar";
import type { FriendEntry } from "../../types/app";
import { encodeNpub, formatLastSeen, shortenNpub } from "../../utils/identity";
import { CreatorBadge } from "./CreatorBadge";

interface FriendProfileModalProps {
  friend: FriendEntry | null;
  inActiveCall: boolean;
  connected: boolean;
  onClose: () => void;
  onMessage: (userId: string) => void;
  onCall: (userId: string) => void;
  onCopied?: (message: string) => void;
}

function resolveStatusBadge(friend: FriendEntry): {
  dotClass: string;
  textClass: string;
  label: string;
} {
  switch (friend.status) {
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
        label: formatLastSeen(friend.lastSeenAt),
      };
  }
}

export function FriendProfileModal({
  friend,
  inActiveCall,
  connected,
  onClose,
  onMessage,
  onCall,
  onCopied,
}: FriendProfileModalProps) {
  const [copiedNpub, setCopiedNpub] = useState(false);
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
    setCopiedNpub(false);
    setCopiedId(false);
  }, [friend?.userId]);

  if (!friend) return null;

  const npub = friend.nostrPubkey ? encodeNpub(friend.nostrPubkey) : "";
  const statusInfo = resolveStatusBadge(friend);
  const showGame = friend.status !== "offline" && Boolean(friend.currentGame);

  const handleCopyNpub = async () => {
    if (!npub) return;
    try {
      await navigator.clipboard.writeText(npub);
      setCopiedNpub(true);
      onCopied?.("Ключ npub скопирован");
      window.setTimeout(() => setCopiedNpub(false), 1_600);
    } catch {
      onCopied?.("Не удалось скопировать npub");
    }
  };

  const handleCopyId = async () => {
    try {
      await navigator.clipboard.writeText(friend.userId);
      setCopiedId(true);
      onCopied?.(`ID ${friend.userId} скопирован`);
      window.setTimeout(() => setCopiedId(false), 1_600);
    } catch {
      onCopied?.("Не удалось скопировать ID");
    }
  };

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-sm overflow-hidden rounded-2xl border border-white/[0.09] bg-[#14171c] shadow-2xl"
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
            className="absolute right-3 top-3 flex h-8 w-8 items-center justify-center rounded-lg bg-black/45 text-zinc-300 backdrop-blur-sm transition hover:bg-black/70 hover:text-white"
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

          <div className="mt-3">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="truncate text-base font-semibold text-zinc-100">
                {friend.nickname}
              </h3>
              <CreatorBadge pubkey={friend.nostrPubkey} />
            </div>

            <button
              type="button"
              onClick={() => void handleCopyId()}
              className="mt-0.5 inline-flex items-center gap-1.5 font-mono text-xs text-zinc-400 transition hover:text-zinc-200"
              title="Скопировать ID друга"
            >
              <span>{friend.userId}</span>
              {copiedId ? (
                <Check className="h-3 w-3 text-[#10b981]" />
              ) : (
                <Copy className="h-3 w-3 opacity-60" />
              )}
            </button>

            {/* Статус и текущая игра */}
            <div className="mt-2.5 space-y-1.5">
              <div className="flex items-center gap-2 text-xs">
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${statusInfo.dotClass}`}
                />
                <span className={statusInfo.textClass}>{statusInfo.label}</span>
              </div>

              {showGame && friend.currentGame && (
                <div className="inline-flex items-center gap-1.5 rounded-lg border border-[#10b981]/30 bg-[#10b981]/10 px-2.5 py-1 text-xs font-medium text-emerald-200">
                  <Gamepad2 className="h-3.5 w-3.5 shrink-0 text-[#10b981]" />
                  <span className="truncate">Играет в {friend.currentGame}</span>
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

          {/* Публичный ключ npub */}
          {npub && (
            <div className="mt-3 flex items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-[#0d0f12] px-3 py-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1 text-[10px] uppercase tracking-wider text-zinc-500">
                  <KeyRound className="h-3 w-3 text-[#3b82f6]" />
                  <span>Публичный ключ (npub)</span>
                </div>
                <div className="mt-0.5 truncate font-mono text-[11px] text-zinc-300">
                  {shortenNpub(npub)}
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleCopyNpub()}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 transition hover:bg-white/[0.08]"
              >
                {copiedNpub ? (
                  <>
                    <Check className="h-3 w-3 text-[#10b981]" />
                    Скопирован
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" />
                    Копировать
                  </>
                )}
              </button>
            </div>
          )}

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
          </div>
        </div>
      </div>
    </div>
  );
}
