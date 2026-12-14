/**
 * Where each work was left: its volume and the page open in proofreading
 * (null: the progress grid). Opening a work returns there, also after a
 * restart. A page or volume that is gone falls back to the grid.
 */
export interface WorkSpot {
  volumeId: string | null;
  pageId: string | null;
}

const KEY = "manga_studio_work_spots";

function load(): Map<string, WorkSpot> {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) || "{}");
    return new Map(Object.entries(parsed && typeof parsed === "object" ? (parsed as Record<string, WorkSpot>) : {}));
  } catch {
    return new Map();
  }
}

const spots = typeof localStorage === "undefined" ? new Map<string, WorkSpot>() : load();

function save(): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(spots)));
  } catch {
    // Not kept; it still works for this session.
  }
}

export const recallWorkSpot = (projectId: string): WorkSpot | undefined => spots.get(projectId);

export function rememberWorkSpot(projectId: string, spot: WorkSpot): void {
  const current = spots.get(projectId);
  if (current && current.volumeId === spot.volumeId && current.pageId === spot.pageId) return;
  spots.set(projectId, spot);
  save();
}

export function forgetWorkSpot(projectId: string): void {
  if (spots.delete(projectId)) save();
}
