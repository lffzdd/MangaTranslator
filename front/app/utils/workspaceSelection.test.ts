import { describe, expect, it } from "vitest";
import {
  computeShiftRangeSelection,
  invertSelection,
  resolveTargetFiles,
} from "./workspaceSelection";
import type { QueuedFile, FileStatus } from "@/types";

function mockFile(id: string, name: string): QueuedFile {
  return {
    id,
    file: new File([], name),
    sourcePath: `/${name}`,
    groupId: "default",
    pageIndex: 0,
  };
}

describe("workspaceSelection utils", () => {
  it("computes shift range selection correctly", () => {
    const orderedIds = ["p1", "p2", "p3", "p4", "p5"];
    const initial = new Set(["p1"]);

    // Shift-click on p4 from p2
    const range = computeShiftRangeSelection(orderedIds, "p2", "p4", initial);
    expect(Array.from(range)).toEqual(["p1", "p2", "p3", "p4"]);

    // Shift-click with non-existing lastId should just add current
    const single = computeShiftRangeSelection(orderedIds, null, "p3", initial);
    expect(Array.from(single)).toEqual(["p1", "p3"]);
  });

  it("inverts selection within visible range", () => {
    const orderedIds = ["p1", "p2", "p3", "p4"];
    const current = new Set(["p1", "p3"]);

    const inverted = invertSelection(orderedIds, current);
    expect(inverted.has("p1")).toBe(false);
    expect(inverted.has("p2")).toBe(true);
    expect(inverted.has("p3")).toBe(false);
    expect(inverted.has("p4")).toBe(true);
  });

  it("resolves target files based on selection state", () => {
    const files = [
      mockFile("p1", "01.png"),
      mockFile("p2", "02.png"),
      mockFile("p3", "03.png"),
    ];
    const statuses = new Map<string, FileStatus>([
      ["p1", { status: "finished", progress: "100%", queuePos: null, result: new Blob(), error: null }],
      ["p2", { status: "pending", progress: null, queuePos: null, result: null, error: null }],
      ["p3", { status: "error", progress: null, queuePos: null, result: null, error: "timeout" }],
    ]);

    // 1. When items are selected, strictly translate selected items
    const selectedIds = new Set(["p1", "p3"]);
    const targetWithSelection = resolveTargetFiles(files, selectedIds, statuses);
    expect(targetWithSelection.map((f) => f.id)).toEqual(["p1", "p3"]);

    // 2. When selection is empty, defaults to uncompleted items (p2, p3)
    const targetWithoutSelection = resolveTargetFiles(files, new Set(), statuses);
    expect(targetWithoutSelection.map((f) => f.id)).toEqual(["p2", "p3"]);

    // 3. When all items are finished and selection is empty, falls back to all
    statuses.set("p2", { status: "finished", progress: "100%", queuePos: null, result: new Blob(), error: null });
    statuses.set("p3", { status: "finished", progress: "100%", queuePos: null, result: new Blob(), error: null });
    const targetAllFinished = resolveTargetFiles(files, new Set(), statuses);
    expect(targetAllFinished.map((f) => f.id)).toEqual(["p1", "p2", "p3"]);
  });
});
