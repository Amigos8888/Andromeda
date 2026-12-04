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
import { FriendProfileModal } from "./features/profile/FriendProfileModal";
import { getActiveRoomForFriend } from "./features/rooms/persistentRooms";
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

  const inspectedFriend = profileModalFriendId
    ? friends.find(
        (f) =>
          f.userId.trim().toLowerCase() ===
          profileModalFriendId.trim().toLowerCase()
      ) ?? null
    : null;
  const inspectedFriendActiveRoom =
    inspectedFriend && !activeRoomId
      ? getActiveRoomForFriend(inspectedFriend, friends, activeRoomId)
      : null;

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
            <OnboardingModal />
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
              <ChatPanel />
            </div>
            {activeRoomId && <ControlDock />}
          </div>

          {/* Модальные окна */}
          <IncomingCallModal />
          <StreamConfigModal />
          <InviteModal />
          <SettingsModal />
          <LogoutConfirmModal />
          <FriendProfileModal
            friend={inspectedFriend}
            inActiveCall={Boolean(activeRoomId)}
            friendActiveRoom={inspectedFriendActiveRoom}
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
            onJoinRoom={(roomId) => joinRoom(roomId)}
            onCopied={(msg) => pushToast(msg, "success")}
          />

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
      {(availableUpdate || updateDownloadUrl) && updateVersion && (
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
      <DesktopInputContextMenu />
    </div>
  );
}

export default App;
