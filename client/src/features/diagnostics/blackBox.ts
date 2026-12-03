import {
  appendDiagnosticEvent,
  getHardwareProfile,
  isTauriRuntime,
  registerTauriBridgeErrorReporter,
} from "../../services/tauriBridge";
import {
  flushAndroidNativeDiagnostics,
  getAndroidDeviceDiagnosticsSnapshot,
  readRecentAndroidNativeDiagnostics,
  type AndroidDeviceDiagnosticsSnapshot,
} from "../mobile/androidBridge";
import { isAndroidPlatform } from "../mobile/platform";

const NSEC_PATTERN = /nsec1[0-9a-z]{20,}/gi;
const SENSITIVE_KEY_PATTERN =
  /(nsec|secret|password|credential|token|privatekey|convkey|conversationkey|bootstrapkey|sharedsecret|keyhex|chattext|messagebody|plaintext|bodytext|ciphertext)/i;

const LAG_FRAME_THRESHOLD_MS = 120;
const LOW_FPS_THRESHOLD = 30;
const LAG_REPORT_COOLDOWN_MS = 5_000;
const TELEMETRY_INTERVAL_MS = 5_000;
const RTC_STATS_POLL_INTERVAL_MS = 3_000;
const STREAM_DEGRADED_COOLDOWN_MS = 5_000;
const ERROR_DEDUP_WINDOW_MS = 2_000;
const MAX_BREADCRUMBS = 12;
const MAX_RECENT_ERRORS = 50;
const AI_EXPORT_ERROR_LIMIT = 25;

export interface DiagnosticAppState {
  window: "fg" | "bg" | "tray";
  call: "idle" | "calling" | "in_call" | "streaming";
}

export interface CompactRtcSnapshot {
  iceState: string;
  candidateType: "host" | "srflx" | "relay" | "unknown";
  rttMs: number;
  packetLossPct: number;
  video?: {
    resolution: string;
    fps: number;
    bitrateKbps: number;
    framesDropped: number;
    qualityLimitationReason: "none" | "cpu" | "bandwidth" | "other";
  };
}

export interface DiagnosticTelemetrySnapshot {
  audioContextState: string;
  micTrackState: string;
  micTrackMuted: boolean;
  rnnoiseActive: boolean;
  inCall: boolean;
  screenSharing: boolean;
  peers: Array<{
    peerKey: string;
    iceState: string;
    transportType: string;
    rttMs: number;
    outboundVideo?: {
      width: number;
      height: number;
      fps: number;
      bitrateMbps: number;
      codec: string;
      hardwareMode: string;
      qualityLimitationReason: string;
    };
    inboundVideo?: {
      width: number;
      height: number;
      fps: number;
      bitrateMbps: number;
      codec: string;
      hardwareMode: string;
    };
  }>;
}

interface BreadcrumbEntry {
  ts: string;
  action: string;
}

interface DedupBucket {
  key: string;
  entry: Record<string, unknown>;
  count: number;
  timer: number | null;
}

interface TrackedPcPrevStats {
  videoBytes: number;
  videoTs: number;
  framesDropped: number;
  packetsLost: number;
  packetsTotal: number;
  lastFps: number;
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 5) return "[depth-limit]";
  if (typeof value === "string") {
    return value.replace(NSEC_PATTERN, "[REDACTED_NSEC]").slice(0, 600);
  }
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 24).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function extractShortStack(rawStack?: string): string | undefined {
  if (!rawStack) return undefined;
  const lines = rawStack
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 4);
  return lines.join(" | ").replace(NSEC_PATTERN, "[REDACTED_NSEC]").slice(0, 320);
}

function detectWebGlRenderer(): { renderer: string; vendor: string } {
  if (typeof document === "undefined") {
    return { renderer: "unknown", vendor: "unknown" };
  }
  try {
    const canvas = document.createElement("canvas");
    const gl =
      canvas.getContext("webgl2") ??
      canvas.getContext("webgl") ??
      (canvas.getContext("experimental-webgl") as WebGLRenderingContext | null);
    if (!gl) {
      return { renderer: "unavailable", vendor: "unavailable" };
    }
    const debugInfo = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = debugInfo
      ? String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) ?? "unknown")
      : String(gl.getParameter(gl.RENDERER) ?? "unknown");
    const vendor = debugInfo
      ? String(gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL) ?? "unknown")
      : String(gl.getParameter(gl.VENDOR) ?? "unknown");

    const loseExt = gl.getExtension("WEBGL_lose_context");
    loseExt?.loseContext();
    return { renderer, vendor };
  } catch {
    return { renderer: "error", vendor: "error" };
  }
}

async function estimateRefreshRateHz(): Promise<number> {
  if (
    typeof window === "undefined" ||
    typeof requestAnimationFrame !== "function"
  ) {
    return 60;
  }
  return new Promise<number>((resolve) => {
    const timestamps: number[] = [];
    let settled = false;
    const timeoutId = window.setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(60);
      }
    }, 650);

    const step = (ts: number) => {
      if (settled) return;
      timestamps.push(ts);
      if (timestamps.length >= 12) {
        settled = true;
        window.clearTimeout(timeoutId);
        const first = timestamps[2] ?? timestamps[0] ?? 0;
        const last = timestamps[timestamps.length - 1] ?? first;
        const frames = timestamps.length - 3;
        const elapsed = last - first;
        if (elapsed > 20 && frames > 0) {
          const hz = Math.round((frames * 1_000) / elapsed);
          resolve(Math.max(30, Math.min(360, hz)));
        } else {
          resolve(60);
        }
        return;
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

async function enumerateAudioDeviceSummary(): Promise<{
  inputs: string[];
  outputs: string[];
}> {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.enumerateDevices !== "function"
  ) {
    return { inputs: [], outputs: [] };
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const inputs = devices
      .filter((d) => d.kind === "audioinput")
      .map((d, idx) => d.label || `AudioInput#${idx + 1}`);
    const outputs = devices
      .filter((d) => d.kind === "audiooutput")
      .map((d, idx) => d.label || `AudioOutput#${idx + 1}`);
    return { inputs, outputs };
  } catch {
    return { inputs: [], outputs: [] };
  }
}

function normalizeCandidateType(
  raw?: string
): "host" | "srflx" | "relay" | "unknown" {
  if (raw === "host" || raw === "srflx" || raw === "relay") return raw;
  if (raw === "prflx") return "srflx";
  return "unknown";
}

function normalizeQualityReason(
  raw?: string
): "none" | "cpu" | "bandwidth" | "other" {
  if (raw === "cpu" || raw === "bandwidth" || raw === "none") return raw;
  return raw ? "other" : "none";
}

const LAST_LOGGED_VERSION_STORAGE_KEY = "sparta:diag:last_logged_version";

export function formatDiagnosticError(err: unknown): string {
  if (err instanceof Error) {
    const name = err.name && err.name !== "Error" ? `${err.name}: ` : "";
    return `${name}${err.message || "Unknown error"}`.slice(0, 320);
  }
  if (typeof err === "string") {
    return err.trim().slice(0, 320) || "Unknown error";
  }
  try {
    return JSON.stringify(err).slice(0, 320);
  } catch {
    return String(err).slice(0, 320);
  }
}

class BlackBoxDiagnostics {
  private started = false;
  private interceptorsInstalled = false;
  private rafId: number | null = null;
  private telemetryTimer: number | null = null;
  private rtcPollTimer: number | null = null;
  private lastLagReportAt = 0;
  private lastStreamDegradedAt = 0;

  private appVersion = "1.4.5";
  private osTag: "windows" | "android" = "windows";
  private hwCompact = "initializing";
  private hardwareProfileEntry: Record<string, unknown> | null = null;
  private androidDeviceSnapshot: AndroidDeviceDiagnosticsSnapshot | null = null;

  private breadcrumbs: BreadcrumbEntry[] = [];
  private recentErrors: Array<Record<string, unknown>> = [];
  private dedupBuckets = new Map<string, DedupBucket>();
  private cleanupHooks: Array<() => void> = [];

  private trackedPcs = new Set<RTCPeerConnection>();
  private prevPcStats = new WeakMap<RTCPeerConnection, TrackedPcPrevStats>();
  private latestRtcSnapshot: CompactRtcSnapshot | null = null;

  private appStateProvider: (() => DiagnosticAppState) | null = null;
  private telemetryCollector:
    | (() => Promise<DiagnosticTelemetrySnapshot | null>)
    | null = null;

  /**
   * Сравнивает текущую версию приложения с `last_logged_version` в localStorage:
   * - совпадают -> сохраняет накопленные буферы;
   * - отличаются (обновление/откат) -> очищает все буферы ошибок/breadcrumbs до записи новых событий.
   */
  private syncLocalVersionIsolation(targetVersion: string): boolean {
    const clean = targetVersion.trim();
    if (!clean) return false;
    try {
      const stored =
        typeof window !== "undefined" && window.localStorage
          ? window.localStorage.getItem(LAST_LOGGED_VERSION_STORAGE_KEY)?.trim() ?? null
          : null;

      if (stored === clean) {
        return false;
      }

      this.clearInMemoryDiagnosticBuffers();
      if (typeof window !== "undefined" && window.localStorage) {
        window.localStorage.setItem(LAST_LOGGED_VERSION_STORAGE_KEY, clean);
      }
      return true;
    } catch {
      return false;
    }
  }

  private clearInMemoryDiagnosticBuffers(): void {
    for (const bucket of this.dedupBuckets.values()) {
      if (bucket.timer !== null) {
        window.clearTimeout(bucket.timer);
      }
    }
    this.dedupBuckets.clear();
    this.recentErrors = [];
    this.breadcrumbs = [];
    this.hardwareProfileEntry = null;
    this.androidDeviceSnapshot = null;
  }

  public start(appVersion: string): void {
    try {
      if (appVersion) {
        this.appVersion = appVersion;
      }
      this.osTag = isAndroidPlatform() ? "android" : "windows";
      this.syncLocalVersionIsolation(this.appVersion);
      if (this.started) return;
      this.started = true;
      registerTauriBridgeErrorReporter((action, err, details) => {
        this.logUiActionError(action, err, details);
      });

      const onWindowError = (event: ErrorEvent) => {
        try {
          const fileShort = event.filename
            ? event.filename.split("/").pop() || event.filename
            : "";
          const loc = fileShort
            ? `${fileShort}:${event.lineno ?? 0}:${event.colno ?? 0}`
            : undefined;
          const stack =
            event.error instanceof Error
              ? extractShortStack(event.error.stack)
              : undefined;
          this.logError("WINDOW_ERROR", event.message || "Unhandled error", {
            ...(loc ? { loc } : {}),
            ...(stack ? { stack } : {}),
          });
        } catch {
          // Телеметрия никогда не роняет приложение
        }
      };

      const onUnhandledRejection = (event: PromiseRejectionEvent) => {
        try {
          const reason =
            event.reason instanceof Error
              ? `${event.reason.name}: ${event.reason.message}`
              : String(event.reason);
          const stack =
            event.reason instanceof Error
              ? extractShortStack(event.reason.stack)
              : undefined;
          this.logError("UNHANDLED_REJECTION", reason, {
            ...(stack ? { stack } : {}),
          });
        } catch {
          // Телеметрия никогда не роняет приложение
        }
      };

      const onClickBreadcrumb = (ev: MouseEvent) => {
        try {
          const target = ev.target as HTMLElement | null;
          if (!target) return;
          const btn = target.closest(
            "button, [role='button'], [role='tab'], a"
          ) as HTMLElement | null;
          if (!btn) return;
          const rawLabel =
            btn.getAttribute("title") ||
            btn.getAttribute("aria-label") ||
            btn.textContent ||
            "";
          const label = rawLabel.replace(/\s+/g, " ").trim().slice(0, 48);
          if (label) {
            this.addBreadcrumb(`ui: ${label}`);
          }
        } catch {
          // Игнорируем
        }
      };

      const onOnline = () => this.addBreadcrumb("net: online");
      const onOffline = () => this.addBreadcrumb("net: offline");

      window.addEventListener("error", onWindowError);
      window.addEventListener("unhandledrejection", onUnhandledRejection);
      document.addEventListener("click", onClickBreadcrumb, {
        capture: true,
        passive: true,
      });
      window.addEventListener("online", onOnline);
      window.addEventListener("offline", onOffline);

      this.cleanupHooks.push(
        () => window.removeEventListener("error", onWindowError),
        () =>
          window.removeEventListener("unhandledrejection", onUnhandledRejection),
        () =>
          document.removeEventListener("click", onClickBreadcrumb, {
            capture: true,
          }),
        () => window.removeEventListener("online", onOnline),
        () => window.removeEventListener("offline", onOffline)
      );

      this.installGlobalInterceptors();
      void this.emitHardwareProfile(this.appVersion);
      this.startUiLagMonitor();
    } catch {
      // Безопасная изоляция телеметрии
    }
  }

  public setAppStateProvider(
    provider: (() => DiagnosticAppState) | null
  ): void {
    this.appStateProvider = provider;
  }

  public setTelemetryCollector(
    collector: (() => Promise<DiagnosticTelemetrySnapshot | null>) | null
  ): void {
    this.telemetryCollector = collector;
  }

  public addBreadcrumb(action: string): void {
    try {
      const clean = action
        .replace(NSEC_PATTERN, "[REDACTED_NSEC]")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 96);
      if (!clean) return;
      this.breadcrumbs.push({
        ts: new Date().toISOString().slice(11, 23),
        action: clean,
      });
      if (this.breadcrumbs.length > MAX_BREADCRUMBS) {
        this.breadcrumbs.shift();
      }
    } catch {
      // Игнорируем
    }
  }

  public startCallTelemetry(): void {
    try {
      if (this.telemetryTimer !== null) return;
      this.telemetryTimer = window.setInterval(() => {
        void this.collectAndWriteTelemetry();
      }, TELEMETRY_INTERVAL_MS);
    } catch {
      // Игнорируем
    }
  }

  public clearActiveVideoTelemetry(): void {
    try {
      if (this.latestRtcSnapshot && this.latestRtcSnapshot.video) {
        const { video: _unused, ...rest } = this.latestRtcSnapshot;
        void _unused;
        this.latestRtcSnapshot = rest;
      }
      for (const pc of Array.from(this.trackedPcs)) {
        const prev = this.prevPcStats.get(pc);
        if (prev) {
          this.prevPcStats.set(pc, {
            ...prev,
            videoBytes: 0,
            videoTs: 0,
            framesDropped: 0,
            lastFps: 0,
          });
        }
      }
    } catch {
      // Игнорируем
    }
  }

  public stopCallTelemetry(): void {
    try {
      if (this.telemetryTimer !== null) {
        window.clearInterval(this.telemetryTimer);
        this.telemetryTimer = null;
      }
      if (this.trackedPcs.size === 0) {
        this.latestRtcSnapshot = null;
      }
    } catch {
      // Игнорируем
    }
  }

  public logEvent(
    type: string,
    payload: Record<string, unknown> = {},
    anomaly = false
  ): void {
    try {
      const safePayload = sanitizeValue(payload) as Record<string, unknown>;
      const appState = this.resolveAppState();
      const isErrorOrAnomaly =
        anomaly || type.includes("ERROR") || type.includes("DEGRADED");

      const entry: Record<string, unknown> = {
        type,
        ts: new Date().toISOString(),
        v: this.appVersion,
        os: this.osTag,
        hw: this.hwCompact,
        appState,
        ...(this.latestRtcSnapshot && appState.call !== "idle"
          ? { rtc: this.latestRtcSnapshot }
          : {}),
        ...(anomaly ? { ANOMALY: true } : {}),
        ...safePayload,
        ...(isErrorOrAnomaly && this.breadcrumbs.length > 0
          ? {
              breadcrumbs: this.breadcrumbs.map((b) => `${b.ts} ${b.action}`),
            }
          : {}),
      };

      if (type === "HARDWARE_PROFILE") {
        this.hardwareProfileEntry = entry;
      }

      if (isErrorOrAnomaly) {
        this.enqueueDeduplicatedError(type, safePayload, entry);
        return;
      }

      this.writeEntryNow(entry, false);
    } catch {
      // Телеметрия никогда не должна ломать основной поток
    }
  }

  public logError(
    category: string,
    message: string,
    details?: Record<string, unknown>
  ): void {
    this.logEvent(
      category,
      {
        message,
        ...(details ?? {}),
      },
      true
    );
  }

  /**
   * Записывает технический отказ чтения/записи буфера обмена (`CLIPBOARD_ERROR`).
   * Не вызывается, если буфер обмена просто пуст.
   */
  public logClipboardError(
    operation: "read" | "write" | "read_paste" | "check",
    context: string,
    error: unknown,
    details?: Record<string, unknown>
  ): void {
    const reason = formatDiagnosticError(error);
    const stack =
      error instanceof Error ? extractShortStack(error.stack) : undefined;
    this.logEvent(
      "CLIPBOARD_ERROR",
      {
        operation,
        context,
        message: reason,
        ...(stack ? { stack } : {}),
        ...(details ?? {}),
      },
      true
    );
  }

  /**
   * Записывает «тихий» или необработанный сбой пользовательского действия в UI (`UI_ACTION_ERROR`)
   * с названием действия/элемента и причиной отказа, сохраняя версионную изоляцию логов.
   */
  public logUiActionError(
    action: string,
    error: unknown,
    details?: Record<string, unknown>
  ): void {
    const reason = formatDiagnosticError(error);
    const stack =
      error instanceof Error ? extractShortStack(error.stack) : undefined;
    this.logEvent(
      "UI_ACTION_ERROR",
      {
        action,
        message: reason,
        ...(stack ? { stack } : {}),
        ...(details ?? {}),
      },
      true
    );
  }

  /**
   * Записывает расхождение статуса присутствия друга (`PRESENCE_MISMATCH`), например
   * при получении живого P2P-трафика от контакта, ошибочно помеченного как офлайн.
   */
  public logPresenceMismatch(
    reason: string,
    details?: Record<string, unknown>
  ): void {
    this.logEvent(
      "PRESENCE_MISMATCH",
      {
        reason,
        message: reason,
        ...(details ?? {}),
      },
      true
    );
  }

  /**
   * Синхронно сбрасывает буфер дедупликации WebView и нативную очередь логов Android
   * перед упаковкой архива «Чёрного ящика».
   */
  public flushPendingForExport(): void {
    try {
      this.flushAllDedupBuckets();
      if (this.osTag === "android") {
        flushAndroidNativeDiagnostics();
      }
    } catch {
      // Игнорируем
    }
  }

  /**
   * Собирает компактный отчёт текущей сессии для быстрого анализа ИИ:
   * строка HARDWARE_PROFILE (со снимком Android-устройства и разрешений) + последние
   * ошибки/аномалии WebView и нативных модулей Android.
   */
  public buildAiDiagnosticLog(): string {
    try {
      this.flushAllDedupBuckets();
      const lines: string[] = [];
      const freshAndroidSnapshot =
        this.osTag === "android"
          ? getAndroidDeviceDiagnosticsSnapshot() ?? this.androidDeviceSnapshot
          : null;
      if (freshAndroidSnapshot) {
        this.androidDeviceSnapshot = freshAndroidSnapshot;
      }

      const currentVersion = this.appVersion;
      if (
        this.hardwareProfileEntry &&
        this.hardwareProfileEntry.v === currentVersion
      ) {
        const hwOut = freshAndroidSnapshot
          ? {
              ...this.hardwareProfileEntry,
              androidDevice: freshAndroidSnapshot,
            }
          : this.hardwareProfileEntry;
        lines.push(JSON.stringify(hwOut));
      } else {
        lines.push(
          JSON.stringify({
            type: "HARDWARE_PROFILE",
            ts: new Date().toISOString(),
            v: currentVersion,
            os: this.osTag,
            hw: this.hwCompact,
            ...(freshAndroidSnapshot ? { androidDevice: freshAndroidSnapshot } : {}),
          })
        );
      }

      const tail = this.recentErrors
        .filter((item) => item.v === currentVersion)
        .slice(-AI_EXPORT_ERROR_LIMIT);
      if (tail.length === 0) {
        lines.push(
          JSON.stringify({
            type: "SESSION_SUMMARY",
            ts: new Date().toISOString(),
            v: currentVersion,
            os: this.osTag,
            hw: this.hwCompact,
            appState: this.resolveAppState(),
            errorsCount: 0,
            breadcrumbs: this.breadcrumbs.map((b) => `${b.ts} ${b.action}`),
          })
        );
      } else {
        for (const item of tail) {
          lines.push(JSON.stringify(item));
        }
      }

      if (this.osTag === "android") {
        const nativeTail = readRecentAndroidNativeDiagnostics(AI_EXPORT_ERROR_LIMIT);
        for (const rawLine of nativeTail) {
          try {
            const parsed = JSON.parse(rawLine) as { v?: unknown } | null;
            if (parsed && parsed.v === currentVersion) {
              lines.push(rawLine.replace(NSEC_PATTERN, "[REDACTED_NSEC]"));
            }
          } catch {
            // Пропускаем невалидные или чужие строки без совпадения версии
          }
        }
      }

      return lines.join("\n").replace(NSEC_PATTERN, "[REDACTED_NSEC]");
    } catch {
      return JSON.stringify({
        type: "SESSION_SUMMARY",
        v: this.appVersion,
        os: this.osTag,
        hw: this.hwCompact,
      });
    }
  }

  public dispose(): void {
    try {
      this.flushAllDedupBuckets();
      this.stopCallTelemetry();
      if (this.rtcPollTimer !== null) {
        window.clearInterval(this.rtcPollTimer);
        this.rtcPollTimer = null;
      }
      if (this.rafId !== null) {
        window.cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      for (const fn of this.cleanupHooks) {
        try {
          fn();
        } catch {
          // Игнорируем
        }
      }
      this.cleanupHooks = [];
      this.trackedPcs.clear();
      this.latestRtcSnapshot = null;
      this.started = false;
    } catch {
      // Игнорируем
    }
  }

  private resolveAppState(): DiagnosticAppState {
    try {
      if (this.appStateProvider) {
        return this.appStateProvider();
      }
    } catch {
      // Fallback ниже
    }
    return {
      window: typeof document !== "undefined" && document.hidden ? "bg" : "fg",
      call: this.trackedPcs.size > 0 ? "in_call" : "idle",
    };
  }

  private enqueueDeduplicatedError(
    type: string,
    payload: Record<string, unknown>,
    entry: Record<string, unknown>
  ): void {
    const sigMsg =
      typeof payload.message === "string"
        ? payload.message.slice(0, 120)
        : typeof payload.reason === "string"
          ? payload.reason.slice(0, 120)
          : "";
    const key = `${type}|${sigMsg}`;

    const existing = this.dedupBuckets.get(key);
    if (existing) {
      existing.count += 1;
      existing.entry = {
        ...entry,
        count: existing.count,
      };
      return;
    }

    const bucket: DedupBucket = {
      key,
      entry,
      count: 1,
      timer: null,
    };
    bucket.timer = window.setTimeout(() => {
      this.flushDedupBucket(key);
    }, ERROR_DEDUP_WINDOW_MS);
    this.dedupBuckets.set(key, bucket);
  }

  private flushDedupBucket(key: string): void {
    const bucket = this.dedupBuckets.get(key);
    if (!bucket) return;
    if (bucket.timer !== null) {
      window.clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    this.dedupBuckets.delete(key);
    const finalEntry =
      bucket.count > 1
        ? { ...bucket.entry, count: bucket.count }
        : bucket.entry;
    this.writeEntryNow(finalEntry, true);
  }

  private flushAllDedupBuckets(): void {
    for (const key of Array.from(this.dedupBuckets.keys())) {
      this.flushDedupBucket(key);
    }
  }

  private writeEntryNow(
    entry: Record<string, unknown>,
    recordInRecentErrors: boolean
  ): void {
    if (recordInRecentErrors) {
      this.recentErrors.push(entry);
      if (this.recentErrors.length > MAX_RECENT_ERRORS) {
        this.recentErrors.shift();
      }
    }
    if (typeof window !== "undefined") {
      try {
        window.dispatchEvent(
          new CustomEvent("andromeda:blackbox", { detail: entry })
        );
      } catch {
        // Игнорируем ошибку рассылки диагностического события
      }
    }
    if (isTauriRuntime()) {
      void appendDiagnosticEvent(entry);
    }
  }

  private installGlobalInterceptors(): void {
    if (this.interceptorsInstalled || typeof window === "undefined") return;
    this.interceptorsInstalled = true;

    // 1. Универсальный перехват RTCPeerConnection (звонки + стримы)
    try {
      const NativePC = window.RTCPeerConnection;
      if (typeof NativePC === "function") {
        const self = this;
        const WrappedPC = function (
          this: RTCPeerConnection,
          configuration?: RTCConfiguration
        ) {
          const pc = new NativePC(configuration);
          self.observePeerConnection(pc);
          return pc;
        } as unknown as typeof RTCPeerConnection;
        WrappedPC.prototype = NativePC.prototype;
        Object.setPrototypeOf(WrappedPC, NativePC);
        window.RTCPeerConnection = WrappedPC;
      }
    } catch {
      // Безопасный пропуск, если RTCPeerConnection read-only
    }

    // 2. Универсальный перехват захвата экрана (getDisplayMedia)
    try {
      const md = navigator.mediaDevices;
      if (md && typeof md.getDisplayMedia === "function") {
        const origGetDisplayMedia = md.getDisplayMedia.bind(md);
        md.getDisplayMedia = async (options?: DisplayMediaStreamOptions) => {
          const stream = await origGetDisplayMedia(options);
          try {
            const vTrack = stream.getVideoTracks()[0];
            if (vTrack) {
              const s = vTrack.getSettings();
              this.addBreadcrumb(
                `screen: start ${s.width ?? 0}x${s.height ?? 0}@${Math.round(s.frameRate ?? 0)}`
              );
              this.logEvent("DISPLAY_CAPTURE_STARTED", {
                width: s.width ?? 0,
                height: s.height ?? 0,
                fps: Math.round(s.frameRate ?? 0),
                displaySurface: (s as Record<string, unknown>).displaySurface ?? "unknown",
              });
              vTrack.addEventListener("ended", () => {
                try {
                  this.addBreadcrumb("screen: track ended");
                  this.logEvent("DISPLAY_TRACK_ENDED", {
                    label: vTrack.label.slice(0, 64),
                  });
                } catch {
                  // Игнорируем
                }
              });
            }
          } catch {
            // Игнорируем ошибку наблюдения
          }
          return stream;
        };
      }
    } catch {
      // Игнорируем
    }
  }

  private observePeerConnection(pc: RTCPeerConnection): void {
    try {
      this.trackedPcs.add(pc);
      this.ensureRtcStatsPoller();

      const onIceState = () => {
        try {
          const state = pc.iceConnectionState;
          if (state === "disconnected" || state === "failed") {
            this.addBreadcrumb(`ice: ${state}`);
            this.logEvent(
              "WEBRTC_ICE_ANOMALY",
              {
                iceState: state,
                connectionState: pc.connectionState,
                signalingState: pc.signalingState,
              },
              true
            );
          } else if (state === "closed") {
            this.trackedPcs.delete(pc);
            this.stopRtcStatsPollerIfIdle();
          }
        } catch {
          // Игнорируем
        }
      };

      const onConnState = () => {
        try {
          const state = pc.connectionState;
          if (state === "disconnected" || state === "failed") {
            this.addBreadcrumb(`rtc: ${state}`);
            this.logEvent(
              "WEBRTC_CONN_ANOMALY",
              {
                connectionState: state,
                iceState: pc.iceConnectionState,
              },
              true
            );
          } else if (state === "closed") {
            this.trackedPcs.delete(pc);
            this.stopRtcStatsPollerIfIdle();
          }
        } catch {
          // Игнорируем
        }
      };

      pc.addEventListener("iceconnectionstatechange", onIceState);
      pc.addEventListener("connectionstatechange", onConnState);
    } catch {
      // Игнорируем
    }
  }

  private ensureRtcStatsPoller(): void {
    if (this.rtcPollTimer !== null) return;
    this.rtcPollTimer = window.setInterval(() => {
      void this.pollTrackedPeerStats();
    }, RTC_STATS_POLL_INTERVAL_MS);
  }

  private stopRtcStatsPollerIfIdle(): void {
    if (this.trackedPcs.size > 0) return;
    if (this.rtcPollTimer !== null) {
      window.clearInterval(this.rtcPollTimer);
      this.rtcPollTimer = null;
    }
    this.latestRtcSnapshot = null;
  }

  private async pollTrackedPeerStats(): Promise<void> {
    try {
      for (const pc of Array.from(this.trackedPcs)) {
        if (pc.connectionState === "closed" || pc.signalingState === "closed") {
          this.trackedPcs.delete(pc);
        }
      }
      if (this.trackedPcs.size === 0) {
        this.stopRtcStatsPollerIfIdle();
        return;
      }

      let bestSnapshot: CompactRtcSnapshot | null = null;
      let bestSnapshotScore = -1;
      const now = performance.now();

      for (const pc of Array.from(this.trackedPcs)) {
        try {
          const hasLiveOutboundVideo = pc
            .getSenders()
            .some(
              (s) =>
                s.track &&
                s.track.kind === "video" &&
                s.track.readyState === "live"
            );
          const hasLiveInboundVideo = pc
            .getReceivers()
            .some(
              (r) =>
                r.track &&
                r.track.kind === "video" &&
                r.track.readyState === "live" &&
                !r.track.muted
            );
          const hasLiveAudio =
            pc
              .getSenders()
              .some(
                (s) =>
                  s.track &&
                  s.track.kind === "audio" &&
                  s.track.readyState === "live"
              ) ||
            pc
              .getReceivers()
              .some(
                (r) =>
                  r.track &&
                  r.track.kind === "audio" &&
                  r.track.readyState === "live"
              );

          const stats = await pc.getStats();
          let candidateType: "host" | "srflx" | "relay" | "unknown" = "unknown";
          let rttMs = 0;
          let packetsLost = 0;
          let packetsTotal = 0;
          let videoWidth = 0;
          let videoHeight = 0;
          let videoFps = 0;
          let videoBytes = 0;
          let videoTs = 0;
          let framesDropped = 0;
          const qualityReasonRef: {
            value: "none" | "cpu" | "bandwidth" | "other";
          } = { value: "none" };

          const localCandidates = new Map<string, string>();
          const remoteCandidates = new Map<string, string>();
          let selectedPairId = "";
          let selectedPair: Record<string, unknown> | null = null;
          let selectedPairScore = -1;

          stats.forEach((report: Record<string, unknown>) => {
            if (report.type === "local-candidate" && typeof report.id === "string") {
              localCandidates.set(
                report.id,
                typeof report.candidateType === "string"
                  ? report.candidateType
                  : "unknown"
              );
            } else if (
              report.type === "remote-candidate" &&
              typeof report.id === "string"
            ) {
              remoteCandidates.set(
                report.id,
                typeof report.candidateType === "string"
                  ? report.candidateType
                  : "unknown"
              );
            } else if (
              report.type === "transport" &&
              typeof report.selectedCandidatePairId === "string" &&
              report.selectedCandidatePairId.length > 0
            ) {
              selectedPairId = report.selectedCandidatePairId;
            }
          });

          stats.forEach((report: Record<string, unknown>) => {
            if (report.type === "candidate-pair") {
              const isExact =
                selectedPairId.length > 0 && report.id === selectedPairId;
              const isSelected = report.selected === true;
              const isNominated = report.nominated === true;
              const isSucceeded = report.state === "succeeded";
              if (isExact || isSelected || isNominated || isSucceeded) {
                const pairScore =
                  (isExact ? 1000 : 0) +
                  (isSelected ? 400 : 0) +
                  (isNominated ? 200 : 0) +
                  (isSucceeded ? 100 : 0) +
                  (typeof report.currentRoundTripTime === "number" ? 10 : 0);
                if (pairScore > selectedPairScore) {
                  selectedPairScore = pairScore;
                  selectedPair = report;
                }
              }
            } else if (
              report.type === "inbound-rtp" &&
              (report.kind === "audio" || report.kind === "video")
            ) {
              const lost =
                typeof report.packetsLost === "number" ? report.packetsLost : 0;
              const rec =
                typeof report.packetsReceived === "number"
                  ? report.packetsReceived
                  : 0;
              packetsLost += Math.max(0, lost);
              packetsTotal += Math.max(0, lost) + Math.max(0, rec);

              if (report.kind === "video" && hasLiveInboundVideo) {
                videoWidth =
                  typeof report.frameWidth === "number"
                    ? report.frameWidth
                    : videoWidth;
                videoHeight =
                  typeof report.frameHeight === "number"
                    ? report.frameHeight
                    : videoHeight;
                videoFps =
                  typeof report.framesPerSecond === "number"
                    ? Math.round(report.framesPerSecond)
                    : videoFps;
                if (typeof report.bytesReceived === "number") {
                  videoBytes = report.bytesReceived;
                  videoTs =
                    typeof report.timestamp === "number"
                      ? report.timestamp
                      : now;
                }
                if (typeof report.framesDropped === "number") {
                  framesDropped = Math.max(framesDropped, report.framesDropped);
                }
              }
            } else if (
              report.type === "outbound-rtp" &&
              report.kind === "video" &&
              hasLiveOutboundVideo &&
              report.active !== false
            ) {
              videoWidth =
                typeof report.frameWidth === "number"
                  ? report.frameWidth
                  : videoWidth;
              videoHeight =
                typeof report.frameHeight === "number"
                  ? report.frameHeight
                  : videoHeight;
              videoFps =
                typeof report.framesPerSecond === "number"
                  ? Math.round(report.framesPerSecond)
                  : videoFps;
              if (typeof report.bytesSent === "number") {
                videoBytes = report.bytesSent;
                videoTs =
                  typeof report.timestamp === "number" ? report.timestamp : now;
              }
              if (typeof report.qualityLimitationReason === "string") {
                qualityReasonRef.value = normalizeQualityReason(
                  report.qualityLimitationReason
                );
              }
            }
          });

          if (selectedPair) {
            const sp = selectedPair as Record<string, unknown>;
            if (typeof sp.currentRoundTripTime === "number") {
              rttMs = Math.round(sp.currentRoundTripTime * 1_000);
            }
            const localCand =
              typeof sp.localCandidateId === "string"
                ? normalizeCandidateType(localCandidates.get(sp.localCandidateId))
                : "unknown";
            const remoteCand =
              typeof sp.remoteCandidateId === "string"
                ? normalizeCandidateType(remoteCandidates.get(sp.remoteCandidateId))
                : "unknown";
            candidateType =
              localCand === "relay" || remoteCand === "relay"
                ? "relay"
                : localCand !== "unknown"
                  ? localCand
                  : remoteCand;
          }

          const prev = this.prevPcStats.get(pc);
          let bitrateKbps = 0;
          let droppedDelta = 0;
          let lossPct = 0;

          if (prev) {
            const dtMs = videoTs - prev.videoTs;
            if (dtMs > 200 && videoBytes >= prev.videoBytes && prev.videoTs > 0) {
              bitrateKbps = Math.round(
                ((videoBytes - prev.videoBytes) * 8) / dtMs
              );
            }
            droppedDelta = Math.max(0, framesDropped - prev.framesDropped);
            const deltaTotal = packetsTotal - prev.packetsTotal;
            const deltaLost = Math.max(0, packetsLost - prev.packetsLost);
            if (deltaTotal > 0) {
              lossPct = Math.round((deltaLost / deltaTotal) * 1000) / 10;
            }
          }

          const hasActiveVideoTrack = hasLiveOutboundVideo || hasLiveInboundVideo;
          this.prevPcStats.set(pc, {
            videoBytes: hasActiveVideoTrack ? videoBytes : 0,
            videoTs: hasActiveVideoTrack ? videoTs : 0,
            framesDropped: hasActiveVideoTrack ? framesDropped : 0,
            packetsLost,
            packetsTotal,
            lastFps: hasActiveVideoTrack ? videoFps : 0,
          });

          const qualityReason = qualityReasonRef.value;
          const hasVideo =
            hasActiveVideoTrack &&
            (videoWidth > 0 || videoFps > 0 || bitrateKbps > 0);
          const snapshot: CompactRtcSnapshot = {
            iceState: pc.iceConnectionState,
            candidateType,
            rttMs,
            packetLossPct: lossPct,
            ...(hasVideo
              ? {
                  video: {
                    resolution: `${videoWidth}x${videoHeight}`,
                    fps: videoFps,
                    bitrateKbps,
                    framesDropped,
                    qualityLimitationReason: qualityReason,
                  },
                }
              : {}),
          };

          const isConnectedIce =
            pc.iceConnectionState === "connected" ||
            pc.iceConnectionState === "completed";
          const pcScore =
            (hasVideo ? 1_000 : 0) +
            (hasLiveAudio ? 400 : 0) +
            (isConnectedIce ? 200 : 0) +
            (candidateType !== "unknown" ? 50 : 0) +
            (rttMs > 0 ? 20 : 0);

          if (!bestSnapshot || pcScore > bestSnapshotScore) {
            bestSnapshot = snapshot;
            bestSnapshotScore = pcScore;
          }

          // Автоматическая фиксация реальной деградации стрима (STREAM_DEGRADED).
          // Статичный рабочий стол WGC / переменный FPS с 0 потерь и qualityLimitation="none"
          // является штатным энергосбережением кодировщика, а не деградацией потока.
          if (hasVideo) {
            const reasons: string[] = [];
            const hasResourceLimitation =
              qualityReason === "cpu" || qualityReason === "bandwidth";
            if (
              videoFps > 0 &&
              videoFps < 22 &&
              (hasResourceLimitation || droppedDelta >= 5 || lossPct > 2)
            ) {
              reasons.push(`low_fps_${videoFps}`);
            }
            if (droppedDelta >= 15) {
              reasons.push(`frames_dropped_+${droppedDelta}`);
            }
            if (lossPct > 5) {
              reasons.push(`packet_loss_${lossPct}pct`);
            }
            if (hasResourceLimitation) {
              reasons.push(`quality_limit_${qualityReason}`);
            }
            if (
              reasons.length > 0 &&
              now - this.lastStreamDegradedAt >= STREAM_DEGRADED_COOLDOWN_MS
            ) {
              this.lastStreamDegradedAt = now;
              this.latestRtcSnapshot = snapshot;
              this.logEvent(
                "STREAM_DEGRADED",
                {
                  reasons,
                  droppedDelta,
                },
                true
              );
            }
          }
        } catch {
          // Пропускаем отдельный peer
        }
      }

      if (bestSnapshot) {
        this.latestRtcSnapshot = bestSnapshot;
      }
    } catch {
      // Игнорируем
    }
  }

  private async emitHardwareProfile(appVersion: string): Promise<void> {
    try {
      const [rustHw, audioDevices, refreshHz] = await Promise.all([
        getHardwareProfile(),
        enumerateAudioDeviceSummary(),
        estimateRefreshRateHz(),
      ]);
      const webgl = detectWebGlRenderer();
      const dpr =
        typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
      const screenW =
        typeof window !== "undefined" && window.screen
          ? Math.round(window.screen.width * dpr)
          : 0;
      const screenH =
        typeof window !== "undefined" && window.screen
          ? Math.round(window.screen.height * dpr)
          : 0;

      const resolvedVersion = rustHw?.appVersion || appVersion;
      if (resolvedVersion !== this.appVersion) {
        this.appVersion = resolvedVersion;
        this.syncLocalVersionIsolation(resolvedVersion);
      } else {
        this.appVersion = resolvedVersion;
      }

      const androidSnapshot =
        this.osTag === "android" ? getAndroidDeviceDiagnosticsSnapshot() : null;
      if (androidSnapshot) {
        this.androidDeviceSnapshot = androidSnapshot;
      }

      const cores =
        rustHw?.cpuCores ||
        (typeof navigator !== "undefined" ? navigator.hardwareConcurrency : 0);
      const ramGb =
        rustHw?.ramTotalMb && rustHw.ramTotalMb > 0
          ? `${Math.round(rustHw.ramTotalMb / 1024)}GB`
          : "";
      const gpuLabel =
        rustHw?.gpuAdapters?.[0] ||
        (webgl.renderer !== "unknown" ? webgl.renderer : "GPU?");
      const cpuShort =
        rustHw?.cpuModel && rustHw.cpuModel !== "unknown"
          ? rustHw.cpuModel.replace(/\s+/g, " ").slice(0, 32)
          : `${cores}c`;

      if (androidSnapshot) {
        const deviceLabel = [androidSnapshot.manufacturer, androidSnapshot.model]
          .filter((part) => part && part !== "unknown")
          .join(" ")
          .slice(0, 36);
        this.hwCompact = [
          gpuLabel.slice(0, 28),
          deviceLabel || cpuShort,
          `Android ${androidSnapshot.androidVersion} (SDK ${androidSnapshot.sdkInt})`,
        ]
          .filter(Boolean)
          .join(" / ");
      } else {
        this.hwCompact = [
          gpuLabel.slice(0, 36),
          cpuShort,
          ramGb || `${cores}c`,
        ]
          .filter(Boolean)
          .join(" / ");
      }

      const resolvedOsVersion = androidSnapshot
        ? `Android ${androidSnapshot.androidVersion} (SDK ${androidSnapshot.sdkInt}, ${androidSnapshot.abi})`
        : rustHw?.osVersion || navigator.userAgent;

      this.logEvent("HARDWARE_PROFILE", {
        appVersion: resolvedVersion,
        os: rustHw?.os || this.osTag,
        osVersion: resolvedOsVersion,
        cpuModel: rustHw?.cpuModel || "unknown",
        cpuCores: cores,
        ramTotalMb: rustHw?.ramTotalMb || 0,
        gpuAdapters: rustHw?.gpuAdapters ?? [],
        webglRenderer: webgl.renderer,
        webglVendor: webgl.vendor,
        screen: {
          width: screenW,
          height: screenH,
          dpr,
          refreshRateHz: refreshHz,
        },
        audioDevices,
        ...(androidSnapshot ? { androidDevice: androidSnapshot } : {}),
      });
    } catch {
      // Игнорируем
    }
  }

  private startUiLagMonitor(): void {
    if (
      typeof window === "undefined" ||
      typeof requestAnimationFrame !== "function"
    ) {
      return;
    }

    let lastFrameTs = performance.now();
    let fpsWindowStart = lastFrameTs;
    let framesInWindow = 0;
    let resumeGraceUntil = lastFrameTs + 600;
    let consecutiveSlowFrames = 0;

    const tick = (now: number) => {
      if (document.hidden) {
        this.rafId = null;
        return;
      }

      this.rafId = requestAnimationFrame(tick);

      const deltaMs = now - lastFrameTs;
      lastFrameTs = now;
      framesInWindow += 1;

      // После выхода из фона / смены фокуса окна ОС не считаем первый скачок rAF зависанием UI
      if (now < resumeGraceUntil || (typeof document.hasFocus === "function" && !document.hasFocus())) {
        consecutiveSlowFrames = 0;
        fpsWindowStart = now;
        framesInWindow = 0;
        return;
      }

      const windowMs = now - fpsWindowStart;
      let measuredFps: number | null = null;
      if (windowMs >= 1_000) {
        measuredFps = Math.round((framesInWindow * 1_000) / windowMs);
        fpsWindowStart = now;
        framesInWindow = 0;
      }

      if (deltaMs > LAG_FRAME_THRESHOLD_MS) {
        consecutiveSlowFrames += 1;
      } else {
        consecutiveSlowFrames = 0;
      }

      const isFreeze = deltaMs > 250 || consecutiveSlowFrames >= 2;
      const isLowFps = measuredFps !== null && measuredFps < LOW_FPS_THRESHOLD;

      if (
        (isFreeze || isLowFps) &&
        now - this.lastLagReportAt >= LAG_REPORT_COOLDOWN_MS
      ) {
        this.lastLagReportAt = now;
        consecutiveSlowFrames = 0;
        this.logEvent(
          "UI_LAG",
          {
            frameMs: Math.round(deltaMs),
            ...(measuredFps !== null ? { fps: measuredFps } : {}),
            reason: isFreeze ? "frame_freeze_gt_120ms" : "fps_below_30",
          },
          true
        );
      }
    };

    const resumeMonitor = () => {
      const now = performance.now();
      lastFrameTs = now;
      fpsWindowStart = now;
      framesInWindow = 0;
      consecutiveSlowFrames = 0;
      resumeGraceUntil = now + 600;
      if (this.rafId === null && !document.hidden) {
        this.rafId = requestAnimationFrame(tick);
      }
    };

    const pauseMonitor = () => {
      if (this.rafId !== null) {
        window.cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
    };

    const onVisibility = () => {
      try {
        if (document.hidden) {
          this.addBreadcrumb("app: background");
          pauseMonitor();
        } else {
          this.addBreadcrumb("app: foreground");
          resumeMonitor();
        }
      } catch {
        // Игнорируем
      }
    };

    const onFocus = () => {
      try {
        resumeMonitor();
      } catch {
        // Игнорируем
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    this.cleanupHooks.push(
      () => document.removeEventListener("visibilitychange", onVisibility),
      () => window.removeEventListener("focus", onFocus)
    );

    if (!document.hidden) {
      resumeMonitor();
    }
  }

  private async collectAndWriteTelemetry(): Promise<void> {
    if (!this.telemetryCollector) return;
    try {
      const snapshot = await this.telemetryCollector();
      if (!snapshot || (!snapshot.inCall && !snapshot.screenSharing)) return;

      const hasAnyActiveVideo =
        snapshot.screenSharing ||
        snapshot.peers.some((p) => Boolean(p.inboundVideo || p.outboundVideo));
      if (!hasAnyActiveVideo) {
        this.clearActiveVideoTelemetry();
      }

      // Если latestRtcSnapshot ещё не успел обновиться для активного голосового звонка —
      // синхронизируем iceState, candidateType и rttMs прямо из свежих peers[]
      const activePeer =
        snapshot.peers.find(
          (p) => p.iceState === "connected" || p.iceState === "completed"
        ) ?? snapshot.peers[0];
      if (activePeer) {
        const peerCand = normalizeCandidateType(activePeer.transportType);
        if (
          !this.latestRtcSnapshot ||
          this.latestRtcSnapshot.iceState === "new" ||
          (this.latestRtcSnapshot.candidateType === "unknown" &&
            peerCand !== "unknown")
        ) {
          this.latestRtcSnapshot = {
            iceState: activePeer.iceState,
            candidateType: peerCand,
            rttMs: activePeer.rttMs,
            packetLossPct: this.latestRtcSnapshot?.packetLossPct ?? 0,
            ...(hasAnyActiveVideo && this.latestRtcSnapshot?.video
              ? { video: this.latestRtcSnapshot.video }
              : {}),
          };
        }
      }

      const anomalies: string[] = [];
      if (snapshot.audioContextState !== "running") {
        anomalies.push(`audio_ctx_${snapshot.audioContextState}`);
      }
      if (snapshot.inCall && snapshot.micTrackState !== "live") {
        anomalies.push(`mic_${snapshot.micTrackState}`);
      }

      for (const peer of snapshot.peers) {
        if (peer.iceState === "failed" || peer.iceState === "disconnected") {
          anomalies.push(`ice_${peer.iceState}`);
        }
        if (peer.outboundVideo) {
          const isQualityLimited =
            Boolean(peer.outboundVideo.qualityLimitationReason) &&
            peer.outboundVideo.qualityLimitationReason !== "none";
          if (
            isQualityLimited &&
            peer.outboundVideo.fps > 0 &&
            peer.outboundVideo.fps < 25
          ) {
            anomalies.push(`outbound_low_fps_${peer.outboundVideo.fps}`);
          }
          if (isQualityLimited) {
            anomalies.push(
              `quality_limit_${peer.outboundVideo.qualityLimitationReason}`
            );
          }
          if (peer.outboundVideo.codec === "VP8") {
            anomalies.push("outbound_codec_vp8_fallback");
          }
        }
        if (peer.inboundVideo) {
          const hasPacketLoss = (this.latestRtcSnapshot?.packetLossPct ?? 0) > 2;
          if (
            hasPacketLoss &&
            peer.inboundVideo.fps > 0 &&
            peer.inboundVideo.fps < 25
          ) {
            anomalies.push(`inbound_low_fps_${peer.inboundVideo.fps}`);
          }
        }
      }

      this.logEvent(
        "CALL_TELEMETRY",
        {
          ...snapshot,
          ...(anomalies.length > 0 ? { anomalies } : {}),
        },
        anomalies.length > 0
      );
    } catch (err) {
      this.logError(
        "TELEMETRY_ERROR",
        err instanceof Error ? err.message : String(err)
      );
    }
  }
}

export const blackBox = new BlackBoxDiagnostics();
