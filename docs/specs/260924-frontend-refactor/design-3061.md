# #3061 聊天 UI 一套代码：短设计

跟踪：#3061（父项 #3057）。需求与验收表以 issue 正文为准，这里只记落点、接口和关键取舍。

本子项分两段交付：

- **A 段**（不依赖 #3060）：宿主接口、挂载式渲染器、富输入子入口骨架、`@blade-hq/agent-vue`、npm 公开面收缩与 `/internal` 子入口、删除 `connectEmbedded()`、IIFE 依赖门禁、Vue 示例改用 `agent-vue`。
- **B 段**（#3060 合并后）：以内置 Web 为基准把聊天组件迁入 `agent-react`，富输入迁入子入口，插件直接依赖 `agent-react`，删除两侧被取代的旧组件。

两段的分界是数据来源：B 段迁移的组件只从 `useAgentSession` 和 props 取数据，而内置 Web 的组件要等 #3060 把 `chat-store` / `session-store` 换成 `AgentSession` 之后才满足这个条件。

## 1. 包与入口

```
@blade-hq/agent-client            框架无关。主入口 = 公开面
@blade-hq/agent-client/internal   第一方（内置 Web、插件、agent-react、app-preview）专用，含主入口全部内容
@blade-hq/agent-react             主入口 = 公开面：BladeProvider / ChatView / useAgentSession / useBladeClient / MarkdownContent + 必要类型
@blade-hq/agent-react/internal    第一方专用：聊天内部块、判定逻辑、插件与连接器组件等
@blade-hq/agent-react/rich-input  富输入（Tiptap、提及、/ 菜单、语音、模型选择）；只有内置 Web 与插件引用
@blade-hq/agent-react/style.css   样式（路径不变）
@blade-hq/agent-vue               <BladeChat>、useAgentSession、defineMountRenderer
/sdk/blade-agent.js               <blade-chat> IIFE（冻结契约）
```

- `/internal` 在 npm 包里照常发布（第一方离线 tgz 也要用），但不进 `public-api.md`、README 不写，版本间不做任何保证。
- `agent-react` 主入口不再 `export *` 转出 `agent-client`；接入方直接装 `agent-client`（它本来就是依赖）。
- `window.BladeAgent` 仍是 `{ getChat, BladeChatElement, ...agent-client 主入口 }`：公开面收缩后少掉的是第一方内部件，`BladeClient`、`AgentSession` 等文档里出现过的成员都还在。

### 1.1 公开面分级

| 包 | 主入口保留 | 移到 `/internal` | 删除 |
| --- | --- | --- | --- |
| agent-client | `BladeClient` 与选项、`BladeApiError`、登录类型、`SDK_NAME/SDK_VERSION`、`AgentSession` 与事件/状态类型、声明式会话类型、队列类型、`CommandHandler`、资源类型（登录、会话、模型、远程电脑、headless）、消息与投影类型、渲染消息用的少量工具函数（`getTextContent` 等）、回放倍速（`DEFAULT_REPLAY_SPEED`、`ReplaySpeed`）、`userFacingErrorText`、挂载式渲染器类型 | 状态机内部件（`ClientProjectionBuilder`、`reconcile*`、`prependOlder` 等）、队列判定函数、上下文/工具卡判定、平台端点、轮询退避、socket 与鉴权忙碌重连、电脑判定函数、`LayoutType` 等只有内置 Web 用的 schema | `connectEmbedded`、`EmbeddedChat*` |
| agent-react | 见上表第一行，外加会话回放的 `useReplay` / `ReplayBar` / `ReplayMismatchPrompt`（内置技能 `connect-blade-agent-frontend` 教接入方使用，收缩它们要同时改产品技能，另行确认） | 其余全部组件、hook 与判定逻辑 | 旧的 `export * from "@blade-hq/agent-client"` |

第一方代码 import 路径按「只用到主入口名字的留在主入口，用到内部名字的整行改 `/internal`」一次性改写（脚本改写，不手改）。

### 1.2 `connectEmbedded()` 删除范围

只删 npm 包里宿主端的 `connectEmbedded()`、它的类型、测试与 README / 接入指南章节。内置 Web 在 iframe 里向父窗口 `postMessage` 的 `parent-bridge` 保留：Blade OS 等第一方父页面直接监听 `message` 事件，不经过 `connectEmbedded()`；协议类型与判定函数（`isCommandEnvelope` 等）移到 `/internal` 给它用。

## 2. 宿主接口

`BladeProvider` 增加可选 `host`。它只定义少量业务动作，不透传 QueryClient、路由、全局 store 或编辑器实例：

```ts
interface BladeHost {
  openWorkspaceFile?(target: { sessionId: string; path: string; line?: number }): void
  openPreview?(target: { sessionId: string; url?: string; port?: number }): void
  openSession?(sessionId: string): void
  openProject?(projectId: string): void
  uploadAttachments?(files: File[], context: { sessionId?: string }): Promise<HostAttachment[]>
  listSkills?(context: { sessionId?: string }): Promise<HostCatalogItem[]>
  listKnowledgeBases?(context: { sessionId?: string }): Promise<HostCatalogItem[]>
}
```

- 组件通过 `useBladeHost()` 读取；某个动作没提供时，对应按钮/菜单项**不渲染**（不是禁用）。
- 内置 Web 提供全部动作（打开文件走工作区面板、预览走右侧面板、跳转走 router）；插件提供上传与技能清单；`<blade-chat>` 不提供（`host` 为空），只剩最小集。
- 动作列表只增不减的约束只对第一方有意义，不进公开 README 的冻结清单；README 写「可选、缺失即隐藏」。

## 3. 挂载式渲染器（`<blade-chat>` 与 Vue 定制）

React 接入方用 `renderers`（返回 `ReactNode`）。`<blade-chat>` 与 Vue 接入方拿不到 React，所以新增一种框架无关的写法：SDK 给一个 DOM 节点和数据，宿主自己挂载。

```ts
type MountRenderer<T> =
  | ((target: HTMLElement, data: T) => MountResult)
  | { match?(data: T): boolean; mount(target: HTMLElement, data: T): MountResult }
type MountResult = void | (() => void) | { update?(data: T): void; destroy(): void }

interface BladeChatMountRenderers {
  toolCall?: MountRenderer<{ toolCall: ToolCallInfo; sessionId?: string }>
  userMessage?: MountRenderer<{ message: ChatMessage }>
  assistantText?: MountRenderer<{ message: ChatMessage; streaming: boolean; compact: boolean; sessionId?: string }>
}
```

- 类型放在 `agent-client`（框架无关，`agent-vue` 不依赖 React）；React 侧把它转换成普通 `renderers`，所以两种写法走同一条渲染路径。
- `match` 返回 false 走 SDK 默认渲染，对应 React 渲染器「返回 null 走默认」。
- 数据变化时：返回了 `update` 就原地更新（Vue 封装用 `shallowRef` 驱动，组件状态不丢），否则先清理再重挂。组件卸载时调用清理函数。
- `<blade-chat>` 上的挂载节点放在**元素的 light DOM** 里（`slot` 属性 + Shadow DOM 内的 `<slot>`）：宿主页面的样式（包括 Vue 的 scoped 样式）天然作用于它，不需要把宿主样式搬进 Shadow DOM。npm 包里直接在组件内建节点。
- 设置方式：`el.renderers = { toolCall: { match, mount } }`（JS 属性，不是 HTML 属性）；不设置时行为与现在完全一致，不影响 I1。

## 4. 富输入子入口与依赖闭包

- `agent-react/rich-input` 是独立 tsup 入口与 `package.json` 子路径；Tiptap、提及、`/` 菜单、语音、模型选择只在这个入口的依赖闭包里。
- `<blade-chat>` 的 IIFE 由 tsup `noExternal` 全量内联，**动态 import 在 IIFE 里也会被内联**，所以「写成懒加载」不能保证重依赖不进 IIFE。约束只能靠「IIFE 入口的静态依赖闭包里没有它们」：
  - 富输入、mermaid、shiki、`@tanstack/react-virtual` 一律由宿主经 context 注入（内置 Web 注入虚拟列表、代码高亮、mermaid 与富输入；`<blade-chat>` 不注入，走轻量默认实现）。
  - `build:embed` 打开 esbuild metafile，由 `scripts/check-embed-deps.mjs` 检查 IIFE 的输入模块，命中 `@tiptap`、`prosemirror`、`mermaid`、`shiki`、`@shikijs`、`@tanstack/react-virtual` 即构建失败。
- 内置 Web 侧仍按现有首屏规则：富输入与重库只在聊天页/首页的动态 chunk 里，`dist:check` 与首屏检查不放宽。

## 5. part / 锚点映射（B 段）

冻结的 31 个 `part` 以 SDK 现有落点为准，迁移后挂到内置 Web 版本里语义相同的区块上：

| part | SDK 现落点 | 迁入后落点 |
| --- | --- | --- |
| root / error-bar | ChatSurface 根、出错条 | 迁入后的 ChatView 根、出错条 |
| banner | ConnectionBanner | 同名组件（内置 Web 版） |
| replay-bar | ReplayBar | SessionReplayBar |
| messages / messages-scroll / messages-content / empty / scroll-bottom | MessageList | MessageList（普通与 lite 模式都带） |
| user-row / user-bubble / file-card / error-row | UserMessageBubble | UserMessageBubble、MessageFileAttachmentList、ErrorMessageBlock |
| assistant-turn / assistant-text / thinking / memory-refs / tool-row / file-card | AssistantTurnBlock | AssistantTurnBlock（执行过程里每个普通工具行都带 tool-row） |
| agent-loop | AgentTaskCard | AgentLoopBlock |
| ask-card / ask-option | AskUserQuestionBlock | 同名组件 |
| plan / plan-block | CurrentPlanPanel / PlanUpdateBlock | 同名组件 |
| queue | SessionQueuePanel | 同名组件（已共用） |
| followup / followup-action | PostChatFollowupBlock | 同名组件 |
| mcp-app | McpAppCard | 同名组件（已共用） |
| input / input-inner / textarea / input-toolbar | ChatInput | 轻输入（`textarea` 必须仍是 `<textarea>`）；富输入同样打上 input / input-inner / input-toolbar |

`blade-chat-*` 类名锚点随 part 一起迁移（`embed.spec.ts` 的样式与层序用例依赖其中一部分）。`classNames` 保留为便利功能，键名随迁入后的组件整理，不再冻结。

## 6. 插件与 Vue

- **插件（B 段）**：侧栏改为依赖 `@blade-hq/agent-react`（`/internal` + `/rich-input`），宿主接口提供上传与技能清单，页面指令继续走 `AgentSession.onCommand`。删除 `vite.config.ts` 的 `#blade-agent-ui` 与 `@` 别名，`sidepanel-app.css` 不再 `@source` 内置 Web 源码。
- **`@blade-hq/agent-vue`（A 段）**：只依赖 `agent-client` 与 `vue`（peer），不带 React。
  - `<BladeChat>`：props 映射 `base-url` / `session-id` / `model` / `theme` 与 `renderers`；emits `session-ready`（session）与 `session-created`（sessionId）；`expose({ getChat })`；按 `baseUrl` 懒加载 `/sdk/blade-agent.js`，同一地址只加载一次，失败或超时抛 `error` 事件并显示提示。
  - `useAgentSession(session)`：`shallowRef` + `session.subscribe` + `onScopeDispose`，入参可以是 ref（会话切换时自动换订阅）。
  - `defineMountRenderer(Component, { match })`：把 Vue 组件包装成挂载式渲染器，数据经 `shallowRef` 更新，不重建组件。
  - 构建：tsup（esm）+ tsc 出类型；发布随 `agent-client` / `agent-react` 一起进 `app-image-release.yml` 的构建、离线 tgz 与 npm 发布。
- `examples/vue-embed` 改用 `<BladeChat>`、`useAgentSession`（显示运行状态）和一个自定义 Vue 工具卡片。

## 7. B 段迁移清单

| 内置 Web（`apps/web/src/agent/components/chat/`） | 去向 |
| --- | --- |
| ChatView、MessageList、LiteMessageList、AssistantTurnBlock、ToolCallBlock + tool-renderers、AskUserQuestionBlock、UserMessageBubble、AgentLoopBlock、WorkflowRunBlock、CompactionCard、ContextCard、PostChatFollowupBlock、ResultFeedback、FinalArtifactCards、FileDeliveryCards、TurnNavRail、ConnectionBanner、SessionReplayBar、CurrentPlanPanel、PlanUpdateBlock、ImageLightbox、RenderErrorBoundary、display-utils、message-list-blocks、scroll-anchor 等 | `agent-react`，替换 SDK 同名精简版；只读 `useAgentSession` 与 props |
| ChatInput（富输入部分）、extensions/、FileCompletionMenu、SkillCompletionMenu、ReasoningModeSelect、PlanningToggle、ComposerAttachmentViewport、TextAttachmentPills、`HomeInput` 的 Tiptap 部分 | `agent-react/rich-input` |
| DeveloperMessageList、developer-row-filter、latency-waterfall/ | 留在内置 Web，经渲染模式扩展点注入 |
| `components/markdown/MarkdownContent`（mermaid、引用、资源 URL） | 基础部分进 `agent-react`；mermaid 与代码高亮由内置 Web 经 context 注入 |
| SDK 精简版（ChatSurface、AgentChat、SDK 版 MessageList/ChatInput/AssistantTurnBlock 等） | 删除 |

完成后 `apps/web/src/agent/components/chat/` 只剩开发者视图、latency waterfall 与宿主接口的内置 Web 实现，每个文件在 PR 里列出保留理由。

## 8. 验收

见 #3061 验收表。A 段本地：`pnpm typecheck && pnpm lint && pnpm test`、`pnpm api:check`、`build:embed` + 依赖门禁、e2e-sdk 全量、插件构建、`dist:check`、`agent-vue` 构建与类型检查、Vue 示例构建与真实后端走查。

## 9. B 段实现要点（#3060 合并后）

#3060 之后内置 Web 的聊天组件已经只从 `AgentSession` 读会话状态，但仍直接依赖内置 Web 的会话登记表、zustand store、React Query 与若干重依赖。B 段把这些依赖收成三类注入点，组件本身整体搬进 `agent-react`。

### 9.1 会话来源（`SessionSource`，internal）

组件里的 `useSessionState(sessionId, selector)` / `useSessionHandle(sessionId)` 改为读 `SessionSourceProvider` 提供的 `{ get(sessionId), subscribe(listener) }`：

- 内置 Web：适配 `runtime/session-registry`（含静态会话、保留区）。
- SDK `ChatView` / `<blade-chat>` / 插件：由 `useAgentSession` 持有的那一个实例组成来源。

这样组件代码不关心实例是谁持有的，也不 import 内置 Web 的运行时。

### 9.2 聊天环境（`ChatEnvironment`，internal）

第一方才需要、`<blade-chat>` 不需要的能力，全部可选、缺省走轻量实现：

| 注入点 | 内置 Web 提供 | 缺省（SDK / `<blade-chat>`） |
| --- | --- | --- |
| `useVirtualizer` | `@tanstack/react-virtual` | 不虚拟化，全部按常驻行渲染 |
| `useHighlightedCode` | shiki | 纯文本代码 |
| `markdownCodeBlocks`（mermaid、卡片代码块）与 `ReasoningContent` | mermaid、streamdown | agent-react 自带 Markdown |
| `renderMode` 与 `DeveloperMessageList` | 全局渲染模式 store、开发者视图 | 普通模式，无开发者视图 |
| `Composer` | 富输入 | 轻输入（`<textarea>`，保留 input 系列 part） |
| 会话详情、待办偏好、计划展开计数等只读数据 | React Query / store | 从会话状态推导或不显示 |

hook 形式的注入点必须是稳定引用（模块常量），组件无条件调用。

### 9.3 宿主动作（`BladeHost`，public）

组件里「打开文件预览」「打开预览页签 / 沙盒浏览器」「把建议放进输入框」「把应用消息放进待发送」等动作改为调用 `useBladeHost()`；动作缺失时对应按钮不渲染。把文字放进输入框统一走 `AgentSession.insertText` / `attach` 事件，内置 Web 与 SDK 同一条路径。

### 9.4 富输入能力（`/rich-input`，默认实现基于 BladeClient）

富输入（`ChatInput` 与提及、`/` 菜单、语音、附件、模型选择器、技能状态条、后台任务、连接器入口）住在 `agent-react/src/rich-input/`，每项能力都有基于 `BladeClient` 的默认实现，插件侧栏直接用默认。宿主只在要和自己的缓存或 store 打通时覆盖，覆盖点是 internal 入口的 `RichInputServicesProvider`（内置 Web 在应用根部提供，不引入富输入依赖）：

| 能力 | 默认实现（插件用） | 内置 Web 覆盖 |
| --- | --- | --- |
| 模型目录、默认模型与推理强度偏好 | `GET /api/config/models`、`/api/user/preferences` | React Query（与设置页、启动期偏好共用） |
| 模型选择逻辑（草稿、冻结、随消息发送） | 只有一份，在 `model/use-composer-model` | 不覆盖 |
| `/` 菜单（技能、搜索、工作流） | 只有一份，带缓存与防抖 | 不覆盖 |
| `@` 知识库 | `GET /api/registry/kb` | React Query |
| 会话技能、技能统计、上下文用量、后台任务 | 直接请求，回复结束或收到后台任务事件时刷新 | React Query（事件桥统一失效） |
| 连接状态 | 当前会话的连接状态 | 全局连接 store |
| 语音 | 实现只有一份（`client.socket()` 上的 `asr:*`）；默认关闭 | 按部署开关打开 |
| 连接器面板 | 插件开关 | 另加「电脑」「外部账号」两个分区 |

### 9.5 目录与退出### 9.5 目录与退出

- 迁入的组件放在 `agent-react/src/chat/`（原文件名不变，`git mv` 保留历史）；SDK 原精简版（`ChatSurface`、SDK 版 `MessageList` / `AssistantTurnBlock` / `ToolCallBlock` / `UserMessageBubble` / `AgentLoopBlock` / `PostChatFollowupBlock` / `TurnNavRail` / `ConnectionBanner` / `display-utils` 等）删除。
- 公开 `ChatView` = 登录 / 建会话 / 页面指令外壳 + 迁入后的聊天面板；`LlmChat` 同样渲染迁入后的消息列表与轻输入。
- 内置 Web 在 `apps/web/src/agent/chat-host/` 放适配层（会话来源、环境、宿主动作的内置实现）与带内置 Web 默认值的 `ChatView` 包装；`@/agent` 继续导出 `ChatView`、`ChatInput`、`MessageList`、`SkillStatusBar`、`ResourceIframe`、`MarkdownContent`（`solution_layout_builder.py` 的 `kit.*` 依赖这些名字）。
- 插件侧栏：`BladeClient` + `BladeProvider` + SDK 会话来源 + `/rich-input`，不再 import 内置 Web 源码；删除 `vite.config.ts` 的 `#blade-agent-ui` 与 `@` 别名，样式入口自己引 `@blade-hq/ui` 主题与 `agent-react/chat.css`。

### 9.6 样式

内置 Web `agent/style.css` 里聊天组件依赖的规则（`chat-prose`、`msg-animate`、`status-sweep`、表格外壳等）搬进 `agent-react/src/chat.css`：内置 Web 与插件各自的 Tailwind 入口 `@import` 它，`<blade-chat>` 的样式生成脚本把它放进 `blade-chat-overrides` 层。
