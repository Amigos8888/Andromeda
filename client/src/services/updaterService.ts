import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { isAndroidPlatform } from "../features/mobile/platform";
import { isTauriRuntime } from "./tauriBridge";

export const FALLBACK_APP_VERSION = "1.1.2";

export interface UpdateDownloadProgress {
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  phase: "downloading" | "installing";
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
