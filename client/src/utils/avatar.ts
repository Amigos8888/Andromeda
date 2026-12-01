/**
 * Клиентская обработка, квадратная обрезка 256×256, сжатие (WebP/JPEG ~60–80 КБ)
 * и загрузка аватара на бесплатный медиа-хостинг Nostr (nostr.build / void.cat)
 * с автоматическим fallback на сжатый data-URL.
 */

const AVATAR_SIZE = 256;
const TARGET_MAX_BYTES = 75_000;
const FALLBACK_DATA_URL_SIZE = 128;
const FALLBACK_DATA_URL_MAX_BYTES = 26_000;
const UPLOAD_TIMEOUT_MS = 8_000;

export interface ProcessedAvatar {
  blob: Blob;
  dataUrl: string;
  compactDataUrl: string;
  mimeType: string;
  sizeBytes: number;
}

function loadImageElement(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error("Не удалось прочитать изображение"));
    };
    img.src = objectUrl;
  });
}

function drawCenterCroppedSquare(
  img: HTMLImageElement,
  size: number
): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Canvas 2D недоступен");
  }

  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  const side = Math.min(srcW, srcH);
  const sx = Math.max(0, Math.floor((srcW - side) / 2));
  const sy = Math.max(0, Math.floor((srcH - side) / 2));

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.clearRect(0, 0, size, size);
  ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
  return canvas;
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("Не удалось закодировать аватар"));
    reader.readAsDataURL(blob);
  });
}

async function compressCanvasUnderLimit(
  canvas: HTMLCanvasElement,
  maxBytes: number
): Promise<{ blob: Blob; mimeType: string }> {
  const mimeCandidates = ["image/webp", "image/jpeg"];
  const qualities = [0.85, 0.74, 0.62, 0.5, 0.38];

  let bestBlob: Blob | null = null;
  let bestMime = "image/jpeg";

  for (const mime of mimeCandidates) {
    for (const q of qualities) {
      const blob = await canvasToBlob(canvas, mime, q);
      if (!blob) continue;
      // Некоторые среды возвращают image/png если webp не поддержан — проверяем реальный тип
      if (mime === "image/webp" && blob.type !== "image/webp") {
        break;
      }
      if (!bestBlob || blob.size < bestBlob.size) {
        bestBlob = blob;
        bestMime = blob.type || mime;
      }
      if (blob.size <= maxBytes) {
        return { blob, mimeType: blob.type || mime };
      }
    }
  }

  if (!bestBlob) {
    throw new Error("Не удалось сжать изображение");
  }
  return { blob: bestBlob, mimeType: bestMime };
}

export async function processAvatarFile(file: File): Promise<ProcessedAvatar> {
  if (!file.type.startsWith("image/")) {
    throw new Error("Выберите файл изображения (PNG, JPG, WEBP или GIF)");
  }

  const img = await loadImageElement(file);

  // Основная квадратная версия 256×256 до ~75 КБ (для хостинга nostr.build / void.cat)
  const mainCanvas = drawCenterCroppedSquare(img, AVATAR_SIZE);
  const { blob, mimeType } = await compressCanvasUnderLimit(
    mainCanvas,
    TARGET_MAX_BYTES
  );
  const dataUrl = await blobToDataUrl(blob);

  // Компактная fallback-версия (128×128 <= 26 КБ) для безопасной передачи в Nostr-событиях без хостинга
  let compactDataUrl = dataUrl;
  if (blob.size > FALLBACK_DATA_URL_MAX_BYTES) {
    const compactCanvas = drawCenterCroppedSquare(img, FALLBACK_DATA_URL_SIZE);
    const compact = await compressCanvasUnderLimit(
      compactCanvas,
      FALLBACK_DATA_URL_MAX_BYTES
    );
    compactDataUrl = await blobToDataUrl(compact.blob);
  }

  return {
    blob,
    dataUrl,
    compactDataUrl,
    mimeType,
    sizeBytes: blob.size,
  };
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

async function tryUploadNostrBuild(
  blob: Blob,
  mimeType: string
): Promise<string | null> {
  try {
    const ext = mimeType === "image/webp" ? "webp" : "jpg";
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
    const json = (await res.json()) as {
      status?: string;
      data?: Array<{ url?: string }> | { url?: string };
    };
    const url = Array.isArray(json.data) ? json.data[0]?.url : json.data?.url;
    if (typeof url === "string" && /^https?:\/\//i.test(url)) {
      return url;
    }
    return null;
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

export function isValidAvatarUrl(url?: string): url is string {
  if (!url || typeof url !== "string") return false;
  const trimmed = url.trim();
  return (
    /^https?:\/\//i.test(trimmed) || /^data:image\/(webp|jpeg|jpg|png|gif);base64,/i.test(trimmed)
  );
}

/**
 * Загружает сжатый 256×256 аватар на nostr.build -> void.cat; при недоступности
 * медиа-хостингов возвращает компактный data-URL, чтобы аватар всё равно работал.
 */
export async function uploadAvatarWithFallback(
  processed: ProcessedAvatar
): Promise<{ url: string; hosted: boolean }> {
  const nostrBuildUrl = await tryUploadNostrBuild(
    processed.blob,
    processed.mimeType
  );
  if (nostrBuildUrl) {
    return { url: nostrBuildUrl, hosted: true };
  }

  const voidCatUrl = await tryUploadVoidCat(processed.blob, processed.mimeType);
  if (voidCatUrl) {
    return { url: voidCatUrl, hosted: true };
  }

  return { url: processed.compactDataUrl, hosted: false };
}
