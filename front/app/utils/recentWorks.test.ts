import { beforeEach, describe, expect, it } from "vitest";
import { loadRecentWorks, pickNavWorks, placeNavWork, removeRecentWork, touchRecentWork } from "./recentWorks";

// Tests run in Node: a small in-memory localStorage.
const store = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    clear: () => store.clear(),
  },
});

const works = ["a", "b", "c", "d", "e", "f", "g"].map((id) => ({ id }));

describe("recent works", () => {
  beforeEach(() => localStorage.clear());

  it("moves an opened work to the front and remembers it", () => {
    let ids = touchRecentWork([], "a");
    ids = touchRecentWork(ids, "b");
    ids = touchRecentWork(ids, "a");
    expect(ids).toEqual(["a", "b"]);
    expect(loadRecentWorks()).toEqual(["a", "b"]);
    expect(removeRecentWork(ids, "a")).toEqual(["b"]);
  });

  it("brings in the running work at the top when it is not listed, at most five", () => {
    const picked = pickNavWorks(works, ["b", "c", "d", "e", "f", "g"], { runningId: "g", openId: null });
    expect(picked.map((w) => w.id)).toEqual(["g", "b", "c", "d", "e"]);
  });

  it("leaves a listed running or open work in its place", () => {
    const picked = pickNavWorks(works, ["b", "c", "d"], { runningId: "c", openId: "d" });
    expect(picked.map((w) => w.id)).toEqual(["b", "c", "d"]);
  });

  it("keeps the session order when a listed work is opened", () => {
    expect(placeNavWork(["a", "b", "c"], ["a", "b", "c"], "c")).toEqual(["a", "b", "c"]);
    expect(placeNavWork(["a", "b", "c"], ["a", "b", "c"], "x")).toEqual(["x", "a", "b", "c"]);
  });

  it("keeps the open work even when it was removed from the recent list", () => {
    const picked = pickNavWorks(works, ["b", "c", "d", "e", "f"], { runningId: null, openId: "a" });
    expect(picked.map((w) => w.id)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("skips works that are no longer in the library", () => {
    expect(pickNavWorks(works, ["x", "b"], { runningId: "y", openId: null }).map((w) => w.id)).toEqual(["b"]);
  });
});
