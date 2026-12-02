/**
 * Модуль синхронизации одновременных сессий одного аккаунта Nostr (ПК + телефон)
 * и защиты от конфликтов WebRTC-сигналинга:
 * - Уникальный эфемерный идентификатор текущего устройства (DEVICE_ID)
 * - Подавление эхо-сигналов от собственного pubkey / устройства
 * - Синхронизация ответа/отклонения вызова между устройствами одного npub
 */

export type SelfDeviceSyncAction =
  | "call_started"
  | "call_answered"
  | "call_declined"
  | "call_ended";

export interface SelfDeviceSyncPayload {
  kind: "self_device_sync";
  deviceId: string;
  action: SelfDeviceSyncAction;
  roomId: string;
  ts: number;
}

const CLAIMED_ROOM_TTL_MS = 65_000;
const DEVICE_ID_STORAGE_KEY = "sparta:deviceId:v1";

function generateDeviceId(): string {
  try {
    if (typeof localStorage !== "undefined") {
      const existing = localStorage.getItem(DEVICE_ID_STORAGE_KEY)?.trim();
      if (existing && existing.length >= 8) {
        return existing;
      }
    }
  } catch {
    // Игнорируем ошибку доступа к localStorage
  }

  let created: string;
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      created = crypto.randomUUID();
    } else {
      created = `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    }
  } catch {
    created = `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(DEVICE_ID_STORAGE_KEY, created);
    }
  } catch {
    // Игнорируем
  }
  return created;
}

/** Стабильный уникальный идентификатор устройства Andromeda (ПК или смартфон). */
export const CURRENT_DEVICE_ID: string = generateDeviceId();

/**
 * Хранит комнаты, которые уже были приняты или отклонены на другом устройстве
 * того же аккаунта npub, чтобы запоздавшие копии call_incoming с медленных
 * релеев Nostr не вызывали повторный звонок на втором устройстве.
 */
class MultiDeviceCallGuard {
  private handledRooms = new Map<string, { action: SelfDeviceSyncAction; at: number }>();
  private otherDeviceActiveRoomId: string | null = null;

  public recordRemoteDeviceAction(action: SelfDeviceSyncAction, roomId: string): void {
    const now = Date.now();
    this.prune(now);

    if (action === "call_answered" || action === "call_started" || action === "call_declined") {
      this.handledRooms.set(roomId, { action, at: now });
    }

    if (action === "call_started" || action === "call_answered") {
      this.otherDeviceActiveRoomId = roomId;
    } else if (action === "call_ended" && this.otherDeviceActiveRoomId === roomId) {
      this.otherDeviceActiveRoomId = null;
    }
  }

  public isRoomHandledByOtherDevice(roomId: string): boolean {
    const now = Date.now();
    this.prune(now);
    const entry = this.handledRooms.get(roomId);
    if (!entry) return false;
    return (
      entry.action === "call_answered" ||
      entry.action === "call_declined" ||
      entry.action === "call_started"
    );
  }

  public getOtherDeviceActiveRoomId(): string | null {
    return this.otherDeviceActiveRoomId;
  }

  public clear(): void {
    this.handledRooms.clear();
    this.otherDeviceActiveRoomId = null;
  }

  private prune(now: number): void {
    for (const [roomId, entry] of Array.from(this.handledRooms.entries())) {
      if (now - entry.at > CLAIMED_ROOM_TTL_MS) {
        this.handledRooms.delete(roomId);
      }
    }
  }
}

export const multiDeviceCallGuard = new MultiDeviceCallGuard();
