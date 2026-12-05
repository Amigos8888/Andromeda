import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const pkg = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8")
) as { version?: string };

export default defineConfig({
  plugins: [react()],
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
