import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  Check,
  Copy,
  Gamepad2,
  LogOut,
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
import { CreatorBadge } from "../features/profile/CreatorBadge";
import { useAppStore } from "../store/useAppStore";
import type { FriendEntry, UserSelfStatus } from "../types/app";
import { USER_ID_REGEX } from "../types/signaling";
import { UserAvatar } from "./UserAvatar";

const SELF_STATUS_OPTIONS: Array<{
  id: UserSelfStatus;
  label: string;
  desc: string;
  dotClass: string;
}> = [
  {
    id: "online",
    label: "В сети",
    desc: "Обычный режим со звуком",
    dotClass: "bg-[#10b981]",
  },
  {
    id: "dnd",
    label: "Не беспокоить",
    desc: "Тихий режим без звуков",
    dotClass: "bg-red-500",
  },
  {
    id: "invisible",
    label: "Невидимый / Офлайн",
    desc: "Для друзей вы «Не в сети»",
    dotClass: "bg-zinc-500",
  },
];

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
      return "bg-red-500";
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
  const openFriendProfile = useAppStore((s) => s.openFriendProfile);
  const setSelfStatus = useAppStore((s) => s.setSelfStatus);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const setLogoutConfirmOpen = useAppStore((s) => s.setLogoutConfirmOpen);
  const pushToast = useAppStore((s) => s.pushToast);

  const [addOpen, setAddOpen] = useState(false);
  const [friendIdInput, setFriendIdInput] = useState("");
  const [copiedId, setCopiedId] = useState(false);
  const [statusMenuOpen, setStatusMenuOpen] = useState(false);
  const statusMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!statusMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        statusMenuRef.current &&
        !statusMenuRef.current.contains(e.target as Node)
      ) {
        setStatusMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setStatusMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [statusMenuOpen]);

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

  const handleSelectStatus = (next: UserSelfStatus) => {
    setSelfStatus(next);
    setStatusMenuOpen(false);
  };

  const selfDotClass =
    selfStatus === "invisible"
      ? "bg-zinc-500"
      : selfStatus === "dnd"
        ? "bg-red-500"
        : activeRoomId
          ? "bg-[#3b82f6]"
          : connectionState === "connected"
            ? "bg-[#10b981]"
            : "bg-zinc-600";

  const selfStatusTitle =
    SELF_STATUS_OPTIONS.find((opt) => opt.id === selfStatus)?.label ?? "В сети";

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
                  onClick={() => openFriendProfile(friend.userId)}
                  className="relative shrink-0"
                  title={`Профиль ${friend.nickname}`}
                >
                  <UserAvatar
                    nickname={friend.nickname}
                    avatarColor={friend.avatarColor}
                    avatarUrl={friend.avatarUrl}
                    className="h-8 w-8 text-xs"
                  />
                  <span
                    className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-[#14171c] ${statusDotClass(
                      friend.status
                    )}`}
                  />
                </button>

                <button
                  type="button"
                  onClick={() => openFriendProfile(friend.userId)}
                  className="min-w-0 flex-1 text-left"
                  title={`Открыть профиль ${friend.nickname}`}
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                    <span
                      className={`min-w-0 max-w-full truncate text-xs font-medium ${
                        isOnline ? "text-zinc-100" : "text-zinc-500"
                      }`}
                    >
                      {friend.nickname}
                    </span>
                    <CreatorBadge pubkey={friend.nostrPubkey} compact />
                    {unread > 0 && (
                      <span className="shrink-0 rounded-full bg-[#3b82f6] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-white">
                        {unread}
                      </span>
                    )}
                  </div>
                  {isOnline && friend.currentGame ? (
                    <div className="flex items-center gap-1 truncate text-[11px] text-emerald-400/90">
                      <Gamepad2 className="h-3 w-3 shrink-0" />
                      <span className="truncate">
                        Играет в {friend.currentGame}
                      </span>
                    </div>
                  ) : (
                    <div className="truncate text-[11px] text-zinc-500">
                      {statusLabel(friend.status)}
                    </div>
                  )}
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
        <div
          ref={statusMenuRef}
          className="relative border-t border-white/[0.06] bg-[#101318] p-3"
        >
          {/* Всплывающее меню выбора статуса пользователя */}
          {statusMenuOpen && (
            <div className="absolute bottom-full left-2.5 right-2.5 z-40 mb-2 overflow-hidden rounded-xl border border-white/[0.09] bg-[#14171c] p-1.5 shadow-2xl">
              <div className="px-2 py-1 text-[10px] font-medium uppercase tracking-wider text-zinc-500">
                Статус в сети
              </div>
              {SELF_STATUS_OPTIONS.map((opt) => {
                const active = selfStatus === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => handleSelectStatus(opt.id)}
                    className={`flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left transition ${
                      active
                        ? "bg-white/[0.08] text-zinc-100"
                        : "text-zinc-300 hover:bg-white/[0.05]"
                    }`}
                  >
                    <span
                      className={`mt-1 h-2.5 w-2.5 shrink-0 rounded-full ${opt.dotClass}`}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between text-xs font-medium">
                        <span>{opt.label}</span>
                        {active && <Check className="h-3.5 w-3.5 text-[#10b981]" />}
                      </div>
                      <div className="text-[10px] text-zinc-500">{opt.desc}</div>
                    </div>
                  </button>
                );
              })}

              <div className="my-1 border-t border-white/[0.06]" />
              <button
                type="button"
                onClick={() => {
                  setStatusMenuOpen(false);
                  setLogoutConfirmOpen(true);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-xs font-medium text-red-400 transition hover:bg-red-500/15 hover:text-red-300"
              >
                <LogOut className="h-3.5 w-3.5 shrink-0" />
                <span>Выйти из профиля</span>
              </button>
            </div>
          )}

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setStatusMenuOpen((v) => !v)}
              title={`Статус: ${selfStatusTitle} (нажмите для смены)`}
              className="relative shrink-0 rounded-full transition hover:opacity-90"
            >
              <UserAvatar
                nickname={profile.nickname}
                avatarColor={profile.avatarColor}
                avatarUrl={profile.avatarUrl}
                className="h-9 w-9 text-xs"
              />
              <span
                className={`absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-[#101318] ${selfDotClass}`}
              />
            </button>

            <div className="min-w-0 flex-1">
              <button
                type="button"
                onClick={() => setStatusMenuOpen((v) => !v)}
                className="flex w-full min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-left text-xs font-semibold text-zinc-100 transition hover:text-white"
                title={`Статус: ${selfStatusTitle}`}
              >
                <span className="min-w-0 max-w-full truncate">
                  {profile.nickname}
                </span>
                <CreatorBadge pubkey={profile.nostrPubkey} compact />
              </button>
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
