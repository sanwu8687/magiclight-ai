import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Surface the package version to the app (About pane) without hardcoding it.
const pkg = JSON.parse(
  readFileSync(fileURLToPath(new URL("./package.json", import.meta.url)), "utf8"),
) as { version: string };

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  // Tauri dev server expects a fixed port; harmless for plain web build.
  server: {
    port: 1420,
    strictPort: true,
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          const norm = id.replace(/\\/g, "/");
          if (norm.includes("/node_modules/")) {
            if (norm.includes("lucide-react")) return "vendor-icons";
            if (norm.includes("@tauri-apps")) return "vendor-tauri";
            if (norm.includes("/react-dom/") || norm.includes("/react/") || norm.includes("/zustand/")) {
              return "vendor-react";
            }
          }
          if (norm.includes("/src/components/motion/")) {
            return "feature-motion";
          }
          return undefined;
        },
      },
    },
  },
  clearScreen: false,
});
