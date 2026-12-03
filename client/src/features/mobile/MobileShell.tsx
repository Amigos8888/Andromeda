import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  Check,
  Copy,
  Gamepad2,
  MessageSquare,
  Phone,
  PhoneCall,
  PhoneIncoming,
  PhoneMissed,
  PhoneOutgoing,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserPlus,
  Wifi,
  WifiOff,
} from "lucide-react";
import { CallStage } from "../../components/CallStage";
import { ChatPanel } from "../../components/ChatPanel";
import { ControlDock } from "../../components/ControlDock";
import { UserAvatar } from "../../components/UserAvatar";
import { writeClipboardText } from "../../services/clipboardService";
import { useAppStore } from "../../store/useAppStore";
import { USER_ID_REGEX } from "../../types/signaling";
import { formatTimeShort } from "../../utils/identity";
import { formatCallLogSummary } from "../nostr/historySync";
import { CreatorBadge } from "../profile/CreatorBadge";
import {
  statusDotClass,
  statusLabel,
  statusRank,
} from "../profile/presenceStatus";
import {
  MobileProfileView,
  type MobileProfileSection,
} from "./MobileProfileView";
import { MobileTabBar, type MobileTabId } from "./MobileTabBar";

type MobileScreenMode = "tabs" | "dm" | "call" | "call_chat";

/**
 * Мобильная оболочка Andromeda для узких экранов (< 768px):
 * - Нижняя панель вкладок («Друзья», «Чаты / Звонок», «Профиль / Настройки»)
 * - При нажатии на друга открывается полноэкранный чат/звонок с крупной кнопкой «← Назад»
 * - Безопасные отступы смартфона (safe-area-inset-top / safe-area-inset-bottom)
 */
export function MobileShell() {
  const profile = useAppStore((s) => s.profile);
  const appVersion = useAppStore((s) => s.appVersion);
  const friends = useAppStore((s) => s.friends);
  const connectionState = useAppStore((s) => s.connectionState);
  const relays = useAppStore((s) => s.relays);
  const activeRoomId = useAppStore((s) => s.activeRoomId);
  const participants = useAppStore((s) => s.participants);
  const unreadByChannel = useAppStore((s) => s.unreadByChannel);
  const messagesByChannel = useAppStore((s) => s.messagesByChannel);
  const callLogs = useAppStore((s) => s.callLogs);
  const chatOpen = useAppStore((s) => s.chatOpen);
  const activeChatChannel = useAppStore((s) => s.activeChatChannel);
  const androidUpdateRelease = useAppStore((s) => s.androidUpdateRelease);

  const addFriend = useAppStore((s) => s.addFriend);
  const removeFriend = useAppStore((s) => s.removeFriend);
  const refreshFriendsPresence = useAppStore((s) => s.refreshFriendsPresence);
  const startCall = useAppStore((s) => s.startCall);
  const inviteToCall = useAppStore((s) => s.inviteToCall);
  const openDmChat = useAppStore((s) => s.openDmChat);
  const openFriendProfile = useAppStore((s) => s.openFriendProfile);
  const openCallChat = useAppStore((s) => s.openCallChat);
  const setChatOpen = useAppStore((s) => s.setChatOpen);
  const pushToast = useAppStore((s) => s.pushToast);

  const [activeTab, setActiveTab] = useState<MobileTabId>("friends");
  const [profileInitialSection, setProfileInitialSection] =
    useState<MobileProfileSection>("profile");
  const [screenMode, setScreenMode] = useState<MobileScreenMode>("tabs");
  const [addOpen, setAddOpen] = useState(false);
  const [friendIdInput, setFriendIdInput] = useState("");
  const [copiedId, setCopiedId] = useState(false);
  const prevRoomRef = useRef<string | null>(activeRoomId);

  // При начале или принятии звонка автоматически открываем полноэкранный экран звонка
  useEffect(() => {
    const prev = prevRoomRef.current;
    prevRoomRef.current = activeRoomId;
    if (!prev && activeRoomId) {
      setScreenMode("call");
    } else if (prev && !activeRoomId) {
      setScreenMode((current) =>
        current === "call" || current === "call_chat" ? "tabs" : current
      );
    }
  }, [activeRoomId]);

  // При открытии ЛС (в том числе из FriendProfileModal) переключаем мобильный экран в полноэкранный DM
  useEffect(() => {
    if (chatOpen && activeChatChannel && activeChatChannel !== "call") {
      setScreenMode("dm");
    }
  }, [chatOpen, activeChatChannel]);

  const connectedRelays = relays.filter((r) => r.status === "connected").length;
  const onlineFriends = friends.filter((f) => f.status !== "offline");
  const sortedFriends = [...friends].sort((a, b) => {
    const diff = statusRank(a.status) - statusRank(b.status);
    if (diff !== 0) return diff;
    return a.nickname.localeCompare(b.nickname, "ru");
  });

  const unreadTotal = Object.values(unreadByChannel).reduce(
    (sum, n) => sum + (n > 0 ? n : 0),
    0
  );

  const handleOpenFriendDm = (friendUserId: string) => {
    openDmChat(friendUserId);
    setScreenMode("dm");
  };

  const handleCallFriend = (friendUserId: string) => {
    if (activeRoomId) {
      inviteToCall(friendUserId);
    } else {
      startCall([friendUserId]);
    }
    setScreenMode("call");
  };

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
    const res = await writeClipboardText(
      profile.userId,
      "mobile_shell_copy_user_id"
    );
    if (res.ok) {
      setCopiedId(true);
      pushToast(`ID ${profile.userId} скопирован`, "success");
      window.setTimeout(() => setCopiedId(false), 1_600);
    } else {
      pushToast("Не удалось скопировать ID", "error");
    }
  };

  // 1. Полноэкранный голосовой/видеозвонок (с крупной кнопкой «← Назад»)
  if (screenMode === "call" && activeRoomId) {
    return (
      <div className="flex min-h-0 flex-1 flex-col bg-[#0d0f12]">
        <CallStage
          mobileMode
          onMobileBack={() => {
            setScreenMode("tabs");
            setActiveTab("friends");
          }}
          onMobileOpenChat={() => {
            openCallChat();
            setScreenMode("call_chat");
          }}
        />
        <ControlDock mobileMode />
      </div>
    );
  }

  // 2. Полноэкранный чат звонка (с возвратом в экран звонка)
  if (screenMode === "call_chat" && activeRoomId) {
    return (
      <div className="flex min-h-0 flex-1 flex-col bg-[#14171c]">
        <ChatPanel
          mobileFullscreen
          onMobileBack={() => {
            setChatOpen(false);
            setScreenMode("call");
          }}
        />
      </div>
    );
  }

  // 3. Полноэкранный личный P2P-чат с другом (кнопка «← Назад» + кнопка «Позвонить»)
  if (screenMode === "dm") {
    const dmTargetId = activeChatChannel !== "call" ? activeChatChannel : null;
    return (
      <div className="flex min-h-0 flex-1 flex-col bg-[#14171c]">
        <ChatPanel
          mobileFullscreen
          onMobileBack={() => {
            setChatOpen(false);
            setScreenMode("tabs");
          }}
          onMobileCall={
            dmTargetId ? () => handleCallFriend(dmTargetId) : undefined
          }
        />
      </div>
    );
  }

  // 4. Основной экран с нижней панелью вкладок
  const friendsWithChats = sortedFriends.filter(
    (f) =>
      (messagesByChannel[f.userId]?.length ?? 0) > 0 ||
      (unreadByChannel[f.userId] ?? 0) > 0
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-x-hidden bg-[#0d0f12]">
      {/* Плашка возврата в активный звонок, если пользователь свернул его кнопкой «← Назад» */}
      {activeRoomId && (
        <button
          type="button"
          onClick={() => setScreenMode("call")}
          className="safe-area-top flex min-h-[44px] w-full shrink-0 items-center justify-between bg-[#10b981] px-4 py-2 text-xs font-semibold text-[#051811]"
        >
          <span className="flex items-center gap-2">
            <span className="h-2 w-2 animate-pulse rounded-full bg-[#051811]" />
            Активный звонок ({participants.length}/6)
          </span>
          <span className="rounded-lg bg-black/15 px-2.5 py-1 text-[11px]">
            Вернуться →
          </span>
        </button>
      )}

      {/* Вкладка 1: ДРУЗЬЯ */}
      {activeTab === "friends" && (
        <div className="flex min-h-0 flex-1 flex-col">
          <header
            className={`${
              activeRoomId ? "" : "safe-area-top"
            } shrink-0 border-b border-white/[0.06] bg-[#14171c]`}
          >
            <div className="flex h-14 items-center justify-between px-4">
              <div className="flex min-w-0 items-center gap-2.5">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-[#10b981] to-[#3b82f6] text-xs font-bold text-white shadow-sm">
                  Λ
                </div>
                <div className="min-w-0 leading-tight">
                  <div className="truncate text-sm font-semibold tracking-wider text-zinc-100">
                    ANDROMEDA
                  </div>
                  <div className="font-mono text-[10px] text-zinc-500">
                    v{appVersion} · Друзья {onlineFriends.length}/{friends.length}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setProfileInitialSection("network");
                    setActiveTab("profile");
                  }}
                  title="Состояние релеев Nostr"
                  className="flex min-h-[44px] items-center gap-1.5 rounded-xl border border-white/[0.06] bg-white/[0.03] px-2.5 text-xs font-medium"
                >
                  {connectionState === "connected" ? (
                    <>
                      <Wifi className="h-3.5 w-3.5 text-[#10b981]" />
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
                    <WifiOff className="h-3.5 w-3.5 text-zinc-500" />
                  )}
                </button>

                {friends.length > 0 && (
                  <button
                    type="button"
                    onClick={refreshFriendsPresence}
                    title="Обновить статусы друзей"
                    className="flex h-11 w-11 items-center justify-center rounded-xl border border-white/[0.06] bg-white/[0.03] text-zinc-300 active:bg-white/[0.08]"
                  >
                    <RefreshCw className="h-4 w-4" />
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setAddOpen((v) => !v)}
                  title="Добавить друга по ID"
                  className="flex h-11 w-11 items-center justify-center rounded-xl bg-[#3b82f6] text-white active:bg-blue-500"
                >
                  <UserPlus className="h-4 w-4" />
                </button>
              </div>
            </div>

            {addOpen && (
              <form
                onSubmit={handleAddSubmit}
                className="flex gap-2 border-t border-white/[0.06] px-4 py-3"
              >
                <input
                  type="text"
                  value={friendIdInput}
                  onChange={(e) => setFriendIdInput(e.target.value)}
                  placeholder="Ник#1234"
                  autoFocus
                  className="min-h-[44px] min-w-0 flex-1 rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3.5 text-sm text-zinc-100 placeholder-zinc-500 outline-none focus:border-[#3b82f6]"
                />
                <button
                  type="submit"
                  className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl bg-[#3b82f6] px-4 text-xs font-semibold text-white"
                >
                  <Plus className="h-4 w-4" />
                </button>
              </form>
            )}
          </header>

          <div className="flex-1 space-y-2 overflow-y-auto p-3">
            {sortedFriends.length === 0 ? (
              <div className="mt-10 rounded-2xl border border-white/[0.06] bg-[#14171c] p-6 text-center">
                <p className="text-sm font-medium text-zinc-200">
                  Список друзей пока пуст
                </p>
                <p className="mt-1 text-xs text-zinc-500">
                  Нажмите «+» сверху, чтобы добавить друга по его ID, или
                  дождитесь синхронизации контактов из Nostr.
                </p>
                <button
                  type="button"
                  onClick={() => setAddOpen(true)}
                  className="mt-4 inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[#3b82f6] px-4 text-xs font-semibold text-white"
                >
                  <UserPlus className="h-4 w-4" />
                  Добавить друга по ID
                </button>
              </div>
            ) : (
              sortedFriends.map((friend) => {
                const isOnline = friend.status !== "offline";
                const inSameCall =
                  Boolean(activeRoomId) &&
                  participants.some(
                    (p) =>
                      p.userId.toLowerCase() === friend.userId.toLowerCase()
                  );
                const unread = unreadByChannel[friend.userId] ?? 0;

                return (
                  <div
                    key={friend.userId}
                    className="flex min-h-[64px] items-center gap-3 rounded-2xl border border-white/[0.06] bg-[#14171c] px-3 py-2"
                  >
                    <button
                      type="button"
                      onClick={() => openFriendProfile(friend.userId)}
                      className="flex min-w-0 flex-1 items-center gap-3 text-left"
                    >
                      <div className="relative shrink-0">
                        <UserAvatar
                          nickname={friend.nickname}
                          avatarColor={friend.avatarColor}
                          avatarUrl={friend.avatarUrl}
                          className="h-11 w-11 text-sm"
                        />
                        <span
                          className={`absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-[#14171c] ${statusDotClass(
                            friend.status
                          )}`}
                        />
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                          <span
                            className={`min-w-0 max-w-full truncate text-sm font-medium ${
                              isOnline ? "text-zinc-100" : "text-zinc-400"
                            }`}
                          >
                            {friend.nickname}
                          </span>
                          <CreatorBadge pubkey={friend.nostrPubkey} compact />
                          {unread > 0 && (
                            <span className="shrink-0 rounded-full bg-[#3b82f6] px-2 py-0.5 text-[10px] font-bold leading-none text-white">
                              {unread}
                            </span>
                          )}
                        </div>
                        {isOnline && friend.currentGame ? (
                          <div className="flex items-center gap-1 truncate text-xs text-emerald-400/90">
                            <Gamepad2 className="h-3.5 w-3.5 shrink-0" />
                            <span className="truncate">
                              Играет в {friend.currentGame}
                            </span>
                          </div>
                        ) : (
                          <div className="truncate text-xs text-zinc-500">
                            {statusLabel(friend.status)}
                          </div>
                        )}
                      </div>
                    </button>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => handleOpenFriendDm(friend.userId)}
                        title="Написать"
                        className="flex h-11 w-11 items-center justify-center rounded-xl border border-white/[0.06] bg-white/[0.03] text-zinc-300 active:bg-white/[0.08]"
                      >
                        <MessageSquare className="h-4 w-4" />
                      </button>
                      {!inSameCall && (
                        <button
                          type="button"
                          disabled={connectionState !== "connected"}
                          onClick={() => handleCallFriend(friend.userId)}
                          title={
                            activeRoomId
                              ? "Пригласить в звонок"
                              : "Позвонить"
                          }
                          className={`flex h-11 w-11 items-center justify-center rounded-xl border transition disabled:opacity-40 ${
                            isOnline
                              ? "border-[#10b981]/30 bg-[#10b981]/15 text-[#10b981] active:bg-[#10b981]/25"
                              : "border-white/[0.06] bg-white/[0.03] text-zinc-500"
                          }`}
                        >
                          {activeRoomId ? (
                            <Plus className="h-5 w-5" />
                          ) : (
                            <Phone className="h-5 w-5" />
                          )}
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => removeFriend(friend.userId)}
                        title="Удалить из списка"
                        className="flex h-11 w-11 items-center justify-center rounded-xl border border-white/[0.06] bg-white/[0.03] text-zinc-500 active:bg-red-500/15 active:text-red-400"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* Вкладка 2: ЧАТЫ / ЗВОНОК */}
      {activeTab === "comms" && (
        <div className="flex min-h-0 flex-1 flex-col">
          <header
            className={`${
              activeRoomId ? "" : "safe-area-top"
            } shrink-0 border-b border-white/[0.06] bg-[#14171c] px-4 py-3.5`}
          >
            <h1 className="text-sm font-semibold text-zinc-100">
              Чаты и звонки
            </h1>
            <p className="mt-0.5 text-[11px] text-zinc-500">
              Прямая P2P-связь и личные сообщения с шифрованием NIP-44
            </p>
          </header>

          <div className="flex-1 space-y-4 overflow-y-auto p-4">
            {/* Если звонок активен — крупная кнопка возврата в комнату */}
            {activeRoomId && (
              <div className="rounded-2xl border border-[#10b981]/35 bg-[#10b981]/10 p-4">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2 text-sm font-semibold text-emerald-200">
                      <PhoneCall className="h-4 w-4 text-[#10b981]" />
                      Звонок активен
                    </div>
                    <p className="mt-0.5 text-xs text-emerald-200/75">
                      Участников в комнате: {participants.length} / 6
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setScreenMode("call")}
                    className="min-h-[44px] shrink-0 rounded-xl bg-[#10b981] px-4 text-xs font-semibold text-[#051811]"
                  >
                    Открыть звонок
                  </button>
                </div>
              </div>
            )}

            {/* Карточка готовности к звонкам и постоянного ID */}
            <div className="rounded-2xl border border-white/[0.06] bg-[#14171c] p-5 text-center">
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-[#10b981]/20 to-[#3b82f6]/20 ring-1 ring-white/[0.08]">
                <ShieldCheck className="h-5 w-5 text-[#10b981]" />
              </div>
              <h2 className="mt-3 text-base font-semibold text-zinc-100">
                Andromeda готова к звонкам
              </h2>
              {profile && (
                <div className="mt-4 flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3.5 py-2.5">
                  <div className="min-w-0 text-left">
                    <div className="text-[10px] uppercase tracking-wider text-zinc-500">
                      Ваш постоянный ID
                    </div>
                    <div className="truncate font-mono text-xs font-semibold text-zinc-100">
                      {profile.userId}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopySelfId()}
                    className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-xl bg-[#3b82f6] px-3.5 text-xs font-medium text-white"
                  >
                    {copiedId ? (
                      <>
                        <Check className="h-4 w-4" />
                        Скопировано
                      </>
                    ) : (
                      <>
                        <Copy className="h-4 w-4" />
                        Копировать
                      </>
                    )}
                  </button>
                </div>
              )}

              {onlineFriends.length > 0 && (
                <div className="mt-4">
                  <div className="mb-2 text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                    Позвонить другу в сети
                  </div>
                  <div className="flex flex-wrap justify-center gap-2">
                    {onlineFriends.slice(0, 6).map((friend) => (
                      <button
                        key={friend.userId}
                        type="button"
                        onClick={() => handleCallFriend(friend.userId)}
                        className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3.5 text-xs font-medium text-zinc-200 active:border-[#10b981]/50"
                      >
                        <UserAvatar
                          nickname={friend.nickname}
                          avatarColor={friend.avatarColor}
                          avatarUrl={friend.avatarUrl}
                          className="h-6 w-6 text-[10px]"
                        />
                        <span>{friend.nickname}</span>
                        <Phone className="h-3.5 w-3.5 text-[#10b981]" />
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Активные личные чаты */}
            <div className="space-y-2">
              <div className="px-1 text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                Личные P2P-чаты
              </div>
              {friendsWithChats.length === 0 ? (
                <div className="rounded-2xl border border-white/[0.06] bg-[#14171c] px-4 py-5 text-center text-xs text-zinc-500">
                  Нажмите на любого друга во вкладке «Друзья», чтобы открыть
                  личный P2P-чат или позвонить.
                </div>
              ) : (
                friendsWithChats.map((friend) => {
                  const msgs = messagesByChannel[friend.userId] ?? [];
                  const lastMsg = msgs[msgs.length - 1];
                  const unread = unreadByChannel[friend.userId] ?? 0;
                  return (
                    <button
                      key={friend.userId}
                      type="button"
                      onClick={() => handleOpenFriendDm(friend.userId)}
                      className="flex min-h-[60px] w-full items-center gap-3 rounded-2xl border border-white/[0.06] bg-[#14171c] px-3.5 py-2.5 text-left active:bg-white/[0.05]"
                    >
                      <UserAvatar
                        nickname={friend.nickname}
                        avatarColor={friend.avatarColor}
                        avatarUrl={friend.avatarUrl}
                        className="h-10 w-10 text-xs"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-sm font-medium text-zinc-100">
                            {friend.nickname}
                          </span>
                          {unread > 0 && (
                            <span className="rounded-full bg-[#3b82f6] px-2 py-0.5 text-[10px] font-bold text-white">
                              {unread}
                            </span>
                          )}
                        </div>
                        <div className="truncate text-xs text-zinc-500">
                          {lastMsg?.text ||
                            (lastMsg?.attachment
                              ? `Файл: ${lastMsg.attachment.name}`
                              : "Открыть чат")}
                        </div>
                      </div>
                      <MessageSquare className="h-4 w-4 shrink-0 text-zinc-500" />
                    </button>
                  );
                })
              )}
            </div>

            {/* Синхронизированная история звонков (ПК ↔ Android) */}
            {callLogs.length > 0 && (
              <div className="space-y-2">
                <div className="px-1 text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                  История звонков
                </div>
                <div className="space-y-1.5">
                  {callLogs.slice(0, 10).map((entry) => {
                    const isMissed =
                      entry.outcome === "missed" || entry.outcome === "declined";
                    return (
                      <div
                        key={entry.id}
                        className="flex items-center gap-3 rounded-2xl border border-white/[0.06] bg-[#14171c] px-3.5 py-2.5"
                      >
                        <div
                          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                            isMissed
                              ? "bg-red-500/15 text-red-400"
                              : entry.direction === "incoming"
                                ? "bg-[#10b981]/15 text-[#10b981]"
                                : "bg-[#3b82f6]/15 text-[#3b82f6]"
                          }`}
                        >
                          {isMissed ? (
                            <PhoneMissed className="h-4 w-4" />
                          ) : entry.direction === "incoming" ? (
                            <PhoneIncoming className="h-4 w-4" />
                          ) : (
                            <PhoneOutgoing className="h-4 w-4" />
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-sm font-medium text-zinc-100">
                              {entry.peerName}
                            </span>
                            <span className="shrink-0 font-mono text-[10px] text-zinc-500">
                              {formatTimeShort(entry.startedAt)}
                            </span>
                          </div>
                          <div className="truncate text-xs text-zinc-500">
                            {formatCallLogSummary(entry)}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={connectionState !== "connected"}
                          onClick={() => handleCallFriend(entry.peerId)}
                          title="Перезвонить"
                          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-white/[0.06] bg-white/[0.03] text-[#10b981] active:bg-[#10b981]/20 disabled:opacity-40"
                        >
                          <Phone className="h-4 w-4" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Вкладка 3: ПРОФИЛЬ / НАСТРОЙКИ */}
      {activeTab === "profile" && (
        <MobileProfileView initialSection={profileInitialSection} />
      )}

      {/* Нижняя панель вкладок */}
      <MobileTabBar
        activeTab={activeTab}
        onSelectTab={(tab) => {
          if (tab === "profile") {
            setProfileInitialSection("profile");
          }
          setActiveTab(tab);
        }}
        unreadTotal={unreadTotal}
        inActiveCall={Boolean(activeRoomId)}
        onlineFriendsCount={onlineFriends.length}
        hasUpdate={Boolean(androidUpdateRelease)}
      />
    </div>
  );
}
