/**
 * Единый модуль форматирования длительностей, времени и разделителей дат (Audit 8.3, 12.5).
 */

/**
 * Форматирует длительность звонка с момента `startedAt` до `now` в `MM:SS` или `HH:MM:SS`.
 */
export function formatCallDuration(
  startedAt: number | null,
  now: number
): string {
  if (!startedAt) return "00:00";
  const totalSec = Math.max(0, Math.floor((now - startedAt) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return hrs > 0
    ? `${String(hrs).padStart(2, "0")}:${mm}:${ss}`
    : `${mm}:${ss}`;
}

/**
 * Форматирует длительность завершённого звонка в секундах (`MM:SS` или `H:MM:SS`).
 */
export function formatCallDurationShort(durationSec: number): string {
  const safe = Math.max(0, Math.round(durationSec));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/**
 * Форматирует обратный отсчёт 3-минутного таймера одиночества в `M:SS`.
 */
export function formatSoloCountdown(
  soloTimerEndsAt: number | null,
  nowMs: number
): string | null {
  if (soloTimerEndsAt === null) return null;
  const remainingSec = Math.max(0, Math.ceil((soloTimerEndsAt - nowMs) / 1000));
  const m = Math.floor(remainingSec / 60);
  const s = remainingSec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/**
 * Форматирует метку времени в локальный формат `HH:MM`.
 */
export function formatTimeShort(ts: number): string {
  const date = new Date(ts);
  return date.toLocaleTimeString("ru-RU", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Возвращает ключ календарного дня `YYYY-M-D` в локальной таймзоне.
 */
export function getLocalCalendarDayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/**
 * Форматирует разделитель даты для ленты чата: «Сегодня», «Вчера», «4 декабря» или «4 декабря 2025».
 */
export function formatChatDateSeparator(ts: number, nowMs = Date.now()): string {
  const target = new Date(ts);
  const now = new Date(nowMs);
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate()
  ).getTime();
  const startOfTarget = new Date(
    target.getFullYear(),
    target.getMonth(),
    target.getDate()
  ).getTime();
  const diffDays = Math.round((startOfToday - startOfTarget) / 86_400_000);

  if (diffDays === 0) return "Сегодня";
  if (diffDays === 1) return "Вчера";

  if (target.getFullYear() === now.getFullYear()) {
    return target.toLocaleDateString("ru-RU", {
      day: "numeric",
      month: "long",
    });
  }
  return target.toLocaleDateString("ru-RU", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}
