import { Channel, invoke } from "@tauri-apps/api/core";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  CaptureSourcesResponse,
  GameOverlayPayload,
  HardwareProfileInfo,
  IncomingCallWindowPayload,
  OverlayCorner,
  ProcessMemoryInfo,
} from "../types/app";

export interface OverlayWindowConfig {
  corner: OverlayCorner;
  offsetX: number;
  offsetY: number;
  compact: boolean;
  scalePercent?: number;
  participantCount: number;
  hasTestBanner?: boolean;
}

export interface OverlayMonitorMetrics {
  screenHeight: number;
  physicalHeight: number;
  scaleFactor: number;
  resolutionFactor: number;
}

export interface GameActivityEvent {
  game: string | null;
}

export interface MainWindowVisibilityEvent {
  obscured: boolean;
  focused?: boolean;
  minimized?: boolean;
  inTray?: boolean;
}

export interface SystemPowerEvent {
  kind: "lock" | "unlock" | "suspend" | "resume";
}

export interface NativeStreamEndedEvent {
  reason: string;
}

export interface PersistentAvatarSavePayload {
  pubkey: string;
  hostedUrl?: string | null;
  dataUrl?: string | null;
  mimeType?: string | null;
}

export interface PersistentAvatarRecord {
  pubkey: string;
  hostedUrl?: string | null;
  dataUrl?: string | null;
  mimeType?: string | null;
  updatedAt: number;
}

export interface PersistedAppConfigSnapshot {
  schemaVersion?: number;
  updatedAt?: number;
  profile?: Record<string, unknown> | null;
  friends?: Array<Record<string, unknown>>;
  friendEdges?: Record<string, unknown>;
  pendingFriendActions?: Array<Record<string, unknown>>;
  audioSettings?: Record<string, unknown>;
  networkSettings?: Record<string, unknown>;
  streamConfig?: Record<string, unknown>;
  streamVolume?: number | null;
  peerVolumes?: Record<string, number>;
  selfStatus?: string | null;
  overlaySettings?: Record<string, unknown>;
  showGameActivity?: boolean | null;
  showPerfBadge?: boolean | null;
  explicitLogout?: boolean;
}

export interface PersistedHistoryRecord {
  schemaVersion?: number;
  updatedAt?: number;
  messagesByChannel?: Record<string, unknown>;
  callLogs?: unknown[];
  syncedEventIds?: string[];
  lastSyncedSec?: number;
}

export interface PttConfigResponse {
  enabled: boolean;
  vkCode: number;
  label: string;
}

export interface PttStateEvent {
  active: boolean;
  vkCode: number;
}

export interface PttKeyCapturedEvent {
  vkCode: number;
  label: string;
}

export interface GlobalHotkeyCapturedEvent {
  target: "mute" | "deafen";
  vkCode: number;
  modifiers: number;
  label: string;
}

export interface GlobalHotkeyTriggeredEvent {
  action: "toggle_mute" | "toggle_deafen";
}

export interface PttUipiWarningEvent {
  blocked: boolean;
}

export interface AutostartConfig {
  enabled: boolean;
  startMinimized: boolean;
}

export interface CaptureThumbnailItem {
  id: string;
  dataUrl: string;
}

export interface CaptureThumbnailsResponse {
  monitors: CaptureThumbnailItem[];
  windows: CaptureThumbnailItem[];
}

export interface TrayActionEvent {
  action: "toggle_mute" | "toggle_deafen";
}

type BridgeErrorReporter = (
  action: string,
  error: unknown,
  details?: Record<string, unknown>
) => void;

type BridgeWarnTag =
  | "APP"
  | "UPDATER"
  | "VOICE"
  | "NOSTR"
  | "FRIENDS"
  | "RUST-CAPTURE"
  | "RUST-AUDIO"
  | "WEBRTC-NET"
  | "PERF";

type BridgeWarnReporter = (
  tag: BridgeWarnTag,
  message: string,
  error?: unknown
) => void;

let bridgeErrorReporter: BridgeErrorReporter | null = null;
let bridgeWarnReporter: BridgeWarnReporter | null = null;

export function registerTauriBridgeErrorReporter(
  reporter: BridgeErrorReporter | null
): void {
  bridgeErrorReporter = reporter;
}

export function registerTauriBridgeWarnReporter(
  reporter: BridgeWarnReporter | null
): void {
  bridgeWarnReporter = reporter;
}

function reportBridgeError(
  action: string,
  error: unknown,
  details?: Record<string, unknown>
): void {
  try {
    bridgeErrorReporter?.(action, error, details);
  } catch {
    // Телеметрия не должна прерывать работу нативного моста
  }
}

function reportBridgeWarn(
  tag: BridgeWarnTag,
  message: string,
  error?: unknown
): void {
  try {
    bridgeWarnReporter?.(tag, message, error);
  } catch {
    // Телеметрия не должна прерывать работу нативного моста
  }
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function setPttConfig(
  enabled: boolean,
  vkCode: number
): Promise<PttConfigResponse> {
  if (!isTauriRuntime()) {
    return { enabled, vkCode, label: "V" };
  }
  return invoke<PttConfigResponse>("set_ptt_config", { enabled, vkCode });
}

export async function startPttKeyCapture(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("start_ptt_key_capture");
}

export async function cancelPttKeyCapture(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("cancel_ptt_key_capture");
}

export async function setGlobalHotkeysConfig(
  muteVk: number,
  muteMods: number,
  deafenVk: number,
  deafenMods: number
): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke("set_global_hotkeys_config", {
      muteVk,
      muteMods,
      deafenVk,
      deafenMods,
    });
  } catch (err) {
    reportBridgeError("tauri_set_global_hotkeys_config", err);
  }
}

export async function startHotkeyCapture(
  target: "mute" | "deafen" | "ptt"
): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("start_hotkey_capture", { target });
}

export async function cancelHotkeyCapture(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("cancel_hotkey_capture");
}

export async function getUipiStatus(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    return await invoke<boolean>("get_uipi_status");
  } catch {
    return false;
  }
}

export async function getAutostartConfig(): Promise<AutostartConfig> {
  if (!isTauriRuntime()) {
    return { enabled: false, startMinimized: true };
  }
  try {
    return await invoke<AutostartConfig>("get_autostart_config");
  } catch (err) {
    reportBridgeError("tauri_get_autostart_config", err);
    return { enabled: false, startMinimized: true };
  }
}

export async function setAutostartEnabled(
  enabled: boolean,
  startMinimized: boolean
): Promise<AutostartConfig> {
  if (!isTauriRuntime()) {
    return { enabled, startMinimized };
  }
  return invoke<AutostartConfig>("set_autostart_enabled", {
    enabled,
    startMinimized,
  });
}

export async function updateCallRuntimeState(
  inCall: boolean,
  muted: boolean,
  deafened: boolean
): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("update_call_runtime_state", { inCall, muted, deafened });
}

export async function listCaptureSources(): Promise<CaptureSourcesResponse> {
  if (!isTauriRuntime()) {
    return { monitors: [], windows: [] };
  }
  return invoke<CaptureSourcesResponse>("list_capture_sources");
}

export async function captureSourceThumbnails(
  hmonitors: number[],
  hwnds: number[]
): Promise<CaptureThumbnailsResponse> {
  if (!isTauriRuntime()) {
    return { monitors: [], windows: [] };
  }
  try {
    return await invoke<CaptureThumbnailsResponse>("capture_source_thumbnails", {
      hmonitors,
      hwnds,
    });
  } catch (err) {
    reportBridgeError("tauri_capture_source_thumbnails", err);
    return { monitors: [], windows: [] };
  }
}

export async function getProcessMemoryMb(): Promise<ProcessMemoryInfo> {
  if (!isTauriRuntime()) {
    return { workingSetMb: 0, peakWorkingSetMb: 0 };
  }
  return invoke<ProcessMemoryInfo>("get_process_memory_mb");
}

export async function focusMainWindow(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("focus_main_window");
}

export async function onPttState(
  handler: (payload: PttStateEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<PttStateEvent>("ptt-state", (event) => handler(event.payload));
}

export async function onPttKeyCaptured(
  handler: (payload: PttKeyCapturedEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<PttKeyCapturedEvent>("ptt-key-captured", (event) =>
    handler(event.payload)
  );
}

export async function onPttKeyCaptureCancelled(
  handler: () => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen("ptt-key-capture-cancelled", () => handler());
}

export async function onGlobalHotkeyCaptured(
  handler: (payload: GlobalHotkeyCapturedEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<GlobalHotkeyCapturedEvent>("hotkey-captured", (event) =>
    handler(event.payload)
  );
}

export async function onGlobalHotkeyCaptureCancelled(
  handler: () => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen("hotkey-capture-cancelled", () => handler());
}

export async function onGlobalHotkeyTriggered(
  handler: (payload: GlobalHotkeyTriggeredEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<GlobalHotkeyTriggeredEvent>("global-hotkey-triggered", (event) =>
    handler(event.payload)
  );
}

export async function onPttUipiWarning(
  handler: (payload: PttUipiWarningEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<PttUipiWarningEvent>("ptt-uipi-warning", (event) =>
    handler(event.payload)
  );
}

export async function onSystemPowerEvent(
  handler: (payload: SystemPowerEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<SystemPowerEvent>("system-power-event", (event) =>
    handler(event.payload)
  );
}

export async function onNativeStreamEnded(
  handler: (payload: NativeStreamEndedEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<NativeStreamEndedEvent>("native-stream-ended", (event) =>
    handler(event.payload)
  );
}

export async function onTrayAction(
  handler: (payload: TrayActionEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<TrayActionEvent>("tray-action", (event) =>
    handler(event.payload)
  );
}

export async function configureGameOverlay(
  config: OverlayWindowConfig
): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke("configure_game_overlay", { config });
  } catch (err) {
    reportBridgeError("tauri_configure_game_overlay", err);
  }
}

export async function setGameOverlayVisible(
  visible: boolean,
  config?: OverlayWindowConfig
): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke("set_game_overlay_visible", {
      visible,
      config: config ?? null,
    });
  } catch (err) {
    reportBridgeError("tauri_set_game_overlay_visible", err, { visible });
  }
}

export async function emitGameOverlayState(
  payload: GameOverlayPayload
): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke("emit_game_overlay_state", { payload });
  } catch (err) {
    reportBridgeError("tauri_emit_game_overlay_state", err);
  }
}

export async function closeGameOverlay(): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke("close_game_overlay");
  } catch (err) {
    reportBridgeError("tauri_close_game_overlay", err);
  }
}

export async function setIncomingCallWindowVisible(
  visible: boolean
): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke("set_incoming_call_window_visible", { visible });
  } catch (err) {
    reportBridgeError("tauri_set_incoming_call_window_visible", err, {
      visible,
    });
  }
}

export async function emitIncomingCallState(
  payload: IncomingCallWindowPayload
): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke("emit_incoming_call_state", { payload });
  } catch (err) {
    reportBridgeError("tauri_emit_incoming_call_state", err);
  }
}

export async function onIncomingCallState(
  handler: (payload: IncomingCallWindowPayload) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<IncomingCallWindowPayload>("incoming-call-state", (event) =>
    handler(event.payload)
  );
}

export async function emitIncomingCallReady(): Promise<void> {
  if (!isTauriRuntime()) return;
  await emit("incoming-call-ready", {});
}

export async function onIncomingCallReady(
  handler: () => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen("incoming-call-ready", () => handler());
}

export interface IncomingCallActionEvent {
  action: "accept" | "decline";
  roomId: string;
}

export async function emitIncomingCallAction(
  action: "accept" | "decline",
  roomId: string
): Promise<void> {
  if (!isTauriRuntime()) return;
  await emit("incoming-call-action", { action, roomId });
}

export async function onIncomingCallAction(
  handler: (payload: IncomingCallActionEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<IncomingCallActionEvent>("incoming-call-action", (event) =>
    handler(event.payload)
  );
}

export async function savePersistentAvatar(
  payload: PersistentAvatarSavePayload
): Promise<PersistentAvatarRecord | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<PersistentAvatarRecord>("save_persistent_avatar", {
      payload,
    });
  } catch (err) {
    reportBridgeError("tauri_save_persistent_avatar", err);
    return null;
  }
}

export async function loadPersistentAvatar(
  pubkey?: string
): Promise<PersistentAvatarRecord | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<PersistentAvatarRecord | null>("load_persistent_avatar", {
      pubkey: pubkey ?? null,
    });
  } catch (err) {
    reportBridgeError("tauri_load_persistent_avatar", err);
    return null;
  }
}

export async function clearPersistentAvatar(pubkey?: string): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke("clear_persistent_avatar", { pubkey: pubkey ?? null });
  } catch (err) {
    reportBridgeError("tauri_clear_persistent_avatar", err);
  }
}

export async function loadPersistentAppConfig(): Promise<PersistedAppConfigSnapshot | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<PersistedAppConfigSnapshot | null>(
      "load_persistent_app_config"
    );
  } catch (err) {
    reportBridgeError("tauri_load_persistent_app_config", err);
    return null;
  }
}

export async function savePersistentAppConfig(
  config: PersistedAppConfigSnapshot
): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    await invoke("save_persistent_app_config", { config });
    return true;
  } catch (err) {
    reportBridgeError("tauri_save_persistent_app_config", err);
    return false;
  }
}

export async function loadPersistentHistory(
  pubkey: string
): Promise<PersistedHistoryRecord | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<PersistedHistoryRecord | null>(
      "load_persistent_history",
      { pubkey }
    );
  } catch (err) {
    reportBridgeError("tauri_load_persistent_history", err);
    return null;
  }
}

export async function savePersistentHistory(
  pubkey: string,
  history: PersistedHistoryRecord
): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    await invoke("save_persistent_history", { pubkey, history });
    return true;
  } catch (err) {
    reportBridgeError("tauri_save_persistent_history", err);
    return false;
  }
}

export interface NotificationOpenChatEvent {
  channelKey: string;
}

export async function showSystemNotification(params: {
  title: string;
  body: string;
  channelKey: string;
  silent?: boolean;
}): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    return await invoke<boolean>("show_system_notification", {
      title: params.title,
      body: params.body,
      channelKey: params.channelKey,
      silent: Boolean(params.silent),
    });
  } catch (err) {
    reportBridgeError("tauri_show_system_notification", err);
    return false;
  }
}

export async function onNotificationOpenChat(
  handler: (payload: NotificationOpenChatEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<NotificationOpenChatEvent>("notification-open-chat", (event) =>
    handler(event.payload)
  );
}

export interface SystemAudioStartInfo {
  sampleRate: number;
  channels: number;
  sourceSampleRate: number;
  sourceChannels: number;
  mode: string;
  selfPid: number;
  targetPid: number | null;
  selfPidExcluded: boolean;
  excludedWebview2Pids?: number[];
  echoRisk?: string;
}

export interface SystemAudioErrorEvent {
  reason: string;
}

export async function startSystemAudioLoopback(
  targetPid?: number | null,
  onBinaryPcm?: (raw: ArrayBuffer) => void
): Promise<SystemAudioStartInfo | null> {
  if (!isTauriRuntime()) return null;
  try {
    const channel = new Channel<ArrayBuffer | number[]>();
    channel.onmessage = (payload) => {
      if (!onBinaryPcm) return;
      if (payload instanceof ArrayBuffer) {
        onBinaryPcm(payload);
      } else if (ArrayBuffer.isView(payload)) {
        const view = payload as ArrayBufferView;
        const copy = new Uint8Array(view.byteLength);
        copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
        onBinaryPcm(copy.buffer);
      } else if (Array.isArray(payload)) {
        onBinaryPcm(new Uint8Array(payload).buffer);
      }
    };
    return await invoke<SystemAudioStartInfo>("start_system_audio_loopback", {
      targetPid: targetPid ?? null,
      onPcm: channel,
    });
  } catch (err) {
    reportBridgeWarn("RUST-AUDIO", "WASAPI loopback start failed", err);
    return null;
  }
}

export async function stopSystemAudioLoopback(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    return await invoke<boolean>("stop_system_audio_loopback");
  } catch (err) {
    reportBridgeError("tauri_stop_system_audio_loopback", err);
    return false;
  }
}

export async function onSystemAudioError(
  handler: (payload: SystemAudioErrorEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<SystemAudioErrorEvent>("system-audio-error", (event) =>
    handler(event.payload)
  );
}

export interface ClipboardAvailability {
  hasText: boolean;
  hasImage: boolean;
}

export interface DesktopClipboardContent {
  kind: "image" | "text" | "empty";
  text?: string | null;
  imageBase64?: string | null;
  mimeType?: string | null;
  fileName?: string | null;
}

export async function checkDesktopClipboard(): Promise<ClipboardAvailability | null> {
  if (!isTauriRuntime()) return null;
  return invoke<ClipboardAvailability>("check_desktop_clipboard");
}

export async function readDesktopClipboard(options?: {
  textOnly?: boolean;
}): Promise<DesktopClipboardContent | null> {
  if (!isTauriRuntime()) return null;
  return invoke<DesktopClipboardContent>("read_desktop_clipboard", {
    textOnly: Boolean(options?.textOnly),
  });
}

export async function writeDesktopClipboardText(
  text: string,
  sensitive = false
): Promise<void> {
  if (!isTauriRuntime()) {
    throw new Error("Native desktop clipboard write is unavailable in browser mode");
  }
  await invoke("write_desktop_clipboard_text", { text, sensitive });
}

/**
 * Открывает внешнюю HTTP(S)-ссылку в системном браузере Windows (ShellExecuteW / window.open).
 */
export async function openExternalUrl(rawUrl: string): Promise<boolean> {
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > 2_048 ||
    /[\r\n\0]/.test(trimmed) ||
    !/^https?:\/\//i.test(trimmed)
  ) {
    return false;
  }

  let nativeErr: unknown = null;
  if (isTauriRuntime()) {
    try {
      await invoke("open_external_url", { url: trimmed });
      return true;
    } catch (err) {
      nativeErr = err;
      reportBridgeWarn("APP", "open_external_url failed, falling back to window.open", err);
    }
  }

  try {
    const opened = window.open(trimmed, "_blank", "noopener,noreferrer");
    if (opened) {
      return true;
    }
    reportBridgeError(
      "open_external_url",
      nativeErr ?? new Error("window.open blocked or returned null")
    );
    return false;
  } catch (err) {
    reportBridgeError("open_external_url", nativeErr ?? err);
    return false;
  }
}

export async function isMainWindowForeground(): Promise<boolean> {
  if (!isTauriRuntime()) return !document.hidden && document.hasFocus();
  return invoke<boolean>("is_main_window_foreground");
}

export async function onMainWindowVisibility(
  handler: (payload: MainWindowVisibilityEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<MainWindowVisibilityEvent>("main-window-visibility", (event) =>
    handler(event.payload)
  );
}

export async function onGameOverlayState(
  handler: (payload: GameOverlayPayload) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<GameOverlayPayload>("game-overlay-state", (event) =>
    handler(event.payload)
  );
}

export async function onGameOverlayMonitorMetrics(
  handler: (payload: OverlayMonitorMetrics) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<OverlayMonitorMetrics>("game-overlay-monitor-metrics", (event) =>
    handler(event.payload)
  );
}

export async function emitGameOverlayReady(): Promise<void> {
  if (!isTauriRuntime()) return;
  await emit("game-overlay-ready", {});
}

export async function onGameOverlayReady(
  handler: () => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen("game-overlay-ready", () => handler());
}

export async function setScreenSharePriority(
  streaming: boolean
): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    return await invoke<boolean>("set_screen_share_priority", { streaming });
  } catch (err) {
    reportBridgeError("tauri_set_screen_share_priority", err, { streaming });
    return false;
  }
}

export async function getCurrentGame(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<string | null>("get_current_game");
  } catch (err) {
    reportBridgeWarn("APP", "getCurrentGame failed", err);
    return null;
  }
}

export async function setGameActivityEnabled(enabled: boolean): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke("set_game_activity_enabled", { enabled });
  } catch (err) {
    reportBridgeWarn("APP", "setGameActivityEnabled failed", err);
  }
}

export async function onGameActivityChanged(
  handler: (payload: GameActivityEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<GameActivityEvent>("game-activity-changed", (event) =>
    handler(event.payload)
  );
}

export async function getHardwareProfile(): Promise<HardwareProfileInfo | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<HardwareProfileInfo>("get_hardware_profile");
  } catch (err) {
    reportBridgeWarn("APP", "getHardwareProfile failed", err);
    return null;
  }
}

export interface BuildRuntimeInfo {
  appVersion: string;
  tauriVersion: string;
  rustVersion: string;
  webviewVersion: string | null;
  os: string;
  osVersion: string;
  arch: string;
}

export interface NativeUpdateCheckMetadata {
  rid: number;
  currentVersion: string;
  version: string;
  date?: string;
  body?: string;
  rawJson: Record<string, unknown>;
}

export interface NativeResolvedLatestRelease {
  version: string;
  notes?: string | null;
  desktopUrl: string;
  releaseUrl: string;
  source: string;
}

export interface AppUpdateAvailableEvent {
  version: string;
  notes?: string | null;
  source: "websocket" | "backend_poller";
}

export async function getBuildRuntimeInfo(): Promise<BuildRuntimeInfo | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<BuildRuntimeInfo>("get_build_runtime_info");
  } catch (err) {
    reportBridgeError("tauri_get_build_runtime_info", err);
    return null;
  }
}

export async function checkUpdateNoCache(): Promise<NativeUpdateCheckMetadata | null> {
  if (!isTauriRuntime()) return null;
  return invoke<NativeUpdateCheckMetadata | null>("check_update_nocache");
}

export async function resolveLatestGithubRelease(): Promise<NativeResolvedLatestRelease | null> {
  if (!isTauriRuntime()) return null;
  return invoke<NativeResolvedLatestRelease>("resolve_latest_github_release");
}

export async function onAppUpdateAvailable(
  handler: (payload: AppUpdateAvailableEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<AppUpdateAvailableEvent>("app:update_available", (event) =>
    handler(event.payload)
  );
}

export interface WebView2FrontendPerfMetrics {
  domNodes: number;
  jsHeapMb: number | null;
  uiFps: number;
}

export interface AppPerfStatsEvent {
  cpu_pct: number;
  gpu_pct: number;
  ram_mb: number;
}

export async function setPerfBadgeEnabled(enabled: boolean): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke("set_perf_badge_enabled", { enabled });
  } catch {
    // Игнорируем в браузерной среде
  }
}

export async function onAppPerfStats(
  handler: (payload: AppPerfStatsEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<AppPerfStatsEvent>("app-perf-stats", (event) =>
    handler(event.payload)
  );
}

export async function reportWebView2PerfMetrics(
  metrics: WebView2FrontendPerfMetrics | null
): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke("report_webview2_perf_metrics", { metrics });
  } catch {
    // Избегаем рекурсивного логирования ошибок телеметрии
  }
}

export async function appendBlackBoxLog(
  tag: string,
  level: "INFO" | "WARN" | "ERROR",
  message: string,
  repeat?: number
): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const safeRepeat =
      typeof repeat === "number" && Number.isFinite(repeat) && repeat > 1
        ? Math.floor(repeat)
        : null;
    await invoke("append_black_box_log", {
      tag,
      level,
      message,
      repeat: safeRepeat,
    });
  } catch {
    // Избегаем рекурсивного логирования ошибок самой диагностики
  }
}

export async function getBlackBoxReport(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<string>("get_black_box_report");
  } catch {
    return null;
  }
}

export async function exportBlackBoxTxt(
  frontendReport?: string
): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error(
      "Сохранение отчёта чёрного ящика (.txt) доступно в приложении Andromeda"
    );
  }
  return invoke<string>("export_black_box_txt", {
    frontendReport: frontendReport ?? null,
  });
}

export async function exportBlackBoxZip(
  label?: string,
  frontendReport?: string
): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error("Экспорт чёрного ящика доступен только в приложении Andromeda");
  }
  return invoke<string>("export_black_box_zip", {
    label: label ?? null,
    frontendReport: frontendReport ?? null,
  });
}

export interface NativeStreamConfigPayload {
  sourceKind: "monitor" | "window";
  hwnd: number | null;
  hmonitor: number | null;
  monitorId: string | null;
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  encoderPreference: string;
  isRelay?: boolean;
  viewerCount?: number;
  resolutionPreset?: string;
}

export interface NativeStreamStartInfo {
  captureMethod: string;
  encoderName: string;
  encoderFriendlyName: string;
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
}

export interface VideoEncoderInfo {
  id: string;
  friendlyName: string;
  hardware: boolean;
}

export interface NativeNetworkFeedback {
  rttMs: number;
  packetLossPct: number;
  bufferedBytes: number;
  isRelay: boolean;
  viewerCount: number;
}

export async function startNativeScreenStream(
  config: NativeStreamConfigPayload,
  onBinaryPacket: (raw: ArrayBuffer) => void
): Promise<NativeStreamStartInfo> {
  if (!isTauriRuntime()) {
    throw new Error("Нативный Rust-стриминг доступен только в Windows-приложении Andromeda");
  }
  const channel = new Channel<ArrayBuffer | number[]>();
  channel.onmessage = (payload) => {
    if (payload instanceof ArrayBuffer) {
      onBinaryPacket(payload);
    } else if (ArrayBuffer.isView(payload)) {
      const view = payload as ArrayBufferView;
      const copy = new Uint8Array(view.byteLength);
      copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
      onBinaryPacket(copy.buffer);
    } else if (Array.isArray(payload)) {
      onBinaryPacket(new Uint8Array(payload).buffer);
    }
  };
  return invoke<NativeStreamStartInfo>("start_native_screen_stream", {
    config,
    onFrame: channel,
  });
}

export async function stopNativeScreenStream(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    return await invoke<boolean>("stop_native_screen_stream");
  } catch (err) {
    reportBridgeError("tauri_stop_native_screen_stream", err);
    return false;
  }
}

export async function updateNativeStreamConfig(
  bitrateKbps?: number,
  fps?: number,
  width?: number,
  height?: number
): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    return await invoke<boolean>("update_native_stream_config", {
      bitrateKbps: bitrateKbps ?? null,
      fps: fps ?? null,
      width: width ?? null,
      height: height ?? null,
    });
  } catch {
    return false;
  }
}

export async function updateNativeStreamNetworkFeedback(
  feedback: NativeNetworkFeedback
): Promise<number> {
  if (!isTauriRuntime()) return 0;
  try {
    return await invoke<number>("update_native_stream_network_feedback", {
      feedback,
    });
  } catch {
    return 0;
  }
}

export async function forceNativeStreamKeyframe(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    return await invoke<boolean>("force_native_stream_keyframe");
  } catch {
    return false;
  }
}

export async function listAvailableVideoEncoders(): Promise<VideoEncoderInfo[]> {
  if (!isTauriRuntime()) return [];
  try {
    return await invoke<VideoEncoderInfo[]>("list_available_video_encoders");
  } catch {
    return [];
  }
}
