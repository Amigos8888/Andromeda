import { memo, useState } from "react";
import { useAppStore } from "../../store/useAppStore";
import type { PeerConnectionMeta } from "../../types/app";

type QualityTier = "good" | "fair" | "poor" | "idle";

interface CallQualitySummary {
  tier: QualityTier;
  bars: 0 | 1 | 2 | 3;
  rttMs: number;
  jitterMs: number;
  packetLossPct: number;
  transportType: "p2p" | "turn" | "unknown";
  audioCodec: string;
  audioBitrateKbps: number;
  connectedPeers: number;
  hasReconnecting: boolean;
}

function resolveTier(
  connectedPeers: number,
  hasReconnecting: boolean,
  rttMs: number,
  packetLossPct: number,
  jitterMs: number
): { tier: QualityTier; bars: 0 | 1 | 2 | 3 } {
  if (connectedPeers === 0) {
    return hasReconnecting
      ? { tier: "poor", bars: 1 }
      : { tier: "idle", bars: 0 };
  }
  if (hasReconnecting || rttMs > 160 || packetLossPct >= 5 || jitterMs > 45) {
    return { tier: "poor", bars: 1 };
  }
  if (rttMs > 80 || packetLossPct >= 1 || jitterMs > 20) {
    return { tier: "fair", bars: 2 };
  }
  return { tier: "good", bars: 3 };
}

function aggregatePeerQuality(
  peerMeta: Record<string, PeerConnectionMeta>,
  defaultBitrateKbps: number
): CallQualitySummary {
  const entries = Object.values(peerMeta);
  let connectedPeers = 0;
  let hasReconnecting = false;
  let maxRtt = 0;
  let maxJitter = 0;
  let maxLoss = 0;
  let transportType: "p2p" | "turn" | "unknown" = "unknown";
  let audioCodec = "Opus";
  let audioBitrateKbps = defaultBitrateKbps;

  for (const m of entries) {
    if (m.state === "connected") {
      connectedPeers += 1;
      if (m.rttMs > maxRtt) maxRtt = m.rttMs;
      if ((m.jitterMs ?? 0) > maxJitter) maxJitter = m.jitterMs ?? 0;
      if ((m.packetLossPct ?? 0) > maxLoss) maxLoss = m.packetLossPct ?? 0;
      if (m.transportType === "turn") {
        transportType = "turn";
      } else if (m.transportType === "p2p" && transportType === "unknown") {
        transportType = "p2p";
      }
      if (m.audioCodec) audioCodec = m.audioCodec;
      if (m.audioBitrateKbps) audioBitrateKbps = m.audioBitrateKbps;
    } else if (m.state === "reconnecting" || m.state === "failed") {
      hasReconnecting = true;
    }
  }

  const { tier, bars } = resolveTier(
    connectedPeers,
    hasReconnecting,
    maxRtt,
    maxLoss,
    maxJitter
  );

  return {
    tier,
    bars,
    rttMs: maxRtt,
    jitterMs: maxJitter,
    packetLossPct: maxLoss,
    transportType,
    audioCodec,
    audioBitrateKbps,
    connectedPeers,
    hasReconnecting,
  };
}

/**
 * 3-полосный индикатор качества голосовой связи (RTT / Packet Loss / Jitter / P2P-TURN, Audit 12.1)
 * с компактным поповером подробной сетевой телеметрии по наведению.
 */
export const ConnectionQualityBadge = memo(function ConnectionQualityBadge() {
  const peerMeta = useAppStore((s) => s.peerMeta);
  const opusBitrateKbps = useAppStore((s) => s.audioSettings.opusBitrateKbps);
  const [open, setOpen] = useState(false);

  const summary = aggregatePeerQuality(peerMeta, opusBitrateKbps);
  if (summary.tier === "idle" && !summary.hasReconnecting) {
    return null;
  }

  const barColor =
    summary.tier === "good"
      ? "bg-[#10b981]"
      : summary.tier === "fair"
        ? "bg-amber-400"
        : "bg-red-500";

  const labelColor =
    summary.tier === "good"
      ? "text-[#34d399]"
      : summary.tier === "fair"
        ? "text-amber-300"
        : "text-red-300";

  const statusText =
    summary.tier === "good"
      ? "Отличная связь"
      : summary.tier === "fair"
        ? "Среднее качество"
        : summary.hasReconnecting
          ? "Переподключение..."
          : "Нестабильная связь";

  const routeLabel =
    summary.transportType === "turn"
      ? "TURN Relay"
      : summary.transportType === "p2p"
        ? "Direct P2P"
        : "Определение...";

  return (
    <div
      className="relative"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        data-testid="call-quality-badge"
        title={`${statusText}${summary.rttMs > 0 ? ` · ${summary.rttMs} мс` : ""}`}
        className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.03] px-2 py-1 text-[11px] font-medium transition hover:bg-white/[0.07]"
      >
        <span
          aria-hidden="true"
          className="inline-flex h-3 items-end gap-[2px]"
        >
          <span
            className={`w-[3px] rounded-sm ${
              summary.bars >= 1 ? barColor : "bg-zinc-700"
            }`}
            style={{ height: "4px" }}
          />
          <span
            className={`w-[3px] rounded-sm ${
              summary.bars >= 2 ? barColor : "bg-zinc-700"
            }`}
            style={{ height: "8px" }}
          />
          <span
            className={`w-[3px] rounded-sm ${
              summary.bars >= 3 ? barColor : "bg-zinc-700"
            }`}
            style={{ height: "12px" }}
          />
        </span>
        <span className={`font-mono text-[11px] ${labelColor}`}>
          {summary.rttMs > 0 ? `${summary.rttMs} ms` : summary.hasReconnecting ? "..." : "P2P"}
        </span>
      </button>

      {open && (
        <div
          role="tooltip"
          data-testid="call-quality-popover"
          className="absolute left-0 top-full z-50 mt-2 w-60 rounded-xl border border-white/[0.1] bg-[#161b22] p-3 text-left shadow-2xl shadow-black/60"
        >
          <div className="flex items-center justify-between border-b border-white/[0.06] pb-2">
            <span className={`text-xs font-semibold ${labelColor}`}>
              {statusText}
            </span>
            <span
              className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                summary.transportType === "turn"
                  ? "bg-amber-500/15 text-amber-300"
                  : "bg-[#10b981]/15 text-[#34d399]"
              }`}
            >
              {routeLabel}
            </span>
          </div>

          <div className="mt-2 space-y-1.5 font-mono text-[11px]">
            <div className="flex items-center justify-between">
              <span className="font-sans text-zinc-400">Задержка (RTT)</span>
              <span className="text-zinc-100">
                {summary.rttMs > 0 ? `${summary.rttMs} мс` : "—"}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="font-sans text-zinc-400">Потери пакетов</span>
              <span
                className={
                  summary.packetLossPct >= 5
                    ? "text-red-300"
                    : summary.packetLossPct >= 1
                      ? "text-amber-300"
                      : "text-zinc-100"
                }
              >
                {summary.packetLossPct.toFixed(1)}%
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="font-sans text-zinc-400">Джиттер (Jitter)</span>
              <span className="text-zinc-100">
                {summary.jitterMs.toFixed(1)} мс
              </span>
            </div>
            <div className="flex items-center justify-between border-t border-white/[0.06] pt-1.5">
              <span className="font-sans text-zinc-400">Кодек голоса</span>
              <span className="text-zinc-200">
                {summary.audioCodec} · {summary.audioBitrateKbps} kbps
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
