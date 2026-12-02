export const OVERLAY_SCALE_MIN = 80;
export const OVERLAY_SCALE_MAX = 130;
export const OVERLAY_SCALE_DEFAULT = 100;
export const OVERLAY_OPACITY_MIN = 0;
export const OVERLAY_OPACITY_MAX = 100;
export const OVERLAY_REFERENCE_SCREEN_HEIGHT = 1080;
export const OVERLAY_RESOLUTION_FACTOR_MIN = 0.85;
export const OVERLAY_RESOLUTION_FACTOR_MAX = 1.75;

export function clampOverlayScalePercent(
  raw: number | undefined,
  fallback = OVERLAY_SCALE_DEFAULT
): number {
  const val = typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
  return Math.max(
    OVERLAY_SCALE_MIN,
    Math.min(OVERLAY_SCALE_MAX, Math.round(val))
  );
}

export function clampOverlayOpacity(
  raw: number | undefined,
  fallback = 75
): number {
  const val = typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
  return Math.max(
    OVERLAY_OPACITY_MIN,
    Math.min(OVERLAY_OPACITY_MAX, Math.round(val))
  );
}

/**
 * Коэффициент адаптации оверлея к разрешению активного монитора относительно 1080p:
 * clamp(screenHeight / 1080, 0.85, 1.75).
 * Логическая высота экрана (CSS px) совпадает с `monitor.size().height / monitor.scale_factor()`
 * в Rust (`overlay.rs`), исключая двойное масштабирование на HiDPI 2K/4K экранах.
 */
export function computeOverlayResolutionFactor(screenHeight?: number): number {
  const h =
    typeof screenHeight === "number" &&
    Number.isFinite(screenHeight) &&
    screenHeight > 0
      ? screenHeight
      : typeof window !== "undefined" && window.screen?.height > 0
        ? window.screen.height
        : OVERLAY_REFERENCE_SCREEN_HEIGHT;
  return Math.max(
    OVERLAY_RESOLUTION_FACTOR_MIN,
    Math.min(OVERLAY_RESOLUTION_FACTOR_MAX, h / OVERLAY_REFERENCE_SCREEN_HEIGHT)
  );
}

export interface OverlayCapsuleMetrics {
  userScalePercent: number;
  resolutionFactor: number;
  effectiveScale: number;
  avatarPx: number;
  fontPx: number;
  testBannerFontPx: number;
  gapPx: number;
  stackGapPx: number;
  padY: number;
  padLeft: number;
  padRight: number;
  borderPx: number;
  ringPx: number;
  maxWidthPx: number;
  badgePx: number;
  badgeIconPx: number;
  bgAlpha: number;
  backdropBlurPx: number;
}

export function computeOverlayCapsuleMetrics(
  scalePercent: number,
  opacity: number,
  options?: {
    screenHeight?: number;
    resolutionFactorOverride?: number;
    applyResolutionFactor?: boolean;
  }
): OverlayCapsuleMetrics {
  const userScalePercent = clampOverlayScalePercent(scalePercent);
  const resolutionFactor =
    options?.applyResolutionFactor === false
      ? 1
      : typeof options?.resolutionFactorOverride === "number" &&
          Number.isFinite(options.resolutionFactorOverride) &&
          options.resolutionFactorOverride > 0
        ? Math.max(
            OVERLAY_RESOLUTION_FACTOR_MIN,
            Math.min(
              OVERLAY_RESOLUTION_FACTOR_MAX,
              options.resolutionFactorOverride
            )
          )
        : computeOverlayResolutionFactor(options?.screenHeight);

  const effectiveScale = resolutionFactor * (userScalePercent / 100);
  const clampedOpacity = clampOverlayOpacity(opacity);
  const bgAlpha = Math.round(clampedOpacity) / 100;

  return {
    userScalePercent,
    resolutionFactor,
    effectiveScale,
    avatarPx: Math.max(24, Math.round(36 * effectiveScale)),
    fontPx: Math.max(11, Math.round(13.5 * effectiveScale)),
    testBannerFontPx: Math.max(9, Math.round(10 * effectiveScale)),
    gapPx: Math.max(6, Math.round(10 * effectiveScale)),
    stackGapPx: Math.max(5, Math.round(8 * effectiveScale)),
    padY: Math.max(4, Math.round(6 * effectiveScale)),
    padLeft: Math.max(6, Math.round(8 * effectiveScale)),
    padRight: Math.max(10, Math.round(14 * effectiveScale)),
    borderPx: Math.max(1, Math.round(effectiveScale)),
    ringPx: Math.max(2, Math.round(2 * effectiveScale)),
    maxWidthPx: Math.round(312 * effectiveScale),
    badgePx: Math.max(16, Math.round(20 * effectiveScale)),
    badgeIconPx: Math.max(10, Math.round(12 * effectiveScale)),
    bgAlpha,
    backdropBlurPx: bgAlpha > 0.05 ? Math.max(2, Math.round(bgAlpha * 10)) : 0,
  };
}
