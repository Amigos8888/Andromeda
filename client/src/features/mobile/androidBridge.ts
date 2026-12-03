import { blackBox } from "../diagnostics/blackBox";

/**
 * Типизированный мост между TypeScript-фронтендом и нативным Android Kotlin-кодом
 * (`MainActivity.kt`, `AndromedaCallService.kt`).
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

export interface AndroidNativeReleaseCheckResult {
  requestId?: string;
  ok: boolean;
  source?: string;
  version?: string;
  notes?: string;
  apkUrl?: string;
  apkName?: string;
  apkSizeBytes?: number;
  desktopUrl?: string;
  releaseUrl?: string;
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

export interface AndroidFileSaveResultPayload {
  transferId: string;
  ok: boolean;
  savedLocation?: string;
  error?: string;
}

export interface AndroidPermissionsSnapshot {
  recordAudio: boolean;
  postNotifications: boolean;
  notificationsEnabled: boolean;
  fullScreenIntent: boolean;
  ignoringBatteryOptimizations: boolean;
  powerSaveMode: boolean;
  backgroundRestricted: boolean;
}

export interface AndroidDeviceDiagnosticsSnapshot {
  manufacturer: string;
  brand: string;
  model: string;
  device: string;
  abi: string;
  androidVersion: string;
  sdkInt: number;
  appVersion: string;
  appVersionCode: number;
  webviewVersion?: string;
  permissions: AndroidPermissionsSnapshot;
}

interface NativeAndroidBridge {
  isNativeAndroid?: () => boolean;
  isForegroundServiceRunning?: () => boolean;
  getForegroundServiceMode?: () => string;
  isNotificationPermissionGranted?: () => boolean;
  requestNotificationPermission?: () => void;
  isIgnoringBatteryOptimizations?: () => boolean;
  requestIgnoreBatteryOptimizations?: () => boolean;
  saveBackgroundRelayConfig?: (
    inboxTagHash: string,
    selfPubkey: string,
    userId: string,
    relaysJson: string,
    friendsJson: string,
    bootstrapKeyHex: string,
    convKeysJson: string,
    msgSoundsMuted: boolean
  ) => void;
  clearBackgroundRelayConfig?: () => void;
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
  showMessageNotification?: (
    peerId: string,
    senderName: string,
    bodyText: string,
    playSound: boolean
  ) => boolean;
  playNativeSound?: (
    soundKind: string,
    volumePercent: number,
    inCall: boolean
  ) => void;
  startNativeLoop?: (soundKind: string, volumePercent: number) => void;
  stopNativeLoop?: (soundKind: string) => void;
  consumePendingCallAction?: () => string;
  beginFileSave?: (
    transferId: string,
    fileName: string,
    mimeType: string
  ) => boolean;
  appendFileSaveChunk?: (transferId: string, base64Chunk: string) => boolean;
  commitFileSave?: (transferId: string) => boolean;
  cancelFileSave?: (transferId: string) => void;
  setScreenOrientation?: (mode: "unspecified" | "landscape" | "portrait") => void;
  shareDiagnosticFile?: (filePath: string) => void;
  getDeviceDiagnosticsSnapshot?: () => string;
  flushNativeDiagnostics?: () => boolean;
  readRecentNativeDiagnostics?: (maxLines: number) => string;
  canRequestPackageInstalls?: () => boolean;
  checkLatestReleaseAsync?: (requestId: string) => boolean;
  downloadAndInstallApk?: (apkUrl: string, versionName: string) => boolean;
  openExternalUrl?: (url: string) => boolean;
}

declare global {
  interface Window {
    __ANDROMEDA_ANDROID__?: NativeAndroidBridge;
    __ANDROMEDA_ANDROID_UPDATE_PROGRESS__?: (
      payload: AndroidUpdateProgressPayload
    ) => void;
    __ANDROMEDA_ANDROID_RELEASE_CHECK__?: (
      payload: AndroidNativeReleaseCheckResult
    ) => void;
    __ANDROMEDA_ANDROID_FILE_SAVE__?: (
      payload: AndroidFileSaveResultPayload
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
    blackBox.logUiActionError("android_set_screen_orientation", err, { mode });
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
    blackBox.logUiActionError("android_share_diagnostic_file", err);
    return false;
  }
}

export function getAndroidDeviceDiagnosticsSnapshot(): AndroidDeviceDiagnosticsSnapshot | null {
  const bridge = getNativeBridge();
  if (!bridge?.getDeviceDiagnosticsSnapshot) return null;
  try {
    const raw = bridge.getDeviceDiagnosticsSnapshot();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AndroidDeviceDiagnosticsSnapshot>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.sdkInt !== "number") {
      return null;
    }
    const perms = (parsed.permissions ?? {}) as Partial<AndroidPermissionsSnapshot>;
    return {
      manufacturer: typeof parsed.manufacturer === "string" ? parsed.manufacturer : "unknown",
      brand: typeof parsed.brand === "string" ? parsed.brand : "unknown",
      model: typeof parsed.model === "string" ? parsed.model : "unknown",
      device: typeof parsed.device === "string" ? parsed.device : "unknown",
      abi: typeof parsed.abi === "string" ? parsed.abi : "unknown",
      androidVersion: typeof parsed.androidVersion === "string" ? parsed.androidVersion : "unknown",
      sdkInt: parsed.sdkInt,
      appVersion: typeof parsed.appVersion === "string" ? parsed.appVersion : "",
      appVersionCode: typeof parsed.appVersionCode === "number" ? parsed.appVersionCode : 0,
      webviewVersion:
        typeof parsed.webviewVersion === "string" && parsed.webviewVersion.trim()
          ? parsed.webviewVersion.trim()
          : undefined,
      permissions: {
        recordAudio: Boolean(perms.recordAudio),
        postNotifications: Boolean(perms.postNotifications),
        notificationsEnabled: Boolean(perms.notificationsEnabled),
        fullScreenIntent: Boolean(perms.fullScreenIntent),
        ignoringBatteryOptimizations: Boolean(perms.ignoringBatteryOptimizations),
        powerSaveMode: Boolean(perms.powerSaveMode),
        backgroundRestricted: Boolean(perms.backgroundRestricted),
      },
    };
  } catch {
    return null;
  }
}

export function flushAndroidNativeDiagnostics(): boolean {
  const bridge = getNativeBridge();
  if (!bridge?.flushNativeDiagnostics) return false;
  try {
    return Boolean(bridge.flushNativeDiagnostics());
  } catch {
    return false;
  }
}

export function readRecentAndroidNativeDiagnostics(maxLines = 25): string[] {
  const bridge = getNativeBridge();
  if (!bridge?.readRecentNativeDiagnostics) return [];
  try {
    const clamped = Math.max(1, Math.min(50, Math.round(maxLines)));
    const raw = bridge.readRecentNativeDiagnostics(clamped);
    if (!raw) return [];
    return raw
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export type AndroidCallNotificationAction =
  | "toggle_mute"
  | "leave_call"
  | "answer_incoming_call"
  | "reject_incoming_call"
  | "open_dm_chat";

export interface AndroidCallNotificationActionEvent {
  action: AndroidCallNotificationAction;
  roomId?: string;
  callerPubkey?: string;
  peerId?: string;
}

export function saveAndroidBackgroundRelayConfig(params: {
  inboxTagHash: string;
  selfPubkey: string;
  userId: string;
  relays: string[];
  friends: Array<{ nostrPubkey?: string; nickname: string }>;
  bootstrapKeyHex: string;
  convKeysByPubkey: Record<string, string>;
  msgSoundsMuted: boolean;
}): void {
  const bridge = getNativeBridge();
  if (!bridge?.saveBackgroundRelayConfig) return;
  try {
    const friendsMap: Record<string, string> = {};
    for (const f of params.friends) {
      if (f.nostrPubkey && f.nostrPubkey.length === 64 && f.nickname.trim()) {
        friendsMap[f.nostrPubkey.toLowerCase()] = f.nickname.trim();
      }
    }
    bridge.saveBackgroundRelayConfig(
      params.inboxTagHash,
      params.selfPubkey,
      params.userId,
      JSON.stringify(params.relays),
      JSON.stringify(friendsMap),
      params.bootstrapKeyHex,
      JSON.stringify(params.convKeysByPubkey),
      params.msgSoundsMuted
    );
  } catch (err) {
    console.warn("[AndroidBridge] saveBackgroundRelayConfig failed:", err);
    blackBox.logUiActionError("android_save_bg_relay_config", err);
  }
}

export function showAndroidMessageNotification(params: {
  peerId: string;
  senderName: string;
  bodyText: string;
  playSound: boolean;
}): boolean {
  const bridge = getNativeBridge();
  if (!bridge?.showMessageNotification) return false;
  try {
    return bridge.showMessageNotification(
      params.peerId,
      params.senderName,
      params.bodyText,
      params.playSound
    );
  } catch (err) {
    blackBox.logUiActionError("android_show_message_notification", err);
    return false;
  }
}

export type AndroidNativeSoundKind =
  | "msg_received"
  | "peer_joined"
  | "peer_left"
  | "mute_on"
  | "mute_off"
  | "ptt_on"
  | "ptt_off"
  | "friend_online"
  | "stream_started"
  | "test";

export function playAndroidNativeSound(
  kind: AndroidNativeSoundKind,
  volumePercent: number,
  inCall: boolean
): boolean {
  const bridge = getNativeBridge();
  if (!bridge?.playNativeSound) return false;
  try {
    bridge.playNativeSound(kind, Math.max(0, Math.min(100, Math.round(volumePercent))), inCall);
    return true;
  } catch (err) {
    blackBox.logUiActionError("android_play_native_sound", err, { kind });
    return false;
  }
}

export function startAndroidNativeLoop(
  kind: "ringtone" | "dialtone",
  volumePercent: number
): boolean {
  const bridge = getNativeBridge();
  if (!bridge?.startNativeLoop) return false;
  try {
    bridge.startNativeLoop(kind, Math.max(0, Math.min(100, Math.round(volumePercent))));
    return true;
  } catch (err) {
    blackBox.logUiActionError("android_start_native_loop", err, { kind });
    return false;
  }
}

export function stopAndroidNativeLoop(
  kind: "ringtone" | "dialtone" | "all"
): void {
  const bridge = getNativeBridge();
  if (!bridge?.stopNativeLoop) return;
  try {
    bridge.stopNativeLoop(kind);
  } catch (err) {
    blackBox.logUiActionError("android_stop_native_loop", err, { kind });
  }
}

export function clearAndroidBackgroundRelayConfig(): void {
  const bridge = getNativeBridge();
  if (!bridge?.clearBackgroundRelayConfig) return;
  try {
    bridge.clearBackgroundRelayConfig();
  } catch (err) {
    blackBox.logUiActionError("android_clear_bg_relay_config", err);
  }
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
  } catch (err) {
    blackBox.logUiActionError("android_dismiss_incoming_call", err);
  }
}

export function consumeAndroidPendingCallAction(): AndroidCallNotificationActionEvent | null {
  const bridge = getNativeBridge();
  if (!bridge?.consumePendingCallAction) return null;
  try {
    const raw = bridge.consumePendingCallAction();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      action?: string;
      roomId?: string;
      callerPubkey?: string;
      peerId?: string;
    };
    if (
      parsed.action === "toggle_mute" ||
      parsed.action === "leave_call" ||
      parsed.action === "answer_incoming_call" ||
      parsed.action === "reject_incoming_call" ||
      parsed.action === "open_dm_chat"
    ) {
      return {
        action: parsed.action,
        roomId: parsed.roomId,
        callerPubkey: parsed.callerPubkey,
        peerId: parsed.peerId,
      };
    }
    return null;
  } catch (err) {
    blackBox.logUiActionError("android_consume_pending_call_action", err);
    return null;
  }
}

export function subscribeAndroidCallNotificationActions(
  handler: (event: AndroidCallNotificationActionEvent) => void
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (event: Event) => {
    const detail = (
      event as CustomEvent<{
        action?: string;
        roomId?: string;
        callerPubkey?: string;
        peerId?: string;
      }>
    ).detail;
    if (
      detail?.action === "toggle_mute" ||
      detail?.action === "leave_call" ||
      detail?.action === "answer_incoming_call" ||
      detail?.action === "reject_incoming_call" ||
      detail?.action === "open_dm_chat"
    ) {
      handler({
        action: detail.action,
        roomId: detail.roomId,
        callerPubkey: detail.callerPubkey,
        peerId: detail.peerId,
      });
    }
  };
  window.addEventListener("andromeda-android-call-action", listener);
  return () =>
    window.removeEventListener("andromeda-android-call-action", listener);
}

const ANDROID_FILE_CHUNK_BYTES = 384 * 1024;
const pendingFileSaveResolvers = new Map<
  string,
  (payload: AndroidFileSaveResultPayload) => void
>();

function ensureAndroidFileSaveCallbackBound(): void {
  if (typeof window === "undefined") return;
  if (!window.__ANDROMEDA_ANDROID_FILE_SAVE__) {
    window.__ANDROMEDA_ANDROID_FILE_SAVE__ = (
      payload: AndroidFileSaveResultPayload
    ) => {
      const resolver = pendingFileSaveResolvers.get(payload.transferId);
      if (resolver) {
        pendingFileSaveResolvers.delete(payload.transferId);
        resolver(payload);
      }
    };
  }
}

function readBlobSliceAsBase64(slice: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = res.indexOf(",");
      resolve(commaIdx >= 0 ? res.slice(commaIdx + 1) : res);
    };
    reader.onerror = () => {
      reject(new Error("Не удалось прочитать фрагмент файла"));
    };
    reader.readAsDataURL(slice);
  });
}

function yieldToUiLoop(): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, 0);
  });
}

/**
 * Сохраняет вложение (фото/файл из blob: URL) на Android через нативный MediaStore API
 * чанками по 384 КБ в фоновом потоке, полностью исключая зависание UI и лимит Binder.
 */
export async function saveAttachmentToAndroidStorage(params: {
  blobUrl: string;
  fileName: string;
  mimeType: string;
  onProgress?: (percent: number) => void;
}): Promise<{ ok: boolean; savedLocation?: string; error?: string }> {
  const bridge = getNativeBridge();
  if (
    !bridge?.beginFileSave ||
    !bridge?.appendFileSaveChunk ||
    !bridge?.commitFileSave
  ) {
    return { ok: false, error: "Нативный модуль сохранения недоступен" };
  }

  ensureAndroidFileSaveCallbackBound();

  let blob: Blob;
  try {
    const response = await fetch(params.blobUrl);
    if (!response.ok) {
      return { ok: false, error: "Файл больше не доступен в памяти сессии" };
    }
    blob = await response.blob();
  } catch {
    return { ok: false, error: "Не удалось прочитать локальный файл" };
  }

  if (blob.size <= 0) {
    return { ok: false, error: "Файл пустой" };
  }

  const transferId =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const mimeType = params.mimeType || blob.type || "application/octet-stream";
  const started = bridge.beginFileSave(transferId, params.fileName, mimeType);
  if (!started) {
    return {
      ok: false,
      error: "Разрешите доступ к хранилищу и нажмите «Скачать» ещё раз",
    };
  }

  try {
    params.onProgress?.(2);
    const totalSize = blob.size;
    let offset = 0;

    while (offset < totalSize) {
      const end = Math.min(totalSize, offset + ANDROID_FILE_CHUNK_BYTES);
      const slice = blob.slice(offset, end);
      const base64Chunk = await readBlobSliceAsBase64(slice);
      const appended = bridge.appendFileSaveChunk(transferId, base64Chunk);
      if (!appended) {
        bridge.cancelFileSave?.(transferId);
        return { ok: false, error: "Ошибка записи файла на устройство" };
      }
      offset = end;
      const pct = Math.min(92, Math.max(5, Math.round((offset / totalSize) * 90)));
      params.onProgress?.(pct);
      // Отдаём управление UI-потоку между чанками, чтобы интерфейс оставался плавным
      await yieldToUiLoop();
    }

    const resultPromise = new Promise<AndroidFileSaveResultPayload>((resolve) => {
      const timeoutId = window.setTimeout(() => {
        if (pendingFileSaveResolvers.delete(transferId)) {
          resolve({
            transferId,
            ok: false,
            error: "Превышено время ожидания сохранения файла",
          });
        }
      }, 60_000);

      pendingFileSaveResolvers.set(transferId, (payload) => {
        window.clearTimeout(timeoutId);
        resolve(payload);
      });
    });

    params.onProgress?.(95);
    const committed = bridge.commitFileSave(transferId);
    if (!committed) {
      pendingFileSaveResolvers.delete(transferId);
      bridge.cancelFileSave?.(transferId);
      return { ok: false, error: "Не удалось завершить сохранение файла" };
    }

    const result = await resultPromise;
    if (result.ok) {
      params.onProgress?.(100);
      blackBox.addBreadcrumb(`android file saved: ${result.savedLocation ?? "storage"}`);
      return { ok: true, savedLocation: result.savedLocation };
    }
    return {
      ok: false,
      error: result.error || "Не удалось сохранить файл",
    };
  } catch (err) {
    pendingFileSaveResolvers.delete(transferId);
    bridge.cancelFileSave?.(transferId);
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Ошибка сохранения файла",
    };
  }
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

const pendingReleaseCheckResolvers = new Map<
  string,
  (payload: AndroidNativeReleaseCheckResult) => void
>();

export function checkAndroidLatestReleaseNative(
  timeoutMs = 15_000
): Promise<AndroidNativeReleaseCheckResult | null> {
  const bridge = getNativeBridge();
  if (!bridge?.checkLatestReleaseAsync) {
    return Promise.resolve(null);
  }
  if (typeof window === "undefined") {
    return Promise.resolve(null);
  }

  if (!window.__ANDROMEDA_ANDROID_RELEASE_CHECK__) {
    window.__ANDROMEDA_ANDROID_RELEASE_CHECK__ = (
      payload: AndroidNativeReleaseCheckResult
    ) => {
      const reqId = payload.requestId;
      if (!reqId) return;
      const resolver = pendingReleaseCheckResolvers.get(reqId);
      if (resolver) {
        pendingReleaseCheckResolvers.delete(reqId);
        resolver(payload);
      }
    };
  }

  const requestId = `ota_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 8)}`;

  return new Promise<AndroidNativeReleaseCheckResult | null>((resolve) => {
    const timer = window.setTimeout(() => {
      if (pendingReleaseCheckResolvers.delete(requestId)) {
        resolve({
          requestId,
          ok: false,
          error: "Превышено время ожидания проверки обновлений",
        });
      }
    }, timeoutMs);

    pendingReleaseCheckResolvers.set(requestId, (payload) => {
      window.clearTimeout(timer);
      resolve(payload);
    });

    try {
      const started = bridge.checkLatestReleaseAsync?.(requestId);
      if (!started) {
        window.clearTimeout(timer);
        pendingReleaseCheckResolvers.delete(requestId);
        resolve(null);
      }
    } catch (err) {
      window.clearTimeout(timer);
      pendingReleaseCheckResolvers.delete(requestId);
      blackBox.logUiActionError("android_check_latest_release_native", err);
      resolve(null);
    }
  });
}

export function startAndroidApkUpdate(
  apkUrl: string,
  versionName: string,
  onProgress?: (payload: AndroidUpdateProgressPayload) => void
): boolean {
  const bridge = getNativeBridge();
  if (!bridge?.downloadAndInstallApk) {
    const errMsg = "Нативный установщик APK недоступен в текущей среде";
    blackBox.logUiActionError("android_apk_update_start", errMsg, {
      versionName,
    });
    onProgress?.({
      phase: "error",
      percent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      error: errMsg,
    });
    return false;
  }

  if (typeof window !== "undefined") {
    window.__ANDROMEDA_ANDROID_UPDATE_PROGRESS__ = (
      payload: AndroidUpdateProgressPayload
    ) => {
      try {
        onProgress?.(payload);
      } catch (err) {
        blackBox.logUiActionError("android_apk_update_progress_callback", err);
      }
    };
  }

  try {
    blackBox.addBreadcrumb(`android ota: download v${versionName}`);
    return Boolean(bridge.downloadAndInstallApk(apkUrl, versionName));
  } catch (err) {
    const msg =
      err instanceof Error
        ? err.message
        : "Не удалось запустить загрузку APK-обновления";
    blackBox.logUiActionError("android_apk_update_invoke", err, {
      versionName,
    });
    onProgress?.({
      phase: "error",
      percent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      error: msg,
    });
    return false;
  }
}

export function openAndroidExternalUrl(url: string): boolean {
  const bridge = getNativeBridge();
  if (!bridge?.openExternalUrl) return false;
  try {
    return Boolean(bridge.openExternalUrl(url));
  } catch (err) {
    blackBox.logUiActionError("android_open_external_url", err);
    return false;
  }
}
