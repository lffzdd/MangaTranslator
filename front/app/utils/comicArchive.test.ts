import { describe, expect, it } from "vitest";
import { strToU8, unzipSync, zipSync } from "fflate";

import { buildArchive, importComicInputs } from "./comicArchive";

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
