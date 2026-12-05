import { useEffect, useState } from "react";
import { ChevronDown, RefreshCw, RotateCcw, Shield } from "lucide-react";
import { nostrSignaling } from "../../services/nostrSignaling";
import { useAppStore } from "../../store/useAppStore";
import { DEFAULT_NETWORK_SETTINGS, DEFAULT_NOSTR_RELAYS } from "../../types/app";
import { NetworkStatusSummary } from "../nostr/NetworkStatusSummary";

export function NetworkSettingsTab() {
  const networkSettings = useAppStore((s) => s.networkSettings);
  const relays = useAppStore((s) => s.relays);
  const updateNetworkSettings = useAppStore((s) => s.updateNetworkSettings);
  const pushToast = useAppStore((s) => s.pushToast);

  const [relaysText, setRelaysText] = useState(
    networkSettings.relays.join("\n")
  );
  const [turnEnabled, setTurnEnabled] = useState(networkSettings.turnEnabled);
  const [turnUrls, setTurnUrls] = useState(networkSettings.turnUrls);
  const [turnUsername, setTurnUsername] = useState(
    networkSettings.turnUsername
  );
  const [turnCredential, setTurnCredential] = useState(
    networkSettings.turnCredential
  );
  const [advancedNetworkOpen, setAdvancedNetworkOpen] = useState(false);
  const [checkingConn, setCheckingConn] = useState(false);

  useEffect(() => {
    setRelaysText(networkSettings.relays.join("\n"));
    setTurnEnabled(networkSettings.turnEnabled);
    setTurnUrls(networkSettings.turnUrls);
    setTurnUsername(networkSettings.turnUsername);
    setTurnCredential(networkSettings.turnCredential);
  }, [networkSettings]);

  const handleCheckConnection = () => {
    setCheckingConn(true);
    nostrSignaling.reconnectDisconnectedRelaysImmediately();
    nostrSignaling.probeAllFriends();
    pushToast("Проверка и переподключение к релеям запущены", "info");
    window.setTimeout(() => setCheckingConn(false), 1_200);
  };

  const handleSaveNetwork = () => {
    const parsedRelays = relaysText
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter((s) => s.startsWith("wss://") || s.startsWith("ws://"));

    const cleanedTurnUrls = turnUrls.trim();

    updateNetworkSettings({
      relays:
        parsedRelays.length > 0 ? parsedRelays : [...DEFAULT_NOSTR_RELAYS],
      turnEnabled,
      turnUrls: cleanedTurnUrls,
      turnUsername: turnUsername.trim(),
      turnCredential: turnCredential.trim(),
    });
    pushToast("Настройки релеев и TURN сохранены и применены", "success");
  };

  const handleResetRelays = () => {
    setRelaysText(DEFAULT_NOSTR_RELAYS.join("\n"));
    setTurnEnabled(DEFAULT_NETWORK_SETTINGS.turnEnabled);
    setTurnUrls(DEFAULT_NETWORK_SETTINGS.turnUrls);
    setTurnUsername(DEFAULT_NETWORK_SETTINGS.turnUsername);
    setTurnCredential(DEFAULT_NETWORK_SETTINGS.turnCredential);
    updateNetworkSettings({
      relays: [...DEFAULT_NOSTR_RELAYS],
      turnEnabled: DEFAULT_NETWORK_SETTINGS.turnEnabled,
      turnUrls: DEFAULT_NETWORK_SETTINGS.turnUrls,
      turnUsername: DEFAULT_NETWORK_SETTINGS.turnUsername,
      turnCredential: DEFAULT_NETWORK_SETTINGS.turnCredential,
    });
    pushToast("Восстановлены стандартные Nostr-релеи и Metered TURN", "info");
  };

  const handleResetTurn = () => {
    setTurnEnabled(DEFAULT_NETWORK_SETTINGS.turnEnabled);
    setTurnUrls(DEFAULT_NETWORK_SETTINGS.turnUrls);
    setTurnUsername(DEFAULT_NETWORK_SETTINGS.turnUsername);
    setTurnCredential(DEFAULT_NETWORK_SETTINGS.turnCredential);
    updateNetworkSettings({
      turnEnabled: DEFAULT_NETWORK_SETTINGS.turnEnabled,
      turnUrls: DEFAULT_NETWORK_SETTINGS.turnUrls,
      turnUsername: DEFAULT_NETWORK_SETTINGS.turnUsername,
      turnCredential: DEFAULT_NETWORK_SETTINGS.turnCredential,
    });
    pushToast("Восстановлен встроенный TURN-сервер Metered по умолчанию", "info");
  };

  return (
    <div className="space-y-4">
      <div className="space-y-2.5">
        <NetworkStatusSummary relays={relays} turnEnabled={turnEnabled} />
        <div className="flex justify-end">
          <button
            type="button"
            disabled={checkingConn}
            onClick={handleCheckConnection}
            className="inline-flex items-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08] disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 text-[#3b82f6] ${
                checkingConn ? "animate-spin" : ""
              }`}
            />
            Проверить соединение
          </button>
        </div>
      </div>

      {/* Сырые URL Nostr-релеев и TURN спрятаны под спойлер «Расширенные настройки сети» (Audit 13.5) */}
      <div className="overflow-hidden rounded-xl border border-white/[0.06] bg-[#0d0f12]">
        <button
          type="button"
          aria-expanded={advancedNetworkOpen}
          onClick={() => setAdvancedNetworkOpen((v) => !v)}
          className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition hover:bg-white/[0.03]"
        >
          <div>
            <div className="text-xs font-semibold text-zinc-200">
              Расширенные настройки сети
            </div>
            <p className="mt-0.5 text-[11px] text-zinc-500">
              Список Nostr-релеев и резервные серверы TURN/STUN
            </p>
          </div>
          <ChevronDown
            className={`h-4 w-4 shrink-0 text-zinc-400 transition-transform duration-200 ${
              advancedNetworkOpen ? "rotate-180 text-zinc-200" : ""
            }`}
          />
        </button>

        {advancedNetworkOpen && (
          <div className="space-y-4 border-t border-white/[0.06] p-4">
            {/* Бессерверный сигналинг Nostr */}
            <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#14171c]/60 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-semibold text-zinc-200">
                    Бессерверный сигналинг Nostr (NIP-44 E2E)
                  </div>
                  <p className="mt-0.5 text-[11px] text-zinc-500">
                    Работает автоматически без своего сервера. Все сигналы
                    зашифрованы ключами secp256k1.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleResetRelays}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.03] px-2.5 py-1 text-[11px] text-zinc-300 transition hover:bg-white/[0.07]"
                >
                  <RotateCcw className="h-3 w-3" />
                  По умолчанию
                </button>
              </div>

              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {relays.map((r) => (
                  <div
                    key={r.url}
                    className="flex items-center justify-between rounded-lg border border-white/[0.05] bg-[#0d0f12] px-2.5 py-1.5 text-[11px]"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          r.status === "connected"
                            ? "bg-[#10b981]"
                            : r.status === "connecting"
                              ? "bg-amber-400"
                              : "bg-zinc-600"
                        }`}
                      />
                      <span className="truncate font-mono text-zinc-300">
                        {r.url.replace("wss://", "")}
                      </span>
                    </span>
                    <span className="ml-2 shrink-0 font-mono text-[10px] text-zinc-500">
                      {r.latencyMs !== null ? `${r.latencyMs}ms` : "—"}
                    </span>
                  </div>
                ))}
              </div>

              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">
                  Список WebSocket-релеев (по одному на строку, опционально)
                </label>
                <textarea
                  rows={3}
                  value={relaysText}
                  onChange={(e) => setRelaysText(e.target.value)}
                  className="w-full rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3 py-2 font-mono text-[11px] text-zinc-100 outline-none focus:border-[#3b82f6]"
                />
              </div>
            </div>

            {/* Резервный TURN / STUN */}
            <div className="space-y-3 rounded-xl border border-white/[0.06] bg-[#14171c]/60 p-3.5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
                    <Shield className="h-3.5 w-3.5 text-[#3b82f6]" />
                    Серверы TURN / STUN (автоматический обход NAT / CGNAT)
                  </div>
                  <p className="mt-0.5 text-[11px] text-zinc-500">
                    По умолчанию звонки всегда идут напрямую (P2P) с максимальным
                    битрейтом. Если прямой маршрут заблокирован сложным NAT или
                    CGNAT, Andromeda автоматически переключит пира на резервный
                    TURN.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleResetTurn}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.03] px-2.5 py-1 text-[11px] text-zinc-300 transition hover:bg-white/[0.07]"
                >
                  <RotateCcw className="h-3 w-3" />
                  По умолчанию
                </button>
              </div>

              <label className="flex cursor-pointer items-center justify-between gap-3 pt-1 text-xs text-zinc-200">
                <span>
                  Включить резервный TURN (Metered.ca / Cloudflare TURN)
                </span>
                <input
                  type="checkbox"
                  checked={turnEnabled}
                  onChange={(e) => setTurnEnabled(e.target.checked)}
                  className="h-4 w-4 shrink-0 accent-[#3b82f6]"
                />
              </label>

              {turnEnabled && (
                <div className="space-y-2.5 pt-1">
                  <div>
                    <label className="mb-1 block text-[11px] text-zinc-400">
                      TURN URLs (через запятую или с новой строки)
                    </label>
                    <textarea
                      rows={2}
                      value={turnUrls}
                      onChange={(e) => setTurnUrls(e.target.value)}
                      placeholder="turn:standard.relay.metered.ca:80, turns:standard.relay.metered.ca:443?transport=tcp"
                      className="w-full rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3 py-2 font-mono text-[11px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-[#3b82f6]"
                    />
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-[11px] text-zinc-400">
                        Username
                      </label>
                      <input
                        type="text"
                        value={turnUsername}
                        onChange={(e) => setTurnUsername(e.target.value)}
                        className="w-full rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-[#3b82f6]"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-zinc-400">
                        Credential / Password
                      </label>
                      <input
                        type="password"
                        value={turnCredential}
                        onChange={(e) => setTurnCredential(e.target.value)}
                        className="w-full rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-[#3b82f6]"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={handleSaveNetwork}
                className="rounded-xl bg-[#3b82f6] px-4 py-2 text-xs font-semibold text-white transition hover:bg-blue-500"
              >
                Сохранить настройки сети
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
