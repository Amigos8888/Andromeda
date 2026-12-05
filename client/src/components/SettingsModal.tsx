import { lazy, Suspense, useEffect, useState } from "react";
import { X } from "lucide-react";
import {
  findSettingsNavItem,
  getVisibleSettingsCategories,
  type SettingsTabId,
} from "../features/settings/settingsNavigation";
import {
  cancelHotkeyCapture,
  cancelPttKeyCapture,
} from "../services/tauriBridge";
import { useAppStore } from "../store/useAppStore";

const ProfileSettingsTab = lazy(() =>
  import("../features/settings/ProfileSettingsTab").then((m) => ({
    default: m.ProfileSettingsTab,
  }))
);
const AudioSettingsTab = lazy(() =>
  import("../features/settings/AudioSettingsTab").then((m) => ({
    default: m.AudioSettingsTab,
  }))
);
const VideoScreenSettingsTab = lazy(() =>
  import("../features/video/VideoScreenSettingsTab").then((m) => ({
    default: m.VideoScreenSettingsTab,
  }))
);
const OverlaySettingsTab = lazy(() =>
  import("../features/settings/OverlaySettingsTab").then((m) => ({
    default: m.OverlaySettingsTab,
  }))
);
const NetworkSettingsTab = lazy(() =>
  import("../features/settings/NetworkSettingsTab").then((m) => ({
    default: m.NetworkSettingsTab,
  }))
);
const SystemDiagnosticsTab = lazy(() =>
  import("../features/settings/SystemDiagnosticsTab").then((m) => ({
    default: m.SystemDiagnosticsTab,
  }))
);
const AboutAppTab = lazy(() =>
  import("../features/settings/AboutAppTab").then((m) => ({
    default: m.AboutAppTab,
  }))
);

export function SettingsModal() {
  const open = useAppStore((s) => s.settingsOpen);
  const overlayEnabled = useAppStore((s) => s.overlaySettings.enabled);
  const capturingPttKey = useAppStore((s) => s.capturingPttKey);
  const capturingHotkeyTarget = useAppStore((s) => s.capturingHotkeyTarget);
  const appVersion = useAppStore((s) => s.appVersion);
  const availableUpdate = useAppStore((s) => s.availableUpdate);
  const updateVersion = useAppStore((s) => s.updateVersion);

  const setOpen = useAppStore((s) => s.setSettingsOpen);
  const setCapturingPttKey = useAppStore((s) => s.setCapturingPttKey);
  const setCapturingHotkeyTarget = useAppStore(
    (s) => s.setCapturingHotkeyTarget
  );

  const [tab, setTab] = useState<SettingsTabId>("profile");

  const visibleCategories = getVisibleSettingsCategories();
  const activeTabMeta = findSettingsNavItem(tab);
  const hasAnyUpdate = Boolean(availableUpdate && updateVersion);

  useEffect(() => {
    if (!open && (capturingPttKey || capturingHotkeyTarget)) {
      if (capturingPttKey) {
        setCapturingPttKey(false);
        void cancelPttKeyCapture();
      }
      if (capturingHotkeyTarget) {
        setCapturingHotkeyTarget(null);
        void cancelHotkeyCapture();
      }
    }
  }, [
    open,
    capturingPttKey,
    capturingHotkeyTarget,
    setCapturingPttKey,
    setCapturingHotkeyTarget,
  ]);

  useEffect(() => {
    return () => {
      const st = useAppStore.getState();
      if (st.capturingPttKey) {
        st.setCapturingPttKey(false);
        void cancelPttKeyCapture();
      }
      if (st.capturingHotkeyTarget) {
        st.setCapturingHotkeyTarget(null);
        void cancelHotkeyCapture();
      }
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const st = useAppStore.getState();
      if (st.capturingPttKey || st.capturingHotkeyTarget) return;
      setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, setOpen]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-2 sm:p-4">
      <div className="flex h-[92dvh] w-full max-w-[880px] flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-[#14171c] shadow-2xl md:h-[660px] md:max-h-[88vh]">
        {/* Шапка окна настроек */}
        <div className="flex shrink-0 items-center justify-between border-b border-white/[0.06] px-4 py-3.5 sm:px-5 sm:py-4">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-sm font-semibold text-zinc-100">
              Настройки Andromeda
            </h2>
            <span className="shrink-0 rounded-md border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] font-medium text-zinc-400">
              v{appVersion}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label="Закрыть настройки"
            className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Двухколоночная сетка настроек Windows Desktop */}
        <div className="flex min-h-0 flex-1 flex-row overflow-hidden">
          <nav
            aria-label="Разделы настроек"
            className="flex w-56 shrink-0 flex-col overflow-y-auto border-r border-white/[0.06] bg-[#101318] p-3"
          >
            {visibleCategories.map((category, catIdx) => (
              <div
                key={category.id}
                className={
                  catIdx > 0 ? "mt-3 border-t border-white/[0.06] pt-3" : ""
                }
              >
                <div className="mb-1.5 px-2.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                  {category.title}
                </div>
                <div className="space-y-0.5">
                  {category.items.map(({ id, label, icon: Icon }) => {
                    const isActive = tab === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setTab(id)}
                        className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left text-xs font-medium transition ${
                          isActive
                            ? "bg-[#3b82f6]/15 text-white ring-1 ring-[#3b82f6]/40"
                            : "text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200"
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Icon
                            className={`h-3.5 w-3.5 shrink-0 ${
                              isActive ? "text-[#3b82f6]" : "text-zinc-500"
                            }`}
                          />
                          <span className="truncate">{label}</span>
                        </span>
                        {id === "overlay" && overlayEnabled && (
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#10b981]" />
                        )}
                        {id === "about" && hasAnyUpdate && (
                          <span className="relative flex h-2 w-2 shrink-0">
                            <span className="relative inline-flex h-2 w-2 rounded-full bg-[#10b981]" />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </nav>

          {/* Правая область контента */}
          <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden p-5">
            {activeTabMeta && (
              <div className="mb-4 flex items-center justify-between border-b border-white/[0.06] pb-3">
                <div className="min-w-0">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    {activeTabMeta.category.title}
                  </div>
                  <h3 className="mt-0.5 truncate text-sm font-semibold text-zinc-100">
                    {activeTabMeta.item.label}
                  </h3>
                </div>
              </div>
            )}

            <Suspense fallback={null}>
              {tab === "profile" && <ProfileSettingsTab />}
              {tab === "audio" && <AudioSettingsTab />}
              {tab === "video" && <VideoScreenSettingsTab />}
              {tab === "overlay" && <OverlaySettingsTab />}
              {tab === "network" && <NetworkSettingsTab />}
              {tab === "system" && <SystemDiagnosticsTab />}
              {tab === "about" && <AboutAppTab />}
            </Suspense>
          </div>
        </div>
      </div>
    </div>
  );
}
