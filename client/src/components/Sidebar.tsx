import { useState, type FormEvent } from "react";
import {
  Check,
  Copy,
  MessageSquare,
  Phone,
  Plus,
  RefreshCw,
  Settings,
  Trash2,
  UserPlus,
  Wifi,
  WifiOff,
} from "lucide-react";
import { useAppStore } from "../store/useAppStore";
import type { FriendEntry } from "../types/app";
import { USER_ID_REGEX } from "../types/signaling";
import { getInitials } from "../utils/identity";

function statusRank(status: FriendEntry["status"]): number {
  if (status === "in_call") return 0;
  if (status === "online") return 1;
  if (status === "dnd") return 2;
  return 3;
}

function statusDotClass(status: FriendEntry["status"]): string {
  switch (status) {
    case "online":
      return "bg-[#10b981]";
    case "in_call":
      return "bg-[#3b82f6]";
    case "dnd":
      return "bg-amber-500";
    default:
      return "bg-zinc-600";
  }
}

function statusLabel(status: FriendEntry["status"]): string {
  switch (status) {
    case "online":
      return "В сети";
    case "in_call":
      return "В звонке";
    case "dnd":
      return "Не беспокоить";
    default:
      return "Не в сети";
  }
}

export function Sidebar() {
  const profile = useAppStore((s) => s.profile);
  const appVersion = useAppStore((s) => s.appVersion);
  const selfStatus = useAppStore((s) => s.selfStatus);
  const friends = useAppStore((s) => s.friends);
  const connectionState = useAppStore((s) => s.connectionState);
  const relays = useAppStore((s) => s.relays);
  const activeRoomId = useAppStore((s) => s.activeRoomId);
  const participants = useAppStore((s) => s.participants);
  const unreadByChannel = useAppStore((s) => s.unreadByChannel);
  const activeChatChannel = useAppStore((s) => s.activeChatChannel);
  const chatOpen = useAppStore((s) => s.chatOpen);

  const addFriend = useAppStore((s) => s.addFriend);
  const removeFriend = useAppStore((s) => s.removeFriend);
  const refreshFriendsPresence = useAppStore((s) => s.refreshFriendsPresence);
  const startCall = useAppStore((s) => s.startCall);
  const inviteToCall = useAppStore((s) => s.inviteToCall);
  const openDmChat = useAppStore((s) => s.openDmChat);
  const updateProfile = useAppStore((s) => s.updateProfile);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const pushToast = useAppStore((s) => s.pushToast);

  const [addOpen, setAddOpen] = useState(false);
  const [friendIdInput, setFriendIdInput] = useState("");
  const [copiedId, setCopiedId] = useState(false);

  const connectedRelays = relays.filter((r) => r.status === "connected").length;
  const sortedFriends = [...friends].sort((a, b) => {
    const diff = statusRank(a.status) - statusRank(b.status);
    if (diff !== 0) return diff;
    return a.nickname.localeCompare(b.nickname, "ru");
  });

  const handleAddSubmit = (e: FormEvent) => {
    e.preventDefault();
    const cleaned = friendIdInput.trim();
    if (!USER_ID_REGEX.test(cleaned)) {
      pushToast("Введите ID в формате Ник#1234", "error");
      return;
    }
    addFriend(cleaned);
    setFriendIdInput("");
    setAddOpen(false);
  };

  const handleCopySelfId = async () => {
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

  const toggleDnd = () => {
    if (!profile) return;
    const next = selfStatus === "online" ? "dnd" : "online";
    updateProfile(profile.nickname, profile.avatarColor, next);
  };

  const onlineCount = friends.filter((f) => f.status !== "offline").length;

  return (
    <aside className="flex h-full w-[240px] shrink-0 flex-col border-r border-white/[0.06] bg-[#14171c]">
      <div className="flex h-14 items-center justify-between border-b border-white/[0.06] px-3.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-[#10b981] to-[#3b82f6] text-xs font-bold tracking-tight text-white shadow-sm">
            Λ
          </div>
          <div className="min-w-0 leading-tight">
            <div className="truncate text-[13px] font-semibold tracking-wider text-zinc-100">
              ANDROMEDA
            </div>
            <div className="font-mono text-[10px] text-zinc-500">
              v{appVersion}
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          title={`Бессерверная сеть Nostr: активно ${connectedRelays} из ${relays.length} релеев`}
          className="flex items-center gap-1.5 rounded-md border border-white/[0.06] bg-white/[0.03] px-2 py-1 text-[11px] font-medium transition hover:bg-white/[0.07]"
        >
          {connectionState === "connected" ? (
            <>
              <Wifi className="h-3 w-3 text-[#10b981]" />
              <span className="font-mono text-zinc-300">
                {connectedRelays}/{relays.length}
              </span>
            </>
          ) : connectionState === "connecting" ? (
            <>
              <span className="h-2 w-2 animate-pulse rounded-full bg-amber-400" />
              <span className="text-zinc-400">Сеть...</span>
            </>
          ) : (
            <>
              <WifiOff className="h-3 w-3 text-zinc-500" />
              <span className="text-zinc-400">Офлайн</span>
            </>
          )}
        </button>
      </div>

      <div className="px-3 pt-3 pb-2">
        <div className="flex items-center justify-between px-1">
          <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
            Друзья — {onlineCount}/{friends.length}
          </span>
          <div className="flex items-center gap-0.5">
            {friends.length > 0 && (
              <button
                type="button"
                onClick={refreshFriendsPresence}
                title="Обновить статусы друзей"
                className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-500 transition hover:bg-white/[0.06] hover:text-zinc-200"
              >
                <RefreshCw className="h-3 w-3" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setAddOpen((v) => !v)}
              title="Добавить друга по ID"
              className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
            >
              <UserPlus className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {addOpen && (
          <form onSubmit={handleAddSubmit} className="mt-2 flex gap-1.5">
            <input
              type="text"
              value={friendIdInput}
              onChange={(e) => setFriendIdInput(e.target.value)}
              placeholder="Rustem#7392"
              autoFocus
              className="w-full min-w-0 rounded-lg border border-white/[0.08] bg-[#0d0f12] px-2.5 py-1.5 text-xs text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-[#3b82f6]"
            />
            <button
              type="submit"
              className="flex shrink-0 items-center justify-center rounded-lg bg-[#3b82f6] px-2.5 text-white transition hover:bg-blue-500"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </form>
        )}
      </div>

      <div className="flex-1 space-y-0.5 overflow-y-auto px-2 pb-2">
        {sortedFriends.length === 0 ? (
          <div className="mt-8 px-3 text-center">
            <p className="text-xs text-zinc-500">Список друзей пуст</p>
            <button
              type="button"
              onClick={() => setAddOpen(true)}
              className="mt-2.5 inline-flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.03] px-3 py-1.5 text-xs text-zinc-300 transition hover:bg-white/[0.07]"
            >
              <UserPlus className="h-3.5 w-3.5 text-[#3b82f6]" />
              Добавить по ID
            </button>
          </div>
        ) : (
          sortedFriends.map((friend) => {
            const isOnline = friend.status !== "offline";
            const inSameCall =
              Boolean(activeRoomId) &&
              participants.some(
                (p) => p.userId.toLowerCase() === friend.userId.toLowerCase()
              );
            const unread = unreadByChannel[friend.userId] ?? 0;
            const isDmActive = chatOpen && activeChatChannel === friend.userId;

            return (
              <div
                key={friend.userId}
                className={`group flex items-center gap-2.5 rounded-lg px-2 py-2 transition ${
                  isDmActive ? "bg-white/[0.07]" : "hover:bg-white/[0.04]"
                }`}
              >
                <button
                  type="button"
                  onClick={() => openDmChat(friend.userId)}
                  className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-white"
                  style={{ backgroundColor: friend.avatarColor }}
                  title={`Личный P2P-чат с ${friend.nickname}`}
                >
                  {getInitials(friend.nickname)}
                  <span
                    className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-[#14171c] ${statusDotClass(
                      friend.status
                    )}`}
                  />
                </button>

                <button
                  type="button"
                  onClick={() => openDmChat(friend.userId)}
                  className="min-w-0 flex-1 text-left"
                >
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`truncate text-xs font-medium ${
                        isOnline ? "text-zinc-100" : "text-zinc-500"
                      }`}
                    >
                      {friend.nickname}
                    </span>
                    {unread > 0 && (
                      <span className="rounded-full bg-[#3b82f6] px-1.5 py-0.2 text-[10px] font-semibold text-white">
                        {unread}
                      </span>
                    )}
                  </div>
                  <div className="truncate text-[11px] text-zinc-500">
                    {statusLabel(friend.status)}
                  </div>
                </button>

                <div className="flex shrink-0 items-center gap-0.5">
                  {!inSameCall && (
                    <button
                      type="button"
                      disabled={connectionState !== "connected"}
                      onClick={() => {
                        if (activeRoomId) {
                          inviteToCall(friend.userId);
                        } else {
                          startCall([friend.userId]);
                        }
                      }}
                      title={
                        activeRoomId
                          ? "Пригласить в текущий звонок"
                          : isOnline
                            ? "Позвонить"
                            : "Попробовать позвонить"
                      }
                      className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
                        isOnline
                          ? "text-[#10b981] hover:bg-[#10b981]/15"
                          : "text-zinc-600 hover:bg-white/[0.06] hover:text-zinc-300"
                      }`}
                    >
                      {activeRoomId ? (
                        <Plus className="h-3.5 w-3.5" />
                      ) : (
                        <Phone className="h-3.5 w-3.5" />
                      )}
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => openDmChat(friend.userId)}
                    title="Личный P2P-чат"
                    className="hidden h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100 group-hover:flex"
                  >
                    <MessageSquare className="h-3.5 w-3.5" />
                  </button>

                  <button
                    type="button"
                    onClick={() => removeFriend(friend.userId)}
                    title="Удалить из списка"
                    className="hidden h-7 w-7 items-center justify-center rounded-md text-zinc-500 transition hover:bg-red-500/15 hover:text-red-400 group-hover:flex"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {profile && (
        <div className="border-t border-white/[0.06] bg-[#101318] p-3">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={toggleDnd}
              title={
                selfStatus === "online"
                  ? "В сети (кликните для «Не беспокоить»)"
                  : "Не беспокоить (кликните для «В сети»)"
              }
              className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-white transition hover:opacity-90"
              style={{ backgroundColor: profile.avatarColor }}
            >
              {getInitials(profile.nickname)}
              <span
                className={`absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-[#101318] ${
                  activeRoomId
                    ? "bg-[#3b82f6]"
                    : selfStatus === "dnd"
                      ? "bg-amber-500"
                      : connectionState === "connected"
                        ? "bg-[#10b981]"
                        : "bg-zinc-600"
                }`}
              />
            </button>

            <div className="min-w-0 flex-1">
              <div className="truncate text-xs font-semibold text-zinc-100">
                {profile.nickname}
              </div>
              <button
                type="button"
                onClick={() => void handleCopySelfId()}
                className="group/id mt-0.5 flex items-center gap-1 font-mono text-[11px] text-zinc-400 transition hover:text-zinc-200"
                title="Скопировать ваш ID"
              >
                <span className="truncate">{profile.userId}</span>
                {copiedId ? (
                  <Check className="h-3 w-3 shrink-0 text-[#10b981]" />
                ) : (
                  <Copy className="h-3 w-3 shrink-0 opacity-0 transition group-hover/id:opacity-100" />
                )}
              </button>
            </div>

            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              title="Настройки"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
            >
              <Settings className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}
