import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, Update } from "@tauri-apps/plugin-updater";
import { blackBox } from "../features/diagnostics/blackBox";
import { isAndroidPlatform } from "../features/mobile/platform";
import {
  checkUpdateNoCache,
  isTauriRuntime,
  resolveLatestGithubRelease,
} from "./tauriBridge";

export const UPDATER_USER_AGENT = "Andromeda-Updater";
export const GITHUB_REPO_URL = "https://github.com/Amigos8888/Andromeda";
export const GITHUB_LATEST_REDIRECT_URL =
  "https://github.com/Amigos8888/Andromeda/releases/latest";
export const UNIFIED_OTA_MANIFEST_URL =
  "https://github.com/Amigos8888/Andromeda/releases/latest/download/latest.json";
export const GITHUB_RELEASES_API_BASE =
  "https://api.github.com/repos/Amigos8888/Andromeda/releases";

export const FALLBACK_APP_VERSION = "1.5.0";

export const NO_CACHE_REQUEST_HEADERS: Record<string, string> = {
  "User-Agent": UPDATER_USER_AGENT,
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

export interface ResolvedReleaseInfo {
  version: string;
  notes: string;
  desktopUrl: string;
  apkUrl: string;
  apkName: string;
  apkSizeBytes: number;
  releaseUrl: string;
  source:
    | "native_rust"
    | "native_android"
    | "manifest"
    | "redirect_manifest"
    | "redirect"
    | "github_api_fallback";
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

interface GitHubReleaseNotesResponse {
  tag_name?: unknown;
  body?: unknown;
  html_url?: unknown;
  assets?: GitHubReleaseAsset[];
}

export function appendCacheBuster(url: string): string {
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}t=${Date.now()}`;
}

export function normalizeSemverString(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const cleaned = raw
    .trim()
    .replace(/^v/i, "")
    .split(/[?#/]/)[0]
    ?.trim();
  if (!cleaned) return null;
  const m = /^(\d+\.\d+\.\d+)/.exec(cleaned);
  return m?.[1] ?? null;
}

export function parseSemverTuple(raw: string): [number, number, number] {
  const cleaned = (normalizeSemverString(raw) ?? "0.0.0").split("-")[0] ?? "0.0.0";
  const parts = cleaned.split(".").map((n) => {
    const parsed = Number.parseInt(n, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  });
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

export function isNewerSemver(candidate: string, current: string): boolean {
  const [cMaj, cMin, cPat] = parseSemverTuple(candidate);
  const [curMaj, curMin, curPat] = parseSemverTuple(current);
  if (cMaj !== curMaj) return cMaj > curMaj;
  if (cMin !== curMin) return cMin > curMin;
  return cPat > curPat;
}

export function extractVersionFromReleaseUrl(
  url: string | null | undefined
): string | null {
  if (!url || typeof url !== "string") return null;
  const m = /\/releases\/tag\/v?(\d+\.\d+\.\d+)/i.exec(url);
  return m?.[1] ?? null;
}

export function buildDirectApkDownloadUrl(version: string): string {
  const clean = normalizeSemverString(version) ?? version.trim().replace(/^v/i, "");
  return `${GITHUB_REPO_URL}/releases/download/v${clean}/Andromeda-v${clean}.apk`;
}

export function buildDirectDesktopSetupDownloadUrl(version: string): string {
  const clean = normalizeSemverString(version) ?? version.trim().replace(/^v/i, "");
  return `${GITHUB_REPO_URL}/releases/download/v${clean}/Andromeda-v${clean}-setup.exe`;
}

export function buildReleaseManifestUrlForTag(version: string): string {
  const clean = normalizeSemverString(version) ?? version.trim().replace(/^v/i, "");
  return `${GITHUB_REPO_URL}/releases/download/v${clean}/latest.json`;
}

/**
 * Выполняет запрос JSON с принудительным отключением кэша и заголовком `User-Agent: Andromeda-Updater`.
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
    try {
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
    } catch {
      return { ok: false, status: 0, data: null };
    }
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
      s = s.replace(/^#{1,6}\s+/, "");
      s = s.replace(/\*\*/g, "").replace(/__/g, "").replace(/`/g, "");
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

function parseUnifiedManifestToRelease(
  manifest: UnifiedOtaManifest,
  source: ResolvedReleaseInfo["source"]
): ResolvedReleaseInfo | null {
  const androidEntry = manifest.platforms?.["android-aarch64"];
  const windowsEntry = manifest.platforms?.["windows-x86_64"];
  const version = normalizeSemverString(
    androidEntry?.version || manifest.version || ""
  );
  if (!version) return null;

  const apkUrl =
    androidEntry?.url &&
    /^https:\/\//i.test(androidEntry.url) &&
    /\.apk(?:$|\?)/i.test(androidEntry.url)
      ? androidEntry.url.trim()
      : buildDirectApkDownloadUrl(version);
  const desktopUrl =
    windowsEntry?.url && /^https:\/\//i.test(windowsEntry.url)
      ? windowsEntry.url.trim()
      : buildDirectDesktopSetupDownloadUrl(version);
  const urlParts = apkUrl.split("/");
  const apkName =
    (urlParts[urlParts.length - 1] ?? "").split("?")[0] ||
    `Andromeda-v${version}.apk`;

  return {
    version,
    notes: typeof manifest.notes === "string" ? manifest.notes.trim() : "",
    desktopUrl,
    apkUrl,
    apkName,
    apkSizeBytes:
      typeof androidEntry?.size === "number" && androidEntry.size > 0
        ? androidEntry.size
        : 0,
    releaseUrl: `${GITHUB_REPO_URL}/releases/tag/v${version}`,
    source,
  };
}

export async function fetchManifestReleaseFromUrl(
  manifestUrl: string,
  signal?: AbortSignal,
  source: ResolvedReleaseInfo["source"] = "manifest"
): Promise<ResolvedReleaseInfo | null> {
  try {
    const res = await fetchJsonNoCache<UnifiedOtaManifest>(
      manifestUrl,
      "application/json",
      signal
    );
    if (!res.ok || !res.data) return null;
    return parseUnifiedManifestToRelease(res.data, source);
  } catch {
    return null;
  }
}

/**
 * Прямая проверка редиректа `https://github.com/Amigos8888/Andromeda/releases/latest`
 * без использования лимитированного `api.github.com`.
 */
export async function resolveVersionViaGitHubRedirect(
  signal?: AbortSignal
): Promise<string | null> {
  const tryFetch = async (withExtraHeaders: boolean): Promise<string | null> => {
    const res = await fetch(appendCacheBuster(GITHUB_LATEST_REDIRECT_URL), {
      method: "GET",
      redirect: "follow",
      cache: "no-store",
      headers: withExtraHeaders
        ? { ...NO_CACHE_REQUEST_HEADERS }
        : undefined,
      signal,
    });
    const fromUrl = extractVersionFromReleaseUrl(res.url);
    if (fromUrl) return fromUrl;
    const loc = res.headers.get("location");
    const fromLoc = extractVersionFromReleaseUrl(loc);
    if (fromLoc) return fromLoc;
    return null;
  };

  try {
    return await tryFetch(true);
  } catch (err) {
    if (signal?.aborted) throw err;
    try {
      return await tryFetch(false);
    } catch {
      return null;
    }
  }
}

async function resolveViaGitHubApiFallback(
  signal?: AbortSignal
): Promise<ResolvedReleaseInfo | null> {
  const res = await fetchJsonNoCache<GitHubReleaseNotesResponse>(
    `${GITHUB_RELEASES_API_BASE}/latest`,
    "application/vnd.github+json",
    signal
  );
  if (!res.ok || !res.data) {
    if (res.status === 403 || res.status === 429) {
      throw new Error(
        "Сервер обновлений временно ограничил запросы, попробуйте позже"
      );
    }
    return null;
  }

  const version = normalizeSemverString(
    typeof res.data.tag_name === "string" ? res.data.tag_name : ""
  );
  if (!version) return null;

  const assets = Array.isArray(res.data.assets) ? res.data.assets : [];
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
  const exeAsset =
    assets.find(
      (a) =>
        typeof a.name === "string" &&
        a.name.toLowerCase().endsWith(".exe") &&
        a.name.toLowerCase().includes("andromeda")
    ) ??
    assets.find(
      (a) => typeof a.name === "string" && a.name.toLowerCase().endsWith(".exe")
    );

  return {
    version,
    notes: typeof res.data.body === "string" ? res.data.body.trim() : "",
    desktopUrl:
      exeAsset?.browser_download_url ||
      buildDirectDesktopSetupDownloadUrl(version),
    apkUrl:
      apkAsset?.browser_download_url || buildDirectApkDownloadUrl(version),
    apkName: apkAsset?.name || `Andromeda-v${version}.apk`,
    apkSizeBytes: typeof apkAsset?.size === "number" ? apkAsset.size : 0,
    releaseUrl:
      typeof res.data.html_url === "string" && res.data.html_url.trim()
        ? res.data.html_url.trim()
        : `${GITHUB_REPO_URL}/releases/tag/v${version}`,
    source: "github_api_fallback",
  };
}

/**
 * Определяет последний релиз Andromeda БЕЗ лимитов GitHub API:
 * 1) На Desktop Tauri — нативный Rust (`releases/latest` редирект -> `latest.json` с `User-Agent: Andromeda-Updater`)
 * 2) Статический манифест `latest.json` из ассетов релиза
 * 3) Прямая проверка редиректа `github.com/.../releases/latest` -> `/releases/tag/vX.Y.Z`
 * 4) Резервный fallback `api.github.com` (только если все безлимитные источники недоступны)
 */
export async function resolveLatestReleaseWithoutApiLimits(
  signal?: AbortSignal
): Promise<ResolvedReleaseInfo> {
  if (isTauriRuntime() && !isAndroidPlatform()) {
    try {
      const nativeRes = await resolveLatestGithubRelease();
      if (nativeRes && nativeRes.version) {
        const cleanVer =
          normalizeSemverString(nativeRes.version) ?? nativeRes.version;
        return {
          version: cleanVer,
          notes: (nativeRes.notes ?? "").trim(),
          desktopUrl:
            nativeRes.desktopUrl || buildDirectDesktopSetupDownloadUrl(cleanVer),
          apkUrl: nativeRes.apkUrl || buildDirectApkDownloadUrl(cleanVer),
          apkName: `Andromeda-v${cleanVer}.apk`,
          apkSizeBytes: nativeRes.apkSizeBytes ?? 0,
          releaseUrl:
            nativeRes.releaseUrl || `${GITHUB_REPO_URL}/releases/tag/v${cleanVer}`,
          source: "native_rust",
        };
      }
    } catch {
      // Переходим к кросс-платформенным безлимитным путям
    }
  }

  // Путь 1 (0 квоты API): статический latest.json
  const fromManifest = await fetchManifestReleaseFromUrl(
    UNIFIED_OTA_MANIFEST_URL,
    signal,
    "manifest"
  );
  if (fromManifest) {
    return fromManifest;
  }

  // Путь 2 (0 квоты API): прямой редирект github.com/.../releases/latest -> /releases/tag/vX.Y.Z
  const redirectVersion = await resolveVersionViaGitHubRedirect(signal);
  if (redirectVersion) {
    const tagManifest = await fetchManifestReleaseFromUrl(
      buildReleaseManifestUrlForTag(redirectVersion),
      signal,
      "redirect_manifest"
    );
    if (tagManifest) {
      return tagManifest;
    }
    return {
      version: redirectVersion,
      notes: "",
      desktopUrl: buildDirectDesktopSetupDownloadUrl(redirectVersion),
      apkUrl: buildDirectApkDownloadUrl(redirectVersion),
      apkName: `Andromeda-v${redirectVersion}.apk`,
      apkSizeBytes: 0,
      releaseUrl: `${GITHUB_REPO_URL}/releases/tag/v${redirectVersion}`,
      source: "redirect",
    };
  }

  // Путь 3 (последний резерв): api.github.com
  const fromApi = await resolveViaGitHubApiFallback(signal);
  if (fromApi) {
    return fromApi;
  }

  throw new Error("Не удалось связаться с GitHub для проверки обновлений");
}

export async function fetchLatestManifestNotes(
  targetVersion?: string | null
): Promise<string | null> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 8_000);
  try {
    const cleanVer = normalizeSemverString(targetVersion);
    if (cleanVer) {
      const fromTag = await fetchManifestReleaseFromUrl(
        buildReleaseManifestUrlForTag(cleanVer),
        controller.signal,
        "redirect_manifest"
      );
      if (fromTag?.notes) return fromTag.notes;
    }
    const fromLatest = await fetchManifestReleaseFromUrl(
      UNIFIED_OTA_MANIFEST_URL,
      controller.signal,
      "manifest"
    );
    return fromLatest?.notes || null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timeout);
  }
}

async function fetchGitHubReleaseBodyFallback(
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
 * Получает описание изменений обновления БЕЗ лишних обращений к лимитированному `api.github.com`:
 * 1) Если описание уже пришло из `latest.json` (`preferredNotes`) — сразу возвращает его.
 * 2) Иначе читает статический `latest.json` нужного тега / latest (0 лимитов API).
 * 3) И только если в `latest.json` нет текста — пробует `api.github.com` как резервный fallback.
 */
export async function fetchReleaseNotesForVersion(
  targetVersion?: string | null,
  preferredNotes?: string | null
): Promise<string | null> {
  if (preferredNotes && preferredNotes.trim()) {
    return preferredNotes.trim();
  }

  const fromManifest = await fetchLatestManifestNotes(targetVersion);
  if (fromManifest) {
    return fromManifest;
  }

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 6_000);
  try {
    const tag = targetVersion ? normalizeVersionTag(targetVersion) : "";
    if (tag) {
      const byTag = await fetchGitHubReleaseBodyFallback(
        `${GITHUB_RELEASES_API_BASE}/tags/${encodeURIComponent(tag)}`,
        controller.signal
      );
      if (byTag) return byTag;
    }
    return await fetchGitHubReleaseBodyFallback(
      `${GITHUB_RELEASES_API_BASE}/latest`,
      controller.signal,
      tag || undefined
    );
  } finally {
    window.clearTimeout(timeout);
  }
}

export async function checkForAppUpdate(): Promise<Update | null> {
  if (!isTauriRuntime() || isAndroidPlatform()) {
    return null;
  }
  // Основной путь: нативный Rust-запрос с `User-Agent: Andromeda-Updater`, прямым редиректом
  // `/releases/latest` -> `latest.json?t=...` и заголовками `Cache-Control: no-cache, no-store`.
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
