import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { CaptureSourcesResponse, ProcessMemoryInfo } from "../types/app";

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

export interface TrayActionEvent {
  action: "toggle_mute" | "toggle_deafen";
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

export async function getProcessMemoryMb(): Promise<ProcessMemoryInfo> {
  if (!isTauriRuntime()) {
    return { workingSetMb: 0, peakWorkingSetMb: 0 };
  }
  return invoke<ProcessMemoryInfo>("get_process_memory_mb");
}

export async function optimizeMemory(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return invoke<boolean>("optimize_memory");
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

export async function onTrayAction(
  handler: (payload: TrayActionEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<TrayActionEvent>("tray-action", (event) =>
    handler(event.payload)
  );
}
