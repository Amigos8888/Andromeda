import { lazy, Suspense, useCallback, useEffect, useMemo } from "react";
import { CallStage } from "./components/CallStage";
import { ControlDock } from "./components/ControlDock";
import { DesktopInputContextMenu } from "./components/DesktopInputContextMenu";
import { Sidebar } from "./components/Sidebar";
import { TitleBar } from "./components/TitleBar";
import { getActiveRoomForFriend } from "./features/rooms/persistentRooms";
import { useAppStore } from "./store/useAppStore";

const ChatPanel = lazy(() =>
  import("./components/ChatPanel").then((m) => ({ default: m.ChatPanel }))
);
const IncomingCallModal = lazy(() =>
  import("./components/IncomingCallModal").then((m) => ({
    default: m.IncomingCallModal,
  }))
);
const InviteModal = lazy(() =>
  import("./components/InviteModal").then((m) => ({ default: m.InviteModal }))
);
const LogoutConfirmModal = lazy(() =>
  import("./components/LogoutConfirmModal").then((m) => ({
    default: m.LogoutConfirmModal,
  }))
);
const OnboardingModal = lazy(() =>
  import("./components/OnboardingModal").then((m) => ({
    default: m.OnboardingModal,
  }))
);
const SettingsModal = lazy(() =>
  import("./components/SettingsModal").then((m) => ({
    default: m.SettingsModal,
  }))
);
const StreamConfigModal = lazy(() =>
  import("./components/StreamConfigModal").then((m) => ({
    default: m.StreamConfigModal,
  }))
);
const FriendProfileModal = lazy(() =>
  import("./features/profile/FriendProfileModal").then((m) => ({
    default: m.FriendProfileModal,
  }))
);
const WhatsNewModal = lazy(() =>
  import("./features/updater/WhatsNewModal").then((m) => ({
    default: m.WhatsNewModal,
  }))
);

export function App() {
  const profile = useAppStore((s) => s.profile);
  const configHydrating = useAppStore((s) => s.configHydrating);
  const friends = useAppStore((s) => s.friends);
  const activeRoomId = useAppStore((s) => s.activeRoomId);
  const chatOpen = useAppStore((s) => s.chatOpen);
  const hasIncomingCall = useAppStore((s) => s.incomingCall !== null);
  const streamConfigOpen = useAppStore((s) => s.streamConfigOpen);
  const inviteModalOpen = useAppStore((s) => s.inviteModalOpen);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const logoutConfirmOpen = useAppStore((s) => s.logoutConfirmOpen);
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
  const updateModalOpen = useAppStore((s) => s.updateModalOpen);
  const dismissUpdateModal = useAppStore((s) => s.dismissUpdateModal);
  const installAvailableUpdate = useAppStore((s) => s.installAvailableUpdate);
  const initializeApp = useAppStore((s) => s.initializeApp);
  const dismissToast = useAppStore((s) => s.dismissToast);
  const openFriendProfile = useAppStore((s) => s.openFriendProfile);
  const openDmChat = useAppStore((s) => s.openDmChat);
  const startCall = useAppStore((s) => s.startCall);
  const joinRoom = useAppStore((s) => s.joinRoom);
  const inviteToCall = useAppStore((s) => s.inviteToCall);
  const pushToast = useAppStore((s) => s.pushToast);

  const inspectedFriend = useMemo(() => {
    if (!profileModalFriendId) return null;
    const norm = profileModalFriendId.trim().toLowerCase();
    return friends.find((f) => f.userId.trim().toLowerCase() === norm) ?? null;
  }, [profileModalFriendId, friends]);

  const inspectedFriendActiveRoom = useMemo(
    () =>
      inspectedFriend && !activeRoomId
        ? getActiveRoomForFriend(inspectedFriend, friends, activeRoomId)
        : null,
    [inspectedFriend, friends, activeRoomId]
  );

  const handleCloseFriendProfile = useCallback(
    () => openFriendProfile(null),
    [openFriendProfile]
  );
  const handleFriendCall = useCallback(
    (userId: string) => {
      if (activeRoomId) {
        inviteToCall(userId);
      } else {
        startCall([userId]);
      }
    },
    [activeRoomId, inviteToCall, startCall]
  );
  const handleCopiedToast = useCallback(
    (msg: string) => pushToast(msg, "success"),
    [pushToast]
  );

  useEffect(() => {
    initializeApp();
  }, [initializeApp]);

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[#0d0f12] text-zinc-100">
      {/* Верхняя кастомная шапка окна с _ □ × */}
      <TitleBar />

      {!profile ? (
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          {configHydrating ? (
            <div className="flex flex-1 items-center justify-center bg-[#0d0f12]" />
          ) : (
            <Suspense fallback={null}>
              <OnboardingModal />
            </Suspense>
          )}
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          {/* Левая панель 240px */}
          <Sidebar />

          {/* Центральная зона + сворачиваемый чат + нижний док (только в активном звонке) */}
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex min-h-0 flex-1 overflow-hidden">
              <CallStage />
              {chatOpen && (
                <Suspense fallback={null}>
                  <ChatPanel />
                </Suspense>
              )}
            </div>
            {activeRoomId && <ControlDock />}
          </div>

          {/* Модальные окна — монтируются и подгружаются строго по требованию */}
          <Suspense fallback={null}>
            {hasIncomingCall && <IncomingCallModal />}
            {streamConfigOpen && <StreamConfigModal />}
            {inviteModalOpen && <InviteModal />}
            {settingsOpen && <SettingsModal />}
            {logoutConfirmOpen && <LogoutConfirmModal />}
            {inspectedFriend && (
              <FriendProfileModal
                friend={inspectedFriend}
                inActiveCall={Boolean(activeRoomId)}
                friendActiveRoom={inspectedFriendActiveRoom}
                connected={connectionState === "connected"}
                onClose={handleCloseFriendProfile}
                onMessage={openDmChat}
                onCall={handleFriendCall}
                onJoinRoom={joinRoom}
                onCopied={handleCopiedToast}
              />
            )}
          </Suspense>

          {/* Компактные уведомления (Toasts) */}
          {toasts.length > 0 && (
            <div
              className={`pointer-events-none fixed z-50 flex flex-col gap-2 ${
                activeRoomId ? "bottom-20 right-5" : "bottom-5 right-5"
              }`}
            >
              {toasts.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => dismissToast(t.id)}
                  className={`pointer-events-auto rounded-xl border px-3.5 py-2 text-left text-xs font-medium shadow-lg transition-opacity ${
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

      {/* Глобальное модальное окно обновлений Windows Desktop */}
      {(availableUpdate || updateDownloadUrl) && updateVersion && updateModalOpen && (
        <Suspense fallback={null}>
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
        </Suspense>
      )}
      <DesktopInputContextMenu />
    </div>
  );
}

export default App;
