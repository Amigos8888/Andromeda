import {
  memo,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type TouchEvent as ReactTouchEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  ClipboardPaste,
  Copy,
  Download,
  FileText,
  Link2,
  Loader2,
  Lock,
  Paperclip,
  Phone,
  PhoneIncoming,
  PhoneMissed,
  PhoneOutgoing,
  RefreshCw,
  Scissors,
  Send,
  X,
} from "lucide-react";
import { blackBox } from "../features/diagnostics/blackBox";
import {
  hasNativeAndroidBridge,
  saveAttachmentToAndroidStorage,
} from "../features/mobile/androidBridge";
import { isAndroidPlatform } from "../features/mobile/platform";
import { CreatorBadge } from "../features/profile/CreatorBadge";
import {
  hasDesktopClipboardContent,
  readClipboardForChatPaste,
  writeClipboardText,
} from "../services/clipboardService";
import { isTauriRuntime, openExternalUrl } from "../services/tauriBridge";
import { useAppStore } from "../store/useAppStore";
import type { ChatAttachment, ChatMessage } from "../types/app";
import { parseMessageTextSegments } from "../utils/chatLinks";
import { formatBytes, formatTimeShort } from "../utils/identity";
import { meshManager } from "../webrtc/meshManager";
import { UserAvatar } from "./UserAvatar";

interface ChatPanelProps {
  mobileFullscreen?: boolean;
  onMobileBack?: () => void;
  onMobileCall?: () => void;
}

interface MessageContextMenuState {
  x: number;
  y: number;
  text: string;
  linkUrl: string | null;
}

const EMPTY_MESSAGES: ChatMessage[] = [];
const FIRST_FRAME_MESSAGES = 16;
const INITIAL_VISIBLE_MESSAGES = 50;
const LOAD_MORE_STEP = 50;
const LONG_PRESS_DELAY_MS = 500;
const LONG_PRESS_MOVE_LIMIT_PX = 10;

interface ChatMessageRowProps {
  msg: ChatMessage;
  isSelf: boolean;
  displayNickname: string;
  displayColor: string;
  resolvedAvatarUrl: string | undefined;
  mobileFullscreen: boolean;
  useNativeAndroidSave: boolean;
  savingProgress: number | undefined;
  onOpenLightbox: (url: string) => void;
  onAndroidDownload: (att: ChatAttachment) => void;
  onBubbleContextMenu: (
    e: ReactMouseEvent<HTMLDivElement>,
    msgText: string
  ) => void;
  onBubbleTouchStart: (
    e: ReactTouchEvent<HTMLDivElement>,
    msgText: string
  ) => void;
  onBubbleTouchMove: (e: ReactTouchEvent<HTMLDivElement>) => void;
  onCancelLongPress: () => void;
}

const ChatMessageRow = memo(function ChatMessageRow({
  msg,
  isSelf,
  displayNickname,
  displayColor,
  resolvedAvatarUrl,
  mobileFullscreen,
  useNativeAndroidSave,
  savingProgress,
  onOpenLightbox,
  onAndroidDownload,
  onBubbleContextMenu,
  onBubbleTouchStart,
  onBubbleTouchMove,
  onCancelLongPress,
}: ChatMessageRowProps) {
  if (msg.callLog) {
    const isMissed =
      msg.callLog.outcome === "missed" || msg.callLog.outcome === "declined";
    return (
      <div className="flex items-center justify-center py-0.5">
        <div
          className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] ${
            isMissed
              ? "border-red-500/25 bg-red-500/10 text-red-300"
              : "border-white/[0.08] bg-white/[0.03] text-zinc-300"
          }`}
        >
          {isMissed ? (
            <PhoneMissed className="h-3.5 w-3.5 shrink-0 text-red-400" />
          ) : msg.callLog.direction === "incoming" ? (
            <PhoneIncoming className="h-3.5 w-3.5 shrink-0 text-[#10b981]" />
          ) : (
            <PhoneOutgoing className="h-3.5 w-3.5 shrink-0 text-[#3b82f6]" />
          )}
          <span>{msg.text}</span>
          <span className="text-[10px] text-zinc-500">
            · {formatTimeShort(msg.timestamp)}
          </span>
        </div>
      </div>
    );
  }

  const att = msg.attachment;
  const isImage = att?.mimeType.startsWith("image/");

  return (
    <div
      className={`flex items-end gap-2 ${
        isSelf ? "flex-row-reverse" : "flex-row"
      }`}
    >
      <UserAvatar
        nickname={displayNickname}
        avatarColor={displayColor}
        avatarUrl={resolvedAvatarUrl}
        className="h-6 w-6 text-[10px]"
      />

      <div
        className={`flex min-w-0 flex-col ${
          isSelf ? "items-end" : "items-start"
        }`}
      >
        <div className="mb-1 flex items-center gap-1.5 px-1 text-[10px] text-zinc-500">
          <span
            className="font-medium"
            style={{ color: isSelf ? "#93c5fd" : msg.senderColor }}
          >
            {isSelf ? "Вы" : msg.senderName}
          </span>
          <span>{formatTimeShort(msg.timestamp)}</span>
        </div>

        <div
          onContextMenu={(e) => onBubbleContextMenu(e, msg.text)}
          onTouchStart={(e) => onBubbleTouchStart(e, msg.text)}
          onTouchMove={onBubbleTouchMove}
          onTouchEnd={onCancelLongPress}
          onTouchCancel={onCancelLongPress}
          className={`${
            mobileFullscreen ? "max-w-[82vw]" : "max-w-[235px]"
          } rounded-2xl border px-3 py-2 text-xs leading-relaxed ${
            isSelf
              ? "border-[#3b82f6]/30 bg-[#3b82f6]/15 text-zinc-100"
              : "border-white/[0.06] bg-[#0d0f12] text-zinc-200"
          }`}
        >
          {msg.text && <MessageTextContent text={msg.text} />}

          {att && (
            <div className="space-y-1.5">
              {isImage && att.url && att.status === "completed" ? (
                <button
                  type="button"
                  onClick={() => {
                    if (att.url) onOpenLightbox(att.url);
                  }}
                  className="block overflow-hidden rounded-lg border border-white/[0.08]"
                >
                  <img
                    src={att.url}
                    alt={att.name}
                    loading="lazy"
                    decoding="async"
                    className="max-h-44 w-full object-cover transition hover:opacity-90"
                  />
                </button>
              ) : (
                <div className="flex items-center gap-2 rounded-lg bg-white/[0.04] p-2">
                  <FileText className="h-4 w-4 shrink-0 text-[#3b82f6]" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-zinc-200">
                      {att.name}
                    </div>
                    <div className="text-[10px] text-zinc-500">
                      {formatBytes(att.size)}
                    </div>
                  </div>
                </div>
              )}

              {att.status !== "completed" ? (
                <div className="space-y-1">
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
                    <div
                      className={`h-full transition-all ${
                        att.status === "failed"
                          ? "bg-red-500"
                          : "bg-[#10b981]"
                      }`}
                      style={{ width: `${att.progress}%` }}
                    />
                  </div>
                  <div className="text-[10px] text-zinc-400">
                    {att.status === "failed"
                      ? "Ошибка передачи"
                      : `${
                          att.status === "sending" ? "Отправка" : "Загрузка"
                        } ${att.progress}%`}
                  </div>
                </div>
              ) : att.url ? (
                useNativeAndroidSave ? (
                  <button
                    type="button"
                    disabled={savingProgress !== undefined}
                    onClick={() => onAndroidDownload(att)}
                    className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border border-blue-500/30 bg-blue-500/10 px-2.5 py-1 text-[11px] font-medium text-blue-300 transition active:bg-blue-500/20 disabled:opacity-60"
                  >
                    {savingProgress !== undefined ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        Сохранение {savingProgress}%
                      </>
                    ) : (
                      <>
                        <Download className="h-3.5 w-3.5" />
                        Скачать ({formatBytes(att.size)})
                      </>
                    )}
                  </button>
                ) : (
                  <a
                    href={att.url}
                    download={att.name}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-400 transition hover:text-blue-300"
                  >
                    <Download className="h-3 w-3" />
                    Скачать ({formatBytes(att.size)})
                  </a>
                )
              ) : (
                <div className="text-[10px] text-zinc-500">
                  Передано в P2P-сессии ({formatBytes(att.size)})
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

const MessageTextContent = memo(function MessageTextContent({
  text,
}: {
  text: string;
}) {
  const segments = useMemo(() => parseMessageTextSegments(text), [text]);
  return (
    <p className="chat-selectable-text select-text cursor-text whitespace-pre-wrap break-words">
      {segments.map((seg, idx) =>
        seg.kind === "link" ? (
          <a
            key={`${idx}:${seg.href}`}
            href={seg.href}
            data-chat-link={seg.href}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              void openExternalUrl(seg.href);
            }}
            className="cursor-pointer break-all text-blue-400 underline decoration-blue-400/50 underline-offset-2 transition hover:text-blue-300 hover:decoration-blue-300"
          >
            {seg.text}
          </a>
        ) : (
          <span key={idx}>{seg.text}</span>
        )
      )}
    </p>
  );
});

interface InputContextMenuState {
  x: number;
  y: number;
  selStart: number;
  selEnd: number;
  hasSelection: boolean;
  canPaste: boolean;
}

const ChatComposerForm = memo(function ChatComposerForm({
  mobileFullscreen,
  onSendText,
  onSendFile,
  onNotify,
}: {
  mobileFullscreen: boolean;
  onSendText: (text: string) => void;
  onSendFile: (file: File) => void;
  onNotify: (text: string, tone?: "info" | "success" | "error") => void;
}) {
  const [draft, setDraft] = useState("");
  const [inputMenu, setInputMenu] = useState<InputContextMenuState | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textInputRef = useRef<HTMLInputElement | null>(null);
  const inputMenuRef = useRef<HTMLDivElement | null>(null);
  const clipboardCheckSeqRef = useRef(0);

  const isDesktopInput = !isAndroidPlatform();

  useEffect(() => {
    if (!inputMenu) return;
    const close = () => setInputMenu(null);
    const handlePointerDown = (e: Event) => {
      const target = e.target as Node | null;
      if (inputMenuRef.current && target && inputMenuRef.current.contains(target)) {
        return;
      }
      setInputMenu(null);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setInputMenu(null);
      }
    };
    window.addEventListener("pointerdown", handlePointerDown, { capture: true });
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, {
        capture: true,
      });
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [inputMenu]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!draft.trim()) return;
    onSendText(draft);
    setDraft("");
  };

  // Вставка скриншотов прямо из буфера обмена (Ctrl+V), включая резервный Win32 CF_DIB в WebView2
  const handlePaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const items = e.clipboardData?.items;
    if (items) {
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item && item.kind === "file") {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            const namedFile =
              file.name && file.name !== "image.png"
                ? file
                : new File([file], `screenshot-${Date.now()}.png`, {
                    type: file.type || "image/png",
                  });
            onSendFile(namedFile);
            return;
          }
        }
      }
    }

    const files = e.clipboardData?.files;
    if (files && files.length > 0) {
      const firstFile = files[0];
      if (firstFile) {
        e.preventDefault();
        const namedFile =
          firstFile.name && firstFile.name !== "image.png"
            ? firstFile
            : new File([firstFile], `screenshot-${Date.now()}.png`, {
                type: firstFile.type || "image/png",
              });
        onSendFile(namedFile);
        return;
      }
    }

    // В Windows WebView2 скриншоты Win+Shift+S (CF_DIB) иногда приходят в onPaste с пустым clipboardData
    const plainText = e.clipboardData?.getData("text/plain") ?? "";
    if (!plainText && isDesktopInput && isTauriRuntime()) {
      void readClipboardForChatPaste("chat_input_ctrl_v_fallback")
        .then((payload) => {
          if (payload.kind === "image") {
            onSendFile(payload.file);
          }
        })
        .catch((err) => {
          blackBox.logUiActionError("chat_input_ctrl_v_fallback", err);
        });
    }
  };

  // Кастомное контекстное меню поля ввода на ПК (строго 3 пункта: Вставить, Копировать, Вырезать).
  // Рендерится через portal в document.body, чтобы CSS `contain: layout` у <aside> не смещал position: fixed.
  const handleInputContextMenu = (e: ReactMouseEvent<HTMLInputElement>) => {
    if (!isDesktopInput) return;
    e.preventDefault();
    e.stopPropagation();

    try {
      const inputEl = textInputRef.current ?? e.currentTarget;
      const selStart = inputEl.selectionStart ?? draft.length;
      const selEnd = inputEl.selectionEnd ?? draft.length;
      const hasSelection = selEnd > selStart;

      if (document.activeElement !== inputEl) {
        inputEl.focus();
        inputEl.setSelectionRange(selStart, selEnd);
      }

      const menuW = 184;
      const menuH = 124;
      const maxX = Math.max(8, window.innerWidth - menuW - 8);
      const maxY = Math.max(8, window.innerHeight - menuH - 8);
      const x = Math.max(8, Math.min(e.clientX, maxX));
      const y = Math.max(8, Math.min(e.clientY, maxY));

      const reqSeq = ++clipboardCheckSeqRef.current;
      setInputMenu({
        x,
        y,
        selStart,
        selEnd,
        hasSelection,
        canPaste: true,
      });

      void hasDesktopClipboardContent("chat_input_context_menu")
        .then((hasContent) => {
          if (clipboardCheckSeqRef.current !== reqSeq) return;
          if (hasContent === false) {
            setInputMenu((prev) => (prev ? { ...prev, canPaste: false } : null));
          }
        })
        .catch((err) => {
          blackBox.logUiActionError("chat_input_context_menu_check", err);
        });
    } catch (err) {
      blackBox.logUiActionError("chat_input_context_menu_open", err);
    }
  };

  const handleMenuPaste = async () => {
    const snapshot = inputMenu;
    setInputMenu(null);
    if (!snapshot || !snapshot.canPaste) return;

    try {
      // Отдаём 1 кадр закрытию меню перед асинхронным чтением буфера обмена, исключая UI_LAG фриз
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      const payload = await readClipboardForChatPaste("chat_input_paste");
      if (payload.kind === "image") {
        onSendFile(payload.file);
        return;
      }
      if (payload.kind === "text" && payload.text.length > 0) {
        const capped =
          payload.text.length > 16_384
            ? payload.text.slice(0, 16_384)
            : payload.text;
        const normalized = capped.replace(/\r?\n/g, " ");
        const start = Math.max(0, Math.min(snapshot.selStart, draft.length));
        const end = Math.max(start, Math.min(snapshot.selEnd, draft.length));
        const nextDraft = `${draft.slice(0, start)}${normalized}${draft.slice(end)}`;
        const nextCaret = start + normalized.length;
        setDraft(nextDraft);
        window.requestAnimationFrame(() => {
          const el = textInputRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(nextCaret, nextCaret);
          }
        });
        return;
      }
      if (payload.kind === "empty") {
        onNotify("Буфер обмена пуст", "info");
        return;
      }
      onNotify("Не удалось вставить данные из буфера обмена", "error");
    } catch (err) {
      blackBox.logUiActionError("chat_input_menu_paste", err);
      onNotify("Не удалось вставить данные из буфера обмена", "error");
    }
  };

  const handleMenuCopy = async () => {
    const snapshot = inputMenu;
    setInputMenu(null);
    if (!snapshot || !snapshot.hasSelection) return;
    try {
      const selected = draft.slice(snapshot.selStart, snapshot.selEnd);
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      if (selected) {
        const res = await writeClipboardText(selected, "chat_input_copy");
        if (!res.ok) {
          onNotify("Не удалось скопировать текст", "error");
        }
      }
      textInputRef.current?.focus();
    } catch (err) {
      blackBox.logUiActionError("chat_input_menu_copy", err);
      onNotify("Не удалось скопировать текст", "error");
    }
  };

  const handleMenuCut = async () => {
    const snapshot = inputMenu;
    setInputMenu(null);
    if (!snapshot || !snapshot.hasSelection) return;
    try {
      const start = Math.max(0, Math.min(snapshot.selStart, draft.length));
      const end = Math.max(start, Math.min(snapshot.selEnd, draft.length));
      const selected = draft.slice(start, end);
      if (!selected) return;
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      const res = await writeClipboardText(selected, "chat_input_cut");
      if (!res.ok) {
        onNotify("Не удалось вырезать текст в буфер обмена", "error");
        textInputRef.current?.focus();
        return;
      }
      const nextDraft = `${draft.slice(0, start)}${draft.slice(end)}`;
      setDraft(nextDraft);
      window.requestAnimationFrame(() => {
        const el = textInputRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(start, start);
        }
      });
    } catch (err) {
      blackBox.logUiActionError("chat_input_menu_cut", err);
      onNotify("Не удалось вырезать текст", "error");
    }
  };

  return (
    <>
      <form
        onSubmit={handleSubmit}
        className={`flex shrink-0 items-center gap-2 border-t border-white/[0.06] p-3 ${
          mobileFullscreen ? "safe-area-bottom" : ""
        }`}
      >
        <input
          ref={fileInputRef}
          type="file"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) {
              onSendFile(file);
            }
            e.target.value = "";
          }}
        />

        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          title="Отправить файл (P2P до 256 МБ)"
          className={`flex shrink-0 items-center justify-center rounded-xl border border-white/[0.06] bg-[#0d0f12] text-zinc-400 transition hover:text-zinc-100 ${
            mobileFullscreen ? "h-11 w-11" : "h-9 w-9"
          }`}
        >
          <Paperclip className="h-4 w-4" />
        </button>

        <input
          ref={textInputRef}
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onPaste={handlePaste}
          onContextMenu={handleInputContextMenu}
          placeholder={
            mobileFullscreen
              ? "Написать сообщение..."
              : "Сообщение или Ctrl+V скрин..."
          }
          className={`min-w-0 flex-1 rounded-xl border border-white/[0.06] bg-[#0d0f12] px-3 text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-[#3b82f6] ${
            mobileFullscreen ? "h-11 text-sm" : "h-9 text-xs"
          }`}
        />

        <button
          type="submit"
          disabled={!draft.trim()}
          className={`flex shrink-0 items-center justify-center rounded-xl bg-[#3b82f6] text-white transition hover:bg-blue-500 disabled:opacity-40 ${
            mobileFullscreen ? "h-11 w-11" : "h-9 w-9"
          }`}
        >
          <Send className="h-4 w-4" />
        </button>
      </form>

      {inputMenu &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={inputMenuRef}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            style={{ left: `${inputMenu.x}px`, top: `${inputMenu.y}px` }}
            className="fixed z-[90] min-w-[176px] overflow-hidden rounded-xl border border-white/[0.1] bg-[#181c23]/95 p-1 shadow-2xl backdrop-blur-md"
          >
            <button
              type="button"
              disabled={!inputMenu.canPaste}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void handleMenuPaste()}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-zinc-100 transition hover:bg-white/[0.08] active:bg-white/[0.12] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
            >
              <ClipboardPaste className="h-3.5 w-3.5 shrink-0 text-blue-400" />
              <span>Вставить</span>
            </button>
            <button
              type="button"
              disabled={!inputMenu.hasSelection}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void handleMenuCopy()}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-zinc-100 transition hover:bg-white/[0.08] active:bg-white/[0.12] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
            >
              <Copy className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
              <span>Копировать</span>
            </button>
            <button
              type="button"
              disabled={!inputMenu.hasSelection}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void handleMenuCut()}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-zinc-100 transition hover:bg-white/[0.08] active:bg-white/[0.12] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
            >
              <Scissors className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
              <span>Вырезать</span>
            </button>
          </div>,
          document.body
        )}
    </>
  );
});

export function ChatPanel({
  mobileFullscreen = false,
  onMobileBack,
  onMobileCall,
}: ChatPanelProps = {}) {
  const profile = useAppStore((s) => s.profile);
  const friends = useAppStore((s) => s.friends);
  const activeRoomId = useAppStore((s) => s.activeRoomId);
  const participants = useAppStore((s) => s.participants);
  const chatOpen = useAppStore((s) => s.chatOpen);
  const activeChatChannel = useAppStore((s) => s.activeChatChannel);
  const messages = useAppStore(
    (s) => s.messagesByChannel[s.activeChatChannel] ?? EMPTY_MESSAGES
  );
  const dmReadyPeers = useAppStore((s) => s.dmReadyPeers);
  const dmConnectionState = useAppStore((s) => s.dmConnectionState);
  const connectionState = useAppStore((s) => s.connectionState);

  const setChatOpen = useAppStore((s) => s.setChatOpen);
  const openCallChat = useAppStore((s) => s.openCallChat);
  const openFriendProfile = useAppStore((s) => s.openFriendProfile);
  const reconnectDmChat = useAppStore((s) => s.reconnectDmChat);
  const sendChatText = useAppStore((s) => s.sendChatText);
  const sendChatFile = useAppStore((s) => s.sendChatFile);
  const pushToast = useAppStore((s) => s.pushToast);

  const [dragging, setDragging] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState(FIRST_FRAME_MESSAGES);
  const [contextMenu, setContextMenu] =
    useState<MessageContextMenuState | null>(null);
  const [savingFileProgress, setSavingFileProgress] = useState<
    Record<string, number>
  >({});
  const downloadDebounceRef = useRef<Record<string, number>>({});
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const pendingScrollAnchorRef = useRef<{
    prevScrollHeight: number;
    prevScrollTop: number;
  } | null>(null);
  const prevChannelRef = useRef<string>(activeChatChannel);
  const prevMessageCountRef = useRef<number>(0);
  const endRef = useRef<HTMLDivElement | null>(null);

  const useNativeAndroidSave = isAndroidPlatform() && hasNativeAndroidBridge();

  const handleAndroidDownloadAttachment = useCallback(
    async (att: ChatAttachment) => {
      if (!att.url) return;
      const now = Date.now();
      const lastClick = downloadDebounceRef.current[att.fileId] ?? 0;
      if (now - lastClick < 700) {
        return;
      }
      downloadDebounceRef.current[att.fileId] = now;
      setSavingFileProgress((prev) =>
        prev[att.fileId] !== undefined ? prev : { ...prev, [att.fileId]: 1 }
      );

      try {
        const res = await saveAttachmentToAndroidStorage({
          blobUrl: att.url,
          fileName: att.name,
          mimeType: att.mimeType,
          onProgress: (pct) => {
            setSavingFileProgress((prev) =>
              prev[att.fileId] === undefined
                ? prev
                : { ...prev, [att.fileId]: pct }
            );
          },
        });
        if (res.ok) {
          pushToast(
            res.savedLocation
              ? `Сохранено в ${res.savedLocation}`
              : `Файл «${att.name}» сохранён`,
            "success"
          );
        } else {
          pushToast(res.error || "Не удалось сохранить файл", "error");
        }
      } catch (err) {
        blackBox.logUiActionError("chat_android_download_attachment", err);
        pushToast("Не удалось сохранить файл", "error");
      } finally {
        setSavingFileProgress((prev) => {
          const next = { ...prev };
          delete next[att.fileId];
          return next;
        });
      }
    },
    [pushToast]
  );

  const handleAndroidDownloadSync = useCallback(
    (att: ChatAttachment) => {
      void handleAndroidDownloadAttachment(att);
    },
    [handleAndroidDownloadAttachment]
  );

  const handleOpenLightbox = useCallback((url: string) => {
    setLightboxUrl(url);
  }, []);

  // O(1) карта аватаров участников и друзей (вместо O(N*M) поиска на каждом сообщении)
  const avatarBySenderNorm = useMemo(() => {
    const map = new Map<string, string | undefined>();
    for (const f of friends) {
      map.set(f.userId.trim().toLowerCase(), f.avatarUrl);
    }
    for (const p of participants) {
      map.set(p.userId.trim().toLowerCase(), p.avatarUrl);
    }
    return map;
  }, [friends, participants]);

  // Двухфазное открытие панели (< 16 мс): 1-й кадр рендерит последние 16 сообщений,
  // на следующем rAF через startTransition плавно раскрывает до 50 без фриза главного потока
  useEffect(() => {
    pendingScrollAnchorRef.current = null;
    setContextMenu(null);
    if (!chatOpen && !mobileFullscreen) {
      setVisibleCount(FIRST_FRAME_MESSAGES);
      return;
    }
    setVisibleCount(FIRST_FRAME_MESSAGES);
    const rafId = window.requestAnimationFrame(() => {
      startTransition(() => {
        setVisibleCount((prev) => Math.max(prev, INITIAL_VISIBLE_MESSAGES));
      });
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [activeChatChannel, chatOpen, mobileFullscreen]);

  const cancelLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressOriginRef.current = null;
  }, []);

  useEffect(() => () => cancelLongPress(), [cancelLongPress]);

  // Закрытие кастомного контекстного меню по клику снаружи или клавише Escape
  useEffect(() => {
    if (!contextMenu) return;
    const handlePointerDown = (e: Event) => {
      const target = e.target as Node | null;
      if (contextMenuRef.current && target && contextMenuRef.current.contains(target)) {
        return;
      }
      setContextMenu(null);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setContextMenu(null);
      }
    };
    window.addEventListener("pointerdown", handlePointerDown, { capture: true });
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, {
        capture: true,
      });
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [contextMenu]);

  const openMessageContextMenu = useCallback(
    (
      clientX: number,
      clientY: number,
      targetEl: HTMLElement | null,
      fullText: string
    ) => {
      const cleanFull = fullText.trim();
      if (!cleanFull) return;

      const linkEl = targetEl?.closest("a[data-chat-link]") ?? null;
      const linkUrl = linkEl?.getAttribute("data-chat-link") ?? null;

      let copyableText = cleanFull;
      if (typeof window !== "undefined") {
        const selected = window.getSelection()?.toString().trim() ?? "";
        if (selected && cleanFull.includes(selected)) {
          copyableText = selected;
        }
      }

      const menuW = 196;
      const menuH = linkUrl ? 92 : 48;
      const maxX = Math.max(8, window.innerWidth - menuW - 8);
      const maxY = Math.max(8, window.innerHeight - menuH - 8);
      setContextMenu({
        x: Math.max(8, Math.min(clientX, maxX)),
        y: Math.max(8, Math.min(clientY, maxY)),
        text: copyableText,
        linkUrl,
      });
    },
    []
  );

  const handleBubbleContextMenu = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>, msgText: string) => {
      if (!msgText.trim()) return;
      e.preventDefault();
      e.stopPropagation();
      openMessageContextMenu(
        e.clientX,
        e.clientY,
        e.target as HTMLElement | null,
        msgText
      );
    },
    [openMessageContextMenu]
  );

  const handleBubbleTouchStart = useCallback(
    (e: ReactTouchEvent<HTMLDivElement>, msgText: string) => {
      if (!msgText.trim() || e.touches.length !== 1) return;
      cancelLongPress();
      const touch = e.touches[0];
      if (!touch) return;
      const startX = touch.clientX;
      const startY = touch.clientY;
      const targetEl = e.target as HTMLElement | null;
      longPressOriginRef.current = { x: startX, y: startY };
      longPressTimerRef.current = window.setTimeout(() => {
        longPressTimerRef.current = null;
        openMessageContextMenu(startX, startY, targetEl, msgText);
      }, LONG_PRESS_DELAY_MS);
    },
    [cancelLongPress, openMessageContextMenu]
  );

  const handleBubbleTouchMove = useCallback(
    (e: ReactTouchEvent<HTMLDivElement>) => {
      const origin = longPressOriginRef.current;
      const touch = e.touches[0];
      if (!origin || !touch) return;
      if (
        Math.abs(touch.clientX - origin.x) > LONG_PRESS_MOVE_LIMIT_PX ||
        Math.abs(touch.clientY - origin.y) > LONG_PRESS_MOVE_LIMIT_PX
      ) {
        cancelLongPress();
      }
    },
    [cancelLongPress]
  );

  const handleCopyMenuAction = useCallback(
    async (value: string, context: string) => {
      setContextMenu(null);
      try {
        const res = await writeClipboardText(value, context);
        if (res.ok) {
          pushToast("Скопировано", "success");
        } else {
          pushToast("Не удалось скопировать", "error");
        }
      } catch (err) {
        blackBox.logUiActionError(context, err);
        pushToast("Не удалось скопировать", "error");
      }
    },
    [pushToast]
  );

  const handleSendFileCallback = useCallback(
    (file: File) => {
      void sendChatFile(file);
    },
    [sendChatFile]
  );

  const visibleMessages = useMemo(
    () =>
      messages.length > visibleCount
        ? messages.slice(messages.length - visibleCount)
        : messages,
    [messages, visibleCount]
  );
  const hiddenCount = Math.max(0, messages.length - visibleMessages.length);

  const loadEarlierMessages = () => {
    if (hiddenCount <= 0) return;
    const container = scrollContainerRef.current;
    if (container && !pendingScrollAnchorRef.current) {
      pendingScrollAnchorRef.current = {
        prevScrollHeight: container.scrollHeight,
        prevScrollTop: container.scrollTop,
      };
    }
    setVisibleCount((prev) => Math.min(messages.length, prev + LOAD_MORE_STEP));
  };

  // Сохраняем позицию скролла при подгрузке ранних сообщений вверх
  useLayoutEffect(() => {
    const anchor = pendingScrollAnchorRef.current;
    if (!anchor) return;
    pendingScrollAnchorRef.current = null;
    const container = scrollContainerRef.current;
    if (!container) return;
    const delta = container.scrollHeight - anchor.prevScrollHeight;
    container.scrollTop = Math.max(0, anchor.prevScrollTop + delta);
  }, [visibleCount, visibleMessages.length]);

  // На открытии/смене канала — мгновенный скролл через rAF без тяжелого smooth-reflow;
  // при новом сообщении — плавный скролл только если пользователь уже внизу или написал сам.
  useEffect(() => {
    const channelChanged = prevChannelRef.current !== activeChatChannel;
    const prevCount = prevMessageCountRef.current;
    prevChannelRef.current = activeChatChannel;
    prevMessageCountRef.current = messages.length;

    if (!chatOpen && !mobileFullscreen) return;

    if (channelChanged || prevCount === 0) {
      const rafId = window.requestAnimationFrame(() => {
        const container = scrollContainerRef.current;
        if (container) {
          container.scrollTop = container.scrollHeight;
        }
      });
      return () => window.cancelAnimationFrame(rafId);
    }

    if (messages.length > prevCount) {
      const container = scrollContainerRef.current;
      const latest = messages[messages.length - 1];
      const isSelfLatest = latest?.senderId === profile?.userId;
      const nearBottom =
        !container ||
        container.scrollHeight - container.scrollTop - container.clientHeight < 140;
      if (isSelfLatest || nearBottom) {
        const rafId = window.requestAnimationFrame(() => {
          endRef.current?.scrollIntoView({ behavior: "smooth" });
        });
        return () => window.cancelAnimationFrame(rafId);
      }
    }
    return undefined;
  }, [messages.length, activeChatChannel, chatOpen, mobileFullscreen, profile?.userId]);

  if (!chatOpen && !mobileFullscreen) {
    return null;
  }

  const isCallChannel = activeChatChannel === "call";
  const targetFriend = !isCallChannel
    ? friends.find((f) => f.userId === activeChatChannel)
    : null;

  const isP2pReady = isCallChannel
    ? participants.length > 1
    : Boolean(dmReadyPeers[activeChatChannel]) ||
      meshManager.isDmConnected(activeChatChannel);

  const dmState = !isCallChannel
    ? (dmConnectionState[activeChatChannel] ??
        dmConnectionState[activeChatChannel.trim().toLowerCase()] ??
        "idle")
    : "idle";
  const isDmRelayFallback = !isP2pReady && dmState === "relay_fallback";
  const isDmFailed = !isP2pReady && dmState === "failed";
  const isNostrConnected = connectionState === "connected";

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) return;
    for (let i = 0; i < files.length; i += 1) {
      const f = files[i];
      if (f) {
        void sendChatFile(f);
      }
    }
  };

  return (
    <>
      <aside
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        style={{ contain: "layout style" }}
        className={`relative flex flex-col bg-[#14171c] ${
          mobileFullscreen
            ? "min-h-0 w-full flex-1"
            : "h-full w-[320px] shrink-0 border-l border-white/[0.06]"
        } ${dragging ? "ring-2 ring-inset ring-[#3b82f6]" : ""}`}
      >
        {/* Шапка чата */}
        <div
          className={`flex shrink-0 items-center justify-between gap-2 border-b border-white/[0.06] ${
            mobileFullscreen ? "safe-area-top min-h-[60px] px-3 py-2" : "h-14 px-4"
          }`}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            {mobileFullscreen && onMobileBack && (
              <button
                type="button"
                onClick={onMobileBack}
                className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-3 text-xs font-semibold text-zinc-100 active:bg-white/[0.1]"
              >
                <ArrowLeft className="h-4 w-4" />
                <span>Назад</span>
              </button>
            )}
            {!isCallChannel && targetFriend ? (
              <div className="flex min-w-0 items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => openFriendProfile(targetFriend.userId)}
                  title={`Открыть профиль ${targetFriend.nickname}`}
                  className="shrink-0 rounded-full transition hover:opacity-90"
                >
                  <UserAvatar
                    nickname={targetFriend.nickname}
                    avatarColor={targetFriend.avatarColor}
                    avatarUrl={targetFriend.avatarUrl}
                    className="h-8 w-8 text-xs"
                  />
                </button>
                <div className="min-w-0">
                  <button
                    type="button"
                    onClick={() => openFriendProfile(targetFriend.userId)}
                    title={`Открыть профиль ${targetFriend.nickname}`}
                    className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 text-left transition hover:opacity-90"
                  >
                    <span className="min-w-0 max-w-full truncate text-xs font-semibold text-zinc-100">
                      {targetFriend.nickname}
                    </span>
                    <CreatorBadge pubkey={targetFriend.nostrPubkey} compact />
                  </button>
                  <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-zinc-500">
                    <Lock
                      className={`h-3 w-3 shrink-0 ${
                        isDmFailed
                          ? "text-amber-400"
                          : isDmRelayFallback
                            ? "text-blue-400"
                            : "text-[#10b981]"
                      }`}
                    />
                    <span className="truncate">
                      {isP2pReady
                        ? "P2P DataChannel активен"
                        : isDmRelayFallback
                          ? "Переключение на TURN-релей..."
                          : isDmFailed
                            ? isNostrConnected
                              ? "Чат готов (Nostr E2E)"
                              : "P2P-канал не установлен"
                            : targetFriend.status === "offline"
                              ? "Друг не в сети"
                              : isNostrConnected
                                ? "Чат готов · прогрев P2P..."
                                : "Установка P2P-канала..."}
                    </span>
                    {isDmFailed && (
                      <button
                        type="button"
                        onClick={() => reconnectDmChat(targetFriend.userId)}
                        title="Повторить установку P2P-канала"
                        className="inline-flex shrink-0 items-center gap-1 rounded bg-white/[0.08] px-1.5 py-0.5 text-[10px] font-medium text-blue-300 transition hover:bg-white/[0.14] hover:text-blue-200"
                      >
                        <RefreshCw className="h-2.5 w-2.5" />
                        <span>Переподключить</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="truncate text-xs font-semibold text-zinc-100">
                    {isCallChannel ? "Чат звонка" : activeChatChannel}
                  </span>
                </div>
                <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-zinc-500">
                  <Lock
                    className={`h-3 w-3 shrink-0 ${
                      isDmFailed
                        ? "text-amber-400"
                        : isDmRelayFallback
                          ? "text-blue-400"
                          : "text-[#10b981]"
                    }`}
                  />
                  <span className="truncate">
                    {isP2pReady
                      ? "P2P DataChannel активен"
                      : isCallChannel
                        ? "Ожидание участников..."
                        : isDmRelayFallback
                          ? "Переключение на TURN-релей..."
                          : isDmFailed
                            ? isNostrConnected
                              ? "Чат готов (Nostr E2E)"
                              : "P2P-канал не установлен"
                            : isNostrConnected
                              ? "Чат готов · прогрев P2P..."
                              : "Установка P2P-канала..."}
                  </span>
                  {!isCallChannel && isDmFailed && (
                    <button
                      type="button"
                      onClick={() => reconnectDmChat(activeChatChannel)}
                      title="Повторить установку P2P-канала"
                      className="inline-flex shrink-0 items-center gap-1 rounded bg-white/[0.08] px-1.5 py-0.5 text-[10px] font-medium text-blue-300 transition hover:bg-white/[0.14] hover:text-blue-200"
                    >
                      <RefreshCw className="h-2.5 w-2.5" />
                      <span>Переподключить</span>
                    </button>
                  )}
                </div>
              </div>
            )}
            {!mobileFullscreen && activeRoomId && !isCallChannel && (
              <button
                type="button"
                onClick={openCallChat}
                className="shrink-0 rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-zinc-300 transition hover:bg-white/[0.1]"
              >
                К звонку
              </button>
            )}
          </div>

          {mobileFullscreen ? (
            onMobileCall && !isCallChannel ? (
              <button
                type="button"
                onClick={onMobileCall}
                title="Позвонить"
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-[#10b981]/35 bg-[#10b981]/15 text-[#10b981] active:bg-[#10b981]/25"
              >
                <Phone className="h-5 w-5" />
              </button>
            ) : null
          ) : (
            <button
              type="button"
              onClick={() => setChatOpen(false)}
              title="Свернуть чат"
              className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        {/* Сообщения */}
        <div
          ref={scrollContainerRef}
          style={{ contain: "layout style" }}
          onScroll={(e) => {
            if (contextMenu) {
              setContextMenu(null);
            }
            if (
              hiddenCount > 0 &&
              e.currentTarget.scrollTop < 60 &&
              !pendingScrollAnchorRef.current
            ) {
              loadEarlierMessages();
            }
          }}
          className="flex-1 space-y-3 overflow-y-auto px-3.5 py-3"
        >
          {messages.length === 0 ? (
            <div className="mt-10 px-4 text-center text-xs leading-relaxed text-zinc-500">
              Сообщения, скриншоты (<kbd className="rounded bg-white/[0.07] px-1 py-0.5 font-mono text-[10px] text-zinc-300">Ctrl+V</kbd>) и файлы передаются напрямую по шифрованному P2P-каналу без хранения на сервере.
            </div>
          ) : (
            <>
              {hiddenCount > 0 && (
                <div className="flex justify-center pb-1">
                  <button
                    type="button"
                    onClick={loadEarlierMessages}
                    className="rounded-full border border-white/[0.08] bg-white/[0.04] px-3 py-1 text-[11px] font-medium text-zinc-300 transition hover:bg-white/[0.09] hover:text-zinc-100"
                  >
                    Показать ранние сообщения ({hiddenCount})
                  </button>
                </div>
              )}
              {visibleMessages.map((msg) => {
                const isSelf = msg.senderId === profile?.userId;
                const senderNorm = msg.senderId.trim().toLowerCase();
                const resolvedAvatarUrl = isSelf
                  ? profile?.avatarUrl
                  : avatarBySenderNorm.has(senderNorm)
                    ? avatarBySenderNorm.get(senderNorm)
                    : msg.senderAvatarUrl;
                return (
                  <ChatMessageRow
                    key={msg.id}
                    msg={msg}
                    isSelf={isSelf}
                    displayNickname={
                      isSelf
                        ? (profile?.nickname ?? msg.senderName)
                        : msg.senderName
                    }
                    displayColor={
                      isSelf
                        ? (profile?.avatarColor ?? msg.senderColor)
                        : msg.senderColor
                    }
                    resolvedAvatarUrl={resolvedAvatarUrl}
                    mobileFullscreen={mobileFullscreen}
                    useNativeAndroidSave={useNativeAndroidSave}
                    savingProgress={
                      msg.attachment
                        ? savingFileProgress[msg.attachment.fileId]
                        : undefined
                    }
                    onOpenLightbox={handleOpenLightbox}
                    onAndroidDownload={handleAndroidDownloadSync}
                    onBubbleContextMenu={handleBubbleContextMenu}
                    onBubbleTouchStart={handleBubbleTouchStart}
                    onBubbleTouchMove={handleBubbleTouchMove}
                    onCancelLongPress={cancelLongPress}
                  />
                );
              })}
            </>
          )}
          <div ref={endRef} />
        </div>

        {/* Оверлей Drag & Drop */}
        {dragging && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[#0d0f12]/85 backdrop-blur-sm">
            <div className="rounded-xl border border-dashed border-[#3b82f6] px-5 py-4 text-center text-xs font-medium text-blue-300">
              Отпустите файл для прямой P2P-отправки
            </div>
          </div>
        )}

        {/* Поле ввода (изолированный компонент — ввод не перерендеривает ленту сообщений) */}
        <ChatComposerForm
          mobileFullscreen={mobileFullscreen}
          onSendText={sendChatText}
          onSendFile={handleSendFileCallback}
          onNotify={pushToast}
        />
      </aside>

      {/* Кастомное компактное контекстное меню для сообщений чата */}
      {contextMenu &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={contextMenuRef}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
            className="fixed z-[85] min-w-[184px] overflow-hidden rounded-xl border border-white/[0.1] bg-[#181c23]/95 p-1 shadow-2xl backdrop-blur-md"
          >
            <button
              type="button"
              onClick={() =>
                void handleCopyMenuAction(
                  contextMenu.text,
                  "chat_message_copy_text"
                )
              }
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-zinc-100 transition hover:bg-white/[0.08] active:bg-white/[0.12]"
            >
              <Copy className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
              <span>Копировать текст</span>
            </button>
            {contextMenu.linkUrl && (
              <button
                type="button"
                onClick={() =>
                  void handleCopyMenuAction(
                    contextMenu.linkUrl ?? "",
                    "chat_message_copy_link"
                  )
                }
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-zinc-100 transition hover:bg-white/[0.08] active:bg-white/[0.12]"
              >
                <Link2 className="h-3.5 w-3.5 shrink-0 text-blue-400" />
                <span>Копировать ссылку</span>
              </button>
            )}
          </div>,
          document.body
        )}

      {/* Полноразмерный просмотр скриншота */}
      {lightboxUrl && (
        <div
          onClick={() => setLightboxUrl(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-6 backdrop-blur-sm"
        >
          <img
            src={lightboxUrl}
            alt="Скриншот"
            className="max-h-full max-w-full rounded-xl border border-white/10 shadow-2xl"
          />
        </div>
      )}
    </>
  );
}
