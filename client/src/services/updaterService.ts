import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { isAndroidPlatform } from "../features/mobile/platform";
import { isTauriRuntime } from "./tauriBridge";

export const FALLBACK_APP_VERSION = "1.3.2";

export const DEFAULT_PATCH_NOTES_LINES: readonly string[] = [
  "Что добавлено:",
  "• Единый поток обновлений строго внутри настроек: на ПК при выходе новой версии загорается аккуратный индикатор на шестерёнке, а на Android — на вкладке «Профиль / Настройки».",
  "• Адаптивный размер игрового оверлея под разрешение экрана с плавным ползунком от 80% до 130% и повышенной чёткостью шрифтов и аватарок на экранах высокой плотности.",
  "Что исправлено:",
  "• Починена реальная работа ползунка «Прозрачность фона» от 0% до 100% как в превью настроек, так и в самом окне оверлея поверх игр.",
  "• Выровнены по высоте и ширине ползунки «Размер виджета» и «Прозрачность фона» в настройках оверлея.",
  "• Убраны все лишние кнопки, баннеры и всплывающие окна обновлений вне настроек, а также заменён пример ID в поле добавления друга на нейтральный.",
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

export async function checkForAppUpdate(): Promise<Update | null> {
  if (!isTauriRuntime() || isAndroidPlatform()) {
    return null;
  }
  return check({ timeout: 15_000 });
}

export async function downloadAndInstallUpdate(
  update: Update,
  onProgress: (progress: UpdateDownloadProgress) => void,
  beforeRelaunch?: () => void
): Promise<void> {
  let totalBytes = 0;
  let downloadedBytes = 0;

  await update.downloadAndInstall((event) => {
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

  beforeRelaunch?.();
  await relaunch();
}
