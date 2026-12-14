/**
 * What a benchmark run says in words: a conclusion with next steps to try, and
 * how long the next run should take.
 */
import type { TranslationSettings } from "@/types";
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
    out.push({ tone: "warn", text: `${failed} 页失败了，点开失败的页看原因；失败的页不算进平均。` });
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
      text: `跑的时候内存紧张（可用内存最少 ${gb(run.env?.minAvailable ?? null)}，交换空间用到 ${gb(swap, 0)}），系统在拿硬盘当内存用，各步都会慢。先关掉用不着的程序再跑，结果更准。`,
      action: inpaintSize > 1024 ? { label: "修图尺寸改成 1024 再跑", patch: { inpaintingSize: "1024" } } : undefined,
    });
  }
  if (share("inpainting") > 0.45 && inpaintSize > 1024 && !tight) {
    out.push({
      tone: "info",
      text: `最花时间的是去字修复，占 ${pct("inpainting")}。修图尺寸 ${inpaintSize} px 偏大，降到 1024 会快不少，但画面可能糊一点，跑完可以在大图里对比成品。`,
      action: { label: "修图尺寸改成 1024 再跑", patch: { inpaintingSize: "1024" } },
    });
  }
  if (share("detection") > 0.25 && detectSize > 1536) {
    out.push({
      tone: "info",
      text: `文本检测占 ${pct("detection")}，检测分辨率 ${detectSize} 偏高。字不是特别小的话，1536 一般够用。`,
      action: { label: "检测分辨率改成 1536 再跑", patch: { detectionResolution: "1536" } },
    });
  }
  if (share("translation") > 0.35) {
    out.push({
      tone: "info",
      text: `翻译占 ${pct("translation")}。这一步在等翻译服务回应，几乎不占内存；同时多发几个请求能把等待叠起来（服务限流时引擎会自动减回来）。也可以换更快的模型。`,
      action:
        concurrency < MAX_CONCURRENCY
          ? {
              label: `翻译同时请求改成 ${Math.min(MAX_CONCURRENCY, concurrency * 2)} 个再跑`,
              patch: { maxConcurrency: Math.min(MAX_CONCURRENCY, concurrency * 2) },
            }
          : undefined,
    });
  }
  if (out.length === 0) {
    out.push({ tone: "ok", text: "各步用时比较均衡，跑的时候内存也够用。这组设置在这台电脑上没有明显可调的地方。" });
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
    basis: same ? `按第 ${basis.number} 次（同样的设置）的速度` : `按第 ${basis.number} 次的速度，设置不同，只能参考`,
  };
}
