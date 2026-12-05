import { useState } from "react";
import { AlertTriangle, Check, Copy, KeyRound, LogOut, X } from "lucide-react";
import { blackBox } from "../features/diagnostics/blackBox";
import { writeClipboardText } from "../services/clipboardService";
import { useAppStore } from "../store/useAppStore";
import { encodeNsec } from "../utils/identity";

export function LogoutConfirmModal() {
  const open = useAppStore((s) => s.logoutConfirmOpen);
  const profile = useAppStore((s) => s.profile);
  const setOpen = useAppStore((s) => s.setLogoutConfirmOpen);
  const logoutProfile = useAppStore((s) => s.logoutProfile);
  const pushToast = useAppStore((s) => s.pushToast);

  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!open || !profile) return null;

  // INVARIANT: Do not render real nsec prefix/suffix into DOM; encode on-demand for sensitive clipboard copy (Audit 10.5).
  const maskedNsec = "nsec1••••••••••••••••••••••••••••••••••••••••••••••••••••••";

  const handleCopyKey = async () => {
    const nsec = encodeNsec(profile.nostrSecretKeyHex);
    const res = await writeClipboardText(nsec, "logout_modal_copy_nsec", {
      sensitive: true,
    });
    if (res.ok) {
      setCopied(true);
      pushToast(
        "Секретный ключ nsec скопирован (буфер очистится через 45 с)",
        "success"
      );
      window.setTimeout(() => setCopied(false), 2_000);
    } else {
      pushToast("Не удалось скопировать ключ", "error");
    }
  };

  const handleConfirmLogout = async () => {
    setBusy(true);
    try {
      await logoutProfile();
    } catch (err) {
      blackBox.logUiActionError("logout_modal_confirm_logout", err);
      pushToast("Не удалось завершить выход из профиля", "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 p-4">
      <div className="w-full max-w-md overflow-hidden rounded-2xl border border-red-500/25 bg-[#14171c] shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/[0.06] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-red-500/15 text-red-400">
              <AlertTriangle className="h-4 w-4" />
            </div>
            <h2 className="text-sm font-semibold text-zinc-100">
              Выход из профиля
            </h2>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => setOpen(false)}
            className="rounded-lg p-1 text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100 disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-5">
          <p className="text-xs leading-relaxed text-zinc-300">
            Вы уверены, что хотите выйти? Сохраните свой секретный ключ (
            <span className="font-mono text-zinc-100">nsec</span>), чтобы потом
            вернуться в этот аккаунт.
          </p>

          <div className="space-y-2.5 rounded-xl border border-white/[0.07] bg-[#0d0f12] p-3.5">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-zinc-400">
              <KeyRound className="h-3.5 w-3.5 text-amber-400" />
              Ключ восстановления ({profile.userId})
            </div>
            <div className="truncate rounded-lg border border-white/[0.06] bg-[#14171c] px-3 py-2 font-mono text-[11px] text-zinc-300">
              {maskedNsec}
            </div>
            <button
              type="button"
              onClick={() => void handleCopyKey()}
              className={`flex w-full items-center justify-center gap-1.5 rounded-xl border py-2 text-xs font-medium transition ${
                copied
                  ? "border-[#10b981]/40 bg-[#10b981]/15 text-[#34d399]"
                  : "border-white/[0.1] bg-white/[0.04] text-zinc-200 hover:bg-white/[0.08]"
              }`}
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5" />
                  Ключ nsec скопирован
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  Скопировать ключ nsec перед выходом
                </>
              )}
            </button>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-white/[0.06] bg-[#0d0f12]/60 px-5 py-3.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => setOpen(false)}
            className="rounded-xl px-4 py-2 text-xs font-medium text-zinc-300 transition hover:bg-white/[0.06] disabled:opacity-50"
          >
            Отмена
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleConfirmLogout()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-red-500 disabled:opacity-50"
          >
            <LogOut className="h-3.5 w-3.5" />
            {busy ? "Выход..." : "Да, выйти"}
          </button>
        </div>
      </div>
    </div>
  );
}
