/**
 * What a benchmark run says in words: a conclusion with next steps to try, and
 * how long the next run should take.
 */
import type { TranslationSettings } from "@/types";
import { L } from "@/i18n";
import { averageSteps, perPageMs, type BenchRun } from "./benchRuns";
import { gb, runWasTight } from "./machine";
import { DEFAULT_CONCURRENCY, MAX_CONCURRENCY } from "./pipelineLimits";

/** A next step a run suggests, with the change that tries it. */
export interface Suggestion {
  tone: "ok" | "warn" | "info";
  text: string;
  action?: { label: string; patch: Partial<TranslationSettings> };
}

/** What a finished run says, in a sentence or two, and what to try next. Rules, not AI. */
export function suggestFor(run: BenchRun): Suggestion[] {
  const finished = run.pages.filter((p) => p.durationMs != null && !p.error);
  const failed = run.pages.filter((p) => p.error).length;
  const out: Suggestion[] = [];
  if (failed > 0) {
    out.push({
      tone: "warn",
      text: L(
        "{n} 页失败了，点开失败的页看原因；失败的页不算进平均。",
        failed === 1
          ? "1 page failed. Click it to inspect the error; failed pages are excluded from averages."
          : "{n} pages failed. Click a failed page to inspect the error; failed pages are excluded from averages.",
        { n: failed },
      ),
    });
  }
  if (finished.length === 0) return out;
  const steps = averageSteps(finished);
  const total = Object.values(steps).reduce((a, b) => a + b, 0) || 1;
  const share = (phase: string) => (steps[phase] ?? 0) / total;
  const pct = (phase: string) => `${Math.round(share(phase) * 100)}%`;
  const s = run.settings;
  const concurrency = s.maxConcurrency ?? DEFAULT_CONCURRENCY;
  const inpaintSize = Number(s.inpaintingSize) || 0;
  const detectSize = Number(s.detectionResolution) || 0;
  const tight = runWasTight(run.env);

  if (tight) {
    const swap = run.env?.maxSwap ?? run.env?.start.swapUsed ?? null;
    out.push({
      tone: "warn",
      text: L(
        "跑的时候内存紧张（可用内存最少 {minAvail}，交换空间用到 {swap}），系统在拿硬盘当内存用，各步都会慢。先关掉用不着的程序再跑，结果更准。",
        "Memory was tight during the run (min available {minAvail}, swap used {swap}). Disk swapping slowed every step. Close unused apps and rerun for accurate results.",
        { minAvail: gb(run.env?.minAvailable ?? null), swap: gb(swap, 0) },
      ),
      action:
        inpaintSize > 1024
          ? { label: L("修图尺寸改成 1024 再跑", "Set Inpainting Size to 1024 & Rerun"), patch: { inpaintingSize: "1024" } }
          : undefined,
    });
  }
  if (share("inpainting") > 0.45 && inpaintSize > 1024 && !tight) {
    out.push({
      tone: "info",
      text: L(
        "最花时间的是去字修复，占 {pct}。修图尺寸 {size} px 偏大，降到 1024 会快不少，但画面可能糊一点，跑完可以在大图里对比成品。",
        "Inpainting took the most time ({pct}). Inpainting size {size} px is high—lowering to 1024 is much faster with slightly softer results; compare full-size pages afterward.",
        { pct: pct("inpainting"), size: inpaintSize },
      ),
      action: { label: L("修图尺寸改成 1024 再跑", "Set Inpainting Size to 1024 & Rerun"), patch: { inpaintingSize: "1024" } },
    });
  }
  if (share("detection") > 0.25 && detectSize > 1536) {
    out.push({
      tone: "info",
      text: L(
        "文本检测占 {pct}，检测分辨率 {size} 偏高。字不是特别小的话，1536 一般够用。",
        "Text detection took {pct}; resolution {size} is high. Unless text is very small, 1536 is usually enough.",
        { pct: pct("detection"), size: detectSize },
      ),
      action: { label: L("检测分辨率改成 1536 再跑", "Set Detection Resolution to 1536 & Rerun"), patch: { detectionResolution: "1536" } },
    });
  }
  if (share("translation") > 0.35) {
    const nextConcurrency = Math.min(MAX_CONCURRENCY, concurrency * 2);
    out.push({
      tone: "info",
      text: L(
        "翻译占 {pct}。这一步在等翻译服务回应，几乎不占内存；同时多发几个请求能把等待叠起来（服务限流时引擎会自动减回来）。也可以换更快的模型。",
        "Translation took {pct}. This step mostly waits on the API and uses little memory—raising concurrent requests overlaps wait time (the engine backs off on rate limits). A faster model also helps.",
        { pct: pct("translation") },
      ),
      action:
        concurrency < MAX_CONCURRENCY
          ? {
              label: L("翻译同时请求改成 {n} 个再跑", "Set Concurrency to {n} & Rerun", { n: nextConcurrency }),
              patch: { maxConcurrency: nextConcurrency },
            }
          : undefined,
    });
  }
  if (out.length === 0) {
    out.push({
      tone: "ok",
      text: L(
        "各步用时比较均衡，跑的时候内存也够用。这组设置在这台电脑上没有明显可调的地方。",
        "Step timings are well-balanced and memory had plenty of headroom. No obvious bottlenecks on this machine.",
      ),
    });
  }
  return out.slice(0, 3);
}

/** How long a run of this many pages should take, from earlier runs with the same settings. */
export function estimateMs(
  runs: BenchRun[],
  settings: TranslationSettings,
  pages: number,
  keys: Array<keyof TranslationSettings>,
): { ms: number; basis: string } | null {
  const usable = runs.filter((r) => r.state !== "failed" && perPageMs(r) != null);
  const same = usable.find((r) => keys.every((key) => r.settings[key] === settings[key]));
  const basis = same ?? usable[0];
  const per = basis ? perPageMs(basis) : null;
  if (!basis || per == null) return null;
  return {
    ms: per * pages,
    basis: same
      ? L("按第 {n} 次（同样的设置）的速度", "based on Run #{n} (same settings)", { n: basis.number })
      : L("按第 {n} 次的速度，设置不同，只能参考", "rough estimate from Run #{n} (different settings)", { n: basis.number }),
  };
}
