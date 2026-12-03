import {
  buildDirectApkDownloadUrl,
  GITHUB_REPO_URL,
  isNewerSemver,
  normalizeSemverString,
  resolveLatestReleaseWithoutApiLimits,
} from "../../services/updaterService";
import {
  checkAndroidLatestReleaseNative,
  startAndroidApkUpdate,
  type AndroidUpdateProgressPayload,
} from "./androidBridge";

export interface AndroidReleaseInfo {
  version: string;
  notes: string;
  apkUrl: string;
  apkName: string;
  apkSizeBytes: number;
  releaseUrl: string;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  return isNewerSemver(candidate, current);
}

/**
 * Проверяет последний релиз Andromeda для Android БЕЗ лимитов GitHub API (и без HTTP 403):
 * 1) Нативный Android Kotlin-запрос (`AndromedaUpdater.checkLatestRelease`):
 *    без CORS и квот API — прямой редирект `github.com/.../releases/latest` -> `latest.json`
 *    с заголовком `User-Agent: Andromeda-Updater` (`api.github.com` только как последний резерв).
 * 2) Кросс-платформенный fallback (для мобильного браузера / E2E):
 *    статический `latest.json` -> прямой редирект `/releases/latest` -> резервный API.
 */
export async function checkAndroidReleaseUpdate(
  currentVersion: string
): Promise<AndroidReleaseInfo | null> {
  // Приоритет 1: нативный Kotlin-клиент Android (0 CORS, 0 лимитов GitHub API)
  const nativeResult = await checkAndroidLatestReleaseNative(14_000);
  if (nativeResult) {
    if (nativeResult.ok && nativeResult.version) {
      const version =
        normalizeSemverString(nativeResult.version) ?? nativeResult.version;
      if (!isNewerVersion(version, currentVersion)) {
        return null;
      }
      const apkUrl =
        nativeResult.apkUrl &&
        /^https:\/\//i.test(nativeResult.apkUrl) &&
        /\.apk(?:$|\?)/i.test(nativeResult.apkUrl)
          ? nativeResult.apkUrl.trim()
          : buildDirectApkDownloadUrl(version);
      return {
        version,
        notes: (nativeResult.notes ?? "").trim(),
        apkUrl,
        apkName: nativeResult.apkName || `Andromeda-v${version}.apk`,
        apkSizeBytes:
          typeof nativeResult.apkSizeBytes === "number" &&
          nativeResult.apkSizeBytes > 0
            ? nativeResult.apkSizeBytes
            : 0,
        releaseUrl:
          nativeResult.releaseUrl ||
          `${GITHUB_REPO_URL}/releases/tag/v${version}`,
      };
    }
    if (!nativeResult.ok && nativeResult.error) {
      throw new Error(nativeResult.error);
    }
  }

  // Приоритет 2: безлимитная проверка через latest.json -> редирект /releases/latest -> резервный API
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 12_000);
  try {
    const resolved = await resolveLatestReleaseWithoutApiLimits(
      controller.signal
    );
    if (!isNewerVersion(resolved.version, currentVersion)) {
      return null;
    }
    return {
      version: resolved.version,
      notes: resolved.notes,
      apkUrl: resolved.apkUrl,
      apkName: resolved.apkName,
      apkSizeBytes: resolved.apkSizeBytes,
      releaseUrl: resolved.releaseUrl,
    };
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * Скачивает прямой `.apk`-файл обновления (`browser_download_url`) во внутренний кэш
 * приложения с живым прогрессом загрузки и сразу открывает системный установщик Android
 * через `FileProvider` (без перехода на страницу GitHub в браузере).
 */
export function downloadAndInstallAndroidApk(
  release: AndroidReleaseInfo,
  onProgress?: (payload: AndroidUpdateProgressPayload) => void
): boolean {
  const directApkUrl = release.apkUrl.trim();
  if (
    !/^https:\/\//i.test(directApkUrl) ||
    !/\.apk(?:$|\?)/i.test(directApkUrl)
  ) {
    onProgress?.({
      phase: "error",
      percent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      error: "В релизе не найдена прямая ссылка на APK-файл",
    });
    return false;
  }

  return startAndroidApkUpdate(directApkUrl, release.version, onProgress);
}
