import React from "react";
import type { FileStatus, QueuedFile } from "@/types";
import { fetchStatusText } from "@/utils/fetchStatusText";
import { usePageThumb } from "@/ui/usePageThumb";
import { StepProgress } from "@/ui/StepProgress";
import { stageOfStatus, stepName } from "@/pipeline/runSteps";
import { formatRunDuration, formatTokens, formatTranslatorAndModel } from "@/utils/runMetrics";
import { KIND_BG, kindLabel, type PageKind } from "./pageKind";
import { useI18n, type Locale } from "@/i18n";

export interface PageCardProps {
  file: QueuedFile;
  index: number;
  status: FileStatus | undefined;
  kind: PageKind;
  /** No job is running, so waiting pages are simply not translated yet. */
  idle: boolean;
  selected: boolean;
  highlighted: boolean;
  thumbVersion: number;
  onOpen: (file: QueuedFile) => void;
  onToggleSelect: (fileId: string, event: React.MouseEvent) => void;
}

function label(
  kind: PageKind,
  idle: boolean,
  status: FileStatus | undefined,
  l: (zh: string, en: string) => string,
  locale: Locale,
): string {
  if (kind === "queue") return idle ? l("未翻译", "Untranslated") : l("排队", "Queued");
  if (kind === "run") {
    if (status?.status === "model_download") return fetchStatusText(status.status, null, null, null) || l("下载模型", "Downloading");
    // The step itself is shown on the thumbnail.
    return l("处理中", "Processing");
  }
  return kindLabel(kind, locale);
}

export const PageCard = React.memo(function PageCard({
  file,
  index,
  status,
  kind,
  idle,
  selected,
  highlighted,
  thumbVersion,
  onOpen,
  onToggleSelect,
}: PageCardProps) {
  const { l, locale } = useI18n();
  const { ref, url } = usePageThumb(file, status, thumbVersion);
  const text = label(kind, idle, status, l, locale);
  const stage = kind === "run" ? stageOfStatus(status?.status) : null;
  const provenanceTooltip =
    kind === "done"
      ? [
          l("第 {n} 页 · 已完成", "Page {n} · Done", { n: index + 1 }),
          status?.durationMs ? formatRunDuration(status.durationMs) : null,
          status?.lastTranslator || status?.lastModel
            ? formatTranslatorAndModel(status?.lastTranslator, status?.lastModel)
            : null,
          status?.lastUsage && (status.lastUsage.inputTokens > 0 || status.lastUsage.outputTokens > 0)
            ? l("输入 {in} / 输出 {out}", "In {in} / Out {out}", {
                in: formatTokens(status.lastUsage.inputTokens),
                out: formatTokens(status.lastUsage.outputTokens),
              })
            : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : kind === "fail"
        ? status?.error || l("翻译失败", "Translation failed")
        : l("第 {n} 页 · {state}", "Page {n} · {state}", { n: index + 1, state: stage ? stepName(stage) : text });

  return (
    <div
      data-page-index={index}
      className={`group relative flex flex-col gap-1.5 rounded-[10px] bg-panel p-2 text-left text-ink ${
        selected ? "border-2 border-main p-[7px]" : "border border-line"
      } ${highlighted ? "ring-2 ring-accent ring-offset-2 ring-offset-bg" : ""}`}
      style={kind === "fail" ? { boxShadow: "inset 0 -3px 0 var(--c-accent)" } : undefined}
    >
      <button
        type="button"
        onClick={(e) => {
          if (e.shiftKey || e.metaKey || e.ctrlKey) onToggleSelect(file.id, e);
          else onOpen(file);
        }}
        title={provenanceTooltip}
        className="flex flex-col gap-1.5 text-left"
      >
        <div ref={ref} className="relative aspect-[3/4] w-full overflow-hidden rounded bg-paper">
          {url && <img src={url} alt="" loading="lazy" draggable={false} className="h-full w-full object-cover" />}
          {kind === "run" &&
            (stage ? (
              <div className="absolute inset-x-0 bottom-0 border-t border-line bg-panel/90 py-2 backdrop-blur-sm">
                <StepProgress stage={stage} since={status?.stepSince ?? null} />
              </div>
            ) : (
              <span className="absolute inset-x-0 bottom-0 h-1 animate-pulse bg-main" />
            ))}
        </div>
        <div className="flex min-w-0 items-center gap-1.5 text-[13px]">
          <span className={`h-2 w-2 shrink-0 rounded-full ${KIND_BG[kind]}`} />
          <span className={`truncate ${kind === "fail" ? "font-bold text-accent-ink" : ""}`}>{text}</span>
        </div>
        <div className="flex items-center justify-between gap-1 text-xs text-ink2 tabular-nums">
          <span>{l("第 {n} 页", "Page {n}", { n: index + 1 })}</span>
          {kind === "done" && status?.durationMs != null && status.durationMs > 0 && (
            <span className="text-[11px] text-ink2/80">{(status.durationMs / 1000).toFixed(1)}s</span>
          )}
        </div>
      </button>
      <button
        type="button"
        role="checkbox"
        aria-checked={selected}
        aria-label={l("选择第 {n} 页", "Select page {n}", { n: index + 1 })}
        onClick={(e) => onToggleSelect(file.id, e)}
        className={`absolute right-3.5 top-3.5 flex h-[22px] w-[22px] items-center justify-center rounded-full text-[13px] transition ${
          selected
            ? "bg-main text-on-main"
            : "border-[1.5px] border-white/90 bg-black/25 text-transparent opacity-0 group-hover:opacity-100 focus:opacity-100"
        }`}
      >
        ✓
      </button>
    </div>
  );
});
