import { useEffect } from "react";
import { CallStage } from "./components/CallStage";
import { ChatPanel } from "./components/ChatPanel";
import { ControlDock } from "./components/ControlDock";
import { IncomingCallModal } from "./components/IncomingCallModal";
import { InviteModal } from "./components/InviteModal";
import { LogoutConfirmModal } from "./components/LogoutConfirmModal";
import { OnboardingModal } from "./components/OnboardingModal";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { StreamConfigModal } from "./components/StreamConfigModal";
import { TitleBar } from "./components/TitleBar";
import { UpdateModal } from "./components/UpdateModal";
import { MobileShell } from "./features/mobile/MobileShell";
import {
  isAndroidPlatform,
  useHideDesktopOnlyFeatures,
  useIsMobileViewport,
} from "./features/mobile/platform";
import { useAppStore } from "./store/useAppStore";

export function App() {
  const profile = useAppStore((s) => s.profile);
  const toasts = useAppStore((s) => s.toasts);
  const initializeApp = useAppStore((s) => s.initializeApp);
  const dismissToast = useAppStore((s) => s.dismissToast);
  const isMobileViewport = useIsMobileViewport();
  const hideDesktopOnly = useHideDesktopOnlyFeatures();
  const isAndroid = isAndroidPlatform();

  useEffect(() => {
    initializeApp();
  }, [initializeApp]);

  return (
    <div className="flex h-screen supports-[height:100dvh]:h-[100dvh] w-screen flex-col overflow-hidden bg-[#0d0f12] text-zinc-100">
      {/* Верхняя кастомная шапка окна с кнопкой обновления и _ □ × (только на ПК >= 768px) */}
      {!isMobileViewport && <TitleBar />}

      {!profile ? (
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          <OnboardingModal />
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          {isMobileViewport ? (
            /* Мобильная раскладка (< 768px): нижние вкладки и полноэкранный чат/звонок */
            <MobileShell />
          ) : (
            <>
              {/* Левая панель 240px (неизменная десктопная вёрстка >= 768px) */}
              <Sidebar />

              {/* Центральная зона + сворачиваемый чат + нижний док */}
              <div className="flex min-w-0 flex-1 flex-col">
                <div className="flex min-h-0 flex-1 overflow-hidden">
                  <CallStage />
                  <ChatPanel />
                </div>
                <ControlDock />
              </div>
            </>
          )}

          {/* Модальные окна */}
          <IncomingCallModal />
          {!hideDesktopOnly && <StreamConfigModal />}
          <InviteModal />
          <SettingsModal />
          <LogoutConfirmModal />

          {/* Компактные уведомления (Toasts) */}
          {toasts.length > 0 && (
            <div
              className={`pointer-events-none fixed z-50 flex flex-col gap-2 ${
                isMobileViewport
                  ? "left-3 right-3 top-3 safe-area-top items-stretch"
                  : "bottom-20 right-5"
              }`}
            >
              {toasts.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => dismissToast(t.id)}
                  className={`pointer-events-auto rounded-xl border px-3.5 py-2 text-left text-xs font-medium shadow-xl backdrop-blur-md transition ${
                    t.tone === "success"
                      ? "border-[#10b981]/30 bg-[#14171c]/95 text-[#10b981]"
                      : t.tone === "error"
                        ? "border-red-500/30 bg-[#14171c]/95 text-red-400"
                        : "border-white/[0.08] bg-[#14171c]/95 text-zinc-200"
                  }`}
                >
                  {t.text}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Модальное окно обновления (только на ПК, открывается по клику на зелёную кнопку) */}
      {!isAndroid && <UpdateModal />}
    </div>
  );
}

export default App;
