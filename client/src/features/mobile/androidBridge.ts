/**
 * Типизированный мост между TypeScript-фронтендом и нативным Android Kotlin-кодом
 * (`MainActivity.kt`, `AndromedaCallService.kt`, `AndromedaUpdater.kt`).
 * На Windows и в браузере все методы безопасно выполняются как no-op.
 */

export interface AndroidUpdateProgressPayload {
  phase: "downloading" | "installing" | "permission_required" | "error";
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  error?: string;
}

interface NativeAndroidBridge {
  isNativeAndroid?: () => boolean;
  startOrUpdateCallService?: (
    title: string,
    subtitle: string,
    muted: boolean,
    startedAtMs: number
  ) => void;
  stopCallService?: () => void;
  setScreenOrientation?: (mode: "unspecified" | "landscape" | "portrait") => void;
  downloadAndInstallApk?: (apkUrl: string, versionName: string) => void;
  shareDiagnosticFile?: (filePath: string) => void;
  requestNotificationPermission?: () => void;
}

declare global {
  interface Window {
    __ANDROMEDA_ANDROID__?: NativeAndroidBridge;
    __ANDROMEDA_ANDROID_UPDATE_PROGRESS__?: (
      payload: AndroidUpdateProgressPayload
    ) => void;
  }
}

function getNativeBridge(): NativeAndroidBridge | null {
  if (typeof window === "undefined") return null;
  return window.__ANDROMEDA_ANDROID__ ?? null;
}

export function hasNativeAndroidBridge(): boolean {
  const b = getNativeBridge();
  return Boolean(b && b.isNativeAndroid?.());
}

export function syncAndroidCallForegroundService(params: {
  active: boolean;
  title?: string;
  subtitle?: string;
  muted?: boolean;
  startedAtMs?: number;
}): void {
  const bridge = getNativeBridge();
  if (!bridge) return;
  try {
    if (!params.active) {
      bridge.stopCallService?.();
    } else {
      bridge.startOrUpdateCallService?.(
        params.title || "Andromeda • В голосовом канале",
        params.subtitle || "Голосовой P2P-звонок активен",
        Boolean(params.muted),
        params.startedAtMs ?? Date.now()
      );
    }
  } catch (err) {
    console.warn("[AndroidBridge] Call service sync warning:", err);
  }
}

export function setAndroidScreenOrientation(
  mode: "unspecified" | "landscape" | "portrait"
): void {
  const bridge = getNativeBridge();
  if (!bridge) return;
  try {
    bridge.setScreenOrientation?.(mode);
  } catch (err) {
    console.warn("[AndroidBridge] Orientation switch warning:", err);
  }
}

export function startNativeAndroidApkInstall(
  apkUrl: string,
  versionName: string,
  onProgress: (payload: AndroidUpdateProgressPayload) => void
): boolean {
  const bridge = getNativeBridge();
  if (!bridge?.downloadAndInstallApk) return false;
  window.__ANDROMEDA_ANDROID_UPDATE_PROGRESS__ = onProgress;
  try {
    bridge.downloadAndInstallApk(apkUrl, versionName);
    return true;
  } catch (err) {
    console.warn("[AndroidBridge] downloadAndInstallApk failed:", err);
    return false;
  }
}

export function shareAndroidDiagnosticFile(filePath: string): boolean {
  const bridge = getNativeBridge();
  if (!bridge?.shareDiagnosticFile) return false;
  try {
    bridge.shareDiagnosticFile(filePath);
    return true;
  } catch (err) {
    console.warn("[AndroidBridge] shareDiagnosticFile failed:", err);
    return false;
  }
}

export function subscribeAndroidCallNotificationActions(
  handler: (action: "toggle_mute" | "leave_call") => void
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<{ action?: string }>).detail;
    if (detail?.action === "toggle_mute" || detail?.action === "leave_call") {
      handler(detail.action);
    }
  };
  window.addEventListener("andromeda-android-call-action", listener);
  return () =>
    window.removeEventListener("andromeda-android-call-action", listener);
}
