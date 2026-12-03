import { MessageSquare, PhoneCall, UserCog, Users } from "lucide-react";

export type MobileTabId = "friends" | "comms" | "profile";

interface MobileTabBarProps {
  activeTab: MobileTabId;
  onSelectTab: (tab: MobileTabId) => void;
  unreadTotal: number;
  inActiveCall: boolean;
  onlineFriendsCount: number;
  incomingRequestsCount?: number;
  hasUpdate?: boolean;
}

/**
 * Нижняя мобильная панель вкладок для экранов < 768px:
 * «Друзья», «Чаты / Звонок», «Профиль / Настройки» с безопасным нижним отступом смартфона.
 */
export function MobileTabBar({
  activeTab,
  onSelectTab,
  unreadTotal,
  inActiveCall,
  onlineFriendsCount,
  incomingRequestsCount = 0,
  hasUpdate = false,
}: MobileTabBarProps) {
  const tabs: Array<{
    id: MobileTabId;
    label: string;
    icon: typeof Users;
    badge?: number;
    pulseGreen?: boolean;
    updateDot?: boolean;
    subtleCount?: number;
  }> = [
    {
      id: "friends",
      label: "Друзья",
      icon: Users,
      badge: incomingRequestsCount > 0 ? incomingRequestsCount : undefined,
      subtleCount:
        incomingRequestsCount === 0 && onlineFriendsCount > 0
          ? onlineFriendsCount
          : undefined,
    },
    {
      id: "comms",
      label: "Чаты / Звонок",
      icon: inActiveCall ? PhoneCall : MessageSquare,
      badge: unreadTotal > 0 ? unreadTotal : undefined,
      pulseGreen: inActiveCall,
    },
    {
      id: "profile",
      label: "Профиль / Настройки",
      icon: UserCog,
      updateDot: hasUpdate,
    },
  ];

  return (
    <nav
      aria-label="Мобильная навигация"
      className="safe-area-bottom shrink-0 border-t border-white/[0.08] bg-[#101318]/95 backdrop-blur-md"
    >
      <div className="grid grid-cols-3 px-1.5 pt-1.5 pb-1">
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => onSelectTab(tab.id)}
              className={`relative flex min-h-[52px] flex-col items-center justify-center gap-1 rounded-xl px-1 py-1.5 transition ${
                active
                  ? "bg-[#3b82f6]/15 text-blue-300"
                  : "text-zinc-400 active:bg-white/[0.06]"
              }`}
            >
              <span className="relative flex items-center justify-center">
                <Icon
                  className={`h-5 w-5 ${
                    tab.pulseGreen
                      ? "text-[#10b981]"
                      : active
                        ? "text-[#3b82f6]"
                        : "text-zinc-400"
                  }`}
                />
                {tab.pulseGreen && (
                  <span className="absolute -right-1.5 -top-1 h-2.5 w-2.5 animate-pulse rounded-full bg-[#10b981] ring-2 ring-[#101318]" />
                )}
                {tab.updateDot && (
                  <span className="pointer-events-none absolute -right-1.5 -top-1 flex h-2.5 w-2.5">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#10b981] opacity-75" />
                    <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-[#10b981] ring-2 ring-[#101318]" />
                  </span>
                )}
                {tab.badge !== undefined && (
                  <span className="absolute -right-3 -top-1.5 flex min-w-[18px] items-center justify-center rounded-full bg-[#3b82f6] px-1 text-[10px] font-bold text-white">
                    {tab.badge > 99 ? "99+" : tab.badge}
                  </span>
                )}
                {!tab.badge && !tab.pulseGreen && tab.subtleCount !== undefined && (
                  <span className="absolute -right-2.5 -top-1 rounded-full bg-[#10b981]/20 px-1 text-[9px] font-semibold text-[#34d399]">
                    {tab.subtleCount}
                  </span>
                )}
              </span>
              <span className="max-w-full truncate text-[10px] font-medium leading-tight">
                {tab.label}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
