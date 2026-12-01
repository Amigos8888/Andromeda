import { useSyncExternalStore } from "react";

/**
 * Мгновенный локальный кэш data-URL аватара из app_config_dir() для текущего пользователя.
 * Позволяет отображать собственную GIF/фото аватарку с диска за 0 мс даже без интернета,
 * сохраняя в профиле Nostr (kind: 0) публичную https:// ссылку для всех друзей.
 */
const urlToLocalDataUrl = new Map<string, string>();
const listeners = new Set<() => void>();
let version = 0;

function emitChange(): void {
  version += 1;
  for (const listener of listeners) {
    listener();
  }
}

export function setLocalAvatarCache(
  remoteOrKeyUrl: string | undefined | null,
  dataUrl: string | undefined | null
): void {
  if (!remoteOrKeyUrl || !dataUrl) return;
  const key = remoteOrKeyUrl.trim();
  if (!key || !dataUrl.startsWith("data:image/")) return;
  if (urlToLocalDataUrl.get(key) === dataUrl) return;
  urlToLocalDataUrl.set(key, dataUrl);
  emitChange();
}

export function clearLocalAvatarCache(): void {
  if (urlToLocalDataUrl.size === 0) return;
  urlToLocalDataUrl.clear();
  emitChange();
}

export function getCachedLocalAvatar(url?: string): string | undefined {
  if (!url) return undefined;
  return urlToLocalDataUrl.get(url.trim());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): number {
  return version;
}

export function useResolvedAvatarSrc(avatarUrl?: string): string | undefined {
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  if (!avatarUrl) return undefined;
  return urlToLocalDataUrl.get(avatarUrl.trim()) ?? avatarUrl;
}
