import { useEffect, useState, type FormEvent } from "react";
import { Check, Link2, Loader2 } from "lucide-react";
import { validateAndCacheDirectAvatarUrl } from "./avatarUploader";

interface DirectAvatarUrlInputProps {
  currentAvatarUrl?: string;
  disabled?: boolean;
  onApplyUrl: (
    url: string,
    persistMeta: { dataUrl?: string | null; mimeType?: string | null }
  ) => void;
  onNotify: (text: string, tone: "info" | "success" | "error") => void;
}

export function DirectAvatarUrlInput({
  currentAvatarUrl,
  disabled = false,
  onApplyUrl,
  onNotify,
}: DirectAvatarUrlInputProps) {
  const initialHttpUrl =
    currentAvatarUrl && /^https?:\/\//i.test(currentAvatarUrl)
      ? currentAvatarUrl
      : "";
  const [urlInput, setUrlInput] = useState(initialHttpUrl);
  const [applying, setApplying] = useState(false);

  useEffect(() => {
    setUrlInput(
      currentAvatarUrl && /^https?:\/\//i.test(currentAvatarUrl)
        ? currentAvatarUrl
        : ""
    );
  }, [currentAvatarUrl]);

  const handleApply = async (e: FormEvent) => {
    e.preventDefault();
    if (disabled || applying) return;

    setApplying(true);
    try {
      const { url, dataUrl, mimeType } =
        await validateAndCacheDirectAvatarUrl(urlInput);
      onApplyUrl(url, { dataUrl, mimeType });
      onNotify(
        dataUrl
          ? "Ссылка на аватар сохранена в Nostr и кэширована локально"
          : "Ссылка на аватар сохранена и опубликована в Nostr",
        "success"
      );
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : "Не удалось применить ссылку",
        "error"
      );
    } finally {
      setApplying(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void handleApply(e)}
      className="space-y-1.5 border-t border-white/[0.06] pt-3"
    >
      <label className="flex items-center gap-1.5 text-[11px] font-medium text-zinc-400">
        <Link2 className="h-3 w-3 text-[#3b82f6]" />
        Прямая ссылка на GIF / фото (необязательно)
      </label>
      <div className="flex items-center gap-2">
        <input
          type="url"
          value={urlInput}
          disabled={disabled || applying}
          onChange={(e) => setUrlInput(e.target.value)}
          placeholder="https://files.catbox.moe/...gif или https://i.imgur.com/...gif"
          className="min-w-0 flex-1 rounded-lg border border-white/[0.08] bg-[#0d0f12] px-3 py-1.5 font-mono text-[11px] text-zinc-100 placeholder-zinc-600 outline-none transition focus:border-[#3b82f6] disabled:opacity-50"
        />
        <button
          type="submit"
          disabled={disabled || applying || urlInput.trim().length < 8}
          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/[0.1] bg-white/[0.05] px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-[#3b82f6]/50 hover:bg-[#3b82f6]/15 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
        >
          {applying ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Check className="h-3.5 w-3.5 text-[#10b981]" />
          )}
          Применить
        </button>
      </div>
    </form>
  );
}
