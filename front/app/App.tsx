import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { SettingsDrawer, type SettingsIntent } from "@/screens/settings/SettingsDrawer";
import { Onboarding } from "@/screens/onboarding/Onboarding";
import { ImportHUD } from "@/components/ImportHUD";
import { LiveLogDrawer } from "@/components/LiveLogDrawer";
import { StandaloneLogsView } from "@/components/StandaloneLogsView";
import { SideNav, type NavTarget } from "@/ui/SideNav";
import { TaskBar } from "@/ui/TaskBar";
import { livePages, stepNumber } from "@/screens/workspace/liveSteps";
import { RUN_STEPS } from "@/pipeline/runSteps";
import { ConfirmDialog } from "@/ui/ConfirmDialog";
import { useTheme } from "@/ui/theme";
import { Library } from "@/screens/Library";
import { Workspace } from "@/screens/workspace/Workspace";
import { RunsScreen } from "@/screens/runs/RunsScreen";
import { summarizeSettings } from "@/utils/projectSettings";
import { pageBucket } from "@/utils/pageStatus";
import { PlaygroundView, type LabTab } from "@/components/Playground/PlaygroundView";
import type { StageId } from "@/pipeline/stages";
import { SettingsProvider, useSettings } from "@/context/SettingsContext";
import { useProjectManager } from "@/hooks/useProjectManager";
import { useTranslationTask } from "@/hooks/useTranslationTask";
import { useProjectScopedSettings } from "@/hooks/useProjectScopedSettings";
import { connectBackend, openStandaloneLogsWindow, fetchLogs, type BackendState } from "@/utils/backend";
import { configureEngineRepository } from "@/utils/indexedDb";
import type { ComicProject } from "@/types";
import { forgetWorkSpot, recallWorkSpot, rememberWorkSpot } from "@/utils/workMemory";
import { useTranslationQueue } from "@/hooks/useTranslationQueue";
import { clearQueue, commandJob, reorderQueue, resumeQueue, type QueueJob, type ReadyBackend, type TranslationQueue } from "@/api/client";
import { jobTitle } from "@/utils/volumeJobs";
import { credentialsForTranslators } from "@/utils/queueCredentials";
import { QueuePanel } from "@/ui/QueuePanel";
import { loadRecentWorks, pickNavWorks, placeNavWork, removeRecentWork, touchRecentWork } from "@/utils/recentWorks";
import type { NavWork } from "@/ui/SideNav";
import type { ErrorRecoveryAction } from "@/utils/errorMessages";
import { L, useI18n } from "@/i18n";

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

const ONBOARDED_KEY = "manga_studio_onboarded";

const AppContent: React.FC<AppContentProps> = ({ backend, setBackend }) => {
  const { l } = useI18n();
  // Navigation & View Mode
  const [activeTab, setActiveTab] = useState<"workspace" | "lab" | "runs">("workspace");
  /** The lab is mounted on first visit and then kept, like the workspace. */
  const [labVisited, setLabVisited] = useState(false);
  const [requestedPage, setRequestedPage] = useState<{ pageId: string; volumeId?: string | null; nonce: number } | null>(null);
  const { preference: themePreference, setPreference: setThemePreference } = useTheme();
  const [pendingDelete, setPendingDelete] = useState<ComicProject | null>(null);
  const [recentIds, setRecentIds] = useState<string[]>(loadRecentWorks);
  /** The side nav's order: by last opened at launch, then steady for the session. */
  const [navOrder, setNavOrder] = useState<string[]>(recentIds);
  const navListedRef = useRef<string[]>([]);
  const [libraryHighlight, setLibraryHighlight] = useState<{ id: string; nonce: number } | null>(null);
  // 待处理 opened a work: open the volume that holds the failed pages.
  const wantFailedVolumeRef = useRef(false);
  const [requestedFilter, setRequestedFilter] = useState<{ filter: "fail"; nonce: number } | null>(null);
  const [isInspectorOpen, setIsInspectorOpen] = useState(false);
  const [onboarding, setOnboarding] = useState<{ step: 1 | 2 | 3 } | null>(null);
  const [inspectorIntent, setInspectorIntent] = useState<SettingsIntent | null>(null);
  const [labIntent, setLabIntent] = useState<{ tab: LabTab; stage?: StageId; nonce: number } | null>(null);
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
    return () => {
      isMounted = false;
      clearInterval(t);
    };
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

  // Translation Task Hook
  const {
    taskState,
    activeProjectIdInTask,
    activeVolumeIdInTask,
    files,
    fileStatuses,
    isLoadingPages,
    batchTiming,
    runsVersion,
    isProcessing,
    loadPages,
    start,
    pause,
    resume,
    cancel,
    enqueueVolumes,
    dequeueVolume,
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
      projectManager.setProjects((prev) => prev.map((p) => (p.id === updatedProj.id ? updatedProj : p)));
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
    handleReorderVolume,
    handleAddVolumeInputs,
    handleDeleteVolume,
    handleDashboardImport,
    analyzeImport,
    handleChangeOutputFormat,
  } = projectManager;

  // Settings belong to the open project; the lab never writes into one.
  useProjectScopedSettings(activeProject?.id ?? null, activeTab === "workspace");

  const handleRemediationAction = useCallback(
    (action: Exclude<ErrorRecoveryAction, null>) => {
      if (action === "low-vram") {
        setVramProfile("low");
        setImportNotice(l("已切换为「低显存防爆」模式（单页串行 + FP16 + 自动回收显存），可点击重试失败项。", "Switched to Low-VRAM mode (1 page at a time + FP16 + auto cache cleanup). You can retry failed pages now."));
        return;
      }
      setIsInspectorOpen(true);
      const nonce = Date.now();
      if (action === "open-keys") {
        setInspectorIntent({ nonce, openKeys: true });
      } else if (action === "switch-model") {
        setInspectorIntent({ nonce, view: "advanced", group: "translate" });
      } else if (action === "open-models") {
        setInspectorIntent({ nonce, view: "advanced", group: "detect" });
      }
    },
    [setVramProfile, setImportNotice, l],
  );

  // A paused job still owns its volume: it resumes there.
  const runningVolumeIdForProject =
    (isProcessing || taskState === "paused") && activeProject && activeProjectIdInTask === activeProject.id ? activeVolumeIdInTask : null;

  // A work opens straight into a volume: the one it was left on this session,
  // else the one being translated, else the first unfinished one, else the first.
  useEffect(() => {
    if (activeTab !== "workspace" || viewMode !== "project_home" || !activeProject || volumes.length === 0) return;
    const wantFailed = wantFailedVolumeRef.current;
    wantFailedVolumeRef.current = false;
    const preferred =
      (wantFailed && volumes.find((v) => (v.failedCount ?? 0) > 0)) ||
      (!wantFailed && volumes.find((v) => v.id === recallWorkSpot(activeProject.id)?.volumeId)) ||
      (runningVolumeIdForProject && volumes.find((v) => v.id === runningVolumeIdForProject)) ||
      volumes.find((v) => v.finishedCount < v.pageCount) ||
      volumes[0];
    void handleSelectVolume(preferred.id);
  }, [activeTab, viewMode, activeProject, volumes, runningVolumeIdForProject, handleSelectVolume]);

  // Remember works in the order they were opened, for the side nav.
  useEffect(() => {
    if (viewMode === "dashboard" || !activeProject) return;
    setRecentIds((ids) => touchRecentWork(ids, activeProject.id));
    setNavOrder((order) => placeNavWork(order, navListedRef.current, activeProject.id));
  }, [viewMode, activeProject?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // First run: nothing in the library and the guide never finished or skipped.
  useEffect(() => {
    if (isLoadingProjects || projects.length > 0 || backend.status !== "ready") return;
    try {
      if (localStorage.getItem(ONBOARDED_KEY)) return;
    } catch {
      return;
    }
    setOnboarding({ step: 1 });
  }, [isLoadingProjects, projects.length, backend.status]);

  const finishOnboarding = (importNext: boolean) => {
    try {
      localStorage.setItem(ONBOARDED_KEY, "1");
    } catch {
      // ignore
    }
    setOnboarding(null);
    if (importNext) {
      setActiveTab("workspace");
      void handleBackToDashboard();
    }
  };

  const failedCount = useMemo(() => {
    let n = 0;
    for (const file of files) if (pageBucket(fileStatuses.get(file.id)?.status) === "error") n++;
    return n;
  }, [files, fileStatuses]);

  // The open volume's own task is followed page by page; everything else that
  // is translated or waits comes from the engine's queue.
  const foregroundLive = isProcessing || taskState === "paused";
  const { queue, refresh: refreshQueue, replace: replaceQueue } = useTranslationQueue(
    backend,
    foregroundLive || taskState === "queued",
    `${taskState}|${activeVolumeIdInTask}|${runsVersion}`,
  );
  const [queueOpen, setQueueOpen] = useState(false);
  const isForeground = (job: QueueJob) =>
    job.volumeId === activeVolumeIdInTask && job.projectId === activeProjectIdInTask && job.state !== "queued" && foregroundLive;
  const background = queue.jobs.filter((job) => job.state !== "queued" && !isForeground(job));
  const waitingCount = queue.jobs.filter((job) => job.state === "queued").length;
  const queueKey = queue.jobs.map((job) => `${job.id}:${job.state}:${job.donePages}:${job.failedPages}`).join("|");
  const { refreshVolumeStats } = projectManager;
  useEffect(() => {
    if (activeProject) void refreshVolumeStats(activeProject.id).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeProject?.id, queueKey, refreshVolumeStats]);
  const changeQueue = (change: Promise<TranslationQueue | unknown>) =>
    void change
      .catch((error) => {
        console.error("Unable to change the queue:", error);
        setImportNotice(l("没能更新翻译队列，请再试一次。", "Couldn't update the queue. Please try again."));
      })
      .finally(() => void refreshQueue());
  const withBackend = (change: (ready: ReadyBackend) => Promise<unknown>) => {
    if (backend.status === "ready") changeQueue(change(backend));
  };
  const removeFromQueue = (job: { projectId: string; volumeId?: string | null; id?: string }) => {
    if (job.volumeId) changeQueue(dequeueVolume(job.projectId, job.volumeId));
    else if (job.id) withBackend((ready) => commandJob(ready, job.id!, "cancel"));
  };
  const openQueueJob = (job: QueueJob) => {
    setQueueOpen(false);
    setOnboarding(null);
    setIsInspectorOpen(false);
    setActiveTab("workspace");
    if (viewMode === "dashboard" || activeProject?.id !== job.projectId) {
      if (job.volumeId) rememberWorkSpot(job.projectId, { volumeId: job.volumeId, pageId: null });
      void loadProjectHome(job.projectId);
    } else if (job.volumeId && job.volumeId !== activeVolumeId) {
      void handleSelectVolume(job.volumeId);
    }
  };
  const continueQueue = () =>
    withBackend(async (ready) => {
      const { handles, missing } = await credentialsForTranslators(
        queue.jobs.map((job) => job.translator),
        credentialFor,
      );
      if (missing.length > 0) {
        setQueueOpen(false);
        setIsInspectorOpen(true);
        setInspectorIntent({ nonce: Date.now(), openKeys: true });
        setImportNotice(
          l("队列里有卷要用 {name} 翻译，先选好它的密钥再继续。", "Some queued volumes use {name}. Choose its key first, then continue.", { name: missing.join(l("、", ", ")) }),
        );
        return;
      }
      replaceQueue(await resumeQueue(ready, handles));
    });

  if (isStandalone) {
    return <StandaloneLogsView backend={backend} />;
  }

  const workMounted = viewMode !== "dashboard" && !!activeProject;
  const workOpen = activeTab === "workspace" && workMounted;
  if (activeTab === "lab" && !labVisited) setLabVisited(true);
  const navCurrent: NavTarget =
    activeTab === "lab"
      ? "lab"
      : activeTab === "runs"
        ? "runs"
        : isInspectorOpen
          ? "settings"
          : workOpen
            ? "work"
            : "library";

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
      case "todo": {
        setActiveTab("workspace");
        setIsInspectorOpen(false);
        // The open work if it has failed pages, else the most recent one that does.
        const failedOf = (project: ComicProject) =>
          project.id === activeProject?.id ? Math.max(project.failedCount ?? 0, failedCount) : (project.failedCount ?? 0);
        const order = [activeProject?.id, ...recentIds, ...projects.map((p) => p.id)];
        const target = order.map((id) => projects.find((p) => p.id === id)).find((p) => p && failedOf(p) > 0);
        if (target && (target.id !== activeProject?.id || viewMode === "dashboard")) {
          wantFailedVolumeRef.current = true;
          void loadProjectHome(target.id);
        } else if (failedCount === 0) {
          const other = volumes.find((v) => v.id !== activeVolumeId && (v.failedCount ?? 0) > 0);
          if (other) void handleSelectVolume(other.id);
        }
        setRequestedFilter({ filter: "fail", nonce: Date.now() });
        return;
      }
      case "runs":
        setIsInspectorOpen(false);
        setActiveTab("runs");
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
  const foregroundJob = queue.jobs.find(isForeground);
  const taskTitle = foregroundJob ? jobTitle(foregroundJob) : (taskProject?.title ?? "");
  const taskInfo =
    taskProject && (isProcessing || taskState === "paused")
      ? (() => {
          const live = livePages(files, fileStatuses);
          const step =
            taskState !== "running"
              ? null
              : live.length === 0
                ? null
                : (live[0].download ??
                  l("第 {page} 页 {step}{more}", "Page {page} {step}{more}", {
                    page: live[0].index + 1,
                    step: live[0].step,
                    more: live.length > 1 ? l(" 等 {n} 页", " (+{n} more)", { n: live.length - 1 }) : "",
                  }));
          // Progress of this run (e.g. 30 retried pages), not of the whole volume.
          if (batchTiming && batchTiming.totalCount > 0) {
            // A one-page run (「翻译此页」): the bar follows that page's steps instead.
            const single = batchTiming.totalCount === 1 && live.length === 1 && !live[0].download;
            const at = single ? stepNumber(live[0]) : 0;
            return {
              title: taskTitle,
              done: batchTiming.finishedCount,
              failed: batchTiming.failedCount,
              pageSteps:
                single && at > 0 && taskState === "running"
                  ? { page: live[0].index + 1, at, of: RUN_STEPS.length, label: live[0].step }
                  : null,
              total: batchTiming.totalCount,
              state: taskState,
              step,
            };
          }
          const failed = files.filter((f) => pageBucket(fileStatuses.get(f.id)?.status) === "error").length;
          return { title: taskTitle, done: taskDone, failed, total: files.length, state: taskState, step };
        })()
      : (() => {
          const job = background[0];
          if (!job) return null;
          return {
            title: jobTitle(job),
            done: job.donePages,
            failed: job.failedPages,
            total: job.totalPages,
            state: (job.state === "paused" ? "paused" : "running") as typeof taskState,
            step: null,
          };
        })();

  // Works listed under 作品库 in the side nav.
  const runningProjectId = foregroundLive ? activeProjectIdInTask : (background[0]?.projectId ?? null);
  // What the nav lists on its own (not counting the open work): opening one of
  // these keeps it in place.
  navListedRef.current = pickNavWorks(projects, navOrder, { runningId: runningProjectId, openId: null }).map((p) => p.id);
  const navWorks: NavWork[] = pickNavWorks(projects, navOrder, {
    runningId: runningProjectId,
    openId: workOpen && activeProject ? activeProject.id : null,
  }).map((project) => ({
    id: project.id,
    title: project.title,
    active: workOpen && project.id === activeProject?.id,
    failed: project.id === activeProject?.id ? Math.max(project.failedCount ?? 0, failedCount) : (project.failedCount ?? 0),
    progress:
      foregroundLive && project.id === activeProjectIdInTask && taskInfo
        ? { done: taskInfo.done, total: taskInfo.total, paused: taskState === "paused" }
        : (() => {
            const job = background.find((b) => b.projectId === project.id);
            return job ? { done: job.donePages, total: job.totalPages, paused: job.state === "paused" } : null;
          })(),
  }));
  const todoCount = projects.reduce(
    (sum, project) =>
      sum + (project.id === activeProject?.id ? Math.max(project.failedCount ?? 0, failedCount) : (project.failedCount ?? 0)),
    0,
  );

  const inspectorPanel = isInspectorOpen ? (
    <SettingsDrawer
      backend={backend}
      workTitle={activeProject && viewMode !== "dashboard" ? activeProject.title : null}
      intent={inspectorIntent}
      onClose={() => setIsInspectorOpen(false)}
      onExplainStage={(stage) => {
        setOnboarding(null);
        setIsInspectorOpen(false);
        setActiveTab("lab");
        setLabIntent({ tab: "guide", stage, nonce: Date.now() });
      }}
    />
  ) : null;

  return (
    <div className="flex h-screen w-screen select-none flex-col overflow-hidden bg-bg text-ink">
      <div className="flex min-h-0 flex-1">
        <SideNav
          current={navCurrent}
          works={navWorks}
          totalWorks={projects.length}
          todoCount={todoCount}
          onOpenWork={(id) => {
            setOnboarding(null);
            if (workMounted && activeProject?.id === id) {
              handleNavigate("work");
              return;
            }
            setActiveTab("workspace");
            setIsInspectorOpen(false);
            void loadProjectHome(id);
          }}
          onRemoveRecent={(id) => {
            setRecentIds((ids) => removeRecentWork(ids, id));
            setNavOrder((order) => order.filter((other) => other !== id));
          }}
          onShowInLibrary={(id) => {
            handleNavigate("library");
            setLibraryHighlight({ id, nonce: Date.now() });
          }}
          backend={backend}
          themePreference={themePreference}
          onThemeChange={setThemePreference}
          onNavigate={(target) => {
            setOnboarding(null);
            handleNavigate(target);
          }}
          onOpenEngine={() => setOnboarding({ step: 1 })}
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
                {l("重新连接", "Reconnect")}
              </button>
            </div>
          )}
          {onboarding ? (
            <Onboarding key={onboarding.step} backend={backend} initialStep={onboarding.step} onDone={finishOnboarding} />
          ) : (
            <>
              {/* The lab and the workspace stay mounted while the other is shown,
                  so each keeps what was open (a page, a trial, the step on view). */}
              {labVisited && (
                <div className={activeTab === "lab" ? "contents" : "hidden"}>
                  <PlaygroundView
                    backend={backend}
                    projects={projects}
                    activeProjectId={activeProject?.id || null}
                    intent={labIntent}
                    onOpenSettings={(group) => {
                      setActiveTab("workspace");
                      setIsInspectorOpen(true);
                      setInspectorIntent({ nonce: Date.now(), view: "advanced", group });
                    }}
                  />
                </div>
              )}
              {activeTab === "runs" && (
                <RunsScreen
                  backend={backend.status === "ready" ? backend : null}
                  runsVersion={runsVersion}
                  jobActive={isProcessing || taskState === "paused" || taskState === "canceling"}
                  onOpenProject={(projectId, volumeId, pageId) => {
                    setOnboarding(null);
                    setIsInspectorOpen(false);
                    setActiveTab("workspace");
                    if (volumeId) {
                      rememberWorkSpot(projectId, { volumeId, pageId: null });
                    }
                    if (pageId) {
                      setRequestedPage({ pageId, volumeId, nonce: Date.now() });
                    }
                    if (!workMounted || activeProject?.id !== projectId) {
                      void loadProjectHome(projectId);
                    } else if (volumeId && volumeId !== activeVolumeId) {
                      void handleSelectVolume(volumeId);
                    }
                  }}
                />
              )}
              <div className={activeTab === "workspace" ? "contents" : "hidden"}>
                {workMounted ? (
                  <Workspace
                    backend={backend.status === "ready" ? backend : null}
                    project={activeProject!}
                    volumes={volumes}
                    activeVolumeId={activeVolumeId}
                    files={files}
                    fileStatuses={fileStatuses}
                    isLoadingPages={isLoadingPages || (viewMode === "project_home" && volumes.length > 0)}
                    batchTiming={batchTiming}
                    runsVersion={runsVersion}
                    taskState={activeProjectIdInTask === activeProject!.id ? taskState : "idle"}
                    isProcessing={isProcessing}
                    runningVolumeId={runningVolumeIdForProject}
                    queue={queue}
                    onResumeQueue={continueQueue}
                    onEnqueueVolumes={(volumeIds) => changeQueue(enqueueVolumes(activeProject!.id, volumeIds))}
                    onDequeueVolume={(volumeId) => removeFromQueue({ projectId: activeProject!.id, volumeId })}
                    canStartTranslation={translationReadiness.canStart}
                    startBlockedReason={translationReadiness.blockedReason ?? null}
                    settingsSummary={summarizeSettings(currentSettings)}
                    requestedFilter={requestedFilter}
                    requestedPage={requestedPage}
                    notice={importNotice}
                    onDismissNotice={() => setImportNotice(null)}
                    onOpenSettings={() => setIsInspectorOpen(true)}
                    onBackToLibrary={() => handleNavigate("library")}
                    onRemediationAction={handleRemediationAction}
                    onSelectVolume={(volumeId) => void handleSelectVolume(volumeId)}
                    onAddVolumeInputs={handleAddVolumeInputs}
                    onRenameVolume={(volumeId, name) => void handleRenameVolume(volumeId, name)}
                    onReorderVolume={(volumeId, toIndex) => void handleReorderVolume(volumeId, toIndex)}
                    onDeleteVolume={(volumeId) => void handleDeleteVolume(volumeId)}
                    onRenameProject={(title) => void handleRenameProject(activeProject!.id, title)}
                    onChangeOutputFormat={handleChangeOutputFormat}
                    onStart={(targets) => void start(targets)}
                    onPause={pause}
                    onResume={resume}
                    onCancel={cancel}
                    onRetryFailed={retryFailed}
                    onRecoverInterrupted={recoverInterrupted}
                    onRetranslatePage={(file) => void testSinglePage(file)}
                    onRemovePage={(id) => void removeFile(id)}
                    onReloadActiveVolume={() => {
                      if (activeProject && activeVolumeId) {
                        void loadPages(activeProject.id, activeVolumeId);
                      }
                    }}
                  />
                ) : (
                  <Library
                    highlight={libraryHighlight}
                    projects={projects}
                    isLoading={isLoadingProjects}
                    runningProjectId={runningProjectId}
                    runningState={!runningProjectId ? null : (foregroundLive ? taskState === "paused" : background[0]?.state === "paused") ? "paused" : "running"}
                    notice={importNotice}
                    onDismissNotice={() => setImportNotice(null)}
                    onOpenProject={(id) => void loadProjectHome(id)}
                    onAnalyzeImport={analyzeImport}
                    onCreateWork={(result, title) => handleDashboardImport(result, title)}
                    onAddVolumes={(projectId, source) => handleAddVolumeInputs(source, projectId)}
                    onCreateEmpty={async (title) => {
                      await handleCreateProject(title, "cbz");
                    }}
                    onRenameProject={(id, title) => void handleRenameProject(id, title)}
                    onDeleteProject={(id) => setPendingDelete(projects.find((p) => p.id === id) ?? null)}
                  />
                )}
              </div>
            </>
          )}
        </main>

        {activeTab !== "lab" && inspectorPanel}
      </div>

      {pendingDelete && (
        <ConfirmDialog
          title={l("删除「{title}」？", 'Delete "{title}"?', { title: pendingDelete.title })}
          body={l("会删除这部作品的 {n} 页原图和译图，删除后不能恢复。", "This permanently deletes all {n} original and translated pages of this work.", { n: pendingDelete.pageCount })}
          confirmLabel={l("删除", "Delete")}
          danger
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => {
            const id = pendingDelete.id;
            setPendingDelete(null);
            forgetWorkSpot(id);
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

      {queueOpen && (
        <QueuePanel
          queue={queue}
          onClose={() => setQueueOpen(false)}
          onOpenJob={openQueueJob}
          onPause={(job) => (isForeground(job) ? pause() : withBackend((ready) => commandJob(ready, job.id, "pause")))}
          onResume={(job) => (isForeground(job) ? void resume() : withBackend((ready) => commandJob(ready, job.id, "resume")))}
          onStop={(job) => (isForeground(job) ? cancel() : withBackend((ready) => commandJob(ready, job.id, "cancel")))}
          onRemove={removeFromQueue}
          onReorder={(jobIds) => withBackend(async (ready) => replaceQueue(await reorderQueue(ready, jobIds)))}
          onClear={() =>
            withBackend(async (ready) => {
              replaceQueue(await clearQueue(ready));
              // The open volume may have been waiting: show it as it is now.
              if (taskState === "queued" && activeProjectIdInTask) await loadPages(activeProjectIdInTask, activeVolumeIdInTask ?? undefined);
            })
          }
          onResumeQueue={continueQueue}
        />
      )}

      <TaskBar
        backend={backend}
        task={taskInfo}
        errorCount={errorCount}
        isLogOpen={isLogDrawerOpen}
        onToggleLog={toggleLogDock}
        onDismissErrors={dismissErrors}
        waiting={waitingCount}
        held={queue.held}
        queueOpen={queueOpen}
        onToggleQueue={() => setQueueOpen((open) => !open)}
      />
    </div>
  );
};

export const App: React.FC = () => {
  const [backend, setBackend] = useState<BackendState>(() => ({
    status: "checking",
    message: L("正在连接本地引擎…", "Connecting to local engine…"),
  }));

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

  const backendSessionKey = backend.status === "ready" ? `${backend.baseUrl}|${backend.nonce ?? ""}` : null;

  useEffect(() => {
    // The engine's SQLite store is the only project repository; legacy
    // IndexedDB data is not migrated. Re-import comics to use them.
    if (backend.status === "ready") configureEngineRepository(backend);
  }, [backend]);

  return (
    <SettingsProvider backendSessionKey={backendSessionKey} backend={backend.status === "ready" ? backend : null}>
      <AppContent backend={backend} setBackend={setBackend} />
    </SettingsProvider>
  );
};

export default App;
