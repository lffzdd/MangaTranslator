import type { Config } from "@react-router/dev/config";
export default {
  // Tauri packages the client as static assets; the Python FastAPI process
  // remains the local translation backend.
  ssr: false,
} satisfies Config;
