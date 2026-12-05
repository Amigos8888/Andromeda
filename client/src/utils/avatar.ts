import {
  uploadAvatarToMediaChain,
  type AvatarUploadResult,
} from "../features/profile/avatarUploader";

/**
 * Обработка пользовательских аватаров (живые GIF / анимированный WebP и фото PNG/JPG/WebP):
 * - Живые GIF и анимированный WebP (до 3 МБ) НЕ проходят через <canvas>, чтобы сохранить все кадры анимации,
 *   и загружаются через цепочку Blossom / NIP-96 / Nostr с fallback data-URL до 250 КБ.
 * - Статичные фото (PNG / JPG / статичный WebP) обрезаются в квадрат 256×256 px и сжимаются до ~70 КБ.
 */

const AVATAR_SIZE = 256;
const TARGET_MAX_BYTES = 70_000;
const FALLBACK_DATA_URL_SIZE = 128;
const FALLBACK_DATA_URL_MAX_BYTES = 26_000;
export const MAX_AVATAR_FILE_BYTES = 3 * 1024 * 1024; // 3 МБ
const ANIMATED_DATA_URL_MAX_BYTES = 250 * 1024; // 250 КБ

export interface ProcessedAvatar {
  blob: Blob;
  dataUrl: string | null;
  compactDataUrl: string | null;
  mimeType: string;
  sizeBytes: number;
  isAnimated: boolean;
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

export function blobToDataUrl(blob: Blob): Promise<string> {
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

// INVARIANT: Disallow cleartext http:// avatar URLs (Audit 10.6); only https:// or safe raster data: URLs.
export function isValidAvatarUrl(url?: string): url is string {
  if (!url || typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 400_000) return false;
  if (/^data:image\/(webp|jpeg|jpg|png|gif);base64,/i.test(trimmed)) {
    return true;
  }
  if (/^https:\/\//i.test(trimmed)) {
    if (/[\s"'<>\\`\x00-\x1f\x7f]/.test(trimmed)) return false;
    try {
      const parsed = new URL(trimmed);
      return parsed.protocol === "https:" && parsed.hostname.length > 0;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Загружает аватар через резервную цепочку Blossom / NIP-96 / Nostr
 * (blossom.primal.net -> nostr.build NIP-96 -> cdn.satellite.earth -> резервы).
 */
export async function uploadAvatarWithFallback(
  processed: ProcessedAvatar,
  secretKeyHex?: string
): Promise<AvatarUploadResult> {
  return uploadAvatarToMediaChain(
    {
      blob: processed.blob,
      mimeType: processed.mimeType,
      compactDataUrl: processed.compactDataUrl,
      isAnimated: processed.isAnimated,
    },
    secretKeyHex
  );
}
