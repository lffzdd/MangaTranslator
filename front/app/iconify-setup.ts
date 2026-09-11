/**
 * Pre-register the Carbon icon set so Iconify works offline in the Tauri
 * production build (no CDN fetch needed at runtime).
 *
 * Must be imported before any <Icon /> usage — see root.tsx.
 */
import { addCollection } from "@iconify/react";
import carbon from "@iconify-json/carbon/icons.json";

// Cast needed because the JSON type and Iconify's IconifyJSON type differ
// only in optional metadata fields; the data itself is fully compatible.
addCollection(carbon as Parameters<typeof addCollection>[0]);
