import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
} from "react";
import {
  ArrowLeft,
  Download,
  FileText,
  Lock,
  Paperclip,
  Phone,
  Send,
  X,
} from "lucide-react";
import { CreatorBadge } from "../features/profile/CreatorBadge";
import { useAppStore } from "../store/useAppStore";
import { formatBytes, formatTimeShort } from "../utils/identity";
import { meshManager } from "../webrtc/meshManager";
import { UserAvatar } from "./UserAvatar";

interface ChatPanelProps {
  mobileFullscreen?: boolean;
  onMobileBack?: () => void;
  onMobileCall?: () => void;
}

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
  const messagesByChannel = useAppStore((s) => s.messagesByChannel);
  const dmReadyPeers = useAppStore((s) => s.dmReadyPeers);

  const setChatOpen = useAppStore((s) => s.setChatOpen);
  const openCallChat = useAppStore((s) => s.openCallChat);
  const openFriendProfile = useAppStore((s) => s.openFriendProfile);
  const sendChatText = useAppStore((s) => s.sendChatText);
  const sendChatFile = useAppStore((s) => s.sendChatFile);

  const [draft, setDraft] = useState("");
  const [dragging, setDragging] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const messages = messagesByChannel[activeChatChannel] ?? [];

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, activeChatChannel, chatOpen]);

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

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!draft.trim()) return;
    sendChatText(draft);
    setDraft("");
  };

  // Вставка скриншотов прямо из буфера обмена (Ctrl+V)
  const handlePaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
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
          void sendChatFile(namedFile);
          return;
        }
      }
    }
  };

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
              <button
                type="button"
                onClick={() => openFriendProfile(targetFriend.userId)}
                title={`Открыть профиль ${targetFriend.nickname}`}
                className="flex min-w-0 items-center gap-2.5 rounded-lg text-left transition hover:opacity-90"
              >
                <UserAvatar
                  nickname={targetFriend.nickname}
                  avatarColor={targetFriend.avatarColor}
                  avatarUrl={targetFriend.avatarUrl}
                  className="h-8 w-8 text-xs"
                />
                <div className="min-w-0">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                    <span className="min-w-0 max-w-full truncate text-xs font-semibold text-zinc-100">
                      {targetFriend.nickname}
                    </span>
                    <CreatorBadge pubkey={targetFriend.nostrPubkey} compact />
                  </div>
                  <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-zinc-500">
                    <Lock className="h-3 w-3 shrink-0 text-[#10b981]" />
                    <span className="truncate">
                      {isP2pReady
                        ? "P2P DataChannel активен"
                        : targetFriend.status === "offline"
                          ? "Друг не в сети"
                          : "Установка P2P-канала..."}
                    </span>
                  </div>
                </div>
              </button>
            ) : (
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="truncate text-xs font-semibold text-zinc-100">
                    {isCallChannel ? "Чат звонка" : activeChatChannel}
                  </span>
                </div>
                <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-zinc-500">
                  <Lock className="h-3 w-3 shrink-0 text-[#10b981]" />
                  <span className="truncate">
                    {isP2pReady
                      ? "P2P DataChannel активен"
                      : isCallChannel
                        ? "Ожидание участников..."
                        : "Установка P2P-канала..."}
                  </span>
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
        <div className="flex-1 space-y-3 overflow-y-auto px-3.5 py-3">
          {messages.length === 0 ? (
            <div className="mt-10 px-4 text-center text-xs leading-relaxed text-zinc-500">
              Сообщения, скриншоты (<kbd className="rounded bg-white/[0.07] px-1 py-0.5 font-mono text-[10px] text-zinc-300">Ctrl+V</kbd>) и файлы передаются напрямую по шифрованному P2P-каналу без хранения на сервере.
            </div>
          ) : (
            messages.map((msg) => {
              const isSelf = msg.senderId === profile?.userId;
              const att = msg.attachment;
              const isImage = att?.mimeType.startsWith("image/");
              const senderNorm = msg.senderId.trim().toLowerCase();
              const liveParticipant = participants.find(
                (p) => p.userId.trim().toLowerCase() === senderNorm
              );
              const liveFriend = friends.find(
                (f) => f.userId.trim().toLowerCase() === senderNorm
              );
              const resolvedAvatarUrl = isSelf
                ? profile?.avatarUrl
                : liveParticipant
                  ? liveParticipant.avatarUrl
                  : liveFriend
                    ? liveFriend.avatarUrl
                    : msg.senderAvatarUrl;

              return (
                <div
                  key={msg.id}
                  className={`flex items-end gap-2 ${
                    isSelf ? "flex-row-reverse" : "flex-row"
                  }`}
                >
                  <UserAvatar
                    nickname={isSelf ? (profile?.nickname ?? msg.senderName) : msg.senderName}
                    avatarColor={isSelf ? (profile?.avatarColor ?? msg.senderColor) : msg.senderColor}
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
                      className={`${
                        mobileFullscreen ? "max-w-[82vw]" : "max-w-[235px]"
                      } rounded-2xl border px-3 py-2 text-xs leading-relaxed ${
                        isSelf
                          ? "border-[#3b82f6]/30 bg-[#3b82f6]/15 text-zinc-100"
                          : "border-white/[0.06] bg-[#0d0f12] text-zinc-200"
                      }`}
                    >
                    {msg.text && (
                      <p className="whitespace-pre-wrap break-words">
                        {msg.text}
                      </p>
                    )}

                    {att && (
                      <div className="space-y-1.5">
                        {isImage && att.url && att.status === "completed" ? (
                          <button
                            type="button"
                            onClick={() => setLightboxUrl(att.url ?? null)}
                            className="block overflow-hidden rounded-lg border border-white/[0.08]"
                          >
                            <img
                              src={att.url}
                              alt={att.name}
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
                                    att.status === "sending"
                                      ? "Отправка"
                                      : "Загрузка"
                                  } ${att.progress}%`}
                            </div>
                          </div>
                        ) : (
                          att.url && (
                            <a
                              href={att.url}
                              download={att.name}
                              className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-400 transition hover:text-blue-300"
                            >
                              <Download className="h-3 w-3" />
                              Скачать ({formatBytes(att.size)})
                            </a>
                          )
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>
              );
            })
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

        {/* Поле ввода */}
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
                void sendChatFile(file);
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
            type="text"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={handlePaste}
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
      </aside>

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
