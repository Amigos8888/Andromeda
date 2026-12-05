import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const pkg = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8")
) as { version?: string };

const RNNOISE_WASM_SPECIFIER = "@shiguredo/rnnoise-wasm/rnnoise.wasm?url";
const RNNOISE_WASM_VIRTUAL_ID = "\0rnnoise-wasm-url";
const RNNOISE_WASM_DEV_ROUTE = "/@rnnoise/rnnoise.wasm";

let cachedRnnoiseWasmBytes: Buffer | null = null;

function extractRnnoiseWasmBytes(): Buffer {
  if (cachedRnnoiseWasmBytes) {
    return cachedRnnoiseWasmBytes;
  }
  const pkgEntry = resolve(
    process.cwd(),
    "node_modules/@shiguredo/rnnoise-wasm/dist/rnnoise.js"
  );
  const source = readFileSync(pkgEntry, "utf8");
  const match = source.match(/AGFzbQ[A-Za-z0-9+/=]{100,}/);
  if (!match) {
    throw new Error(
      `[rnnoise-wasm-asset] Failed to locate embedded WASM payload in ${pkgEntry}`
    );
  }
  cachedRnnoiseWasmBytes = Buffer.from(match[0], "base64");
  return cachedRnnoiseWasmBytes;
}

/**
 * Извлекает бинарный WASM RNNoise (~3.6 МБ) из base64-обёртки `@shiguredo/rnnoise-wasm`
 * в отдельный `.wasm` ассет (`?url`), чтобы AudioWorklet не тащил 4.8 МБ JS-бандла
 * и компилировал модуль один раз через `WebAssembly.compileStreaming`.
 */
function rnnoiseWasmAssetPlugin(): Plugin {
  let isBuild = false;
  return {
    name: "andromeda-rnnoise-wasm-asset",
    enforce: "pre",
    configResolved(config) {
      isBuild = config.command === "build";
    },
    resolveId(id) {
      if (id === RNNOISE_WASM_SPECIFIER) {
        return RNNOISE_WASM_VIRTUAL_ID;
      }
      return null;
    },
    load(id) {
      if (id !== RNNOISE_WASM_VIRTUAL_ID) {
        return null;
      }
      if (!isBuild) {
        return `export default ${JSON.stringify(RNNOISE_WASM_DEV_ROUTE)};`;
      }
      const refId = this.emitFile({
        type: "asset",
        name: "rnnoise.wasm",
        source: extractRnnoiseWasmBytes(),
      });
      return `export default import.meta.ROLLUP_FILE_URL_${refId};`;
    },
    configureServer(server) {
      server.middlewares.use(RNNOISE_WASM_DEV_ROUTE, (_req, res) => {
        const bytes = extractRnnoiseWasmBytes();
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/wasm");
        res.setHeader("Content-Length", String(bytes.byteLength));
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        res.end(bytes);
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), rnnoiseWasmAssetPlugin()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version ?? "4.1.0"),
  },
  clearScreen: false,
  worker: {
    format: "es",
  },
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: {
    target: "es2022",
    minify: "esbuild",
    sourcemap: false,
    cssCodeSplit: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return;
          if (
            id.includes("node_modules/react/") ||
            id.includes("node_modules/react-dom/") ||
            id.includes("node_modules/scheduler/") ||
            id.includes("node_modules/zustand/")
          ) {
            return "react-vendor";
          }
          if (
            id.includes("node_modules/nostr-tools/") ||
            id.includes("node_modules/@noble/") ||
            id.includes("node_modules/@scure/")
          ) {
            return "nostr-vendor";
          }
          if (id.includes("node_modules/lucide-react/")) {
            return "lucide-vendor";
          }
          if (id.includes("node_modules/@tauri-apps/")) {
            return "tauri-vendor";
          }
        },
      },
    },
  },
});
