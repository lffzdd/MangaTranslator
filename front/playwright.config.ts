import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./gui",
  testMatch: "**/*.gui.ts",
  timeout: 60_000,
  reporter: [["list", { printSteps: true }]],
  expect: { timeout: 10_000 },
  use: {
    baseURL: process.env.GUI_URL,
    // The GUI tests find controls by their Chinese labels; pin the locale so the
    // UI does not follow the CI machine's English default.
    locale: "zh-CN",
    actionTimeout: 10_000,
    viewport: { width: 1280, height: 900 },
    screenshot: "only-on-failure",
  },
});
