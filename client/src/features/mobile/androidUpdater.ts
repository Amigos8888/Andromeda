import { fetchReleaseNotesForVersion } from "../../services/updaterService";
import {
  openAndroidExternalUrl,
  type AndroidUpdateProgressPayload,
} from "./androidBridge";

const UNIFIED_OTA_MANIFEST_URL =
  "https://github.com/Amigos8888/Andromeda/releases/latest/download/latest.json";
const GITHUB_LATEST_RELEASE_API =
  "https://api.github.com/repos/Amigos8888/Andromeda/releases/latest";

export interface AndroidReleaseInfo {
  version: string;
  notes: string;
  apkUrl: string;
  apkName: string;
  apkSizeBytes: number;
  releaseUrl: string;
}

interface UnifiedOtaPlatform {
  url?: string;
  signature?: string;
  version?: string;
  size?: number;
}

interface UnifiedOtaManifest {
  version?: string;
  notes?: string;
  pub_date?: string;
  platforms?: Record<string, UnifiedOtaPlatform>;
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

async function checkViaUnifiedManifest(
  currentVersion: string,
  signal: AbortSignal
): Promise<{ checked: boolean; release: AndroidReleaseInfo | null }> {
  try {
    const res = await fetch(`${UNIFIED_OTA_MANIFEST_URL}?t=${Date.now()}`, {
      cache: "no-store",
      headers: {
        Accept: "application/json",
      },
      signal,
    });
    if (!res.ok) {
      return { checked: false, release: null };
    }
    const manifest = (await res.json()) as UnifiedOtaManifest;
    const androidEntry = manifest.platforms?.["android-aarch64"];
    const rawVersion = (androidEntry?.version || manifest.version || "")
      .trim()
      .replace(/^v/i, "");

    if (!rawVersion || !androidEntry?.url || !/^https:\/\//i.test(androidEntry.url)) {
      return { checked: false, release: null };
    }

    if (!isNewerVersion(rawVersion, currentVersion)) {
      return { checked: true, release: null };
    }

    const urlParts = androidEntry.url.split("/");
    const fileName =
      urlParts[urlParts.length - 1] || `Andromeda-v${rawVersion}.apk`;

    const dynamicNotes =
      (await fetchReleaseNotesForVersion(rawVersion)) ??
      (manifest.notes ?? "").trim();

    return {
      checked: true,
      release: {
        version: rawVersion,
        notes: dynamicNotes,
        apkUrl: androidEntry.url,
        apkName: fileName,
        apkSizeBytes:
          typeof androidEntry.size === "number" && androidEntry.size > 0
            ? androidEntry.size
            : 0,
        releaseUrl: `https://github.com/Amigos8888/Andromeda/releases/tag/v${rawVersion}`,
      },
    };
  } catch {
    return { checked: false, release: null };
  }
}

async function checkViaGitHubApiFallback(
  currentVersion: string,
  signal: AbortSignal
): Promise<AndroidReleaseInfo | null> {
  const res = await fetch(GITHUB_LATEST_RELEASE_API, {
    cache: "no-store",
    headers: {
      Accept: "application/vnd.github+json",
    },
    signal,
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
      `https://github.com/Amigos8888/Andromeda/releases/tag/v${latestVersion}`,
  };
}

/**
 * Проверяет последний релиз Andromeda на GitHub Releases:
 * 1) Основной путь — единый OTA-манифест `latest.json` (`platforms["android-aarch64"]`), без лимитов GitHub API.
 * 2) Резервный путь — GitHub Releases API `/releases/latest` с поиском `.apk`.
 */
export async function checkAndroidReleaseUpdate(
  currentVersion: string
): Promise<AndroidReleaseInfo | null> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 12_000);
  try {
    const manifestResult = await checkViaUnifiedManifest(
      currentVersion,
      controller.signal
    );
    if (manifestResult.checked) {
      return manifestResult.release;
    }
    return await checkViaGitHubApiFallback(currentVersion, controller.signal);
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * Открывает официальную страницу релиза Andromeda на GitHub в системном браузере.
 * Встроенная установка APK внутри приложения отключена во избежание блокировок Google Play Protect.
 */
export function downloadAndInstallAndroidApk(
  release: AndroidReleaseInfo,
  onProgress?: (payload: AndroidUpdateProgressPayload) => void
): boolean {
  const targetUrl = /^https:\/\//i.test(release.releaseUrl)
    ? release.releaseUrl
    : `https://github.com/Amigos8888/Andromeda/releases/tag/v${release.version}`;

  const opened = openAndroidExternalUrl(targetUrl);
  if (opened) {
    return true;
  }

  if (typeof window !== "undefined") {
    const popup = window.open(targetUrl, "_blank", "noopener,noreferrer");
    if (popup) {
      return true;
    }
  }

  onProgress?.({
    phase: "error",
    percent: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    error: "Не удалось открыть страницу релиза в браузере",
  });
  return false;
}
