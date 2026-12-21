import React, { useEffect, useMemo, useRef, useState } from "react";
import type { OutputFormat, ProjectVolume } from "@/types";
import type { BackendState } from "@/utils/backend";
import {
  revealFile,
  exportWithEngine,
  joinPath,
  pickExportFolder,
  safeFileName,
  type ExportScope,
} from "@/utils/exportUtils";
import { volumeLabel } from "@/utils/volumeLabel";
import { Button } from "@/ui/Button";
import { useI18n, type LocalizedText } from "@/i18n";

type ReadyBackend = Extract<BackendState, { status: "ready" }>;
type Mode = "split" | "whole";

const FORMATS: { value: OutputFormat; label: string; hint: LocalizedText }[] = [
  { value: "cbz", label: "CBZ", hint: { "zh-CN": "漫画阅读器通用", en: "Standard comic readers" } },
  { value: "epub", label: "EPUB", hint: { "zh-CN": "电子书阅读器", en: "E-book readers" } },
  { value: "zip", label: "ZIP", hint: { "zh-CN": "纯图片", en: "Plain images" } },
];

const folderKey = (projectId: string) => `manga_studio_export_folder:${projectId}`;

export interface ExportDialogProps {
  backend: ReadyBackend | null;
  projectId: string;
  title: string;
  format: OutputFormat;
  volumes: ProjectVolume[];
  /** The open volume, preselected in "by volume" mode. */
  activeVolumeId: string | null;
  onChangeFormat: (format: OutputFormat) => void;
  onClose: () => void;
}

interface Outcome {
  ok: boolean;
  text: string;
  revealPath?: string;
}

export const ExportDialog: React.FC<ExportDialogProps> = ({
  backend,
  projectId,
  title,
  format,
  volumes,
  activeVolumeId,
  onChangeFormat,
  onClose,
}) => {
  const { l, pick } = useI18n();
  const multi = volumes.length > 1;
  const [mode, setMode] = useState<Mode>(multi ? "split" : "whole");
  const [selected, setSelected] = useState<Set<string>>(() => {
    const ready = volumes.filter((v) => v.finishedCount > 0).map((v) => v.id);
    if (activeVolumeId && ready.includes(activeVolumeId)) return new Set([activeVolumeId]);
    return new Set(ready);
  });
  const [scope, setScope] = useState<ExportScope>("finished_only");
  const [folder, setFolder] = useState<string | null>(() => {
    try {
      return localStorage.getItem(folderKey(projectId));
    } catch {
      return null;
    }
  });
  const [desktop, setDesktop] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    panelRef.current?.focus();
    // The save dialog only exists inside the desktop app.
    import("@tauri-apps/api/core")
      .then((core) => setDesktop(typeof core.isTauri === "function" ? core.isTauri() : false))
      .catch(() => setDesktop(false));
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const totals = useMemo(() => {
    const pages = volumes.reduce((n, v) => n + v.pageCount, 0);
    const done = volumes.reduce((n, v) => n + v.finishedCount, 0);
    return { pages, done };
  }, [volumes]);

  const targets = mode === "whole" ? volumes : volumes.filter((v) => selected.has(v.id));
  const pagesOut = targets.reduce((n, v) => n + (scope === "all" ? v.pageCount : v.finishedCount), 0);
  const exportable = targets.some((v) => (scope === "all" ? v.pageCount : v.finishedCount) > 0);
  const fileCount =
    mode === "whole" ? 1 : targets.filter((v) => (scope === "all" ? v.pageCount : v.finishedCount) > 0).length;

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const chooseFolder = async (): Promise<string | null> => {
    const picked = await pickExportFolder();
    if (picked === "unavailable") {
      setDesktop(false);
      return null;
    }
    if (picked) {
      setFolder(picked);
      try {
        localStorage.setItem(folderKey(projectId), picked);
      } catch {
        // ignore
      }
    }
    return picked;
  };

  const run = async () => {
    if (!backend) {
      setOutcome({ ok: false, text: l("本地引擎没有连上，暂时不能导出。", "Local engine is offline — cannot export right now.") });
      return;
    }
    let dir = folder;
    if (desktop && !dir) {
      dir = await chooseFolder();
      if (!dir) return;
    }
    setOutcome(null);
    const jobs =
      mode === "whole"
        ? [{ volumeId: undefined as string | undefined, name: title }]
        : targets
            .filter((v) => (scope === "all" ? v.pageCount : v.finishedCount) > 0)
            .map((v) => ({ volumeId: v.id, name: `${title} ${volumeLabel(v.name, volumes.indexOf(v))}` }));
    const written: string[] = [];
    for (let i = 0; i < jobs.length; i++) {
      const job = jobs[i];
      setBusy(
        jobs.length > 1
          ? l("正在打包 {i} / {total}…", "Packaging {i} / {total}…", { i: i + 1, total: jobs.length })
          : l("正在打包…", "Packaging…"),
      );
      const filename = `${safeFileName(job.name)}.${format}`;
      const result = await exportWithEngine(backend, {
        projectId,
        volumeId: job.volumeId,
        format,
        scope,
        filename,
        targetPath: desktop && dir ? joinPath(dir, filename) : null,
      });
      if (result.status !== "ok") {
        setBusy(null);
        const errMsg = result.message || l("未知错误", "Unknown error");
        setOutcome({
          ok: false,
          text: written.length
            ? l("「{name}」导出失败：{msg}（前 {n} 个已导出）", 'Failed to export "{name}": {msg} ({n} earlier file(s) exported)', {
                name: job.name,
                msg: errMsg,
                n: written.length,
              })
            : l("「{name}」导出失败：{msg}", 'Failed to export "{name}": {msg}', { name: job.name, msg: errMsg }),
        });
        return;
      }
      written.push(result.targetPath || result.filename || filename);
    }
    setBusy(null);
    const first = written[0]?.split(/[\\/]/).pop() ?? "";
    setOutcome({
      ok: true,
      text: desktop
        ? written.length > 1
          ? l("已导出 · {first} 等 {n} 个文件", "Exported · {first} and {more} more", { first, n: written.length, more: written.length - 1 })
          : l("已导出 · {first}", "Exported · {first}", { first })
        : written.length > 1
          ? l("已开始下载 · {first} 等 {n} 个文件", "Download started · {first} and {more} more", { first, n: written.length, more: written.length - 1 })
          : l("已开始下载 · {first}", "Download started · {first}", { first }),
      revealPath: desktop ? written[0] : undefined,
    });
  };

  const choice = (active: boolean) =>
    `flex flex-1 flex-col items-start gap-0.5 rounded-xl px-4 py-3 text-left ${
      active ? "border-2 border-main bg-main-soft" : "border border-line hover:border-main"
    }`;

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/45" onMouseDown={() => !busy && onClose()}>
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="export-title"
        onMouseDown={(e) => e.stopPropagation()}
        className="flex max-h-[92vh] w-[620px] max-w-[calc(100vw-32px)] flex-col gap-[18px] overflow-auto rounded-2xl bg-panel p-7 text-ink shadow-[0_20px_60px_rgba(0,0,0,.3)] outline-none"
      >
        <div className="flex items-center">
          <h2 id="export-title" className="font-serif text-[22px] font-bold">
            {l("导出《{title}》", 'Export "{title}"', { title })}
          </h2>
          <div className="flex-1" />
          <button
            onClick={onClose}
            disabled={!!busy}
            aria-label={l("关闭", "Close")}
            className="flex h-9 w-9 items-center justify-center rounded-lg bg-sunk hover:bg-line"
          >
            ✕
          </button>
        </div>

        {multi && (
          <div className="flex gap-2.5">
            <button aria-pressed={mode === "split"} onClick={() => setMode("split")} className={choice(mode === "split")}>
              <span className="text-[15px] font-bold">{l("按卷分别导出", "Export by volume")}</span>
              <span className="text-[13px] text-ink2">{l("每卷一个文件", "One file per volume")}</span>
            </button>
            <button aria-pressed={mode === "whole"} onClick={() => setMode("whole")} className={choice(mode === "whole")}>
              <span className="text-[15px] font-bold">{l("整部合成一个文件", "Combine into one file")}</span>
              <span className="text-[13px] text-ink2">
                {l("按卷顺序拼接，{n} 卷都放进去", "Merge all {n} volumes in order", { n: volumes.length })}
              </span>
            </button>
          </div>
        )}

        {multi && mode === "split" && (
          <div className="flex max-h-[220px] flex-col gap-2 overflow-auto" role="group" aria-label={l("要导出的卷", "Volumes to export")}>
            {volumes.map((v, index) => {
              const on = selected.has(v.id);
              const note =
                v.finishedCount === 0
                  ? l("还没有翻完的页", "No finished pages yet")
                  : v.finishedCount < v.pageCount
                    ? l("{done} / {total} 页已完成", "{done}/{total} pages done", { done: v.finishedCount, total: v.pageCount })
                    : l("{total} 页 · 全部完成", "{total} pages · Done", { total: v.pageCount });
              const partial = v.finishedCount < v.pageCount;
              return (
                <button
                  key={v.id}
                  role="checkbox"
                  aria-checked={on}
                  onClick={() => toggle(v.id)}
                  className={`flex items-center gap-3 rounded-[10px] border px-3.5 py-2.5 ${on ? "border-main" : "border-line"}`}
                >
                  <span
                    aria-hidden
                    className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] border-2 text-xs font-bold ${
                      on ? "border-main bg-main text-on-main" : "border-line"
                    }`}
                  >
                    {on ? "✓" : ""}
                  </span>
                  <span className="flex-1 truncate text-left text-[15px]">
                    {volumeLabel(v.name, index)}
                    {v.name && volumeLabel(v.name, index) !== v.name && <span className="text-ink2"> · {v.name}</span>}
                  </span>
                  <span className={`shrink-0 whitespace-nowrap text-[13px] ${partial ? "text-warn" : "text-ok"}`}>{note}</span>
                </button>
              );
            })}
          </div>
        )}

        {totals.done < totals.pages && (
          <div className="flex flex-col gap-2">
            <div className="text-sm font-bold">{l("还没翻完的页", "Unfinished pages")}</div>
            <div className="flex gap-2">
              <button
                aria-pressed={scope === "finished_only"}
                onClick={() => setScope("finished_only")}
                className={`${choice(scope === "finished_only")} !py-2.5`}
              >
                <span className="text-sm font-bold">{l("跳过，只导出完成的页", "Skip — finished pages only")}</span>
              </button>
              <button aria-pressed={scope === "all"} onClick={() => setScope("all")} className={`${choice(scope === "all")} !py-2.5`}>
                <span className="text-sm font-bold">{l("用原图占位", "Keep original image")}</span>
              </button>
            </div>
          </div>
        )}

        <div className="flex flex-col gap-2">
          <div className="text-sm font-bold">{l("格式", "Format")}</div>
          <div className="flex gap-2">
            {FORMATS.map((f) => (
              <button
                key={f.value}
                aria-pressed={format === f.value}
                onClick={() => onChangeFormat(f.value)}
                className={`${choice(format === f.value)} !py-2.5`}
              >
                <span className="font-bold">{f.label}</span>
                <span className="text-xs text-ink2">{pick(f.hint)}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2.5 rounded-[10px] bg-sunk px-3 py-2.5 text-sm">
          <span className="shrink-0 text-ink2">{l("保存到", "Save to")}</span>
          {desktop === false ? (
            <span className="flex-1 text-ink2">{l("浏览器的下载文件夹", "Browser downloads folder")}</span>
          ) : (
            <>
              <span className="min-w-0 flex-1 truncate" title={folder ?? undefined}>
                {folder ?? l("导出时选择文件夹", "Choose folder on export")}
              </span>
              <button onClick={() => void chooseFolder()} disabled={!!busy} className="shrink-0 whitespace-nowrap font-bold text-main hover:underline">
                {folder ? l("更改", "Change") : l("选择", "Choose")}
              </button>
            </>
          )}
        </div>

        {outcome?.ok ? (
          <div role="status" className="flex items-center gap-3 rounded-[10px] bg-ok-soft px-4 py-3 text-[15px] font-bold text-ok">
            <span className="min-w-0 flex-1 truncate">{outcome.text}</span>
            {outcome.revealPath && backend && (
              <button
                onClick={() => void revealFile(backend, outcome.revealPath!)}
                className="shrink-0 whitespace-nowrap text-sm underline"
              >
                {l("在访达中显示", "Show in Folder")}
              </button>
            )}
          </div>
        ) : (
          <>
            {outcome && (
              <div role="alert" className="select-text rounded-[10px] bg-accent-soft px-4 py-3 text-sm text-accent-ink">
                {outcome.text}
              </div>
            )}
            <Button variant="primary" size="lg" onClick={() => void run()} disabled={!exportable || !!busy}>
              {busy ??
                (exportable
                  ? l(
                      "导出 {files} 个 {fmt} 文件 · 共 {pages} 页",
                      fileCount === 1 ? "Export 1 {fmt} file · {pages} pages" : "Export {files} {fmt} files · {pages} pages",
                      { files: fileCount, fmt: format.toUpperCase(), pages: pagesOut },
                    )
                  : mode === "split" && targets.length === 0
                    ? l("先选要导出的卷", "Select volumes to export")
                    : l("没有可导出的页", "No exportable pages"))}
            </Button>
          </>
        )}
      </div>
    </div>
  );
};
