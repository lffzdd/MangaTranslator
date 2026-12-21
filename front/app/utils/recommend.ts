/**
 * Settings for a machine, worked out from memory without a test run.
 *
 * What one page needs at each step depends on the model and the image size,
 * not on the machine, so it was measured once (on an M-series Mac, see
 * MEASURED) and holds for others. What differs between machines is how much
 * memory there is to share out; the engine gets the same share it budgets
 * for itself at run time (server/memory_budget.py), so a recommendation that
 * fits here also fits there.
 */

import { L } from "@/i18n";
import { AUTO_BATCH_CAP } from "./pipelineLimits";

const GB = 1024 ** 3;

/** Mirrors server/memory_budget.py. */
export const ENGINE_SHARE = 0.6;
/** The share by 显存模式: 全速 is for a machine left to translating. */
const ENGINE_SHARES: Record<string, number> = {
  auto: ENGINE_SHARE,
  low: ENGINE_SHARE,
  high: 0.85,
};

export function engineShare(vramProfile?: string | null): number {
  return (
    ENGINE_SHARES[String(vramProfile ?? "auto").toLowerCase()] ?? ENGINE_SHARE
  );
}
const CACHE_KEEP = 0.1;

/**
 * Measured 2026-12-14 on this Mac with enlarged 2400×3400 pages: growth of the
 * GPU driver's memory during each step, the cache emptied first (so the blocks
 * a step allocates and frees on the way count too). Memory grows with the
 * image's area, so each step is a fixed part plus a part per megapixel of the
 * size it works at; values are rounded up.
 */
export const MEASURED = {
  /**
   * The engine's own memory once it has done a few pages, by macOS's count
   * (phys_footprint): about 3 GB, native caches outside Python included.
   */
  process: 3.0 * GB,
  /** Detection, OCR and inpainting weights together, once loaded. */
  weights: 0.7 * GB,
  /**
   * Working memory of the CPU steps (decode, merge, mask, render), each of
   * which works on a few pages at once: 3–4 GB over the idle engine with
   * 8 MP scans. Pages merely waiting hold little (47 MB for an 8 MP scan).
   */
  cpuSteps: 3.0 * GB,
  steps: {
    // 1536: 1.13, 2048: 1.21, 2560: 2.04 GB
    detection: { fixed: 0.8 * GB, perMegapixel: 0.18 * GB },
    // About the same for every page: it works on the text lines. 1.24 GB
    ocr: { fixed: 1.25 * GB, perMegapixel: 0 },
    // Lama Large: 1024: 1.19, 2048: 4.38, 2560: 7.66 GB
    inpainting: { fixed: 0, perMegapixel: 1.15 * GB },
  },
} as const;

export interface MachineMemory {
  /** System memory. */
  memoryTotal: number | null;
  /** A separate graphics card's own memory (NVIDIA); null on Apple silicon, where the GPU shares system memory. */
  vramTotal?: number | null;
}

/** The settings that decide the engine's memory. How many pages are inside is the engine's own call. */
export interface Candidate {
  detectionResolution: string;
  inpaintingSize: string;
}

const megapixels = (side: number) => (side * side) / 1e6;

/** What one page needs at its most demanding GPU step. */
export function perPagePeak(
  settings: Candidate,
  inpainter = "lama_large",
): number {
  const { detection, ocr, inpainting } = MEASURED.steps;
  const det =
    detection.fixed +
    detection.perMegapixel *
      megapixels(Number(settings.detectionResolution) || 1536);
  // Models not measured yet are counted as Lama Large, the largest measured.
  const inp =
    inpainter === "none"
      ? 0
      : inpainting.fixed +
        inpainting.perMegapixel *
          megapixels(Number(settings.inpaintingSize) || 2048);
  return Math.max(det, ocr.fixed, inp);
}

/**
 * The most the engine is expected to hold with these settings, and what it may
 * hold on this machine; null when the memory size is unknown.
 *
 * Pages are let in by memory and GPU batches hold only as many pages as fit
 * (server/admission.py, server/memory_budget.py), so the settings must leave
 * room for one page at the GPU; more join a batch while there is room.
 */
export function estimateMemory(
  settings: Candidate,
  machine: MachineMemory,
  inpainter = "lama_large",
  share = ENGINE_SHARE,
): { peak: number; budget: number; fits: boolean } | null {
  const gpu = perPagePeak(settings, inpainter);
  if (machine.vramTotal) {
    // A separate graphics card: weights and batches live in its own memory.
    const budget = machine.vramTotal * 0.85;
    const fixed = MEASURED.weights + CACHE_KEEP * machine.vramTotal;
    const batch = Math.max(
      1,
      Math.min(AUTO_BATCH_CAP, Math.floor((budget - fixed) / gpu)),
    );
    return { peak: fixed + gpu * batch, budget, fits: fixed + gpu <= budget };
  }
  if (!machine.memoryTotal) return null;
  const budget = share * machine.memoryTotal;
  const fixed =
    MEASURED.process +
    MEASURED.weights +
    CACHE_KEEP * machine.memoryTotal +
    MEASURED.cpuSteps;
  const batch = Math.max(
    1,
    Math.min(AUTO_BATCH_CAP, Math.floor((budget - fixed) / gpu)),
  );
  return { peak: fixed + gpu * batch, budget, fits: fixed + gpu <= budget };
}

/** Best quality first. */
const CANDIDATES: Candidate[] = [
  { detectionResolution: "2048", inpaintingSize: "2048" },
  { detectionResolution: "1536", inpaintingSize: "2048" },
  { detectionResolution: "1536", inpaintingSize: "1024" },
];
const LAST_RESORT: Candidate = {
  detectionResolution: "1024",
  inpaintingSize: "1024",
};

export interface Recommendation extends Candidate {
  peak: number | null;
  budget: number | null;
  why: string;
}

const gbText = (bytes: number) => `${(bytes / GB).toFixed(1)} GB`;

export function recommendSettings(
  machine: MachineMemory,
  inpainter = "lama_large",
): Recommendation {
  const total = machine.vramTotal ?? machine.memoryTotal;
  if (!total) {
    return {
      detectionResolution: "1536",
      inpaintingSize: "2048",
      peak: null,
      budget: null,
      why: L(
        "没能读到内存大小，用了中间的设置",
        "Could not detect system memory, so balanced defaults were chosen",
      ),
    };
  }
  const kindZh = machine.vramTotal
    ? `显卡 ${Math.round(machine.vramTotal / GB)} GB 显存`
    : `这台电脑 ${Math.round(total / GB)} GB 内存`;
  const kindEn = machine.vramTotal
    ? `GPU has ${Math.round(machine.vramTotal / GB)} GB VRAM`
    : `This machine has ${Math.round(total / GB)} GB RAM`;
  for (const candidate of CANDIDATES) {
    const { fits, ...memory } = estimateMemory(candidate, machine, inpainter)!;
    if (fits) {
      return {
        ...candidate,
        ...memory,
        why: L(
          "{kindZh}，引擎最多能用约 {budget}。修图 {inp} px 每页约要 {perPage}，这组设置引擎最多约 {peak}",
          "{kindEn} (engine budget ~{budget}). Inpainting at {inp} px uses ~{perPage}/page; these settings peak around {peak}",
          {
            kindZh,
            kindEn,
            budget: gbText(memory.budget),
            inp: candidate.inpaintingSize,
            perPage: gbText(perPagePeak(candidate, inpainter)),
            peak: gbText(memory.peak),
          },
        ),
      };
    }
  }
  const { fits: _fits, ...memory } = estimateMemory(
    LAST_RESORT,
    machine,
    inpainter,
  )!;
  return {
    ...LAST_RESORT,
    ...memory,
    why: L(
      "{kindZh}偏小，用最省内存的设置（检测和修图都用 1024 px）引擎也要约 {peak}，超过建议的 {budget}；翻译时最好关掉别的程序，或在「显存模式」里选省内存",
      "{kindEn}, which is tight: even the lowest settings (1024 px detect & inpaint) peak around {peak} vs. the {budget} budget. Close other apps while translating or choose Low memory in Memory mode",
      {
        kindZh,
        kindEn,
        peak: gbText(memory.peak),
        budget: gbText(memory.budget),
      },
    ),
  };
}
