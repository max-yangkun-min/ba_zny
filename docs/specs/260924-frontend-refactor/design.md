# 技术设计

跟踪：#3057（BIG），子项 #3058–#3066。设计基线 main `54693c4ed`。本文件记录方案、依据的事实与关键机制；各子项的实现细节写在对应 issue 正文里，超过 20 个文件的子项开工前在本目录补一份 `design-<子项>.md`。

> 历史基线：下文“现状”记录设计时的 `54693c4ed`，不是当前架构。两套聊天 UI 与扩展 Web 源码别名的描述已由 [收尾汇总](summary.md) 中的迁移结果 superseded；当前消费者入口见仓库 `CLAUDE.md` 与 `.claude/skills/coverage-scan/SKILL.md`。保留原统计供前后对比。

## 1. 现状

以下数字来自对基线源码的静态统计（非测试源码，物理行）。

| 维度 | 事实 |
| --- | --- |
| 规模 | `apps/web/src` 约 14.7 万行；`agent-client/src` 1.2 万；`agent-react/src` 1.4 万。近三个月 `web/` 852 个提交中 456 个是 fix |
| 聊天 UI | 内置 Web 与 `agent-react` 各一套：ChatInput 2737 / 196，MessageList 1959 / 898，AssistantTurnBlock 1286 / 859，AskUserQuestionBlock 577 / 570。SDK 版由 #1337 从内置 Web 精简重建后各自演进 |
| 会话运行时 | 内置 Web：`event-bridge.ts` 2537 + `chat-store.ts` 914 + `session-store.ts` 1373；SDK：`agent-session.ts` 2042 + `state.ts` 818 + `hub.ts` 501。物化函数（`projectionToMessage`、`materialize` 等）几乎逐个相同。102 个非测试文件直接消费旧 store 或 event-bridge |
| 插件 | 侧栏用 vite 别名 `#blade-agent-ui` → `apps/web/src/agent`、`@` → `apps/web/src` 编译内置 Web 源码，未直接消费 SDK |
| 组件 | `components/ui` 7 个 shadcn 组件；1172 个裸 `<button>`（`<Button>` 9 次）；约 100 处手写弹层/菜单/Tabs/开关；约 60 处原生 `alert` / `confirm` |
| 样式 | 两份 token（`apps/web/src/design-tokens.css`、`agent-react/src/style.css`），取值不同；325 条硬编码颜色的主题补丁；`hsl(var(--` 任意值约 7.7k 处 |
| 请求 | QueryClient 默认 `staleTime` 0；`GET /api/sessions/:id` 分散在约 8 个 queryKey；约 526 处 `queryKey:`，集中工厂很少；有推送的数据仍在轮询；Home 与聊天页各渲染一份 `UnifiedShell` |
| CI | `web/e2e-sdk` 不在 CI；插件在 CI 只跑版本号测试，不构建 |

### 1.1 事实核查修正（Codex 评审）

方案初稿经 Codex 源码核查后修正如下，后续设计以修正后为准：

- `SessionHub` 已具备多会话路由与鉴权忙碌重连（`hub.ts:48/88/293`），不是待补能力。真正差集：`workflowRuns`（agent-client 零实现）、原生运行时空 turn 抑制（`event-bridge.ts:502`）、`workspaceChanged` 在 patch 路径只发空对象（`agent-session.ts:1215`、`events.ts:54`）、内置 Web 历史加载附带任务并合并并发（`session-store.ts:350/386`）。
- 「弹层统一挂到聊天根节点」对模态不成立：带 transform 的祖先会改变 `fixed` 定位参照（`apps/web/src/lib/portal-container.ts:14` 注释）。
- 插件根目录 `background.js`、`accessibility-tree.js`、`visual-indicator.js` 仍是 manifest 入口；只有 `popup.*` 与旧 `sidepanel.*` 可删。
- 两套 UI 的重复度：提问卡片接近逐行相同；输入框是功能差集，不是重复代码。
- 请求数（如冷启动约 20 个）是静态推断，以子项 1 的实测基线为准；删减行数不作验收门槛。

## 2. 决策记录

| 决策 | 结论 | 来源 |
| --- | --- | --- |
| 对外兼容范围 | 只冻结 `<blade-chat>` 契约（需求 1）；npm 包、内部类名、`connectEmbedded()` 不冻结 | 用户确认：客户用 `<blade-chat>` 嵌入，REST 按 Swagger 直调，无人用 npm SDK |
| 服务端接口 | 只增不删 | 同上 |
| 内置 Web 运行时 | 切到 `AgentSession`，一次切完，不并存 | 用户拍板（原 #2741） |
| 聊天 UI | 以内置 Web 实现为基准迁入 `agent-react`，唯一一份 | 用户确认「一套代码」 |
| 主题 | 一套主题值；`<blade-chat>` 默认外观统一为产品外观（字号基准 12px→14px） | 用户确认 |
| Vue | 不整体改用 Vue；Vue 客户经 `<blade-chat>` + `agent-vue` 接入 | 讨论结论：客户定制聚焦聊天，产品页面十几万行无需迁移 |
| 死代码 | 已确认的页面、布局、孤儿文件删除；三种布局删除并回落 `default` | 用户确认，授权修改相关产品提示词 |
| 交付组织 | 每个子项一个大 PR，先建验证网 | 用户确认 |

## 3. 目标架构

```mermaid
flowchart TB
  subgraph pkgs[web/packages]
    client["agent-client<br/>SessionHub / AgentSession（唯一运行时）<br/>schema、状态计算、展示判定、markdown 解析"]
    ui["ui（私有）<br/>shadcn 组件（CLI 安装）<br/>唯一 tokens.css、cn、弹层挂载"]
    react["agent-react<br/>唯一聊天 UI<br/>轻输入（默认）/ 富输入（子入口）<br/>&lt;blade-chat&gt; IIFE"]
    vue["agent-vue（薄）<br/>&lt;BladeChat&gt; + useAgentSession"]
  end
  web["apps/web<br/>产品页面、外壳、产品事件路由"]
  ext["browser-extension<br/>侧栏"]
  host["客户页面（Vue / HTML）"]

  client --> react
  ui --> react
  ui --> web
  react --> web
  react --> ext
  client --> vue
  react -. "/sdk/blade-agent.js" .-> vue
  react -. "/sdk/blade-agent.js" .-> host
```

## 4. 关键机制

### 4.1 运行时所有权（子项 3）

- `SessionHub` 独占会话房间订阅、断线补数和会话事件分发。内置 Web 的产品事件路由只监听非会话事件（GIS、屏幕帧、应用镜像、浏览器面板、agent-board、聊天室、任务通知、parent-bridge、预览目标）；由会话事件触发的副作用（React Query 失效等）订阅 `AgentSession` 的语义事件，不直接 `socket.on` 会话事件。这样同一事件只被一处消费。
- 状态归属：会话语义状态 → `AgentSession`；会话列表与详情 → React Query（统一 key，事件直接写缓存）；纯 UI 状态 → 少量 zustand 或 URL。zustand store 中不再手写 fetch 与 loading。

### 4.2 一套 UI 与宿主能力（子项 4）

- 用户可见的聊天组件与渲染模式迁入 `agent-react`，只从 `useAgentSession` 与 props 取数据。开发者视图、latency waterfall、调试日志留在内置 Web，经扩展点注入（调试相关代码不进 SDK 包）。
- `BladeProvider` 接收 `host`：少量业务动作（打开工作区文件、打开预览、跳转项目/会话、上传附件、可选的技能/知识库清单）。未提供的动作对应控件隐藏。不透传 QueryClient、路由、store 或编辑器实例。
- 输入框分两层：默认轻输入；富输入（Tiptap、提及、`/` 菜单、语音、模型选择）在独立子入口，依赖不进入 `<blade-chat>` IIFE（`tsup.embed.config.ts` 会内联全部依赖）。
- `<blade-chat>` 新增挂载式渲染器：SDK 为区块提供 DOM 节点与数据，宿主自行挂载（Vue 组件等），返回清理函数。

### 4.3 主题与弹层（子项 2）

- `packages/ui/src/styles/tokens.css` 是唯一 token 源。内置 Web 挂 `:root` 与 `[data-theme]`；`<blade-chat>` 的 Shadow DOM 版只挂 `:host`，不得在内部 `.blade-chat` 上重新声明浅色 token，否则宿主在元素上的变量覆盖会失效（需求 1.5）；npm 版挂 `.blade-chat`。SDK 两个 Tailwind 入口补 `@theme inline` 与 dark 变体。
- 弹层：非模态（Popover、DropdownMenu、Tooltip、HoverCard）支持注入容器；模态（Dialog、AlertDialog、Sheet）在 Shadow DOM 中挂 shadow root 顶层的无 transform 专用节点，普通页面挂 `document.body`。
- shadcn 组件只用官方 CLI 装进 `packages/ui`（monorepo 模式），子项 2 一次装齐后续子项需要的组件；不改生成的源码，视觉变体在 `src/composites/` 薄封装。

### 4.4 请求治理（子项 2、3、5–9）

- queryKey 工厂按领域分层，ID 统一为字符串；默认 `staleTime` 30 秒，由推送维护的查询显式标注。
- 有推送即不轮询；`workspace_changed` 按会话防抖、按变更路径失效；外壳常驻不随路由重挂载。
- 前端无法消除的 N+1 与启动碎片请求，由子项 9 以 Go 聚合接口解决（只增不删，Go 内完成）。

## 5. 验证策略（子项 1）

| 安全网 | 形态 | 是否 CI |
| --- | --- | --- |
| `<blade-chat>` 契约门禁 | `web/e2e-sdk` 原 18 例 + 冻结契约用例 | 是 |
| 插件构建 | `pnpm --filter @blade/browser-extension build` | 是 |
| 聊天一致性夹具 | 协议层样本（socket 事件序列 + REST turns）经四条路径，比对语义结果与渲染计划；样本与运行时解耦，子项 3 后只保留 `AgentSession` 一侧 | 是（vitest） |
| 请求基线 | `web/e2e-baseline`，生产构建 + 真实后端，四场景 JSON 与对比脚本 | 否（依赖真实后端），各 PR 手动运行附表 |
| 截图基线 | 同上工程，关键页面 × 浅/深/窄屏 | 否，各 PR 手动运行 |

基线产物放在本目录 `baseline/`。

## 6. 依赖与并行

```mermaid
flowchart LR
  S1["#3058 验证网"] --> S2["#3059 清场与地基"]
  S2 --> S3["#3060 运行时"]
  S2 --> S4["#3061 聊天 UI"]
  S3 --> S4m["#3061 合并"]
  S4 --> S4m
  S2 --> S5["#3062 设置"]
  S2 --> S6["#3063 工厂"]
  S2 --> S7["#3064 studio"]
  S2 --> S8["#3065 外壳"]
  S3 --> S8
  S1 --> S9["#3066 Go 聚合接口"]
```

目录归属：会话列表/详情请求治理归 #3060；`HomeInput` 与 `ChatInput` 富输入归 #3061；`FileTree` 与右侧面板归 #3065。

## 7. 风险

| 风险 | 应对 |
| --- | --- |
| 运行时一次切换遗漏行为 | 先建四路径夹具并覆盖差集；夹具用例不许为过测试改语义；真实后端逐项走查停止、压缩、rewind、回放、断网 |
| `<blade-chat>` 契约被 UI 迁移破坏 | e2e-sdk 进 CI；part 名映射到语义等价区块 |
| SDK 包体积与首屏回退 | 富输入、mermaid、shiki 不进 IIFE；`dist:check` 与产物依赖分析 |
| 并行 PR 冲突 | 目录归属表；shadcn 组件在子项 2 一次装齐 |
| Codex review 意见过多 | 大 PR 以本 spec 与子项正文为判断标准；超过 20 条时回到设计层重审 |

## 8. 非目标

- 不整体改用 Vue。
- 不承诺 npm SDK API 兼容。
- 不增删产品功能（已确认的死代码除外）。
- `collab-editor`、`app-preview` 不并入聊天 SDK。
