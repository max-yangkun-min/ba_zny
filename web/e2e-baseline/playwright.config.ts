import { defineConfig } from "@playwright/test"
import { baseUrl, screenshotDir, storageStatePath } from "./lib/env"

export default defineConfig({
  testDir: "./tests",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 6 * 60_000,
  reporter: "list",
  outputDir: "./test-results",
  snapshotPathTemplate: `${screenshotDir}/{arg}{ext}`,
  expect: {
    toHaveScreenshot: {
      maxDiffPixels: 50,
      threshold: 0.1,
      animations: "disabled",
      caret: "hide",
      scale: "css",
    },
  },
  use: {
    baseURL: baseUrl,
    headless: true,
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
    colorScheme: "light",
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
  projects: [
    { name: "setup", testMatch: /auth\.setup\.ts/ },
    {
      name: "requests",
      testMatch: /requests\.spec\.ts/,
      dependencies: ["setup"],
      use: { storageState: storageStatePath },
    },
    {
      name: "screenshots",
      testMatch: /[\\/]screenshots\.spec\.ts$/,
      dependencies: ["setup"],
      use: { storageState: storageStatePath },
    },
    {
      name: "embed",
      testMatch: /embed-screenshots\.spec\.ts/,
    },
  ],
})
