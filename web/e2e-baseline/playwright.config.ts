import { defineConfig } from "@playwright/test"
import { baseUrl, screenshotDir, storageStatePath } from "./lib/env"

// 依赖真实后端与真实账号，只在本地手动运行，不进 CI。见 README。
export default defineConfig({
  testDir: "./tests",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // S4 要跑满 60 秒再等会话结束；截图要逐页加载
  timeout: 6 * 60_000,
  reporter: "list",
  outputDir: "./test-results",
  // 截图基线直接落在 spec 目录，跨平台字体渲染不同，基线在 macOS 上生成
  snapshotPathTemplate: `${screenshotDir}/{arg}{ext}`,
  expect: {
    toHaveScreenshot: {
      // 容差按实测定：同一构建、同一后端连跑多遍，threshold 0.2 时每张图 0 个像素不同；
      // threshold 0 时只有首页浅色有 4 个像素（输入框和场景按钮圆角边缘的抗锯齿）不同。
      // - threshold 0.1：单个像素的颜色差超过它才算「不同」，比默认 0.2 更严，能抓到轻微的配色变化，
      //   又能吸收圆角、字形边缘的抗锯齿。
      // - maxDiffPixels 50：实测最多 4 个，留十倍余量。50 个像素不到一个 16px 图标框（256）的
      //   五分之一，远小于一个 100×36 的按钮（3600），任何可见的按钮、图标、文字或配色回归都会超出。
      // 动态区域（会话列表、版本号、系统信息）用遮罩处理，不靠放宽容差。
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
      // <blade-chat> 示例页用 e2e-sdk 的协议级 mock 后端，不需要登录和真实后端
      name: "embed",
      testMatch: /embed-screenshots\.spec\.ts/,
    },
  ],
})
