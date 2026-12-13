const KEY = "manga_studio_recent_works";
const KEEP = 20;

/** Ids of works in the order they were last opened, newest first. */
export function loadRecentWorks(): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function save(ids: string[]): string[] {
  const next = ids.slice(0, KEEP);
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Not remembered; the list still works for this session.
  }
  return next;
}

export function touchRecentWork(ids: string[], id: string): string[] {
  return ids[0] === id ? ids : save([id, ...ids.filter((other) => other !== id)]);
}

export function removeRecentWork(ids: string[], id: string): string[] {
  return save(ids.filter((other) => other !== id));
}

export interface NavWorkSource {
  id: string;
  failedCount?: number;
}

/**
 * The works the side nav lists: the one being translated first, then the open
 * one and the most recently opened, at most `limit`. Works no longer in the
 * library are skipped.
 */
export function pickNavWorks<T extends NavWorkSource>(
  projects: T[],
  recentIds: string[],
  { runningId, openId, limit = 5 }: { runningId: string | null; openId: string | null; limit?: number },
): T[] {
  const byId = new Map(projects.map((project) => [project.id, project]));
  const order = [runningId, ...recentIds];
  if (openId && !order.includes(openId)) order.splice(1, 0, openId);
  const picked: T[] = [];
  for (const id of order) {
    const project = id ? byId.get(id) : undefined;
    if (project && !picked.includes(project)) picked.push(project);
    if (picked.length >= limit) break;
  }
  return picked;
}
