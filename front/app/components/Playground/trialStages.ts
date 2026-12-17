import type { TranslationSettings } from "@/types";
import type { StageId } from "@/pipeline/stages";
import { SETTING_GROUPS, changedKeys } from "@/screens/settings/schema";

/** The steps a trial runs, in order, with the engine phases that make them up. */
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

export const stageOfPhase = (phase: string): StageId | null => RUN_STEPS.find((step) => step.phases.includes(phase))?.stage ?? null;

/**
 * The engine's name for each step a trial can be rerun from (the steps before
 * it are reused) or stop after (the trial can be continued later).
 */
export const ENGINE_STAGE: Partial<Record<StageId, string>> = {
  detect: "detection",
  ocr: "ocr",
  merge: "merge",
  translate: "translation",
  mask: "mask",
  inpaint: "inpainting",
  render: "render",
};
export const STAGE_ORDER = RUN_STEPS.map(({ stage }) => stage);
export const STOP_STAGES = STAGE_ORDER.slice(1, -1);

/**
 * The earliest step a change of settings affects, or null when nothing that
 * changes the picture differs (运行速度 settings never do).
 */
export function firstAffectedStage(settings: TranslationSettings, previous: TranslationSettings): StageId | null {
  const changed = changedKeys(settings, previous);
  let first: StageId | null = null;
  for (const group of SETTING_GROUPS) {
    if (!group.stage || !group.rows.some((row) => changed.has(row.key))) continue;
    if (first === null || STAGE_ORDER.indexOf(group.stage) < STAGE_ORDER.indexOf(first)) first = group.stage;
  }
  return first;
}
