import {
  Fragment,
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
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  Copy,
  Download,
  FileText,
  Link2,
  Lock,
  Paperclip,
  PhoneIncoming,
  PhoneMissed,
  PhoneOutgoing,
  RefreshCw,
  Send,
  X,
} from "lucide-react";
import { blackBox } from "../features/diagnostics/blackBox";
import { CreatorBadge } from "../features/profile/CreatorBadge";
import {
  readClipboardForChatPaste,
  writeClipboardText,
} from "../services/clipboardService";
import { isTauriRuntime, openExternalUrl } from "../services/tauriBridge";
import { useAppStore } from "../store/useAppStore";
import type { ChatMessage } from "../types/app";
import { parseMessageTextSegments } from "../utils/chatLinks";
import {
  formatChatDateSeparator,
  formatTimeShort,
  getLocalCalendarDayKey,
} from "../utils/formatTime";
import { formatBytes } from "../utils/identity";
import { meshManager } from "../webrtc/meshManager";
import { ANDROMEDA_IMAGE_PASTE_EVENT } from "./DesktopInputContextMenu";
import { UserAvatar } from "./UserAvatar";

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

interface LightboxState {
  url: string;
  name: string;
}

interface ChatMessageRowProps {
  msg: ChatMessage;
  isSelf: boolean;
  displayNickname: string;
  displayColor: string;
  resolvedAvatarUrl: string | undefined;
  onOpenLightbox: (url: string, name: string) => void;
  onBubbleContextMenu: (
    e: ReactMouseEvent<HTMLDivElement>,
    msgText: string
  ) => void;
}

const ChatMessageRow = memo(function ChatMessageRow({
  msg,
  isSelf,
  displayNickname,
  displayColor,
  resolvedAvatarUrl,
  onOpenLightbox,
  onBubbleContextMenu,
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
          className={`max-w-[235px] rounded-2xl border px-3 py-2 text-xs leading-relaxed ${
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
                    if (att.url) onOpenLightbox(att.url, att.name || "screenshot.png");
                  }}
                  className="block overflow-hidden rounded-lg border border-white/[0.08]"
                >
                  <img
                    src={att.url}
                    alt={att.name}
                    loading="lazy"
                    decoding="async"
                    referrerPolicy="no-referrer"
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
                <a
                  href={att.url}
                  download={att.name}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-400 transition hover:text-blue-300"
                >
                  <Download className="h-3 w-3" />
                  Скачать ({formatBytes(att.size)})
                </a>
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

const MAX_COMPOSER_HEIGHT_PX = 112;

const ChatComposerForm = memo(function ChatComposerForm({
  onSendText,
  onSendFile,
}: {
  onSendText: (text: string) => void;
  onSendFile: (file: File) => void;
}) {
  const [draft, setDraft] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Авто-высота многострочного поля (Audit 12.5): от 1 строки (~36px) до 4–5 строк (~112px)
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.max(36, Math.min(el.scrollHeight, MAX_COMPOSER_HEIGHT_PX));
    el.style.height = `${nextHeight}px`;
  }, [draft]);

  // Получаем вставку изображения из единого DesktopInputContextMenu (Audit 8.2)
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const onImagePaste = (ev: Event) => {
      const custom = ev as CustomEvent<{ file?: File }>;
      if (custom.detail?.file) {
        onSendFile(custom.detail.file);
      }
    };
    el.addEventListener(ANDROMEDA_IMAGE_PASTE_EVENT, onImagePaste);
    return () => {
      el.removeEventListener(ANDROMEDA_IMAGE_PASTE_EVENT, onImagePaste);
    };
  }, [onSendFile]);

  const submitDraft = () => {
    if (!draft.trim()) return;
    onSendText(draft);
    setDraft("");
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    submitDraft();
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submitDraft();
    }
  };

  // Вставка скриншотов прямо из буфера обмена (Ctrl+V), включая резервный Win32 CF_DIB в WebView2
  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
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
    if (!plainText && isTauriRuntime()) {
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

  return (
    <form
      onSubmit={handleSubmit}
      className="flex shrink-0 items-end gap-2 border-t border-white/[0.06] p-3"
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
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-white/[0.06] bg-[#0d0f12] text-zinc-400 transition hover:text-zinc-100"
      >
        <Paperclip className="h-4 w-4" />
      </button>

      <textarea
        ref={textareaRef}
        rows={1}
        value={draft}
        data-allow-image-paste="true"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        placeholder="Сообщение (Shift+Enter — перенос, Ctrl+V — скрин)..."
        className="max-h-[112px] min-h-[36px] min-w-0 flex-1 resize-none overflow-y-auto rounded-xl border border-white/[0.06] bg-[#0d0f12] px-3 py-2 text-xs leading-snug text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-[#3b82f6]"
      />

      <button
        type="submit"
        disabled={!draft.trim()}
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#3b82f6] text-white transition hover:bg-blue-500 disabled:opacity-40"
      >
        <Send className="h-4 w-4" />
      </button>
    </form>
  );
});

export function ChatPanel() {
  const profile = useAppStore((s) => s.profile);
  const friends = useAppStore((s) => s.friends);
  const activeRoomId = useAppStore((s) => s.activeRoomId);
  const participants = useAppStore((s) => s.participants);
  const chatOpen = useAppStore((s) => s.chatOpen);
  const activeChatChannel = useAppStore((s) => s.activeChatChannel);
  const targetFriendRuntimeStatus = useAppStore((s) => {
    if (s.activeChatChannel === "call") return null;
    const key = s.activeChatChannel.trim().toLowerCase();
    return s.friendRuntimePresence[key]?.status ?? null;
  });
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
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);
  const [visibleCount, setVisibleCount] = useState(FIRST_FRAME_MESSAGES);
  const [contextMenu, setContextMenu] =
    useState<MessageContextMenuState | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollAnchorRef = useRef<{
    prevScrollHeight: number;
    prevScrollTop: number;
  } | null>(null);
  const prevChannelRef = useRef<string>(activeChatChannel);
  const prevMessageCountRef = useRef<number>(0);
  const endRef = useRef<HTMLDivElement | null>(null);

  const handleOpenLightbox = useCallback((url: string, name: string) => {
    setLightbox({ url, name });
  }, []);

  // Закрытие лайтбокса изображения по клавише Escape (Audit 12.5)
  useEffect(() => {
    if (!lightbox) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setLightbox(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightbox]);

  const handleCopyLightboxImage = useCallback(async () => {
    if (!lightbox) return;
    try {
      const resp = await fetch(lightbox.url);
      const blob = await resp.blob();
      const pngBlob =
        blob.type === "image/png" ? blob : new Blob([blob], { type: "image/png" });
      if (
        typeof navigator !== "undefined" &&
        navigator.clipboard &&
        typeof navigator.clipboard.write === "function" &&
        typeof ClipboardItem !== "undefined"
      ) {
        await navigator.clipboard.write([
          new ClipboardItem({ [pngBlob.type]: pngBlob }),
        ]);
        pushToast("Изображение скопировано", "success");
        return;
      }
      pushToast("Копирование изображений недоступно — используйте «Скачать»", "info");
    } catch (err) {
      blackBox.logUiActionError("chat_lightbox_copy_image", err);
      pushToast("Не удалось скопировать изображение — используйте «Скачать»", "info");
    }
  }, [lightbox, pushToast]);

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
    if (!chatOpen) {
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
  }, [activeChatChannel, chatOpen]);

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

    if (!chatOpen) return;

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
  }, [messages.length, activeChatChannel, chatOpen, profile?.userId]);

  if (!chatOpen) {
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
        className={`relative flex h-full w-[320px] shrink-0 flex-col border-l border-white/[0.06] bg-[#14171c] ${
          dragging ? "ring-2 ring-inset ring-[#3b82f6]" : ""
        }`}
      >
        {/* Шапка чата */}
        <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-white/[0.06] px-4">
          <div className="flex min-w-0 items-center gap-2.5">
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
                            : (targetFriendRuntimeStatus ??
                                targetFriend.status) === "offline"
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
            {activeRoomId && !isCallChannel && (
              <button
                type="button"
                onClick={openCallChat}
                className="shrink-0 rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-zinc-300 transition hover:bg-white/[0.1]"
              >
                К звонку
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => setChatOpen(false)}
            title="Свернуть чат"
            className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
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
              {visibleMessages.map((msg, idx) => {
                const isSelf = msg.senderId === profile?.userId;
                const senderNorm = msg.senderId.trim().toLowerCase();
                const resolvedAvatarUrl = isSelf
                  ? profile?.avatarUrl
                  : avatarBySenderNorm.has(senderNorm)
                    ? avatarBySenderNorm.get(senderNorm)
                    : msg.senderAvatarUrl;
                const dayKey = getLocalCalendarDayKey(msg.timestamp);
                const prevMsg = idx > 0 ? visibleMessages[idx - 1] : null;
                const prevDayKey = prevMsg
                  ? getLocalCalendarDayKey(prevMsg.timestamp)
                  : null;
                const showDateSeparator = dayKey !== prevDayKey;
                return (
                  <Fragment key={msg.id}>
                    {showDateSeparator && (
                      <div className="flex items-center gap-2 py-1">
                        <div className="h-px flex-1 bg-white/[0.06]" />
                        <span className="rounded-full border border-white/[0.07] bg-white/[0.03] px-2.5 py-0.5 text-[10px] font-medium text-zinc-400">
                          {formatChatDateSeparator(msg.timestamp)}
                        </span>
                        <div className="h-px flex-1 bg-white/[0.06]" />
                      </div>
                    )}
                    <ChatMessageRow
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
                      onOpenLightbox={handleOpenLightbox}
                      onBubbleContextMenu={handleBubbleContextMenu}
                    />
                  </Fragment>
                );
              })}
            </>
          )}
          <div ref={endRef} />
        </div>

        {/* Оверлей Drag & Drop */}
        {dragging && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[#0d0f12]/90">
            <div className="rounded-xl border border-dashed border-[#3b82f6] px-5 py-4 text-center text-xs font-medium text-blue-300">
              Отпустите файл для прямой P2P-отправки
            </div>
          </div>
        )}

        {/* Поле ввода (изолированный компонент — ввод не перерендеривает ленту сообщений) */}
        <ChatComposerForm
          onSendText={sendChatText}
          onSendFile={handleSendFileCallback}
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
            className="fixed z-[85] min-w-[184px] overflow-hidden rounded-xl border border-white/[0.1] bg-[#181c23] p-1 shadow-xl"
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

      {/* Полноразмерный просмотр скриншота (Escape / Скачать / Копировать, Audit 12.5) */}
      {lightbox && (
        <div
          onClick={() => setLightbox(null)}
          className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/90 p-6"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="mb-3 flex items-center gap-2 rounded-xl border border-white/[0.1] bg-[#14171c]/95 px-2.5 py-1.5 shadow-xl"
          >
            <span className="max-w-[240px] truncate px-1 text-xs font-medium text-zinc-300">
              {lightbox.name}
            </span>
            <a
              href={lightbox.url}
              download={lightbox.name}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.05] px-2.5 py-1 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.12] hover:text-white"
            >
              <Download className="h-3.5 w-3.5 text-blue-400" />
              <span>Скачать</span>
            </a>
            <button
              type="button"
              onClick={() => void handleCopyLightboxImage()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.05] px-2.5 py-1 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.12] hover:text-white"
            >
              <Copy className="h-3.5 w-3.5 text-zinc-300" />
              <span>Копировать</span>
            </button>
            <button
              type="button"
              onClick={() => setLightbox(null)}
              title="Закрыть (Esc)"
              className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-white/[0.1] hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <img
            src={lightbox.url}
            alt={lightbox.name}
            onClick={(e) => e.stopPropagation()}
            referrerPolicy="no-referrer"
            className="max-h-[calc(100vh-110px)] max-w-full rounded-xl border border-white/10 shadow-2xl"
          />
        </div>
      )}
    </>
  );
}
