import { isAndroidPlatform } from "../mobile/platform";
import {
  appendDiagnosticEvent,
  getHardwareProfile,
  isTauriRuntime,
} from "../../services/tauriBridge";

const NSEC_PATTERN = /nsec1[0-9a-z]{20,}/gi;
const SENSITIVE_KEY_PATTERN =
  /(nsec|secret|password|credential|token|privatekey|chattext|messagebody)/i;

const LAG_FRAME_THRESHOLD_MS = 120;
const LOW_FPS_THRESHOLD = 30;
const LAG_REPORT_COOLDOWN_MS = 5_000;
const TELEMETRY_INTERVAL_MS = 5_000;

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
  if (typeof window === "undefined" || typeof requestAnimationFrame !== "function") {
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

class BlackBoxDiagnostics {
  private started = false;
  private rafId: number | null = null;
  private telemetryTimer: number | null = null;
  private lastLagReportAt = 0;
  private recentErrors: Array<Record<string, unknown>> = [];
  private cleanupHooks: Array<() => void> = [];
  private telemetryCollector:
    | (() => Promise<DiagnosticTelemetrySnapshot | null>)
    | null = null;

  public start(appVersion: string): void {
    if (this.started) return;
    this.started = true;

    const onWindowError = (event: ErrorEvent) => {
      this.logError("WINDOW_ERROR", event.message || "Unhandled error", {
        filename: event.filename,
        lineno: event.lineno,
        colno: event.colno,
      });
    };

    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      const reason =
        event.reason instanceof Error
          ? `${event.reason.name}: ${event.reason.message}`
          : String(event.reason);
      this.logError("UNHANDLED_REJECTION", reason);
    };

    window.addEventListener("error", onWindowError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);
    this.cleanupHooks.push(
      () => window.removeEventListener("error", onWindowError),
      () =>
        window.removeEventListener("unhandledrejection", onUnhandledRejection)
    );

    if (!isAndroidPlatform()) {
      void this.emitHardwareProfile(appVersion);
      this.startUiLagMonitor();
    }
  }

  public setTelemetryCollector(
    collector: (() => Promise<DiagnosticTelemetrySnapshot | null>) | null
  ): void {
    this.telemetryCollector = collector;
  }

  public startCallTelemetry(): void {
    if (isAndroidPlatform()) return;
    if (this.telemetryTimer !== null) return;
    this.telemetryTimer = window.setInterval(() => {
      void this.collectAndWriteTelemetry();
    }, TELEMETRY_INTERVAL_MS);
  }

  public stopCallTelemetry(): void {
    if (this.telemetryTimer !== null) {
      window.clearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
    }
  }

  public logEvent(
    type: string,
    payload: Record<string, unknown> = {},
    anomaly = false
  ): void {
    const entry: Record<string, unknown> = {
      type,
      ts: new Date().toISOString(),
      ...(anomaly ? { ANOMALY: true } : {}),
      ...(sanitizeValue(payload) as Record<string, unknown>),
    };

    if (anomaly || type.includes("ERROR")) {
      this.recentErrors.push(entry);
      if (this.recentErrors.length > 50) {
        this.recentErrors.shift();
      }
    }

    if (isTauriRuntime() && !isAndroidPlatform()) {
      void appendDiagnosticEvent(entry);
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

  public dispose(): void {
    this.stopCallTelemetry();
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    for (const fn of this.cleanupHooks) {
      fn();
    }
    this.cleanupHooks = [];
    this.started = false;
  }

  private async emitHardwareProfile(appVersion: string): Promise<void> {
    const [rustHw, audioDevices, refreshHz] = await Promise.all([
      getHardwareProfile(),
      enumerateAudioDeviceSummary(),
      estimateRefreshRateHz(),
    ]);
    const webgl = detectWebGlRenderer();
    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    const screenW =
      typeof window !== "undefined" && window.screen
        ? Math.round(window.screen.width * dpr)
        : 0;
    const screenH =
      typeof window !== "undefined" && window.screen
        ? Math.round(window.screen.height * dpr)
        : 0;

    this.logEvent("HARDWARE_PROFILE", {
      appVersion: rustHw?.appVersion || appVersion,
      os: rustHw?.os || navigator.platform || "unknown",
      osVersion: rustHw?.osVersion || navigator.userAgent,
      cpuModel: rustHw?.cpuModel || "unknown",
      cpuCores:
        rustHw?.cpuCores ||
        (typeof navigator !== "undefined" ? navigator.hardwareConcurrency : 0),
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
    });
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

    const tick = (now: number) => {
      this.rafId = requestAnimationFrame(tick);

      if (document.hidden) {
        lastFrameTs = now;
        fpsWindowStart = now;
        framesInWindow = 0;
        return;
      }

      const deltaMs = now - lastFrameTs;
      lastFrameTs = now;
      framesInWindow += 1;

      const windowMs = now - fpsWindowStart;
      let measuredFps: number | null = null;
      if (windowMs >= 1_000) {
        measuredFps = Math.round((framesInWindow * 1_000) / windowMs);
        fpsWindowStart = now;
        framesInWindow = 0;
      }

      const isFreeze = deltaMs > LAG_FRAME_THRESHOLD_MS;
      const isLowFps = measuredFps !== null && measuredFps < LOW_FPS_THRESHOLD;

      if (
        (isFreeze || isLowFps) &&
        now - this.lastLagReportAt >= LAG_REPORT_COOLDOWN_MS
      ) {
        this.lastLagReportAt = now;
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

    this.rafId = requestAnimationFrame(tick);
  }

  private async collectAndWriteTelemetry(): Promise<void> {
    if (!this.telemetryCollector) return;
    try {
      const snapshot = await this.telemetryCollector();
      if (!snapshot || (!snapshot.inCall && !snapshot.screenSharing)) return;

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
          if (peer.outboundVideo.fps > 0 && peer.outboundVideo.fps < 25) {
            anomalies.push(`outbound_low_fps_${peer.outboundVideo.fps}`);
          }
          if (
            peer.outboundVideo.qualityLimitationReason &&
            peer.outboundVideo.qualityLimitationReason !== "none"
          ) {
            anomalies.push(
              `quality_limit_${peer.outboundVideo.qualityLimitationReason}`
            );
          }
          if (peer.outboundVideo.codec === "VP8") {
            anomalies.push("outbound_codec_vp8_fallback");
          }
        }
        if (peer.inboundVideo) {
          if (peer.inboundVideo.fps > 0 && peer.inboundVideo.fps < 25) {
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
