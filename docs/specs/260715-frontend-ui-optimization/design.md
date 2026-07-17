# 技术设计文档

## 1. 设计目标

本设计在不改变聊天业务链路的前提下，优化 `/chat` 与 `/chat/:sessionId` 的信息架构、视觉密度和响应式布局。方案保留现有组件，新增集中式会话布局策略，避免宽窄屏、左右面板、文件事件和用户手动操作之间出现状态冲突。

设计依据：

- 原型文件：`docs/specs/260715-frontend-ui-optimization/Blade AI 界面优化.dc .html`
- 视觉参考：用户提供的 Manus 首页截图
- 当前实现：`UnifiedShell`、`UnifiedSidebar`、`AppShell`、`RightPanel`、`FilePreviewTab`、`HomeContent`、`HomeInput`、`ChatView`

## 2. 范围

### 2.1 本期范围

- 聊天首页 `/chat`
- 普通聊天详情页 `/chat/:sessionId`
- 上述页面使用的左侧栏、顶栏、输入区、聊天内容密度和文件区布局
- 进入会话与首次产生文件时的自动布局规则

### 2.2 非本期范围

- 软件工厂、Factory V3、技能编辑、Solution、技能测试等复用页面的视觉适配
- 后端文件接口、消息协议和事件格式改造
- 新增组件库
- 修改原型 HTML
- 跨会话持久化用户临时面板选择

## 3. 方案概览

采用“保留现有组件，重构布局状态协调”的方案：

1. 将会话布局判定提取为纯函数，输入屏幕类别、文件状态、触发原因和用户是否已经手动操作，输出左右面板目标状态。
2. 在普通聊天 `AppShell` 中增加布局控制器，负责进入会话、文件查询、现有工作空间文件变更通知和断点变化。
3. 将 `UnifiedShell` 的左侧栏从完全内部状态扩展为可选受控状态，使普通聊天页能够协调左侧栏；首页仍使用默认展开行为。
4. 继续使用 `useUiStore` 的文件区状态与现有 `upsertArtifact`/自动跳转能力，不建立第二套右侧面板状态。
5. 通过页面级密度变体控制 `ChatView`/`ChatInput` 的尺寸，避免影响其他复用入口。

```mermaid
flowchart LR
    A[进入 /chat/:sessionId] --> B[查询根目录 /ls/.]
    B --> C{是否有可展示文件}
    C -->|否| D[应用无文件初始布局]
    C -->|是| E[应用有文件初始布局]
    F[首次文件事件] --> G{用户是否已手动调整}
    G -->|否| H[文件区展开]
    H --> I{是否窄屏}
    I -->|是| J[左侧栏折叠为图标栏]
    I -->|否| K[左侧栏保持展开]
    G -->|是| L[保持用户布局]
```

## 4. 布局状态模型

### 4.1 状态定义

建议新增 `web/apps/web/src/components/layout/session-layout-policy.ts`：

```ts
export type SessionViewport = "wide" | "narrow"
export type SessionFileState = "loading" | "empty" | "present" | "error"
export type SessionLayoutTrigger = "enter-session" | "first-file" | "viewport-change"

export interface SessionLayoutInput {
  viewport: SessionViewport
  fileState: SessionFileState
  trigger: SessionLayoutTrigger
  userAdjusted: boolean
}

export interface SessionLayoutDecision {
  sidebar: "expanded" | "rail" | "preserve"
  files: "expanded" | "collapsed" | "preserve"
}

export function decideSessionLayout(input: SessionLayoutInput): SessionLayoutDecision
```

纯函数不直接操作 Zustand、React ref 或网络请求，便于覆盖全部状态矩阵。

### 4.2 决策矩阵

| 触发 | 视口 | 文件状态 | 用户已调整 | 左侧栏 | 文件区 |
|---|---|---|---|---|---|
| 进入会话 | 宽屏 | 空/错误 | 否 | 展开 | 折叠 |
| 进入会话 | 宽屏 | 有文件 | 否 | 展开 | 展开 |
| 进入会话 | 窄屏 | 空/错误 | 否 | 展开 | 折叠 |
| 进入会话 | 窄屏 | 有文件 | 否 | 图标栏 | 展开 |
| 首次产生文件 | 宽屏 | 有文件 | 否 | 展开 | 展开 |
| 首次产生文件 | 窄屏 | 有文件 | 否 | 图标栏 | 展开 |
| 任意自动触发 | 任意 | 任意 | 是 | 保持 | 保持 |

文件状态处于 `loading` 时不立即切换面板，避免进入会话时先折叠、随后又展开造成闪烁。查询完成后执行一次初始决策。

### 4.3 手动操作优先级

布局控制器按会话维护以下临时标记：

```ts
interface SessionLayoutRuntimeState {
  sessionId: string
  initialized: boolean
  firstFileHandled: boolean
  userAdjustedSidebar: boolean
  userAdjustedFiles: boolean
}
```

- 用户点击左侧栏按钮后，只锁定左侧栏自动控制。
- 用户点击文件区按钮后，只锁定文件区自动控制。
- 切换会话时重置上述标记，并按目标会话重新初始化。
- 首次文件事件只处理一次；后续文件写入、编辑或刷新不再改变布局。

## 5. 文件状态与事件链路

### 5.1 进入已有会话

使用现有 `sessionsApi.listDir(sessionId, ".")` 请求 `/api/sessions/{session_id}/ls/.`。服务端已经通过 `_should_hide_workspace_entry()` 排除内部隐藏项，因此返回列表非空即可判定“有文件”。

建议使用 React Query：

```ts
useQuery({
  queryKey: ["file-tree", sessionId, "."],
  queryFn: () => sessionsApi.listDir(sessionId, "."),
  enabled: Boolean(sessionId),
})
```

复用文件树查询键，避免为布局再维护一套不一致的缓存。查询失败时进入 `error`，使用无文件的安全布局，但文件按钮仍可手动打开。

### 5.2 会话中首次产生文件

现有 WebSocket 事件桥在收到 `artifact:created`、`artifact:updated` 和工作空间变更事件后，会调用 `notifyWorkspaceFilesChanged()`：刷新 `["file-tree", sessionId]` 查询，并派发 `blade:workspace-files-changed` 浏览器事件。布局控制器复用这个文件专用通知，而不是观察通用 `useUiStore.artifacts`；后者还可能包含网页、可视化资源等非文件预览。

布局控制器收到属于当前 `sessionId` 的首次工作空间文件变更通知后，重新读取根目录查询结果，并在确认从“无可展示文件”变为“有可展示文件”时执行布局：

- 如果文件区未被用户手动控制，则展开文件区。
- 如果处于窄屏且左侧栏未被用户手动控制，则折叠为图标栏。
- 标记 `firstFileHandled = true`；文件更新、删除或后续写入不再触发自动布局。
- 不修改事件格式，不新增后端事件。

历史加载与流式事件最终都应通过同一布局决策函数得到一致状态。

## 6. 组件设计

### 6.1 `UnifiedShell`

为左侧栏增加可选受控接口：

```ts
interface UnifiedShellProps {
  variant: "home" | "inner"
  showHeader?: boolean
  headerCenter?: ReactNode
  sidebarMode?: "expanded" | "rail"
  onSidebarModeChange?: (mode: "expanded" | "rail", source: "user" | "system") => void
  children: ReactNode
}
```

- 未传 `sidebarMode` 时维持现有默认行为，减少其他页面回归。
- `rail` 渲染 52～56px 图标栏，而不是 `collapsedSize=0` 的完全隐藏。
- 系统同步面板状态时传 `source: "system"`，按钮操作传 `source: "user"`，布局控制器据此设置手动锁定标记。
- 首页不传受控状态，默认展开。

### 6.2 `UnifiedSidebar`

增加 `mode: "expanded" | "rail"`：

- `expanded`：约 248～260px，展示完整导航、时间分组历史和用户信息。
- `rail`：约 52～56px，仅展示品牌标记、新建对话、历史搜索、软件工厂、定时任务和用户入口。
- 图标栏按钮必须提供 `title` 和 `aria-label`。
- 首页和聊天详情共享数据能力，但布局根据 `mode` 切换。

### 6.3 `AppShell`

新增 `useSessionLayoutController()`，负责：

- 判断 `wide`/`narrow`；初始建议媒体查询 `(max-width: 1359px)`。
- 查询目标会话根目录。
- 调用 `decideSessionLayout()`。
- 将左侧栏模式传给 `UnifiedShell`。
- 使用现有 `setRightPanelCollapsed()` 控制文件区。
- 监听现有 `blade:workspace-files-changed` 文件专用通知。
- 记录用户手动操作和首次有效文件变更。

保持普通聊天页现有 `PanelGroup` 和 `RightPanel` 结构，不重写消息或预览组件。

### 6.4 首页

主要调整文件：

- `HomePage.tsx`：保持无顶栏聚焦布局，调整主区域留白。
- `UnifiedSidebar.tsx`：重排首页导航与历史层级。
- `HomeContent.tsx`：将问候、输入、状态和场景入口收紧到约 680px。
- `HomeInput.tsx`：提供首页紧凑样式，不删除功能。
- `QuickScenarioCards.tsx`：将首页默认场景展示改为紧凑入口；现有配置和自定义弹窗逻辑继续复用。

### 6.5 聊天内容与输入区

为 `ChatView`/`ChatInput` 增加可选密度参数，而不是修改全局默认：

```ts
type ChatDensity = "default" | "compact"
```

普通聊天 `CenterPanel` 传入 `compact`，其他页面不传，继续使用 `default`。紧凑模式的设计值：

- 正文容器最大宽度约 720px。
- 正文 13～14px，行高约 1.7。
- 辅助信息 11～12px。
- 常规按钮 32～34px，图标 14～16px。
- 顶栏 44～46px。
- 缩小消息间距，但保留触控区域、焦点环和工具提示。

### 6.6 文件区

保留 `RightPanel` 的标签、自动跳转和未读逻辑。调整 `FilePreviewTab` 默认比例：

- 文件预览占主要空间。
- 固定文件树约 200～220px，不继续使用接近一半宽度的默认比例。
- 文件区总宽度由外层 `PanelGroup` 自适应，宽屏设计参考约 660px。
- 手动收起后聊天区获得全部剩余宽度。

## 7. 视觉规范

| 元素 | 建议值 |
|---|---|
| 展开左侧栏 | 248～260px |
| 图标栏 | 52～56px |
| 会话顶栏 | 44～46px |
| 首页内容区 | 最大 680px |
| 聊天正文区 | 最大 720px |
| 文件树 | 200～220px |
| 正文 | 13～14px |
| 辅助文字 | 11～12px |
| 常规图标按钮 | 32～34px |
| 常规图标 | 14～16px |

所有颜色继续通过 `hsl(var(--...))` 主题 token 使用。Outfit 和 JetBrains Mono 从 `web/apps/web/public/fonts/` 加载，不使用原型中的 Google Fonts 链接。

## 8. 错误处理与无障碍

- 文件列表查询失败：聊天保持可用，文件区保持折叠，用户可手动重试或打开。
- 会话快速切换：异步结果必须校验当前 `sessionId`，旧会话结果不得改变新会话布局。
- 断点切换：采用稳定媒体查询，避免临界宽度循环展开/折叠。
- 所有仅图标按钮提供 `title`、`aria-label` 和可见焦点。
- 字号缩小不等于点击区域同步缩到不可操作；最低操作区域保持约 32px。
- 支持亮色和暗色主题，不写只适合亮色背景的固定文字颜色。

## 9. 安全与依赖

- 不新增后端权限或数据接口。
- 会话文件查询继续通过 `apiFetch`/现有客户端携带 bearer token。
- 禁止使用原生 `fetch` 调用 Blade API。
- 不引入外部 CDN、在线字体或远程图标。
- 本期优先复用 Lucide、Radix UI、Tailwind CSS 和 `react-resizable-panels`，不新增组件库。

## 10. 测试策略

### 10.1 单元测试

为 `decideSessionLayout()` 覆盖：

- 宽屏/窄屏
- 空/有文件/失败
- 进入会话/首次文件/断点变化
- 用户已手动调整

### 10.2 组件与集成测试

- 首页默认展开侧栏。
- 图标栏包含完整高频入口和无障碍标签。
- 进入已有文件会话后文件区自动展开。
- 窄屏首次产生文件后左侧栏切换为图标栏。
- 用户手动操作后不会被后续文件事件覆盖。
- 快速切换会话不会被旧查询结果污染。
- `compact` 只作用于普通聊天详情页，默认密度保持不变。

### 10.3 人工视觉验收

在 1440px、1280px 和更小窗口下检查：

- `/chat`
- `/chat/:sessionId` 无文件
- `/chat/:sessionId` 已有文件
- 流式首次产生文件
- 亮色和暗色主题
- 用户手动调整左右面板

同时抽查一个非本期复用页面，确认未被紧凑样式意外影响。

## 11. 验证命令

```bash
cd web
pnpm --filter @agent/web exec vitest run tests/session-layout-policy.test.ts
pnpm --filter @blade-hq/agent-kit test
pnpm lint
pnpm typecheck
pnpm --filter @agent/web build
```

---

# 第二阶段设计：主聊天界面风格重构（2026-07-16）

> 本章基于新原型 `主聊天界面风格优化.dc.html`，并落实 `requirements.md` 的四项决策。
> 与本文档第 1～11 章冲突时，**以本章为准**（主要冲突：视觉密度、页面隔离策略）。

## 12. 基准变化

| 维度 | 一阶段（已实现） | 二阶段（本章） |
|---|---|---|
| 方向 | 紧凑（Manus 密度） | 舒适（新原型） |
| 字体 | Outfit / JetBrains Mono，中文回退 system-ui | DM Sans / Noto Sans SC / Geist Mono，全部本地化 |
| 隔离 | 页面变体 `density="compact"`，不影响其他页面 | 全局统一，直接改共享组件默认值，移除 `compact` |
| 文件区 | 有文件即自动展开 | 按文件数量阈值决定；少量文件只给卡片 |

## 13. 字体本地化

### 13.1 方案

沿用现有 `web/apps/web/public/fonts/fonts.css` 的模式：`@font-face` + `unicode-range`，
`src` 指向 `/fonts/*.woff2`，由 `src/app.css` 顶部 `@import url("/fonts/fonts.css")` 引入。

获取方式：用带现代浏览器 UA 的请求拉取 Google Fonts `css2` 响应（这样才会返回 woff2 切片），
把其中 `https://fonts.gstatic.com/...` 的 URL 全部下载到 `public/fonts/`，并把 CSS 里的 URL
改写成本地路径。**这是构建期一次性动作，产物入库；运行时不访问任何外部地址。**

### 13.2 字体栈

```css
/* 正文：DM Sans 无中文字形，靠 fallback 链让中文命中 Noto Sans SC */
font-family: "DM Sans", "Noto Sans SC", system-ui, sans-serif;
/* 等宽 */
font-family: "Geist Mono", ui-monospace, monospace;
```

`letter-spacing: -.01em` 用于 mono（原型 `.mono` 类）。

### 13.3 体积

Noto Sans SC 按 unicode-range 切成约 101 片/字重，4 个字重共 **404 个切片**。这是 CJK 网页字体的
标准做法：运行时浏览器按需只取命中切片，代价是仓库存全量。若体积不可接受的后备方案：

1. 减字重（去掉 600，降到 303 片）；
2. 用 `pyftsubset` 自行子集化为常用汉字（如 GB2312 6763 字）单文件，约 1~2MB/字重。

先按方案原样落地，落地后实测体积再决定是否优化。

## 14. 尺寸与颜色 token（取自原型）

| 元素 | 值 |
|---|---|
| 侧栏宽 | 264px，padding `14px 12px 12px` |
| 侧栏导航项 | 字 14px，padding 9px，gap 11px，图标 18px，radius 9px |
| 侧栏分组标题 | 12px / 600 / `#a2a8b2` |
| 侧栏历史项 | 字 14px，padding `8px 9px`，图标 15px，radius 9px，选中底 `#e9ebef` |
| 侧栏 footer | 头像 28px，名字 14px，右侧 `⋯` 账号按钮 28px，上边框 `#eaecf0` |
| 顶栏 | 52px，`padding 0 16px`，下边框 `#f0f1f4`，仅文件区按钮 |
| 正文列 | max-width 748px，`padding 0 40px`，消息间距 36px |
| 用户气泡 | 底 `#f2f3f5`，字 `#21252b` 16px/1.65，radius `20px 20px 6px 20px`，padding `13px 18px` |
| 助手身份行 | logo 30px（radius 9，边框 `#edeff2`）+ "Blade" 15px/600 |
| 详情药丸 | h30，radius 999，边框 `#e6e8ec`，底 `#fbfbfc`，字 13px，绿勾 `#10b981` |
| 助手正文 | 16px / 1.78 / `#2b3038` |
| 代码块 | radius 12，边框 `#ebedf1`，头 38px（语言标签 + 复制），`pre` 13.5px/1.7 |
| 终端块 | 底 `#1c2128`，字 `#e6edf3`，`$` 用 `#7ee787` |
| 文件卡片 | 320px，radius 14，图标 42px 渐变底，名 15px/600，元信息 12.5px |
| 输入框 | max-width 748px，radius 22，padding `14px 16px 11px`，占位 16px `#a2a8b2` |
| 输入区按钮 | 「+」36px（有边框），「?」/ 语音 36px（**无边框无圆圈**），发送 40px |
| 文件面板 | 620px，头 52px，「文件」15px/600 |
| 文件树 | 206px，tab 26px，树项 h32，文件名 mono 12px |

主色 `#1457ff` 不变，继续走 `hsl(var(--...))` token；上表 16 进制值需映射到既有语义 token，
**不允许写死颜色**（暗色主题依赖 token）。

## 15. 共享组件改造点

全部位于 `web/packages/agent-kit/src/react/components/chat/`，改默认值，不加页面变体：

- `MessageList` / `ChatView`：正文列宽 748、消息间距 36、正文 16px/1.78。
- `UserMessageBubble`：灰底 + 不对称圆角 + 16px。
- `AssistantTurnBlock`：新增**身份行**（logo + Blade）；「详细」改为**详情药丸**（绿勾 + `详情 · N 个步骤` + chevron），展开为带左边线的步骤卡列表。
- 代码块：头部加语言标签 + 复制按钮；终端样式深色。
- 消息底部：复制等**反馈行**。
- `ChatInput`：radius 22、占位 16px、语音去圆圈、发送 40px。
- `HelpPopover`：新增**上下文窗口**进度条（已用/上限）与技能连接状况分区。

`chat-density.ts` 的 `compact` 变体与 `CenterPanel` 的 `density` 入参一并移除。

## 16. 文件交付卡片与阈值策略

### 16.1 卡片

新增 `FileDeliveryCard`，渲染在助手消息内。数据来源复用现有工作空间文件事件
（`blade:workspace-files-changed` + `["file-tree", sessionId]`），**不新增后端接口**。
点击 → `setRightPanelCollapsed(false)` + 激活该文件 artifact（复用 `openFileInPreview`）。

### 16.2 阈值

扩展 `session-layout-policy.ts`，把 `SessionFileState` 的 `present` 细化为数量维度：

```ts
export const FILE_PANEL_AUTO_OPEN_THRESHOLD = 3 // 待定，见下

export interface SessionLayoutInput {
  viewport: SessionViewport
  fileState: SessionFileState
  fileCount: number          // 新增
  trigger: SessionLayoutTrigger
  userAdjustedSidebar: boolean
  userAdjustedFiles: boolean
}
```

决策规则：`fileCount > FILE_PANEL_AUTO_OPEN_THRESHOLD` 才自动展开文件区；否则保持折叠，
由卡片承担提示。用户手动调整后一律 `preserve`（沿用一阶段逻辑）。

**待定项**：阈值取值。倾向 3（`> 3` 即展开）——「生成一个 hello.py / todo.md / readme」这类
简单产出通常 1～2 个文件，而 PPT、前后端工程会明显超过。需要产品确认。

统计口径：工作空间根目录 `listDir(sessionId, ".")` 返回的未隐藏条目数；目录计 1。
流式与历史两条路径都走同一函数，保证最终布局一致（沿用需求 3.6）。

## 17. 二阶段测试策略

- `session-layout-policy.test.ts` 扩展：补足阈值边界（0 / 1 / 阈值 / 阈值+1）、用户手动锁定、查询失败。
- 移除 `compact` 后，`chat-density` 相关测试同步删除。
- 共享组件默认样式变化会影响既有快照/断言，`pnpm --filter @blade-hq/agent-kit test` 需全绿。
- 字体：构建后确认 `dist` 无任何 `fonts.gstatic.com` / `fonts.googleapis.com` 引用。
