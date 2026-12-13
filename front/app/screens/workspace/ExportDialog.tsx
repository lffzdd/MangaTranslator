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

type ReadyBackend = Extract<BackendState, { status: "ready" }>;
type Mode = "split" | "whole";

const FORMATS: { value: OutputFormat; label: string; hint: string }[] = [
  { value: "cbz", label: "CBZ", hint: "漫画阅读器通用" },
  { value: "epub", label: "EPUB", hint: "电子书阅读器" },
  { value: "zip", label: "ZIP", hint: "纯图片" },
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
      setOutcome({ ok: false, text: "本地引擎没有连上，暂时不能导出。" });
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
      setBusy(jobs.length > 1 ? `正在打包 ${i + 1} / ${jobs.length}…` : "正在打包…");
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
        setOutcome({
          ok: false,
          text: `「${job.name}」导出失败：${result.message || "未知错误"}${written.length ? `（前 ${written.length} 个已导出）` : ""}`,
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
        ? `已导出 · ${first}${written.length > 1 ? ` 等 ${written.length} 个文件` : ""}`
        : `已开始下载 · ${first}${written.length > 1 ? ` 等 ${written.length} 个文件` : ""}`,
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
            导出《{title}》
          </h2>
          <div className="flex-1" />
          <button
            onClick={onClose}
            disabled={!!busy}
            aria-label="关闭"
            className="flex h-9 w-9 items-center justify-center rounded-lg bg-sunk hover:bg-line"
          >
            ✕
          </button>
        </div>

        {multi && (
          <div className="flex gap-2.5">
            <button aria-pressed={mode === "split"} onClick={() => setMode("split")} className={choice(mode === "split")}>
              <span className="text-[15px] font-bold">按卷分别导出</span>
              <span className="text-[13px] text-ink2">每卷一个文件</span>
            </button>
            <button aria-pressed={mode === "whole"} onClick={() => setMode("whole")} className={choice(mode === "whole")}>
              <span className="text-[15px] font-bold">整部合成一个文件</span>
              <span className="text-[13px] text-ink2">按卷顺序拼接，{volumes.length} 卷都放进去</span>
            </button>
          </div>
        )}

        {multi && mode === "split" && (
          <div className="flex max-h-[220px] flex-col gap-2 overflow-auto" role="group" aria-label="要导出的卷">
            {volumes.map((v, index) => {
              const on = selected.has(v.id);
              const note =
                v.finishedCount === 0
                  ? "还没有翻完的页"
                  : v.finishedCount < v.pageCount
                    ? `${v.finishedCount} / ${v.pageCount} 页已完成`
                    : `${v.pageCount} 页 · 全部完成`;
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
                  <span className={`text-[13px] ${partial ? "text-warn" : "text-ok"}`}>{note}</span>
                </button>
              );
            })}
          </div>
        )}

        {totals.done < totals.pages && (
          <div className="flex flex-col gap-2">
            <div className="text-sm font-bold">还没翻完的页</div>
            <div className="flex gap-2">
              <button
                aria-pressed={scope === "finished_only"}
                onClick={() => setScope("finished_only")}
                className={`${choice(scope === "finished_only")} !py-2.5`}
              >
                <span className="text-sm font-bold">跳过，只导出完成的页</span>
              </button>
              <button aria-pressed={scope === "all"} onClick={() => setScope("all")} className={`${choice(scope === "all")} !py-2.5`}>
                <span className="text-sm font-bold">用原图占位</span>
              </button>
            </div>
          </div>
        )}

        <div className="flex flex-col gap-2">
          <div className="text-sm font-bold">格式</div>
          <div className="flex gap-2">
            {FORMATS.map((f) => (
              <button
                key={f.value}
                aria-pressed={format === f.value}
                onClick={() => onChangeFormat(f.value)}
                className={`${choice(format === f.value)} !py-2.5`}
              >
                <span className="font-bold">{f.label}</span>
                <span className="text-xs text-ink2">{f.hint}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2.5 rounded-[10px] bg-sunk px-3 py-2.5 text-sm">
          <span className="shrink-0 text-ink2">保存到</span>
          {desktop === false ? (
            <span className="flex-1 text-ink2">浏览器的下载文件夹</span>
          ) : (
            <>
              <span className="min-w-0 flex-1 truncate" title={folder ?? undefined}>
                {folder ?? "导出时选择文件夹"}
              </span>
              <button onClick={() => void chooseFolder()} disabled={!!busy} className="shrink-0 font-bold text-main hover:underline">
                {folder ? "更改" : "选择"}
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
                className="shrink-0 text-sm underline"
              >
                在访达中显示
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
                  ? `导出 ${fileCount} 个 ${format.toUpperCase()} 文件 · 共 ${pagesOut} 页`
                  : mode === "split" && targets.length === 0
                    ? "先选要导出的卷"
                    : "没有可导出的页")}
            </Button>
          </>
        )}
      </div>
    </div>
  );
};
