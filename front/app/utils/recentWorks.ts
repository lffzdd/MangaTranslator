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
 * The works the side nav lists, in ``order``, at most ``limit``. The one being
 * translated and the open one are always listed: when ``order`` would leave
 * them out they come in at the top. Works no longer in the library are skipped.
 */
export function pickNavWorks<T extends NavWorkSource>(
  projects: T[],
  order: string[],
  { runningId, openId, limit = 5 }: { runningId: string | null; openId: string | null; limit?: number },
): T[] {
  const byId = new Map(projects.map((project) => [project.id, project]));
  const listed = [...new Set(order)].filter((id) => byId.has(id)).slice(0, limit);
  for (const id of [openId, runningId]) {
    if (!id || !byId.has(id) || listed.includes(id)) continue;
    listed.unshift(id);
    if (listed.length > limit) listed.pop();
  }
  return listed.map((id) => byId.get(id)!);
}

/**
 * The side nav's order for this session: a work already listed keeps its
 * place when opened; only one not listed comes in at the top. (The order
 * saved for the next launch is still by last opened.)
 */
export function placeNavWork(order: string[], listed: string[], id: string): string[] {
  return listed.includes(id) ? order : [id, ...order.filter((other) => other !== id)];
}
