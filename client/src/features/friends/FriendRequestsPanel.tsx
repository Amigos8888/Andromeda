import { Check, Inbox, Loader2, X } from "lucide-react";
import { UserAvatar } from "../../components/UserAvatar";
import { useAppStore } from "../../store/useAppStore";
import { CreatorBadge } from "../profile/CreatorBadge";

export type FriendsSectionTab = "friends" | "incoming";

export interface FriendsSectionTabsProps {
  activeTab: FriendsSectionTab;
  onSelectTab: (tab: FriendsSectionTab) => void;
  friendsCount: number;
  incomingCount: number;
}

/**
 * Компактный переключатель из 2 вкладок «Друзья» и «Заявки» на всю ширину
 * с бейджем-счётчиком входящих заявок для боковой панели Sidebar (240px).
 */
export function FriendsSectionTabs({
  activeTab,
  onSelectTab,
  friendsCount,
  incomingCount,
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
      label: "Заявки",
      count: incomingCount,
      highlightBadge: incomingCount > 0,
    },
  ];

  return (
    <div
      role="tablist"
      aria-label="Разделы друзей и заявок"
      data-testid="friends-section-tabs"
      className="mt-2 grid grid-cols-2 gap-1 rounded-lg bg-[#0d0f12] p-0.5"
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
            className={`relative flex min-w-0 items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-[11px] font-medium transition ${
              active
                ? "bg-white/[0.1] text-zinc-100 shadow-sm"
                : "text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200"
            }`}
          >
            <span className="truncate">{tab.label}</span>
            {tab.highlightBadge && (
              <span
                data-testid={`friends-tab-badge-${tab.id}`}
                className="shrink-0 rounded-full bg-[#10b981] px-1.5 py-0.5 font-mono text-[9px] font-bold leading-none text-[#051811]"
              >
                {tab.count > 99 ? "99+" : tab.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function FriendRequestsList() {
  const incomingFriendRequests = useAppStore((s) => s.incomingFriendRequests);
  const friendActionInFlight = useAppStore((s) => s.friendActionInFlight);
  const acceptFriendRequest = useAppStore((s) => s.acceptFriendRequest);
  const rejectFriendRequest = useAppStore((s) => s.rejectFriendRequest);

  if (incomingFriendRequests.length === 0) {
    return (
      <div
        data-testid="friend-requests-empty-incoming"
        className="mt-8 px-3 text-center"
      >
        <div className="mx-auto flex h-9 w-9 items-center justify-center rounded-xl bg-white/[0.04] text-zinc-500">
          <Inbox className="h-4 w-4" />
        </div>
        <p className="mt-2.5 text-xs font-medium text-zinc-400">
          Нет входящих заявок
        </p>
        <p className="mt-1 text-[11px] text-zinc-500">
          Новые заявки в друзья появятся здесь автоматически.
        </p>
      </div>
    );
  }

  return (
    <div
      data-testid="friend-requests-list-incoming"
      className="space-y-1.5"
    >
      {incomingFriendRequests.map((req) => {
        const busy = Boolean(friendActionInFlight[req.peerPubkey]);
        return (
          <div
            key={req.peerPubkey}
            data-testid="friend-request-card-incoming"
            data-peer-userid={req.userId}
            className="rounded-xl border border-white/[0.06] bg-[#0d0f12] p-2.5"
          >
            <div className="flex items-center gap-2.5">
              <UserAvatar
                nickname={req.nickname}
                avatarColor={req.avatarColor}
                avatarUrl={req.avatarUrl}
                className="h-8 w-8 text-xs"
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
              </div>
            </div>

            <div className="mt-2.5 grid grid-cols-2 gap-1.5">
              <button
                type="button"
                disabled={busy}
                onClick={() => void acceptFriendRequest(req.peerPubkey)}
                data-testid="friend-request-accept-btn"
                className="inline-flex items-center justify-center gap-1 rounded-lg bg-[#10b981] px-2 py-1.5 text-[11px] font-semibold text-[#051811] transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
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
                className="inline-flex items-center justify-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.04] px-2 py-1.5 text-[11px] font-medium text-zinc-300 transition hover:bg-red-500/15 hover:text-red-300 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <X className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">Отклонить</span>
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
