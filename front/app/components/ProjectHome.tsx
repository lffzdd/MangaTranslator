import React, { useEffect, useRef, useState } from "react";
import { Icon } from "@iconify/react";
import type { ComicProject, OutputFormat, ProjectVolume } from "@/types";

export interface ProjectHomeProps {
  project: ComicProject;
  volumes: ProjectVolume[];
  volumeSortMode: "auto" | "manual";
  runningVolumeId?: string | null;
  onBackToDashboard: () => void;
  onDeleteProject: () => Promise<void>;
  onOpenVolume: (volumeId: string) => void;
  onAddVolumeInputs: (files: File[]) => Promise<void>;
  onDeleteVolume: (volumeId: string) => Promise<void>;
  onRenameProject: (newTitle: string) => void;
  onRenameVolume: (volumeId: string, newName: string) => Promise<void>;
  onSetVolumeSortMode: (mode: "auto" | "manual") => Promise<void>;
  onMoveVolume: (volumeId: string, direction: "up" | "down") => Promise<void>;
  onChangeOutputFormat: (format: OutputFormat) => void;
  onExportProject: () => void;
  importNotice?: string | null;
  onDismissImportNotice?: () => void;
}

export const ProjectHome: React.FC<ProjectHomeProps> = ({
  project,
  volumes,
  volumeSortMode,
  runningVolumeId = null,
  onBackToDashboard,
  onDeleteProject,
  onOpenVolume,
  onAddVolumeInputs,
  onDeleteVolume,
  onRenameProject,
  onRenameVolume,
  onSetVolumeSortMode,
  onMoveVolume,
  onChangeOutputFormat,
  onExportProject,
  importNotice,
  onDismissImportNotice,
}) => {
  const [isRenamingProject, setIsRenamingProject] = useState(false);
  const [projectTitle, setProjectTitle] = useState(project.title);
  const [editingVolumeId, setEditingVolumeId] = useState<string | null>(null);
  const [editingVolumeName, setEditingVolumeName] = useState("");
  const volumeInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setProjectTitle(project.title);
    setIsRenamingProject(false);
  }, [project.id, project.title]);

  const runningVolume = runningVolumeId
    ? volumes.find((v) => v.id === runningVolumeId) ?? null
    : null;

  const submitProjectName = () => {
    const next = projectTitle.trim();
    if (next && next !== project.title) onRenameProject(next);
    setIsRenamingProject(false);
  };

  const startVolumeRename = (volume: ProjectVolume) => {
    setEditingVolumeId(volume.id);
    setEditingVolumeName(volume.name);
  };

  const submitVolumeName = async () => {
    if (!editingVolumeId) return;
    await onRenameVolume(editingVolumeId, editingVolumeName);
    setEditingVolumeId(null);
  };

  const handleInput = (files: FileList | null) => {
    if (files?.length) void onAddVolumeInputs(Array.from(files));
  };

  return (
    <div className="flex-1 overflow-y-auto bg-slate-50/80 select-none">
      <header className="border-b border-slate-200 bg-white px-6 py-4 shadow-2xs">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={onBackToDashboard}
              className="flex shrink-0 items-center gap-1.5 rounded-lg bg-slate-100 px-3 py-1.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-200"
            >
              <Icon icon="carbon:arrow-left" className="h-4 w-4" />
              项目大厅
            </button>
            <div className="h-5 w-px bg-slate-200" />
            {isRenamingProject ? (
              <div className="flex min-w-0 items-center gap-1">
                <input
                  autoFocus
                  value={projectTitle}
                  onChange={(event) => setProjectTitle(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") submitProjectName();
                    if (event.key === "Escape") setIsRenamingProject(false);
                  }}
                  className="min-w-0 rounded-lg border border-indigo-500 bg-slate-50 px-2.5 py-1 text-lg font-bold text-slate-900 focus:outline-none"
                />
                <button type="button" onClick={submitProjectName} className="rounded p-1 text-indigo-600 hover:bg-indigo-50" aria-label="保存项目名称">
                  <Icon icon="carbon:checkmark" className="h-4 w-4" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setProjectTitle(project.title);
                  setIsRenamingProject(true);
                }}
                className="flex min-w-0 items-center gap-2 rounded-lg px-1 py-0.5 text-left text-lg font-bold text-slate-900 hover:bg-slate-50 hover:text-indigo-600"
                title="重命名项目"
              >
                <span className="truncate">{project.title}</span>
                <Icon icon="carbon:edit" className="h-4 w-4 shrink-0 text-slate-400" />
              </button>
            )}
          </div>

          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
            <input
              ref={volumeInputRef}
              type="file"
              multiple
              accept="image/png,image/jpeg,image/bmp,image/webp,.cbz,.zip,.epub"
              className="hidden"
              onChange={(event) => {
                handleInput(event.target.files);
                event.target.value = "";
              }}
            />
            <input
              ref={folderInputRef}
              type="file"
              multiple
              {...({ webkitdirectory: "" } as React.InputHTMLAttributes<HTMLInputElement>)}
              className="hidden"
              onChange={(event) => {
                handleInput(event.target.files);
                event.target.value = "";
              }}
            />
            <span className="mr-1 hidden text-xs font-semibold text-slate-500 sm:inline">项目操作</span>
            <button
              type="button"
              onClick={() => {
                setProjectTitle(project.title);
                setIsRenamingProject(true);
              }}
              className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700"
            >
              <Icon icon="carbon:edit" className="h-3.5 w-3.5" />
              重命名项目
            </button>
            <button
              type="button"
              onClick={() => {
                if (confirm(`确定要删除项目“${project.title}”及其所有分卷、页面和翻译结果吗？`)) {
                  void onDeleteProject();
                }
              }}
              className="flex items-center gap-1.5 rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-semibold text-red-700 transition hover:bg-red-50"
            >
              <Icon icon="carbon:trash-can" className="h-3.5 w-3.5" />
              删除项目
            </button>
          </div>
        </div>
        {importNotice && (
          <div role="status" className="mx-auto mt-3 flex max-w-7xl items-start justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            <span>{importNotice}</span>
            {onDismissImportNotice && (
              <button type="button" onClick={onDismissImportNotice} aria-label="关闭提示" className="rounded p-0.5 hover:bg-amber-100">
                <Icon icon="carbon:close" className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}
      </header>

      <main className="mx-auto w-full max-w-7xl p-6">
        {runningVolume && (
          <div
            role="status"
            className="mb-5 flex items-center justify-between gap-3 rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-2.5 text-xs text-indigo-900 shadow-2xs"
          >
            <div className="flex items-center gap-2 min-w-0">
              <Icon icon="carbon:in-progress" className="h-4 w-4 shrink-0 animate-spin text-indigo-600" />
              <span className="truncate font-semibold">
                分卷「{runningVolume.name}」正在后台执行翻译任务
              </span>
            </div>
            <button
              type="button"
              onClick={() => onOpenVolume(runningVolume.id)}
              className="shrink-0 rounded-lg bg-indigo-600 px-3 py-1 font-semibold text-white hover:bg-indigo-700 transition"
            >
              返回查看实时进度
            </button>
          </div>
        )}

        <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <Icon icon="carbon:stacked-move" className="h-5 w-5 text-indigo-600" />
              分卷管理
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600">{volumes.length}</span>
            </div>
            <p className="mt-1 text-xs text-slate-500">导入 EPUB、CBZ 或目录创建新卷；每卷可单独查看、重命名、删除和进入工作区。</p>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 text-xs text-slate-600">
            <button
              type="button"
              onClick={() => volumeInputRef.current?.click()}
              className="flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 font-semibold text-indigo-700 transition hover:bg-indigo-100"
            >
              <Icon icon="carbon:add" className="h-4 w-4" />
              导入新卷
            </button>
            <button
              type="button"
              onClick={() => folderInputRef.current?.click()}
              className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-semibold text-slate-700 transition hover:bg-slate-50"
            >
              <Icon icon="carbon:folder-add" className="h-4 w-4" />
              导入目录
            </button>
            <span className="mx-1 hidden h-5 w-px bg-slate-200 lg:block" aria-hidden="true" />
            <span>{project.finishedCount} / {project.pageCount} 页已完成</span>
            <select
              value={volumeSortMode}
              onChange={(event) => void onSetVolumeSortMode(event.target.value as "auto" | "manual")}
              aria-label="卷排序方式"
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-semibold text-slate-700 focus:border-indigo-500 focus:outline-none"
            >
              <option value="auto">自动排序（按卷名）</option>
              <option value="manual">手动排序</option>
            </select>
            <select
              value={project.outputFormat}
              onChange={(event) => onChangeOutputFormat(event.target.value as OutputFormat)}
              aria-label="项目导出格式"
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-semibold text-slate-700 focus:border-indigo-500 focus:outline-none"
            >
              <option value="cbz">导出 CBZ</option>
              <option value="epub">导出 EPUB</option>
              <option value="zip">导出 ZIP</option>
            </select>
            {project.finishedCount > 0 && (
              <button type="button" onClick={onExportProject} className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 font-semibold text-indigo-700 hover:bg-indigo-100">
                导出项目
              </button>
            )}
          </div>
        </div>

        {volumes.length === 0 ? (
          <div className="flex min-h-[360px] flex-col items-center justify-center rounded-2xl border-2 border-dashed border-slate-300 bg-white/70 p-10 text-center">
            <div className="mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
              <Icon icon="carbon:book" className="h-7 w-7" />
            </div>
            <h2 className="text-sm font-bold text-slate-800">这个项目还没有分卷</h2>
            <p className="mt-1 max-w-sm text-xs leading-relaxed text-slate-500">导入一个 EPUB、CBZ 或图片目录，它会作为一个独立分卷出现在这里。</p>
            <button type="button" onClick={() => volumeInputRef.current?.click()} className="mt-5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700">
              导入第一个分卷
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {volumes.map((volume, index) => {
              const progress = volume.pageCount > 0 ? Math.round((volume.finishedCount / volume.pageCount) * 100) : 0;
              const editing = editingVolumeId === volume.id;
              const isRunning = runningVolumeId === volume.id;
              return (
                <article key={volume.id} className={`group overflow-hidden rounded-2xl border bg-white shadow-2xs transition hover:-translate-y-0.5 hover:shadow-md ${isRunning ? "border-indigo-400 ring-2 ring-indigo-500/20" : "border-slate-200 hover:border-indigo-300"}`}>
                  <button type="button" onClick={() => onOpenVolume(volume.id)} className="block w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-500">
                    <div className="relative flex aspect-[4/3] items-center justify-center overflow-hidden bg-slate-100">
                      {volume.coverThumbnailUrl ? <img src={volume.coverThumbnailUrl} alt="" className="h-full w-full object-cover transition duration-300 group-hover:scale-105" /> : <Icon icon="carbon:book" className="h-14 w-14 text-slate-300" />}
                      <span className="absolute left-3 top-3 rounded-full bg-slate-950/70 px-2 py-0.5 text-[10px] font-bold text-white">卷 {index + 1}</span>
                      {isRunning ? (
                        <span className="absolute right-3 top-3 flex items-center gap-1 rounded-full bg-indigo-600/95 px-2 py-0.5 text-[10px] font-bold text-white shadow-xs">
                          <Icon icon="carbon:in-progress" className="h-3 w-3 animate-spin" />
                          翻译中
                        </span>
                      ) : (
                        <span className="absolute right-3 top-3 rounded-full bg-white/90 px-2 py-0.5 text-[10px] font-semibold text-slate-700">{volume.pageCount} 页</span>
                      )}
                    </div>
                    <div className="p-3.5">
                      {editing ? (
                        <div className="flex items-center gap-1" onClick={(event) => event.stopPropagation()}>
                          <input autoFocus value={editingVolumeName} onChange={(event) => setEditingVolumeName(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") void submitVolumeName(); if (event.key === "Escape") setEditingVolumeId(null); }} className="min-w-0 flex-1 rounded border border-indigo-500 px-2 py-1 text-xs font-bold focus:outline-none" />
                          <button type="button" onClick={() => void submitVolumeName()} className="rounded p-1 text-indigo-600 hover:bg-indigo-50" aria-label="保存分卷名称"><Icon icon="carbon:checkmark" className="h-3.5 w-3.5" /></button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2">
                          <h3 className="min-w-0 flex-1 truncate text-sm font-bold text-slate-800">{volume.name}</h3>
                          <span className="shrink-0 text-[10px] font-medium uppercase text-slate-400">{volume.sourceKind}</span>
                        </div>
                      )}
                      <div className="mt-2 flex items-center justify-between text-xs text-slate-500"><span>{volume.finishedCount} / {volume.pageCount} 已完成</span><span className="font-semibold text-slate-700">{progress}%</span></div>
                      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-slate-100"><div className={`h-full ${progress === 100 ? "bg-emerald-500" : "bg-indigo-600"}`} style={{ width: `${progress}%` }} /></div>
                    </div>
                  </button>
                  <div className="flex items-center justify-between border-t border-slate-100 px-3.5 py-2.5 text-xs">
                    <button type="button" onClick={() => onOpenVolume(volume.id)} className="font-semibold text-indigo-600 hover:text-indigo-800">进入分卷 <Icon icon="carbon:arrow-right" className="inline h-3.5 w-3.5" /></button>
                    <div className="flex items-center gap-1.5">
                      {volumeSortMode === "manual" && (
                        <>
                          <button type="button" disabled={index === 0} onClick={() => void onMoveVolume(volume.id, "up")} className="rounded-md px-1.5 py-1 font-semibold text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-30" title="上移分卷">↑</button>
                          <button type="button" disabled={index === volumes.length - 1} onClick={() => void onMoveVolume(volume.id, "down")} className="rounded-md px-1.5 py-1 font-semibold text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-30" title="下移分卷">↓</button>
                        </>
                      )}
                      <button type="button" onClick={() => startVolumeRename(volume)} aria-label={`重命名分卷 ${volume.name}`} className="flex items-center gap-1 rounded-md px-2 py-1 font-semibold text-slate-600 hover:bg-slate-100 hover:text-slate-900">
                        <Icon icon="carbon:edit" className="h-3.5 w-3.5" />
                        重命名
                      </button>
                      <button type="button" onClick={() => { if (confirm(`确定要删除分卷“${volume.name}”及其页面吗？`)) void onDeleteVolume(volume.id); }} aria-label={`删除分卷 ${volume.name}`} className="flex items-center gap-1 rounded-md px-2 py-1 font-semibold text-red-600 hover:bg-red-50 hover:text-red-700">
                        <Icon icon="carbon:trash-can" className="h-3.5 w-3.5" />
                        删除
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </main>
    </div>
  );
};

export default ProjectHome;
