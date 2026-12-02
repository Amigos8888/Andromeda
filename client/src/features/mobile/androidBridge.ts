import { blackBox } from "../diagnostics/blackBox";

/**
 * Типизированный мост между TypeScript-фронтендом и нативным Android Kotlin-кодом
 * (`MainActivity.kt`, `AndromedaCallService.kt`, `AndromedaUpdater.kt`).
 * На Windows и в браузере все методы безопасно выполняются как no-op.
 */

export type AndroidForegroundServiceMode = "off" | "online" | "in_call";

export interface AndroidUpdateProgressPayload {
  phase: "downloading" | "installing" | "permission_required" | "error";
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  error?: string;
}

export interface AndroidForegroundServiceEventPayload {
  event:
    | "started"
    | "state_changed"
    | "stopped"
    | "timeout"
    | "permission_missing"
    | "permission_denied"
    | "error";
  mode: string;
  detail?: string;
}

interface NativeAndroidBridge {
  isNativeAndroid?: () => boolean;
  isForegroundServiceRunning?: () => boolean;
  getForegroundServiceMode?: () => string;
  isNotificationPermissionGranted?: () => boolean;
  requestNotificationPermission?: () => void;
  isIgnoringBatteryOptimizations?: () => boolean;
  requestIgnoreBatteryOptimizations?: () => boolean;
  startOrUpdateForegroundService?: (
    mode: "online" | "in_call",
    title: string,
    subtitle: string,
    muted: boolean,
    startedAtMs: number,
    connectedRelays: number,
    totalRelays: number
  ) => boolean;
  stopForegroundService?: () => void;
  showIncomingCallNotification?: (
    roomId: string,
    callerName: string,
    subtitle: string,
    timeoutMs: number
  ) => boolean;
  dismissIncomingCallNotification?: () => void;
  consumePendingCallAction?: () => string;
  setScreenOrientation?: (mode: "unspecified" | "landscape" | "portrait") => void;
  downloadAndInstallApk?: (apkUrl: string, versionName: string) => void;
  shareDiagnosticFile?: (filePath: string) => void;
}

declare global {
  interface Window {
    __ANDROMEDA_ANDROID__?: NativeAndroidBridge;
    __ANDROMEDA_ANDROID_UPDATE_PROGRESS__?: (
      payload: AndroidUpdateProgressPayload
    ) => void;
  }
}

let lastTrackedMode: AndroidForegroundServiceMode = "off";

function getNativeBridge(): NativeAndroidBridge | null {
  if (typeof window === "undefined") return null;
  return window.__ANDROMEDA_ANDROID__ ?? null;
}

export function hasNativeAndroidBridge(): boolean {
  const b = getNativeBridge();
  return Boolean(b && b.isNativeAndroid?.());
}

export function isAndroidForegroundServiceActive(): boolean {
  const bridge = getNativeBridge();
  if (!bridge) return false;
  try {
    if (typeof bridge.isForegroundServiceRunning === "function") {
      return bridge.isForegroundServiceRunning();
    }
  } catch {
    // Fallback ниже
  }
  return lastTrackedMode !== "off";
}

export function isAndroidIgnoringBatteryOptimizations(): boolean {
  const bridge = getNativeBridge();
  if (!bridge?.isIgnoringBatteryOptimizations) return true;
  try {
    return bridge.isIgnoringBatteryOptimizations();
  } catch {
    return true;
  }
}

export function requestAndroidIgnoreBatteryOptimizations(): boolean {
  const bridge = getNativeBridge();
  if (!bridge?.requestIgnoreBatteryOptimizations) return false;
  try {
    blackBox.addBreadcrumb("android: request ignore battery optimizations");
    return bridge.requestIgnoreBatteryOptimizations();
  } catch (err) {
    blackBox.logError(
      "ANDROID_FG_SERVICE_ERROR",
      err instanceof Error ? err.message : String(err),
      { action: "requestIgnoreBatteryOptimizations" }
    );
    return false;
  }
}

export function isAndroidNotificationPermissionGranted(): boolean {
  const bridge = getNativeBridge();
  if (!bridge?.isNotificationPermissionGranted) return true;
  try {
    return bridge.isNotificationPermissionGranted();
  } catch {
    return true;
  }
}

export function requestAndroidNotificationPermission(): void {
  const bridge = getNativeBridge();
  if (!bridge?.requestNotificationPermission) return;
  try {
    bridge.requestNotificationPermission();
  } catch (err) {
    blackBox.logError(
      "ANDROID_FG_SERVICE_ERROR",
      err instanceof Error ? err.message : String(err),
      { action: "requestNotificationPermission" }
    );
  }
}

export function syncAndroidForegroundService(params: {
  mode: AndroidForegroundServiceMode;
  title?: string;
  subtitle?: string;
  muted?: boolean;
  startedAtMs?: number;
  connectedRelays?: number;
  totalRelays?: number;
}): void {
  const bridge = getNativeBridge();
  if (!bridge) return;
  const prevMode = lastTrackedMode;

  try {
    if (params.mode === "off") {
      lastTrackedMode = "off";
      bridge.stopForegroundService?.();
      if (prevMode !== "off") {
        blackBox.addBreadcrumb("android fg: stopped");
        blackBox.logEvent("ANDROID_FG_STATE_CHANGED", {
          from: prevMode,
          to: "off",
        });
      }
      return;
    }

    const totalRelays = params.totalRelays ?? 6;
    const connectedRelays = Math.max(
      0,
      Math.min(totalRelays, params.connectedRelays ?? 0)
    );
    const title =
      params.title ||
      (params.mode === "in_call"
        ? "Andromeda • Идёт разговор"
        : "Andromeda • В сети");
    const subtitle =
      params.subtitle ||
      (params.mode === "in_call"
        ? params.muted
          ? "Микрофон выключен"
          : "Микрофон активен • Свёрнутый режим"
        : `Подключено релеев: ${connectedRelays}/${totalRelays} • Ожидание звонков и сообщений`);

    bridge.startOrUpdateForegroundService?.(
      params.mode,
      title,
      subtitle,
      Boolean(params.muted),
      params.mode === "in_call" ? (params.startedAtMs ?? Date.now()) : 0,
      connectedRelays,
      totalRelays
    );

    lastTrackedMode = params.mode;
    if (prevMode === "off") {
      blackBox.addBreadcrumb(`android fg: started (${params.mode})`);
      blackBox.logEvent("ANDROID_FG_SERVICE_STARTED", {
        mode: params.mode,
        connectedRelays,
        totalRelays,
      });
    } else if (prevMode !== params.mode) {
      blackBox.addBreadcrumb(`android fg: ${prevMode} -> ${params.mode}`);
      blackBox.logEvent("ANDROID_FG_STATE_CHANGED", {
        from: prevMode,
        to: params.mode,
        muted: Boolean(params.muted),
        connectedRelays,
        totalRelays,
      });
    }
  } catch (err) {
    blackBox.logError(
      "ANDROID_FG_SERVICE_ERROR",
      err instanceof Error ? err.message : String(err),
      { targetMode: params.mode }
    );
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

export type AndroidCallNotificationAction =
  | "toggle_mute"
  | "leave_call"
  | "answer_incoming_call"
  | "reject_incoming_call";

export interface AndroidCallNotificationActionEvent {
  action: AndroidCallNotificationAction;
  roomId?: string;
}

export function showAndroidIncomingCallNotification(params: {
  roomId: string;
  callerName: string;
  subtitle: string;
  timeoutMs: number;
}): boolean {
  const bridge = getNativeBridge();
  if (!bridge?.showIncomingCallNotification) return false;
  try {
    blackBox.addBreadcrumb(`android incoming call notification: ${params.callerName}`);
    return bridge.showIncomingCallNotification(
      params.roomId,
      params.callerName,
      params.subtitle,
      Math.max(5_000, Math.round(params.timeoutMs))
    );
  } catch (err) {
    blackBox.logError(
      "ANDROID_FG_SERVICE_ERROR",
      err instanceof Error ? err.message : String(err),
      { action: "showIncomingCallNotification" }
    );
    return false;
  }
}

export function dismissAndroidIncomingCallNotification(): void {
  const bridge = getNativeBridge();
  if (!bridge?.dismissIncomingCallNotification) return;
  try {
    bridge.dismissIncomingCallNotification();
  } catch {
    // Игнорируем
  }
}

export function consumeAndroidPendingCallAction(): AndroidCallNotificationActionEvent | null {
  const bridge = getNativeBridge();
  if (!bridge?.consumePendingCallAction) return null;
  try {
    const raw = bridge.consumePendingCallAction();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { action?: string; roomId?: string };
    if (
      parsed.action === "toggle_mute" ||
      parsed.action === "leave_call" ||
      parsed.action === "answer_incoming_call" ||
      parsed.action === "reject_incoming_call"
    ) {
      return { action: parsed.action, roomId: parsed.roomId };
    }
    return null;
  } catch {
    return null;
  }
}

export function subscribeAndroidCallNotificationActions(
  handler: (event: AndroidCallNotificationActionEvent) => void
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (event: Event) => {
    const detail = (
      event as CustomEvent<{ action?: string; roomId?: string }>
    ).detail;
    if (
      detail?.action === "toggle_mute" ||
      detail?.action === "leave_call" ||
      detail?.action === "answer_incoming_call" ||
      detail?.action === "reject_incoming_call"
    ) {
      handler({ action: detail.action, roomId: detail.roomId });
    }
  };
  window.addEventListener("andromeda-android-call-action", listener);
  return () =>
    window.removeEventListener("andromeda-android-call-action", listener);
}

export function subscribeAndroidForegroundServiceEvents(): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (event: Event) => {
    const detail = (
      event as CustomEvent<AndroidForegroundServiceEventPayload | undefined>
    ).detail;
    if (!detail || typeof detail.event !== "string") return;

    if (detail.event === "started") {
      blackBox.logEvent("ANDROID_FG_SERVICE_STARTED", {
        source: "native",
        mode: detail.mode,
        ...(detail.detail ? { detail: detail.detail } : {}),
      });
    } else if (
      detail.event === "state_changed" ||
      detail.event === "stopped"
    ) {
      if (detail.event === "stopped") {
        lastTrackedMode = "off";
      }
      blackBox.logEvent("ANDROID_FG_STATE_CHANGED", {
        source: "native",
        event: detail.event,
        mode: detail.mode,
        ...(detail.detail ? { detail: detail.detail } : {}),
      });
    } else {
      blackBox.logError(
        "ANDROID_FG_SERVICE_ERROR",
        detail.detail || detail.event,
        {
          event: detail.event,
          mode: detail.mode,
        }
      );
    }
  };
  window.addEventListener("andromeda-android-fg-service-event", listener);
  return () =>
    window.removeEventListener("andromeda-android-fg-service-event", listener);
}
