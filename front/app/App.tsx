import React, { useState, useEffect, useCallback, useMemo } from "react";
import { OptionsPanel, type InspectorIntent } from "@/components/OptionsPanel";
import { CompareModal } from "@/components/CompareModal";
import { ImportHUD } from "@/components/ImportHUD";
import { LiveLogDrawer } from "@/components/LiveLogDrawer";
import { StandaloneLogsView } from "@/components/StandaloneLogsView";
import { SideNav, type NavTarget } from "@/ui/SideNav";
import { TaskBar } from "@/ui/TaskBar";
import { ConfirmDialog } from "@/ui/ConfirmDialog";
import { useTheme } from "@/ui/theme";
import { Library } from "@/screens/Library";
import { Workspace } from "@/screens/workspace/Workspace";
import { summarizeSettings } from "@/utils/projectSettings";
import { pageBucket } from "@/utils/pageStatus";
import { PlaygroundView } from "@/components/Playground/PlaygroundView";
import { SettingsProvider, useSettings } from "@/context/SettingsContext";
import { useProjectManager } from "@/hooks/useProjectManager";
import { useTranslationTask } from "@/hooks/useTranslationTask";
import { useProjectScopedSettings } from "@/hooks/useProjectScopedSettings";
import { connectBackend, openStandaloneLogsWindow, fetchLogs, type BackendState } from "@/utils/backend";
import {
  configureEngineRepository,
  loadProjectPageOriginalBlobDB,
  loadProjectPageResultBlobDB,
} from "@/utils/indexedDb";
import { type QueuedFile, type ComicProject, processingStatuses } from "@/types";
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
  const { preference: themePreference, setPreference: setThemePreference } = useTheme();
  const [pendingDelete, setPendingDelete] = useState<ComicProject | null>(null);
  const [requestedFilter, setRequestedFilter] = useState<{ filter: "fail"; nonce: number } | null>(null);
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
      const unseenErrors = list.filter((l) => l.level === "ERROR" && l.timestamp > errorsSeenAt);
      latestTimestampRef.current = list[list.length - 1]?.timestamp ?? 0;
      setErrorCount((prev) => (prev === unseenErrors.length ? prev : unseenErrors.length));
    };
    void pollLogs();
    const t = setInterval(pollLogs, 2500);
    return () => { isMounted = false; clearInterval(t); };
  }, [backend, isStandalone, errorsSeenAt]);

  const dismissErrors = useCallback(() => {
    setErrorsSeenAt(latestTimestampRef.current);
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
    currentSettings,
  } = useSettings();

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
    onFinishedImageAdded: () => {},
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

  // A paused job still owns its volume: it resumes there.
  const runningVolumeIdForProject =
    (isProcessing || taskState === "paused") && activeProject && activeProjectIdInTask === activeProject.id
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

  // A work opens straight into a volume: the one being translated, else the
  // first unfinished one, else the first.
  useEffect(() => {
    if (activeTab !== "workspace" || viewMode !== "project_home" || !activeProject || volumes.length === 0) return;
    const preferred =
      (runningVolumeIdForProject && volumes.find((v) => v.id === runningVolumeIdForProject)) ||
      volumes.find((v) => v.finishedCount < v.pageCount) ||
      volumes[0];
    void handleSelectVolume(preferred.id);
  }, [activeTab, viewMode, activeProject, volumes, runningVolumeIdForProject, handleSelectVolume]);

  const failedCount = useMemo(() => {
    let n = 0;
    for (const file of files) if (pageBucket(fileStatuses.get(file.id)?.status) === "error") n++;
    return n;
  }, [files, fileStatuses]);

  if (isStandalone) {
    return <StandaloneLogsView backend={backend} />;
  }

  const workOpen = activeTab === "workspace" && viewMode !== "dashboard" && !!activeProject;
  const navCurrent: NavTarget =
    activeTab === "lab" ? "lab" : isInspectorOpen ? "settings" : workOpen ? "work" : "library";

  const handleNavigate = (target: NavTarget) => {
    switch (target) {
      case "library":
        setActiveTab("workspace");
        setIsInspectorOpen(false);
        void handleBackToDashboard();
        return;
      case "work":
        setActiveTab("workspace");
        setIsInspectorOpen(false);
        return;
      case "todo":
        setActiveTab("workspace");
        setRequestedFilter({ filter: "fail", nonce: Date.now() });
        return;
      case "lab":
        setIsInspectorOpen(false);
        setActiveTab("lab");
        return;
      case "settings":
        if (activeTab === "lab") setActiveTab("workspace");
        setIsInspectorOpen((open) => !open);
        return;
    }
  };

  const taskProject = activeProjectIdInTask ? projects.find((p) => p.id === activeProjectIdInTask) : null;
  const taskDone = files.filter((f) => fileStatuses.get(f.id)?.status === "finished").length;
  const taskInfo =
    taskProject && (isProcessing || taskState === "paused")
      ? { title: taskProject.title, done: taskDone, total: files.length, state: taskState }
      : null;

  const inspectorPanel = isInspectorOpen ? (
    <OptionsPanel
      backend={backend.status === "ready" ? backend : null}
      inspectorIntent={inspectorIntent}
      onClose={() => setIsInspectorOpen(false)}
    />
  ) : null;

  return (
    <div className="flex h-screen w-screen select-none flex-col overflow-hidden bg-bg text-ink">
      <div className="flex min-h-0 flex-1">
        <SideNav
          current={navCurrent}
          workTitle={activeProject && viewMode !== "dashboard" ? activeProject.title : null}
          failedCount={workOpen || activeProject ? failedCount : 0}
          backend={backend}
          themePreference={themePreference}
          onThemeChange={setThemePreference}
          onNavigate={handleNavigate}
        />

        <main className="relative flex min-w-0 flex-1 flex-col">
          {backend.status === "error" && (
            <div role="alert" className="flex items-center gap-3 bg-accent-soft px-6 py-2.5 text-sm text-accent-ink">
              <span className="flex-1">{backend.message}</span>
              <button
                type="button"
                onClick={async () => setBackend(await connectBackend())}
                className="rounded-lg border border-accent-ink px-3 py-1 font-bold"
              >
                重新连接
              </button>
            </div>
          )}
          {activeTab === "lab" ? (
            <PlaygroundView backend={backend} projects={projects} activeProjectId={activeProject?.id || null} />
          ) : workOpen ? (
            <Workspace
              project={activeProject!}
              volumes={volumes}
              activeVolumeId={activeVolumeId}
              files={files}
              fileStatuses={fileStatuses}
              isLoadingPages={isLoadingPages || (viewMode === "project_home" && volumes.length > 0)}
              batchTiming={batchTiming}
              taskState={activeProjectIdInTask === activeProject!.id ? taskState : "idle"}
              isProcessing={isProcessing}
              runningVolumeId={runningVolumeIdForProject}
              canStartTranslation={translationReadiness.canStart}
              startBlockedReason={translationReadiness.blockedReason ?? null}
              settingsSummary={summarizeSettings(currentSettings)}
              requestedFilter={requestedFilter}
              notice={importNotice}
              onDismissNotice={() => setImportNotice(null)}
              onOpenSettings={() => setIsInspectorOpen(true)}
              onRemediationAction={handleRemediationAction}
              onSelectVolume={(volumeId) => void handleSelectVolume(volumeId)}
              onAddVolumeInputs={handleAddVolumeInputs}
              onRenameProject={(title) => void handleRenameProject(activeProject!.id, title)}
              onChangeOutputFormat={handleChangeOutputFormat}
              onExport={(scope, format) =>
                void handleExportProject(activeProject!, scope === "volume" ? activeVolumeId || undefined : undefined, format)
              }
              onStart={(targets) => void start(targets)}
              onPause={pause}
              onResume={resume}
              onCancel={cancel}
              onRetryFailed={retryFailed}
              onRecoverInterrupted={recoverInterrupted}
              onOpenPage={(file) => handleOpenCompare(file, null)}
              onRemovePage={(id) => void removeFile(id)}
            />
          ) : (
            <Library
              projects={projects}
              isLoading={isLoadingProjects}
              runningProjectId={isProcessing || taskState === "paused" ? activeProjectIdInTask : null}
              runningState={taskState === "paused" ? "paused" : isProcessing ? "running" : null}
              notice={importNotice}
              onDismissNotice={() => setImportNotice(null)}
              onOpenProject={(id) => void loadProjectHome(id)}
              onImport={handleDashboardImport}
              onRenameProject={(id, title) => void handleRenameProject(id, title)}
              onDeleteProject={(id) => setPendingDelete(projects.find((p) => p.id === id) ?? null)}
            />
          )}
        </main>

        {activeTab !== "lab" && inspectorPanel}
      </div>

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

      {pendingDelete && (
        <ConfirmDialog
          title={`删除「${pendingDelete.title}」？`}
          body={`会删除这部作品的 ${pendingDelete.pageCount} 页原图和译图，删除后不能恢复。`}
          confirmLabel="删除"
          danger
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => {
            const id = pendingDelete.id;
            setPendingDelete(null);
            void handleDeleteProject(id);
          }}
        />
      )}

      <ImportHUD progress={importProgress} />

      <LiveLogDrawer
        isOpen={isLogDrawerOpen}
        onClose={() => setIsLogDrawerOpen(false)}
        backend={backend}
        height={terminalHeight}
        onResizeHeight={setTerminalHeight}
        onOpenStandalone={() => void openStandaloneLogsWindow()}
      />

      <TaskBar
        backend={backend}
        task={taskInfo}
        errorCount={errorCount}
        isLogOpen={isLogDrawerOpen}
        onToggleLog={toggleLogDock}
        onDismissErrors={dismissErrors}
        onOpenTask={() => {
          if (!activeProjectIdInTask) return;
          setActiveTab("workspace");
          if (viewMode === "dashboard" || activeProject?.id !== activeProjectIdInTask) {
            void loadProjectHome(activeProjectIdInTask);
          }
        }}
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
