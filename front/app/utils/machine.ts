/**
 * The machine a run happens on: how loaded it is, what settings suit it, and
 * whether two runs met the same conditions.
 */
import type { ReadyBackend } from "@/api/client";
import { L } from "@/i18n";
import { backendHeaders } from "@/utils/backend";
import { recommendSettings, type MachineMemory } from "./recommend";

/** What /v1/system/load reports. Bytes; null where the engine could not tell. */
export interface SystemLoad {
  memoryTotal: number | null;
  memoryAvailable: number | null;
  swapUsed: number | null;
  swapTotal: number | null;
  onPower: boolean | null;
  lowPower: boolean | null;
  engineVersion: string;
  /** What the engine itself holds; missing from engines older than this. */
  engine?: EngineMemory;
  modelIdleSeconds?: number | null;
  /** The engine's own choice for this machine, used when the user has none. */
  modelIdleDefaultSeconds?: number | null;
}

/** The engine's own memory: the process, plus GPU memory in use and kept as cache. */
export interface EngineMemory {
  process: number | null;
  gpuInUse: number | null;
  gpuCached: number | null;
  total: number | null;
  pressure: "normal" | "warn" | "critical";
}

/** The conditions a benchmark ran in. */
export interface RunEnv {
  /** At the start, after the warm-up page. */
  start: SystemLoad;
  /** The tightest it got while the run went on. */
  minAvailable: number | null;
  maxSwap: number | null;
  /** Whether a warm-up page loaded the models first, outside the timing. */
  warmup: boolean;
  /** The most the engine held during the run. */
  maxEngine?: number | null;
}

const GB = 1024 ** 3;

export const gb = (bytes: number | null | undefined, digits = 1) => (bytes == null ? "—" : `${(bytes / GB).toFixed(digits)} GB`);

/** Gives back the engine's GPU cache; with models, every loaded model too. */
export async function releaseEngineMemory(
  backend: ReadyBackend,
  models = false,
): Promise<{ before: EngineMemory | null; after: EngineMemory | null; unloaded: string[] } | null> {
  try {
    const res = await fetch(`${backend.baseUrl}/v1/system/release`, {
      method: "POST",
      headers: { ...backendHeaders(backend), "Content-Type": "application/json" },
      body: JSON.stringify({ models }),
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/** How long an unused model stays loaded in the engine. */
export async function setModelIdleSeconds(backend: ReadyBackend, seconds: number): Promise<void> {
  try {
    await fetch(`${backend.baseUrl}/v1/system/memory-policy`, {
      method: "PUT",
      headers: { ...backendHeaders(backend), "Content-Type": "application/json" },
      body: JSON.stringify({ modelIdleSeconds: seconds }),
    });
  } catch {
    /* the engine keeps its own default */
  }
}

export async function fetchSystemLoad(backend: ReadyBackend): Promise<SystemLoad | null> {
  try {
    const res = await fetch(`${backend.baseUrl}/v1/system/load`, { headers: backendHeaders(backend) });
    return res.ok ? ((await res.json()) as SystemLoad) : null;
  } catch {
    return null;
  }
}

/** Memory is short: the system is, or soon will be, swapping models to disk. */
export function memoryTight(load: Pick<SystemLoad, "memoryAvailable" | "memoryTotal" | "swapUsed" | "swapTotal"> | null): boolean {
  if (!load) return false;
  if (load.memoryAvailable != null && load.memoryTotal) {
    if (load.memoryAvailable / load.memoryTotal < 0.15) return true;
  }
  if (load.swapUsed != null && load.swapTotal) {
    if (load.swapTotal > 2 * GB && load.swapUsed / load.swapTotal > 0.85) return true;
  }
  return false;
}

/** Whether memory was short at any point in a run. */
export function runWasTight(env: RunEnv | undefined): boolean {
  if (!env) return false;
  return (
    memoryTight(env.start) ||
    memoryTight({
      ...env.start,
      memoryAvailable: env.minAvailable ?? env.start.memoryAvailable,
      swapUsed: env.maxSwap ?? env.start.swapUsed,
    })
  );
}

/** System memory, and a separate graphics card's own memory when there is one. */
export async function fetchMachineMemory(backend: ReadyBackend): Promise<MachineMemory | null> {
  const [load, info] = await Promise.all([
    fetchSystemLoad(backend),
    fetch(`${backend.baseUrl}/v1/system/info`, { headers: backendHeaders(backend) })
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null),
  ]);
  if (!load) return null;
  return { memoryTotal: load.memoryTotal, vramTotal: (info?.vramTotalBytes as number | null | undefined) ?? null };
}

/** Settings that suit a machine, for its first start: see recommend.ts. */
export function machineFit(
  memoryTotal: number | null,
  vramTotal: number | null = null,
  inpainter = "lama_large",
): { detectionResolution: string; inpaintingSize: string; why: string } {
  const { detectionResolution, inpaintingSize, why } = recommendSettings({ memoryTotal, vramTotal }, inpainter);
  return { detectionResolution, inpaintingSize, why };
}

/**
 * Why two runs may not be comparable, in words: the conditions differed enough
 * that a difference in speed may come from the machine rather than the settings.
 */
export function envDifferences(a: RunEnv | undefined, b: RunEnv | undefined): string[] {
  if (!a || !b) {
    return [
      L(
        "有一次是旧版本跑的，没记下当时的电脑状态",
        "One run was recorded by an older version without machine telemetry",
      ),
    ];
  }
  const notes: string[] = [];
  if (a.warmup !== b.warmup) {
    notes.push(L("只有一次先预热了模型", "Only one run warmed up models beforehand"));
  }
  if (a.start.engineVersion !== b.start.engineVersion) {
    notes.push(
      L("引擎版本不同（{a} / {b}）", "Different engine versions ({a} / {b})", {
        a: a.start.engineVersion,
        b: b.start.engineVersion,
      }),
    );
  }
  if (a.start.onPower != null && b.start.onPower != null && a.start.onPower !== b.start.onPower) {
    notes.push(L("一次插着电源、一次用电池", "One run was on AC power and the other on battery"));
  }
  if (a.start.lowPower !== b.start.lowPower && (a.start.lowPower || b.start.lowPower)) {
    notes.push(L("有一次开着低电量模式", "Low Power Mode was enabled during one run"));
  }
  const engineA = a.start.engine?.total;
  const engineB = b.start.engine?.total;
  if (engineA != null && engineB != null && Math.abs(engineA - engineB) > 3 * GB) {
    notes.push(
      L(
        "开始时引擎占的内存差了 {diff}（{a} / {b}）",
        "Starting engine memory differed by {diff} ({a} / {b})",
        { diff: gb(Math.abs(engineA - engineB), 0), a: gb(engineA, 0), b: gb(engineB, 0) },
      ),
    );
  }
  const peakA = a.maxEngine;
  const peakB = b.maxEngine;
  if (peakA != null && peakB != null && Math.abs(peakA - peakB) > 2 * GB) {
    notes.push(
      L(
        "跑的时候引擎最多占了 {a} / {b}，{whichZh}一次把内存挤满了",
        "Peak engine memory was {a} vs. {b}; the {whichEn} run filled memory",
        {
          a: gb(peakA),
          b: gb(peakB),
          whichZh: peakA > peakB ? "前" : "后",
          whichEn: peakA > peakB ? "first" : "second",
        },
      ),
    );
  }
  const tightA = runWasTight(a);
  const tightB = runWasTight(b);
  const lowA = a.minAvailable ?? a.start.memoryAvailable;
  const lowB = b.minAvailable ?? b.start.memoryAvailable;
  if (tightA !== tightB) {
    notes.push(
      L("{whichZh}一次跑的时候内存紧张", "Memory was tight during the {whichEn} run", {
        whichZh: tightA ? "前" : "后",
        whichEn: tightA ? "first" : "second",
      }),
    );
  } else if (
    tightA &&
    lowA != null &&
    lowB != null &&
    Math.abs(lowA - lowB) > GB &&
    Math.min(lowA, lowB) < Math.max(lowA, lowB) / 2
  ) {
    // Both were short; say which was much shorter.
    notes.push(
      L(
        "两次内存都紧，{whichZh}一次更紧：可用内存最少 {a} / {b}",
        "Memory was tight in both runs, tighter in the {whichEn}: min free {a} vs. {b}",
        {
          whichZh: lowA < lowB ? "前" : "后",
          whichEn: lowA < lowB ? "first" : "second",
          a: gb(lowA),
          b: gb(lowB),
        },
      ),
    );
  }
  const swapA = a.maxSwap ?? a.start.swapUsed;
  const swapB = b.maxSwap ?? b.start.swapUsed;
  if (swapA != null && swapB != null && Math.abs(swapA - swapB) > 2 * GB) {
    notes.push(
      L(
        "跑的时候交换空间差了 {diff}（{a} / {b}）",
        "Swap usage differed by {diff} ({a} / {b})",
        { diff: gb(Math.abs(swapA - swapB), 0), a: gb(swapA, 0), b: gb(swapB, 0) },
      ),
    );
  }
  return notes;
}

/** Differences smaller than this are run-to-run noise, not a real change. */
export const NOISE_RATIO = 0.08;
