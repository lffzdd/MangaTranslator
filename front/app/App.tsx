import React, { useState, useEffect, useCallback } from "react";
import { Header } from "@/components/Header";
import { OptionsPanel, type InspectorIntent } from "@/components/OptionsPanel";
import { ProjectDashboard } from "@/components/ProjectDashboard";
import { ProjectHome } from "@/components/ProjectHome";
import { ProjectWorkspace } from "@/components/ProjectWorkspace";
import { LegacyResultsPanel } from "@/components/ResultGallery/LegacyResultsPanel";
import { GalleryReaderModal } from "@/components/ResultGallery/GalleryReaderModal";
import { buildArchivedBooks, type ArchivedPage } from "@/components/ResultGallery/types";
import { CompareModal } from "@/components/CompareModal";
import { ImportHUD } from "@/components/ImportHUD";
import { LiveLogDrawer } from "@/components/LiveLogDrawer";
import { StatusBar } from "@/components/StatusBar";
import { ProjectSettingsSummary } from "@/components/ProjectSettingsSummary";
import { StandaloneLogsView } from "@/components/StandaloneLogsView";
import { PlaygroundView } from "@/components/Playground/PlaygroundView";
import { SettingsProvider, useSettings } from "@/context/SettingsContext";
import { useProjectManager } from "@/hooks/useProjectManager";
import { useTranslationTask } from "@/hooks/useTranslationTask";
import { useProjectScopedSettings } from "@/hooks/useProjectScopedSettings";
import { connectBackend, openStandaloneLogsWindow, fetchLogs, type BackendState } from "@/utils/backend";
import {
  loadFinishedImages,
  clearFinishedImages,
} from "@/utils/localStorage";
import {
  configureEngineRepository,
  loadProjectPageOriginalBlobDB,
  loadProjectPageResultBlobDB,
} from "@/utils/indexedDb";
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
}

const AppContent: React.FC<AppContentProps> = ({
  backend,
  setBackend,
}) => {
  // Navigation & View Mode
  const [activeTab, setActiveTab] = useState<"workspace" | "lab">("workspace");
  const [projectReader, setProjectReader] = useState<{ title: string; pages: ArchivedPage[] } | null>(null);
  // Settings are chosen once per project, so the panel starts folded away and
  // remembers whether the user keeps it open.
  const [isInspectorOpen, setIsInspectorOpenState] = useState<boolean>(() => {
    try {
      return localStorage.getItem("manga_studio_inspector_open") === "1";
    } catch {
      return false;
    }
  });
  const setIsInspectorOpen = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    setIsInspectorOpenState((prev) => {
      const value = typeof next === "function" ? next(prev) : next;
      try {
        localStorage.setItem("manga_studio_inspector_open", value ? "1" : "0");
      } catch {
        // ignore
      }
      return value;
    });
  }, []);
  const [inspectorIntent, setInspectorIntent] = useState<InspectorIntent | null>(null);
  const [isLogDrawerOpen, setIsLogDrawerOpen] = useState(false);
  const [terminalHeight, setTerminalHeight] = useState(240);
  const [latestLog, setLatestLog] = useState<LogEntry | null>(null);
  const [latestUnseenError, setLatestUnseenError] = useState<LogEntry | null>(null);
  const [totalLogsCount, setTotalLogsCount] = useState(0);
  const [errorCount, setErrorCount] = useState(0);
  // Errors at or before this timestamp were dismissed and stop alarming the
  // status bar. Opening the log dock also counts as having seen them.
  const [errorsSeenAt, setErrorsSeenAt] = useState(0);
  const latestTimestampRef = React.useRef(0);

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
      const nonErrors = list.filter((l) => l.level !== "ERROR");
      const nextLatest = nonErrors[nonErrors.length - 1] || null;
      const unseenErrors = list.filter((l) => l.level === "ERROR" && l.timestamp > errorsSeenAt);
      const nextError = unseenErrors[unseenErrors.length - 1] || null;
      latestTimestampRef.current = list[list.length - 1]?.timestamp ?? 0;
      setTotalLogsCount((prev) => (prev === nextCount ? prev : nextCount));
      setLatestLog((prev) => (prev?.id === nextLatest?.id ? prev : nextLatest));
      setLatestUnseenError((prev) => (prev?.id === nextError?.id ? prev : nextError));
      setErrorCount((prev) => (prev === unseenErrors.length ? prev : unseenErrors.length));
    };
    void pollLogs();
    const t = setInterval(pollLogs, 2500);
    return () => { isMounted = false; clearInterval(t); };
  }, [backend, isStandalone, errorsSeenAt]);

  const dismissErrors = useCallback(() => {
    setErrorsSeenAt(latestTimestampRef.current);
    setLatestUnseenError(null);
    setErrorCount(0);
  }, []);

  const toggleLogDock = useCallback(() => {
    if (!isLogDrawerOpen) dismissErrors();
    setIsLogDrawerOpen(!isLogDrawerOpen);
  }, [isLogDrawerOpen, dismissErrors]);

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
      void projectManager.refreshVolumeStats(updatedProj.id).catch(() => {});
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
    isLoadingProjects,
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

  // Settings belong to the open project; the lab never writes into one.
  useProjectScopedSettings(activeProject?.id ?? null, activeTab === "workspace");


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

  const openProjectReader = useCallback(async (project: ComicProject) => {
    const [book] = await buildArchivedBooks([project], []);
    if (!book) {
      setImportNotice("这部作品还没有可阅读的已翻译页面。");
      return;
    }
    setProjectReader({ title: book.title, pages: book.volumes.flatMap((volume) => volume.pages) });
  }, [setImportNotice]);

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

  const settingsSummary = (
    <ProjectSettingsSummary
      isEditing={isInspectorOpen}
      onEdit={() => setIsInspectorOpen((open) => !open)}
    />
  );

  // Right panel with the open project's parameters, shared by the project
  // page and the volume page.
  const inspectorPanel = isInspectorOpen ? (
    <OptionsPanel
      backend={backend.status === "ready" ? backend : null}
      inspectorIntent={inspectorIntent}
      onClose={() => setIsInspectorOpen(false)}
    />
  ) : null;

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden bg-slate-100">
      {/* Top Application Header */}
      <Header
        activeTab={activeTab}
        setActiveTab={(tab) => {
          // Clicking 书架 while already on it goes back to the shelf itself.
          if (tab === "workspace" && activeTab === "workspace" && viewMode !== "dashboard") {
            void handleBackToDashboard();
          }
          setActiveTab(tab);
        }}
        workspaceCount={projects.length}
        isInspectorOpen={isInspectorOpen}
        setIsInspectorOpen={setIsInspectorOpen}
        backend={backend}
        showInspectorToggle={
          activeTab === "workspace" &&
          viewMode !== "dashboard" &&
          !!activeProject
        }
      />

      {/* Main Studio Body */}
      <div className="flex-1 flex overflow-hidden">
        {activeTab === "workspace" ? (
          viewMode === "dashboard" || !activeProject ? (
            /* 1. Projects Dashboard (Home / Bookshelf) */
            <ProjectDashboard
              projects={projects}
              isLoading={isLoadingProjects}
              onOpenProject={(id) => void loadProjectHome(id)}
              onCreateProject={handleCreateProject}
              onDeleteProject={handleDeleteProject}
              onRenameProject={handleRenameProject}
              footer={<LegacyResultsPanel finishedImages={finishedImages} onClear={() => void clearGallery()} />}
              onImportInputs={handleDashboardImport}
              notice={importNotice}
              onDismissNotice={() => setImportNotice(null)}
            />
          ) : viewMode === "project_home" ? (
            <div className="flex-1 flex overflow-hidden">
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
                onExportProject={(format) => void handleExportProject(activeProject, undefined, format)}
                onOpenReader={() => void openProjectReader(activeProject)}
                importNotice={importNotice}
                onDismissImportNotice={() => setImportNotice(null)}
                settingsSummary={settingsSummary}
              />
              {inspectorPanel}
            </div>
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
                  onSelectVolume={(volumeId) => void handleSelectVolume(volumeId)}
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
                  handleExportCurrent={(format) =>
                    void handleExportProject(activeProject, activeVolumeId || undefined, format)
                  }
                  handleRemoveFile={removeFile}
                  handleTestSinglePage={testSinglePage}
                  importNotice={importNotice}
                  onDismissImportNotice={() => setImportNotice(null)}
                  settingsSummary={settingsSummary}
                />
              </div>

              {inspectorPanel}
            </div>
          )
        ) : activeTab === "lab" ? (
          /* 3. Playground & Benchmark Lab */
          <PlaygroundView
            backend={backend}
            projects={projects}
            activeProjectId={activeProject?.id || null}
          />
        ) : null}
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

      {projectReader && (
        <GalleryReaderModal
          bookTitle={projectReader.title}
          pages={projectReader.pages}
          onClose={() => setProjectReader(null)}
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
        latestError={latestUnseenError}
        totalLogsCount={totalLogsCount}
        errorCount={errorCount}
        isDockOpen={isLogDrawerOpen}
        onToggleDock={toggleLogDock}
        onDismissErrors={dismissErrors}
      />
    </div>
  );
};

export const App: React.FC = () => {
  const [backend, setBackend] = useState<BackendState>({
    status: "checking",
    message: "正在连接本地引擎…",
  });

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
    // The engine's SQLite store is the only project repository; legacy
    // IndexedDB data is not migrated. Re-import comics to use them.
    if (backend.status === "ready") configureEngineRepository(backend);
  }, [backendSessionKey]);

  return (
    <SettingsProvider backendSessionKey={backendSessionKey}>
      <AppContent
        backend={backend}
        setBackend={setBackend}
      />
    </SettingsProvider>
  );
};

export default App;
