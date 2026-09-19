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
  server: {
    fs: {
      allow: [frontRoot, path.join(repoRoot, "resources")],
    },
  },
});
