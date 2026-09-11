import React, { useState, useEffect, useCallback } from "react";
import { Header } from "@/components/Header";
import { OptionsPanel } from "@/components/OptionsPanel";
import { ProjectDashboard } from "@/components/ProjectDashboard";
import { ProjectHome } from "@/components/ProjectHome";
import { ProjectWorkspace } from "@/components/ProjectWorkspace";
import { ResultGallery } from "@/components/ResultGallery";
import { CompareModal } from "@/components/CompareModal";
import { ImportHUD } from "@/components/ImportHUD";
import { LiveLogDrawer } from "@/components/LiveLogDrawer";
import { StatusBar } from "@/components/StatusBar";
import { StandaloneLogsView } from "@/components/StandaloneLogsView";
import { SettingsProvider, useSettings } from "@/context/SettingsContext";
import { useProjectManager } from "@/hooks/useProjectManager";
import { useTranslationTask } from "@/hooks/useTranslationTask";
import { connectBackend, openStandaloneLogsWindow, fetchLogs, type BackendState } from "@/utils/backend";
import {
  loadFinishedImages,
  clearFinishedImages,
} from "@/utils/localStorage";
import { configureEngineRepository, deleteFinishedImageDB, loadProjectPageOriginalBlobDB } from "@/utils/indexedDb";
import { migrateIndexedDbV4 } from "@/api/migrateIndexedDb";
import type { FinishedImage, QueuedFile, ComicProject, LogEntry } from "@/types";

const AppContent: React.FC = () => {
  // Navigation & View Mode
  const [activeTab, setActiveTab] = useState<"workspace" | "archive">("workspace");
  const [isInspectorOpen, setIsInspectorOpen] = useState(true);
  const [isLogDrawerOpen, setIsLogDrawerOpen] = useState(false);
  const [terminalHeight, setTerminalHeight] = useState(240);
  const [latestLog, setLatestLog] = useState<LogEntry | null>(null);
  const [totalLogsCount, setTotalLogsCount] = useState(0);
  const [errorCount, setErrorCount] = useState(0);

  // Standalone Window View Detection
  const isStandalone = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("view") === "logs-standalone";

  // Backend Engine Connection
  const [backend, setBackend] = useState<BackendState>({
    status: "checking",
    message: "正在连接本地引擎…",
  });

  useEffect(() => {
    let active = true;
    const check = async () => {
      const next = await connectBackend();
      if (active) setBackend(next);
    };
    void check();
    const timer = window.setInterval(check, 30_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (backend.status !== "ready") return;
    void migrateIndexedDbV4(backend)
      .then(() => configureEngineRepository(backend))
      .catch((error) => {
        console.error("旧项目迁移到本地引擎失败，IndexedDB 原数据已保留：", error);
      });
  }, [backend]);

  // Poll background logs for status bar ticker & error notification
  useEffect(() => {
    if (backend.status !== "ready" || isStandalone) return;
    let isMounted = true;
    const pollLogs = async () => {
      const list = await fetchLogs(backend);
      if (!isMounted || list.length === 0) return;
      setTotalLogsCount(list.length);
      setLatestLog(list[list.length - 1] || null);
      setErrorCount(list.filter((l) => l.level === "ERROR").length);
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
    llmApiKey,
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
    fileName: string;
    index: number;
  } | null>(null);

  // Translation Task Hook
  const {
    taskState,
    files,
    fileStatuses,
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
    credentialHandle: llmApiKey,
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
  });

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
  } = projectManager;

  // Compare Lightbox Handlers
  const handleOpenCompare = useCallback(
    (queuedFile: QueuedFile, resultBlob: Blob | null) => {
      const idx = files.findIndex((file) => file.id === queuedFile.id);
      setCompareState({
        id: queuedFile.id,
        file: queuedFile.file,
        resultBlob,
        fileName: queuedFile.file.name,
        index: idx >= 0 ? idx : 0,
      });
    },
    [files]
  );

  const handleComparePrev = () => {
    if (!compareState || compareState.index <= 0) return;
    const nextIdx = compareState.index - 1;
    const nextFile = files[nextIdx];
    const st = fileStatuses.get(nextFile.id);
    setCompareState({
      id: nextFile.id,
      file: nextFile.file,
      resultBlob: st?.result || null,
      fileName: nextFile.file.name,
      index: nextIdx,
    });
  };

  const handleCompareNext = () => {
    if (!compareState || compareState.index >= files.length - 1) return;
    const nextIdx = compareState.index + 1;
    const nextFile = files[nextIdx];
    const st = fileStatuses.get(nextFile.id);
    setCompareState({
      id: nextFile.id,
      file: nextFile.file,
      resultBlob: st?.result || null,
      fileName: nextFile.file.name,
      index: nextIdx,
    });
  };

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
        archiveCount={projects.length + (finishedImages.length > 0 ? 1 : 0)}
        isInspectorOpen={isInspectorOpen}
        setIsInspectorOpen={setIsInspectorOpen}
        canExport={finishedCountInWorkspace > 0}
        backend={backend}
        showInspectorToggle={
          activeTab === "workspace" &&
          viewMode === "project_studio" &&
          !!activeProject
        }
        onOpenLogDrawer={() => setIsLogDrawerOpen((prev) => !prev)}
      />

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
                  taskState={taskState}
                  isProcessing={isProcessing}
                  isProcessingAllFinished={isProcessingAllFinished}
                  isCanceling={taskState === "canceling"}
                  canStartTranslation={translationReadiness.canStart}
                  startBlockedReason={translationReadiness.blockedReason}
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
                <OptionsPanel backend={backend.status === "ready" ? backend : null} />
              )}
            </div>
          )
        ) : (
          /* 3. History Gallery Archive */
          <ResultGallery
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
      {compareState && (
        <CompareModal
          originalFile={compareState.file}
          resultBlob={compareState.resultBlob}
          fileName={compareState.fileName}
          onClose={() => setCompareState(null)}
          onPrev={handleComparePrev}
          onNext={handleCompareNext}
          hasPrev={compareState.index > 0}
          hasNext={compareState.index < files.length - 1}
          onFallbackLoadOriginal={
            compareState.id
              ? () => loadProjectPageOriginalBlobDB(compareState.id!)
              : undefined
          }
        />
      )}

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
  return (
    <SettingsProvider>
      <AppContent />
    </SettingsProvider>
  );
};

export default App;
