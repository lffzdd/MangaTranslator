import path from "node:path";
import { fileURLToPath } from "node:url";
import { reactRouter } from "@react-router/dev/vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";

const frontRoot = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = path.resolve(frontRoot, "..");

export default defineConfig({
  plugins: [tailwindcss(), reactRouter(), tsconfigPaths()],
  resolve: {
    alias: {
      "@resources": path.join(repoRoot, "resources"),
    },
  },
  // Pre-bundle every runtime dependency at start-up. Some are only reached
  // through lazy imports (Tauri calls, export, archives); found later, Vite
  // re-bundles them and reloads the page ("optimized dependencies changed").
  optimizeDeps: {
    include: [
      "react",
      "react-dom",
      "react-dom/client",
      "react-router",
      "@iconify/react",
      "@heroicons/react/20/solid",
      "@tauri-apps/api/core",
      "@tauri-apps/plugin-dialog",
      "fflate",
    ],
  },
  server: {
    fs: {
      allow: [frontRoot, path.join(repoRoot, "resources")],
    },
  },
});
