let cachedRenderer: string | null | undefined;

/**
 * Однократно определяет имя GPU-рендерера через WebGL (`UNMASKED_RENDERER_WEBGL`)
 * с немедленным освобождением контекста (`WEBGL_lose_context`) без утечки ресурсов WebView2.
 */
export function detectWebGlRenderer(): string | null {
  if (cachedRenderer !== undefined) {
    return cachedRenderer;
  }
  if (typeof document === "undefined") {
    cachedRenderer = null;
    return null;
  }
  try {
    const canvas = document.createElement("canvas");
    const gl =
      canvas.getContext("webgl2") ??
      canvas.getContext("webgl") ??
      (canvas.getContext("experimental-webgl") as WebGLRenderingContext | null);
    if (!gl) {
      cachedRenderer = null;
      return null;
    }
    const debugInfo = gl.getExtension("WEBGL_debug_renderer_info");
    const raw = debugInfo
      ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)
      : gl.getParameter(gl.RENDERER);
    const loseExt = gl.getExtension("WEBGL_lose_context");
    loseExt?.loseContext();
    cachedRenderer =
      typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
    return cachedRenderer;
  } catch {
    cachedRenderer = null;
    return null;
  }
}
