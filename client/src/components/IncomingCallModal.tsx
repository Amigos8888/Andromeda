import { Phone, PhoneOff } from "lucide-react";
import { useAppStore } from "../store/useAppStore";
import { UserAvatar } from "./UserAvatar";

export function IncomingCallModal() {
  const incomingCall = useAppStore((s) => s.incomingCall);
  const friends = useAppStore((s) => s.friends);
  const acceptIncomingCall = useAppStore((s) => s.acceptIncomingCall);
  const declineIncomingCall = useAppStore((s) => s.declineIncomingCall);

  if (!incomingCall) return null;

  const extraCount = Math.max(0, incomingCall.participants.length - 1);
  const callerAvatarUrl =
    incomingCall.from.avatarUrl ??
    friends.find(
      (f) =>
        f.userId.trim().toLowerCase() ===
        incomingCall.from.userId.trim().toLowerCase()
    )?.avatarUrl;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
      <div className="w-full max-w-sm rounded-2xl border border-white/[0.08] bg-[#14171c] p-6 text-center shadow-2xl">
        <div className="relative mx-auto flex h-20 w-20 items-center justify-center">
          <span className="absolute inset-0 animate-ping rounded-full bg-[#10b981]/25" />
          <UserAvatar
            nickname={incomingCall.from.nickname}
            avatarColor={incomingCall.from.avatarColor}
            avatarUrl={callerAvatarUrl}
            className="h-20 w-20 text-2xl ring-2 ring-[#10b981]"
          />
        </div>

        <h2 className="mt-4 text-base font-semibold text-zinc-100">
          {incomingCall.from.nickname}
        </h2>
        <p className="mt-1 font-mono text-xs text-zinc-400">
          {incomingCall.from.userId}
        </p>
        <p className="mt-2 text-xs text-[#10b981]">
          {extraCount > 0
            ? `Приглашает в групповой звонок (+${extraCount} уч.)`
            : "Входящий голосовой вызов..."}
        </p>

        <div className="mt-6 grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={declineIncomingCall}
            className="flex min-h-[48px] items-center justify-center gap-2 rounded-xl border border-red-500/30 bg-red-500/15 py-2.5 text-xs font-semibold text-red-400 transition hover:bg-red-500/25 md:min-h-0"
          >
            <PhoneOff className="h-4 w-4" />
            Отклонить
          </button>

          <button
            type="button"
            onClick={acceptIncomingCall}
            className="flex min-h-[48px] items-center justify-center gap-2 rounded-xl bg-[#10b981] py-2.5 text-xs font-semibold text-black transition hover:bg-emerald-400 md:min-h-0"
          >
            <Phone className="h-4 w-4" />
            Принять
          </button>
        </div>
      </div>
    </div>
  );
}
