import { useEffect, useState } from "react";

const MOBILE_MEDIA_QUERY = "(max-width: 767px)";

/**
 * Определяет, запущено ли приложение в Android WebView / на устройстве Android.
 * Используется для скрытия чисто десктопных функций (оверлей, стрим экрана ПК,
 * Win32 Push-to-Talk, десктопный автообновлятор, управление окнами).
 */
export function isAndroidPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /android/i.test(navigator.userAgent);
}

/**
 * Возвращает true на узких экранах (< 768px — мобильная вёрстка).
 * На экранах >= 768px (десктоп) всегда возвращает false, гарантируя
 * 100% неизменность десктопного дизайна и расположения кнопок.
 */
export function isMobileViewportNow(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(MOBILE_MEDIA_QUERY).matches;
}

export function useIsMobileViewport(): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() => isMobileViewportNow());

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mql = window.matchMedia(MOBILE_MEDIA_QUERY);
    const onChange = (event: MediaQueryListEvent) => {
      setIsMobile(event.matches);
    };
    setIsMobile(mql.matches);
    mql.addEventListener("change", onChange);
    return () => {
      mql.removeEventListener("change", onChange);
    };
  }, []);

  return isMobile;
}

/**
 * Единый флаг скрытия чисто десктопных функций:
 * - true на Android (любой ориентации) И в мобильном режиме (< 768px)
 * - false на ПК при ширине экрана >= 768px
 */
export function useHideDesktopOnlyFeatures(): boolean {
  const isMobileViewport = useIsMobileViewport();
  return isAndroidPlatform() || isMobileViewport;
}
