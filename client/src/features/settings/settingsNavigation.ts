import {
  Cpu,
  Gamepad2,
  Globe,
  Info,
  Mic,
  Monitor,
  User,
  type LucideIcon,
} from "lucide-react";

export type SettingsTabId =
  | "profile"
  | "audio"
  | "video"
  | "overlay"
  | "network"
  | "system"
  | "about";

export interface SettingsNavItem {
  id: SettingsTabId;
  label: string;
  shortLabel: string;
  icon: LucideIcon;
  desktopOnly?: boolean;
}

export interface SettingsNavCategory {
  id: string;
  title: string;
  items: SettingsNavItem[];
}

/**
 * Единая структура навигации настроек Andromeda в стиле Discord (4 категории).
 * Используется в десктопном окне `SettingsModal.tsx` и мобильном экране `MobileProfileView.tsx`.
 */
export const SETTINGS_NAV_CATEGORIES: readonly SettingsNavCategory[] = [
  {
    id: "user",
    title: "НАСТРОЙКИ ПОЛЬЗОВАТЕЛЯ",
    items: [
      {
        id: "profile",
        label: "Профиль и аккаунт",
        shortLabel: "Профиль",
        icon: User,
      },
    ],
  },
  {
    id: "app",
    title: "НАСТРОЙКИ ПРИЛОЖЕНИЯ",
    items: [
      {
        id: "audio",
        label: "Звук и голос",
        shortLabel: "Звук и голос",
        icon: Mic,
      },
      {
        id: "video",
        label: "Видео и экран",
        shortLabel: "Видео и экран",
        icon: Monitor,
      },
      {
        id: "overlay",
        label: "Игровой оверлей",
        shortLabel: "Оверлей",
        icon: Gamepad2,
        desktopOnly: true,
      },
    ],
  },
  {
    id: "system",
    title: "СИСТЕМА И СЕТЬ",
    items: [
      {
        id: "network",
        label: "Сеть и релеи",
        shortLabel: "Сеть и релеи",
        icon: Globe,
      },
      {
        id: "system",
        label: "Система и диагностика",
        shortLabel: "Система",
        icon: Cpu,
      },
    ],
  },
  {
    id: "info",
    title: "ИНФОРМАЦИЯ",
    items: [
      {
        id: "about",
        label: "О приложении",
        shortLabel: "О приложении",
        icon: Info,
      },
    ],
  },
];

export function getVisibleSettingsCategories(
  hideDesktopOnly: boolean
): SettingsNavCategory[] {
  return SETTINGS_NAV_CATEGORIES.map((category) => ({
    ...category,
    items: category.items.filter((item) => !hideDesktopOnly || !item.desktopOnly),
  })).filter((category) => category.items.length > 0);
}

export function findSettingsNavItem(
  tabId: SettingsTabId
): { category: SettingsNavCategory; item: SettingsNavItem } | null {
  for (const category of SETTINGS_NAV_CATEGORIES) {
    const found = category.items.find((item) => item.id === tabId);
    if (found) {
      return { category, item: found };
    }
  }
  return null;
}
