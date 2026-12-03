import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertCircle,
  Check,
  Clock,
  Loader2,
  Search,
  UserCheck,
  UserPlus,
  WifiOff,
  X,
} from "lucide-react";
import { UserAvatar } from "../../components/UserAvatar";
import { useAppStore } from "../../store/useAppStore";
import { CreatorBadge } from "../profile/CreatorBadge";
import {
  deriveRelationState,
  parseFriendSearchInput,
  USER_NOT_FOUND_MESSAGE,
  type ResolvedUserProfile,
} from "./friendProtocol";

export interface FriendSearchBoxProps {
  mobileMode?: boolean;
  onRequestSent?: (outcome: "sent" | "accepted_mutual") => void;
  onClose?: () => void;
}

type SearchUiState =
  | { kind: "idle" }
  | { kind: "searching" }
  | { kind: "found"; profile: ResolvedUserProfile }
  | { kind: "not_found"; message: string }
  | { kind: "self"; message: string }
  | { kind: "offline"; message: string };

/**
 * Умный поиск пользователя по позывному (`Ник#цифры`, без учёта регистра и пробелов)
 * либо по прямому `npub1...` / 64-hex ключу с обязательной проверкой по релеям Nostr,
 * защитой от создания контактов-«призраков» и мини-карточкой предпросмотра.
 */
export function FriendSearchBox({
  mobileMode = false,
  onRequestSent,
  onClose,
}: FriendSearchBoxProps) {
  const friends = useAppStore((s) => s.friends);
  const friendEdges = useAppStore((s) => s.friendEdges);
  const friendActionInFlight = useAppStore((s) => s.friendActionInFlight);
  const searchUserForFriend = useAppStore((s) => s.searchUserForFriend);
  const sendFriendRequest = useAppStore((s) => s.sendFriendRequest);

  const [query, setQuery] = useState("");
  const [searchState, setSearchState] = useState<SearchUiState>({
    kind: "idle",
  });
  const requestSeqRef = useRef(0);
  const debounceTimerRef = useRef<number | null>(null);

  const runSearch = async (rawValue: string) => {
    const trimmed = rawValue.trim();
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;

    if (!trimmed) {
      setSearchState({ kind: "idle" });
      return;
    }

    const parsed = parseFriendSearchInput(trimmed);
    if (parsed.kind === "invalid" || parsed.kind === "empty") {
      setSearchState({
        kind: "not_found",
        message: USER_NOT_FOUND_MESSAGE,
      });
      return;
    }

    setSearchState({ kind: "searching" });
    const outcome = await searchUserForFriend(trimmed);
    if (requestSeqRef.current !== seq) {
      return;
    }

    switch (outcome.status) {
      case "found":
        setSearchState({ kind: "found", profile: outcome.profile });
        break;
      case "self":
        setSearchState({
          kind: "self",
          message: "Нельзя отправить заявку самому себе",
        });
        break;
      case "offline":
        setSearchState({
          kind: "offline",
          message: "Нет подключения к сети — поиск недоступен в офлайне",
        });
        break;
      default:
        setSearchState({
          kind: "not_found",
          message: USER_NOT_FOUND_MESSAGE,
        });
        break;
    }
  };

  useEffect(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }

    const trimmed = query.trim();
    if (!trimmed) {
      requestSeqRef.current += 1;
      setSearchState({ kind: "idle" });
      return;
    }

    const parsed = parseFriendSearchInput(trimmed);
    if (parsed.kind === "callsign" || parsed.kind === "pubkey") {
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        void runSearch(trimmed);
      }, 320);
    } else {
      requestSeqRef.current += 1;
      setSearchState((prev) => (prev.kind === "idle" ? prev : { kind: "idle" }));
    }

    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    void runSearch(query);
  };

  // Реактивно вычисляем актуальный статус отношений для найденного пользователя
  const foundProfile =
    searchState.kind === "found" ? searchState.profile : null;
  const foundPk = foundProfile?.nostrPubkey.toLowerCase() ?? "";
  const isAlreadyFriend = Boolean(
    foundProfile &&
      friends.some(
        (f) =>
          (f.nostrPubkey && f.nostrPubkey.toLowerCase() === foundPk) ||
          f.userId.trim().toLowerCase() ===
            foundProfile.userId.trim().toLowerCase()
      )
  );
  const liveRelationState = foundProfile
    ? deriveRelationState(friendEdges[foundPk], isAlreadyFriend)
    : "none";
  const isSending = Boolean(foundPk && friendActionInFlight[foundPk]);

  const handleSendRequest = async () => {
    if (!foundProfile || isSending) return;
    const res = await sendFriendRequest(foundProfile);
    if (res.ok && (res.outcome === "sent" || res.outcome === "accepted_mutual")) {
      onRequestSent?.(res.outcome);
    }
  };

  return (
    <div
      data-testid="friend-search-box"
      className={
        mobileMode
          ? "border-t border-white/[0.06] px-4 py-3"
          : "mt-2 space-y-2"
      }
    >
      <form onSubmit={handleSubmit} className="flex items-center gap-1.5">
        <div className="relative min-w-0 flex-1">
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={mobileMode ? "Ник#1234 или npub..." : "Никнейм#0000"}
            autoFocus
            data-testid="friend-search-input"
            className={
              mobileMode
                ? "min-h-[44px] w-full min-w-0 rounded-xl border border-white/[0.08] bg-[#0d0f12] pl-3.5 pr-9 text-sm text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-[#3b82f6]"
                : "w-full min-w-0 rounded-lg border border-white/[0.08] bg-[#0d0f12] py-1.5 pl-2.5 pr-7 text-xs text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-[#3b82f6]"
            }
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                setSearchState({ kind: "idle" });
              }}
              aria-label="Очистить поиск"
              className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-zinc-500 transition hover:text-zinc-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <button
          type="submit"
          title="Найти пользователя"
          data-testid="friend-search-submit"
          className={
            mobileMode
              ? "flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl bg-[#3b82f6] px-3.5 text-white transition active:bg-blue-500"
              : "flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-lg bg-[#3b82f6] text-white transition hover:bg-blue-500"
          }
        >
          {searchState.kind === "searching" ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Search className="h-3.5 w-3.5" />
          )}
        </button>
      </form>

      {searchState.kind === "searching" && (
        <div
          data-testid="friend-search-loading"
          className="mt-2 flex items-center gap-2 rounded-lg border border-white/[0.06] bg-[#0d0f12] px-2.5 py-2 text-[11px] text-zinc-400"
        >
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#3b82f6]" />
          <span>Поиск пользователя в сети Nostr...</span>
        </div>
      )}

      {(searchState.kind === "not_found" || searchState.kind === "self") && (
        <div
          role="alert"
          data-testid="friend-search-error"
          className="mt-2 flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-2.5 py-2 text-[11px] text-red-300"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
          <span className="min-w-0 break-words">{searchState.message}</span>
        </div>
      )}

      {searchState.kind === "offline" && (
        <div
          role="status"
          data-testid="friend-search-offline"
          className="mt-2 flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-200"
        >
          <WifiOff className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
          <span className="min-w-0 break-words">{searchState.message}</span>
        </div>
      )}

      {foundProfile && (
        <div
          data-testid="friend-search-preview"
          className="mt-2 rounded-xl border border-white/[0.08] bg-[#0d0f12] p-2.5 shadow-lg"
        >
          <div className="flex items-center gap-2.5">
            <UserAvatar
              nickname={foundProfile.nickname}
              avatarColor={foundProfile.avatarColor}
              avatarUrl={foundProfile.avatarUrl}
              className={mobileMode ? "h-10 w-10 text-xs" : "h-8 w-8 text-xs"}
            />
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 flex-wrap items-center gap-1">
                <span className="truncate text-xs font-semibold text-zinc-100">
                  {foundProfile.nickname}
                </span>
                <CreatorBadge pubkey={foundProfile.nostrPubkey} compact />
              </div>
              <div
                data-testid="friend-preview-userid"
                className="truncate font-mono text-[11px] text-zinc-400"
              >
                {foundProfile.userId}
              </div>
            </div>
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                aria-label="Свернуть поиск"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-500 transition hover:bg-white/[0.06] hover:text-zinc-200"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {liveRelationState === "incoming_pending" && (
            <div className="mt-2 rounded-lg border border-[#10b981]/25 bg-[#10b981]/10 px-2 py-1 text-[10px] text-emerald-300">
              Этот пользователь уже отправил вам заявку — нажатие подтвердит
              дружбу автоматически.
            </div>
          )}

          <div className="mt-2.5">
            {liveRelationState === "friends" ? (
              <button
                type="button"
                disabled
                data-testid="friend-preview-already-friends"
                className={`flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#10b981]/25 bg-[#10b981]/10 text-xs font-medium text-emerald-300 opacity-85 ${
                  mobileMode ? "min-h-[42px] px-3" : "py-1.5 px-2.5"
                }`}
              >
                <UserCheck className="h-3.5 w-3.5 shrink-0" />
                <span>Уже в друзьях</span>
              </button>
            ) : liveRelationState === "outgoing_pending" ? (
              <button
                type="button"
                disabled
                data-testid="friend-preview-pending"
                className={`flex w-full items-center justify-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.04] text-xs font-medium text-zinc-400 ${
                  mobileMode ? "min-h-[42px] px-3" : "py-1.5 px-2.5"
                }`}
              >
                <Clock className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                <span>Запрос отправлен</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={isSending}
                onClick={() => void handleSendRequest()}
                data-testid="friend-preview-add-btn"
                className={`flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#10b981] text-xs font-semibold text-[#051811] transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-55 ${
                  mobileMode ? "min-h-[42px] px-3" : "py-1.5 px-2.5"
                }`}
              >
                {isSending ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>Отправка...</span>
                  </>
                ) : liveRelationState === "incoming_pending" ? (
                  <>
                    <Check className="h-3.5 w-3.5 shrink-0" />
                    <span>Добавить в друзья</span>
                  </>
                ) : (
                  <>
                    <UserPlus className="h-3.5 w-3.5 shrink-0" />
                    <span>Добавить в друзья</span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
