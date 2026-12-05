import {
  blackBox,
  formatDiagnosticError,
} from "../features/diagnostics/blackBox";
import {
  checkDesktopClipboard,
  isTauriRuntime,
  readDesktopClipboard,
  writeDesktopClipboardText,
} from "./tauriBridge";

export type ClipboardTextWriteResult =
  | { ok: true; via: "native_win32" | "web_clipboard" | "exec_command" }
  | { ok: false; error: string };

export type ClipboardTextReadResult =
  | { kind: "text"; text: string }
  | { kind: "empty" }
  | { kind: "error"; error: string };

export type ChatClipboardPasteResult =
  | { kind: "image"; file: File }
  | { kind: "text"; text: string }
  | { kind: "empty" }
  | { kind: "error"; error: string };

function isDesktopTauri(): boolean {
  return isTauriRuntime();
}

async function base64ToBlobAsync(base64: string, mimeType: string): Promise<Blob> {
  // Основной путь: нативное внепоточное декодирование браузера/WebView2 без блокировки main thread
  if (typeof fetch === "function") {
    try {
      const response = await fetch(`data:${mimeType};base64,${base64}`);
      const blob = await response.blob();
      if (blob.size > 0 || base64.length === 0) {
        return blob;
      }
    } catch {
      // Переходим на чанковое неблокирующее декодирование
    }
  }

  // Резервный путь: декодируем кусками по 192 КБ (кратно 4) с отдачей кадра UI между чанками
  const CHUNK_LEN = 196_608;
  const parts: ArrayBuffer[] = [];
  for (let offset = 0; offset < base64.length; offset += CHUNK_LEN) {
    const slice = base64.slice(offset, offset + CHUNK_LEN);
    const binary = window.atob(slice);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    parts.push(bytes.buffer);
    if (offset + CHUNK_LEN < base64.length) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    }
  }
  return new Blob(parts, { type: mimeType });
}

function extensionForImageMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
  if (lower.includes("webp")) return "webp";
  if (lower.includes("gif")) return "gif";
  if (lower.includes("bmp")) return "bmp";
  return "png";
}

function isBenignEmptyClipboardError(err: unknown): boolean {
  const msg = formatDiagnosticError(err).toLowerCase();
  return (
    msg.includes("clipboard is empty") ||
    msg.includes("no valid data on clipboard") ||
    msg.includes("nothing on the clipboard")
  );
}

async function convertBmpBlobToPngFile(bmpBlob: Blob): Promise<File> {
  const fallbackName = `screenshot-${Date.now()}.png`;
  try {
    if (typeof createImageBitmap === "function") {
      const bitmap = await createImageBitmap(bmpBlob);
      try {
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.drawImage(bitmap, 0, 0);
          const pngBlob = await new Promise<Blob | null>((resolve) =>
            canvas.toBlob((b) => resolve(b), "image/png")
          );
          if (pngBlob && pngBlob.size > 0) {
            return new File([pngBlob], fallbackName, { type: "image/png" });
          }
        }
      } finally {
        bitmap.close();
      }
    }
  } catch (err) {
    blackBox.logClipboardError(
      "read_paste",
      "bmp_to_png_createImageBitmap",
      err
    );
  }

  try {
    const objectUrl = URL.createObjectURL(bmpBlob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("BMP image decode failed"));
        el.src = objectUrl;
      });
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth || img.width;
      canvas.height = img.naturalHeight || img.height;
      const ctx = canvas.getContext("2d");
      if (ctx && canvas.width > 0 && canvas.height > 0) {
        ctx.drawImage(img, 0, 0);
        const pngBlob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob((b) => resolve(b), "image/png")
        );
        if (pngBlob && pngBlob.size > 0) {
          return new File([pngBlob], fallbackName, { type: "image/png" });
        }
      }
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  } catch (err) {
    blackBox.logClipboardError("read_paste", "bmp_to_png_fallback", err);
  }

  return new File([bmpBlob], `screenshot-${Date.now()}.bmp`, {
    type: "image/bmp",
  });
}

function tryExecCommandCopy(text: string): { ok: boolean; error?: string } {
  if (typeof document === "undefined" || !document.body) {
    return { ok: false, error: "DOM unavailable for execCommand('copy')" };
  }
  let textarea: HTMLTextAreaElement | null = null;
  try {
    const prevActive = document.activeElement as HTMLElement | null;
    textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.left = "-9999px";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    if (prevActive && typeof prevActive.focus === "function") {
      try {
        prevActive.focus();
      } catch {
        // Игнорируем отказ возврата фокуса
      }
    }
    return ok
      ? { ok: true }
      : { ok: false, error: "document.execCommand('copy') returned false" };
  } catch (err) {
    return { ok: false, error: formatDiagnosticError(err) };
  } finally {
    if (textarea && textarea.parentNode) {
      textarea.parentNode.removeChild(textarea);
    }
  }
}

/**
 * Единая кроссплатформенная запись текста в буфер обмена:
 * 1) На ПК (Tauri Windows) — нативный Win32 API (`write_desktop_clipboard_text`)
 *    без сбоев WebView2-фокуса и запросов разрешений;
 * 2) Web Clipboard API (`navigator.clipboard.writeText`);
 * 3) Резервный `document.execCommand("copy")`.
 * При техническом отказе всех стратегий пишет `CLIPBOARD_ERROR` в «Чёрный ящик».
 */
export async function writeClipboardText(
  text: string,
  context: string,
  options?: { sensitive?: boolean }
): Promise<ClipboardTextWriteResult> {
  if (!text) {
    return { ok: false, error: "Пустой текст для копирования" };
  }

  const sensitive = Boolean(options?.sensitive);
  const failures: string[] = [];

  if (isDesktopTauri()) {
    try {
      await writeDesktopClipboardText(text, sensitive);
      return { ok: true, via: "native_win32" };
    } catch (err) {
      failures.push(`native_win32: ${formatDiagnosticError(err)}`);
    }
  }

  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function"
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return { ok: true, via: "web_clipboard" };
    } catch (err) {
      failures.push(`web_clipboard: ${formatDiagnosticError(err)}`);
    }
  }

  const execRes = tryExecCommandCopy(text);
  if (execRes.ok) {
    return { ok: true, via: "exec_command" };
  }
  if (execRes.error) {
    failures.push(`exec_command: ${execRes.error}`);
  }

  const reason =
    failures.join(" ; ") || "Clipboard write API unavailable in current runtime";
  blackBox.logClipboardError("write", context, reason, {
    textLength: text.length,
    attempts: failures.length,
  });
  return { ok: false, error: reason };
}

/**
 * Быстро проверяет наличие текста или изображения в системном буфере обмена на ПК.
 * Возвращает `null`, если статус определить не удалось (чтобы не блокировать кнопку «Вставить»).
 */
export async function hasDesktopClipboardContent(
  context = "chat_input_context_menu"
): Promise<boolean | null> {
  if (isDesktopTauri()) {
    try {
      const avail = await checkDesktopClipboard();
      if (avail) {
        return Boolean(avail.hasImage || avail.hasText);
      }
    } catch (err) {
      blackBox.logClipboardError("check", context, err);
      return null;
    }
  }

  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    (typeof navigator.clipboard.read === "function" ||
      typeof navigator.clipboard.readText === "function")
  ) {
    return true;
  }
  return null;
}

/**
 * Единое чтение текста из буфера обмена (например, кнопка вставки ключа на экране входа).
 * Пустой буфер НЕ считается ошибкой и возвращает `{ kind: "empty" }`.
 * Технический отказ фиксируется в «Чёрном ящике» как `CLIPBOARD_ERROR`.
 */
export async function readClipboardText(
  context: string
): Promise<ClipboardTextReadResult> {
  const failures: string[] = [];

  if (isDesktopTauri()) {
    try {
      // Строго текстовое чтение: пропускаем многомегабайтные скриншоты CF_DIB/PNG в буфере
      const nativeData = await readDesktopClipboard({ textOnly: true });
      if (nativeData) {
        if (nativeData.text && nativeData.text.length > 0) {
          return { kind: "text", text: nativeData.text };
        }
        if (nativeData.kind === "empty" || nativeData.kind === "image") {
          return { kind: "empty" };
        }
      }
    } catch (err) {
      failures.push(`native_win32: ${formatDiagnosticError(err)}`);
    }
  }

  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.readText === "function"
  ) {
    try {
      const text = await navigator.clipboard.readText();
      if (text.length > 0) {
        return { kind: "text", text };
      }
      return { kind: "empty" };
    } catch (err) {
      if (isBenignEmptyClipboardError(err)) {
        return { kind: "empty" };
      }
      failures.push(`web_clipboard_readText: ${formatDiagnosticError(err)}`);
    }
  } else if (failures.length === 0) {
    failures.push("navigator.clipboard.readText unavailable");
  }

  const reason = failures.join(" ; ");
  blackBox.logClipboardError("read", context, reason, {
    attempts: failures.length,
  });
  return { kind: "error", error: reason };
}

/**
 * Единое чтение текста или изображения/скриншота из буфера обмена для вставки в чат:
 * 1) На ПК (Tauri Windows) — нативный Win32 Clipboard API (PNG, Win+Shift+S / PrintScreen
 *    `CF_DIB`/`CF_DIBV5` → PNG, UTF-16 текст) без всплывающих запросов разрешений;
 * 2) Резервный путь — Web Clipboard API (`navigator.clipboard.read()` и `readText()`).
 * Пустой буфер возвращает `{ kind: "empty" }` БЕЗ записи `CLIPBOARD_ERROR`.
 * Технический сбой всех путей фиксируется в «Чёрном ящике» как `CLIPBOARD_ERROR`.
 */
export async function readClipboardForChatPaste(
  context = "chat_input_paste"
): Promise<ChatClipboardPasteResult> {
  const failures: string[] = [];

  if (isDesktopTauri()) {
    try {
      const nativeData = await readDesktopClipboard();
      if (nativeData) {
        if (nativeData.kind === "image" && nativeData.imageBase64) {
          try {
            const mime = nativeData.mimeType || "image/png";
            const rawBlob = await base64ToBlobAsync(
              nativeData.imageBase64,
              mime
            );
            if (mime === "image/bmp") {
              const pngFile = await convertBmpBlobToPngFile(rawBlob);
              return { kind: "image", file: pngFile };
            }
            const ext = extensionForImageMime(mime);
            const file = new File(
              [rawBlob],
              `screenshot-${Date.now()}.${ext}`,
              { type: mime }
            );
            return { kind: "image", file };
          } catch (err) {
            failures.push(
              `native_win32_image_decode: ${formatDiagnosticError(err)}`
            );
          }
        } else if (nativeData.kind === "text" && nativeData.text) {
          return { kind: "text", text: nativeData.text };
        } else if (nativeData.kind === "empty") {
          return { kind: "empty" };
        }
      }
    } catch (err) {
      failures.push(`native_win32: ${formatDiagnosticError(err)}`);
    }
  }

  if (typeof navigator !== "undefined" && navigator.clipboard) {
    let webSawEmpty = false;

    if (typeof navigator.clipboard.read === "function") {
      try {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imageType = item.types.find((t) => t.startsWith("image/"));
          if (imageType) {
            const blob = await item.getType(imageType);
            if (blob.size > 0) {
              const ext = extensionForImageMime(imageType);
              const file = new File(
                [blob],
                `screenshot-${Date.now()}.${ext}`,
                { type: imageType }
              );
              return { kind: "image", file };
            }
          }
        }
        for (const item of items) {
          if (item.types.includes("text/plain")) {
            const blob = await item.getType("text/plain");
            const text = await blob.text();
            if (text.length > 0) {
              return { kind: "text", text };
            }
          }
        }
        webSawEmpty = true;
      } catch (err) {
        if (isBenignEmptyClipboardError(err)) {
          webSawEmpty = true;
        } else {
          failures.push(`web_clipboard_read: ${formatDiagnosticError(err)}`);
        }
      }
    }

    if (typeof navigator.clipboard.readText === "function") {
      try {
        const text = await navigator.clipboard.readText();
        if (text.length > 0) {
          return { kind: "text", text };
        }
        return { kind: "empty" };
      } catch (err) {
        if (isBenignEmptyClipboardError(err)) {
          return { kind: "empty" };
        }
        failures.push(`web_clipboard_readText: ${formatDiagnosticError(err)}`);
      }
    }

    if (webSawEmpty) {
      return { kind: "empty" };
    }
  } else if (failures.length === 0) {
    failures.push("Web Clipboard API unavailable");
  }

  if (failures.length > 0) {
    const reason = failures.join(" ; ");
    blackBox.logClipboardError("read_paste", context, reason, {
      attempts: failures.length,
    });
    return { kind: "error", error: reason };
  }

  return { kind: "empty" };
}
