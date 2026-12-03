import { useEffect } from "react";
import { CallStage } from "./components/CallStage";
import { ChatPanel } from "./components/ChatPanel";
import { ControlDock } from "./components/ControlDock";
import { DesktopInputContextMenu } from "./components/DesktopInputContextMenu";
import { IncomingCallModal } from "./components/IncomingCallModal";
import { InviteModal } from "./components/InviteModal";
import { LogoutConfirmModal } from "./components/LogoutConfirmModal";
import { OnboardingModal } from "./components/OnboardingModal";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { StreamConfigModal } from "./components/StreamConfigModal";
import { TitleBar } from "./components/TitleBar";
import { MobileShell } from "./features/mobile/MobileShell";
import {
  isAndroidPlatform,
  useHideDesktopOnlyFeatures,
  useIsMobileViewport,
} from "./features/mobile/platform";
import { FriendProfileModal } from "./features/profile/FriendProfileModal";
import { WhatsNewModal } from "./features/updater/WhatsNewModal";
import { useAppStore } from "./store/useAppStore";

export function App() {
  const profile = useAppStore((s) => s.profile);
  const configHydrating = useAppStore((s) => s.configHydrating);
  const friends = useAppStore((s) => s.friends);
  const activeRoomId = useAppStore((s) => s.activeRoomId);
  const connectionState = useAppStore((s) => s.connectionState);
  const profileModalFriendId = useAppStore((s) => s.profileModalFriendId);
  const toasts = useAppStore((s) => s.toasts);
  const appVersion = useAppStore((s) => s.appVersion);
  const availableUpdate = useAppStore((s) => s.availableUpdate);
  const updateStatus = useAppStore((s) => s.updateStatus);
  const updateVersion = useAppStore((s) => s.updateVersion);
  const updateNotes = useAppStore((s) => s.updateNotes);
  const updateDownloadUrl = useAppStore((s) => s.updateDownloadUrl);
  const updateProgress = useAppStore((s) => s.updateProgress);
  const updateDownloadedBytes = useAppStore((s) => s.updateDownloadedBytes);
  const updateTotalBytes = useAppStore((s) => s.updateTotalBytes);
  const updateError = useAppStore((s) => s.updateError);
  const androidUpdateRelease = useAppStore((s) => s.androidUpdateRelease);
  const androidUpdateProgress = useAppStore((s) => s.androidUpdateProgress);
  const updateModalOpen = useAppStore((s) => s.updateModalOpen);
  const dismissUpdateModal = useAppStore((s) => s.dismissUpdateModal);
  const installAvailableUpdate = useAppStore((s) => s.installAvailableUpdate);
  const installAndroidUpdate = useAppStore((s) => s.installAndroidUpdate);
  const initializeApp = useAppStore((s) => s.initializeApp);
  const dismissToast = useAppStore((s) => s.dismissToast);
  const openFriendProfile = useAppStore((s) => s.openFriendProfile);
  const openDmChat = useAppStore((s) => s.openDmChat);
  const startCall = useAppStore((s) => s.startCall);
  const inviteToCall = useAppStore((s) => s.inviteToCall);
  const pushToast = useAppStore((s) => s.pushToast);
  const isAndroid = isAndroidPlatform();
  const isMobileViewport = useIsMobileViewport();
  const hideDesktopOnly = useHideDesktopOnlyFeatures();

  const inspectedFriend = profileModalFriendId
    ? friends.find(
        (f) =>
          f.userId.trim().toLowerCase() ===
          profileModalFriendId.trim().toLowerCase()
      ) ?? null
    : null;

  useEffect(() => {
    initializeApp();
  }, [initializeApp]);

  return (
    <div className="flex h-screen supports-[height:100dvh]:h-[100dvh] w-screen flex-col overflow-hidden bg-[#0d0f12] text-zinc-100">
      {/* Верхняя кастомная шапка окна с _ □ × (только на ПК >= 768px) */}
      {!isMobileViewport && <TitleBar />}

      {!profile ? (
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          {configHydrating ? (
            <div className="flex flex-1 items-center justify-center bg-[#0d0f12]" />
          ) : (
            <OnboardingModal />
          )}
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

              {/* Центральная зона + сворачиваемый чат + нижний док (только в активном звонке) */}
              <div className="flex min-w-0 flex-1 flex-col">
                <div className="flex min-h-0 flex-1 overflow-hidden">
                  <CallStage />
                  <ChatPanel />
                </div>
                {activeRoomId && <ControlDock />}
              </div>
            </>
          )}

          {/* Модальные окна */}
          <IncomingCallModal />
          {!hideDesktopOnly && <StreamConfigModal />}
          <InviteModal />
          <SettingsModal />
          <LogoutConfirmModal />
          <FriendProfileModal
            friend={inspectedFriend}
            inActiveCall={Boolean(activeRoomId)}
            connected={connectionState === "connected"}
            onClose={() => openFriendProfile(null)}
            onMessage={(userId) => openDmChat(userId)}
            onCall={(userId) => {
              if (activeRoomId) {
                inviteToCall(userId);
              } else {
                startCall([userId]);
              }
            }}
            onCopied={(msg) => pushToast(msg, "success")}
          />

          {/* Компактные уведомления (Toasts) */}
          {toasts.length > 0 && (
            <div
              className={`pointer-events-none fixed z-50 flex flex-col gap-2 ${
                isMobileViewport
                  ? "left-3 right-3 top-3 safe-area-top items-stretch"
                  : activeRoomId
                    ? "bottom-20 right-5"
                    : "bottom-5 right-5"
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
      {/* Глобальное модальное окно мгновенных обновлений (ПК и Android — открывается сразу при app:update_available) */}
      {!isAndroid && (availableUpdate || updateDownloadUrl) && updateVersion && (
        <WhatsNewModal
          open={updateModalOpen}
          currentVersion={appVersion}
          targetVersion={updateVersion}
          notes={updateNotes}
          phase={
            updateStatus === "downloading"
              ? "downloading"
              : updateStatus === "installing"
                ? "installing"
                : updateStatus === "error"
                  ? "error"
                  : "idle"
          }
          progressPercent={updateProgress}
          downloadedBytes={updateDownloadedBytes}
          totalBytes={updateTotalBytes}
          error={updateError}
          actionLabel={availableUpdate ? "Установить сейчас" : "Скачать обновление"}
          onInstallNow={() => void installAvailableUpdate()}
          onClose={dismissUpdateModal}
        />
      )}

      {isAndroid && androidUpdateRelease && (
        <WhatsNewModal
          open={updateModalOpen}
          currentVersion={appVersion}
          targetVersion={androidUpdateRelease.version}
          notes={androidUpdateRelease.notes}
          sizeBytes={androidUpdateRelease.apkSizeBytes}
          phase={
            androidUpdateProgress?.phase === "downloading"
              ? "downloading"
              : androidUpdateProgress?.phase === "installing"
                ? "installing"
                : androidUpdateProgress?.phase === "error" ||
                    androidUpdateProgress?.phase === "permission_required"
                  ? "error"
                  : "idle"
          }
          progressPercent={androidUpdateProgress?.percent ?? 0}
          downloadedBytes={androidUpdateProgress?.downloadedBytes ?? 0}
          totalBytes={
            androidUpdateProgress?.totalBytes ||
            androidUpdateRelease.apkSizeBytes
          }
          error={androidUpdateProgress?.error ?? null}
          actionLabel="Установить сейчас"
          onInstallNow={installAndroidUpdate}
          onClose={dismissUpdateModal}
        />
      )}
      <DesktopInputContextMenu />
    </div>
  );
}

export default App;
