import React, { useEffect, useRef, useState } from "react";
import type { QueueJob, TranslationQueue } from "@/api/client";
import { jobTitle, moved } from "@/utils/volumeJobs";
import { useI18n } from "@/i18n";
import { Button } from "./Button";

export interface QueuePanelProps {
  queue: TranslationQueue;
  onClose: () => void;
  onOpenJob: (job: QueueJob) => void;
  onPause: (job: QueueJob) => void;
  onResume: (job: QueueJob) => void;
  onStop: (job: QueueJob) => void;
  onRemove: (job: QueueJob) => void;
  onReorder: (jobIds: string[]) => void;
  onClear: () => void;
  /** Go on with what the last session left. */
  onResumeQueue: () => void;
}

const ROW = 40;

/** The translation queue, opened from the task bar: what runs, what waits and in which order. */
export const QueuePanel: React.FC<QueuePanelProps> = ({
  queue,
  onClose,
  onOpenJob,
  onPause,
  onResume,
  onStop,
  onRemove,
  onReorder,
  onClear,
  onResumeQueue,
}) => {
  const { l } = useI18n();
  const under = queue.jobs.filter((job) => job.state !== "queued");
  const fromEngine = queue.jobs.filter((job) => job.state === "queued");
  // The order just dropped, until the engine's answer carries it.
  const [order, setOrder] = useState<string[] | null>(null);
  const [drag, setDrag] = useState<{ from: number; to: number; dy: number } | null>(null);
  const endDrag = useRef<(() => void) | null>(null);

  useEffect(() => setOrder(null), [queue]);
  useEffect(() => () => endDrag.current?.(), []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && !endDrag.current && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const waiting = order
    ? [...fromEngine].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
    : fromEngine;
  const ids = waiting.map((job) => job.id);

  const move = (from: number, to: number) => {
    if (to < 0 || to >= ids.length || to === from) return;
    const next = moved(ids, from, to);
    setOrder(next);
    onReorder(next);
  };

  // Follows the pointer: the desktop window keeps HTML drag and drop for files.
  const startDrag = (event: React.PointerEvent, from: number) => {
    if (event.button !== 0 || ids.length < 2) return;
    event.preventDefault();
    (event.currentTarget as HTMLElement).focus();
    const startY = event.clientY;
    let to = from;
    const onMove = (next: PointerEvent) => {
      const dy = Math.min((ids.length - 1 - from) * ROW, Math.max(-from * ROW, next.clientY - startY));
      to = from + Math.round(dy / ROW);
      setDrag({ from, to, dy });
    };
    const finish = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("keydown", onKey);
      endDrag.current = null;
      setDrag(null);
    };
    const onUp = () => {
      finish();
      move(from, to);
    };
    const onKey = (key: KeyboardEvent) => key.key === "Escape" && finish();
    endDrag.current = finish;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("keydown", onKey);
    setDrag({ from, to: from, dy: 0 });
  };

  const shift = (index: number): number => {
    if (!drag) return 0;
    if (index === drag.from) return drag.dy;
    if (index > drag.from && index <= drag.to) return -ROW;
    if (index < drag.from && index >= drag.to) return ROW;
    return 0;
  };

  const title = (job: QueueJob) => (
    <button
      type="button"
      onClick={() => onOpenJob(job)}
      title={l("打开「{title}」", 'Open "{title}"', { title: jobTitle(job) })}
      className="min-w-0 flex-1 truncate text-left text-ink hover:underline"
    >
      {jobTitle(job)}
      {job.kind === "single" && <span className="text-ink2">{l(" · 单页", " · single page")}</span>}
    </button>
  );

  return (
    <>
      <div className="fixed inset-0 z-40" onMouseDown={onClose} />
      <section
        role="dialog"
        aria-label={l("翻译队列", "Translation queue")}
        className="fixed bottom-11 left-4 z-50 flex max-h-[60vh] w-[460px] max-w-[calc(100vw-32px)] flex-col rounded-xl border border-line bg-panel text-sm text-ink shadow-[0_12px_36px_rgba(0,0,0,.22)]"
      >
        <header className="flex h-12 flex-none items-center justify-between border-b border-line px-4">
          <h2 className="font-bold">{l("翻译队列", "Translation queue")}</h2>
          {waiting.length > 0 && (
            <Button size="sm" variant="quiet" onClick={onClear} title={l("移出所有还没开始的卷，正在翻译的不受影响", "Take out every waiting volume. The one being translated goes on.")}>
              {l("清空排队", "Clear waiting")}
            </Button>
          )}
        </header>

        <div className="min-h-0 overflow-y-auto p-2">
          {queue.held && (
            <div className="mb-1 flex items-center gap-3 rounded-lg bg-warn-soft px-3 py-2">
              <span className="flex-1">{l("这是上次没翻完的队列，已暂停。", "Left over from last time, paused.")}</span>
              <Button size="sm" variant="primary" onClick={onResumeQueue}>
                {l("继续翻译", "Continue")}
              </Button>
            </div>
          )}

          {under.map((job) => (
            <div key={job.id} className="flex h-10 items-center gap-2 rounded-lg px-2">
              <span aria-hidden="true" className={`mx-1 h-2 w-2 flex-none rounded-full ${job.state === "paused" ? "bg-warn" : "animate-pulse bg-main"}`} />
              {title(job)}
              <span className="flex-none text-[13px] text-ink2">
                {job.state === "paused" ? l("已暂停 ", "Paused ") : ""}
                {job.donePages} / {job.totalPages}
              </span>
              {job.state === "paused" ? (
                <Button size="sm" onClick={() => onResume(job)}>{l("继续", "Resume")}</Button>
              ) : (
                <Button size="sm" onClick={() => onPause(job)}>{l("暂停", "Pause")}</Button>
              )}
              <Button size="sm" variant="quiet" onClick={() => onStop(job)} title={l("已完成的页保留", "Finished pages are kept")}>
                {l("停止", "Stop")}
              </Button>
            </div>
          ))}

          {waiting.length > 0 && under.length > 0 && <div className="mx-2 my-1 border-t border-line" />}
          <ol aria-label={l("排队中的卷", "Waiting volumes")}>
            {waiting.map((job, index) => (
              <li
                key={job.id}
                style={{ transform: `translateY(${shift(index)}px)` }}
                className={`flex h-10 items-center gap-2 rounded-lg px-2 ${
                  drag?.from === index ? "relative z-10 bg-panel shadow-[0_4px_14px_rgba(0,0,0,.18)]" : drag ? "transition-transform" : "hover:bg-sunk"
                }`}
              >
                <button
                  type="button"
                  onPointerDown={(event) => startDrag(event, index)}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                    event.preventDefault();
                    move(index, index + (event.key === "ArrowUp" ? -1 : 1));
                  }}
                  disabled={waiting.length < 2}
                  aria-label={l("调整「{title}」的顺序", 'Move "{title}"', { title: jobTitle(job) })}
                  title={l("拖动调整顺序，也可以用上下方向键", "Drag to reorder, or use the arrow keys")}
                  className="w-4 flex-none cursor-grab touch-none text-center text-ink2 active:cursor-grabbing disabled:invisible"
                >
                  ⠿
                </button>
                {title(job)}
                <span className="flex-none text-[13px] text-ink2">
                  {job.donePages > 0
                    ? `${job.donePages} / ${job.totalPages}`
                    : l("{n} 页", job.totalPages === 1 ? "1 page" : "{n} pages", { n: job.totalPages })}
                </span>
                <button
                  type="button"
                  onClick={() => onRemove(job)}
                  aria-label={l("把「{title}」移出队列", 'Take "{title}" out of the queue', { title: jobTitle(job) })}
                  title={l("移出队列", "Leave queue")}
                  className="flex h-7 w-7 flex-none items-center justify-center rounded-md text-ink2 hover:bg-line hover:text-ink"
                >
                  ✕
                </button>
              </li>
            ))}
          </ol>

          {queue.jobs.length === 0 && <p className="px-3 py-4 text-ink2">{l("队列是空的。", "Nothing in the queue.")}</p>}
        </div>
      </section>
    </>
  );
};
