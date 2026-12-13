import React, { useMemo, useRef, useState } from "react";
import type { ComicProject } from "@/types";
import { Button } from "@/ui/Button";

export interface LibraryProps {
  projects: ComicProject[];
  isLoading: boolean;
  /** Project with a running or paused job, so its card can say so. */
  runningProjectId: string | null;
  runningState: "running" | "paused" | null;
  notice: string | null;
  onDismissNotice: () => void;
  onOpenProject: (projectId: string) => void;
  onImport: (files: File[]) => Promise<void>;
  onRenameProject: (projectId: string, title: string) => void;
  onDeleteProject: (projectId: string) => void;
}

const COVER_TINTS = ["#2E3A59", "#7A4E2D", "#4B5B4F", "#8A3B3B", "#4A4A6A", "#5C4B3B"];

function tintFor(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) | 0;
  return COVER_TINTS[Math.abs(hash) % COVER_TINTS.length];
}

function describe(project: ComicProject, runningState: LibraryProps["runningState"]): { text: string; tone: string; bar: string } {
  const { pageCount, finishedCount } = project;
  if (runningState === "running") return { text: `翻译中 · ${finishedCount} / ${pageCount}`, tone: "text-main", bar: "bg-main" };
  if (runningState === "paused") return { text: `已暂停 · ${finishedCount} / ${pageCount}`, tone: "text-warn", bar: "bg-warn" };
  if (pageCount === 0) return { text: "还没有页面", tone: "text-ink2", bar: "bg-main" };
  if (finishedCount >= pageCount) return { text: "已完成", tone: "text-ok", bar: "bg-ok" };
  if (finishedCount === 0) return { text: "已导入，等待开始", tone: "text-ink2", bar: "bg-main" };
  return { text: `进行到一半 · ${finishedCount} / ${pageCount}`, tone: "text-warn", bar: "bg-warn" };
}

const ProjectCard: React.FC<{
  project: ComicProject;
  runningState: LibraryProps["runningState"];
  onOpen: () => void;
  onRename: (title: string) => void;
  onDelete: () => void;
}> = ({ project, runningState, onOpen, onRename, onDelete }) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(project.title);
  const status = describe(project, runningState);
  const pct = project.pageCount > 0 ? Math.round((project.finishedCount / project.pageCount) * 100) : 0;
  const volumes = project.volumeCount ?? 0;

  const commitRename = () => {
    const next = title.trim();
    if (next && next !== project.title) onRename(next);
    setRenaming(false);
  };

  return (
    <div className="group relative flex flex-col gap-2.5 rounded-xl border border-line bg-panel p-3 text-ink transition hover:border-ink2">
      <button type="button" onClick={onOpen} className="flex flex-col gap-2.5 text-left" aria-label={`打开 ${project.title}`}>
        <div
          className="flex aspect-[3/4] items-center justify-center overflow-hidden rounded-lg text-[#F6F3EC]"
          style={{ background: tintFor(project.id) }}
        >
          {project.coverThumbnailUrl ? (
            <img src={project.coverThumbnailUrl} alt="" className="h-full w-full object-cover" draggable={false} />
          ) : (
            <span className="font-serif text-[22px] font-bold tracking-[4px] [writing-mode:vertical-rl]">{project.title}</span>
          )}
        </div>
      </button>
      {renaming ? (
        <input
          autoFocus
          value={title}
          aria-label="作品名"
          onChange={(e) => setTitle(e.target.value)}
          onBlur={commitRename}
          onKeyDown={(e) => {
            if (e.key === "Enter") commitRename();
            if (e.key === "Escape") {
              setTitle(project.title);
              setRenaming(false);
            }
          }}
          className="h-8 rounded-md border border-main bg-bg px-2 text-base font-bold text-ink outline-none"
        />
      ) : (
        <div className="truncate text-base font-bold" title={project.title}>
          {project.title}
        </div>
      )}
      <div className="text-[13px] text-ink2">
        {volumes > 1 ? `${volumes} 卷` : "单卷"} · {project.pageCount} 页
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-sunk">
        <div className={`h-full rounded-full ${status.bar}`} style={{ width: `${pct}%` }} />
      </div>
      <div className={`text-sm font-bold ${status.tone}`}>{status.text}</div>

      <button
        type="button"
        aria-label="更多操作"
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((open) => !open)}
        onBlur={() => window.setTimeout(() => setMenuOpen(false), 150)}
        className="absolute right-5 top-5 flex h-8 w-8 items-center justify-center rounded-full bg-panel/90 text-ink opacity-0 shadow transition group-hover:opacity-100 focus:opacity-100"
      >
        ⋯
      </button>
      {menuOpen && (
        <div role="menu" className="absolute right-5 top-14 z-10 flex w-32 flex-col rounded-lg border border-line bg-panel py-1 shadow-lg">
          <button
            type="button"
            role="menuitem"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setMenuOpen(false);
              setTitle(project.title);
              setRenaming(true);
            }}
            className="px-3 py-2 text-left text-sm hover:bg-sunk"
          >
            重命名
          </button>
          <button
            type="button"
            role="menuitem"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setMenuOpen(false);
              onDelete();
            }}
            className="px-3 py-2 text-left text-sm text-accent-ink hover:bg-sunk"
          >
            删除作品
          </button>
        </div>
      )}
    </div>
  );
};

export const Library: React.FC<LibraryProps> = ({
  projects,
  isLoading,
  runningProjectId,
  runningState,
  notice,
  onDismissNotice,
  onOpenProject,
  onImport,
  onRenameProject,
  onDeleteProject,
}) => {
  const [query, setQuery] = useState("");
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q ? projects.filter((p) => p.title.toLowerCase().includes(q)) : projects;
    return [...list].sort((a, b) => b.updatedAt - a.updatedAt);
  }, [projects, query]);

  const take = (list: FileList | null) => {
    const files = Array.from(list ?? []);
    if (files.length > 0) void onImport(files);
  };

  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-5 overflow-auto px-8 py-7"
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        take(e.dataTransfer?.files ?? null);
      }}
    >
      <div className="flex items-center gap-3">
        <h1 className="m-0 font-serif text-[26px] font-bold">作品库</h1>
        <span className="text-sm text-ink2">{projects.length} 部作品</span>
        <div className="flex-1" />
        <input
          aria-label="搜索作品"
          placeholder="搜索作品"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="h-10 w-[220px] rounded-[10px] border border-line bg-panel px-3.5 text-sm text-ink outline-none focus:border-main"
        />
        <Button variant="outline" onClick={() => folderInput.current?.click()}>
          选择文件夹
        </Button>
        <Button variant="primary" size="lg" onClick={() => fileInput.current?.click()}>
          导入作品
        </Button>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          accept="image/png,image/jpeg,image/bmp,image/webp,.cbz,.zip,.epub"
          onChange={(e) => {
            take(e.target.files);
            e.target.value = "";
          }}
        />
        <input
          ref={folderInput}
          type="file"
          hidden
          // @ts-expect-error webkitdirectory is not in the DOM typings
          webkitdirectory=""
          onChange={(e) => {
            take(e.target.files);
            e.target.value = "";
          }}
        />
      </div>

      {notice && (
        <div role="status" className="flex items-start gap-3 rounded-xl bg-warn-soft px-4 py-3 text-sm text-ink">
          <span className="flex-1 leading-relaxed">{notice}</span>
          <button type="button" onClick={onDismissNotice} aria-label="关闭提示" className="text-ink2 hover:text-ink">
            ✕
          </button>
        </div>
      )}

      <div
        className={`flex items-center gap-2 rounded-xl border-[1.5px] border-dashed px-5 py-4 text-[15px] transition ${
          dragging ? "border-main bg-main-soft text-ink" : "border-line text-ink2"
        }`}
      >
        把 EPUB、CBZ 或图片文件夹拖到这里。一次拖入多卷会自动识别卷号并排序。
      </div>

      {isLoading && projects.length === 0 ? (
        <div className="py-16 text-center text-ink2">正在读取作品库…</div>
      ) : projects.length === 0 ? (
        <div className="flex flex-col items-center gap-3 py-16 text-center">
          <div className="font-serif text-xl font-bold">还没有作品</div>
          <div className="max-w-md text-sm leading-relaxed text-ink2">
            导入一本漫画开始。支持 EPUB、CBZ、ZIP 和图片文件夹，导入后图片会保存在本机。
          </div>
          <Button variant="primary" size="lg" onClick={() => fileInput.current?.click()}>
            导入第一本漫画
          </Button>
        </div>
      ) : shown.length === 0 ? (
        <div className="py-16 text-center text-ink2">没有找到「{query}」</div>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-5">
          {shown.map((project) => (
            <ProjectCard
              key={project.id}
              project={project}
              runningState={project.id === runningProjectId ? runningState : null}
              onOpen={() => onOpenProject(project.id)}
              onRename={(title) => onRenameProject(project.id, title)}
              onDelete={() => onDeleteProject(project.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
};
