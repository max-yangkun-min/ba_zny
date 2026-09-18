# 低版本浏览器构建（内置 Web）

内置 Web 的默认基线是 **Chrome 103**（`web/package.json` 的 `browserslist` + `pnpm lint:compat`）。部分交付环境的终端只能使用更旧的内核（实测过 Chromium 90、Firefox 78 ESR），默认产物在这些内核上解析失败、整页白屏（#2822）。

为这类环境提供一个 **opt-in** 的构建，默认构建、镜像发布流程和首屏体积门禁都不受影响：

```bash
cd web
VITE_LEGACY_BROWSERS=1 pnpm --filter @agent/web build
```

产物仍在 `web/apps/web/dist`。这条命令只在本地调试或用旧镜像时才用得上：正式镜像已经自带低版本产物，见下一节。

## 镜像里自带，部署时一个变量切换

发布流水线会同时构建两份前端打进同一个镜像：`/app/web/apps/web/dist`（默认）和 `/app/web/apps/web/dist-legacy`（低版本）。不另出镜像 tag。部署时给 ba 容器加环境变量：

```
FRONTEND_DIST_DIR=/app/web/apps/web/dist-legacy
```

nginx、Go 网关、Python 静态服务三处都读这一个变量，改完重建容器即可；不设就是默认前端。blade-service-deployer 里对应 `.env` 的 `WEB_LEGACY_BROWSERS=1`。

## 这个开关做什么

| 层 | 默认构建 | `VITE_LEGACY_BROWSERS=1` | 状态 |
|---|---|---|---|
| 语法 | `build.target` / `cssTarget` = `chrome103` | `['chrome90','firefox78']`，class static block、私有字段、`??=` 等被降级 | 本文档随同落地 |
| 运行时 API | 不处理 | 产物多一个 `assets/legacy-polyfills-<hash>.js`，index.html 用普通 `<script>` 在所有 module script 之前引入。内容见 `src/legacy/polyfills.ts` | 已落地 |
| CSS | 不处理 | PostCSS 展平 Tailwind v4 的 `@layer`、降级 `oklch()`；给独立 `translate`/`rotate`/`scale` 属性补 `transform` 回退；`dvh`/`svh`/`lvh` → `vh`。见 `vite-plugins/legacy-css.ts` | 已落地 |

三层缺一不可：只降语法，页面仍会因为缺 API 或样式整层失效而不可用。开关的定义集中在 `web/apps/web/vite-plugins/legacy-browsers.ts`。

## 为什么 polyfill 不由入口 import

Vite 会把 index.html 里的 module script 合并成一个入口，入口静态依赖的 chunk 先于入口体执行。polyfill 如果是入口里的一条 `import`，赶不上这些 chunk 顶层的调用——实际踩过：某个静态依赖 chunk 顶层的 `list.at(-1)` 先执行，整页白屏。普通 `<script>` 在 HTML 解析时同步执行，一定早于所有 deferred 的 module script。

文件名带内容哈希并放在 `assets/` 下：根目录的静态文件在生产形态有一小时缓存，固定文件名会让升级后的页面继续用旧 polyfill；`assets/` 下的哈希文件走 immutable 缓存，与其它 chunk 一致。

`crypto.randomUUID` 单独说明：它不只是版本问题（Chrome 92+），还只在安全上下文暴露。内网 http 部署即使内核够新也拿不到，所以补丁按「是否存在」判断，而不是按版本。

## CSS 这一层为什么需要

Tailwind v4 的产物建立在几样旧内核没有的能力上，缺任何一样页面都不可用：

- `@layer`（Chrome 99）：不认的内核把整层规则丢掉，页面等于没有样式。`oklch()`（Chrome 111）是默认调色板。这两样交给 `postcss-preset-env`；`color-mix()` Tailwind 自带普通颜色的前置回退。
- 独立的 `translate` / `rotate` / `scale` 属性（Chrome 104）：Dialog 靠它居中。不认的内核上弹窗从「放到中心再回移一半」变成「左上角贴在屏幕中心」，落到右下象限，按钮点不到。回退包在 `@supports not (translate: 0)` 里，认识独立属性的浏览器跳过它，不会叠加两次；规则自己已经写了 `transform` 的不动。回退不是每条规则各拼一个 `transform`：Tailwind 把 translate / rotate / scale 各自发成独立的工具类规则，`transform` 是一个属性，后命中的规则会整个覆盖前面的。所以每条规则只设置自己那部分 `--blade-legacy-*` 变量，`transform` 统一是同一个引用变量的表达式，靠级联组合。`scale` 的百分比（Tailwind 发的是 `--tw-scale-x: 125%`）换算成数字，老的 `transform: scale()` 语法只接受数字。自定义属性会继承，所以回退块最前面还有一条 `*, ::before, ::after` 规则给每个元素一份中性默认值（与 Tailwind 给 `--tw-*` 兜底的做法相同），子元素不会把祖先的位移带进自己的 `transform`。关键帧里写的 `transform`（`tw-animate-css` 的进入 / 退出动画）前面也拼上同一个表达式，动画期间元素保持自己的位移，Dialog 是原地缩放进入而不是从角落滑过来。
- `dvh` / `svh` / `lvh`（Chrome 108）：整条声明作废，用它限高的弹窗按内容撑开。
- 低版本构建的 CSS 压缩器换成 esbuild：默认的 Lightning CSS 会把 `@supports not (translate: 0)` 当成永假整块删掉。

写这类文件的注释时注意：Tailwind 的扫描器会把源码注释里的类名也当成候选，生成多余的工具类，让默认构建的 CSS 发生变化。

## 不保证的部分

- 这是「能用」而不是「一致」。老内核上没有的能力不会被逐一补齐，视觉上可能有细微差异。
- 低于 Chromium 90 / Firefox 78 的内核没有验证过。
- 含顶层 await 的 chunk（目前是应用镜像查看器）在 Firefox 78 上无法加载；Chromium 90 不受影响。
- 默认构建不会因为新代码用了更高版本才有的 API 而报警（compat lint 只看 Chrome 103）。需要继续支持这类终端时，用旧内核过一遍首屏。
