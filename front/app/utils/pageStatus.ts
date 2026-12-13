import type { StatusKey } from "@/types";

/**
 * The engine stores and streams its own phase names ("translation", "mask",
 * "running", ...). The UI speaks StatusKey. Both the live SSE stream and pages
 * loaded from the engine must go through this one mapping, otherwise a page
 * looks different after re-opening a volume than it did a moment before.
 */
const ENGINE_PHASE_TO_STATUS: Record<string, Exclude<StatusKey, null>> = {
  queued: "pending",
  paused: "pending",
  // "running" is the engine admitting a page into a concurrency slot; the page
  // may still wait in a stage queue before any model touches it.
  running: "running_pre_translation_hooks",
  preprocessing: "running_pre_translation_hooks",
  detection: "detection",
  ocr: "ocr",
  text_merge: "textline_merge",
  translation: "translating",
  mask: "mask-generation",
  inpainting: "inpainting",
  upscaling: "upscaling",
  rendering: "rendering",
  model_download: "model_download",
};

const KNOWN_STATUSES = new Set<string>([
  "upload",
  "pending",
  "running_pre_translation_hooks",
  "model_download",
  "detection",
  "ocr",
  "textline_merge",
  "mask-generation",
  "inpainting",
  "upscaling",
  "translating",
  "rendering",
  "finished",
  "interrupted",
  "error",
  "error-upload",
  "error-lang",
  "error-translating",
  "error-too-large",
  "error-disconnect",
]);

/** Map an engine phase or stored page status onto the UI's StatusKey. */
export function normalizePageStatus(raw: string | null | undefined): StatusKey {
  if (!raw) return null;
  if (KNOWN_STATUSES.has(raw)) return raw as StatusKey;
  if (raw in ENGINE_PHASE_TO_STATUS) return ENGINE_PHASE_TO_STATUS[raw];
  if (raw.startsWith("error")) return "error";
  // An unknown phase is still a page inside the pipeline.
  return "running_pre_translation_hooks";
}

export type PageBucket = "finished" | "error" | "waiting" | "active";

/**
 * Which of the four groups a page belongs to. The filter tabs, the counters
 * and the page cards all use this, so they can never disagree.
 * - waiting: not started, queued, or left over from an interrupted run
 * - active: inside the pipeline (or parked there while the job is paused)
 */
export function pageBucket(status: StatusKey | undefined): PageBucket {
  if (status === "finished") return "finished";
  if (status && status.startsWith("error")) return "error";
  if (!status || status === "pending" || status === "interrupted") return "waiting";
  return "active";
}
