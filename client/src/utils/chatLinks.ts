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

/**
 * Кроссплатформенное копирование текста в буфер обмена (WebView2 / Android WebView / браузер).
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Переходим на резервный способ через скрытый textarea
  }

  if (typeof document === "undefined") return false;
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.left = "-9999px";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}
