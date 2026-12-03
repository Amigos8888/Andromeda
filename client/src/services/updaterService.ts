import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, Update } from "@tauri-apps/plugin-updater";
import { blackBox } from "../features/diagnostics/blackBox";
import { isAndroidPlatform } from "../features/mobile/platform";
import { checkUpdateNoCache, isTauriRuntime } from "./tauriBridge";

export const UNIFIED_OTA_MANIFEST_URL =
  "https://github.com/Amigos8888/Andromeda/releases/latest/download/latest.json";
export const GITHUB_RELEASES_API_BASE =
  "https://api.github.com/repos/Amigos8888/Andromeda/releases";

export const FALLBACK_APP_VERSION = "1.4.6";

export const NO_CACHE_REQUEST_HEADERS: Record<string, string> = {
  "Cache-Control": "no-cache, no-store",
  Pragma: "no-cache",
};

export const DEFAULT_PATCH_NOTES_LINES: readonly string[] = [
  "Доступна новая версия Andromeda с улучшениями стабильности и удобства работы.",
  "Не удалось загрузить подробный список изменений — проверьте подключение к интернету.",
];

export interface UpdateDownloadProgress {
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  phase: "downloading" | "installing";
}

interface GitHubReleaseNotesResponse {
  tag_name?: unknown;
  body?: unknown;
}

export function appendCacheBuster(url: string): string {
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}t=${Date.now()}`;
}

/**
 * Выполняет запрос JSON с принудительным отключением кэша:
 * динамический query-параметр `?t=<timestamp>`, `cache: "no-store"` и заголовки
 * `Cache-Control: no-cache, no-store`, `Pragma: no-cache`.
 * Если промежуточный CDN/CORS-префлайт отклонит нестандартные заголовки в браузере/WebView,
 * прозрачно повторяет запрос с `cache: "no-store"` и свежим `?t=<timestamp>`.
 */
export async function fetchJsonNoCache<T>(
  url: string,
  acceptHeader: string,
  signal?: AbortSignal
): Promise<{ ok: boolean; status: number; data: T | null }> {
  const bustedUrl = appendCacheBuster(url);
  try {
    const res = await fetch(bustedUrl, {
      cache: "no-store",
      headers: {
        Accept: acceptHeader,
        ...NO_CACHE_REQUEST_HEADERS,
      },
      signal,
    });
    if (!res.ok) {
      return { ok: false, status: res.status, data: null };
    }
    const data = (await res.json()) as T;
    return { ok: true, status: res.status, data };
  } catch (err) {
    if (signal?.aborted) {
      throw err;
    }
    // CORS-фолбэк для строгих редиректов (например, objects.githubusercontent.com)
    const retryRes = await fetch(appendCacheBuster(url), {
      cache: "no-store",
      headers: {
        Accept: acceptHeader,
      },
      signal,
    });
    if (!retryRes.ok) {
      return { ok: false, status: retryRes.status, data: null };
    }
    const data = (await retryRes.json()) as T;
    return { ok: true, status: retryRes.status, data };
  }
}

function normalizeVersionTag(raw: string): string {
  const cleaned = raw.trim().replace(/^v/i, "");
  return cleaned ? `v${cleaned}` : "";
}

/**
 * Безопасно восстанавливает UTF-8 текст при случайной двойной кодировке и
 * очищает описание обновления от сырых символов Markdown (###, **, `, _),
 * превращая список изменений в аккуратные читаемые строки.
 */
export function sanitizeReleaseNotes(raw: string | null | undefined): string[] {
  if (!raw || !raw.trim()) {
    return [...DEFAULT_PATCH_NOTES_LINES];
  }

  let text = raw.replace(/\r\n/g, "\n").replace(/\u0007/g, "");

  // Защита от случайных кракозябр (UTF-8, прочитанный как Latin-1)
  if (/(?:Ð.|Ñ.){3,}/.test(text)) {
    try {
      const bytes = new Uint8Array(text.length);
      let convertible = true;
      for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        if (code > 255) {
          convertible = false;
          break;
        }
        bytes[i] = code;
      }
      if (convertible) {
        const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (decoded.trim()) {
          text = decoded;
        }
      }
    } catch {
      // Оставляем исходный текст
    }
  }

  const cleanedLines = text
    .split("\n")
    .map((line) => {
      let s = line.trim();
      if (!s) return "";
      // Убираем заголовки Markdown (#, ##, ###)
      s = s.replace(/^#{1,6}\s+/, "");
      // Убираем жирный/курсив/инлайн-код Markdown (**, __, `)
      s = s.replace(/\*\*/g, "").replace(/__/g, "").replace(/`/g, "");
      // Приводим дефисы и звёздочки списка к аккуратному маркеру •
      s = s.replace(/^[-*]\s+/, "• ");
      return s.trim();
    })
    .filter(Boolean);

  return cleanedLines.length > 0 ? cleanedLines : [...DEFAULT_PATCH_NOTES_LINES];
}

export async function getCurrentAppVersion(): Promise<string> {
  if (!isTauriRuntime()) {
    return FALLBACK_APP_VERSION;
  }
  try {
    return await getVersion();
  } catch (err) {
    blackBox.logUiActionError("updater_get_version", err);
    return FALLBACK_APP_VERSION;
  }
}

export async function fetchLatestManifestNotes(): Promise<string | null> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 8_000);
  try {
    const res = await fetchJsonNoCache<{ notes?: unknown }>(
      UNIFIED_OTA_MANIFEST_URL,
      "application/json",
      controller.signal
    );
    if (!res.ok || !res.data) return null;
    return typeof res.data.notes === "string" && res.data.notes.trim()
      ? res.data.notes.trim()
      : null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timeout);
  }
}

async function fetchGitHubReleaseBody(
  url: string,
  signal: AbortSignal,
  expectedTag?: string
): Promise<string | null> {
  try {
    const res = await fetchJsonNoCache<GitHubReleaseNotesResponse>(
      url,
      "application/vnd.github+json",
      signal
    );
    if (!res.ok || !res.data) return null;
    const data = res.data;
    if (expectedTag && typeof data.tag_name === "string") {
      if (data.tag_name.trim().toLowerCase() !== expectedTag.toLowerCase()) {
        return null;
      }
    }
    return typeof data.body === "string" && data.body.trim()
      ? data.body.trim()
      : null;
  } catch {
    return null;
  }
}

/**
 * Динамически подтягивает описание изменений из поля `body` GitHub Releases API
 * для целевой версии с полным отключением кэша (`?t=...`, `Cache-Control`, `Pragma`).
 * При недоступности API или отсутствии сети аккуратно откатывается на `latest.json`
 * и понятный офлайн-текст по умолчанию.
 */
export async function fetchReleaseNotesForVersion(
  targetVersion?: string | null
): Promise<string | null> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 8_000);
  try {
    const tag = targetVersion ? normalizeVersionTag(targetVersion) : "";
    if (tag) {
      const byTag = await fetchGitHubReleaseBody(
        `${GITHUB_RELEASES_API_BASE}/tags/${encodeURIComponent(tag)}`,
        controller.signal
      );
      if (byTag) return byTag;

      const fromLatestMatching = await fetchGitHubReleaseBody(
        `${GITHUB_RELEASES_API_BASE}/latest`,
        controller.signal,
        tag
      );
      if (fromLatestMatching) return fromLatestMatching;
    } else {
      const fromLatest = await fetchGitHubReleaseBody(
        `${GITHUB_RELEASES_API_BASE}/latest`,
        controller.signal
      );
      if (fromLatest) return fromLatest;
    }
  } finally {
    window.clearTimeout(timeout);
  }

  return fetchLatestManifestNotes();
}

export async function checkForAppUpdate(): Promise<Update | null> {
  if (!isTauriRuntime() || isAndroidPlatform()) {
    return null;
  }
  // Основной путь: нативный Rust-запрос к `latest.json?t=<unix_ms>` с заголовками
  // `Cache-Control: no-cache, no-store` и `Pragma: no-cache` (обходит CDN и WebView-кэш).
  try {
    const meta = await checkUpdateNoCache();
    return meta ? new Update(meta) : null;
  } catch {
    return check({
      timeout: 15_000,
      headers: NO_CACHE_REQUEST_HEADERS,
    });
  }
}

export async function downloadAndInstallUpdate(
  update: Update,
  onProgress: (progress: UpdateDownloadProgress) => void,
  beforeInstall?: () => Promise<void> | void
): Promise<void> {
  let totalBytes = 0;
  let downloadedBytes = 0;

  // Двухшаговая установка (download -> graceful hangup звонка -> install):
  // на Windows NSIS завершает процесс сразу в update.install(), поэтому звонок
  // обязан корректно закрыться ДО запуска установщика.
  await update.download(
    (event) => {
      switch (event.event) {
        case "Started": {
          totalBytes = event.data.contentLength ?? 0;
          downloadedBytes = 0;
          onProgress({
            percent: 0,
            downloadedBytes: 0,
            totalBytes,
            phase: "downloading",
          });
          break;
        }
        case "Progress": {
          downloadedBytes += event.data.chunkLength;
          const percent =
            totalBytes > 0
              ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100))
              : 50;
          onProgress({
            percent,
            downloadedBytes,
            totalBytes,
            phase: "downloading",
          });
          break;
        }
        case "Finished": {
          onProgress({
            percent: 100,
            downloadedBytes: totalBytes || downloadedBytes,
            totalBytes: totalBytes || downloadedBytes,
            phase: "installing",
          });
          break;
        }
      }
    },
    { headers: NO_CACHE_REQUEST_HEADERS }
  );

  if (beforeInstall) {
    await beforeInstall();
  }
  await update.install();
  await relaunch();
}
