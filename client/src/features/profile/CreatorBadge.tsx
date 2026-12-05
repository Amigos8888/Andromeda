import { memo } from "react";
import { Crown, Shield } from "lucide-react";
import { getSaoRoleBadge } from "./saoBadges";

interface CreatorBadgeProps {
  pubkey?: string | null;
  compact?: boolean;
}

export const CreatorBadge = memo(function CreatorBadge({ pubkey, compact = false }: CreatorBadgeProps) {
  const badge = getSaoRoleBadge(pubkey);
  if (!badge) return null;

  if (badge.id === "game_master") {
    return (
      <span
        title={badge.title}
        className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-amber-400/50 bg-gradient-to-r from-amber-500/25 via-yellow-500/20 to-purple-500/30 font-semibold leading-none text-amber-200 shadow-[0_0_12px_rgba(245,158,11,0.3)] ${
          compact ? "px-1.5 py-0.5 text-[9px]" : "px-2 py-0.5 text-[10px]"
        }`}
      >
        <Crown
          className={
            compact
              ? "h-2.5 w-2.5 shrink-0 text-amber-300"
              : "h-3 w-3 shrink-0 text-amber-300"
          }
        />
        <span>{badge.label}</span>
      </span>
    );
  }

  return (
    <span
      title={badge.title}
      className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-cyan-400/50 bg-gradient-to-r from-cyan-500/25 via-sky-500/20 to-blue-600/30 font-semibold leading-none text-cyan-200 shadow-[0_0_12px_rgba(6,182,212,0.3)] ${
        compact ? "px-1.5 py-0.5 text-[9px]" : "px-2 py-0.5 text-[10px]"
      }`}
    >
      <Shield
        className={
          compact
            ? "h-2.5 w-2.5 shrink-0 text-cyan-300"
            : "h-3 w-3 shrink-0 text-cyan-300"
        }
      />
      <span>{badge.label}</span>
    </span>
  );
});
