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
| 运行时 API | 不处理 | 产物多一个 `assets/legacy-polyfills-<hash>.js`，index.html 用普通 `<script>` 在所有 module script 之前引入。内容见 `src/legacy/polyfills.ts` | 已落地 |
| CSS | 不处理 | 展平 Tailwind v4 的 `@layer`、降级 `oklch()`、补独立 `translate` 的回退、`dvh` → `vh` | 后续 PR |

三层缺一不可：只降语法，页面仍会因为缺 API 或样式整层失效而不可用。开关的定义集中在 `web/apps/web/vite-plugins/legacy-browsers.ts`。

## 为什么 polyfill 不由入口 import

Vite 会把 index.html 里的 module script 合并成一个入口，入口静态依赖的 chunk 先于入口体执行。polyfill 如果是入口里的一条 `import`，赶不上这些 chunk 顶层的调用——实际踩过：某个静态依赖 chunk 顶层的 `list.at(-1)` 先执行，整页白屏。普通 `<script>` 在 HTML 解析时同步执行，一定早于所有 deferred 的 module script。

文件名带内容哈希并放在 `assets/` 下：根目录的静态文件在生产形态有一小时缓存，固定文件名会让升级后的页面继续用旧 polyfill；`assets/` 下的哈希文件走 immutable 缓存，与其它 chunk 一致。

`crypto.randomUUID` 单独说明：它不只是版本问题（Chrome 92+），还只在安全上下文暴露。内网 http 部署即使内核够新也拿不到，所以补丁按「是否存在」判断，而不是按版本。

## 不保证的部分

- 这是「能用」而不是「一致」。老内核上没有的能力不会被逐一补齐，视觉上可能有细微差异。
- 低于 Chromium 90 / Firefox 78 的内核没有验证过。
- 含顶层 await 的 chunk（目前是应用镜像查看器）在 Firefox 78 上无法加载；Chromium 90 不受影响。
- 默认构建不会因为新代码用了更高版本才有的 API 而报警（compat lint 只看 Chrome 103）。需要继续支持这类终端时，用旧内核过一遍首屏。
