import { useState, useEffect, useCallback, useMemo, useRef } from "react";

import type {

  ComicProject,

  ProjectVolume,

  OutputFormat,

  ComicProjectPage,

} from "@/types";

import {

  isEngineRepositoryConfigured,

  loadAllProjectsDB,

  saveProjectDB,

  deleteProjectDB,

  saveVolumeDB,

  saveVolumesBatchDB,

  loadVolumesByProjectDB,

  deleteVolumeDB,

  saveProjectPagesBatchDB,

  loadProjectPagesDB,

  loadProjectPageOriginalThumbnailDB,

  loadProjectPageResultBlobDB,

  syncProjectStatsDB,

} from "@/utils/indexedDb";

import { exportPages, exportProjectDirectly, revealFile } from "@/utils/exportUtils";
import type { BackendState } from "@/utils/backend";

import { importComicInputs, seriesKey, seriesName, type ImportProgress, type ImportResult } from "@/utils/comicArchive";

export interface ImportPlan {
  result: ImportResult;
  /** Series name for a new work. */
  title: string;
  /** A work in the library with the same series name, if any. */
  match: ComicProject | null;
}
import { removeProjectSettings } from "@/utils/projectSettings";
import { L } from "@/i18n";



const COVER_THUMBNAIL_VERSION = 2;

function isDurableCoverUrl(url?: string | null): boolean {
  return Boolean(url) && !url!.startsWith("blob:");
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => resolve("");
    reader.readAsDataURL(blob);
  });
}

async function resolveDurableCoverUrl(page: ComicProjectPage): Promise<string> {
  if (isDurableCoverUrl(page.originalThumbnailUrl)) {
    return page.originalThumbnailUrl!;
  }
  if (page.originalThumbnail instanceof Blob && page.originalThumbnail.size > 0) {
    return blobToDataUrl(page.originalThumbnail);
  }
  if (page.originalBlob instanceof Blob && page.originalBlob.size > 0) {
    const coverFile = new File([page.originalBlob], page.name, {
      type: page.originalBlob.type || "image/png",
    });
    return generateCoverThumbnail(coverFile);
  }
  if (page.id) {
    const fetchedThumb = await loadProjectPageOriginalThumbnailDB(page.id).catch(() => null);
    if (fetchedThumb && fetchedThumb.size > 0) {
      return blobToDataUrl(fetchedThumb);
    }
  }
  return "";
}



async function generateCoverThumbnail(file: File): Promise<string> {

  return new Promise((resolve) => {

    const url = URL.createObjectURL(file);

    const img = new Image();

    img.onload = () => {

      URL.revokeObjectURL(url);

      const max = 480;

      let w = img.width;

      let h = img.height;

      if (w > max || h > max) {

        if (w > h) {

          h = Math.round((h * max) / w);

          w = max;

        } else {

          w = Math.round((w * max) / h);

          h = max;

        }

      }

      const canvas = document.createElement("canvas");

      canvas.width = Math.max(1, w);

      canvas.height = Math.max(1, h);

      const ctx = canvas.getContext("2d");

      if (ctx) {

        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

        resolve(canvas.toDataURL("image/jpeg", 0.88));

      } else {

        resolve("");

      }

    };

    img.onerror = () => {

      URL.revokeObjectURL(url);

      resolve("");

    };

    img.src = url;

  });

}



const volumeNameCollator = new Intl.Collator(undefined, {

  numeric: true,

  sensitivity: "base",

});



function sortVolumesNaturally(volumes: ProjectVolume[]): ProjectVolume[] {

  return [...volumes].sort(

    (a, b) =>

      volumeNameCollator.compare(a.name, b.name) ||

      a.createdAt - b.createdAt ||

      a.id.localeCompare(b.id)

  );

}



function normalizeVolumeOrder(volumes: ProjectVolume[]): ProjectVolume[] {

  return volumes.map((volume, index) =>

    volume.order === index

      ? volume

      : { ...volume, order: index, updatedAt: Date.now() }

  );

}



export function useProjectManager(

  onProjectLoaded?: (projectId: string, volumeId: string | null) => Promise<void>,

  backend?: BackendState

) {

  const [projects, setProjects] = useState<ComicProject[]>([]);
  const [isLoadingProjects, setIsLoadingProjects] = useState<boolean>(true);

  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);

  const [volumes, setVolumes] = useState<ProjectVolume[]>([]);

  const [activeVolumeId, setActiveVolumeId] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<

    "dashboard" | "project_home" | "project_studio"

  >("dashboard");

  const [importNotice, setImportNotice] = useState<string | null>(null);

  const [importProgress, setImportProgress] = useState<ImportProgress | null>(null);



  const activeProject = useMemo(

    () => projects.find((p) => p.id === activeProjectId) || null,

    [projects, activeProjectId]

  );



  // Several refreshes can overlap (initial load, engine becoming ready, edits).
  // Only the latest may publish, otherwise a slow read of the legacy IndexedDB
  // store can land after the engine's list and show projects the engine does
  // not have, which then cannot be opened.
  const refreshGenerationRef = useRef(0);

  const refreshProjects = useCallback(async () => {

    const generation = ++refreshGenerationRef.current;

    const all = await loadAllProjectsDB();

    const synced = (await Promise.all(all.map(async (project) => {

      const syncedProject = await syncProjectStatsDB(project.id);

      if (
        !syncedProject ||
        (syncedProject.coverThumbnailVersion === COVER_THUMBNAIL_VERSION &&
          isDurableCoverUrl(syncedProject.coverThumbnailUrl))
      ) {

        return syncedProject;

      }

      const pages = await loadProjectPagesDB(project.id, undefined, { includeThumbnails: false });

      const firstPage = pages[0];

      if (!firstPage) return syncedProject;

      const coverThumbnailUrl = await resolveDurableCoverUrl(firstPage);
      if (!coverThumbnailUrl) return syncedProject;

      const updatedProject = {

        ...syncedProject,

        coverThumbnailUrl,

        coverThumbnailVersion: COVER_THUMBNAIL_VERSION,

      };

      await saveProjectDB(updatedProject);

      return updatedProject;

    })))

      .filter((project): project is ComicProject => project !== null)

      .sort((a, b) => b.updatedAt - a.updatedAt);

    if (generation !== refreshGenerationRef.current) return synced;

    setProjects(synced);
    setIsLoadingProjects(false);

    return synced;

  }, []);



  // Initial load

  useEffect(() => {

    // In the desktop app the engine is the only project store; reading the
    // legacy IndexedDB store before it is ready would only show stale projects.
    const isDesktopShell = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

    if (!isDesktopShell || isEngineRepositoryConfigured()) void refreshProjects();

    const refresh = () => void refreshProjects();

    window.addEventListener("manga-engine-repository-ready", refresh);

    return () => window.removeEventListener("manga-engine-repository-ready", refresh);

  }, [refreshProjects]);



  const loadProjectStudio = useCallback(

    async (projectId: string, volumeId: string) => {

      const syncedProject = await syncProjectStatsDB(projectId);

      if (syncedProject) {

        setProjects((previous) =>

          previous.map((project) =>

            project.id === projectId ? syncedProject : project

          )

        );

      }

      const projectVols = await loadVolumesByProjectDB(projectId);

      if (!projectVols.some((volume) => volume.id === volumeId)) return;



      setActiveProjectId(projectId);

      setActiveVolumeId(volumeId);

      setVolumes(projectVols);

      setViewMode("project_studio");



      if (onProjectLoaded) {

        await onProjectLoaded(projectId, volumeId);

      }

    },

    [onProjectLoaded]

  );



  const loadProjectHome = useCallback(async (projectId: string) => {

    const syncedProject = await syncProjectStatsDB(projectId);

    if (syncedProject) {

      setProjects((previous) =>

        previous.map((project) => (project.id === projectId ? syncedProject : project))

      );

    }

    const projectVols = await loadVolumesByProjectDB(projectId);

    // Once volume covers have been persisted, opening a project needs only

    // project/volume metadata. Avoid even thumbnail reads on subsequent visits.

    const needsCover = projectVols.some(

      (volume) => !volume.coverThumbnailUrl || volume.coverThumbnailVersion !== COVER_THUMBNAIL_VERSION

    );

    const pages = needsCover ? await loadProjectPagesDB(projectId, undefined, { includeThumbnails: false }) : [];

    const firstPageByVolume = new Map<string, ComicProjectPage>();

    for (const page of pages) {

      const current = firstPageByVolume.get(page.volumeId);

      if (!current || page.pageIndex < current.pageIndex) {

        firstPageByVolume.set(page.volumeId, page);

      }

    }

    const hydratedVolumes = await Promise.all(

      projectVols.map(async (volume) => {

        const firstPage = firstPageByVolume.get(volume.id);

        if (

          isDurableCoverUrl(volume.coverThumbnailUrl) &&

          volume.coverThumbnailVersion === COVER_THUMBNAIL_VERSION

        ) return volume;

        if (!firstPage) return volume;

        const coverThumbnailUrl = await resolveDurableCoverUrl(firstPage);
        if (!coverThumbnailUrl) return volume;
        return {
          ...volume,
          coverThumbnailUrl,
          coverThumbnailVersion: COVER_THUMBNAIL_VERSION,
        };

      })

    );

    const sortMode = syncedProject?.volumeSortMode ?? "auto";

    const sortedVolumes = sortMode === "auto"

      ? sortVolumesNaturally(hydratedVolumes)

      : [...hydratedVolumes].sort((a, b) => a.order - b.order);

    const orderedVolumes = normalizeVolumeOrder(sortedVolumes);

    if (orderedVolumes.some((volume, index) => volume !== projectVols[index])) {

      await saveVolumesBatchDB(orderedVolumes);

    }

    setActiveProjectId(projectId);

    setActiveVolumeId(null);

    setVolumes(orderedVolumes);

    setViewMode("project_home");

  }, []);



  // Stored volume counters drift while a job runs. Re-read them and merge
  // only the counts, keeping the order and covers already on screen.
  const refreshVolumeStats = useCallback(async (projectId: string) => {
    if (projectId !== activeProjectId) return;
    const fresh = await loadVolumesByProjectDB(projectId);
    const byId = new Map(fresh.map((volume) => [volume.id, volume]));
    setVolumes((previous) => {
      let changed = false;
      const next = previous.map((volume) => {
        const latest = byId.get(volume.id);
        if (
          !latest ||
          (latest.finishedCount === volume.finishedCount &&
            latest.pageCount === volume.pageCount &&
            latest.failedCount === volume.failedCount)
        ) {
          return volume;
        }
        changed = true;
        return { ...volume, finishedCount: latest.finishedCount, pageCount: latest.pageCount, failedCount: latest.failedCount };
      });
      return changed ? next : previous;
    });
  }, [activeProjectId]);

  const handleSelectVolume = useCallback(

    async (volumeId: string) => {

      if (!activeProjectId) return;

      await loadProjectStudio(activeProjectId, volumeId);

    },

    [activeProjectId, loadProjectStudio]

  );



  const handleBackToDashboard = useCallback(async () => {

    setViewMode("dashboard");

    setActiveVolumeId(null);

    await refreshProjects();

  }, [refreshProjects]);



  const handleCreateProject = useCallback(

    async (title: string, format: OutputFormat): Promise<string> => {

      const projId = crypto.randomUUID();

      const newProj: ComicProject = {

        id: projId,

        title,

        sourceKind: "epub",

        createdAt: Date.now(),

        updatedAt: Date.now(),

        outputFormat: format,

        volumeCount: 0,

        pageCount: 0,

        finishedCount: 0,

        status: "idle",

        volumeSortMode: "auto",

      };

      await saveProjectDB(newProj);

      await refreshProjects();

      await loadProjectHome(projId);

      return projId;

    },

    [refreshProjects, loadProjectHome]

  );



  const handleDeleteProject = useCallback(

    async (projectId: string) => {

      await deleteProjectDB(projectId);

      removeProjectSettings(projectId);

      await refreshProjects();

      if (activeProjectId === projectId) {

        setViewMode("dashboard");

        setActiveProjectId(null);

        setVolumes([]);

      }

    },

    [activeProjectId, refreshProjects]

  );



  const handleRenameProject = useCallback(

    async (projectId: string, newTitle: string) => {

      const target = projects.find((p) => p.id === projectId);

      if (!target) return;

      const updated: ComicProject = {

        ...target,

        title: newTitle,

        updatedAt: Date.now(),

      };

      await saveProjectDB(updated);

      setProjects((prev) => prev.map((p) => (p.id === projectId ? updated : p)));

    },

    [projects]

  );



  const handleRenameVolume = useCallback(

    async (volumeId: string, newName: string) => {

      const trimmed = newName.trim();

      if (!activeProjectId || !trimmed) return;

      const target = volumes.find((volume) => volume.id === volumeId);

      if (!target || target.name === trimmed) return;

      const updatedVolume = { ...target, name: trimmed, updatedAt: Date.now() };

      await saveVolumeDB(updatedVolume);

      setVolumes((previous) =>

        previous.map((volume) => (volume.id === volumeId ? updatedVolume : volume))

      );

      const project = activeProject

        ? { ...activeProject, updatedAt: Date.now() }

        : null;

      if (project) {

        await saveProjectDB(project);

        setProjects((previous) =>

          previous.map((item) => (item.id === project.id ? project : item))

        );

      }

    },

    [activeProject, activeProjectId, volumes]

  );



  const handleSetVolumeSortMode = useCallback(

    async (mode: "auto" | "manual") => {

      if (!activeProjectId || !activeProject) return;

      const ordered = mode === "auto"

        ? normalizeVolumeOrder(sortVolumesNaturally(volumes))

        : normalizeVolumeOrder([...volumes].sort((a, b) => a.order - b.order));

      await saveVolumesBatchDB(ordered);

      const updatedProject = {

        ...activeProject,

        volumeSortMode: mode,

        updatedAt: Date.now(),

      };

      await saveProjectDB(updatedProject);

      setProjects((previous) =>

        previous.map((project) =>

          project.id === updatedProject.id ? updatedProject : project

        )

      );

      setVolumes(ordered);

    },

    [activeProject, activeProjectId, volumes]

  );



  const handleMoveVolume = useCallback(

    async (volumeId: string, direction: "up" | "down") => {

      if (

        !activeProjectId ||

        !activeProject ||

        activeProject.volumeSortMode !== "manual"

      ) return;

      const ordered = [...volumes].sort((a, b) => a.order - b.order);

      const index = ordered.findIndex((volume) => volume.id === volumeId);

      const nextIndex = direction === "up" ? index - 1 : index + 1;

      if (index < 0 || nextIndex < 0 || nextIndex >= ordered.length) return;

      [ordered[index], ordered[nextIndex]] = [ordered[nextIndex], ordered[index]];

      const reordered = normalizeVolumeOrder(ordered);

      await saveVolumesBatchDB(reordered);

      const updatedProject = { ...activeProject, updatedAt: Date.now() };

      await saveProjectDB(updatedProject);

      setProjects((previous) =>

        previous.map((project) =>

          project.id === updatedProject.id ? updatedProject : project

        )

      );

      setVolumes(reordered);

    },

    [activeProject, activeProjectId, volumes]

  );



  const handleExportProject = useCallback(

    async (projectToExport: ComicProject, volumeId?: string, formatOverride?: OutputFormat) => {

      const targetFormat = formatOverride ?? projectToExport.outputFormat;

      const exportTitle = volumeId

        ? L("{title}_分卷导出", "{title}_volume", { title: projectToExport.title })

        : projectToExport.title;



      // 1. High-performance direct engine packaging + native dialog if backend is ready

      if (backend && backend.status === "ready") {

        setImportNotice(L("正在打包导出作品…", "Packaging export…"));

        const res = await exportProjectDirectly(

          backend,

          projectToExport.id,

          volumeId,

          targetFormat,

          exportTitle

        );



        if (res.status === "cancelled") {

          setImportNotice(null);

          return;

        }



        if (res.status === "error") {

          setImportNotice(L("导出失败: {msg}", "Export failed: {msg}", { msg: res.message || L("未知错误", "Unknown error") }));

          return;

        }



        if (res.status === "ok") {

          if (res.savedToDisk && res.targetPath) {

            setImportNotice(L("导出成功！已保存至：{path}", "Exported! Saved to: {path}", { path: res.targetPath }));

            void revealFile(backend, res.targetPath);

          } else {

            setImportNotice(
              res.filename
                ? L("导出成功！已开始下载（{filename}）。", "Exported! Download started ({filename}).", { filename: res.filename })
                : L("导出成功！已开始下载。", "Exported! Download started."),
            );

          }

          return;

        }

      }



      // 2. Client-side fallback for offline/browser mode

      const pages = await loadProjectPagesDB(projectToExport.id, volumeId, {
        includeThumbnails: false,
      });
      const projectVols = volumeId ? [] : await loadVolumesByProjectDB(projectToExport.id);
      const volumeOrderMap = new Map(projectVols.map((v, idx) => [v.id, v.order ?? idx]));

      const finishedPages = pages
        .filter(
          (p) => p.status === "finished" || p.resultBlob instanceof Blob || Boolean(p.resultThumbnailUrl)
        )
        .sort((a, b) => {
          const volDiff = (volumeOrderMap.get(a.volumeId) ?? 0) - (volumeOrderMap.get(b.volumeId) ?? 0);
          if (volDiff !== 0) return volDiff;
          return (a.pageIndex ?? 0) - (b.pageIndex ?? 0);
        });



      if (finishedPages.length === 0) {

        setImportNotice(L('作品 "{title}" 暂无已完成的翻译页可供导出', '"{title}" has no finished pages to export yet.', { title: projectToExport.title }));

        return;

      }



      // Ensure full-resolution result blobs are loaded for high-quality export

      const exportItems = await Promise.all(

        finishedPages.map(async (p, sequentialIndex) => {

          let blob = p.resultBlob instanceof Blob ? p.resultBlob : null;

          if (!blob) {

            blob = await loadProjectPageResultBlobDB(p.id);

          }

          return {

            name: p.name,

            blob: blob!,

            pageIndex: sequentialIndex,

          };

        })

      );



      const validItems = exportItems.filter((item) => item.blob instanceof Blob && item.blob.size > 0);

      if (validItems.length === 0) {

        setImportNotice(L('作品 "{title}" 暂无有效的已完成翻译页可供导出', '"{title}" has no valid finished pages to export yet.', { title: projectToExport.title }));

        return;

      }



      await exportPages(targetFormat, validItems, exportTitle);

      setImportNotice(L("导出完成！", "Export complete!"));

    },

    [backend]

  );



  const handleAddVolumeInputs = useCallback(

    /** Adds volumes to a work: the open one, or the one named (from the library). */
    async (source: File[] | ImportResult, targetProjectId?: string) => {
      const projectId = targetProjectId ?? activeProjectId;
      if (!projectId) return;
      try {
        const result = Array.isArray(source)
          ? await importComicInputs(source, (prog) => setImportProgress(prog))
          : source;

        if (!result.files.length) {

          setImportNotice(result.errors.length ? result.errors.join(L("；", "; ")) : null);

          return;

        }



        const existingVols = await loadVolumesByProjectDB(projectId);

        const existingPages = await loadProjectPagesDB(projectId, undefined, {
          includeThumbnails: false,
        });

        let orderIndex = existingVols.length;

        let addedPagesCount = 0;

        const addedVolumeNames: string[] = [];



        for (const group of result.groups) {

          const groupPages = result.files.filter((f) => f.groupId === group.id);

          if (!groupPages.length) continue;



          const volumeId = crypto.randomUUID();

          addedVolumeNames.push(group.name);

          const volume: ProjectVolume = {

            id: volumeId,

            projectId: projectId,

            name: group.name,

            sourceKind: group.kind,

            coverThumbnailUrl: await generateCoverThumbnail(groupPages[0].file),

            coverThumbnailVersion: COVER_THUMBNAIL_VERSION,

            order: orderIndex++,

            pageCount: groupPages.length,

            finishedCount: 0,

            createdAt: Date.now(),

            updatedAt: Date.now(),

          };



          const dbPages: ComicProjectPage[] = groupPages.map((p, pIdx) => ({

            id: p.id,

            projectId: projectId,

            volumeId,

            pageIndex: pIdx,

            globalOrder: existingPages.length + addedPagesCount + pIdx,

            name: p.file.name,

            sourcePath: p.sourcePath,

            originalBlob: p.file,

            resultBlob: null,

            status: null,

            updatedAt: Date.now(),

          }));



          await saveVolumeDB(volume);

          await saveProjectPagesBatchDB(dbPages);

          addedPagesCount += groupPages.length;

        }



        await syncProjectStatsDB(projectId);



        // Imports create volumes. Return to the project home so the new volume

        // is visible as a card and must be explicitly opened by the user.

        await loadProjectHome(projectId);

        const summary =

          addedVolumeNames.length === 1

            ? existingVols.length === 0
              ? L("已导入「{name}」。", 'Imported "{name}".', { name: addedVolumeNames[0] })
              : L("已把「{name}」作为新卷加入，在左侧卷列表里打开它。", 'Added "{name}" as a new volume. Open it from the volume list on the left.', { name: addedVolumeNames[0] })

            : L("已加入 {n} 个新卷，在左侧卷列表里打开它们。", "Added {n} new volumes. Open them from the volume list on the left.", { n: addedVolumeNames.length });

        setImportNotice([summary, ...result.errors].join(L("；", "; ")));

      } catch (error) {
        console.error("Failed to import volumes:", error);
        setImportNotice(L("导入失败：{msg}", "Import failed: {msg}", { msg: error instanceof Error ? error.message : String(error) }));
        void loadProjectHome(projectId).catch(() => {});
      } finally {

        setImportProgress(null);

      }

    },

    [activeProjectId, loadProjectHome]

  );



  /** Drag-and-drop: put a volume at a position; the order becomes manual. */
  const handleReorderVolume = useCallback(
    async (volumeId: string, toIndex: number) => {
      if (!activeProjectId || !activeProject) return;
      const ordered = [...volumes].sort((a, b) => a.order - b.order);
      const from = ordered.findIndex((volume) => volume.id === volumeId);
      if (from < 0) return;
      const target = Math.max(0, Math.min(ordered.length - 1, toIndex));
      if (target === from) return;
      const [moved] = ordered.splice(from, 1);
      ordered.splice(target, 0, moved);
      const reordered = normalizeVolumeOrder(ordered);
      await saveVolumesBatchDB(reordered);
      const updatedProject = { ...activeProject, volumeSortMode: "manual" as const, updatedAt: Date.now() };
      await saveProjectDB(updatedProject);
      setProjects((previous) =>
        previous.map((project) => (project.id === updatedProject.id ? updatedProject : project))
      );
      setVolumes(reordered);
    },
    [activeProject, activeProjectId, volumes]
  );

  const handleDeleteVolume = useCallback(

    async (volumeId: string) => {

      if (!activeProjectId || !activeProject) return;



      await deleteVolumeDB(volumeId);

      await syncProjectStatsDB(activeProjectId);



      await loadProjectHome(activeProjectId);

    },

    [activeProjectId, activeProject, loadProjectHome]

  );



  /**
   * Reads what is being imported and works out a title, and whether a work with the
   * same series name is already in the library, so the caller can offer to add the
   * new volumes to it instead of creating a second work.
   */
  const analyzeImport = useCallback(
    async (inputs: File[]): Promise<ImportPlan | null> => {
      try {
        const result = await importComicInputs(inputs, (prog) => setImportProgress(prog));
        if (!result.files.length) {
          setImportNotice(
            result.errors.length
              ? result.errors.join(L("；", "; "))
              : L("没有找到可以导入的图片、CBZ 或 EPUB。", "No importable images, CBZ, or EPUB files found."),
          );
          return null;
        }
        const title = seriesName(result.rootFolder ?? result.groups[0].name);
        const key = seriesKey(title);
        const match = projects.find((project) => seriesKey(project.title) === key) ?? null;
        return { result, title, match };
      } catch (error) {
        console.error("Failed to analyze import:", error);
        setImportNotice(L("导入失败：{msg}", "Import failed: {msg}", { msg: error instanceof Error ? error.message : String(error) }));
        return null;
      } finally {
        setImportProgress(null);
      }
    },
    [projects]
  );

  const handleDashboardImport = useCallback(
    async (source: File[] | ImportResult, chosenTitle?: string) => {
      try {
        const result = Array.isArray(source)
          ? await importComicInputs(source, (prog) => setImportProgress(prog))
          : source;
        if (!result.files.length) {
          setImportNotice(result.errors.length ? result.errors.join(L("；", "; ")) : null);
          return;
        }
        const projectId = crypto.randomUUID();

        const title = chosenTitle ?? seriesName(result.rootFolder ?? result.groups[0].name);



        let coverUrl = "";

        try {

          coverUrl = await generateCoverThumbnail(result.files[0].file);

        } catch {}



        const newProj: ComicProject = {

          id: projectId,

          title,

          sourceKind: result.groups[0].kind,

          createdAt: Date.now(),

          updatedAt: Date.now(),

          outputFormat: result.groups[0].kind === "epub" ? "epub" : "cbz",

          volumeCount: result.groups.length,

          pageCount: result.files.length,

          finishedCount: 0,

          coverThumbnailUrl: coverUrl,

          coverThumbnailVersion: COVER_THUMBNAIL_VERSION,

          status: "idle",

          volumeSortMode: "auto",

        };

        await saveProjectDB(newProj);



        let globalOrder = 0;

        for (let i = 0; i < result.groups.length; i++) {

          const group = result.groups[i];

          const groupPages = result.files.filter((f) => f.groupId === group.id);

          if (!groupPages.length) continue;



          const volumeId = crypto.randomUUID();

          const volume: ProjectVolume = {

            id: volumeId,

            projectId,

            name: group.name,

            sourceKind: group.kind,

            coverThumbnailUrl: await generateCoverThumbnail(groupPages[0].file),

            coverThumbnailVersion: COVER_THUMBNAIL_VERSION,

            order: i,

            pageCount: groupPages.length,

            finishedCount: 0,

            createdAt: Date.now(),

            updatedAt: Date.now(),

          };



          const dbPages: ComicProjectPage[] = groupPages.map((p, pIdx) => ({

            id: p.id,

            projectId,

            volumeId,

            pageIndex: pIdx,

            globalOrder: globalOrder++,

            name: p.file.name,

            sourcePath: p.sourcePath,

            originalBlob: p.file,

            resultBlob: null,

            status: null,

            updatedAt: Date.now(),

          }));



          await saveVolumeDB(volume);

          await saveProjectPagesBatchDB(dbPages);

        }



        await syncProjectStatsDB(projectId);

        await refreshProjects();

        await loadProjectHome(projectId);

        setImportNotice(result.errors.length ? result.errors.join(L("；", "; ")) : null);

      } catch (error) {
        console.error("Failed to import project:", error);
        setImportNotice(L("导入失败：{msg}", "Import failed: {msg}", { msg: error instanceof Error ? error.message : String(error) }));
        void refreshProjects().catch(() => {});
      } finally {

        setImportProgress(null);

      }

    },

    [loadProjectHome, refreshProjects]

  );



  const handleChangeOutputFormat = useCallback(

    async (format: OutputFormat) => {

      if (!activeProject || !activeProjectId) return;

      const updated = { ...activeProject, outputFormat: format, updatedAt: Date.now() };

      await saveProjectDB(updated);

      setProjects((prev) => prev.map((p) => (p.id === activeProjectId ? updated : p)));

    },

    [activeProject, activeProjectId]

  );



  return {

    projects,
    isLoadingProjects,

    setProjects,

    activeProjectId,

    activeProject,

    volumes,

    activeVolumeId,

    viewMode,

    setViewMode,

    importNotice,

    setImportNotice,

    importProgress,

    loadProjectStudio,

    loadProjectHome,

    handleSelectVolume,

    handleBackToDashboard,

    handleCreateProject,

    handleDeleteProject,

    handleRenameProject,

    handleRenameVolume,

    handleSetVolumeSortMode,

    handleMoveVolume,
    handleReorderVolume,

    handleExportProject,

    handleAddVolumeInputs,

    handleDeleteVolume,

    handleDashboardImport,
    analyzeImport,

    handleChangeOutputFormat,

    refreshProjects,

    refreshVolumeStats,

  };

}

