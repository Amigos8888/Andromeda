import { UserPlus, X } from "lucide-react";
import { useAppStore } from "../store/useAppStore";
import { getInitials } from "../utils/identity";

export function InviteModal() {
  const open = useAppStore((s) => s.inviteModalOpen);
  const friends = useAppStore((s) => s.friends);
  const participants = useAppStore((s) => s.participants);
  const pendingCallTargets = useAppStore((s) => s.pendingCallTargets);

  const setOpen = useAppStore((s) => s.setInviteModalOpen);
  const inviteToCall = useAppStore((s) => s.inviteToCall);

  if (!open) return null;

  const participantIds = new Set(participants.map((p) => p.userId));
  const candidates = friends.filter(
    (f) => f.status !== "offline" && !participantIds.has(f.userId)
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
      <div className="w-full max-w-sm rounded-2xl border border-white/[0.08] bg-[#14171c] shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/[0.06] px-5 py-4">
          <h2 className="text-sm font-semibold text-zinc-100">
            Пригласить в звонок ({participants.length}/6)
          </h2>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="rounded-lg p-1 text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-72 space-y-1.5 overflow-y-auto p-4">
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
                  className="flex items-center justify-between rounded-xl border border-white/[0.06] bg-[#0d0f12] px-3 py-2"
                >
                  <div className="flex items-center gap-2.5">
                    <div
                      className="flex h-8 w-8 items-center justify-center rounded-full text-xs font-semibold text-white"
                      style={{ backgroundColor: friend.avatarColor }}
                    >
                      {getInitials(friend.nickname)}
                    </div>
                    <div>
                      <div className="text-xs font-medium text-zinc-100">
                        {friend.nickname}
                      </div>
                      <div className="font-mono text-[10px] text-zinc-500">
                        {friend.userId}
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={isRinging}
                    onClick={() => inviteToCall(friend.userId)}
                    className="inline-flex items-center gap-1 rounded-lg bg-[#3b82f6] px-2.5 py-1.5 text-xs font-medium text-white transition hover:bg-blue-500 disabled:bg-white/[0.06] disabled:text-zinc-400"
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
