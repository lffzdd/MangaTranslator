import type { QueuedFile, FileStatus } from "@/types";

/**
 * Calculates a new selection set when Shift+Click is performed on an item in an ordered list.
 */
export function computeShiftRangeSelection(
  orderedIds: string[],
  lastSelectedId: string | null,
  currentId: string,
  currentSelection: Set<string>
): Set<string> {
  const currentIndex = orderedIds.indexOf(currentId);
  const lastIndex = lastSelectedId ? orderedIds.indexOf(lastSelectedId) : -1;

  if (currentIndex === -1) return new Set(currentSelection);
  if (lastIndex === -1) {
    const next = new Set(currentSelection);
    next.add(currentId);
    return next;
  }

  const start = Math.min(lastIndex, currentIndex);
  const end = Math.max(lastIndex, currentIndex);
  const next = new Set(currentSelection);
  for (let i = start; i <= end; i++) {
    next.add(orderedIds[i]);
  }
  return next;
}

/**
 * Inverts the selection relative to a given set of IDs.
 */
export function invertSelection(
  orderedIds: string[],
  currentSelection: Set<string>
): Set<string> {
  const next = new Set(currentSelection);
  for (const id of orderedIds) {
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
  }
  return next;
}

/**
 * Resolves which files should be sent for translation given the current selection and status map.
 * - If selectedIds is non-empty, returns strictly the selected files.
 * - Otherwise, returns all uncompleted files, or all files if all are finished.
 */
export function resolveTargetFiles(
  files: QueuedFile[],
  selectedIds: Set<string>,
  fileStatuses: Map<string, FileStatus>
): QueuedFile[] {
  if (selectedIds.size > 0) {
    return files.filter((f) => selectedIds.has(f.id));
  }

  const uncompleted = files.filter(
    (f) => fileStatuses.get(f.id)?.status !== "finished"
  );
  return uncompleted.length > 0 ? uncompleted : files;
}
