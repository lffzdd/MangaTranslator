import { describe, expect, it } from "vitest";

import { parseVolumeNumber, volumeLabel } from "./volumeLabel";

describe("parseVolumeNumber", () => {
  it("reads full-width numbers before a release suffix", () => {
    expect(parseVolumeNumber("魔王討伐したあと、目立ちたくないのでギルドマスターになった６ - Raw")).toBe(6);
  });

  it("reads explicit volume markers", () => {
    expect(parseVolumeNumber("进击的巨人 第12卷")).toBe(12);
    expect(parseVolumeNumber("One Piece Vol.03 [x264]")).toBe(3);
    expect(parseVolumeNumber("Berserk v07")).toBe(7);
    expect(parseVolumeNumber("ブルーロック 5巻")).toBe(5);
  });

  it("ignores codec tags and years", () => {
    expect(parseVolumeNumber("Title (2024) x264")).toBeNull();
  });

  it("returns null when the name has no number", () => {
    expect(parseVolumeNumber("番外篇")).toBeNull();
  });
});

describe("volumeLabel", () => {
  it("falls back to position when the name has no number", () => {
    expect(volumeLabel("番外篇", 2)).toBe("第 3 本");
    expect(volumeLabel("Title 6 - R", 2)).toBe("第 6 卷");
  });
});
