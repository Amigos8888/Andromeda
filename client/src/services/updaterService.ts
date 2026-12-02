import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { isAndroidPlatform } from "../features/mobile/platform";
import { isTauriRuntime } from "./tauriBridge";

const UNIFIED_OTA_MANIFEST_URL =
  "https://github.com/Amigosnoir/sparta/releases/latest/download/latest.json";

export const FALLBACK_APP_VERSION = "1.3.7";

export const DEFAULT_PATCH_NOTES_LINES: readonly string[] = [
  "Что добавлено:",
  "• Нативный резервный захват системного звука на Windows при демонстрации экрана: если стандартный аудиозахват окна или драйвера даёт сбой, звук подключается автоматически без перезапуска трансляции.",
  "• Фоновая упаковка диагностического архива без подвисаний интерфейса.",
  "Что исправлено:",
  "• Стабилизирована демонстрация экрана: плавный разгон битрейта и защита минимальной чёткости убирают падение картинки в мыло и стартовые просадки частоты кадров.",
  "• Устранены лишние разрывы и гонки переподключения во время звонка, а установка обновления во время разговора теперь корректно завершает звонок до перезапуска.",
  "• Убран лаг при открытии «Чата звонка» и повышена точность диагностической статистики звонков и стримов.",
];

export interface UpdateDownloadProgress {
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  phase: "downloading" | "installing";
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
  } catch {
    return FALLBACK_APP_VERSION;
  }
}

export async function fetchLatestManifestNotes(): Promise<string | null> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 8_000);
  try {
    const res = await fetch(`${UNIFIED_OTA_MANIFEST_URL}?t=${Date.now()}`, {
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { notes?: unknown };
    return typeof data.notes === "string" && data.notes.trim()
      ? data.notes.trim()
      : null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timeout);
  }
}

export async function checkForAppUpdate(): Promise<Update | null> {
  if (!isTauriRuntime() || isAndroidPlatform()) {
    return null;
  }
  return check({ timeout: 15_000 });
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
  await update.download((event) => {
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
  });

  if (beforeInstall) {
    await beforeInstall();
  }
  await update.install();
  await relaunch();
}
