import { test, expect, type Page } from "@playwright/test";
import { zipSync } from "fflate";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";

async function connectDesktop(page: Page, engine = { path: "/engine", handle: process.env.GUI_HANDLE! }) {
  await page.addInitScript(({ nonce, handle, path }) => {
    const profile = { id: "fixture", provider: "deepseek", label: "GUI", createdAt: 1 };
    if (!localStorage.getItem("manga-translator-settings")) {
      localStorage.setItem("manga-translator-settings", JSON.stringify({
        translator: profile.provider, activeKeyProfileId: profile.id,
      }));
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        async invoke(command: string) {
          switch (command) {
            case "backend_info": return { baseUrl: location.origin + path, nonce };
            case "list_key_profiles": return [profile];
            case "activate_key_profile": return handle;
            case "fetch_provider_models": return ["fixture-model"];
            default: throw new Error("Unexpected desktop command: " + command);
          }
        },
      },
    });
  }, { nonce: process.env.GUI_NONCE!, ...engine });
}

async function checkImage(page: Page, name: string, rgb: number[]) {
  const image = page.getByRole("img", { name, exact: true });
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => {
    if (!img.naturalWidth) return null;
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    return Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3));
  })).toEqual(rgb);
}

test("import a CBZ, translate, compare and export both pages", async ({ page }) => {
  const dir = process.env.GUI_DIR!;
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await connectDesktop(page);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await test.step("Recover from an archive with no images", async () => {
    await page.goto("/");
    await button("跳过引导").click();
    const invalid = page.waitForEvent("filechooser");
    await button("导入作品").click();
    await (await invalid).setFiles({
      name: "empty.cbz",
      mimeType: "application/zip",
      buffer: Buffer.from(zipSync({ "notes.txt": new Uint8Array() })),
    });
    await expect(page.getByText(/压缩包内没有可翻译的图片/)).toBeVisible();
    await button("关闭提示").click();
    await expect(page.getByText("还没有作品")).toBeVisible();
  });

  await test.step("Import two pages and translate the volume", async () => {
    const choosing = page.waitForEvent("filechooser");
    await button("导入作品").click();
    await (await choosing).setFiles(path.join(dir, "测试 漫画.cbz"));
    await expect(button("开始翻译 2 页")).toBeEnabled();
    await expect(button("导出")).toBeDisabled();
    await button("开始翻译 2 页").click();
    await expect(button("全部重翻")).toBeVisible();
  });

  await test.step("Compare original and translated pixels and turn the page", async () => {
    await button("校对").click();
    await checkImage(page, "第 1 页译后", [75, 225, 240]);
    await button("原图").click();
    await checkImage(page, "第 1 页原图", [180, 30, 15]);
    await button("译后").click();
    await button("下一页").click();
    await checkImage(page, "第 2 页译后", [215, 155, 55]);
    await expect(button("下一页")).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(button("校对")).toHaveAttribute("aria-pressed", "false");
  });

  await test.step("Download a two-page CBZ", async () => {
    await button("导出").click();
    await page.getByRole("button", { name: /CBZ 漫画阅读器/ }).click();
    const download = page.waitForEvent("download");
    await button("导出 1 个 CBZ 文件 · 共 2 页").click();
    const archive = await download;
    expect(archive.suggestedFilename()).toMatch(/\.cbz$/i);
    await archive.saveAs(path.join(dir, "export.cbz"));
  });

  await test.step("Find and reopen the saved work after reload", async () => {
    await page.reload();
    const work = button("打开 测试 漫画");
    await expect(work).toBeVisible();
    const search = page.getByRole("textbox", { name: "搜索作品" });
    await search.fill("不存在");
    await expect(page.getByText("没有找到「不存在」")).toBeVisible();
    await search.fill("漫画");
    await work.click();
    await expect(button("全部重翻")).toBeVisible();
  });

  expect(errors).toEqual([]);
});

test("open other volumes while one is translated, and queue them", async ({ page }) => {
  const dir = process.env.GUI_DIR!;
  const hold = path.join(dir, "hold");
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await connectDesktop(page);
  const button = (name: string | RegExp) => page.getByRole("button", { name, exact: true });
  const volume = (n: number) => page.getByLabel("卷", { exact: true }).getByRole("button", { name: new RegExp(`^第 ${n} 卷`) });
  const png = await (async () => {
    await page.goto("/");
    const base64 = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 64;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "rgb(10, 20, 30)";
      ctx.fillRect(0, 0, 64, 64);
      return canvas.toDataURL("image/png").split(",")[1];
    });
    return new Uint8Array(Buffer.from(base64, "base64"));
  })();
  const cbz = (n: number) => ({
    name: `排队 第${n}卷.cbz`,
    mimeType: "application/zip",
    buffer: Buffer.from(zipSync({ "01.png": png, "02.png": png })),
  });

  await test.step("Import a work of four volumes", async () => {
    const choosing = page.waitForEvent("filechooser");
    await button("导入作品").click();
    await (await choosing).setFiles(cbz(1));
    await expect(button("开始翻译 2 页")).toBeEnabled();
    const adding = page.waitForEvent("filechooser");
    await button("＋ 添加卷").click();
    await page.getByRole("menuitem", { name: "选择 EPUB、CBZ 或图片…" }).click();
    await (await adding).setFiles([cbz(2), cbz(3), cbz(4)]);
    await expect(volume(4)).toBeVisible();
  });

  writeFileSync(hold, "");
  try {
    await test.step("Translate every volume, one after another", async () => {
      await volume(1).click();
      await button("翻译全部未完成的 4 卷").click();
      await expect(volume(1)).toContainText("翻译中");
      await expect(volume(2)).toContainText("排队中，第 1 个");
      await expect(volume(4)).toContainText("排队中，第 3 个");
      await expect(button("＋ 添加卷")).toBeDisabled();
    });

    await test.step("Open another volume, take it out of the queue and put it back", async () => {
      await volume(2).click();
      await expect(volume(2)).toHaveAttribute("aria-current", "true");
      await expect(volume(1)).toContainText("翻译中");
      await expect(page.getByText("上次中断")).toHaveCount(0);
      await button("把第 2 卷移出队列").click();
      await expect(volume(2)).not.toContainText("排队中");
      // Nothing offers to queue it again except the volume itself.
      await expect(page.getByRole("button", { name: /翻译全部|排队翻译 \d+ 卷/ })).toHaveCount(0);
      await button("排队翻译 2 页").click();
      await expect(volume(2)).toContainText("排队中，第 3 个");
      await expect(button("移出队列").first()).toBeVisible();
    });

    await test.step("See and change the queue from the task bar", async () => {
      await page.getByRole("button", { name: /还有 3 卷排队/ }).click();
      const panel = page.getByRole("dialog", { name: "翻译队列" });
      const waiting = panel.getByRole("listitem");
      await expect(waiting).toHaveText([/第 3 卷/, /第 4 卷/, /第 2 卷/]);
      await panel.getByRole("button", { name: "调整「排队 · 第 2 卷」的顺序" }).press("ArrowUp");
      await expect(waiting).toHaveText([/第 3 卷/, /第 2 卷/, /第 4 卷/]);
      const from = (await panel.getByRole("button", { name: "调整「排队 · 第 4 卷」的顺序" }).boundingBox())!;
      const to = (await waiting.first().boundingBox())!;
      await page.mouse.move(from.x + 5, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(from.x + 5, to.y + to.height / 2, { steps: 5 });
      await page.mouse.up();
      await expect(waiting).toHaveText([/第 4 卷/, /第 3 卷/, /第 2 卷/]);
      await expect(volume(4)).toContainText("排队中，第 1 个");
      await panel.getByRole("button", { name: "把「排队 · 第 3 卷」移出队列" }).click();
      await expect(waiting).toHaveText([/第 4 卷/, /第 2 卷/]);
      await panel.getByRole("button", { name: "暂停", exact: true }).click();
      await expect(panel.getByRole("button", { name: "继续", exact: true })).toBeVisible();
      await panel.getByRole("button", { name: "继续", exact: true }).click();
      await panel.getByRole("button", { name: "排队 · 第 1 卷" }).click();
      await expect(panel).toHaveCount(0);
      await expect(volume(1)).toHaveAttribute("aria-current", "true");
      await expect(button("暂停")).toBeVisible();
    });
  } finally {
    rmSync(hold, { force: true });
  }

  await test.step("The queue runs to its end by itself", async () => {
    await expect(button("全部重翻")).toBeVisible();
    for (const n of [1, 2, 4]) await expect(volume(n)).toContainText("全部完成");
    await expect(volume(3)).not.toContainText("全部完成");
    await expect(page.getByText("没能更新翻译队列")).toHaveCount(0);
    await expect(button("＋ 添加卷")).toBeEnabled();
  });

  expect(errors).toEqual([]);
});

test("go on with the queue of an earlier session", async ({ page }) => {
  await connectDesktop(page, { path: "/engine-reopened", handle: process.env.GUI_REOPENED_HANDLE! });
  await page.goto("/");
  await page.getByRole("button", { name: /上次的队列还有 2 卷，已暂停/ }).click();
  const panel = page.getByRole("dialog", { name: "翻译队列" });
  await expect(panel.getByRole("listitem")).toHaveText([/上次的书 · 第 1 卷/, /上次的书 · 第 2 卷/]);
  await panel.getByRole("button", { name: "上次的书 · 第 2 卷", exact: true }).click();
  await expect(page.getByText(/队列已暂停/)).toBeVisible();
  await page.getByRole("button", { name: "继续队列", exact: true }).click();
  await expect(page.getByRole("button", { name: "全部重翻", exact: true })).toBeVisible();
  await expect(page.getByLabel("卷", { exact: true }).getByText("全部完成")).toHaveCount(2);
});
