# 低版本浏览器构建（内置 Web）

内置 Web 的默认基线是 **Chrome 103**（`web/package.json` 的 `browserslist` + `pnpm lint:compat`）。部分交付环境的终端只能使用更旧的内核（实测过 Chromium 90、Firefox 78 ESR），默认产物在这些内核上解析失败、整页白屏（#2822）。

为这类环境提供一个 **opt-in** 的构建，默认构建、镜像发布流程和首屏体积门禁都不受影响：

```bash
cd web
VITE_LEGACY_BROWSERS=1 pnpm --filter @agent/web build
```

产物仍在 `web/apps/web/dist`，用它替换部署里的前端目录即可。

## 这个开关做什么

| 层 | 默认构建 | `VITE_LEGACY_BROWSERS=1` | 状态 |
|---|---|---|---|
| 语法 | `build.target` / `cssTarget` = `chrome103` | `['chrome90','firefox78']`，class static block、私有字段、`??=` 等被降级 | 本文档随同落地 |
| 运行时 API | 不处理 | 注入 polyfill（`Array.prototype.at`、`structuredClone`、`crypto.randomUUID` 等） | 后续 PR |
| CSS | 不处理 | 展平 Tailwind v4 的 `@layer`、降级 `oklch()`、补独立 `translate` 的回退、`dvh` → `vh` | 后续 PR |

三层缺一不可：只降语法，页面仍会因为缺 API 或样式整层失效而不可用。开关的定义集中在 `web/apps/web/vite-plugins/legacy-browsers.ts`。

## 不保证的部分

- 这是「能用」而不是「一致」。老内核上没有的能力不会被逐一补齐，视觉上可能有细微差异。
- 低于 Chromium 90 / Firefox 78 的内核没有验证过。
- 含顶层 await 的 chunk（目前是应用镜像查看器）在 Firefox 78 上无法加载；Chromium 90 不受影响。
- 默认构建不会因为新代码用了更高版本才有的 API 而报警（compat lint 只看 Chrome 103）。需要继续支持这类终端时，用旧内核过一遍首屏。
