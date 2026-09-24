# 子项 8（#3065）：首页、外壳与其余页面——常驻外壳、shadcn 化与请求治理

跟踪：#3065（父项 #3057）。需求与验收表以 issue 正文为准；本文件记录落点、接口、时序与退出条件。基线：main `49053efa6`（#3059 已合并）。会话数据（列表 / 详情的读法、`workspace_changed` 失效）在 #3060 合并后基于新运行时实现。

## 1. 常驻外壳

### 1.1 现状

`/chat`（`HomePage`）、`/chat/:id`（`ChatRouteBridge` → `AppShell`）以及定时任务、应用市场、技能目录、知识库、会话分组页各自渲染一份 `UnifiedShell`。任意两页之间切换，侧栏整个卸载重挂载：会话列表、分组列表、偏好查询重新订阅，展开态与滚动位置丢失。会话之间切换也一样——`ChatRouteBridge` 在新会话就绪前先渲染整页骨架，把 `AppShell`（含侧栏）卸掉。

### 1.2 落点

- `UnifiedShell` 只负责外壳本身（侧栏、分栏、rail 悬浮展开、窄屏抽屉按钮），侧栏偏好直接读 `ui-store`（`useSidebarPreference`），不再由页面传受控属性。唯一的输入是 `sidebarPolicy`：
  - `"session"`（聊天页）：用实时 `sidebarMode`——聊天页在 768–1359px 放不下三栏时会临时收成 rail；
  - `"page"`（其余页面）：桌面宽度用 `desktopSidebarMode`（用户真实偏好，不继承聊天页的临时收起），窄屏用实时 `sidebarMode`（窄屏抽屉必须跟随）。
  - 删除没有调用方在用的 `showHeader` / `headerCenter` / `onRightPanelCollapsedChange` / `variant`。
- `components/layout/ShellFrame.tsx`：包在 `MainApp` 的路由 `<Switch>` 外。按**已提交的路由地址**（`RouteTransition` 冻结的 location）同步判断当前页是否属于外壳页，属于则渲染 `<UnifiedShell sidebarPolicy>{routes}</UnifiedShell>`，否则直接渲染 `routes`。外壳页表：

  | 路径 | 策略 | 移动端 |
  | --- | --- | --- |
  | `/chat` | page | 不套外壳（`MobileHomePage`） |
  | `/chat/:sessionId` | session | 不套外壳（`MobileChatPage`） |
  | `/chat/groups/:groupId`、`/scheduled`、`/app-market`、`/skills`、`/knowledge`、`/knowledge/:id` | page | 套外壳（窄屏抽屉） |

  判断是同步的（渲染前就知道），所以从外壳页切到非外壳页时新页面只挂载一次，不会先挂进外壳再挪出来。
- 页面不再自己渲染 `UnifiedShell`，只渲染主区内容。`DefaultLayout`（`/sol/:id/sess/:id` 默认布局，布局类型要等会话详情返回才知道，不能进静态表）在桌面端自己包一层 `<UnifiedShell sidebarPolicy="session">`。
- 侧栏的 rail 悬浮层、窄屏展开按钮、`PortalContainerProvider` 都留在 `UnifiedShell` 内，行为不变。

### 1.3 切换连续性（CLAUDE.md「首屏体积与切换连续性」）

- 外壳页之间切换：外壳不动，只换主区；目标页 chunk 未就绪时由 `RouteTransition` 继续展示旧页面（已有机制）。
- 会话之间切换：`ChatRouteBridge` 在目标会话就绪前继续渲染当前已显示的会话（`AppShell` 以 `activeSessionId` 为 key），就绪后一次换过去；没有已显示的会话（从首页进入、深链首次打开）时在主区显示局部骨架。会话同步的判定逻辑不变，只把「就绪前渲染什么」从整页骨架改为保留旧内容 / 局部骨架。
- `PageLoadingSkeleton` 在外壳内只占主区。
- 验证：生产构建冷启动（S1/S2）与冷缓存切页（`/chat` → `/chat/:id` → `/scheduled` → `/chat`），请求记录中侧栏的 `GET /api/sessions`、`GET /api/chat-groups` 在切页时不再出现；录屏确认切换无整页骨架闪烁。

## 2. 分栏：`react-resizable-panels` v2 → `@blade-hq/ui` 的 Resizable（v4）

- `packages/ui` 新增 `composites/resizable`：不带外观的 `ResizableSeparator`（CLI 版把手自带的细线会与产品的 `resize-line` 叠加）与 v4 的 `usePanelRef` / `useDefaultLayout` / 类型。
- `components/layout/ResizeHandle.tsx` 新增 `ResizeSeparator`（v4）：保留 `resize-line` 外观与拖拽期间的全屏遮罩（`data-panel-resize-active`，防止 iframe 吞掉 `pointerup`）。v4 的把手状态写在 `data-separator`（`hover` / `active` / `focus` / `disabled`），方向写在 `aria-orientation`，`app.css` 的规则同时认两套属性；拖拽开始 / 结束由 `data-separator` 的变化得出（库按坐标判定命中，事件目标常常不是把手元素）。旧的 `ResizeHandle`（v2）留给尚未迁移的分栏，最后删除。
- v4 没有 `onCollapse` / `onExpand`：布局每次变化都会同步回调 `onLayoutChange`，由 `usePanelCollapsedChange` 读 `isCollapsed()` 得出开合变化；`autoSaveId` 改用 `useDefaultLayout`（旧版保存的宽度失效一次）。`className` 在 v4 落在内层 div，过渡改用外层的 `data-motion-panel` 属性。
- 与旧版逐像素一致的两处细节：
  - 旧版把尺寸写成 `flex-grow` 时保留 3 位有效数字。侧栏宽度按视口换算成百分比后同样取 3 位，否则侧栏宽出不到 1px，边线和主区整体挪一列像素。
  - 旧版在分栏挂载时以初始开合态回调一次 `onExpand` / `onCollapse`，调用方把它当成用户操作上报：结果是桌面端文件区默认保持展开、侧栏不会因文件区自动收起（`session-layout-policy` 的「进入会话自动收起」在桌面端实际不生效）。v4 没有这次回调，`AppShell` / `UnifiedShell` 在第一次 `onLayoutChange` 时照旧上报，保持现有行为；是否恢复策略本意另开 issue。
- 本领域的分栏：`UnifiedShell`、`AppShell`、`FilePreviewTab`、群聊页、技能测试页、`components/gis/*`。其余领域的分栏由 #3062–#3064 迁移；本 PR 在它们合并后删除 v2 的 `ResizeHandle`、`app.css` 里 v2 的属性选择器，以及 `apps/web` 对 v2 的依赖（全仓 `react-resizable-panels` 只剩 `packages/ui`）。

## 3. 交互组件换 `@blade-hq/ui`

有 composites 版本的用 composites。逐项（以当前代码为准）：

| 位置 | 现状 | 换成 |
| --- | --- | --- |
| `HeaderActions` | 手写 `role=menu` | DropdownMenu |
| `SessionRewindPopover` | 手写弹层 | Popover |
| `ModelSelector` | 点外关闭 | Popover |
| `QuickScenarioCards` | 图标选择器、下拉、group-hover 提示 | Popover、DropdownMenu、Tooltip |
| `FloatingAgentChat` | 手写浮层 | Popover |
| 账号菜单 `SidebarUserFooter` | 已是 Popover | 不改（菜单项是按钮，截图基线的操作脚本按按钮找「设置」） |
| `MobileFileDrawer` / `MobileSessionDrawer` / `MobileFilePreview` | 直接用 Radix Dialog | Sheet |
| `ScheduledTasksPage` | 自定义 `TabButton`、`role=switch` | Tabs、Switch |
| `RightPanel` 的 `WorkspaceTabBar`、`FileAreaTabBar`、`PreviewPanel` 的文档页签 | 手写页签 | Tabs（可关闭页签的关闭按钮与页签并排，不嵌套按钮） |
| `FilePreviewTab` 自动打开文件 | 手写 `role=switch` | Switch |
| `BrowserMirror`、`MemoriesPage` | 直接用 `@radix-ui/react-alert-dialog` | AlertDialog |
| `GroupChatPage` | 悬停提示 | Tooltip |
| 原生 `alert` / `confirm` / `prompt` / `<select>` | — | AlertDialog / sonner / Select |

`LatencyWaterfall` 在 `agent/components/chat/`（#3061 目录），若 #3061 未处理则在合并前做最小替换。

## 4. 拆大文件（> 约 800 行，按职责拆子组件与 hook，不改行为）

`BrowserMirror`（1846）、`GroupChatPage`（1686）、`FileTree`（1252）、`ScheduledTasksPage`（1190）、`RightPanel`（1166）、`TaskTreePage`（964）、`QuickScenarioCards`（963）。拆出的文件放在原文件旁的同名目录。`FileTree`、`RightPanel`、`BrowserMirror` 同时被 #3060 改数据来源，放在 #3060 合并之后拆，避免两边在同一大文件上冲突。

## 5. 颜色写法

- `[hsl(var(--x))]` 任意值改语义类，用 codemod（`<工具类>-[hsl(var(--x)/0.3)]` → `<工具类>-x/30`，`…]/40` → `…-x/40`）。只改 `packages/ui` 的 `theme.css` 已注册的颜色；`--swf-*` 等未注册变量保留任意值写法。原本就无效的写法（`[hsl(var(--x))/0.1]`，浏览器丢弃）不动，避免改变现有外观。
- 生成的 CSS 等价：Tailwind v4 的主题色与任意值都经 `color-mix` 或 `hsl(... / a)` 输出同一颜色。截图基线兜底。
- zinc / gray / hex 只在两套主题下都有等价 token 时替换。`app.css` / `agent/style.css` 的 `[data-theme]` 类补丁在全仓（含插件编译的 `agent/`）已无使用者时删除，只删本领域改完后才失去使用者的规则。
- `/debug/:sid`、`/chat-dev`、`/plan-dev` 不改。

## 6. 请求治理

| 位置 | 现状 | 处理 |
| --- | --- | --- |
| 常驻外壳 | 切页、切会话时侧栏重挂载，重新订阅会话列表、分组列表 | 外壳常驻后切换不再重挂载侧栏（S3 的 `GET /api/chat-groups` 消失） |
| `SessionTitleBar` | 为显示电脑名每 5s 拉 `GET /api/daemon/instances` | 去掉轮询，读与设置页共用的缓存（queryKey 迁入工厂），过期后重新挂载或切回窗口时刷新 |
| `FileTree`（每个展开目录） | 运行中每 60s 各拉一次目录 | 去掉；工作区变化有推送并失效 `file-tree`，回复结束时再整体刷新一次 |
| `use-context-stats` | 60s | 去掉（回复结束等事件已让缓存失效） |
| `FloatingAgentChat` | 手写 3s `setInterval` | 改 React Query `refetchInterval`，页面隐藏时暂停 |
| `RightPanel` app-mirror/health | 当前会话运行中每 3s，结束后宽限 5 次 | 保留：没有推送能告诉前端间接启动的应用镜像，需要后端事件才能去掉（记到 #3066） |
| `RightPanel` / `SolutionShell` 看板探测 | 还没有看板时每 15s | 保留：两处已共用同一个 queryKey；第一张卡建立前没有房间可订阅 |
| `BrowserMirror` | 接管租约心跳 8s、休眠探测、标签页轮询（3s，失败退避到 30s） | 保留：租约心跳是必需的，标签页列表没有推送，且只在镜像页签打开时运行 |
| `RoamPage`、`SessionsConsolePage`、`SandboxConsoleView`、`SiteVisitsBadge`、`AppsMarketPage` | 3–60s | 保留：没有推送；控制台原本就是 React Query 且页面隐藏时暂停，手写的 `setInterval` 只用于翻页轮播和刷新「x 秒前」 |
| `workspace_changed` 扇出 | 每次事件：文件树整会话失效 + 全部已打开文件逐个重拉 + 多个 key 失效 | #3060 合并后：按会话防抖合并，带 `paths` 时只失效这些路径所在目录与对应文件，不带时整会话失效；`editor-store` 改读共享的 `session-file` 查询 |

本领域 queryKey 迁入 `lib/query-keys.ts`。前端消不掉的 N+1 记到 #3066。

## 7. 最后合并者职责

- 等 #3062、#3063、#3064 合并后合入 main：删除 `apps/web` 的 `react-resizable-panels` v2 依赖与残留调用，`pnpm-lock.yaml` 同步。
- 重录一次请求基线（S1–S3 主账号，S4 合成账号调用一次模型），把「重构前（`baseline/`）vs 各子项合并后（本 PR head）」四场景对比写入 `baseline/requests-summary.md`。

## 8. 验收

见 #3065 验收表。本地：`pnpm typecheck && pnpm lint && pnpm test`、`dist:check`、e2e-sdk、插件构建、一致性夹具两侧；box：截图基线（浅 / 深 / 窄屏）与请求基线 S1–S3（S4 一次）。

## 9. 不做

- 聊天消息与输入（#3061）；会话列表 / 详情的数据来源（#3060）。
- `/debug/:sid`、`/chat-dev`、`/plan-dev` 只做编译适配。
- 需要后端新接口才能消掉的请求（记到 #3066）。
