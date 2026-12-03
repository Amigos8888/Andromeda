import { Check, Clock, Inbox, Loader2, Send, X } from "lucide-react";
import { UserAvatar } from "../../components/UserAvatar";
import { useAppStore } from "../../store/useAppStore";
import { CreatorBadge } from "../profile/CreatorBadge";

export type FriendsSectionTab = "friends" | "incoming" | "outgoing";

export interface FriendsSectionTabsProps {
  activeTab: FriendsSectionTab;
  onSelectTab: (tab: FriendsSectionTab) => void;
  friendsCount: number;
  incomingCount: number;
  outgoingCount: number;
  mobileMode?: boolean;
}

/**
 * Компактные вкладки «Друзья», «Входящие» и «Исходящие» с бейджем-счётчиком,
 * адаптированные как под десктопный Sidebar (240px), так и под Android (390x844).
 */
export function FriendsSectionTabs({
  activeTab,
  onSelectTab,
  friendsCount,
  incomingCount,
  outgoingCount,
  mobileMode = false,
}: FriendsSectionTabsProps) {
  const tabs: Array<{
    id: FriendsSectionTab;
    label: string;
    count: number;
    highlightBadge?: boolean;
  }> = [
    { id: "friends", label: "Друзья", count: friendsCount },
    {
      id: "incoming",
      label: "Входящие",
      count: incomingCount,
      highlightBadge: incomingCount > 0,
    },
    { id: "outgoing", label: "Исходящие", count: outgoingCount },
  ];

  return (
    <div
      role="tablist"
      aria-label="Разделы друзей и заявок"
      data-testid="friends-section-tabs"
      className={
        mobileMode
          ? "grid grid-cols-3 gap-1 border-t border-white/[0.06] bg-[#101318] px-3 py-2"
          : "mt-2 grid grid-cols-3 gap-1 rounded-lg bg-[#0d0f12] p-0.5"
      }
    >
      {tabs.map((tab) => {
        const active = activeTab === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={active}
            data-testid={`friends-tab-${tab.id}`}
            onClick={() => onSelectTab(tab.id)}
            className={`relative flex min-w-0 items-center justify-center gap-1 rounded-md font-medium transition ${
              mobileMode
                ? "min-h-[38px] px-1.5 text-[11px]"
                : "px-1 py-1 text-[10px]"
            } ${
              active
                ? "bg-white/[0.1] text-zinc-100 shadow-sm"
                : "text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200"
            }`}
          >
            <span className="truncate">{tab.label}</span>
            {tab.highlightBadge ? (
              <span
                data-testid={`friends-tab-badge-${tab.id}`}
                className="shrink-0 rounded-full bg-[#10b981] px-1.5 py-0.5 font-mono text-[9px] font-bold leading-none text-[#051811]"
              >
                {tab.count > 99 ? "99+" : tab.count}
              </span>
            ) : tab.id === "outgoing" && tab.count > 0 ? (
              <span
                data-testid={`friends-tab-badge-${tab.id}`}
                className="shrink-0 rounded-full bg-white/[0.1] px-1.5 py-0.5 font-mono text-[9px] font-semibold leading-none text-zinc-300"
              >
                {tab.count > 99 ? "99+" : tab.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export interface FriendRequestsListProps {
  mode: "incoming" | "outgoing";
  mobileMode?: boolean;
}

export function FriendRequestsList({
  mode,
  mobileMode = false,
}: FriendRequestsListProps) {
  const incomingFriendRequests = useAppStore((s) => s.incomingFriendRequests);
  const outgoingFriendRequests = useAppStore((s) => s.outgoingFriendRequests);
  const friendActionInFlight = useAppStore((s) => s.friendActionInFlight);
  const acceptFriendRequest = useAppStore((s) => s.acceptFriendRequest);
  const rejectFriendRequest = useAppStore((s) => s.rejectFriendRequest);
  const cancelOutgoingFriendRequest = useAppStore(
    (s) => s.cancelOutgoingFriendRequest
  );

  const items =
    mode === "incoming" ? incomingFriendRequests : outgoingFriendRequests;

  if (items.length === 0) {
    return (
      <div
        data-testid={`friend-requests-empty-${mode}`}
        className={
          mobileMode
            ? "mt-8 rounded-2xl border border-white/[0.06] bg-[#14171c] p-6 text-center"
            : "mt-8 px-3 text-center"
        }
      >
        <div className="mx-auto flex h-9 w-9 items-center justify-center rounded-xl bg-white/[0.04] text-zinc-500">
          {mode === "incoming" ? (
            <Inbox className="h-4 w-4" />
          ) : (
            <Send className="h-4 w-4" />
          )}
        </div>
        <p className="mt-2.5 text-xs font-medium text-zinc-400">
          {mode === "incoming"
            ? "Нет входящих заявок"
            : "Нет исходящих заявок"}
        </p>
        <p className="mt-1 text-[11px] text-zinc-500">
          {mode === "incoming"
            ? "Новые заявки в друзья появятся здесь автоматически."
            : "Найдите пользователя по позывному Ник#цифры, чтобы отправить заявку."}
        </p>
      </div>
    );
  }

  return (
    <div
      data-testid={`friend-requests-list-${mode}`}
      className={mobileMode ? "space-y-2.5" : "space-y-1.5"}
    >
      {items.map((req) => {
        const busy = Boolean(friendActionInFlight[req.peerPubkey]);
        return (
          <div
            key={req.peerPubkey}
            data-testid={`friend-request-card-${mode}`}
            data-peer-userid={req.userId}
            className={
              mobileMode
                ? "rounded-2xl border border-white/[0.07] bg-[#14171c] p-3"
                : "rounded-xl border border-white/[0.06] bg-[#0d0f12] p-2.5"
            }
          >
            <div className="flex items-center gap-2.5">
              <UserAvatar
                nickname={req.nickname}
                avatarColor={req.avatarColor}
                avatarUrl={req.avatarUrl}
                className={mobileMode ? "h-10 w-10 text-xs" : "h-8 w-8 text-xs"}
              />
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 flex-wrap items-center gap-1">
                  <span className="truncate text-xs font-semibold text-zinc-100">
                    {req.nickname}
                  </span>
                  <CreatorBadge pubkey={req.peerPubkey} compact />
                </div>
                <div className="truncate font-mono text-[11px] text-zinc-400">
                  {req.userId}
                </div>
                {mode === "outgoing" && (
                  <div className="mt-0.5 flex items-center gap-1 text-[10px] text-amber-300/90">
                    <Clock className="h-3 w-3 shrink-0" />
                    <span className="truncate">
                      {req.queuedOffline
                        ? "Запрос отправлен (ждёт сеть)"
                        : "Запрос отправлен"}
                    </span>
                  </div>
                )}
              </div>
            </div>

            {mode === "incoming" ? (
              <div className="mt-2.5 grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void acceptFriendRequest(req.peerPubkey)}
                  data-testid="friend-request-accept-btn"
                  className={`inline-flex items-center justify-center gap-1 rounded-lg bg-[#10b981] font-semibold text-[#051811] transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50 ${
                    mobileMode
                      ? "min-h-[42px] px-3 text-xs"
                      : "py-1.5 px-2 text-[11px]"
                  }`}
                >
                  {busy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Check className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span className="truncate">Принять</span>
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void rejectFriendRequest(req.peerPubkey)}
                  data-testid="friend-request-reject-btn"
                  className={`inline-flex items-center justify-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.04] font-medium text-zinc-300 transition hover:bg-red-500/15 hover:text-red-300 disabled:cursor-not-allowed disabled:opacity-50 ${
                    mobileMode
                      ? "min-h-[42px] px-3 text-xs"
                      : "py-1.5 px-2 text-[11px]"
                  }`}
                >
                  <X className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">Отклонить</span>
                </button>
              </div>
            ) : (
              <div className="mt-2.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void cancelOutgoingFriendRequest(req.peerPubkey)
                  }
                  data-testid="friend-request-cancel-btn"
                  className={`flex w-full items-center justify-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.04] font-medium text-zinc-300 transition hover:bg-red-500/15 hover:text-red-300 disabled:cursor-not-allowed disabled:opacity-50 ${
                    mobileMode
                      ? "min-h-[42px] px-3 text-xs"
                      : "py-1.5 px-2 text-[11px]"
                  }`}
                >
                  {busy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <X className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span className="truncate">Отменить заявку</span>
                </button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
