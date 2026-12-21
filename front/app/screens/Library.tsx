import React, { useEffect, useMemo, useRef, useState } from "react";
import type { ComicProject } from "@/types";
import type { ImportPlan } from "@/hooks/useProjectManager";
import type { ImportResult } from "@/utils/comicArchive";
import { dragHasFiles, filesFromDrop } from "@/utils/dropFiles";
import { Button } from "@/ui/Button";
import { useI18n } from "@/i18n";

export interface LibraryProps {
  /** Scroll to this work's card and flash it (「在作品库中显示」 in the side nav). */
  highlight?: { id: string; nonce: number } | null;
  projects: ComicProject[];
  isLoading: boolean;
  /** Project with a running or paused job, so its card can say so. */
  runningProjectId: string | null;
  runningState: "running" | "paused" | null;
  notice: string | null;
  onDismissNotice: () => void;
  onOpenProject: (projectId: string) => void;
  /** Reads an import and says whether it looks like more volumes of a work already here. */
  onAnalyzeImport: (files: File[]) => Promise<ImportPlan | null>;
  onCreateWork: (result: ImportResult, title: string) => Promise<void>;
  /** Adds volumes to a work and opens it. */
  onAddVolumes: (projectId: string, source: File[] | ImportResult) => Promise<void>;
  /** Creates a work with no volumes yet and opens it. */
  onCreateEmpty: (title: string) => Promise<void>;
  onRenameProject: (projectId: string, title: string) => void;
  onDeleteProject: (projectId: string) => void;
}

const COVER_TINTS = ["#2E3A59", "#7A4E2D", "#4B5B4F", "#8A3B3B", "#4A4A6A", "#5C4B3B"];

function tintFor(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) | 0;
  return COVER_TINTS[Math.abs(hash) % COVER_TINTS.length];
}

function describe(
  project: ComicProject,
  runningState: LibraryProps["runningState"],
  l: (zh: string, en: string, vars?: Record<string, string | number>) => string,
): { text: string; tone: string; bar: string } {
  const { pageCount, finishedCount } = project;
  // The bar always shows finished pages, in the same green as the progress map.
  if (runningState === "running") {
    return { text: l("翻译中 · {done} / {total}", "Translating · {done} / {total}", { done: finishedCount, total: pageCount }), tone: "text-main", bar: "bg-ok animate-pulse" };
  }
  if (runningState === "paused") {
    return { text: l("已暂停 · {done} / {total}", "Paused · {done} / {total}", { done: finishedCount, total: pageCount }), tone: "text-warn", bar: "bg-ok" };
  }
  if (pageCount === 0) return { text: l("还没有页面", "No pages yet"), tone: "text-ink2", bar: "bg-ok" };
  if (finishedCount >= pageCount) return { text: l("已完成", "Completed"), tone: "text-ok", bar: "bg-ok" };
  if (finishedCount === 0) return { text: l("已导入，等待开始", "Imported, ready to start"), tone: "text-ink2", bar: "bg-ok" };
  return { text: l("进行到一半 · {done} / {total}", "In progress · {done} / {total}", { done: finishedCount, total: pageCount }), tone: "text-warn", bar: "bg-ok" };
}

const ProjectCard: React.FC<{
  project: ComicProject;
  runningState: LibraryProps["runningState"];
  onOpen: () => void;
  onRename: (title: string) => void;
  onDelete: () => void;
  onPickVolumes: (kind: "files" | "folder") => void;
  onDropVolumes: (files: File[]) => void;
  flash?: boolean;
}> = ({ project, runningState, onOpen, onRename, onDelete, onPickVolumes, onDropVolumes, flash }) => {
  const { l } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const [dropTarget, setDropTarget] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(project.title);
  const status = describe(project, runningState, l);
  const pct = project.pageCount > 0 ? Math.round((project.finishedCount / project.pageCount) * 100) : 0;
  const volumes = project.volumeCount ?? 0;

  const commitRename = () => {
    const next = title.trim();
    if (next && next !== project.title) onRename(next);
    setRenaming(false);
  };

  return (
    <div
      data-project-id={project.id}
      className={`group relative flex flex-col gap-2.5 rounded-xl border bg-panel p-3 text-ink transition hover:border-ink2 ${
        dropTarget || flash ? "border-main ring-2 ring-main" : "border-line"
      }`}
      onDragOver={(e) => {
        if (!dragHasFiles(e)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = "copy";
        setDropTarget(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTarget(false);
      }}
      onDrop={(e) => {
        if (!dragHasFiles(e)) return;
        e.preventDefault();
        e.stopPropagation();
        setDropTarget(false);
        void filesFromDrop(e.dataTransfer).then((files) => files.length > 0 && onDropVolumes(files));
      }}
    >
      {dropTarget && (
        <div className="pointer-events-none absolute inset-x-3 top-3 z-10 flex aspect-[3/4] items-center justify-center rounded-lg bg-main/85 px-3 text-center text-sm font-bold text-on-main">
          {l("松手加入「{title}」作为新卷", 'Drop to add as new volume to "{title}"', { title: project.title })}
        </div>
      )}
      <button type="button" onClick={onOpen} className="flex flex-col gap-2.5 text-left" aria-label={l("打开 {title}", "Open {title}", { title: project.title })}>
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
          aria-label={l("作品名", "Work title")}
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
        {volumes > 1
          ? l("{v} 卷 · {p} 页", "{v} vols · {p} pages", { v: volumes, p: project.pageCount })
          : l("单卷 · {p} 页", project.pageCount === 1 ? "1 vol · 1 page" : "1 vol · {p} pages", { p: project.pageCount })}
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-sunk">
        <div className={`h-full rounded-full ${status.bar}`} style={{ width: `${pct}%` }} />
      </div>
      <div className={`text-sm font-bold ${status.tone}`}>{status.text}</div>

      <button
        type="button"
        aria-label={l("更多操作", "More actions")}
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((open) => !open)}
        onBlur={() => window.setTimeout(() => setMenuOpen(false), 150)}
        className="absolute right-5 top-5 flex h-8 w-8 items-center justify-center rounded-full bg-panel/90 text-ink opacity-0 shadow transition group-hover:opacity-100 focus:opacity-100"
      >
        ⋯
      </button>
      {menuOpen && (
        <div role="menu" className="absolute right-5 top-14 z-10 flex min-w-[176px] flex-col rounded-lg border border-line bg-panel py-1 shadow-lg">
          <button
            type="button"
            role="menuitem"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setMenuOpen(false);
              onPickVolumes("files");
            }}
            className="whitespace-nowrap px-3 py-2 text-left text-sm hover:bg-sunk"
          >
            {l("添加卷（文件）…", "Add volumes (files)…")}
          </button>
          <button
            type="button"
            role="menuitem"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setMenuOpen(false);
              onPickVolumes("folder");
            }}
            className="whitespace-nowrap px-3 py-2 text-left text-sm hover:bg-sunk"
          >
            {l("添加卷（文件夹）…", "Add volumes (folder)…")}
          </button>
          <div className="my-1 h-px bg-line" />
          <button
            type="button"
            role="menuitem"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setMenuOpen(false);
              setTitle(project.title);
              setRenaming(true);
            }}
            className="whitespace-nowrap px-3 py-2 text-left text-sm hover:bg-sunk"
          >
            {l("重命名", "Rename")}
          </button>
          <button
            type="button"
            role="menuitem"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setMenuOpen(false);
              onDelete();
            }}
            className="whitespace-nowrap px-3 py-2 text-left text-sm text-accent-ink hover:bg-sunk"
          >
            {l("删除作品", "Delete work")}
          </button>
        </div>
      )}
    </div>
  );
};

/** The library's order for this session (kept across visits; reset on launch). */
const sessionOrder: string[] = [];

export const Library: React.FC<LibraryProps> = ({
  highlight,
  projects,
  isLoading,
  runningProjectId,
  runningState,
  notice,
  onDismissNotice,
  onOpenProject,
  onAnalyzeImport,
  onCreateWork,
  onAddVolumes,
  onCreateEmpty,
  onRenameProject,
  onDeleteProject,
}) => {
  const { l } = useI18n();
  const [query, setQuery] = useState("");
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  // "添加卷" from a card: which work the picked files go to.
  const volumeFileInput = useRef<HTMLInputElement>(null);
  const volumeFolderInput = useRef<HTMLInputElement>(null);
  const volumeTarget = useRef<string | null>(null);
  // An import that matches a work already in the library waits here for a choice.
  const [flashId, setFlashId] = useState<string | null>(null);
  useEffect(() => {
    if (!highlight) return;
    const timer = window.setTimeout(() => {
      document.querySelector(`[data-project-id="${highlight.id}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
      setFlashId(highlight.id);
    }, 80);
    const clear = window.setTimeout(() => setFlashId(null), 1800);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(clear);
    };
  }, [highlight]);
  const [pendingPlan, setPendingPlan] = useState<ImportPlan | null>(null);
  const [naming, setNaming] = useState(false);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q ? projects.filter((p) => p.title.toLowerCase().includes(q)) : projects;
    // Newest change first, but only as of the first time a work is seen this
    // session: translating or opening one does not reshuffle the grid.
    for (const project of [...projects].sort((a, b) => a.updatedAt - b.updatedAt)) {
      if (!sessionOrder.includes(project.id)) sessionOrder.unshift(project.id);
    }
    const place = (id: string) => sessionOrder.indexOf(id);
    return [...list].sort((a, b) => place(a.id) - place(b.id));
  }, [projects, query]);

  const importFiles = async (files: File[]) => {
    if (files.length === 0) return;
    const plan = await onAnalyzeImport(files);
    if (!plan) return;
    if (plan.match) setPendingPlan(plan);
    else await onCreateWork(plan.result, plan.title);
  };
  const take = (list: FileList | null) => void importFiles(Array.from(list ?? []));
  const pickVolumes = (projectId: string, kind: "files" | "folder") => {
    volumeTarget.current = projectId;
    (kind === "files" ? volumeFileInput : volumeFolderInput).current?.click();
  };
  const takeVolumes = (list: FileList | null) => {
    const files = Array.from(list ?? []);
    const target = volumeTarget.current;
    volumeTarget.current = null;
    if (target && files.length > 0) void onAddVolumes(target, files);
  };

  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-5 overflow-auto px-8 py-7"
      onDragOver={(e) => {
        if (!dragHasFiles(e)) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(e) => {
        if (!dragHasFiles(e)) return;
        e.preventDefault();
        setDragging(false);
        void filesFromDrop(e.dataTransfer).then(importFiles);
      }}
    >
      <div className="flex items-center gap-3">
        <h1 className="m-0 font-serif text-[26px] font-bold">{l("作品库", "Library")}</h1>
        <span className="whitespace-nowrap text-sm text-ink2">
          {l("{n} 部作品", projects.length === 1 ? "1 work" : "{n} works", { n: projects.length })}
        </span>
        <div className="flex-1" />
        <input
          aria-label={l("搜索作品", "Search library")}
          placeholder={l("搜索作品", "Search library")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="h-10 w-[220px] rounded-[10px] border border-line bg-panel px-3.5 text-sm text-ink outline-none focus:border-main"
        />
        <Button variant="quiet" className="whitespace-nowrap" onClick={() => setNaming(true)} title={l("先起名，之后再往里加卷", "Create a work first and add volumes later")}>
          {l("新建空作品", "New Work")}
        </Button>
        <Button variant="outline" className="whitespace-nowrap" onClick={() => folderInput.current?.click()}>
          {l("选择文件夹", "Add Folder")}
        </Button>
        <Button variant="primary" size="lg" className="whitespace-nowrap" onClick={() => fileInput.current?.click()}>
          {l("导入作品", "Import")}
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
        <input
          ref={volumeFileInput}
          type="file"
          multiple
          hidden
          accept="image/png,image/jpeg,image/bmp,image/webp,.cbz,.zip,.epub"
          onChange={(e) => {
            takeVolumes(e.target.files);
            e.target.value = "";
          }}
        />
        <input
          ref={volumeFolderInput}
          type="file"
          hidden
          // @ts-expect-error webkitdirectory is not in the DOM typings
          webkitdirectory=""
          onChange={(e) => {
            takeVolumes(e.target.files);
            e.target.value = "";
          }}
        />
      </div>

      {notice && (
        <div role="status" className="flex items-start gap-3 rounded-xl bg-warn-soft px-4 py-3 text-sm text-ink">
          <span className="flex-1 leading-relaxed">{notice}</span>
          <button type="button" onClick={onDismissNotice} aria-label={l("关闭提示", "Dismiss notice")} className="text-ink2 hover:text-ink">
            ✕
          </button>
        </div>
      )}

      <div
        className={`flex items-center gap-2 rounded-xl border-[1.5px] border-dashed px-5 py-4 text-[15px] transition ${
          dragging ? "border-main bg-main-soft text-ink" : "border-line text-ink2"
        }`}
      >
        {dragging
          ? l("松手导入。和已有作品同名的，会问你要不要加进去。", "Drop to import. Matching titles will prompt to merge as new volumes.")
          : l("把 EPUB、CBZ 或图片文件夹拖到这里新建作品；拖到某部作品上，就作为新卷加入它。", "Drop EPUB, CBZ, or image folders here to create a new work — or drop onto a card to add volumes.")}
      </div>

      {isLoading && projects.length === 0 ? (
        <div className="py-16 text-center text-ink2">{l("正在读取作品库…", "Loading library…")}</div>
      ) : projects.length === 0 ? (
        <div className="flex flex-col items-center gap-3 py-16 text-center">
          <div className="font-serif text-xl font-bold">{l("还没有作品", "Your library is empty")}</div>
          <div className="max-w-md text-sm leading-relaxed text-ink2">
            {l("导入一本漫画开始。支持 EPUB、CBZ、ZIP 和图片文件夹，导入后图片会保存在本机。", "Import a manga to get started. Supports EPUB, CBZ, ZIP, and image folders — all files stay on your device.")}
          </div>
          <Button variant="primary" size="lg" onClick={() => fileInput.current?.click()}>
            {l("导入第一本漫画", "Import First Manga")}
          </Button>
        </div>
      ) : shown.length === 0 ? (
        <div className="py-16 text-center text-ink2">{l("没有找到「{query}」", 'No works matching "{query}"', { query })}</div>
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
              onPickVolumes={(kind) => pickVolumes(project.id, kind)}
              onDropVolumes={(files) => void onAddVolumes(project.id, files)}
              flash={flashId === project.id}
            />
          ))}
        </div>
      )}

      {naming && (
        <NameDialog
          taken={projects.map((project) => project.title)}
          onCancel={() => setNaming(false)}
          onCreate={(title) => {
            setNaming(false);
            void onCreateEmpty(title);
          }}
        />
      )}

      {pendingPlan?.match && (
        <MergeDialog
          plan={pendingPlan}
          onAdd={() => {
            const plan = pendingPlan;
            setPendingPlan(null);
            if (plan.match) void onAddVolumes(plan.match.id, plan.result);
          }}
          onCreate={() => {
            const plan = pendingPlan;
            setPendingPlan(null);
            void onCreateWork(plan.result, plan.title);
          }}
          onCancel={() => setPendingPlan(null)}
        />
      )}
    </div>
  );
};

const MergeDialog: React.FC<{
  plan: ImportPlan;
  onAdd: () => void;
  onCreate: () => void;
  onCancel: () => void;
}> = ({ plan, onAdd, onCreate, onCancel }) => {
  const { l } = useI18n();
  const addRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    addRef.current?.focus();
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onCancel();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel]);
  const { result, match } = plan;
  const names = result.groups.map((group) => group.name);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onMouseDown={onCancel}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="merge-title"
        onMouseDown={(e) => e.stopPropagation()}
        className="flex w-[460px] flex-col gap-3 rounded-2xl border border-line bg-panel p-6 text-ink shadow-2xl"
      >
        <h2 id="merge-title" className="m-0 text-lg font-bold">
          {l("加入「{title}」？", 'Add to "{title}"?', { title: match?.title ?? "" })}
        </h2>
        <div className="text-sm leading-relaxed text-ink2">
          {names.length === 1
            ? l(
                "作品库里已经有「{title}」。这次导入的「{vol}」（共 {pages} 页）看起来是同一部作品，可以作为新卷加进去，会按卷号自动排好。",
                '"{title}" is already in your library. "{vol}" ({pages} pages) looks like part of the same series — add it as a new volume and it will be sorted automatically.',
                { title: match?.title ?? "", vol: names[0], pages: result.files.length },
              )
            : l(
                "作品库里已经有「{title}」。这次导入的 {count} 卷（共 {pages} 页）看起来是同一部作品，可以作为新卷加进去，会按卷号自动排好。",
                '"{title}" is already in your library. These {count} volumes ({pages} pages) look like part of the same series — add them as new volumes and they will be sorted automatically.',
                { title: match?.title ?? "", count: names.length, pages: result.files.length },
              )}
        </div>
        {names.length > 1 && (
          <ul className="m-0 max-h-32 list-none overflow-y-auto rounded-lg bg-sunk px-3 py-2 text-[13px] text-ink2">
            {names.map((name, index) => (
              <li key={index} className="truncate">
                {name}
              </li>
            ))}
          </ul>
        )}
        <div className="mt-2 flex justify-end gap-2">
          <Button onClick={onCancel}>{l("取消", "Cancel")}</Button>
          <Button variant="outline" onClick={onCreate}>
            {l("新建一部作品", "Create New Work")}
          </Button>
          <Button ref={addRef} variant="primary" onClick={onAdd}>
            {l("加入已有作品", "Add to Existing")}
          </Button>
        </div>
      </div>
    </div>
  );
};

const NameDialog: React.FC<{
  taken: string[];
  onCreate: (title: string) => void;
  onCancel: () => void;
}> = ({ taken, onCreate, onCancel }) => {
  const { l } = useI18n();
  const [title, setTitle] = useState("");
  const name = title.trim();
  const duplicate = taken.some((existing) => existing.trim() === name);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onCancel();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onMouseDown={onCancel}>
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="name-title"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          if (name) onCreate(name);
        }}
        className="flex w-[420px] flex-col gap-3 rounded-2xl border border-line bg-panel p-6 text-ink shadow-2xl"
      >
        <h2 id="name-title" className="m-0 text-lg font-bold">
          {l("新建空作品", "New Empty Work")}
        </h2>
        <input
          autoFocus
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={l("作品名，比如「海边的灯塔」", 'Work title, e.g. "Lighthouse by the Sea"')}
          aria-label={l("作品名", "Work title")}
          className="h-10 rounded-[10px] border border-line bg-bg px-3 text-[15px] text-ink outline-none focus:border-main"
        />
        <div className="text-sm leading-relaxed text-ink2">
          {duplicate
            ? l(
                "作品库里已经有同名作品，仍然可以新建，但之后导入同名的卷时会先问你加到哪一部。",
                "A work with this title already exists. You can still create it, and future imports with the same name will ask where to add them.",
              )
            : l(
                "建好后会打开这部作品，再用「＋ 添加卷」或把文件拖进来。之后导入同名的卷，会问你要不要加进来。",
                'The work will open once created. Use "+ Add volume" or drag files in, and matching future imports will offer to merge automatically.',
              )}
        </div>
        <div className="mt-2 flex justify-end gap-2">
          <Button type="button" onClick={onCancel}>
            {l("取消", "Cancel")}
          </Button>
          <Button type="submit" variant="primary" disabled={!name}>
            {l("新建", "Create")}
          </Button>
        </div>
      </form>
    </div>
  );
};
