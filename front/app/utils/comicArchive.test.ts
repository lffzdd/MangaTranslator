import { describe, expect, it } from "vitest";
import { strToU8, unzipSync, zipSync } from "fflate";

import { buildArchive, importComicInputs, seriesKey, seriesName } from "./comicArchive";

function image(name: string, contents = name): File {
  return new File([contents], name, { type: "image/png" });
}

describe("comic archive import and export", () => {
  it("groups naturally sorted folder pages", async () => {
    const second = image("2.png");
    const tenth = image("10.png");
    Object.defineProperty(second, "webkitRelativePath", { value: "chapter/2.png" });
    Object.defineProperty(tenth, "webkitRelativePath", { value: "chapter/10.png" });

    const imported = await importComicInputs([tenth, second]);
    expect(imported.errors).toEqual([]);
    expect(imported.groups[0]?.kind).toBe("folder");
    expect(imported.files.map((page) => page.sourcePath)).toEqual(["chapter/2.png", "chapter/10.png"]);
  });

  it.each(["cbz", "zip"] as const)("imports %s pages in natural order", async (extension) => {
    const archive = zipSync({ "10.png": strToU8("ten"), "2.png": strToU8("two") });
    const imported = await importComicInputs([new File([archive], `chapter.${extension}`)]);
    expect(imported.errors).toEqual([]);
    expect(imported.files.map((page) => page.sourcePath)).toEqual(["2.png", "10.png"]);
  });

  it("follows EPUB spine order", async () => {
    const archive = zipSync({
      "META-INF/container.xml": strToU8('<rootfile full-path="OEBPS/content.opf"/>'),
      "OEBPS/content.opf": strToU8('<manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="b" href="b.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="b"/><itemref idref="a"/></spine>'),
      "OEBPS/a.xhtml": strToU8('<img src="images/a.png"/>'),
      "OEBPS/b.xhtml": strToU8('<img src="images/b.png"/>'),
      "OEBPS/images/a.png": strToU8("a"),
      "OEBPS/images/b.png": strToU8("b"),
    });
    const imported = await importComicInputs([new File([archive], "book.epub")]);
    expect(imported.errors).toEqual([]);
    expect(imported.files.map((page) => page.sourcePath)).toEqual(["OEBPS/images/b.png", "OEBPS/images/a.png"]);
  });

  it("imports fixed-layout SVG <image> EPUB pages and percent-encoded paths in spine order", async () => {
    const archive = zipSync({
      "META-INF/container.xml": strToU8('<rootfile full-path="OEBPS/content.opf"/>'),
      "OEBPS/content.opf": strToU8(
        '<manifest>'
        + '<item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>'
        + '<item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/>'
        + '<item id="p2" href="p2.xhtml" media-type="application/xhtml+xml"/>'
        + '</manifest>'
        + '<spine><itemref idref="cover"/><itemref idref="p1"/><itemref idref="p2"/></spine>',
      ),
      "OEBPS/cover.xhtml": strToU8('<img src="images/cover.png"/>'),
      "OEBPS/p1.xhtml": strToU8('<svg><image xlink:href="images/page%201.png"/></svg>'),
      "OEBPS/p2.xhtml": strToU8('<svg><image href="images/%E7%AC%AC2%E9%A1%B5.png"/></svg>'),
      "OEBPS/images/cover.png": strToU8("c"),
      "OEBPS/images/page 1.png": strToU8("1"),
      "OEBPS/images/第2页.png": strToU8("2"),
    });
    const imported = await importComicInputs([new File([archive], "fixed-layout.epub")]);
    expect(imported.errors).toEqual([]);
    expect(imported.files.map((page) => page.sourcePath)).toEqual([
      "OEBPS/images/cover.png",
      "OEBPS/images/page 1.png",
      "OEBPS/images/第2页.png",
    ]);
  });

  it.each(["cbz", "zip", "epub"] as const)("exports a readable %s archive", async (format) => {
    const output = await buildArchive(format, "Book", [
      { name: "2.png", blob: new Blob(["two"]), pageIndex: 1 },
      { name: "1.png", blob: new Blob(["one"]), pageIndex: 0 },
    ]);
    const entries = unzipSync(new Uint8Array(await output.blob.arrayBuffer()));
    expect(entries[format === "epub" ? "OEBPS/images/0001.png" : "images/0001.png"]).toBeDefined();
    expect(output.filename).toBe(`Book.${format}`);
  });
});

describe("series folders and names", () => {
  function inFolder(path: string): File {
    const file = image(path.split("/").pop() as string);
    Object.defineProperty(file, "webkitRelativePath", { value: path });
    return file;
  }

  it("makes one volume per image folder and remembers the series folder", async () => {
    const imported = await importComicInputs([
      inFolder("海边的灯塔/Vol.1/001.png"),
      inFolder("海边的灯塔/Vol.1/002.png"),
      inFolder("海边的灯塔/Vol.2/001.png"),
    ]);
    expect(imported.groups.map((group) => group.name)).toEqual(["Vol.1", "Vol.2"]);
    expect(imported.rootFolder).toBe("海边的灯塔");
  });

  it.each([
    ["海边的灯塔 第2卷", "海边的灯塔"],
    ["海边的灯塔 第１２卷 [汉化组]", "海边的灯塔"],
    ["Lighthouse Vol.3", "Lighthouse"],
    ["Lighthouse v03.cbz", "Lighthouse"],
    ["Lighthouse - 04", "Lighthouse"],
    ["魔王討伐したあと、目立ちたくないギルドマスター 4", "魔王討伐したあと、目立ちたくないギルドマスター"],
    ["番外篇", "番外篇"],
  ])("reads the series of %s", (name, series) => {
    expect(seriesName(name)).toBe(series);
  });

  it("matches series loosely", () => {
    expect(seriesKey("Lighthouse Vol.2")).toBe(seriesKey("lighthouse"));
    expect(seriesKey("海边的灯塔")).not.toBe(seriesKey("海边的灯"));
  });
});
