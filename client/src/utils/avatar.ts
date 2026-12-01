/**
 * Обработка пользовательских аватаров (живые GIF / анимированный WebP и фото PNG/JPG/WebP):
 * - Живые GIF и анимированный WebP (до 3 МБ) НЕ проходят через <canvas>, чтобы сохранить все кадры анимации,
 *   и загружаются напрямую на медиа-хостинг Nostr (nostr.build / void.cat) с fallback data-URL до 250 КБ.
 * - Статичные фото (PNG / JPG / статичный WebP) обрезаются в квадрат 256×256 px и сжимаются до ~70 КБ.
 */

const AVATAR_SIZE = 256;
const TARGET_MAX_BYTES = 70_000;
const FALLBACK_DATA_URL_SIZE = 128;
const FALLBACK_DATA_URL_MAX_BYTES = 26_000;
export const MAX_AVATAR_FILE_BYTES = 3 * 1024 * 1024; // 3 МБ
const ANIMATED_DATA_URL_MAX_BYTES = 250 * 1024; // 250 КБ
const UPLOAD_TIMEOUT_MS = 15_000;

export interface ProcessedAvatar {
  blob: Blob;
  dataUrl: string | null;
  compactDataUrl: string | null;
  mimeType: string;
  sizeBytes: number;
  isAnimated: boolean;
}

function getExtensionFromMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("gif")) return "gif";
  if (lower.includes("webp")) return "webp";
  if (lower.includes("png")) return "png";
  return "jpg";
}

function inferAvatarMimeType(file: File): string {
  if (file.type && file.type.startsWith("image/")) {
    return file.type.toLowerCase();
  }
  const name = file.name.toLowerCase();
  if (name.endsWith(".gif")) return "image/gif";
  if (name.endsWith(".webp")) return "image/webp";
  if (name.endsWith(".png")) return "image/png";
  if (name.endsWith(".jpg") || name.endsWith(".jpeg")) return "image/jpeg";
  return "";
}

/**
 * Проверяет бинарный заголовок RIFF/WebP на наличие флага анимации (VP8X bit 0x02) или чанка ANIM.
 */
async function isAnimatedWebp(file: File): Promise<boolean> {
  try {
    const sliceLen = Math.min(file.size, 65_536);
    const buffer = await file.slice(0, sliceLen).arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (bytes.length < 21) return false;
    // Проверяем сигнатуру "RIFF....WEBP"
    const isRiff =
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46;
    const isWebp =
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50;
    if (!isRiff || !isWebp) return false;

    // Чанк VP8X на смещении 12: байт флагов на смещении 20, бит 1 (0x02) = Animation
    const isVp8x =
      bytes[12] === 0x56 &&
      bytes[13] === 0x50 &&
      bytes[14] === 0x38 &&
      bytes[15] === 0x58;
    if (isVp8x && (bytes[20] & 0x02) !== 0) {
      return true;
    }

    // Резервный поиск чанка "ANIM"
    for (let i = 12; i < bytes.length - 4; i += 1) {
      if (
        bytes[i] === 0x41 &&
        bytes[i + 1] === 0x4e &&
        bytes[i + 2] === 0x49 &&
        bytes[i + 3] === 0x4d
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function isAnimatedAvatarUrl(url?: string): boolean {
  if (!url) return false;
  const lower = url.toLowerCase();
  return (
    lower.startsWith("data:image/gif") ||
    /\.gif(\?|#|$)/i.test(lower)
  );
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
  const resolvedMime = inferAvatarMimeType(file);
  if (
    !resolvedMime ||
    !["image/gif", "image/webp", "image/png", "image/jpeg", "image/jpg"].includes(
      resolvedMime
    )
  ) {
    throw new Error("Поддерживаются только файлы GIF, WEBP, PNG или JPG");
  }

  if (file.size > MAX_AVATAR_FILE_BYTES) {
    throw new Error("Максимальный размер файла аватара — 3 МБ");
  }

  const isGif = resolvedMime === "image/gif";
  const isAnimWebp =
    resolvedMime === "image/webp" ? await isAnimatedWebp(file) : false;

  // Живые GIF / анимированный WebP НЕ пропускаем через <canvas>, чтобы полностью сохранить анимацию
  if (isGif || isAnimWebp) {
    const fullDataUrl = await blobToDataUrl(file);
    const compactDataUrl =
      file.size <= ANIMATED_DATA_URL_MAX_BYTES ? fullDataUrl : null;
    return {
      blob: file,
      dataUrl: fullDataUrl,
      compactDataUrl,
      mimeType: isGif ? "image/gif" : "image/webp",
      sizeBytes: file.size,
      isAnimated: true,
    };
  }

  const img = await loadImageElement(file);

  // Статичное фото: квадратная обрезка 256×256 px и сжатие в WebP/JPEG до ~70 КБ
  const mainCanvas = drawCenterCroppedSquare(img, AVATAR_SIZE);
  const { blob, mimeType } = await compressCanvasUnderLimit(
    mainCanvas,
    TARGET_MAX_BYTES
  );
  const dataUrl = await blobToDataUrl(blob);

  // Компактная fallback-версия (128×128 <= 26 КБ) для безопасной передачи без хостинга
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
    isAnimated: false,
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
 * Загружает аватар (оригинальный GIF/анимированный WebP или сжатый 256×256 WebP/JPEG)
 * на nostr.build -> void.cat; при недоступности хостингов использует fallback data-URL
 * (для анимированных файлов — до 250 КБ).
 */
export async function uploadAvatarWithFallback(
  processed: ProcessedAvatar
): Promise<{ url: string; hosted: boolean; isAnimated: boolean }> {
  const nostrBuildUrl = await tryUploadNostrBuild(
    processed.blob,
    processed.mimeType
  );
  if (nostrBuildUrl) {
    return {
      url: nostrBuildUrl,
      hosted: true,
      isAnimated: processed.isAnimated,
    };
  }

  const voidCatUrl = await tryUploadVoidCat(processed.blob, processed.mimeType);
  if (voidCatUrl) {
    return {
      url: voidCatUrl,
      hosted: true,
      isAnimated: processed.isAnimated,
    };
  }

  if (processed.compactDataUrl) {
    return {
      url: processed.compactDataUrl,
      hosted: false,
      isAnimated: processed.isAnimated,
    };
  }

  throw new Error(
    "Медиа-хостинг Nostr временно недоступен, а размер GIF превышает 250 КБ для локального fallback. Выберите GIF до 250 КБ или повторите попытку чуть позже."
  );
}
