import {
  appendBlackBoxLog,
  exportBlackBoxTxt,
  exportBlackBoxZip,
  getBlackBoxReport,
  getHardwareProfile,
  isTauriRuntime,
  registerTauriBridgeErrorReporter,
  registerTauriBridgeWarnReporter,
  reportWebView2PerfMetrics,
  type WebView2FrontendPerfMetrics,
} from "../../services/tauriBridge";
import { detectWebGlRenderer } from "../../utils/webglGpu";
import type { HardwareProfileInfo } from "../../types/app";
import {
  startBackgroundInterval,
  type BackgroundTicker,
} from "../../utils/backgroundTimer";

export type BlackBoxTag =
  | "APP"
  | "UPDATER"
  | "VOICE"
  | "NOSTR"
  | "FRIENDS"
  | "RUST-CAPTURE"
  | "RUST-AUDIO"
  | "WEBRTC-NET"
  | "PERF";

export type BlackBoxLevel = "INFO" | "WARN" | "ERROR";

export interface DiagnosticAppState {
  window: "fg" | "bg" | "tray";
  call: "idle" | "calling" | "in_call" | "streaming";
}

interface RingEntry {
  tsMs: number;
  lastTsMs: number;
  tag: BlackBoxTag;
  level: BlackBoxLevel;
  message: string;
  count: number;
  flushedCount: number;
  dedupClosed: boolean;
}

interface PerformanceWithMemory extends Performance {
  memory?: {
    usedJSHeapSize?: number;
    totalJSHeapSize?: number;
    jsHeapSizeLimit?: number;
  };
}

const RING_WINDOW_MS = 15 * 60 * 1_000; // Кольцевой буфер 15 минут
const RING_MAX_ENTRIES = 4_000;
const DEDUP_WINDOW_MS = 5_000; // 5-секундная дедупликация -> (xN)
const UI_LAG_THRESHOLD_MS = 250;
const UI_LAG_THROTTLE_MS = 5_000;
const WEBVIEW2_PERF_INTERVAL_MS = 10_000;
const WEBVIEW2_PERF_WARMUP_MS = 2_000;
const LAST_LOGGED_VERSION_STORAGE_KEY = "sparta:diag:last_logged_version";

const AUTO_RECOVERY_WARN_EVENTS = new Set([
  "WEBRTC_ICE_DISCONNECTED",
  "WEBRTC_ICE_RESTART_TRIGGERED",
  "WEBRTC_CALL_PEER_RECREATED",
  "WEBRTC_DM_TURN_FALLBACK",
  "WEBRTC_CALL_TURN_FALLBACK",
  "MIC_AUTO_RECOVERY",
]);

const NSEC_PATTERN = /nsec1[0-9a-z]{20,}/gi;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const KV_SECRET_PATTERN =
  /((?:nostrSecretKeyHex|secretKeyHex|secret_?key|api_?key|privateKey|turnCredential|credential|password|token|authorization|sharedSecret|conversationKey|bootstrapKey|chatText|messageBody|plaintext|bodyText|ciphertext)(?:\\["']|["'])?\s*[:=]\s*)(?:\\"(?:[^"\\]|\\.)*\\"|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,}&;]+)/gi;
const SENSITIVE_KEY_PATTERN =
  /(nsec|secret|password|credential|token|api_?key|privatekey|convkey|conversationkey|bootstrapkey|sharedsecret|keyhex|chattext|messagebody|plaintext|bodytext|ciphertext)/i;
const WINDOWS_USER_PATH_PATTERN =
  /([A-Za-z]:(?:\\\\Users\\\\|\\Users\\|\/Users\/))([^\\/:*?"<>|\s,}\]]+)/gi;
const IPV4_PATTERN =
  /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g;
const IPV6_PATTERN =
  /\b(?:(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,6}:[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,5}(?::[0-9a-f]{1,4}){1,2}|::ffff:(?:\d{1,3}\.){3}\d{1,3})\b/gi;

export function scrubSensitiveSecrets(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(NSEC_PATTERN, "[REDACTED_NSEC]")
    .replace(BEARER_PATTERN, "Bearer [REDACTED_TOKEN]")
    .replace(KV_SECRET_PATTERN, "$1[REDACTED]")
    .replace(WINDOWS_USER_PATH_PATTERN, "$1<USER>")
    .replace(IPV6_PATTERN, (ip) => {
      const low = ip.toLowerCase();
      if (low === "::1" || low === "::") return ip;
      const groups = low.split(":").filter(Boolean);
      if (groups.length < 3 && !low.includes(".") && !/^[23]|^f[cd]|^fe[89ab]/.test(low)) {
        return ip;
      }
      return "[REDACTED_IP]";
    })
    .replace(IPV4_PATTERN, (ip) =>
      ip === "127.0.0.1" || ip === "0.0.0.0" ? ip : "[REDACTED_IP]"
    );
}

function sanitizeDetailsObject(
  value: unknown,
  depth = 0
): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 3) {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(k)) {
      out[k] = "[REDACTED]";
    } else if (typeof v === "string") {
      out[k] = scrubSensitiveSecrets(v.replace(/[\r\n]+/g, " ")).slice(0, 360);
    } else if (
      typeof v === "number" ||
      typeof v === "boolean" ||
      v === null
    ) {
      out[k] = v;
    } else if (Array.isArray(v)) {
      out[k] = v
        .slice(0, 8)
        .map((item) =>
          typeof item === "string"
            ? scrubSensitiveSecrets(item).slice(0, 120)
            : String(item)
        );
    } else if (v && typeof v === "object") {
      out[k] = sanitizeDetailsObject(v, depth + 1) ?? "[object]";
    }
  }
  return out;
}

function formatDetailsInline(details?: Record<string, unknown>): string {
  if (!details) return "";
  const safe = sanitizeDetailsObject(details);
  if (!safe) return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(safe)) {
    if (v === undefined || v === "") continue;
    const valStr =
      typeof v === "string" ? v : JSON.stringify(v);
    parts.push(`${k}=${valStr}`);
  }
  return parts.length > 0 ? ` | ${parts.join(", ")}` : "";
}

function extractShortStack(rawStack?: string): string | undefined {
  if (!rawStack) return undefined;
  const lines = rawStack
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 4);
  return scrubSensitiveSecrets(lines.join(" | ")).slice(0, 320);
}

export function formatDiagnosticError(err: unknown): string {
  if (err instanceof Error) {
    const name = err.name && err.name !== "Error" ? `${err.name}: ` : "";
    return scrubSensitiveSecrets(`${name}${err.message || "Unknown error"}`).slice(
      0,
      320
    );
  }
  if (typeof err === "string") {
    return scrubSensitiveSecrets(err.trim()).slice(0, 320) || "Unknown error";
  }
  try {
    return scrubSensitiveSecrets(JSON.stringify(err)).slice(0, 320);
  } catch {
    return scrubSensitiveSecrets(String(err)).slice(0, 320);
  }
}

function formatUtcHmsMs(tsMs: number): string {
  const d = new Date(tsMs);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  const ms = String(d.getUTCMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

function formatUtcStamp(tsMs: number): string {
  const d = new Date(tsMs);
  const yyyy = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${yyyy}${mo}${dd}-${hh}${mm}${ss}`;
}

function normalizeTag(raw: string): BlackBoxTag {
  switch (raw.trim().toUpperCase()) {
    case "UPDATER":
      return "UPDATER";
    case "VOICE":
      return "VOICE";
    case "NOSTR":
      return "NOSTR";
    case "FRIENDS":
      return "FRIENDS";
    case "RUST-CAPTURE":
    case "RUST_CAPTURE":
      return "RUST-CAPTURE";
    case "RUST-AUDIO":
    case "RUST_AUDIO":
      return "RUST-AUDIO";
    case "WEBRTC-NET":
    case "WEBRTC_NET":
      return "WEBRTC-NET";
    case "PERF":
      return "PERF";
    default:
      return "APP";
  }
}

function inferTagFromCategory(category: string): BlackBoxTag {
  const u = category.toUpperCase();
  if (u.includes("PERF") || u.includes("ECO_QOS") || u.includes("BOTTLENECK")) {
    return "PERF";
  }
  if (u.includes("UPDATER") || u.includes("UPDATE")) return "UPDATER";
  if (u.includes("LOOPBACK") || u.includes("WASAPI") || u.includes("RUST_AUDIO")) {
    return "RUST-AUDIO";
  }
  if (
    u.includes("MIC") ||
    u.includes("VAD") ||
    u.includes("PTT") ||
    u.includes("RNNOISE") ||
    u.includes("SOUND_FX")
  ) {
    return "VOICE";
  }
  if (
    u.includes("CAPTURE") ||
    u.includes("STREAM") ||
    u.includes("VIDEO") ||
    u.includes("SCREEN")
  ) {
    return "RUST-CAPTURE";
  }
  if (
    u.includes("WEBRTC") ||
    u.includes("ICE") ||
    u.includes("TURN") ||
    u.includes("DATACHANNEL") ||
    u.includes("P2P") ||
    u.includes("SDP")
  ) {
    return "WEBRTC-NET";
  }
  if (u.includes("VOICE") || u.includes("AUDIO") || u.includes("CALL")) {
    return "VOICE";
  }
  if (u.includes("NOSTR") || u.includes("RELAY")) return "NOSTR";
  if (u.includes("FRIEND") || u.includes("PRESENCE") || u.includes("CHAT")) {
    return "FRIENDS";
  }
  return "APP";
}

async function enumerateBrowserAudioDevices(): Promise<{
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

class UniversalBlackBoxV2 {
  private started = false;
  private appVersion =
    typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "5.0.0";
  private ringBuffer: RingEntry[] = [];
  private cleanupHooks: Array<() => void> = [];
  private startupSnapshotLogged = false;
  private lastUiLagLogAt = 0;
  private hwProfile: HardwareProfileInfo | null = null;
  private hwProfilePromise: Promise<HardwareProfileInfo | null> | null = null;
  private browserAudioSummary: { inputs: string[]; outputs: string[] } = {
    inputs: [],
    outputs: [],
  };
  private webglRenderer = "N/A";

  private appStateProvider: (() => DiagnosticAppState) | null = null;
  private callTelemetryActive = false;
  private windowObscured = false;
  private uiPerfTicker: BackgroundTicker | null = null;
  private uiPerfWarmupTimer: number | null = null;
  private uiPerfBurstTimer: number | null = null;
  private uiPerfRafId: number | null = null;
  private uiPerfRafFrames = 0;
  private uiPerfWindowStartMs = 0;
  private uiPerfLastSampledFps = 0;
  private uiPerfVisibilityBound = false;
  private dedupFlushTimer: number | null = null;

  public setWindowObscured(obscured: boolean): void {
    this.windowObscured = obscured;
    if (obscured) {
      this.stopUiPerfRaf();
    }
  }

  private syncLocalVersionIsolation(targetVersion: string): void {
    const clean = targetVersion.trim();
    if (!clean) return;
    try {
      if (typeof window === "undefined" || !window.localStorage) return;
      const stored =
        window.localStorage.getItem(LAST_LOGGED_VERSION_STORAGE_KEY)?.trim() ??
        null;
      if (stored === clean) return;
      this.ringBuffer = [];
      this.startupSnapshotLogged = false;
      window.localStorage.setItem(LAST_LOGGED_VERSION_STORAGE_KEY, clean);
    } catch {
      // Безопасная изоляция localStorage
    }
  }

  public start(
    appVersion?: string,
    options?: { skipStartupSnapshot?: boolean; windowLabel?: string }
  ): void {
    try {
      if (appVersion) {
        this.appVersion = appVersion;
      }
      this.syncLocalVersionIsolation(this.appVersion);
      if (this.started) return;
      this.started = true;

      const winPrefix = options?.windowLabel ? `[${options.windowLabel}] ` : "";

      registerTauriBridgeErrorReporter((action, err, details) => {
        this.logUiActionError(action, err, details);
      });
      registerTauriBridgeWarnReporter((tag, message, err) => {
        const suffix =
          err !== undefined ? `: ${formatDiagnosticError(err)}` : "";
        this.log(tag, "WARN", `${message}${suffix}`);
      });

      const onWindowError = (event: ErrorEvent) => {
        try {
          const fileShort = event.filename
            ? event.filename.split("/").pop() || event.filename
            : "";
          const loc = fileShort
            ? ` at ${fileShort}:${event.lineno ?? 0}:${event.colno ?? 0}`
            : "";
          const stack =
            event.error instanceof Error
              ? extractShortStack(event.error.stack)
              : undefined;
          this.log(
            "APP",
            "ERROR",
            `${winPrefix}Unhandled window error: ${event.message || "Unknown error"}${loc}${
              stack ? ` | stack=${stack}` : ""
            }`
          );
        } catch {
          // Телеметрия никогда не роняет приложение
        }
      };

      const onUnhandledRejection = (event: PromiseRejectionEvent) => {
        try {
          const reason = formatDiagnosticError(event.reason);
          const stack =
            event.reason instanceof Error
              ? extractShortStack(event.reason.stack)
              : undefined;
          this.log(
            "APP",
            "ERROR",
            `${winPrefix}Unhandled promise rejection: ${reason}${
              stack ? ` | stack=${stack}` : ""
            }`
          );
        } catch {
          // Телеметрия никогда не роняет приложение
        }
      };

      const onOnline = () => {
        this.log("APP", "INFO", "Network connectivity restored (online)");
      };
      const onOffline = () => {
        this.log("APP", "WARN", "Network connectivity lost (offline)");
      };

      if (typeof window !== "undefined") {
        window.addEventListener("error", onWindowError);
        window.addEventListener("unhandledrejection", onUnhandledRejection);
        if (!options?.skipStartupSnapshot) {
          window.addEventListener("online", onOnline);
          window.addEventListener("offline", onOffline);
          this.cleanupHooks.push(
            () => window.removeEventListener("online", onOnline),
            () => window.removeEventListener("offline", onOffline)
          );
        }

        this.cleanupHooks.push(
          () => window.removeEventListener("error", onWindowError),
          () =>
            window.removeEventListener(
              "unhandledrejection",
              onUnhandledRejection
            )
        );
      }

      this.installLongTaskObserver(winPrefix);
      this.exposeDiagnosticApi();
      if (options?.skipStartupSnapshot) {
        this.startupSnapshotLogged = true;
      } else {
        void this.captureStartupEnvironmentOnce();
      }
    } catch {
      // Изоляция инициализации телеметрии
    }
  }

  private installLongTaskObserver(winPrefix: string): void {
    if (typeof PerformanceObserver === "undefined") return;
    try {
      const supported = (
        PerformanceObserver as unknown as {
          supportedEntryTypes?: readonly string[];
        }
      ).supportedEntryTypes;
      if (Array.isArray(supported) && !supported.includes("longtask")) {
        return;
      }
      const observer = new PerformanceObserver((list) => {
        try {
          for (const entry of list.getEntries()) {
            const duration = Math.round(entry.duration);
            if (duration < UI_LAG_THRESHOLD_MS) continue;
            const now = Date.now();
            if (now - this.lastUiLagLogAt < UI_LAG_THROTTLE_MS) continue;
            this.lastUiLagLogAt = now;
            this.log(
              "APP",
              "WARN",
              `${winPrefix}UI_LAG: main thread blocked for ${duration}ms`
            );
            break;
          }
        } catch {
          // Телеметрия никогда не роняет приложение
        }
      });
      observer.observe({ entryTypes: ["longtask"] });
      this.cleanupHooks.push(() => {
        try {
          observer.disconnect();
        } catch {
          // Игнорируем
        }
      });
    } catch {
      // PerformanceObserver("longtask") может быть недоступен в части сред
    }
  }

  private exposeDiagnosticApi(): void {
    if (typeof window === "undefined") return;
    (
      window as unknown as {
        __ANDROMEDA_BLACKBOX__?: {
          log: (tag: string, level: BlackBoxLevel, message: string) => void;
          getReport: () => Promise<string>;
          buildLocalReport: () => string;
          scrub: (raw: string) => string;
          clear: () => void;
        };
      }
    ).__ANDROMEDA_BLACKBOX__ = {
      log: (tag: string, level: BlackBoxLevel, message: string) => {
        this.log(normalizeTag(tag), level, message);
      },
      getReport: () => this.buildBlackBoxReport(),
      buildLocalReport: () => this.buildLocalReportSync(),
      scrub: (raw: string) => scrubSensitiveSecrets(raw),
      clear: () => {
        this.ringBuffer = [];
      },
    };
  }

  /**
   * Ленивая загрузка профиля железа (только при первом звонке/стриме или локальном фолбэк-экспорте,
   * никогда на старте приложения — Audit 7.5).
   */
  public ensureHardwareProfileLoaded(): Promise<HardwareProfileInfo | null> {
    if (this.hwProfile) {
      return Promise.resolve(this.hwProfile);
    }
    if (!isTauriRuntime()) {
      return Promise.resolve(null);
    }
    if (!this.hwProfilePromise) {
      this.hwProfilePromise = getHardwareProfile()
        .then((hw) => {
          if (hw) {
            this.hwProfile = hw;
          }
          return hw;
        })
        .catch(() => null)
        .finally(() => {
          this.hwProfilePromise = null;
        });
    }
    return this.hwProfilePromise;
  }

  private async captureStartupEnvironmentOnce(): Promise<void> {
    if (this.startupSnapshotLogged) return;
    this.startupSnapshotLogged = true;

    if (isTauriRuntime()) {
      // В Tauri нативный лёгкий снимок [APP] пишется в фоновом потоке Rust без инициализации WASAPI.
      // getHardwareProfile() вызывается строго лениво при первом звонке/стриме или экспорте (Audit 7.5).
      return;
    }

    this.webglRenderer = detectWebGlRenderer() ?? "unavailable";
    this.browserAudioSummary = await enumerateBrowserAudioDevices();

    const osLabel =
      typeof navigator !== "undefined"
        ? navigator.platform || "Windows"
        : "Windows";
    const outs =
      this.browserAudioSummary.outputs.length > 0
        ? this.browserAudioSummary.outputs.join(", ")
        : "default";
    const ins =
      this.browserAudioSummary.inputs.length > 0
        ? this.browserAudioSummary.inputs.join(", ")
        : "default";

    this.log(
      "APP",
      "INFO",
      `Startup snapshot: Andromeda v${this.appVersion} | OS=${osLabel} | GPU=[${this.webglRenderer}] | AudioOut=[${outs}] | AudioIn=[${ins}]`
    );
  }

  private flushEntryRepeatToRust(entry: RingEntry, closeWindow: boolean): Promise<void> | null {
    if (closeWindow) {
      entry.dedupClosed = true;
    }
    if (entry.count <= entry.flushedCount) {
      return null;
    }
    const repeatTotal = entry.count;
    entry.flushedCount = repeatTotal;
    if (isTauriRuntime()) {
      return appendBlackBoxLog(entry.tag, entry.level, entry.message, repeatTotal);
    }
    return null;
  }

  private scheduleDedupFlushSweep(): void {
    if (!isTauriRuntime() || typeof window === "undefined") return;
    if (this.dedupFlushTimer !== null) return;
    this.dedupFlushTimer = window.setTimeout(() => {
      this.dedupFlushTimer = null;
      this.sweepExpiredJsRepeats(Date.now());
    }, DEDUP_WINDOW_MS + 150);
  }

  private clearDedupFlushTimer(): void {
    if (this.dedupFlushTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.dedupFlushTimer);
      this.dedupFlushTimer = null;
    }
  }

  private sweepExpiredJsRepeats(now: number): void {
    const startIdx = Math.max(0, this.ringBuffer.length - 16);
    let hasPending = false;
    for (let i = startIdx; i < this.ringBuffer.length; i += 1) {
      const entry = this.ringBuffer[i];
      if (!entry || entry.dedupClosed) continue;
      if (now - entry.lastTsMs > DEDUP_WINDOW_MS) {
        const p = this.flushEntryRepeatToRust(entry, true);
        if (p) void p;
      } else if (entry.count > entry.flushedCount) {
        hasPending = true;
      }
    }
    if (hasPending) {
      this.scheduleDedupFlushSweep();
    }
  }

  private async flushAllPendingJsRepeats(): Promise<void> {
    this.clearDedupFlushTimer();
    const pending: Array<Promise<void>> = [];
    for (const entry of this.ringBuffer) {
      if (!entry.dedupClosed && entry.count > entry.flushedCount) {
        const p = this.flushEntryRepeatToRust(entry, true);
        if (p) pending.push(p);
      }
    }
    if (pending.length > 0) {
      await Promise.all(pending);
    }
  }

  public log(
    tag: BlackBoxTag,
    level: BlackBoxLevel,
    message: string
  ): void {
    try {
      const safeMsg = scrubSensitiveSecrets(
        message.replace(/[\r\n]+/g, " ").trim()
      );
      if (!safeMsg) return;

      const now = Date.now();
      this.sweepExpiredJsRepeats(now);

      const cutoff = now - RING_WINDOW_MS;

      // Очистка записей старше 15 минут с пересылкой несброшенных JS-повторов в Rust (Audit 7.4)
      while (
        this.ringBuffer.length > 0 &&
        ((this.ringBuffer[0]?.lastTsMs ?? 0) < cutoff ||
          this.ringBuffer.length >= RING_MAX_ENTRIES)
      ) {
        const evicted = this.ringBuffer.shift();
        if (evicted && !evicted.dedupClosed && evicted.count > evicted.flushedCount) {
          const p = this.flushEntryRepeatToRust(evicted, true);
          if (p) void p;
        }
      }

      // 5-секундная дедупликация -> (xN) и отложенная пересылка "repeat": N в Rust (Audit 7.4, 7.5)
      let deduplicated = false;
      const startIdx = Math.max(0, this.ringBuffer.length - 16);
      for (let i = this.ringBuffer.length - 1; i >= startIdx; i -= 1) {
        const entry = this.ringBuffer[i];
        if (!entry || entry.dedupClosed) continue;
        if (now - entry.lastTsMs > DEDUP_WINDOW_MS) {
          continue;
        }
        if (
          entry.tag === tag &&
          entry.level === level &&
          entry.message === safeMsg
        ) {
          entry.count += 1;
          entry.lastTsMs = now;
          deduplicated = true;
          this.scheduleDedupFlushSweep();
          break;
        }
      }

      if (!deduplicated) {
        // Если новая запись выталкивает 16-ю с конца из lookback-окна — сбрасываем её "repeat": N в Rust
        if (this.ringBuffer.length >= 16) {
          const leaving = this.ringBuffer[this.ringBuffer.length - 16];
          if (leaving && !leaving.dedupClosed) {
            const p = this.flushEntryRepeatToRust(leaving, true);
            if (p) void p;
          }
        }

        this.ringBuffer.push({
          tsMs: now,
          lastTsMs: now,
          tag,
          level,
          message: safeMsg,
          count: 1,
          flushedCount: 1,
          dedupClosed: false,
        });

        // Отправляем IPC appendBlackBoxLog только для неподавленных записей (Audit 7.5)
        if (isTauriRuntime()) {
          void appendBlackBoxLog(tag, level, safeMsg);
        }
      }
    } catch {
      // Телеметрия никогда не ломает основной поток
    }
  }

  public logApp(level: BlackBoxLevel, message: string): void {
    this.log("APP", level, message);
  }

  public logUpdater(level: BlackBoxLevel, message: string): void {
    this.log("UPDATER", level, message);
  }

  public logVoice(level: BlackBoxLevel, message: string): void {
    this.log("VOICE", level, message);
  }

  public logNostr(level: BlackBoxLevel, message: string): void {
    this.log("NOSTR", level, message);
  }

  public logFriends(level: BlackBoxLevel, message: string): void {
    this.log("FRIENDS", level, message);
  }

  public logRustCapture(level: BlackBoxLevel, message: string): void {
    this.log("RUST-CAPTURE", level, message);
  }

  public logRustAudio(level: BlackBoxLevel, message: string): void {
    this.log("RUST-AUDIO", level, message);
  }

  public logWebRtcNet(level: BlackBoxLevel, message: string): void {
    this.log("WEBRTC-NET", level, message);
  }

  public logPerf(level: BlackBoxLevel, message: string): void {
    this.log("PERF", level, message);
  }

  public setAppStateProvider(
    provider: (() => DiagnosticAppState) | null
  ): void {
    this.appStateProvider = provider;
  }

  /**
   * Сохраняется для обратной совместимости: записывает только целевые системные
   * вехи (не клики UI!), направляя их в соответствующий слой Чёрного ящика v2.
   */
  public addBreadcrumb(action: string): void {
    const clean = scrubSensitiveSecrets(action).trim();
    if (!clean || clean.startsWith("ui:")) return;
    if (clean.startsWith("nostr:")) {
      this.log("NOSTR", "INFO", clean.slice("nostr:".length).trim());
    } else if (clean.startsWith("friends:")) {
      this.log("FRIENDS", "INFO", clean.slice("friends:".length).trim());
    } else {
      this.log("APP", "INFO", clean);
    }
  }

  private isForegroundForUiPerf(): boolean {
    if (this.windowObscured) return false;
    if (typeof document !== "undefined" && document.hidden) return false;
    return true;
  }

  private readonly onUiPerfRaf = (): void => {
    this.uiPerfRafId = null;
    if (!this.callTelemetryActive || !this.isForegroundForUiPerf()) return;
    this.uiPerfRafFrames += 1;
    if (
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function"
    ) {
      this.uiPerfRafId = window.requestAnimationFrame(this.onUiPerfRaf);
    }
  };

  /**
   * Запускает короткое 1-секундное окно замера UI FPS раз в 10 секунд строго на переднем плане
   * вместо непрерывного 144–240 Гц requestAnimationFrame (Audit 2.5).
   */
  private runOneSecondUiFpsBurst(onComplete?: () => void): void {
    this.stopUiPerfRaf();
    if (!this.callTelemetryActive || !this.isForegroundForUiPerf()) {
      this.uiPerfLastSampledFps = 0;
      onComplete?.();
      return;
    }
    this.uiPerfRafFrames = 0;
    this.uiPerfWindowStartMs =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    if (
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function"
    ) {
      this.uiPerfRafId = window.requestAnimationFrame(this.onUiPerfRaf);
      this.uiPerfBurstTimer = window.setTimeout(() => {
        this.uiPerfBurstTimer = null;
        const now =
          typeof performance !== "undefined" ? performance.now() : Date.now();
        const elapsedSec = Math.max(
          0.25,
          (now - this.uiPerfWindowStartMs) / 1_000
        );
        this.uiPerfLastSampledFps = this.isForegroundForUiPerf()
          ? Math.round((this.uiPerfRafFrames / elapsedSec) * 10) / 10
          : 0;
        this.stopUiPerfRaf();
        onComplete?.();
      }, 1_000);
    } else {
      this.uiPerfLastSampledFps = 0;
      onComplete?.();
    }
  }

  private stopUiPerfRaf(): void {
    if (this.uiPerfBurstTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.uiPerfBurstTimer);
      this.uiPerfBurstTimer = null;
    }
    if (this.uiPerfRafId !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(this.uiPerfRafId);
      this.uiPerfRafId = null;
    }
  }

  private readonly handleUiPerfVisibilityChange = (): void => {
    if (!this.callTelemetryActive) return;
    if (!this.isForegroundForUiPerf()) {
      this.stopUiPerfRaf();
    }
  };

  private sampleWebView2Metrics(
    resetWindow: boolean
  ): WebView2FrontendPerfMetrics {
    const domNodes =
      typeof document !== "undefined"
        ? document.getElementsByTagName("*").length
        : 0;

    let jsHeapMb: number | null = null;
    if (typeof performance !== "undefined") {
      const mem = (performance as PerformanceWithMemory).memory;
      const usedBytes = mem?.usedJSHeapSize;
      if (
        typeof usedBytes === "number" &&
        Number.isFinite(usedBytes) &&
        usedBytes >= 0
      ) {
        jsHeapMb = Math.round((usedBytes / (1024 * 1024)) * 10) / 10;
      }
    }

    const uiFps = this.isForegroundForUiPerf() ? this.uiPerfLastSampledFps : 0;

    if (resetWindow) {
      this.uiPerfRafFrames = 0;
    }

    return { domNodes, jsHeapMb, uiFps };
  }

  private flushWebView2Metrics(resetWindow: boolean): void {
    if (!this.callTelemetryActive) return;
    try {
      const sample = this.sampleWebView2Metrics(resetWindow);
      if (isTauriRuntime()) {
        void reportWebView2PerfMetrics(sample);
      } else if (resetWindow) {
        const callState = this.appStateProvider?.().call;
        const trigger =
          callState === "streaming"
            ? "periodic_stream_10s"
            : "periodic_call_10s";
        const heapStr =
          sample.jsHeapMb !== null ? sample.jsHeapMb.toFixed(1) : "n/a";
        this.logPerf(
          "INFO",
          `trigger=${trigger} | dom_nodes=${sample.domNodes} js_heap_mb=${heapStr} ui_fps=${sample.uiFps.toFixed(1)}`
        );
      }
    } catch {
      // Телеметрия WebView2 никогда не прерывает звонок
    }
  }

  public startCallTelemetry(): void {
    if (this.callTelemetryActive) return;
    this.callTelemetryActive = true;
    void this.ensureHardwareProfileLoaded();
    this.uiPerfRafFrames = 0;
    this.uiPerfLastSampledFps = 0;
    this.uiPerfWindowStartMs =
      typeof performance !== "undefined" ? performance.now() : Date.now();

    if (typeof document !== "undefined" && !this.uiPerfVisibilityBound) {
      document.addEventListener(
        "visibilitychange",
        this.handleUiPerfVisibilityChange
      );
      this.uiPerfVisibilityBound = true;
    }

    if (typeof window !== "undefined") {
      this.uiPerfWarmupTimer = window.setTimeout(() => {
        this.uiPerfWarmupTimer = null;
        this.runOneSecondUiFpsBurst(() => this.flushWebView2Metrics(false));
      }, WEBVIEW2_PERF_WARMUP_MS);
    }

    this.uiPerfTicker = startBackgroundInterval(() => {
      this.runOneSecondUiFpsBurst(() => this.flushWebView2Metrics(true));
    }, WEBVIEW2_PERF_INTERVAL_MS);
  }

  public stopCallTelemetry(): void {
    if (!this.callTelemetryActive) return;
    this.callTelemetryActive = false;
    this.stopUiPerfRaf();

    if (this.uiPerfWarmupTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.uiPerfWarmupTimer);
      this.uiPerfWarmupTimer = null;
    }
    if (this.uiPerfTicker !== null) {
      this.uiPerfTicker.stop();
      this.uiPerfTicker = null;
    }
    if (typeof document !== "undefined" && this.uiPerfVisibilityBound) {
      document.removeEventListener(
        "visibilitychange",
        this.handleUiPerfVisibilityChange
      );
      this.uiPerfVisibilityBound = false;
    }
    this.uiPerfRafFrames = 0;
    if (isTauriRuntime()) {
      void reportWebView2PerfMetrics(null);
    }
  }

  public logEvent(
    type: string,
    payload: Record<string, unknown> = {},
    anomaly = false
  ): void {
    const tag = inferTagFromCategory(type);
    const upperType = type.toUpperCase();
    const isAutoRecovery = AUTO_RECOVERY_WARN_EVENTS.has(upperType);
    const level: BlackBoxLevel = isAutoRecovery
      ? "WARN"
      : anomaly || upperType.includes("ERROR") || upperType.includes("FAILED")
        ? "ERROR"
        : upperType.includes("WARN") ||
            upperType.includes("DEGRADED") ||
            upperType.includes("DISCONNECT") ||
            upperType.includes("TIMEOUT")
          ? "WARN"
          : "INFO";
    const detailsText = formatDetailsInline(payload);
    this.log(tag, level, `${type}${detailsText}`);
  }

  public logError(
    category: string,
    errorOrMessage: unknown,
    details?: Record<string, unknown>
  ): void {
    const tag = inferTagFromCategory(category);
    const message = formatDiagnosticError(errorOrMessage);
    const stack =
      errorOrMessage instanceof Error
        ? extractShortStack(errorOrMessage.stack)
        : undefined;
    const mergedDetails =
      stack && (!details || !("stack" in details))
        ? { ...(details ?? {}), stack }
        : details;
    const detailsText = formatDetailsInline(mergedDetails);
    this.log(tag, "ERROR", `${category}: ${message}${detailsText}`);
  }

  public logClipboardError(
    operation: "read" | "write" | "read_paste" | "check",
    context: string,
    error: unknown,
    details?: Record<string, unknown>
  ): void {
    const reason = formatDiagnosticError(error);
    const detailsText = formatDetailsInline({
      op: operation,
      context,
      ...(details ?? {}),
    });
    this.log("APP", "ERROR", `CLIPBOARD_ERROR: ${reason}${detailsText}`);
  }

  public logUiActionError(
    action: string,
    error: unknown,
    details?: Record<string, unknown>
  ): void {
    const tag = inferTagFromCategory(action);
    const reason = formatDiagnosticError(error);
    const detailsText = formatDetailsInline(details);
    this.log(tag, "ERROR", `${action}: ${reason}${detailsText}`);
  }

  public logPresenceMismatch(
    reason: string,
    details?: Record<string, unknown>
  ): void {
    const detailsText = formatDetailsInline(details);
    this.log("FRIENDS", "WARN", `Presence mismatch (${reason})${detailsText}`);
  }

  public buildLocalReportSync(): string {
    const now = Date.now();
    const cutoff = now - RING_WINDOW_MS;
    const hw = this.hwProfile;
    const osText =
      hw?.osVersion ||
      (typeof navigator !== "undefined" ? navigator.platform : "Windows");
    const cpuText = hw
      ? `${hw.cpuModel} (${hw.cpuCores} cores) | RAM: ${hw.ramTotalMb} MB`
      : "Windows Desktop Runtime";
    const gpuText =
      hw?.gpuDrivers && hw.gpuDrivers.length > 0
        ? hw.gpuDrivers.join(" | ")
        : hw && hw.gpuAdapters.length > 0
          ? hw.gpuAdapters.join(" | ")
          : this.webglRenderer;
    const hagsText = hw?.hagsStatus || null;
    const monitorsText =
      hw?.monitors && hw.monitors.length > 0 ? hw.monitors.join(" | ") : null;
    const outs =
      hw?.audioOutputs && hw.audioOutputs.length > 0
        ? hw.audioOutputs.join(", ")
        : this.browserAudioSummary.outputs.join(", ") || "N/A";
    const ins =
      hw?.audioInputs && hw.audioInputs.length > 0
        ? hw.audioInputs.join(", ")
        : this.browserAudioSummary.inputs.join(", ") || "N/A";

    const stateLine = (() => {
      try {
        const st = this.appStateProvider?.();
        return st ? `State: window=${st.window} | call=${st.call}` : null;
      } catch {
        return null;
      }
    })();

    const lines: string[] = [
      `=== Andromeda Black Box v2 Report (v${this.appVersion}) ===`,
      `Generated (UTC): ${formatUtcStamp(now)}`,
      `OS: ${osText}`,
      `CPU: ${cpuText}`,
      `GPU: ${gpuText}`,
      ...(hagsText ? [`HAGS: ${hagsText}`] : []),
      ...(monitorsText ? [`Monitors: ${monitorsText}`] : []),
      `Audio Outputs: ${outs}`,
      `Audio Inputs: ${ins}`,
      ...(stateLine ? [stateLine] : []),
      "------------------------------------------------------------",
    ];
    const headerCount = lines.length;

    for (const entry of this.ringBuffer) {
      if (entry.lastTsMs < cutoff) continue;
      const ts = formatUtcHmsMs(entry.tsMs);
      const suffix = entry.count > 1 ? ` (x${entry.count})` : "";
      lines.push(
        `${ts} [${entry.tag}] [${entry.level}] ${entry.message}${suffix}`
      );
    }

    if (lines.length === headerCount) {
      lines.push(
        `${formatUtcHmsMs(now)} [APP] [INFO] No diagnostic events recorded in the last 15 minutes.`
      );
    }

    return scrubSensitiveSecrets(lines.join("\n"));
  }

  /**
   * Возвращает единый хронологический plain-text отчёт «Чёрного ящика v3»
   * (Rust собирает и очищает отчёт за один проход без повторного скраббинга в JS, Audit 7.5).
   */
  public async buildBlackBoxReport(): Promise<string> {
    if (isTauriRuntime()) {
      await this.flushAllPendingJsRepeats();
      const rustReport = await getBlackBoxReport();
      if (rustReport && rustReport.trim().length > 0) {
        return rustReport;
      }
      await this.ensureHardwareProfileLoaded();
    }
    return this.buildLocalReportSync();
  }

  /**
   * Сохраняет отчёт Чёрного ящика v3 в `.txt` (UTF-8 без BOM):
   * в Tauri сборка и однопроходный скраббинг выполняются целиком в Rust без прогона через JS (Audit 7.5).
   */
  public async exportTextReport(): Promise<string> {
    if (isTauriRuntime()) {
      await this.flushAllPendingJsRepeats();
      return exportBlackBoxTxt();
    }
    const report = this.buildLocalReportSync();
    const fileName = `Andromeda-BlackBox-v${this.appVersion}-${formatUtcStamp(Date.now())}.txt`;
    if (typeof document !== "undefined" && typeof Blob !== "undefined") {
      const blob = new Blob([report], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    }
    return fileName;
  }

  public async exportZipArchive(label?: string): Promise<string> {
    if (isTauriRuntime()) {
      // В Tauri сборка отчёта, однопроходный скраббинг и упаковка .zip выполняются целиком в Rust (Audit 7.5).
      await this.flushAllPendingJsRepeats();
      return exportBlackBoxZip(label);
    }
    const report = this.buildLocalReportSync();
    return exportBlackBoxZip(label, report);
  }

  public dispose(): void {
    try {
      void this.flushAllPendingJsRepeats();
      this.stopCallTelemetry();
      for (const fn of this.cleanupHooks) {
        try {
          fn();
        } catch {
          // Игнорируем
        }
      }
      this.cleanupHooks = [];
      this.appStateProvider = null;
      this.started = false;
    } catch {
      // Игнорируем
    }
  }
}

export const blackBox = new UniversalBlackBoxV2();
