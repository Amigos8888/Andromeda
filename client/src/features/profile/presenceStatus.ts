import type { FriendEntry, UserSelfStatus } from "../../types/app";

export const SELF_STATUS_OPTIONS: Array<{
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

export function statusRank(status: FriendEntry["status"]): number {
  if (status === "in_call") return 0;
  if (status === "online") return 1;
  if (status === "dnd") return 2;
  return 3;
}

export function statusDotClass(status: FriendEntry["status"]): string {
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

export function statusLabel(status: FriendEntry["status"]): string {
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
