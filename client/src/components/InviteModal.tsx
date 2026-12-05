import { UserPlus, X } from "lucide-react";
import { useAppStore } from "../store/useAppStore";
import { UserAvatar } from "./UserAvatar";

export function InviteModal() {
  const open = useAppStore((s) => s.inviteModalOpen);
  const friends = useAppStore((s) => s.friends);
  const friendRuntimePresence = useAppStore((s) => s.friendRuntimePresence);
  const participants = useAppStore((s) => s.participants);
  const pendingCallTargets = useAppStore((s) => s.pendingCallTargets);

  const setOpen = useAppStore((s) => s.setInviteModalOpen);
  const inviteToCall = useAppStore((s) => s.inviteToCall);

  if (!open) return null;

  const participantIds = new Set(participants.map((p) => p.userId));
  const candidates = friends.filter((f) => {
    const status =
      friendRuntimePresence[f.userId.trim().toLowerCase()]?.status ?? f.status;
    return status !== "offline" && !participantIds.has(f.userId);
  });

  return (
    <div className="safe-area-top safe-area-bottom fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
      <div className="flex max-h-[85dvh] w-full max-w-sm flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-[#14171c] shadow-2xl">
        <div className="flex shrink-0 items-center justify-between border-b border-white/[0.06] px-5 py-3.5">
          <h2 className="text-sm font-semibold text-zinc-100">
            Пригласить в звонок ({participants.length}/6)
          </h2>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="flex h-10 w-10 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-2 overflow-y-auto p-4">
          {candidates.length === 0 ? (
            <p className="py-6 text-center text-xs text-zinc-500">
              Нет свободных друзей в сети для приглашения
            </p>
          ) : (
            candidates.map((friend) => {
              const isRinging = pendingCallTargets.includes(friend.userId);
              return (
                <div
                  key={friend.userId}
                  className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-[#0d0f12] px-3 py-2"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <UserAvatar
                      nickname={friend.nickname}
                      avatarColor={friend.avatarColor}
                      avatarUrl={friend.avatarUrl}
                      className="h-9 w-9 shrink-0 text-xs"
                    />
                    <div className="min-w-0">
                      <div className="truncate text-xs font-medium text-zinc-100">
                        {friend.nickname}
                      </div>
                      <div className="truncate font-mono text-[10px] text-zinc-500">
                        {friend.userId}
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={isRinging}
                    onClick={() => inviteToCall(friend.userId)}
                    className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-xl bg-[#3b82f6] px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-blue-500 disabled:bg-white/[0.06] disabled:text-zinc-400"
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    {isRinging ? "Вызов..." : "Позвать"}
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
