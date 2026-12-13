import React, { useState, useMemo, useRef } from "react";
import { Icon } from "@iconify/react";
import type { ComicProject, OutputFormat, SourceKind } from "@/types";
import { trapFocus } from "@/utils/focusTrap";

export interface ProjectDashboardProps {
  projects: ComicProject[];
  isLoading?: boolean;
  onOpenProject: (projectId: string) => void;
  onCreateProject: (title: string, format: OutputFormat) => Promise<string | void>;
  onDeleteProject: (projectId: string) => void;
  onRenameProject: (projectId: string, newTitle: string) => void;
  /** Rendered under the shelf, e.g. results that belong to no project. */
  footer?: React.ReactNode;
  onImportInputs: (files: File[], targetProjectId?: string) => Promise<void>;
  notice?: string | null;
  onDismissNotice?: () => void;
}

const KIND_BADGES: Record<SourceKind, { label: string; color: string }> = {
  epub: { label: "EPUB", color: "bg-purple-50 text-purple-700 border-purple-200" },
  folder: { label: "目录", color: "bg-blue-50 text-blue-700 border-blue-200" },
  archive: { label: "压缩包", color: "bg-amber-50 text-amber-700 border-amber-200" },
  single: { label: "单图", color: "bg-slate-50 text-slate-700 border-slate-200" },
};

export const ProjectDashboard: React.FC<ProjectDashboardProps> = ({
  projects,
  isLoading = false,
  onOpenProject,
  onCreateProject,
  onDeleteProject,
  onRenameProject,
  footer,
  onImportInputs,
  notice,
  onDismissNotice,
}) => {
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "done" | "todo">("all");
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [newProjectTitle, setNewProjectTitle] = useState("");
  const [newProjectFormat, setNewProjectFormat] = useState<OutputFormat>("cbz");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const createDialogRef = useRef<HTMLDivElement>(null);

  // Overall Statistics
  const stats = useMemo(() => {
    let totalPages = 0;
    let totalFinished = 0;
    let totalVolumes = 0;
    for (const p of projects) {
      totalPages += p.pageCount || 0;
      totalFinished += p.finishedCount || 0;
      totalVolumes += p.volumeCount ?? 0;
    }
    return {
      totalProjects: projects.length,
      totalPages,
      totalFinished,
      totalVolumes,
    };
  }, [projects]);

  // Filtered projects
  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return projects.filter((p) => {
      if (
        q &&
        !p.title.toLowerCase().includes(q) &&
        !(p.description && p.description.toLowerCase().includes(q))
      ) {
        return false;
      }
      const isDone = p.pageCount > 0 && p.finishedCount >= p.pageCount;
      if (statusFilter === "done") return isDone;
      if (statusFilter === "active") return !isDone && p.finishedCount > 0;
      if (statusFilter === "todo") return p.finishedCount === 0;
      return true;
    });
  }, [projects, searchQuery, statusFilter]);

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newProjectTitle.trim();
    if (!title) return;
    const newId = await onCreateProject(title, newProjectFormat);
    setIsCreateModalOpen(false);
    setNewProjectTitle("");
    if (newId) {
      onOpenProject(newId);
    }
  };

  const handleDropFiles = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const dropped = Array.from(e.dataTransfer?.files || []);
    if (dropped.length > 0) {
      await onImportInputs(dropped);
    }
  };

  return (
    <div
      className="flex-1 flex flex-col h-full overflow-y-auto bg-slate-50/80 select-none"
      onDrop={handleDropFiles}
      onDragOver={(e) => e.preventDefault()}
    >
      {/* Top Banner / Dashboard Header */}
      <header className="bg-white border-b border-slate-200/90 px-6 py-4 shrink-0 shadow-2xs">
        <div className="max-w-7xl mx-auto flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-indigo-600 flex items-center justify-center text-white shadow-xs">
                <Icon icon="carbon:catalog" className="w-5 h-5" />
              </div>
              <h1 className="text-lg font-bold text-slate-900 tracking-tight">
                书架
              </h1>
            </div>
            <p className="text-xs text-slate-500 mt-1 flex items-center gap-2">
              <span>共 {stats.totalProjects} 部作品</span>
              <span>•</span>
              <span>{stats.totalVolumes} 卷/章节</span>
              <span>•</span>
              <span>
                {stats.totalFinished} / {stats.totalPages} 页已翻译 (
                {stats.totalPages > 0
                  ? Math.round((stats.totalFinished / stats.totalPages) * 100)
                  : 0}
                %)
              </span>
            </p>
          </div>

          {/* Action Bar */}
          <div className="flex items-center gap-2.5 flex-wrap">
            <div className="flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200 text-[11px] font-semibold">
              {([
                ["all", "全部"],
                ["active", "进行中"],
                ["done", "已完成"],
                ["todo", "待翻译"],
              ] as const).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setStatusFilter(mode)}
                  className={`px-2 py-1 rounded transition ${
                    statusFilter === mode ? "bg-white text-slate-900 shadow-2xs" : "text-slate-500 hover:text-slate-800"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            {/* Search */}
            <div className="relative w-48 sm:w-60">
              <Icon
                icon="carbon:search"
                className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2"
              />
              <input
                type="text"
                placeholder="搜索项目作品…"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pl-8 pr-2.5 py-1.5 bg-slate-50 hover:bg-slate-100 focus:bg-white border border-slate-200 rounded-lg text-xs text-slate-800 placeholder-slate-400 focus:outline-none focus:border-indigo-500 transition"
              />
            </div>

            {/* Hidden Inputs */}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/png,image/jpeg,image/bmp,image/webp,.cbz,.zip,.epub"
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) {
                  void onImportInputs(Array.from(e.target.files));
                }
                e.target.value = "";
              }}
            />
            <input
              ref={folderInputRef}
              type="file"
              multiple
              {...({ webkitdirectory: "" } as React.InputHTMLAttributes<HTMLInputElement>)}
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) {
                  void onImportInputs(Array.from(e.target.files));
                }
                e.target.value = "";
              }}
            />

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-white hover:bg-slate-50 border border-slate-300 text-slate-700 text-xs font-semibold rounded-lg shadow-2xs transition active:scale-95"
              title="导入单行本 EPUB、CBZ 或漫画压缩包建立项目"
            >
              <Icon icon="carbon:document-add" className="w-4 h-4 text-slate-500" />
              <span>导入书籍包</span>
            </button>

            <button
              type="button"
              onClick={() => folderInputRef.current?.click()}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-white hover:bg-slate-50 border border-slate-300 text-slate-700 text-xs font-semibold rounded-lg shadow-2xs transition active:scale-95"
              title="选择整卷漫画文件夹导入建立项目"
            >
              <Icon icon="carbon:folder-add" className="w-4 h-4 text-slate-500" />
              <span>导入整卷目录</span>
            </button>

            <button
              type="button"
              onClick={() => setIsCreateModalOpen(true)}
              className="flex items-center gap-1.5 px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 active:scale-95 text-white text-xs font-semibold rounded-lg shadow-xs transition"
            >
              <Icon icon="carbon:add" className="w-4 h-4" />
              <span>新建漫画项目</span>
            </button>
          </div>
        </div>
        {notice && (
          <div
            role="status"
            className="max-w-7xl mx-auto mt-3 flex items-start justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800"
          >
            <span>{notice}</span>
            {onDismissNotice && (
              <button
                type="button"
                onClick={onDismissNotice}
                aria-label="关闭提示"
                className="shrink-0 rounded p-0.5 hover:bg-amber-100"
              >
                <Icon icon="carbon:close" className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        )}
      </header>

      {/* Main Content Area */}
      <main className="max-w-7xl mx-auto w-full p-6 flex-1 flex flex-col">
        {isLoading && projects.length === 0 ? (
          <div className="flex-1 min-h-[360px] flex flex-col items-center justify-center gap-2.5 text-slate-500 text-xs">
            <Icon icon="carbon:circle-dash" className="w-7 h-7 animate-spin text-indigo-500" />
            <span>正在加载漫画项目库…</span>
          </div>
        ) : projects.length === 0 ? (
          /* Empty State */
          <div
            onClick={() => fileInputRef.current?.click()}
            className="flex-1 min-h-[420px] flex flex-col items-center justify-center p-12 border-2 border-dashed border-slate-300 hover:border-indigo-400 bg-white/60 hover:bg-white/90 rounded-2xl cursor-pointer transition text-center shadow-2xs"
          >
            <div className="w-16 h-16 rounded-2xl bg-indigo-50 border border-indigo-100 flex items-center justify-center text-indigo-600 mb-4 shadow-2xs">
              <Icon icon="carbon:book" className="w-8 h-8" />
            </div>
            <h2 className="text-base font-bold text-slate-800 tracking-tight">
              暂无漫画项目，点击或拖入书籍开始
            </h2>
            <p className="text-xs text-slate-500 mt-1 max-w-md leading-relaxed">
              支持直接拖入 EPUB 单行本、CBZ/ZIP 漫画包或整卷图片目录。系统将自动建立独立项目、解析多卷并全量持久化，关闭应用数据永不丢失。
            </p>

            <div className="mt-6 flex items-center gap-3" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="flex items-center gap-1.5 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 active:scale-95 text-white text-xs font-semibold rounded-xl shadow-xs transition"
              >
                <Icon icon="carbon:document-add" className="w-4 h-4" />
                <span>导入 EPUB / 漫画包</span>
              </button>
              <button
                type="button"
                onClick={() => setIsCreateModalOpen(true)}
                className="flex items-center gap-1.5 px-4 py-2 bg-white hover:bg-slate-50 border border-slate-300 text-slate-700 text-xs font-semibold rounded-xl shadow-2xs transition"
              >
                <Icon icon="carbon:add" className="w-4 h-4" />
                <span>手动创建空白项目</span>
              </button>
            </div>
          </div>
        ) : filteredProjects.length === 0 ? (
          /* Search Empty */
          <div className="flex-1 flex flex-col items-center justify-center py-20 text-center">
            <Icon icon="carbon:search-locate" className="w-10 h-10 text-slate-300 mb-2" />
            <p className="text-sm font-semibold text-slate-600">未找到匹配的项目作品</p>
            <p className="text-xs text-slate-400 mt-1">请尝试更换搜索关键词或筛选条件</p>
            <button
              type="button"
              onClick={() => {
                setSearchQuery("");
                setStatusFilter("all");
              }}
              className="mt-3 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              清除筛选
            </button>
          </div>
        ) : (
          /* Projects Grid */
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5 gap-5">
            {filteredProjects.map((project) => {
              const badge = KIND_BADGES[project.sourceKind] || KIND_BADGES.single;
              const isAllDone =
                project.pageCount > 0 && project.finishedCount === project.pageCount;
              const progressPercent =
                project.pageCount > 0
                  ? Math.round((project.finishedCount / project.pageCount) * 100)
                  : 0;

              return (
                <div
                  key={project.id}
                  onClick={() => onOpenProject(project.id)}
                  className="group relative bg-white border border-slate-200/90 hover:border-indigo-400 rounded-2xl overflow-hidden shadow-2xs hover:shadow-md transition-all flex flex-col cursor-pointer"
                >
                  {/* Cover Aspect Container (3:4 Ratio) */}
                  <div className="relative aspect-[3/4] w-full bg-slate-100 overflow-hidden">
                    {project.coverThumbnailUrl ? (
                      <img
                        src={project.coverThumbnailUrl}
                        alt={project.title}
                        className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                      />
                    ) : (
                      <div className="w-full h-full flex flex-col items-center justify-center text-slate-400">
                        <Icon icon="carbon:book" className="w-12 h-12 stroke-1" />
                        <span className="text-[11px] mt-2 font-medium">暂无封面</span>
                      </div>
                    )}

                    {/* Top Badges */}
                    <div className="absolute top-2.5 inset-x-2.5 flex items-center justify-between pointer-events-none">
                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded-full border backdrop-blur-md shadow-2xs ${badge.color}`}
                      >
                        {badge.label}
                      </span>
                      {isAllDone ? (
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/90 text-white shadow-2xs backdrop-blur-md flex items-center gap-1">
                          <Icon icon="carbon:checkmark" className="w-3 h-3" />
                          已完成
                        </span>
                      ) : project.finishedCount > 0 ? (
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-600/90 text-white shadow-2xs backdrop-blur-md">
                          进行中
                        </span>
                      ) : (
                        <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-slate-900/60 text-white shadow-2xs backdrop-blur-md">
                          待翻译
                        </span>
                      )}
                    </div>

                    {/* Hover Overlay with Enter Button */}
                    <div className="absolute inset-0 bg-gradient-to-t from-slate-950/80 via-slate-950/20 to-transparent opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity flex flex-col justify-end p-3 text-white">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenProject(project.id);
                        }}
                        className="w-full py-2 bg-indigo-600 hover:bg-indigo-700 active:scale-95 text-white text-xs font-bold rounded-xl shadow-xs transition flex items-center justify-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900"
                      >
                        <span>进入项目</span>
                        <Icon icon="carbon:arrow-right" className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Card Body */}
                  <div className="p-3.5 flex-1 flex flex-col justify-between">
                    <div>
                      {/* Title editing or display */}
                      {editingId === project.id ? (
                        <div
                          className="flex items-center gap-1"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            type="text"
                            value={editingTitle}
                            onChange={(e) => setEditingTitle(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                onRenameProject(project.id, editingTitle.trim() || project.title);
                                setEditingId(null);
                              }
                              if (e.key === "Escape") setEditingId(null);
                            }}
                            autoFocus
                            className="w-full bg-slate-50 border border-indigo-500 rounded px-1.5 py-0.5 text-xs font-bold text-slate-900"
                          />
                          <button
                            type="button"
                            onClick={() => {
                              onRenameProject(project.id, editingTitle.trim() || project.title);
                              setEditingId(null);
                            }}
                            className="p-1 text-indigo-600 hover:bg-indigo-50 rounded"
                          >
                            <Icon icon="carbon:checkmark" className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ) : (
                        <h3
                          className="text-xs font-bold text-slate-800 line-clamp-1 group-hover:text-indigo-600 transition"
                          title={project.title}
                        >
                          {project.title}
                        </h3>
                      )}

                      {/* Meta subtitle */}
                      <div className="mt-1 flex items-center justify-between text-xs font-medium text-slate-600">
                        <span>
                          {project.volumeCount ?? 0} 卷 · {project.pageCount} 页
                        </span>
                        <span
                          className="uppercase text-[11px] font-semibold text-slate-600 bg-slate-100 px-1.5 py-0.5 rounded border border-slate-200/60 whitespace-nowrap"
                          title={`默认导出格式：${project.outputFormat.toUpperCase()}`}
                        >
                          导出 {project.outputFormat}
                        </span>
                      </div>

                      {/* Progress Bar */}
                      <div className="mt-2.5">
                        <div className="flex items-center justify-between text-xs text-slate-600 mb-1 font-medium">
                          <span>
                            {project.finishedCount} / {project.pageCount} 完成
                          </span>
                          <span className="font-semibold text-slate-800">
                            {progressPercent}%
                          </span>
                        </div>
                        <div className="w-full bg-slate-100 rounded-full h-1.5 overflow-hidden">
                          <div
                            className={`h-full transition-all duration-300 ${
                              isAllDone ? "bg-emerald-500" : "bg-indigo-600"
                            }`}
                            style={{ width: `${progressPercent}%` }}
                          />
                        </div>
                      </div>
                    </div>

                    {/* Card Footer Actions */}
                    <div className="mt-3.5 pt-2.5 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500 font-medium">
                      <button
                        type="button"
                        onClick={() => onOpenProject(project.id)}
                        className="flex items-center gap-1 font-semibold text-indigo-600 hover:text-indigo-800"
                      >
                        打开项目
                        <Icon icon="carbon:arrow-right" className="h-3.5 w-3.5" />
                      </button>
                      <span>{new Date(project.updatedAt).toLocaleDateString()}</span>

                      <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          title="重命名项目"
                          aria-label={`重命名项目 "${project.title}"`}
                          onClick={() => {
                            setEditingId(project.id);
                            setEditingTitle(project.title);
                          }}
                          className="p-1 hover:bg-slate-100 text-slate-500 hover:text-slate-800 rounded transition focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-500"
                        >
                          <Icon icon="carbon:edit" className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          title="删除项目"
                          aria-label={`删除项目 "${project.title}"`}
                          onClick={() => {
                            if (confirm(`确定要永久删除漫画项目 "${project.title}" 及其所有卷次和翻译成果吗？`)) {
                              onDeleteProject(project.id);
                            }
                          }}
                          className="p-1 hover:bg-red-50 text-slate-500 hover:text-red-600 rounded transition focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-red-500"
                        >
                          <Icon icon="carbon:trash-can" className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {footer}
      </main>

      {/* New Project Modal */}
      {isCreateModalOpen && (
        <div className="fixed inset-0 bg-slate-950/40 backdrop-blur-xs flex items-center justify-center p-4 z-50">
          <div
            ref={createDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="新建漫画项目"
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setIsCreateModalOpen(false);
              } else {
                trapFocus(event, createDialogRef.current);
              }
            }}
            className="bg-white rounded-2xl border border-slate-200 shadow-xl max-w-md w-full p-5 text-slate-800"
          >
            <div className="flex items-center justify-between pb-3 border-b border-slate-100 mb-4">
              <div className="flex items-center gap-2">
                <Icon icon="carbon:new-tab" className="w-5 h-5 text-indigo-600" />
                <h3 className="font-bold text-sm text-slate-900">新建漫画项目</h3>
              </div>
              <button
                type="button"
                onClick={() => setIsCreateModalOpen(false)}
                aria-label="关闭新建项目窗口"
                className="p-1 text-slate-400 hover:text-slate-600 rounded-md"
              >
                <Icon icon="carbon:close" className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateSubmit} className="space-y-3.5 text-xs">
              <div>
                <label className="block text-slate-600 font-semibold mb-1">
                  作品 / 项目名称 *
                </label>
                <input
                  type="text"
                  required
                  placeholder="例如：魔王讨伐后不想太显眼、葬送的芙莉莲"
                  value={newProjectTitle}
                  onChange={(e) => setNewProjectTitle(e.target.value)}
                  autoFocus
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-lg text-slate-800 font-medium focus:outline-none focus:border-indigo-500 focus:bg-white"
                />
              </div>

              <div>
                <label className="block text-slate-600 font-semibold mb-1">
                  默认导出打包格式
                </label>
                <select
                  value={newProjectFormat}
                  onChange={(e) => setNewProjectFormat(e.target.value as OutputFormat)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-lg text-slate-800 font-medium focus:outline-none focus:border-indigo-500 focus:bg-white"
                >
                  <option value="cbz">CBZ (漫画阅读器通用格式)</option>
                  <option value="epub">EPUB (电子书标准格式)</option>
                  <option value="zip">ZIP (标准压缩包)</option>
                </select>
                <p className="text-[11px] text-slate-400 mt-1">
                  建立项目后，可随时向项目内部添加多个 EPUB 单行本卷次或图片文件夹。
                </p>
              </div>

              <div className="pt-3 flex items-center justify-end gap-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setIsCreateModalOpen(false)}
                  className="px-3.5 py-1.5 text-slate-600 hover:bg-slate-100 rounded-lg font-medium transition"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={!newProjectTitle.trim()}
                  className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-700 active:scale-95 disabled:opacity-50 text-white rounded-lg font-semibold transition shadow-xs"
                >
                  创建并进入工作区
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default ProjectDashboard;
