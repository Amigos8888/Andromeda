import { isAndroidPlatform } from "../features/mobile/platform";
import {
  checkDesktopClipboard,
  isTauriRuntime,
  readDesktopClipboard,
} from "../services/tauriBridge";

export type ChatClipboardPasteResult =
  | { kind: "image"; file: File }
  | { kind: "text"; text: string }
  | { kind: "empty" };

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = window.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function extensionForImageMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
  if (lower.includes("webp")) return "webp";
  if (lower.includes("gif")) return "gif";
  if (lower.includes("bmp")) return "bmp";
  return "png";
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
  } catch {
    // Пробуем резервный путь через Image + ObjectURL ниже
  }

  try {
    const objectUrl = URL.createObjectURL(bmpBlob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("BMP decode failed"));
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
  } catch {
    // Возвращаем исходный BMP, если конвертация недоступна
  }

  return new File([bmpBlob], `screenshot-${Date.now()}.bmp`, {
    type: "image/bmp",
  });
}

/**
 * Быстро проверяет наличие текста или изображения в системном буфере обмена на ПК
 * (для корректного состояния disabled пункта «Вставить» в контекстном меню).
 */
export async function hasDesktopClipboardContent(): Promise<boolean> {
  if (isTauriRuntime() && !isAndroidPlatform()) {
    const avail = await checkDesktopClipboard();
    if (avail) {
      return Boolean(avail.hasImage || avail.hasText);
    }
  }
  return Boolean(
    typeof navigator !== "undefined" &&
      navigator.clipboard &&
      (typeof navigator.clipboard.read === "function" ||
        typeof navigator.clipboard.readText === "function")
  );
}

/**
 * Считывает текст или изображение/скриншот из системного буфера обмена для вставки
 * в поле ввода чата (ПКМ -> «Вставить»):
 * 1) В десктопном Tauri используется нативный Win32 Clipboard API (без всплывающих
 *    запросов разрешений, с поддержкой PNG, Win+Shift+S / PrintScreen CF_DIB и текста).
 * 2) Резервный путь — Web Clipboard API (`navigator.clipboard.read()` и `readText()`).
 */
export async function readClipboardForChatPaste(): Promise<ChatClipboardPasteResult> {
  if (isTauriRuntime() && !isAndroidPlatform()) {
    const nativeData = await readDesktopClipboard();
    if (nativeData) {
      if (nativeData.kind === "image" && nativeData.imageBase64) {
        try {
          const mime = nativeData.mimeType || "image/png";
          const bytes = base64ToUint8Array(nativeData.imageBase64);
          const rawBlob = new Blob([bytes.buffer as ArrayBuffer], { type: mime });
          if (mime === "image/bmp") {
            const pngFile = await convertBmpBlobToPngFile(rawBlob);
            return { kind: "image", file: pngFile };
          }
          const ext = extensionForImageMime(mime);
          const file = new File([rawBlob], `screenshot-${Date.now()}.${ext}`, {
            type: mime,
          });
          return { kind: "image", file };
        } catch {
          // Переходим к резервному Web Clipboard API
        }
      } else if (nativeData.kind === "text" && nativeData.text) {
        return { kind: "text", text: nativeData.text };
      } else if (nativeData.kind === "empty") {
        return { kind: "empty" };
      }
    }
  }

  if (typeof navigator !== "undefined" && navigator.clipboard) {
    if (typeof navigator.clipboard.read === "function") {
      try {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imageType = item.types.find((t) => t.startsWith("image/"));
          if (imageType) {
            const blob = await item.getType(imageType);
            if (blob.size > 0) {
              const ext = extensionForImageMime(imageType);
              const file = new File([blob], `screenshot-${Date.now()}.${ext}`, {
                type: imageType,
              });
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
      } catch {
        // Если read() отклонён браузером, пробуем readText()
      }
    }

    if (typeof navigator.clipboard.readText === "function") {
      try {
        const text = await navigator.clipboard.readText();
        if (text.length > 0) {
          return { kind: "text", text };
        }
      } catch {
        // Буфер пуст или недоступен
      }
    }
  }

  return { kind: "empty" };
}
