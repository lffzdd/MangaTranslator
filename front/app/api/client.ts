import type { BackendState } from "@/utils/backend";
import type { ComicProject, ComicProjectPage, ProjectVolume, CredentialHandle } from "@/types";
import type { components } from "./schema";
import { getBlobUrl } from "@/utils/blobUrlCache";
import { L } from "@/i18n";

export type ReadyBackend = Extract<BackendState, { status: "ready" }>;

export type JobState =
  | "queued"
  | "running"
  | "pausing"
  | "paused"
  | "canceling"
  | "canceled"
  | "completed"
  | "failed"
  | "interrupted";

export type JobKind = "batch" | "retry" | "single";
export type TranslationUsage = components["schemas"]["TranslationUsageResponse"];
export type JobSummary = components["schemas"]["JobSummaryResponse"];
export type JobDetailPage = components["schemas"]["JobDetailPageResponse"];
export type JobDetail = components["schemas"]["JobDetailResponse"];
export type JobRunItem = components["schemas"]["JobRunItemResponse"];
export type RunList = components["schemas"]["RunListResponse"];
export type ProviderUsageBucket = components["schemas"]["ProviderUsageBucketResponse"];
export type ModelUsageBucket = components["schemas"]["ModelUsageBucketResponse"];
export type RunStats = components["schemas"]["RunStatsResponse"];

export type QueueJob = components["schemas"]["QueueJobResponse"];
export type TranslationQueue = components["schemas"]["QueueResponse"];

export interface JobEvent {
  seq: number;
  jobId: string;
  pageId: string | null;
  phase: string;
  progress: number | null;
  error: string | null;
  /** When the engine recorded the event, ms since the epoch; kept when events are replayed. */
  at?: number;
  durationMs?: number | null;
  phaseBreakdown?: Record<string, number> | null;
  queueBreakdown?: Record<string, number> | null;
  residencyBreakdown?: Record<string, number> | null;
  usage?: TranslationUsage | null;
  lastTranslator?: string | null;
  lastModel?: string | null;
  summary?: JobSummary | null;
}

export interface TranslationJob {
  id: string;
  projectId: string | null;
  projectTitle?: string | null;
  volumeId?: string | null;
  kind?: JobKind;
  state: JobState;
  createdAt?: number;
  updatedAt?: number;
  finishedAt?: number | null;
  activeDurationMs?: number | null;
  summary?: JobSummary | null;
  pages: Array<{
    pageId: string;
    position: number;
    state: string;
    error: string | null;
    durationMs?: number | null;
    usage?: TranslationUsage | null;
  }>;
}

/**
 * Same wire contract as the generated schema, except the credential field is
 * branded: only an engine-minted handle may be sent, never a keychain profile
 * id. Passing the wrong identifier is now a compile error rather than a job
 * that fails with "credential handle is unknown".
 */
export type TranslationJobInput = Omit<components["schemas"]["JobRequest"], "credentialHandle"> & {
  credentialHandle?: CredentialHandle | null;
};

function headers(backend: ReadyBackend, json = false): HeadersInit {
  return {
    ...(backend.nonce ? { "X-Manga-Translator-Nonce": backend.nonce } : {}),
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

class HttpStatusError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpStatusError";
    this.status = status;
  }
}

async function checked(response: Response): Promise<Response> {
  if (response.ok) return response;
  const payload = await response.json().catch(() => null) as { detail?: unknown } | null;
  throw new HttpStatusError(response.status, typeof payload?.detail === "string" ? payload.detail : `HTTP ${response.status}`);
}

export async function createTranslationJob(
  backend: ReadyBackend,
  input: TranslationJobInput,
): Promise<TranslationJob> {
  const response = await checked(await fetch(`${backend.baseUrl}/v1/jobs`, {
    method: "POST",
    headers: headers(backend, true),
    body: JSON.stringify(input),
  }));
  return response.json();
}

export async function listProjectJobs(
  backend: ReadyBackend,
  projectId: string,
  activeOnly = false,
): Promise<TranslationJob[]> {
  const query = activeOnly ? "?active=true" : "";
  const response = await checked(await fetch(`${backend.baseUrl}/v1/projects/${encodeURIComponent(projectId)}/jobs${query}`, {
    headers: headers(backend),
  }));
  const payload = (await response.json()) as { jobs?: TranslationJob[] };
  return payload.jobs || [];
}

/** Every unfinished job of the library, in the order they run. */
export async function fetchQueue(backend: ReadyBackend): Promise<TranslationQueue> {
  return (await checked(await fetch(`${backend.baseUrl}/v1/queue`, { headers: headers(backend) }))).json();
}

async function changeQueue(backend: ReadyBackend, method: string, path: string, body?: unknown): Promise<TranslationQueue> {
  const response = await fetch(`${backend.baseUrl}/v1/queue/${path}`, {
    method,
    headers: headers(backend, body !== undefined),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (await checked(response)).json();
}

export const reorderQueue = (backend: ReadyBackend, jobIds: string[]) => changeQueue(backend, "PUT", "order", { jobIds });
export const clearQueue = (backend: ReadyBackend) => changeQueue(backend, "POST", "clear");
/** Go on with the queue left by an earlier session; handles are by translator. */
export const resumeQueue = (backend: ReadyBackend, credentialHandles: Record<string, CredentialHandle>) =>
  changeQueue(backend, "POST", "resume", { credentialHandles });

export async function commandJob(
  backend: ReadyBackend,
  jobId: string,
  command: "pause" | "resume" | "cancel" | "retry-failed",
  credentialHandle?: string,
): Promise<TranslationJob> {
  const response = await checked(await fetch(`${backend.baseUrl}/v1/jobs/${jobId}/${command}`, {
    method: "POST",
    headers: headers(backend, Boolean(credentialHandle)),
    body: credentialHandle ? JSON.stringify({ credentialHandle }) : undefined,
  }));
  return response.json();
}

export async function fetchPageBlob(
  backend: ReadyBackend,
  pageId: string,
  variant: "original" | "result",
): Promise<Blob> {
  const response = await checked(await fetch(`${backend.baseUrl}/v1/pages/${encodeURIComponent(pageId)}/${variant}`, {
    headers: headers(backend),
    cache: "no-store",
  }));
  return response.blob();
}

export async function fetchPageThumbnail(
  backend: ReadyBackend,
  pageId: string,
  variant: "original" | "result",
): Promise<Blob> {
  const response = await checked(await fetch(
    `${backend.baseUrl}/v1/pages/${encodeURIComponent(pageId)}/thumbnail/${variant}`,
    {
      headers: headers(backend),
      cache: "no-store",
    },
  ));
  return response.blob();
}

export async function cloneLabPages(backend: ReadyBackend, pageIds: string[]): Promise<string[]> {
  const response = await checked(await fetch(`${backend.baseUrl}/v1/lab/clone-pages`, {
    method: "POST",
    headers: headers(backend, true),
    body: JSON.stringify({ pageIds }),
  }));
  const payload = (await response.json()) as { pages: Array<{ id: string }> };
  return payload.pages.map((page) => page.id);
}

export async function streamJobEvents(
  backend: ReadyBackend,
  jobId: string,
  onEvent: (event: JobEvent) => void | Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  let lastEventId = 0;
  let attempts = 0;
  const maxAttempts = 6;
  while (!signal.aborted) {
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      const response = await checked(await fetch(`${backend.baseUrl}/v1/jobs/${jobId}/events`, {
        headers: { ...headers(backend), ...(lastEventId ? { "Last-Event-ID": String(lastEventId) } : {}) },
        signal,
      }));
      if (!response.body) throw new Error(L("任务事件流不可读", "Job event stream is unreadable"));
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
        const records = buffer.split("\n\n");
        buffer = records.pop() || "";
        for (const record of records) {
          const data = record.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
          if (!data) continue;
          const event = JSON.parse(data) as JobEvent;
          if (event.phase === "heartbeat") continue;
          if (event.seq <= lastEventId) continue;
          lastEventId = event.seq;
          attempts = 0;
          await onEvent(event);
          if (["completed", "failed", "canceled", "interrupted"].includes(event.phase) && event.pageId === null) return;
        }
        if (done) break;
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof HttpStatusError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
        throw error;
      }
      if (attempts >= maxAttempts) {
        throw error instanceof Error ? error : new Error(L("任务事件流多次断开", "Job event stream disconnected repeatedly"));
      }
    } finally {
      if (reader) {
        try {
          reader.releaseLock();
        } catch {}
      }
    }
    if (signal.aborted) return;
    attempts += 1;
    if (attempts > maxAttempts) throw new Error(L("任务事件流多次断开", "Job event stream disconnected repeatedly"));
    const backoffMs = Math.min(4000, 250 * 2 ** (attempts - 1));
    await new Promise((resolve) => globalThis.setTimeout(resolve, backoffMs));
  }
}

export async function uploadPage(
  backend: ReadyBackend,
  metadata: Record<string, unknown>,
  original: Blob,
  result?: Blob | null,
): Promise<void> {
  const form = new FormData();
  form.append("metadata", JSON.stringify(metadata));
  form.append("original", original, String(metadata.name || "page.png"));
  if (result) form.append("result", result, `${metadata.id}.png`);
  await checked(await fetch(`${backend.baseUrl}/v1/pages`, { method: "POST", headers: headers(backend), body: form }));
}

export async function listProjects(backend: ReadyBackend): Promise<ComicProject[]> {
  const response = await checked(await fetch(`${backend.baseUrl}/v1/projects`, { headers: headers(backend) }));
  return ((await response.json()) as { projects: ComicProject[] }).projects;
}

export async function getProject(backend: ReadyBackend, id: string): Promise<ComicProject | null> {
  const response = await fetch(`${backend.baseUrl}/v1/projects/${encodeURIComponent(id)}`, { headers: headers(backend) });
  if (response.status === 404) return null;
  return (await checked(response)).json();
}

export async function putProject(backend: ReadyBackend, project: ComicProject): Promise<void> {
  await checked(await fetch(`${backend.baseUrl}/v1/projects/${encodeURIComponent(project.id)}`, {
    method: "PUT", headers: headers(backend, true), body: JSON.stringify(project),
  }));
}

export async function removeProject(backend: ReadyBackend, id: string): Promise<void> {
  await checked(await fetch(`${backend.baseUrl}/v1/projects/${encodeURIComponent(id)}`, { method: "DELETE", headers: headers(backend) }));
}

export async function listVolumes(backend: ReadyBackend, projectId: string): Promise<ProjectVolume[]> {
  const response = await checked(await fetch(`${backend.baseUrl}/v1/projects/${encodeURIComponent(projectId)}/volumes`, { headers: headers(backend) }));
  return ((await response.json()) as { volumes: ProjectVolume[] }).volumes;
}

export async function putVolume(backend: ReadyBackend, volume: ProjectVolume): Promise<void> {
  await checked(await fetch(`${backend.baseUrl}/v1/projects/${encodeURIComponent(volume.projectId)}/volumes`, {
    method: "POST", headers: headers(backend, true), body: JSON.stringify(volume),
  }));
}

export async function removeVolume(backend: ReadyBackend, id: string): Promise<void> {
  await checked(await fetch(`${backend.baseUrl}/v1/volumes/${encodeURIComponent(id)}`, { method: "DELETE", headers: headers(backend) }));
}

interface StoredPage extends Omit<ComicProjectPage, "originalBlob" | "resultBlob"> {
  resultPath?: string | null;
}

const THUMBNAIL_FETCH_CONCURRENCY = 6;

export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        results[index] = await mapper(items[index], index);
      }
    }),
  );
  return results;
}

export async function listProjectPages(
  backend: ReadyBackend,
  projectId: string,
  volumeId?: string,
  options?: { includeThumbnails?: boolean },
): Promise<ComicProjectPage[]> {
  const includeThumbnails = options?.includeThumbnails ?? true;
  const url = new URL(`${backend.baseUrl}/v1/projects/${encodeURIComponent(projectId)}/pages`);
  if (volumeId) url.searchParams.set("volumeId", volumeId);
  if (!includeThumbnails) url.searchParams.set("warmThumbnails", "false");
  const response = await checked(await fetch(url, { headers: headers(backend) }));
  const pages = ((await response.json()) as { pages: StoredPage[] }).pages;
  if (!includeThumbnails) {
    return pages.map((page) => ({
      ...page,
      originalThumbnail: null,
      resultThumbnail: null,
      originalThumbnailUrl: null,
      resultThumbnailUrl: null,
    }));
  }
  return mapWithConcurrency(pages, THUMBNAIL_FETCH_CONCURRENCY, async (page) => {
    const [originalThumbnail, resultThumbnail] = await Promise.all([
      fetchPageThumbnail(backend, page.id, "original").catch(() => null),
      page.resultPath ? fetchPageThumbnail(backend, page.id, "result").catch(() => null) : Promise.resolve(null),
    ]);
    return {
      ...page,
      originalThumbnail,
      resultThumbnail,
      originalThumbnailUrl: originalThumbnail ? getBlobUrl(originalThumbnail) : null,
      resultThumbnailUrl: resultThumbnail ? getBlobUrl(resultThumbnail) : null,
    };
  });
}

export async function removePage(backend: ReadyBackend, id: string): Promise<void> {
  await checked(await fetch(`${backend.baseUrl}/v1/pages/${encodeURIComponent(id)}`, { method: "DELETE", headers: headers(backend) }));
}

export async function patchPage(
  backend: ReadyBackend,
  id: string,
  fields: Record<string, unknown>,
  result?: Blob | null,
): Promise<void> {
  const form = new FormData();
  form.append("metadata", JSON.stringify(fields));
  if (result) form.append("result", result, `${id}.png`);
  await checked(await fetch(`${backend.baseUrl}/v1/pages/${encodeURIComponent(id)}`, {
    method: "PATCH", headers: headers(backend), body: form,
  }));
}

export type PageRegions = components["schemas"]["PageRegionsResponse"];
export type TextRegion = components["schemas"]["TextRegionResponse"];
export type RegionPatch = components["schemas"]["RegionPatchPayload"];
export type PageRenderResult = components["schemas"]["PageRenderResponse"];
export type TranslatorRuntimeStatus = components["schemas"]["TranslatorRuntimeStatusResponse"];
export type TranslatorQuota = components["schemas"]["TranslatorQuotaResponse"];
export type QuotaGroup = components["schemas"]["QuotaGroupResponse"];
export type QuotaBucket = components["schemas"]["QuotaBucketResponse"];
export type JobQuotaSummary = components["schemas"]["JobQuotaSummaryResponse"];
export type QuotaWindowDelta = components["schemas"]["QuotaWindowDeltaResponse"];

export async function fetchTranslatorRuntimeStatus(
  backend: ReadyBackend,
  provider: string,
  refresh = false,
): Promise<TranslatorRuntimeStatus> {
  const query = refresh ? "?refresh=true" : "";
  const response = await checked(
    await fetch(`${backend.baseUrl}/v1/translators/${encodeURIComponent(provider)}/runtime-status${query}`, {
      headers: headers(backend),
      cache: "no-store",
    }),
  );
  return response.json();
}

export async function fetchTranslatorQuota(
  backend: ReadyBackend,
  provider = "antigravity",
  refresh = false,
): Promise<TranslatorQuota> {
  const query = refresh ? "?refresh=true" : "";
  const response = await checked(
    await fetch(`${backend.baseUrl}/v1/translators/${encodeURIComponent(provider)}/quota${query}`, {
      headers: headers(backend),
      cache: "no-store",
    }),
  );
  return response.json();
}

/** Intermediate files of a translated page (see the engine's steps route); null when not kept. */
export type PageStep = "prepared" | "mask" | "base" | "db" | "candidates" | "fragments" | "crf" | "textmap";

export async function fetchPageStep(backend: ReadyBackend, pageId: string, step: PageStep): Promise<Blob | null> {
  const response = await fetch(`${backend.baseUrl}/v1/pages/${encodeURIComponent(pageId)}/steps/${step}`, {
    headers: headers(backend),
    cache: "no-store",
  });
  if (response.status === 404) return null;
  return (await checked(response)).blob();
}

/** Editable text regions of a translated page; null when the page has none yet. */
export async function getPageRegions(backend: ReadyBackend, pageId: string): Promise<PageRegions | null> {
  const response = await fetch(`${backend.baseUrl}/v1/pages/${encodeURIComponent(pageId)}/regions`, { headers: headers(backend) });
  if (response.status === 404) return null;
  return (await checked(response)).json();
}

export async function patchPageRegion(
  backend: ReadyBackend,
  pageId: string,
  regionId: string,
  patch: RegionPatch,
): Promise<PageRegions> {
  const response = await checked(await fetch(
    `${backend.baseUrl}/v1/pages/${encodeURIComponent(pageId)}/regions/${encodeURIComponent(regionId)}`,
    { method: "PATCH", headers: headers(backend, true), body: JSON.stringify(patch) },
  ));
  return response.json();
}

export async function fetchJobDetail(
  backend: ReadyBackend,
  jobId: string,
): Promise<JobDetail> {
  const response = await checked(
    await fetch(`${backend.baseUrl}/v1/jobs/${encodeURIComponent(jobId)}/detail`, {
      headers: headers(backend),
      cache: "no-store",
    }),
  );
  return response.json();
}

export async function listRuns(
  backend: ReadyBackend,
  params?: {
    projectId?: string;
    kind?: JobKind;
    sinceMs?: number;
    days?: number;
    limit?: number;
    offset?: number;
  },
): Promise<RunList> {
  const url = new URL(`${backend.baseUrl}/v1/runs`);
  if (params?.projectId) url.searchParams.set("projectId", params.projectId);
  if (params?.kind) url.searchParams.set("kind", params.kind);
  if (params?.sinceMs !== undefined) url.searchParams.set("sinceMs", String(params.sinceMs));
  if (params?.days !== undefined && params.days > 0) url.searchParams.set("days", String(params.days));
  if (params?.limit !== undefined) url.searchParams.set("limit", String(params.limit));
  if (params?.offset !== undefined) url.searchParams.set("offset", String(params.offset));
  const response = await checked(
    await fetch(url, {
      headers: headers(backend),
      cache: "no-store",
    }),
  );
  return response.json();
}

export async function fetchRunStats(
  backend: ReadyBackend,
  params?: {
    projectId?: string;
    sinceMs?: number;
    days?: number;
  },
): Promise<RunStats> {
  const url = new URL(`${backend.baseUrl}/v1/runs/stats`);
  if (params?.projectId) url.searchParams.set("projectId", params.projectId);
  if (params?.sinceMs !== undefined) url.searchParams.set("sinceMs", String(params.sinceMs));
  if (params?.days !== undefined && params.days > 0) url.searchParams.set("days", String(params.days));
  const response = await checked(
    await fetch(url, {
      headers: headers(backend),
      cache: "no-store",
    }),
  );
  return response.json();
}

/** Re-render only this page from its saved regions; replaces the page's result image. */
export async function renderPage(backend: ReadyBackend, pageId: string): Promise<PageRenderResult> {
  const response = await checked(await fetch(`${backend.baseUrl}/v1/pages/${encodeURIComponent(pageId)}/render`, {
    method: "POST",
    headers: headers(backend),
  }));
  return response.json();
}
