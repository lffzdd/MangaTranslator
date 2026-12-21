import type { FileStatus, QueuedFile, StatusKey } from "@/types";
import type { StageId } from "@/pipeline/stages";
import { RUN_STEPS, stageOfStatus, stepIndex, stepName } from "@/pipeline/runSteps";
import { pageBucket } from "@/utils/pageStatus";
import { fetchStatusText } from "@/utils/fetchStatusText";
import { L } from "@/i18n";

export interface LivePage {
  index: number;
  status: StatusKey;
  /** The step the page is on (RUN_STEPS), or null before it reaches one. */
  stage: StageId | null;
  /** What the page is doing, e.g. 「文本检测」. */
  step: string;
  /** Model download line with size and percentage, when the page waits on one. */
  download: string | null;
}

/** Pages that are being worked on right now, in page order. */
export function livePages(files: QueuedFile[], statuses: Map<string, FileStatus>): LivePage[] {
  const pages: LivePage[] = [];
  files.forEach((file, index) => {
    const status = statuses.get(file.id);
    if (!status?.status || pageBucket(status.status) !== "active") return;
    const stage = stageOfStatus(status.status);
    const download =
      status.status === "model_download" ? fetchStatusText(status.status, status.progress, null, null) : null;
    pages.push({ index, status: status.status, stage, step: stage ? stepName(stage) : L("处理中", "Processing"), download });
  });
  return pages;
}

/** How many live pages sit in each step of RUN_STEPS. */
export function stageCounts(pages: LivePage[]): number[] {
  return RUN_STEPS.map((step) => pages.filter((page) => page.stage === step.stage).length);
}

/** 1-based step number of a working page in RUN_STEPS, or 0 when it is not in a step yet. */
export function stepNumber(page: LivePage): number {
  return page.stage ? stepIndex(page.stage) + 1 : 0;
}
