import { Shield, Wifi, WifiOff } from "lucide-react";
import type { RelayHealth } from "../../types/app";

interface NetworkStatusSummaryProps {
  relays: RelayHealth[];
  turnEnabled: boolean;
  forceRelay: boolean;
  compactMobile?: boolean;
}

/**
 * Компактная статус-карточка «Состояние сети» (общая для ПК и Android):
 * показывает зелёный индикатор, число онлайн-релеев со средним пингом и статус резервного TURN.
 */
export function NetworkStatusSummary({
  relays,
  turnEnabled,
  forceRelay,
  compactMobile = false,
}: NetworkStatusSummaryProps) {
  const totalRelays = relays.length;
  const connectedRelays = relays.filter((r) => r.status === "connected");
  const connectingRelays = relays.filter((r) => r.status === "connecting");
  const onlineCount = connectedRelays.length;

  const latencies = connectedRelays
    .map((r) => r.latencyMs)
    .filter((ms): ms is number => typeof ms === "number" && Number.isFinite(ms) && ms >= 0);
  const avgLatencyMs =
    latencies.length > 0
      ? Math.round(latencies.reduce((acc, v) => acc + v, 0) / latencies.length)
      : null;

  const isOnline = onlineCount > 0;
  const isConnecting = !isOnline && connectingRelays.length > 0;

  return (
    <div
      className={`space-y-3 border border-white/[0.06] ${
        compactMobile
          ? "rounded-2xl bg-[#14171c] p-4"
          : "rounded-xl bg-[#0d0f12] p-4"
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div
            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
              isOnline
                ? "bg-[#10b981]/15 text-[#10b981]"
                : isConnecting
                  ? "bg-amber-500/15 text-amber-400"
                  : "bg-zinc-700/30 text-zinc-400"
            }`}
          >
            {isOnline ? (
              <Wifi className="h-4 w-4" />
            ) : (
              <WifiOff className="h-4 w-4" />
            )}
          </div>

          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
              <span>Состояние сети</span>
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  isOnline
                    ? "bg-[#10b981] shadow-[0_0_8px_rgba(16,185,129,0.75)]"
                    : isConnecting
                      ? "animate-pulse bg-amber-400"
                      : "bg-zinc-500"
                }`}
              />
            </div>
            <div className="mt-0.5 text-[11px] text-zinc-400">
              {isOnline ? (
                <>
                  <span className="font-mono font-medium text-[#10b981]">
                    {onlineCount}/{totalRelays} релеев онлайн
                  </span>
                  {avgLatencyMs !== null && (
                    <span className="ml-1.5 font-mono text-zinc-400">
                      · ~{avgLatencyMs} мс
                    </span>
                  )}
                </>
              ) : isConnecting ? (
                <span className="text-amber-300">
                  Подключение к релеям Nostr...
                </span>
              ) : (
                <span className="text-zinc-500">
                  0/{totalRelays} релеев онлайн
                </span>
              )}
            </div>
          </div>
        </div>

        <span
          className={`shrink-0 rounded-lg border px-2 py-1 text-[10px] font-medium ${
            isOnline
              ? "border-[#10b981]/30 bg-[#10b981]/10 text-[#10b981]"
              : isConnecting
                ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                : "border-white/[0.08] bg-white/[0.04] text-zinc-400"
          }`}
        >
          {isOnline ? "Активно" : isConnecting ? "Поиск..." : "Офлайн"}
        </span>
      </div>

      <div
        className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.05] px-3 py-2 text-[11px] ${
          compactMobile ? "bg-[#0d0f12]" : "bg-[#14171c]"
        }`}
      >
        <div className="flex items-center gap-2 text-zinc-300">
          <Shield
            className={`h-3.5 w-3.5 shrink-0 ${
              turnEnabled ? "text-[#3b82f6]" : "text-zinc-500"
            }`}
          />
          <span>
            {turnEnabled
              ? "Резервный TURN включён"
              : "Резервный TURN отключён"}
          </span>
        </div>

        <span className="font-mono text-[10px] text-zinc-500">
          {forceRelay
            ? "Force TURN (CGNAT / Starlink)"
            : turnEnabled
              ? "P2P + TURN авто"
              : "Только P2P"}
        </span>
      </div>
    </div>
  );
}
