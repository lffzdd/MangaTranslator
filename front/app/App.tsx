import React, { useState, useEffect, useCallback } from "react";
import { Header } from "@/components/Header";
import { OptionsPanel, type InspectorIntent } from "@/components/OptionsPanel";
import { ProjectDashboard } from "@/components/ProjectDashboard";
import { ProjectHome } from "@/components/ProjectHome";
import { ProjectWorkspace } from "@/components/ProjectWorkspace";
import { ResultGallery } from "@/components/ResultGallery";
import { CompareModal } from "@/components/CompareModal";
import { ImportHUD } from "@/components/ImportHUD";
import { LiveLogDrawer } from "@/components/LiveLogDrawer";
import { StatusBar } from "@/components/StatusBar";
import { StandaloneLogsView } from "@/components/StandaloneLogsView";
import { PlaygroundView } from "@/components/Playground/PlaygroundView";
import { SettingsProvider, useSettings } from "@/context/SettingsContext";
import { useProjectManager } from "@/hooks/useProjectManager";
import { useTranslationTask } from "@/hooks/useTranslationTask";
import { connectBackend, openStandaloneLogsWindow, fetchLogs, type BackendState } from "@/utils/backend";
import {
  loadFinishedImages,
  clearFinishedImages,
} from "@/utils/localStorage";
import {
  configureEngineRepository,
  deleteFinishedImageDB,
  loadProjectPageOriginalBlobDB,
  loadProjectPageResultBlobDB,
  saveProjectDB,
} from "@/utils/indexedDb";
import { migrateIndexedDbV4 } from "@/api/migrateIndexedDb";
import { type FinishedImage, type QueuedFile, type ComicProject, type LogEntry, processingStatuses } from "@/types";
import type { ErrorRecoveryAction } from "@/utils/errorMessages";

function isSameBackendState(a: BackendState, b: BackendState): boolean {
  if (a.status !== b.status) return false;
  if (a.status === "ready" && b.status === "ready") {
    return a.baseUrl === b.baseUrl && a.nonce === b.nonce;
  }
  if (a.status !== "ready" && b.status !== "ready") {
    return a.message === b.message;
  }
  return false;
}

interface AppContentProps {
  backend: BackendState;
  setBackend: React.Dispatch<React.SetStateAction<BackendState>>;
  migrationError: string | null;
  onDismissMigrationError: () => void;
}

const AppContent: React.FC<AppContentProps> = ({
  backend,
  setBackend,
  migrationError,
  onDismissMigrationError,
}) => {
  // Navigation & View Mode
  const [activeTab, setActiveTab] = useState<"workspace" | "lab" | "archive">("workspace");
  const [isInspectorOpen, setIsInspectorOpen] = useState(true);
  const [inspectorIntent, setInspectorIntent] = useState<InspectorIntent | null>(null);
  const [isLogDrawerOpen, setIsLogDrawerOpen] = useState(false);
  const [terminalHeight, setTerminalHeight] = useState(240);
  const [latestLog, setLatestLog] = useState<LogEntry | null>(null);
  const [totalLogsCount, setTotalLogsCount] = useState(0);
  const [errorCount, setErrorCount] = useState(0);

  // Standalone Window View Detection
  const isStandalone = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("view") === "logs-standalone";

  // Poll background logs for status bar ticker & error notification
  useEffect(() => {
    if (backend.status !== "ready" || isStandalone) return;
    let isMounted = true;
    const pollLogs = async () => {
      const list = await fetchLogs(backend);
      if (!isMounted || list.length === 0) return;
      const nextCount = list.length;
      const nextLatest = list[list.length - 1] || null;
      const nextErrors = list.filter((l) => l.level === "ERROR").length;
      setTotalLogsCount((prev) => (prev === nextCount ? prev : nextCount));
      setLatestLog((prev) => (prev?.id === nextLatest?.id ? prev : nextLatest));
      setErrorCount((prev) => (prev === nextErrors ? prev : nextErrors));
    };
    void pollLogs();
    const t = setInterval(pollLogs, 2500);
    return () => { isMounted = false; clearInterval(t); };
  }, [backend, isStandalone]);

  // Settings from Context
  const {
    buildTranslationConfig,
    maxConcurrency,
    translationReadiness,
    vramProfile,
    setVramProfile,
    translator,
    credentialFor,
  } = useSettings();

  // Archive History
  const [finishedImages, setFinishedImages] = useState<FinishedImage[]>([]);

  useEffect(() => {
    loadFinishedImages().then((imgs) => {
      if (Array.isArray(imgs)) setFinishedImages(imgs);
    });
  }, []);

  const clearGallery = async () => {
    setFinishedImages([]);
    await clearFinishedImages();
  };

  const deleteGalleryImage = async (id: string) => {
    setFinishedImages((prev) => prev.filter((img) => img.id !== id));
    await deleteFinishedImageDB(id);
  };

  // Compare Lightbox Modal State
  const [compareState, setCompareState] = useState<{
    id?: string;
    file: File | Blob | null;
    resultBlob: Blob | null;
    isLoadingResult: boolean;
    fileName: string;
    index: number;
  } | null>(null);

  // Translation Task Hook
  const {
    taskState,
    activeProjectIdInTask,
    activeVolumeIdInTask,
    files,
    fileStatuses,
    isLoadingPages,
    batchTiming,
    isProcessing,
    isProcessingAllFinished,
    finishedCountInWorkspace,
    loadPages,
    start,
    pause,
    resume,
    cancel,
    retryFailed,
    recoverInterrupted,
    removeFile,
    testSinglePage,
  } = useTranslationTask({
    backend,
    setBackend,
    buildTranslationConfig,
    canStartTranslation: translationReadiness.canStart,
    maxConcurrency,
    credentialHandle: credentialFor(translator) ?? undefined,
    vramProfile,
    onProjectUpdated: (updatedProj: ComicProject) => {
      projectManager.setProjects((prev) =>
        prev.map((p) => (p.id === updatedProj.id ? updatedProj : p))
      );
    },
    onFinishedImageAdded: (img: FinishedImage) => {
      setFinishedImages((prev) => [img, ...prev]);
    },
  });

  // Project & Volume Manager Hook
  const projectManager = useProjectManager(async (projectId, volumeId) => {
    await loadPages(projectId, volumeId);
  }, backend);

  const {
    projects,
    activeProject,
    volumes,
    activeVolumeId,
    viewMode,
    importNotice,
    setImportNotice,
    importProgress,
    loadProjectHome,
    handleSelectVolume,
    handleBackToDashboard,
    handleCreateProject,
    handleDeleteProject,
    handleRenameProject,
    handleRenameVolume,
    handleSetVolumeSortMode,
    handleMoveVolume,
    handleExportProject,
    handleAddVolumeInputs,
    handleDeleteVolume,
    handleDashboardImport,
    handleChangeOutputFormat,
    refreshProjects,
  } = projectManager;

  // Refresh project statistics whenever switching into the archive bookshelf
  // so completed pages, renames, or volume deletions are always up to date.
  useEffect(() => {
    if (activeTab === "archive") {
      void refreshProjects();
    }
  }, [activeTab, refreshProjects]);

  const handleRemediationAction = useCallback(
    (action: Exclude<ErrorRecoveryAction, null>) => {
      if (action === "low-vram") {
        setVramProfile("low");
        setImportNotice("已切换为「低显存防爆」模式（单页串行 + FP16 + 自动回收显存），可点击重试失败项。");
        return;
      }
      setIsInspectorOpen(true);
      const nonce = Date.now();
      if (action === "open-keys") {
        setInspectorIntent({ nonce, sections: ["translation"], openKeyManager: true });
      } else if (action === "switch-model") {
        setInspectorIntent({ nonce, sections: ["translation", "performance"] });
      } else if (action === "open-models") {
        setInspectorIntent({ nonce, sections: ["vision", "enhance"] });
      }
    },
    [setVramProfile, setImportNotice]
  );

  const archiveCount =
    projects.filter((p) => (p.finishedCount || 0) > 0).length +
    (finishedImages.length > 0 ? 1 : 0);

  const canHeaderExport =
    activeTab === "workspace" &&
    Boolean(activeProject) &&
    ((viewMode === "project_studio" && finishedCountInWorkspace > 0) ||
      (viewMode === "project_home" && (activeProject?.finishedCount || 0) > 0));

  const runningVolumeIdForProject =
    isProcessing && activeProject && activeProjectIdInTask === activeProject.id
      ? activeVolumeIdInTask
      : null;

  // Compare Lightbox Handlers
  const openCompareForFile = useCallback(
    (queuedFile: QueuedFile, index: number, suppliedResult: Blob | null = null) => {
      const status = fileStatuses.get(queuedFile.id);
      const resultBlob = suppliedResult || status?.result || null;
      const needsStoredResult = !resultBlob && status?.status === "finished";
      setCompareState({
        id: queuedFile.id,
        file: queuedFile.file,
        resultBlob,
        isLoadingResult: needsStoredResult,
        fileName: queuedFile.file.name,
        index,
      });

      if (!needsStoredResult) return;

      // Results are kept by the local engine, not eagerly duplicated in the
      // browser. Retrieve one only when its comparison view is opened.
      void loadProjectPageResultBlobDB(queuedFile.id)
        .then((storedResult) => {
          setCompareState((current) =>
            current?.id === queuedFile.id
              ? { ...current, resultBlob: storedResult, isLoadingResult: false }
              : current
          );
        })
        .catch(() => {
          setCompareState((current) =>
            current?.id === queuedFile.id ? { ...current, isLoadingResult: false } : current
          );
        });
    },
    [fileStatuses]
  );

  const handleOpenCompare = useCallback(
    (queuedFile: QueuedFile, resultBlob: Blob | null) => {
      const idx = files.findIndex((file) => file.id === queuedFile.id);
      openCompareForFile(queuedFile, idx >= 0 ? idx : 0, resultBlob);
    },
    [files, openCompareForFile]
  );

  const handleComparePrev = () => {
    if (!compareState || compareState.index <= 0) return;
    const nextIdx = compareState.index - 1;
    const nextFile = files[nextIdx];
    openCompareForFile(nextFile, nextIdx);
  };

  const handleCompareNext = () => {
    if (!compareState || compareState.index >= files.length - 1) return;
    const nextIdx = compareState.index + 1;
    const nextFile = files[nextIdx];
    openCompareForFile(nextFile, nextIdx);
  };

  const compareId = compareState?.id;
  const compareLiveStatus = compareId ? fileStatuses.get(compareId) : undefined;
  const handleFallbackLoadOriginal = useCallback(
    () => (compareId ? loadProjectPageOriginalBlobDB(compareId) : Promise.resolve(null)),
    [compareId]
  );

  // Refresh the compare modal's result image when a page finishes translating
  // or re-translating in engine mode (where SSE does not inline full PNG bytes).
  const compareLiveStatusKey = compareLiveStatus
    ? `${compareLiveStatus.status ?? ""}|${compareLiveStatus.durationMs ?? ""}`
    : "";
  useEffect(() => {
    if (!compareId || !compareLiveStatus || compareLiveStatus.status !== "finished" || compareLiveStatus.result) {
      return;
    }
    let cancelled = false;
    setCompareState((current) =>
      current?.id === compareId ? { ...current, isLoadingResult: true } : current
    );
    void loadProjectPageResultBlobDB(compareId)
      .then((storedResult) => {
        if (cancelled) return;
        setCompareState((current) =>
          current?.id === compareId
            ? { ...current, resultBlob: storedResult, isLoadingResult: false }
            : current
        );
      })
      .catch(() => {
        if (cancelled) return;
        setCompareState((current) =>
          current?.id === compareId ? { ...current, isLoadingResult: false } : current
        );
      });
    return () => {
      cancelled = true;
    };
  }, [compareId, compareLiveStatusKey, compareLiveStatus?.result]);

  if (isStandalone) {
    return <StandaloneLogsView backend={backend} />;
  }

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden bg-slate-100">
      {/* Top Application Header */}
      <Header
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        workspaceCount={projects.length}
        archiveCount={archiveCount}
        isInspectorOpen={isInspectorOpen}
        setIsInspectorOpen={setIsInspectorOpen}
        canExport={canHeaderExport}
        onExportCbz={
          canHeaderExport && activeProject
            ? () =>
                void handleExportProject(
                  activeProject,
                  viewMode === "project_studio" ? activeVolumeId || undefined : undefined
                )
            : undefined
        }
        onExportZip={
          canHeaderExport
            ? () => setActiveTab("archive")
            : undefined
        }
        backend={backend}
        showInspectorToggle={
          activeTab === "workspace" &&
          viewMode === "project_studio" &&
          !!activeProject
        }
        onOpenLogDrawer={() => setIsLogDrawerOpen((prev) => !prev)}
      />

      {migrationError && (
        <div
          role="alert"
          className="px-4 py-2 bg-amber-50 border-b border-amber-200 text-amber-900 text-xs flex items-center justify-between gap-3 shrink-0"
        >
          <span>旧项目数据迁移失败（原数据已安全保留在浏览器库中）：{migrationError}</span>
          <button
            type="button"
            onClick={onDismissMigrationError}
            className="px-2 py-0.5 rounded border border-amber-300 hover:bg-amber-100 font-semibold shrink-0"
          >
            知道了
          </button>
        </div>
      )}

      {/* Main Studio Body */}
      <div className="flex-1 flex overflow-hidden">
        {activeTab === "workspace" ? (
          viewMode === "dashboard" || !activeProject ? (
            /* 1. Projects Dashboard (Home / Bookshelf) */
            <ProjectDashboard
              projects={projects}
              onOpenProject={(id) => void loadProjectHome(id)}
              onCreateProject={handleCreateProject}
              onDeleteProject={handleDeleteProject}
              onRenameProject={handleRenameProject}
              onExportProject={(p) => void handleExportProject(p)}
              onImportInputs={handleDashboardImport}
              notice={importNotice}
              onDismissNotice={() => setImportNotice(null)}
            />
          ) : viewMode === "project_home" ? (
            <ProjectHome
              project={activeProject}
              volumes={volumes}
              volumeSortMode={activeProject.volumeSortMode ?? "auto"}
              runningVolumeId={runningVolumeIdForProject}
              onBackToDashboard={handleBackToDashboard}
              onDeleteProject={() => handleDeleteProject(activeProject.id)}
              onOpenVolume={(volumeId) => void handleSelectVolume(volumeId)}
              onAddVolumeInputs={handleAddVolumeInputs}
              onDeleteVolume={handleDeleteVolume}
              onRenameProject={(title) => void handleRenameProject(activeProject.id, title)}
              onRenameVolume={handleRenameVolume}
              onSetVolumeSortMode={handleSetVolumeSortMode}
              onMoveVolume={handleMoveVolume}
              onChangeOutputFormat={handleChangeOutputFormat}
              onExportProject={() => void handleExportProject(activeProject)}
              importNotice={importNotice}
              onDismissImportNotice={() => setImportNotice(null)}
            />
          ) : (
            /* 2. Project Studio Workspace (Active Manga Project) */
            <div className="flex-1 flex overflow-hidden">
              <div className="flex-1 min-w-0 flex flex-col">
                {backend.status === "error" && (
                  <div
                    role="alert"
                    className="mx-4 mt-3 flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
                  >
                    <span>{backend.message}</span>
                    <button
                      type="button"
                      onClick={async () => setBackend(await connectBackend())}
                      className="shrink-0 rounded-md border border-red-300 bg-white px-2 py-1 font-semibold hover:bg-red-100"
                    >
                      重新检测
                    </button>
                  </div>
                )}
                <ProjectWorkspace
                  project={activeProject}
                  volumes={volumes}
                  activeVolumeId={activeVolumeId}
                  files={files}
                  fileStatuses={fileStatuses}
                  isLoadingPages={isLoadingPages}
                  batchTiming={batchTiming}
                  taskState={taskState}
                  isProcessing={isProcessing}
                  isProcessingAllFinished={isProcessingAllFinished}
                  isCanceling={taskState === "canceling"}
                  canStartTranslation={translationReadiness.canStart}
                  startBlockedReason={translationReadiness.blockedReason}
                  isInspectorOpen={isInspectorOpen}
                  onOpenInspector={() => setIsInspectorOpen(true)}
                  onRemediationAction={handleRemediationAction}
                  onBackToProject={() => void loadProjectHome(activeProject.id)}
                  onAddVolumeInputs={handleAddVolumeInputs}
                  onRenameProject={(title) => void handleRenameProject(activeProject.id, title)}
                  onChangeOutputFormat={handleChangeOutputFormat}
                  handleSubmit={start}
                  handlePause={pause}
                  handleResume={resume}
                  handleCancel={cancel}
                  handleRetryFailed={retryFailed}
                  handleRecoverInterrupted={recoverInterrupted}
                  handleOpenCompare={handleOpenCompare}
                  handleExportCurrent={() =>
                    handleExportProject(activeProject, activeVolumeId || undefined)
                  }
                  handleRemoveFile={removeFile}
                  handleTestSinglePage={testSinglePage}
                  importNotice={importNotice}
                  onDismissImportNotice={() => setImportNotice(null)}
                />
              </div>

              {/* Right Inspector Panel (Pipeline Parameters directly from Context) */}
              {isInspectorOpen && (
                <OptionsPanel
                  backend={backend.status === "ready" ? backend : null}
                  inspectorIntent={inspectorIntent}
                />
              )}
            </div>
          )
        ) : activeTab === "lab" ? (
          /* 3. Playground & Benchmark Lab */
          <PlaygroundView
            backend={backend}
            projects={projects}
            activeProjectId={activeProject?.id || null}
            onApplySettingsToProject={(_projectId) => {
              setActiveTab("workspace");
            }}
          />
        ) : (
          /* 4. History Gallery Archive */
          <ResultGallery
            backend={backend}
            projects={projects}
            finishedImages={finishedImages}
            onClearGallery={clearGallery}
            defaultFormat={activeProject?.outputFormat || "cbz"}
            onGoToWorkspace={(projectId) => {
              if (projectId) {
                void loadProjectHome(projectId);
              }
              setActiveTab("workspace");
            }}
          />
        )}
      </div>

      {/* Compare Lightbox Modal */}
      {compareState && (() => {
        const liveFileStatus = compareState.id ? fileStatuses.get(compareState.id) : undefined;
        const liveResult = liveFileStatus?.result || compareState.resultBlob || null;
        const isCurrentTranslating = Boolean(
          liveFileStatus?.status &&
            (processingStatuses as readonly string[]).includes(liveFileStatus.status)
        );

        return (
          <CompareModal
            originalFile={compareState.file}
            resultBlob={liveResult}
            isLoadingResult={compareState.isLoadingResult}
            fileName={compareState.fileName}
            isTranslating={isCurrentTranslating}
            pageStatus={liveFileStatus?.status}
            pageError={liveFileStatus?.error}
            durationMs={liveFileStatus?.durationMs}
            phaseBreakdown={liveFileStatus?.phaseBreakdown}
            onClose={() => setCompareState(null)}
            onPrev={handleComparePrev}
            onNext={handleCompareNext}
            hasPrev={compareState.index > 0}
            hasNext={compareState.index < files.length - 1}
            onFallbackLoadOriginal={compareState.id ? handleFallbackLoadOriginal : undefined}
            onReTranslate={
              compareState.id && !isProcessing && translationReadiness.canStart
                ? () => {
                    const target = files.find((f) => f.id === compareState.id);
                    if (target) {
                      void testSinglePage(target);
                    }
                  }
                : undefined
            }
          />
        );
      })()}

      {/* Global Import Progress HUD */}
      <ImportHUD progress={importProgress} />

      {/* Embedded Terminal Dock (Flex Child, pushes canvas up) */}
      <LiveLogDrawer
        isOpen={isLogDrawerOpen}
        onClose={() => setIsLogDrawerOpen(false)}
        backend={backend}
        height={terminalHeight}
        onResizeHeight={setTerminalHeight}
        onOpenStandalone={() => void openStandaloneLogsWindow()}
      />

      {/* Permanent 26px Status Bar */}
      <StatusBar
        backend={backend}
        latestLog={latestLog}
        totalLogsCount={totalLogsCount}
        errorCount={errorCount}
        isDockOpen={isLogDrawerOpen}
        onToggleDock={() => setIsLogDrawerOpen((prev) => !prev)}
      />
    </div>
  );
};

export const App: React.FC = () => {
  const [backend, setBackend] = useState<BackendState>({
    status: "checking",
    message: "正在连接本地引擎…",
  });
  const [migrationError, setMigrationError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const check = async () => {
      const next = await connectBackend();
      if (active) {
        setBackend((prev) => (isSameBackendState(prev, next) ? prev : next));
      }
    };
    void check();
    const timer = window.setInterval(check, 30_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  const backendSessionKey =
    backend.status === "ready" ? `${backend.baseUrl}|${backend.nonce ?? ""}` : null;

  useEffect(() => {
    if (backend.status !== "ready") return;
    let cancelled = false;
    setMigrationError(null);
    void migrateIndexedDbV4(backend)
      .then(() => {
        if (!cancelled) {
          configureEngineRepository(backend);
        }
      })
      .catch((error) => {
        console.error("旧项目迁移到本地引擎失败，IndexedDB 原数据已保留：", error);
        if (!cancelled) {
          setMigrationError(error instanceof Error ? error.message : String(error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [backendSessionKey]);

  return (
    <SettingsProvider backendSessionKey={backendSessionKey}>
      <AppContent
        backend={backend}
        setBackend={setBackend}
        migrationError={migrationError}
        onDismissMigrationError={() => setMigrationError(null)}
      />
    </SettingsProvider>
  );
};

export default App;
