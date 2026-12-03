export type MessageTextSegment =
  | { kind: "text"; text: string }
  | { kind: "link"; text: string; href: string };

const URL_REGEX = /https?:\/\/[^\s<>"{}|\\^`[\]]+/gi;
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;

function trimBalancedUrlSuffix(rawUrl: string): {
  cleanUrl: string;
  trailing: string;
} {
  let clean = rawUrl;
  let trailing = "";

  while (clean.length > 0) {
    const punctMatch = clean.match(TRAILING_PUNCTUATION);
    if (punctMatch) {
      trailing = punctMatch[0] + trailing;
      clean = clean.slice(0, -punctMatch[0].length);
      continue;
    }

    const lastChar = clean[clean.length - 1];
    if (lastChar === ")" || lastChar === "]") {
      const openChar = lastChar === ")" ? "(" : "[";
      let openCount = 0;
      let closeCount = 0;
      for (let i = 0; i < clean.length; i += 1) {
        if (clean[i] === openChar) openCount += 1;
        else if (clean[i] === lastChar) closeCount += 1;
      }
      if (closeCount > openCount) {
        trailing = lastChar + trailing;
        clean = clean.slice(0, -1);
        continue;
      }
    }

    break;
  }

  return { cleanUrl: clean, trailing };
}

export function isSafeHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2_048) return false;
  if (/[\r\n\0]/.test(trimmed)) return false;
  return /^https?:\/\/\S+$/i.test(trimmed);
}

/**
 * Разбивает текст сообщения на безопасные текстовые сегменты и кликабельные URL (http:// / https://).
 */
export function parseMessageTextSegments(text: string): MessageTextSegment[] {
  if (!text) return [];
  const segments: MessageTextSegment[] = [];
  URL_REGEX.lastIndex = 0;

  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_REGEX.exec(text)) !== null) {
    const start = match.index;
    const rawMatched = match[0];

    if (start > cursor) {
      segments.push({ kind: "text", text: text.slice(cursor, start) });
    }

    const { cleanUrl, trailing } = trimBalancedUrlSuffix(rawMatched);
    if (cleanUrl && isSafeHttpUrl(cleanUrl)) {
      segments.push({ kind: "link", text: cleanUrl, href: cleanUrl });
      if (trailing) {
        segments.push({ kind: "text", text: trailing });
      }
    } else {
      segments.push({ kind: "text", text: rawMatched });
    }

    cursor = start + rawMatched.length;
  }

  if (cursor < text.length) {
    segments.push({ kind: "text", text: text.slice(cursor) });
  }

  return segments;
}

import { writeClipboardText } from "../services/clipboardService";

/**
 * Кроссплатформенное копирование текста в буфер обмена через единый сервис
 * (`native Win32` → `navigator.clipboard.writeText` → `execCommand("copy")`)
 * с автоматической записью `CLIPBOARD_ERROR` в «Чёрный ящик» при техническом отказе.
 */
export async function copyTextToClipboard(
  text: string,
  context = "copy_text"
): Promise<boolean> {
  const res = await writeClipboardText(text, context);
  return res.ok;
}
