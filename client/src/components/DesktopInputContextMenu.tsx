import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ClipboardPaste, Copy, Scissors } from "lucide-react";
import { blackBox } from "../features/diagnostics/blackBox";
import {
  hasDesktopClipboardContent,
  readClipboardForChatPaste,
  readClipboardText,
  writeClipboardText,
} from "../services/clipboardService";
import { useAppStore } from "../store/useAppStore";

export const ANDROMEDA_IMAGE_PASTE_EVENT = "andromeda:image-paste";

type EditableField = HTMLInputElement | HTMLTextAreaElement;

interface GlobalInputMenuState {
  x: number;
  y: number;
  target: EditableField;
  selStart: number;
  selEnd: number;
  hasSelection: boolean;
  canPaste: boolean;
  canCopy: boolean;
  canCut: boolean;
  isTextarea: boolean;
  allowImagePaste: boolean;
}

const SUPPORTED_INPUT_TYPES = new Set([
  "",
  "text",
  "password",
  "search",
  "url",
  "email",
  "tel",
]);

function resolveEditableField(rawTarget: EventTarget | null): EditableField | null {
  if (!(rawTarget instanceof HTMLElement)) return null;
  if (rawTarget instanceof HTMLTextAreaElement) {
    return rawTarget.disabled ? null : rawTarget;
  }
  if (rawTarget instanceof HTMLInputElement) {
    if (rawTarget.disabled) return null;
    const t = (rawTarget.type || "text").toLowerCase();
    if (!SUPPORTED_INPUT_TYPES.has(t)) return null;
    return rawTarget;
  }
  return null;
}

const MAX_INPUT_PASTE_CHARS = 32_768;

function yieldUiFrameForClipboard(): Promise<void> {
  return new Promise<void>((resolve) => {
    window.setTimeout(resolve, 0);
  });
}

function setControlledFieldValue(field: EditableField, nextValue: string): void {
  const proto =
    field instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const nativeSetter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (nativeSetter) {
    nativeSetter.call(field, nextValue);
  } else {
    field.value = nextValue;
  }
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

/**
 * Единое кастомное контекстное меню для всех текстовых полей ввода на ПК
 * (чат, регистрация, вход по ключу Nostr, добавление друга, профиль, настройки сети):
 * строго 3 пункта («Вставить», «Копировать», «Вырезать») без стандартного меню
 * WebView2 и без пункта «Выделить всё».
 * Поля с атрибутом `data-allow-image-paste="true"` (например, поле ввода чата)
 * дополнительно поддерживают вставку изображений (Win+Shift+S / CF_DIB) через событие `andromeda:image-paste`.
 */
export function DesktopInputContextMenu() {
  const pushToast = useAppStore((s) => s.pushToast);
  const [menu, setMenu] = useState<GlobalInputMenuState | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const checkSeqRef = useRef(0);

  useEffect(() => {
    if (typeof document === "undefined") return;

    const handleContextMenu = (e: MouseEvent) => {
      // Если конкретный компонент (например, поле ввода чата или пузырь сообщения)
      // уже открыл собственное кастомное меню — не перехватываем событие.
      if (e.defaultPrevented) return;

      const field = resolveEditableField(e.target);
      if (!field) return;

      e.preventDefault();
      e.stopPropagation();

      try {
        const value = field.value ?? "";
        const selStart = field.selectionStart ?? value.length;
        const selEnd = field.selectionEnd ?? value.length;
        const hasSelection = selEnd > selStart;
        const isPassword =
          field instanceof HTMLInputElement &&
          field.type.toLowerCase() === "password";
        const isReadOnly = field.readOnly || field.disabled;

        if (document.activeElement !== field) {
          field.focus();
          try {
            field.setSelectionRange(selStart, selEnd);
          } catch (err) {
            blackBox.logUiActionError("desktop_input_menu_restore_selection", err);
          }
        }

        const menuW = 184;
        const menuH = 124;
        const maxX = Math.max(8, window.innerWidth - menuW - 8);
        const maxY = Math.max(8, window.innerHeight - menuH - 8);
        const x = Math.max(8, Math.min(e.clientX, maxX));
        const y = Math.max(8, Math.min(e.clientY, maxY));

        const reqSeq = ++checkSeqRef.current;
        const canPasteBase = !isReadOnly;
        setMenu({
          x,
          y,
          target: field,
          selStart,
          selEnd,
          hasSelection,
          canPaste: canPasteBase,
          canCopy: hasSelection && !isPassword,
          canCut: hasSelection && !isPassword && !isReadOnly,
          isTextarea: field instanceof HTMLTextAreaElement,
          allowImagePaste: field.dataset.allowImagePaste === "true",
        });

        if (canPasteBase) {
          void hasDesktopClipboardContent("desktop_input_context_menu")
            .then((hasContent) => {
              if (checkSeqRef.current !== reqSeq) return;
              if (hasContent === false) {
                setMenu((prev) => (prev ? { ...prev, canPaste: false } : null));
              }
            })
            .catch((err) => {
              blackBox.logUiActionError("desktop_input_context_menu_check", err);
            });
        }
      } catch (err) {
        blackBox.logUiActionError("desktop_input_context_menu_open", err);
      }
    };

    document.addEventListener("contextmenu", handleContextMenu);
    return () => {
      document.removeEventListener("contextmenu", handleContextMenu);
    };
  }, []);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const handlePointerDown = (e: Event) => {
      const target = e.target as Node | null;
      if (menuRef.current && target && menuRef.current.contains(target)) {
        return;
      }
      setMenu(null);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenu(null);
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
  }, [menu]);

  if (!menu || typeof document === "undefined") {
    return null;
  }

  const handlePaste = async () => {
    const snapshot = menu;
    setMenu(null);
    if (!snapshot.canPaste || !snapshot.target.isConnected) return;

    try {
      // Отдаём 1 кадр закрытию контекстного меню, затем читаем буфер полностью асинхронно без фриза UI
      await yieldUiFrameForClipboard();
      if (!snapshot.target.isConnected) return;
      const res = snapshot.allowImagePaste
        ? await readClipboardForChatPaste("desktop_input_menu_paste")
        : await readClipboardText("desktop_input_menu_paste");
      if (res.kind === "image") {
        snapshot.target.dispatchEvent(
          new CustomEvent<{ file: File }>(ANDROMEDA_IMAGE_PASTE_EVENT, {
            detail: { file: res.file },
            bubbles: true,
          })
        );
        return;
      }
      if (res.kind === "text" && res.text.length > 0) {
        if (!snapshot.target.isConnected) return;
        const currentVal = snapshot.target.value ?? "";
        const rawText =
          res.text.length > MAX_INPUT_PASTE_CHARS
            ? res.text.slice(0, MAX_INPUT_PASTE_CHARS)
            : res.text;
        const inserted = snapshot.isTextarea
          ? rawText
          : rawText.replace(/\r?\n/g, " ").trim();
        const start = Math.max(0, Math.min(snapshot.selStart, currentVal.length));
        const end = Math.max(start, Math.min(snapshot.selEnd, currentVal.length));
        let nextVal = `${currentVal.slice(0, start)}${inserted}${currentVal.slice(end)}`;
        const maxLen = snapshot.target.maxLength;
        if (typeof maxLen === "number" && maxLen > 0 && nextVal.length > maxLen) {
          nextVal = nextVal.slice(0, maxLen);
        }
        const nextCaret = Math.min(start + inserted.length, nextVal.length);
        setControlledFieldValue(snapshot.target, nextVal);
        window.requestAnimationFrame(() => {
          if (snapshot.target.isConnected) {
            snapshot.target.focus();
            try {
              snapshot.target.setSelectionRange(nextCaret, nextCaret);
            } catch (err) {
              blackBox.logUiActionError("desktop_input_menu_paste_caret", err);
            }
          }
        });
        return;
      }
      if (res.kind === "empty") {
        pushToast("Буфер обмена пуст", "info");
        return;
      }
      pushToast("Не удалось вставить текст из буфера обмена", "error");
    } catch (err) {
      blackBox.logUiActionError("desktop_input_menu_paste", err);
      pushToast("Не удалось вставить текст из буфера обмена", "error");
    }
  };

  const handleCopy = async () => {
    const snapshot = menu;
    setMenu(null);
    if (!snapshot.canCopy || !snapshot.target.isConnected) return;

    try {
      const currentVal = snapshot.target.value ?? "";
      const selected = currentVal.slice(snapshot.selStart, snapshot.selEnd);
      await yieldUiFrameForClipboard();
      if (selected) {
        const res = await writeClipboardText(selected, "desktop_input_menu_copy");
        if (!res.ok) {
          pushToast("Не удалось скопировать текст", "error");
        }
      }
      if (snapshot.target.isConnected) {
        snapshot.target.focus();
      }
    } catch (err) {
      blackBox.logUiActionError("desktop_input_menu_copy", err);
      pushToast("Не удалось скопировать текст", "error");
    }
  };

  const handleCut = async () => {
    const snapshot = menu;
    setMenu(null);
    if (!snapshot.canCut || !snapshot.target.isConnected) return;

    try {
      const currentVal = snapshot.target.value ?? "";
      const start = Math.max(0, Math.min(snapshot.selStart, currentVal.length));
      const end = Math.max(start, Math.min(snapshot.selEnd, currentVal.length));
      const selected = currentVal.slice(start, end);
      if (!selected) return;

      await yieldUiFrameForClipboard();
      const res = await writeClipboardText(selected, "desktop_input_menu_cut");
      if (!res.ok) {
        pushToast("Не удалось вырезать текст в буфер обмена", "error");
        if (snapshot.target.isConnected) {
          snapshot.target.focus();
        }
        return;
      }

      if (!snapshot.target.isConnected) return;
      const nextVal = `${currentVal.slice(0, start)}${currentVal.slice(end)}`;
      setControlledFieldValue(snapshot.target, nextVal);
      window.requestAnimationFrame(() => {
        if (snapshot.target.isConnected) {
          snapshot.target.focus();
          try {
            snapshot.target.setSelectionRange(start, start);
          } catch (err) {
            blackBox.logUiActionError("desktop_input_menu_cut_caret", err);
          }
        }
      });
    } catch (err) {
      blackBox.logUiActionError("desktop_input_menu_cut", err);
      pushToast("Не удалось вырезать текст", "error");
    }
  };

  return createPortal(
    <div
      ref={menuRef}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
      className="fixed z-[95] min-w-[176px] overflow-hidden rounded-xl border border-white/[0.1] bg-[#181c23] p-1 shadow-xl"
    >
      <button
        type="button"
        disabled={!menu.canPaste}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => void handlePaste()}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-zinc-100 transition hover:bg-white/[0.08] active:bg-white/[0.12] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
      >
        <ClipboardPaste className="h-3.5 w-3.5 shrink-0 text-blue-400" />
        <span>Вставить</span>
      </button>
      <button
        type="button"
        disabled={!menu.canCopy}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => void handleCopy()}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-zinc-100 transition hover:bg-white/[0.08] active:bg-white/[0.12] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
      >
        <Copy className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
        <span>Копировать</span>
      </button>
      <button
        type="button"
        disabled={!menu.canCut}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => void handleCut()}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-zinc-100 transition hover:bg-white/[0.08] active:bg-white/[0.12] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
      >
        <Scissors className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
        <span>Вырезать</span>
      </button>
    </div>,
    document.body
  );
}
