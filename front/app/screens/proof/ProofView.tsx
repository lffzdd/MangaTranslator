import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FileStatus, QueuedFile } from "@/types";
import {
  fetchPageBlob,
  getPageRegions,
  patchPageRegion,
  renderPage,
  type PageRegions,
  type ReadyBackend,
  type RegionPatch,
  type TextRegion,
} from "@/api/client";
import { Button } from "@/ui/Button";
import { ResizeEdge, useResizablePanel } from "@/ui/resizable";
import { RUN_STEPS, stageOfStatus, stepIndex, stepName } from "@/pipeline/runSteps";
import { fetchStatusText } from "@/utils/fetchStatusText";
import { usePageThumb } from "@/ui/usePageThumb";
import { cacheHitRate, formatRunDuration, formatTokens, formatTranslatorAndModel } from "@/utils/runMetrics";
import { pageKind, KIND_BG } from "../workspace/pageKind";

export interface ProofViewProps {
  backend: ReadyBackend | null;
  files: QueuedFile[];
  /** The volume's pages are still being read, e.g. right after switching volumes. */
  loadingPages?: boolean;
  fileStatuses: Map<string, FileStatus>;
  index: number;
  /** "第 2 卷" or null for a single-volume work. */
  volumeName: string | null;
  /** A job owns this volume, so pages may change under the editor. */
  jobActive: boolean;
  paused: boolean;
  canRetranslate: boolean;
  retranslateBlockedReason: string | null;
  /** Bumped per page after a re-render so thumbnails reload. */
  thumbVersions: Map<string, number>;
  onIndexChange: (index: number) => void;
  onBack: () => void;
  onRetranslate: (file: QueuedFile) => void;
  onPageRendered: (pageId: string) => void;
}

type Load =
  | { state: "loading" }
  | { state: "none" } // translated before regions were saved
  | { state: "error"; message: string }
  | { state: "ready"; doc: PageRegions };

const DIRECTIONS: { value: "auto" | "h" | "v"; label: string }[] = [
  { value: "auto", label: "自动" },
  { value: "h", label: "横排" },
  { value: "v", label: "竖排" },
];

function useObjectUrl(blob: Blob | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob) {
      setUrl(null);
      return;
    }
    const next = URL.createObjectURL(blob);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob]);
  return url;
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("409")) return "这一页正在被翻译，等它完成后再改。";
  if (message.includes("422")) return "这个改动引擎不接受，请检查内容后再试。";
  return message || "请求失败";
}

const StripItem = React.memo(function StripItem({
  file,
  index,
  status,
  active,
  paused,
  version,
  onPick,
}: {
  file: QueuedFile;
  index: number;
  status: FileStatus | undefined;
  active: boolean;
  paused: boolean;
  version: number;
  onPick: (index: number) => void;
}) {
  const { ref, url } = usePageThumb(file, status, version);
  const kind = pageKind(status?.status, paused);
  return (
    <button
      type="button"
      data-strip-index={index}
      onClick={() => onPick(index)}
      aria-current={active ? "true" : undefined}
      aria-label={`第 ${index + 1} 页`}
      className={`flex flex-col gap-1 rounded-md p-1 ${active ? "outline-2 outline-main" : "hover:bg-sunk"}`}
    >
      <div ref={ref} className="aspect-[3/4] w-full overflow-hidden rounded-[3px] bg-paper">
        {url && <img src={url} alt="" loading="lazy" draggable={false} className="h-full w-full object-cover" />}
      </div>
      <div className="flex items-center justify-center gap-1 text-xs text-ink2">
        <span className={`h-[7px] w-[7px] rounded-full ${KIND_BG[kind]}`} />
        {index + 1}
      </div>
    </button>
  );
});

export const ProofView: React.FC<ProofViewProps> = ({
  backend,
  files,
  loadingPages = false,
  fileStatuses,
  index,
  volumeName,
  jobActive,
  paused,
  canRetranslate,
  retranslateBlockedReason,
  thumbVersions,
  onIndexChange,
  onBack,
  onRetranslate,
  onPageRendered,
}) => {
  const file = files[index] ?? null;
  const status = file ? fileStatuses.get(file.id) : undefined;
  const kind = pageKind(status?.status, paused);
  const finished = kind === "done";
  const busy = kind === "run" || kind === "pause";

  const [view, setView] = useState<"result" | "original">("result");
  // Held Space shows the original for a moment; releasing it goes back.
  const [peek, setPeek] = useState(false);
  const shownView = peek ? "original" : view;
  const [resultBlob, setResultBlob] = useState<Blob | null>(null);
  const [originalBlob, setOriginalBlob] = useState<Blob | null>(null);
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [rendering, setRendering] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [imageSize, setImageSize] = useState<{ w: number; h: number } | null>(null);

  // Reload whenever the page changes or finishes (re)translating.
  const statusKey = `${file?.id ?? ""}|${status?.status ?? ""}|${status?.durationMs ?? ""}`;
  useEffect(() => {
    setSelectedId(null);
    setProblem(null);
    if (!backend || !file) return;
    let cancelled = false;
    setLoad({ state: "loading" });
    setResultBlob(null);
    setOriginalBlob(null);
    void fetchPageBlob(backend, file.id, "original")
      .then((blob) => !cancelled && setOriginalBlob(blob))
      .catch(() => {});
    if (!finished) {
      setLoad({ state: "none" });
      return () => {
        cancelled = true;
      };
    }
    void fetchPageBlob(backend, file.id, "result")
      .then((blob) => !cancelled && setResultBlob(blob))
      .catch(() => {});
    void getPageRegions(backend, file.id)
      .then((doc) => !cancelled && setLoad(doc ? { state: "ready", doc } : { state: "none" }))
      .catch((error) => !cancelled && setLoad({ state: "error", message: errorText(error) }));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backend, statusKey]);

  const shownBlob = shownView === "result" && finished ? resultBlob : originalBlob;
  const imageUrl = useObjectUrl(shownBlob);

  const doc = load.state === "ready" ? load.doc : null;
  const regions = useMemo(() => doc?.regions ?? [], [doc?.regions]);
  const selected = regions.find((region) => region.id === selectedId) ?? null;
  const editable = Boolean(doc?.editable) && !busy;

  useEffect(() => setDraft(selected?.translation ?? ""), [selected?.id, selected?.translation]);

  // ---- Fit the page into the stage
  const stageRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState({ w: 800, h: 600 });
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setStage({ w: entry.contentRect.width, h: entry.contentRect.height }));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const natural = doc?.canvas
    ? { w: doc.canvas.width, h: doc.canvas.height }
    : doc?.output
    ? { w: doc.output.width, h: doc.output.height }
    : imageSize ?? { w: 3, h: 4 };
  const pad = 32;
  const fit = Math.min((stage.w - pad * 2) / natural.w, (stage.h - pad * 2) / natural.h);
  const page = { w: Math.max(1, natural.w * fit), h: Math.max(1, natural.h * fit) };
  const pageLeft = (stage.w - page.w) / 2;
  const pageTop = (stage.h - page.h) / 2;
  // Region boxes are in canvas pixels.
  const canvasW = doc?.canvas?.width ?? natural.w;
  const toPx = page.w / canvasW;

  // ---- Editing
  const commitDraft = useCallback(
    async (patch: Omit<RegionPatch, "revision">): Promise<PageRegions | null> => {
      if (!backend || !file || !doc || !selected) return null;
      setSaving(true);
      setProblem(null);
      try {
        const next = await patchPageRegion(backend, file.id, selected.id, { ...patch, revision: doc.revision });
        setLoad({ state: "ready", doc: next });
        return next;
      } catch (error) {
        setProblem(errorText(error));
        // A stale revision means someone else changed the page: reload it.
        if (String(error).includes("409")) {
          const fresh = await getPageRegions(backend, file.id).catch(() => null);
          if (fresh) setLoad({ state: "ready", doc: fresh });
        }
        return null;
      } finally {
        setSaving(false);
      }
    },
    [backend, file, doc, selected],
  );

  const saveDraftIfChanged = useCallback(async () => {
    if (selected && draft !== selected.translation) await commitDraft({ translation: draft });
  }, [selected, draft, commitDraft]);

  const applyRender = useCallback(async () => {
    if (!backend || !file || rendering) return;
    await saveDraftIfChanged();
    setRendering(true);
    setProblem(null);
    try {
      const result = await renderPage(backend, file.id);
      setLoad({ state: "ready", doc: result.regions });
      setResultBlob(await fetchPageBlob(backend, file.id, "result"));
      setView("result");
      onPageRendered(file.id);
      setToast(`已只重排本页 · ${(result.durationMs / 1000).toFixed(1)} 秒`);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setRendering(false);
    }
  }, [backend, file, rendering, saveDraftIfChanged, onPageRendered]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const go = useCallback(
    async (delta: number) => {
      const next = index + delta;
      if (next < 0 || next >= files.length) return;
      await saveDraftIfChanged();
      onIndexChange(next);
    },
    [index, files.length, saveDraftIfChanged, onIndexChange],
  );

  const selectRegion = useCallback(
    async (id: string | null) => {
      await saveDraftIfChanged();
      setSelectedId(id);
    },
    [saveDraftIfChanged],
  );

  // ---- Keyboard: J/K or arrows to turn pages, Esc to close, ⌘S / ⌘Enter to apply.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // The workspace stays mounted while another section is shown.
      if (!rootRef.current?.offsetParent) return;
      const typing = event.target instanceof Element && event.target.closest("input, textarea, select");
      if ((event.metaKey || event.ctrlKey) && (event.key === "s" || event.key === "Enter")) {
        event.preventDefault();
        if (editable && (doc?.needsRender || (selected && draft !== selected.translation))) void applyRender();
        return;
      }
      if (event.key === "Escape") {
        if (selectedId) {
          void selectRegion(null);
        } else if (!typing) {
          onBack();
        }
        return;
      }
      if (typing) return;
      if (event.key === " " && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        if (finished && !event.repeat) setPeek(true);
        return;
      }
      if ((event.key === "o" || event.key === "O") && !event.metaKey && !event.ctrlKey && !event.altKey) {
        if (finished) {
          event.preventDefault();
          setPeek(false);
          setView((current) => (current === "result" ? "original" : "result"));
        }
        return;
      }
      if (event.key === "j" || event.key === "ArrowRight" || event.key === "ArrowDown") {
        event.preventDefault();
        void go(1);
      } else if (event.key === "k" || event.key === "ArrowLeft" || event.key === "ArrowUp") {
        event.preventDefault();
        void go(-1);
      } else if (event.key === "Enter" && regions.length > 0 && !selectedId) {
        event.preventDefault();
        void selectRegion(regions[0].id);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => event.key === " " && setPeek(false);
    const onBlur = () => setPeek(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [go, onBack, applyRender, selectRegion, selectedId, regions, editable, doc?.needsRender, selected, draft, finished]);

  // Keep the current page visible in the strip.
  const stripRef = useRef<HTMLDivElement>(null);
  const bubblePanel = useResizablePanel({
    storageKey: "manga_studio_proof_panel",
    defaultWidth: 340,
    min: 280,
    max: 600,
    edge: "left",
    collapseBelow: 200,
  });
  // Thumbnail strip: its own « collapses it, its edge resizes it (bigger thumbnails).
  const strip = useResizablePanel({
    storageKey: "manga_studio_proof_strip",
    defaultWidth: 92,
    min: 72,
    max: 220,
    edge: "right",
    collapseBelow: 56,
  });
  useEffect(() => {
    stripRef.current
      ?.querySelector<HTMLElement>(`[data-strip-index="${index}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [index, strip.collapsed]);

  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selectedId) listRef.current?.querySelector(`[data-region="${selectedId}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selectedId]);

  // ---- Popover placement, in stage pixels
  let popover: React.CSSProperties | null = null;
  if (selected) {
    const [x, y, w, h] = selected.bbox;
    const right = pageLeft + (x + w) * toPx;
    const left = pageLeft + x * toPx;
    const width = 300;
    const placeRight = right + 12 + width <= stage.w - 8;
    const popLeft = placeRight ? right + 12 : Math.max(8, left - 12 - width);
    const top = Math.min(Math.max(8, pageTop + y * toPx), Math.max(8, stage.h - 340));
    popover = { left: popLeft, top, width };
    void h;
  }

  const regionNumber = (region: TextRegion) => regions.indexOf(region) + 1;
  const directionOf = (region: TextRegion): "auto" | "h" | "v" =>
    region.direction === "h" || region.direction === "hr" ? "h" : region.direction === "v" || region.direction === "vr" ? "v" : "auto";

  if (!file && loadingPages) {
    return <div className="flex flex-1 items-center justify-center text-ink2">正在读取页面…</div>;
  }
  if (!file) {
    return (
      <div className="flex flex-1 items-center justify-center text-ink2">
        这一卷还没有页面。
        <Button className="ml-3" onClick={onBack}>
          返回进度
        </Button>
      </div>
    );
  }

  const asideNote = !finished
    ? null
    : load.state === "loading"
    ? "正在读取气泡…"
    : load.state === "error"
    ? load.message
    : load.state === "none"
    ? "这一页是在能保存气泡之前翻译的。重翻这一页后，就可以逐个气泡修改。"
    : !doc?.editable
    ? regions.length === 0
      ? "这一页没有检测到文字。"
      : "这一页缺少重排需要的底图，重翻后才能修改。"
    : null;

  return (
    <div ref={rootRef} className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Page bar */}
        <div className="flex h-[52px] flex-none items-center gap-2.5 border-b border-line px-4">
          <Button size="sm" onClick={onBack}>
            ← 返回进度
          </Button>
          <div className="text-[15px] font-bold">
            {volumeName ? `${volumeName} · ` : ""}第 {index + 1} 页
          </div>
          <div className="text-[13px] text-ink2">/ {files.length}</div>
          <Button size="sm" variant="quiet" onClick={() => void go(-1)} disabled={index === 0} aria-label="上一页" title="上一页（K）">
            ‹
          </Button>
          <Button size="sm" variant="quiet" onClick={() => void go(1)} disabled={index >= files.length - 1} aria-label="下一页" title="下一页（J）">
            ›
          </Button>
          {finished && (status?.lastTranslator || status?.lastModel || status?.durationMs) && (() => {
            const providerText =
              status?.lastTranslator || status?.lastModel
                ? formatTranslatorAndModel(status?.lastTranslator, status?.lastModel)
                : null;
            const durText = status?.durationMs ? formatRunDuration(status.durationMs) : null;
            const u = status?.lastUsage;
            const hit = cacheHitRate(u);
            const usageTitle =
              u && (u.inputTokens > 0 || u.outputTokens > 0)
                ? `上次翻译：${providerText ?? "—"} · 耗时 ${durText ?? "—"} · 输入 ${formatTokens(u.inputTokens)}${hit != null && hit > 0 ? `（缓存 ${hit}%）` : ""} · 输出 ${formatTokens(u.outputTokens)}`
                : `上次翻译：${[providerText, durText].filter(Boolean).join(" · ")}`;
            return (
              <span
                title={usageTitle}
                className="hidden max-w-[280px] truncate rounded-full border border-line bg-sunk/70 px-2.5 py-0.5 text-xs text-ink2 tabular-nums md:inline-block"
              >
                {[providerText, durText].filter(Boolean).join(" · ")}
              </span>
            );
          })()}
          <div className="flex-1" />
          {finished && (
            <div className="flex overflow-hidden rounded-lg border border-line" role="group" aria-label="显示">
              {(["result", "original"] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={shownView === value}
                  title={value === "result" ? "看译后（O 键切换）" : "看原图（按住空格临时看，O 键切换）"}
                  onClick={() => setView(value)}
                  className={`h-8 px-3.5 text-sm ${shownView === value ? "bg-main font-bold text-on-main" : "bg-panel text-ink"}`}
                >
                  {value === "result" ? "译后" : "原图"}
                </button>
              ))}
            </div>
          )}
          <Button
            size="sm"
            onClick={() => onRetranslate(file)}
            disabled={!canRetranslate || jobActive}
            title={jobActive ? "有任务在进行，完成后再重翻" : retranslateBlockedReason ?? "用当前参数重新翻译这一页，会丢掉这页的手动修改"}
          >
            {finished ? "重翻此页" : "翻译此页"}
          </Button>
        </div>

        <div className="flex min-h-0 flex-1">
          {/* Thumbnail strip */}
          {strip.collapsed ? (
            <button
              type="button"
              onClick={() => strip.setCollapsed(false)}
              title="展开页面缩略图"
              aria-label="展开页面缩略图"
              className="flex w-8 flex-none flex-col items-center gap-2 border-r border-line py-3 text-ink2 hover:bg-sunk hover:text-ink"
            >
              <span>»</span>
              <span className="text-xs [writing-mode:vertical-rl]">
                第 {index + 1} / {files.length} 页
              </span>
            </button>
          ) : (
          <div
            style={{ width: strip.width }}
            className={`relative flex flex-none flex-col border-r border-line ${strip.resizing ? "select-none" : ""}`}
          >
            <ResizeEdge {...strip.edgeProps} label="调整缩略图宽度" />
            <div className="flex flex-none items-center justify-between py-1.5 pl-2.5 pr-1 text-xs text-ink2">
              <span>页面</span>
              <button
                type="button"
                onClick={() => strip.setCollapsed(true)}
                title="收起页面缩略图"
                aria-label="收起页面缩略图"
                className="flex h-6 w-6 items-center justify-center rounded-md hover:bg-sunk hover:text-ink"
              >
                «
              </button>
            </div>
          <div ref={stripRef} className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-2.5 pb-3">
            {files.map((item, i) => (
              <StripItem
                key={item.id}
                file={item}
                index={i}
                status={fileStatuses.get(item.id)}
                active={i === index}
                paused={paused}
                version={thumbVersions.get(item.id) ?? 0}
                onPick={(next) => {
                  void saveDraftIfChanged().then(() => onIndexChange(next));
                }}
              />
            ))}
          </div>
          </div>
          )}

          {/* Stage */}
          <div ref={stageRef} className="relative min-w-0 flex-1 overflow-hidden bg-sunk" onMouseDown={(e) => e.target === e.currentTarget && void selectRegion(null)}>
            {peek && finished && (
              <div className="pointer-events-none absolute left-1/2 top-3 z-20 -translate-x-1/2 rounded-full bg-ink/80 px-3.5 py-1.5 text-[13px] font-bold text-bg shadow">
                原图 · 松开空格回到译后
              </div>
            )}
            {imageUrl ? (
              <div
                className="absolute bg-paper shadow-[0_2px_14px_rgba(0,0,0,.18)]"
                style={{ left: pageLeft, top: pageTop, width: page.w, height: page.h }}
              >
                <img
                  src={imageUrl}
                  alt={`第 ${index + 1} 页${shownView === "result" ? "译后" : "原图"}`}
                  draggable={false}
                  onLoad={(e) => setImageSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
                  className="h-full w-full"
                />
                {editable &&
                  regions.map((region) => {
                    const [x, y, w, h] = region.bbox;
                    const isSelected = region.id === selectedId;
                    return (
                      <button
                        key={region.id}
                        type="button"
                        aria-label={`气泡 ${regionNumber(region)}：${region.translation}`}
                        onClick={() => void selectRegion(isSelected ? null : region.id)}
                        className={`absolute rounded-md transition ${
                          isSelected
                            ? "border-[3px] border-accent bg-accent/10"
                            : region.edited
                            ? "border-2 border-dashed border-accent hover:bg-accent/10"
                            : "border border-dashed border-main/50 hover:border-2 hover:border-main hover:bg-main/10"
                        }`}
                        style={{ left: x * toPx - 3, top: y * toPx - 3, width: w * toPx + 6, height: h * toPx + 6 }}
                      >
                        <span
                          className={`absolute -left-2 -top-2 flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-[11px] font-bold ${
                            isSelected || region.edited ? "bg-accent text-white" : "bg-main text-on-main"
                          }`}
                        >
                          {regionNumber(region)}
                        </span>
                      </button>
                    );
                  })}
              </div>
            ) : (
              <div className="absolute inset-0 flex items-center justify-center text-ink2">正在载入页面…</div>
            )}

            {selected && popover && editable && (
              <div
                role="dialog"
                aria-label={`编辑气泡 ${regionNumber(selected)}`}
                className="absolute z-10 flex flex-col gap-2 rounded-xl border border-line bg-panel p-3.5 text-ink shadow-[0_12px_36px_rgba(0,0,0,.25)]"
                style={popover}
              >
                <div className="flex items-center gap-2">
                  <span className="text-[13px] text-ink2">气泡 {regionNumber(selected)} · 原文</span>
                  <div className="flex-1" />
                  <button type="button" aria-label="关闭" onClick={() => void selectRegion(null)} className="text-ink2 hover:text-ink">
                    ✕
                  </button>
                </div>
                <div className="max-h-24 overflow-y-auto select-text text-[15px] leading-snug">{selected.sourceText || "（没有识别出原文）"}</div>
                <label htmlFor="proof-edit" className="text-[13px] text-ink2">
                  译文
                </label>
                <textarea
                  id="proof-edit"
                  autoFocus
                  rows={3}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onBlur={() => void saveDraftIfChanged()}
                  maxLength={4000}
                  className="resize-none rounded-lg border border-main bg-bg px-2.5 py-2 text-[15px] text-ink outline-none"
                />
                {selected.machineTranslation !== draft && (
                  <button
                    type="button"
                    onClick={() => setDraft(selected.machineTranslation)}
                    className="self-start text-[13px] text-ink2 hover:text-ink hover:underline"
                    title={selected.machineTranslation}
                  >
                    恢复机翻
                  </button>
                )}
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    size="sm"
                    disabled={saving}
                    onMouseDown={(e) => e.preventDefault()}
                    title="字小一点"
                    onClick={() => void commitDraft({ translation: draft, fontSize: Math.max(1, (selected.fontSize > 0 ? selected.fontSize : 24) - 2) })}
                  >
                    A−
                  </Button>
                  <span className="w-9 text-center text-[13px] text-ink2">{selected.fontSize > 0 ? selected.fontSize : "自动"}</span>
                  <Button
                    size="sm"
                    disabled={saving}
                    onMouseDown={(e) => e.preventDefault()}
                    title="字大一点"
                    onClick={() => void commitDraft({ translation: draft, fontSize: Math.min(1000, (selected.fontSize > 0 ? selected.fontSize : 24) + 2) })}
                  >
                    A＋
                  </Button>
                  <div className="ml-auto flex overflow-hidden rounded-lg border border-line" role="group" aria-label="排版方向">
                    {DIRECTIONS.map((option) => (
                      <button
                        key={option.value}
                        type="button"
                        disabled={saving}
                        onMouseDown={(e) => e.preventDefault()}
                        aria-pressed={directionOf(selected) === option.value}
                        onClick={() => void commitDraft({ translation: draft, direction: option.value })}
                        className={`h-8 px-2 text-[13px] ${
                          directionOf(selected) === option.value ? "bg-main font-bold text-on-main" : "bg-panel text-ink"
                        }`}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>
                <Button variant="primary" onMouseDown={(e) => e.preventDefault()}
            onClick={() => void applyRender()} disabled={rendering || saving}>
                  {rendering ? "正在重排…" : "只重排本页"}
                </Button>
                <div className="text-center text-xs text-ink2">⌘S 应用 · Esc 关闭</div>
              </div>
            )}

            {toast && (
              <div role="status" className="absolute bottom-5 left-1/2 -translate-x-1/2 rounded-[10px] bg-ink px-4 py-2.5 text-sm text-bg">
                {toast}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Bubble list */}
      {bubblePanel.collapsed ? (
        <button
          type="button"
          onClick={() => bubblePanel.setCollapsed(false)}
          title="展开气泡栏"
          aria-label="展开气泡栏"
          className="flex w-9 flex-none flex-col items-center gap-2 border-l border-line bg-panel py-3 text-ink2 hover:text-ink"
        >
          <span>«</span>
          <span className="text-xs [writing-mode:vertical-rl]">{doc ? `${regions.length} 个气泡` : "气泡栏"}</span>
        </button>
      ) : (
      <aside
        style={{ width: bubblePanel.width }}
        className={`relative flex flex-none flex-col border-l border-line bg-panel ${bubblePanel.resizing ? "select-none" : ""}`}
      >
        <ResizeEdge {...bubblePanel.edgeProps} label="调整气泡栏宽度" />
        {/* Same height as the page bar, so the two bottom edges line up. */}
        <div className="flex h-[52px] flex-none items-center gap-2 border-b border-line px-4">
          <span className="text-[15px] font-bold">{doc ? `本页 ${regions.length} 个气泡` : "本页"}</span>
          {editable && regions.length > 0 && <span className="min-w-0 truncate text-[13px] text-ink2">点页面上的气泡直接改</span>}
          <span className="flex-1" />
          <button
            type="button"
            onClick={() => bubblePanel.setCollapsed(true)}
            title="收起气泡栏"
            aria-label="收起气泡栏"
            className="flex h-7 w-7 flex-none items-center justify-center rounded-lg text-ink2 hover:bg-sunk hover:text-ink"
          >
            »
          </button>
        </div>
        <div ref={listRef} className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
          {kind === "fail" && (
            <div className="select-text rounded-[10px] bg-accent-soft p-3 text-sm leading-relaxed text-accent-ink">
              这一页翻译失败：{status?.error || "原因未知"}
            </div>
          )}
          {kind === "run" && status?.status ? (
            <PageSteps status={status.status} progress={status.progress} />
          ) : (
            (kind === "queue" || busy) && (
              <div className="rounded-[10px] bg-sunk p-3 text-sm leading-relaxed text-ink2">
                {busy ? (paused ? "这一页停在翻译中途，继续任务后会接着翻。" : "这一页正在翻译，完成后就能在这里修改。") : "这一页还没翻译。"}
              </div>
            )
          )}
          {asideNote && <div className="rounded-[10px] bg-sunk p-3 text-sm leading-relaxed text-ink2">{asideNote}</div>}
          {editable &&
            regions.map((region) => {
              const isSelected = region.id === selectedId;
              return (
                <button
                  key={region.id}
                  type="button"
                  data-region={region.id}
                  onClick={() => void selectRegion(isSelected ? null : region.id)}
                  className={`flex flex-col gap-1 rounded-[10px] border px-3 py-2.5 text-left ${
                    isSelected ? "border-main bg-main-soft" : "border-line bg-panel hover:border-ink2"
                  }`}
                >
                  <span className="line-clamp-2 text-[13px] text-ink2">
                    {regionNumber(region)} · {region.sourceText}
                  </span>
                  <span className="text-[15px]">{isSelected ? draft : region.translation}</span>
                  {region.edited && <span className="text-[13px] font-bold text-accent-ink">已手动修改</span>}
                  {isSelected && <span className="text-[13px] font-bold text-main">正在页面上编辑</span>}
                </button>
              );
            })}
        </div>
        <div className="flex flex-col gap-2 border-t border-line px-4 py-3.5">
          {doc?.needsRender && editable && !rendering && (
            <div className="text-[13px] text-accent-ink">有修改还没重排到图上。</div>
          )}
          {problem && (
            <div role="alert" className="text-[13px] text-accent-ink">
              {problem}
            </div>
          )}
          <Button
            variant="primary"
            size="lg"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void applyRender()}
            disabled={!editable || rendering || saving || (!doc?.needsRender && !(selected && draft !== selected.translation))}
          >
            {rendering
              ? "正在重排…"
              : "应用修改，只重排本页"}
          </Button>
          <div className="text-center text-[13px] text-ink2">J/K 翻页 · 空格看原图 · Enter 编辑 · ⌘S 应用</div>
        </div>
      </aside>
      )}
    </div>
  );
};

/** Where the page being translated is in the pipeline: done steps ticked, the current one pulsing. */
const PageSteps: React.FC<{ status: NonNullable<FileStatus["status"]>; progress: string | null }> = ({ status, progress }) => {
  const stage = stageOfStatus(status);
  const at = stage ? stepIndex(stage) : -1;
  const download = status === "model_download" ? fetchStatusText(status, progress, null, null) : null;
  return (
    <div className="flex flex-col gap-2.5 rounded-[10px] bg-sunk p-3 text-sm" aria-live="polite">
      <div className="text-ink">这一页正在翻译，完成后就能在这里修改。</div>
      <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
        {RUN_STEPS.map((step, i) => {
          const done = at >= 0 && i < at;
          const now = i === at;
          return (
            <li key={step.stage} className={`flex items-center gap-2 ${now ? "font-bold text-ink" : done ? "text-ink2" : "text-ink2/60"}`}>
              <span
                className={`flex h-4 w-4 flex-none items-center justify-center rounded-full text-[10px] ${
                  done ? "bg-ok text-on-main" : now ? "animate-pulse bg-main" : "border border-line"
                }`}
              >
                {done ? "✓" : ""}
              </span>
              {stepName(step.stage)}
              {now && <span className="font-normal text-ink2">进行中…</span>}
            </li>
          );
        })}
      </ol>
      {download && <div className="text-[13px] text-ink2">{download}</div>}
    </div>
  );
};
