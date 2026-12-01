import { useState, type FormEvent } from "react";
import { ArrowRight, ShieldCheck } from "lucide-react";
import { useAppStore } from "../store/useAppStore";
import { AVATAR_PALETTE, getInitials } from "../utils/identity";

export function OnboardingModal() {
  const completeOnboarding = useAppStore((s) => s.completeOnboarding);

  const [nickname, setNickname] = useState("");
  const [avatarColor, setAvatarColor] = useState<string>(AVATAR_PALETTE[0]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (nickname.trim().length < 2) return;
    completeOnboarding(nickname, avatarColor);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0d0f12] p-6">
      <div className="w-full max-w-md rounded-2xl border border-white/[0.06] bg-[#14171c] p-7 shadow-2xl">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-[#10b981] to-[#3b82f6] text-base font-bold text-white">
            Λ
          </div>
          <div>
            <h1 className="text-base font-semibold text-zinc-100">
              Добро пожаловать в Sparta
            </h1>
            <p className="text-xs text-zinc-400">
              Введите никнейм — подключение к P2P-сети произойдет автоматически
            </p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="mt-6 space-y-5">
          <div className="flex items-center gap-4">
            <div
              className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full text-lg font-semibold text-white transition"
              style={{ backgroundColor: avatarColor }}
            >
              {getInitials(nickname || "SP")}
            </div>

            <div className="flex flex-wrap gap-2">
              {AVATAR_PALETTE.map((color) => (
                <button
                  key={color}
                  type="button"
                  onClick={() => setAvatarColor(color)}
                  className={`h-6 w-6 rounded-full transition ${
                    avatarColor === color
                      ? "scale-110 ring-2 ring-white ring-offset-2 ring-offset-[#14171c]"
                      : "opacity-75 hover:opacity-100"
                  }`}
                  style={{ backgroundColor: color }}
                />
              ))}
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-zinc-300">
              Ваш никнейм
            </label>
            <input
              type="text"
              required
              minLength={2}
              maxLength={24}
              autoFocus
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              placeholder="Например, Rustem или Алекс"
              className="w-full rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3.5 py-2.5 text-sm text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-[#3b82f6]"
            />
          </div>

          <div className="flex items-center gap-2 rounded-xl border border-white/[0.05] bg-[#0d0f12]/70 px-3 py-2 text-[11px] text-zinc-400">
            <ShieldCheck className="h-4 w-4 shrink-0 text-[#10b981]" />
            <span>
              Без серверов и регистрации: шифрование NIP-44 + прямой P2P WebRTC
            </span>
          </div>

          <button
            type="submit"
            disabled={nickname.trim().length < 2}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#3b82f6] py-2.5 text-sm font-medium text-white transition hover:bg-blue-500 disabled:opacity-40"
          >
            <span>Войти в Sparta</span>
            <ArrowRight className="h-4 w-4" />
          </button>
        </form>
      </div>
    </div>
  );
}
