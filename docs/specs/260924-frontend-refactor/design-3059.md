# #3059 清场与地基：短设计

跟踪：#3059（父项 #3057），一并处理 #3080。本文件只记本子项的落点与关键取舍，需求与验收表以 issue 正文为准。

## 1. 删除

- 路由与页面：`/ship-attack`、`/agent-board`、`/env`、`/p/:pid/agent_monitor`、`/studio/solution-generate`（落到 `/studio/*` 兜底重定向）。旧 `/agent-board/:pid/*` 重定向保留。`lib/site-visits.ts` 白名单同步去掉。
- `task-store` / `runtime-store`：删除 ship-attack 与孤儿 `components/task`、`components/runtime` 后已无读者。写入方（bootstrap、event-bridge、session-store 历史加载里附带的 `GET /api/sessions/:id/tasks`）一并删除——这次请求只喂给已无读者的 store，删掉后请求基线里会少这一项。#3060 的「历史附带任务」差集随之失效。
- 布局 `blade-coa` / `chat-preview` / `chat-only`：前端组件、`SolutionRuntimeLayout` 分支、studio 布局目录与 `LayoutType` 枚举（含死值 `solution-editor2`，agent-client 与 apps/web 两处）删除。
- 孤儿文件、`web/packages/core`、`collab-editor/src/poc`、插件 `popup.*` / 旧 `sidepanel.*` 与 background 中只服务 popup 的分支，删除前逐个 grep 复核零引用。

## 2. 布局回落（Go 与 Python 同一语义）

回落只在「解析 manifest 取 `layout_type`」一处发生：值属于已删除布局时记一条 warning，按 `default` 处理，不报错。

- Python：`solutions/manifest.py` 的 `_normalize_layout_type()`，Solution 与 BizRole 两处解析都经过它。
- Go：`ba/internal/server/solution_snapshot.go` 的 `normalizeSnapshotLayoutType()`，导出校验的两处 `layout_type` 检查都经过它。Go 侧只做校验、不改写快照文件，回落语义是「视为合法的 default」。

## 3. `web/packages/ui`（`@blade-hq/ui`，私有）

shadcn 官方 monorepo 模式：`apps/web/components.json` 的 `ui`/`utils` 别名指向本包，在 `apps/web` 下执行 `npx shadcn add` 时组件落到 `packages/ui/src/components/`；本包自己的 `components.json` 用 `#components` / `#lib` 包内导入。

```
packages/ui/src/
  components/   CLI 生成，禁止手改（当前 style radix-nova，cn 取自官方 cn 包）
  composites/   薄封装：弹层挂载 + 内置 Web 现有视觉（旧 components/ui 的定制迁到这里）
  lib/          utils.ts（CLI 生成）、overlay-container.ts（弹层挂载约定）
  styles/       tokens.css（唯一 token 源）、theme.css（Tailwind 映射）、document.css / shadow.css / scoped.css（挂载点）
```

### 3.1 token：一份取值，三个挂载点

CSS 选择器无法参数化，而三处需要的挂载点不同（内置 Web `:root` + `[data-theme]`；Shadow DOM 只能挂 `:host`；npm 包不能碰宿主的 `:root`）。做法是把取值写成 Tailwind `@utility`，挂载点用 `@apply` 引用：

- `tokens.css`：`@utility blade-theme-light` / `blade-theme-dark`（颜色、圆角、阴影）、`blade-motion` / `blade-motion-reduced`（动效）。新增主题 = 新增一个 `blade-theme-<name>`，挂载点按 `[data-theme="<name>"]` 分组引用。
- `theme.css`：`@theme inline`（语义色、字号、圆角、字体）、`@custom-variant dark`（跟 `data-theme`，不跟系统偏好）、`shadcn/tailwind.css`（CLI 生成组件依赖的 `data-open` 等变体）。这是 `components.json` 指向的样式文件，CLI 以后若注入 cssVars 会出现在这里的 diff 里。
- 挂载点：`document.css`（`:root, [data-theme="light"]` / `[data-theme="dark"]`）；`shadow.css`（`:host` / `:host([theme="dark"])`，**不在 Shadow DOM 内部元素上重新声明**，宿主在元素上的覆盖深浅主题都生效）；`scoped.css`（`.blade-chat` / 祖先或自身 `data-theme="dark"`）。

消费方：内置 Web `app.css` 与插件经 `agent/style.css` 引 `document.css`；agent-react 的 `tailwind.entry.css`（IIFE）引 `shadow.css`，`tailwind.react.entry.css`（npm）引 `scoped.css`。`agent-react/src/style.css` 的 token 块删除，`dist/style.css` 由构建在前面拼上 scoped token，保持自包含。三处 Tailwind 入口都 `@source` 本包 `src`。

### 3.2 #3080：Shadow DOM 里 `@property` 不生效

`@property` 只在文档级样式表生效。embed 产物生成时（`gen-embed-styles.mjs`）把 Tailwind 产物里的全部 `@property` 注册改写成 `@layer properties` 里的普通声明：`inherits: false` 的挂到 `*, ::before, ::after, ::backdrop`，`inherits: true` 的挂到 `:host`，没有初始值的写 `initial`——等价于 Tailwind 自己给旧浏览器的兜底，只是去掉了 `@supports` 条件。`properties` 层排在最前，工具类照常覆盖。压缩器会把 `<length>` 的初始值 `0px` 写成 `0`，当普通变量用时 `calc(1px + 0)` 整条失效（ring 与阴影消失），改写时补回单位。

边框可见后 `.blade-chat-input` 的 `border-t` 工具类会压住 `--blade-chat-input-top-border`（队列面板占位时的「收起上边框」也会失效），所以去掉该元素上的 `border-t` 工具类，上边框只由 `style.css` 里读变量的那条规则给。

### 3.3 弹层挂载约定（`lib/overlay-container.ts`）

- `OverlayRootProvider`：弹层根节点。普通页面不设置（Radix 默认 `document.body`）；`<blade-chat>` 在 shadow root 顶层建一个无 transform 的 `[data-blade-overlay-root]` 节点注入。
- `PortalContainerProvider`：非模态弹层容器（沿用原 `lib/portal-container.ts`，侧栏 rail 悬浮层在用）。
- 取值规则：Popover / DropdownMenu / HoverCard / Select 用 `PortalContainer ?? OverlayRoot`；Dialog / AlertDialog / Sheet（模态，`fixed` 定位不能进带 transform 的容器）与 Tooltip（纯展示，不参与「离开区域」判定）只用 `OverlayRoot`。
- Radix FocusScope 用 `document.activeElement` 判断 Tab 是否到了首尾，Shadow DOM 里它永远是宿主元素，焦点会 Tab 出模态弹窗。Dialog / AlertDialog / Sheet 薄封装在 Shadow DOM 里用 shadow root 的 `activeElement` 补上 Tab 循环（`lib/shadow-focus.ts`），普通页面仍交给 Radix。
- 已知限制：宿主页面给 `<blade-chat>` 的祖先加了 transform 时，模态弹层的 `fixed` 参照系随之变成那个祖先，Shadow DOM 内无法绕开。

### 3.4 组件迁移

CLI 一次装齐 issue 列出的全部组件（shadcn 4.21 的 radix-nova 组件从官方 `cn` 包取 `cn`，并依赖 `shadcn/tailwind.css` 里的 `data-open` 等变体）。`apps/web/src/components/ui/` 删除，调用点改从 `@blade-hq/ui/components/*`（无定制）或 `@blade-hq/ui/composites/*`（弹层与 Dialog）导入。`apps/web` 的 `cn` 改为转出本包的 `cn`。`resizable` 用 `react-resizable-panels` v4 API，与内置 Web 现有 16 处 v2 用法不兼容：本包依赖 v4，内置 Web 暂留 v2，由各领域子项迁移到本包组件时退出。CLI 生成的 `sonner` 直接引用 `var(--popover)` 这类整色值变量，与 HSL 三元组 token 不兼容，`composites/sonner.tsx` 换成 `hsl()` 包裹。

agent-react 的两个 Tailwind 入口也 `@source` 本包：子项 4 迁入聊天组件前，SDK 暂时多带一份组件样式（`blade-agent.js` 约 +10 KB gzip）。

## 4. queryKey 工厂与缓存默认值

`apps/web/src/lib/query-keys.ts`：按领域分层，ID 统一转字符串。本项只合并三处分裂点：board-tasks（`["agent-board","tasks",n]` 并入 `board-tasks`）、项目会话列表（数字 / 字符串 ID）、skill-info（`["skill-info",id]` 并入 `["sessions",id,"skill-info"]`）。`main.tsx` 默认 `staleTime` 30 秒；由 socket 事件维护的查询在工厂里用 `SOCKET_MAINTAINED` 显式声明。

## 5. 验收

见 #3059 验收表。本地：typecheck / lint / vitest / pytest / go test、agent-react `build:embed`、e2e-sdk、插件构建、`dist:check`；box：截图基线（内置 Web 无差异，`<blade-chat>` 示例页更新）与请求基线 S1–S3。
