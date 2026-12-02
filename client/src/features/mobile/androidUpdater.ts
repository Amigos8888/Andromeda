import {
  startNativeAndroidApkInstall,
  type AndroidUpdateProgressPayload,
} from "./androidBridge";

const GITHUB_LATEST_RELEASE_API =
  "https://api.github.com/repos/Amigosnoir/sparta/releases/latest";

export interface AndroidReleaseInfo {
  version: string;
  notes: string;
  apkUrl: string;
  apkName: string;
  apkSizeBytes: number;
  releaseUrl: string;
}

interface GitHubReleaseAsset {
  name?: string;
  browser_download_url?: string;
  size?: number;
}

interface GitHubReleaseResponse {
  tag_name?: string;
  body?: string;
  html_url?: string;
  assets?: GitHubReleaseAsset[];
}

function parseSemver(raw: string): [number, number, number] {
  const cleaned = raw.trim().replace(/^v/i, "").split("-")[0] ?? "0.0.0";
  const parts = cleaned.split(".").map((n) => {
    const parsed = Number.parseInt(n, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  });
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const [cMaj, cMin, cPat] = parseSemver(candidate);
  const [curMaj, curMin, curPat] = parseSemver(current);
  if (cMaj !== curMaj) return cMaj > curMaj;
  if (cMin !== curMin) return cMin > curMin;
  return cPat > curPat;
}

/**
 * Проверяет последний релиз Andromeda на GitHub Releases и ищет прикреплённый `.apk` файл.
 */
export async function checkAndroidReleaseUpdate(
  currentVersion: string
): Promise<AndroidReleaseInfo | null> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await fetch(GITHUB_LATEST_RELEASE_API, {
      headers: {
        Accept: "application/vnd.github+json",
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`GitHub API HTTP ${res.status}`);
    }
    const data = (await res.json()) as GitHubReleaseResponse;
    const latestVersion = (data.tag_name ?? "").trim().replace(/^v/i, "");
    if (!latestVersion || !isNewerVersion(latestVersion, currentVersion)) {
      return null;
    }

    const assets = Array.isArray(data.assets) ? data.assets : [];
    const apkAsset =
      assets.find(
        (a) =>
          typeof a.name === "string" &&
          a.name.toLowerCase().endsWith(".apk") &&
          a.name.toLowerCase().includes("andromeda")
      ) ??
      assets.find(
        (a) => typeof a.name === "string" && a.name.toLowerCase().endsWith(".apk")
      );

    if (!apkAsset?.browser_download_url) {
      return null;
    }

    return {
      version: latestVersion,
      notes: (data.body ?? "").trim(),
      apkUrl: apkAsset.browser_download_url,
      apkName: apkAsset.name || `Andromeda-v${latestVersion}.apk`,
      apkSizeBytes: typeof apkAsset.size === "number" ? apkAsset.size : 0,
      releaseUrl:
        data.html_url ||
        `https://github.com/Amigosnoir/sparta/releases/tag/v${latestVersion}`,
    };
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * Запускает скачивание `.apk` через нативный Android-мост с индикатором прогресса
 * и открытием системного установщика FileProvider.
 */
export function downloadAndInstallAndroidApk(
  release: AndroidReleaseInfo,
  onProgress: (payload: AndroidUpdateProgressPayload) => void
): boolean {
  const started = startNativeAndroidApkInstall(
    release.apkUrl,
    release.version,
    onProgress
  );
  if (!started && typeof window !== "undefined") {
    // Резерв для обычного мобильного браузера (не APK)
    window.open(release.apkUrl, "_blank", "noopener,noreferrer");
  }
  return started;
}
