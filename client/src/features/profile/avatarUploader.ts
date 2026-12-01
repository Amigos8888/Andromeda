import { sha256 } from "@noble/hashes/sha2.js";
import { finalizeEvent } from "nostr-tools/pure";
import { bytesToHex, hexToBytes } from "nostr-tools/utils";

const UPLOAD_TIMEOUT_MS = 15_000;
const DIRECT_URL_CACHE_TIMEOUT_MS = 10_000;
const MAX_CACHED_DIRECT_BYTES = 3 * 1024 * 1024; // 3 МБ

const BLOSSOM_AUTH_KIND = 24242; // BUD-11 / BUD-02 Blossom HTTP Auth
const NIP98_AUTH_KIND = 27235; // NIP-98 HTTP Auth для NIP-96

export interface AvatarUploadInput {
  blob: Blob;
  mimeType: string;
  compactDataUrl: string | null;
  isAnimated: boolean;
}

export interface AvatarUploadResult {
  url: string;
  hosted: boolean;
  provider: string;
  isAnimated: boolean;
}

export interface DirectAvatarValidationResult {
  url: string;
  dataUrl: string | null;
  mimeType: string | null;
}

function toBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary);
}

function getExtensionFromMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("gif")) return "gif";
  if (lower.includes("webp")) return "webp";
  if (lower.includes("png")) return "png";
  return "jpg";
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () =>
      reject(new Error("Не удалось закодировать изображение для локального кэша"));
    reader.readAsDataURL(blob);
  });
}

async function computeBlobSha256Hex(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  return bytesToHex(sha256(new Uint8Array(buf)));
}

function buildBlossomAuthHeader(
  secretKeyHex: string | undefined,
  fileSha256Hex: string
): string | null {
  if (!secretKeyHex || secretKeyHex.length !== 64) return null;
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const event = finalizeEvent(
      {
        kind: BLOSSOM_AUTH_KIND,
        created_at: nowSec,
        tags: [
          ["t", "upload"],
          ["x", fileSha256Hex],
          ["expiration", String(nowSec + 300)],
        ],
        content: "Upload avatar for Andromeda",
      },
      hexToBytes(secretKeyHex)
    );
    return `Nostr ${toBase64Utf8(JSON.stringify(event))}`;
  } catch {
    return null;
  }
}

function buildNip98AuthHeader(
  secretKeyHex: string | undefined,
  url: string,
  method: "POST" | "PUT",
  payloadSha256Hex?: string
): string | null {
  if (!secretKeyHex || secretKeyHex.length !== 64) return null;
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const tags: string[][] = [
      ["u", url],
      ["method", method],
    ];
    if (payloadSha256Hex) {
      tags.push(["payload", payloadSha256Hex]);
    }
    const event = finalizeEvent(
      {
        kind: NIP98_AUTH_KIND,
        created_at: nowSec,
        tags,
        content: "",
      },
      hexToBytes(secretKeyHex)
    );
    return `Nostr ${toBase64Utf8(JSON.stringify(event))}`;
  } catch {
    return null;
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = UPLOAD_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

function extractHttpsUrlFromResponse(json: unknown): string | null {
  if (!json || typeof json !== "object") return null;
  const obj = json as Record<string, unknown>;

  // 1. Blossom / прямой формат { url: "https://..." }
  if (typeof obj.url === "string" && /^https?:\/\//i.test(obj.url)) {
    return obj.url.trim();
  }

  // 2. NIP-96 формат { nip94_event: { tags: [["url", "https://..."], ...] } }
  const nip94 = obj.nip94_event as { tags?: unknown } | undefined;
  if (nip94 && Array.isArray(nip94.tags)) {
    for (const tag of nip94.tags) {
      if (
        Array.isArray(tag) &&
        tag[0] === "url" &&
        typeof tag[1] === "string" &&
        /^https?:\/\//i.test(tag[1])
      ) {
        return tag[1].trim();
      }
    }
  }

  // 3. nostr.build v2 формат { data: [{ url }] | { url } }
  const data = obj.data;
  if (Array.isArray(data)) {
    const first = data[0] as { url?: unknown } | undefined;
    if (typeof first?.url === "string" && /^https?:\/\//i.test(first.url)) {
      return first.url.trim();
    }
  } else if (data && typeof data === "object") {
    const u = (data as { url?: unknown }).url;
    if (typeof u === "string" && /^https?:\/\//i.test(u)) {
      return u.trim();
    }
  }

  return null;
}

/**
 * 1. Blossom (Primal): PUT https://blossom.primal.net/upload с подписью kind: 24242.
 */
async function tryUploadBlossomServer(
  endpointUrl: string,
  blob: Blob,
  mimeType: string,
  fileSha256Hex: string,
  secretKeyHex?: string
): Promise<string | null> {
  try {
    const headers: Record<string, string> = {
      "Content-Type": mimeType || "application/octet-stream",
    };
    const authHeader = buildBlossomAuthHeader(secretKeyHex, fileSha256Hex);
    if (authHeader) {
      headers.Authorization = authHeader;
    }

    const res = await fetchWithTimeout(endpointUrl, {
      method: "PUT",
      headers,
      body: blob,
    });
    if (!res.ok) return null;
    const json: unknown = await res.json();
    return extractHttpsUrlFromResponse(json);
  } catch {
    return null;
  }
}

/**
 * 2. Nostr.build NIP-96: POST https://nostr.build/api/v2/nip96/upload с NIP-98 (kind: 27235).
 */
async function tryUploadNostrBuildNip96(
  blob: Blob,
  mimeType: string,
  secretKeyHex?: string
): Promise<string | null> {
  const endpointUrl = "https://nostr.build/api/v2/nip96/upload";
  try {
    const ext = getExtensionFromMime(mimeType);
    const form = new FormData();
    form.append("file", blob, `avatar.${ext}`);
    form.append("content_type", mimeType);

    const headers: Record<string, string> = {};
    const authHeader = buildNip98AuthHeader(secretKeyHex, endpointUrl, "POST");
    if (authHeader) {
      headers.Authorization = authHeader;
    }

    const res = await fetchWithTimeout(endpointUrl, {
      method: "POST",
      headers,
      body: form,
    });
    if (!res.ok) return null;
    const json: unknown = await res.json();
    return extractHttpsUrlFromResponse(json);
  } catch {
    return null;
  }
}

/**
 * 3. Satellite Earth CDN (https://cdn.satellite.earth):
 *    пробует Blossom (/upload) и NIP-98 media endpoint (/media).
 */
async function tryUploadSatelliteEarth(
  blob: Blob,
  mimeType: string,
  fileSha256Hex: string,
  secretKeyHex?: string
): Promise<string | null> {
  const blossomUrl = await tryUploadBlossomServer(
    "https://cdn.satellite.earth/upload",
    blob,
    mimeType,
    fileSha256Hex,
    secretKeyHex
  );
  if (blossomUrl) return blossomUrl;

  const mediaEndpoint = "https://cdn.satellite.earth/media";
  try {
    const headers: Record<string, string> = {
      "Content-Type": mimeType || "application/octet-stream",
    };
    const authHeader = buildNip98AuthHeader(
      secretKeyHex,
      mediaEndpoint,
      "PUT",
      fileSha256Hex
    );
    if (authHeader) {
      headers.Authorization = authHeader;
    }
    const res = await fetchWithTimeout(mediaEndpoint, {
      method: "PUT",
      headers,
      body: blob,
    });
    if (!res.ok) return null;
    const json: unknown = await res.json();
    return extractHttpsUrlFromResponse(json);
  } catch {
    return null;
  }
}

/**
 * Дополнительные резервные узлы (nostr.build legacy + void.cat).
 */
async function tryUploadLegacyNostrBuild(
  blob: Blob,
  mimeType: string
): Promise<string | null> {
  try {
    const ext = getExtensionFromMime(mimeType);
    const form = new FormData();
    form.append("file", blob, `avatar.${ext}`);
    const res = await fetchWithTimeout(
      "https://nostr.build/api/v2/upload/files",
      {
        method: "POST",
        body: form,
      }
    );
    if (!res.ok) return null;
    const json: unknown = await res.json();
    return extractHttpsUrlFromResponse(json);
  } catch {
    return null;
  }
}

async function tryUploadVoidCat(
  blob: Blob,
  mimeType: string
): Promise<string | null> {
  try {
    const res = await fetchWithTimeout("https://void.cat/upload", {
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        "V-Content-Type": mimeType,
      },
      body: blob,
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      ok?: boolean;
      file?: { id?: string };
    };
    if (json.ok && json.file?.id) {
      return `https://void.cat/d/${json.file.id}`;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Автоматический перебор цепочки медиа-серверов Nostr / Blossom:
 * 1) https://blossom.primal.net/upload (BUD-02 / kind: 24242)
 * 2) https://nostr.build/api/v2/nip96/upload (NIP-96 / kind: 27235)
 * 3) https://cdn.satellite.earth (Blossom / NIP-98)
 * 4) Резервные nostr.build legacy -> void.cat -> локальный compact data-URL
 */
export async function uploadAvatarToMediaChain(
  input: AvatarUploadInput,
  secretKeyHex?: string
): Promise<AvatarUploadResult> {
  const fileSha256Hex = await computeBlobSha256Hex(input.blob);

  const primalUrl = await tryUploadBlossomServer(
    "https://blossom.primal.net/upload",
    input.blob,
    input.mimeType,
    fileSha256Hex,
    secretKeyHex
  );
  if (primalUrl) {
    return {
      url: primalUrl,
      hosted: true,
      provider: "blossom.primal.net",
      isAnimated: input.isAnimated,
    };
  }

  const nip96Url = await tryUploadNostrBuildNip96(
    input.blob,
    input.mimeType,
    secretKeyHex
  );
  if (nip96Url) {
    return {
      url: nip96Url,
      hosted: true,
      provider: "nostr.build",
      isAnimated: input.isAnimated,
    };
  }

  const satelliteUrl = await tryUploadSatelliteEarth(
    input.blob,
    input.mimeType,
    fileSha256Hex,
    secretKeyHex
  );
  if (satelliteUrl) {
    return {
      url: satelliteUrl,
      hosted: true,
      provider: "cdn.satellite.earth",
      isAnimated: input.isAnimated,
    };
  }

  const legacyUrl = await tryUploadLegacyNostrBuild(input.blob, input.mimeType);
  if (legacyUrl) {
    return {
      url: legacyUrl,
      hosted: true,
      provider: "nostr.build",
      isAnimated: input.isAnimated,
    };
  }

  const voidCatUrl = await tryUploadVoidCat(input.blob, input.mimeType);
  if (voidCatUrl) {
    return {
      url: voidCatUrl,
      hosted: true,
      provider: "void.cat",
      isAnimated: input.isAnimated,
    };
  }

  if (input.compactDataUrl) {
    return {
      url: input.compactDataUrl,
      hosted: false,
      provider: "local",
      isAnimated: input.isAnimated,
    };
  }

  throw new Error(
    "Все медиа-хостинги (Blossom / Nostr.build / Satellite) временно недоступны, а размер GIF больше 250 КБ. Выберите файл меньше 250 КБ или вставьте прямую ссылку https://...gif в поле ниже."
  );
}

/**
 * Пытается скачать байты изображения по https:// ссылке для мгновенного локального кэша
 * в app_config_dir() (при CORS-ограничении сервера безопасно возвращает null, не блокируя ссылку).
 */
export async function fetchImageForLocalCache(
  url: string
): Promise<{ dataUrl: string; mimeType: string } | null> {
  try {
    const res = await fetchWithTimeout(
      url,
      { method: "GET", mode: "cors" },
      DIRECT_URL_CACHE_TIMEOUT_MS
    );
    if (!res.ok) return null;
    const blob = await res.blob();
    if (blob.size === 0 || blob.size > MAX_CACHED_DIRECT_BYTES) {
      return null;
    }
    const rawType = (blob.type || "").toLowerCase();
    const mimeType = rawType.startsWith("image/")
      ? rawType
      : /\.gif(\?|#|$)/i.test(url)
        ? "image/gif"
        : /\.webp(\?|#|$)/i.test(url)
          ? "image/webp"
          : /\.png(\?|#|$)/i.test(url)
            ? "image/png"
            : "image/jpeg";
    const typedBlob =
      blob.type === mimeType ? blob : new Blob([blob], { type: mimeType });
    const dataUrl = await blobToDataUrl(typedBlob);
    return { dataUrl, mimeType };
  } catch {
    return null;
  }
}

export async function validateAndCacheDirectAvatarUrl(
  rawInput: string
): Promise<DirectAvatarValidationResult> {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("Вставьте прямую ссылку https:// на GIF или фото");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Некорректный формат ссылки (ожидается https://...)");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Ссылка должна начинаться с https://");
  }

  const normalizedUrl = parsed.toString();
  const cached = await fetchImageForLocalCache(normalizedUrl);
  return {
    url: normalizedUrl,
    dataUrl: cached?.dataUrl ?? null,
    mimeType: cached?.mimeType ?? null,
  };
}
