import type { StatusKey } from "@/types";
import { STAGE_BY_ID, type StageId } from "./stages";

/**
 * The steps a page goes through, in order, with the engine phases that make
 * them up. Every view that says which step a page is on uses this list: the
 * page cards, the progress map, the task bar, proofreading and the lab.
 */
export const RUN_STEPS: Array<{ stage: StageId; phases: string[] }> = [
  { stage: "prepare", phases: ["decode", "preprocessing"] },
  { stage: "detect", phases: ["detection"] },
  { stage: "ocr", phases: ["ocr"] },
  { stage: "merge", phases: ["text_merge"] },
  { stage: "translate", phases: ["translation"] },
  { stage: "mask", phases: ["mask"] },
  { stage: "inpaint", phases: ["inpainting"] },
  { stage: "render", phases: ["rendering"] },
];

export const stageOfPhase = (phase: string): StageId | null =>
  RUN_STEPS.find((step) => step.phases.includes(phase))?.stage ?? null;

/** The step of a page's stored status (pages loaded from the engine speak StatusKey). */
const STAGE_OF_STATUS: Partial<Record<NonNullable<StatusKey>, StageId>> = {
  running_pre_translation_hooks: "prepare",
  model_download: "prepare",
  detection: "detect",
  ocr: "ocr",
  textline_merge: "merge",
  translating: "translate",
  "mask-generation": "mask",
  inpainting: "inpaint",
  upscaling: "render",
  rendering: "render",
};

export const stageOfStatus = (status: StatusKey | undefined): StageId | null =>
  (status && STAGE_OF_STATUS[status]) || null;

/** 0-based position of a step in RUN_STEPS. */
export const stepIndex = (stage: StageId): number => RUN_STEPS.findIndex((step) => step.stage === stage);

/** A step's name for a page while it runs. */
export function stepName(stage: StageId): string {
  if (stage === "prepare") return "读图、准备模型";
  return STAGE_BY_ID[stage].name;
}

/** A step this long is called out: the page may be stuck rather than slow. */
export const SLOW_STEP_MS = 30_000;
