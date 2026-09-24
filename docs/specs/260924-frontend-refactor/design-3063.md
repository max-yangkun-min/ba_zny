# #3063 软件工厂页面：短设计

跟踪：#3063（父项 #3057）。需求与验收表以 issue 正文为准，这里只记落点、取舍和时序。

## 1. 落点

| 现状 | 拆分后 |
| --- | --- |
| `pages/AgentBoardProjectPage.tsx`（3590 行） | 页面只剩路由解析与项目查询；项目工作台、项目首页、对话预览、版本记录分到 `components/agent-board/project/` |
| `components/studio/app-dev/AppDevPage.tsx`（3404 行） | 页面编排留在原文件；模板中心、模板详情、项目列表、项目弹窗、上传状态分成同目录下的独立文件 |
| `components/agent-board/AgentBoardPanel.tsx`（2338 行） | 入口留在原文件（对外导出不变）；看板/列表/紧凑视图、任务弹窗、负责人选择分到 `components/agent-board/board/` |
| `components/agent-board/FactoryWorkspaceSidebar.tsx`（1988 行） | 入口与对外导出留在原文件；会话树、会话行、项目列表、草稿、搜索、删除确认、宽度拖拽分到 `components/agent-board/sidebar/` |
| 13 个文件各自定义 `const API = "/api/agent-board"`，`fetchProjectSessions` 三份 | 资源模块 `components/agent-board/api/`：类型、`AGENT_BOARD_API`、项目 / 看板任务 / Git 三组请求函数，各处只从这里取 |

单文件目标不超过约 800 行。对外被其他领域引用的入口（`AgentBoardPanel`、`FactoryWorkspaceSidebar`、`AppDevPage`、`AppDevPreviewPanel`、`AppDevDraftLayout`）路径和导出名不变。

## 2. 删除的死代码

- `AgentBoardProjectPage.tsx` 里导出但无人引用的 `CodePanel`、`PublishPanel`、`ServicePanel`（含每服务 12s 端口探测、15s × 2N 服务列表、5s 日志轮询，以及「循环里调用 hook」的那一处）；随之 `pages/agent-board-api.ts` 无人使用，一并删除。
- `AppDevPage.tsx` 里 `showLegacySidebar = false` 的旧侧栏及只喂它的「前 3 个项目 × 每个会话拉完整 turns + getSession」查询（`project-history.ts` 随之删除）。
- `AppDevPreviewPanel` 里结果从未被读取的浏览器侧预览探测（每 5s 一次）。

## 3. 请求治理

- **queryKey**：本领域全部迁到 `lib/query-keys.ts` 的 `agentBoard` / `appDev`，ID 统一转字符串。合并两处分裂：成员列表（`members` 与 `project-members`、数字与字符串 ID）。同一 key 下的请求函数只有一份，失败语义统一为抛错（此前有的吞成空数组、有的抛错，谁先挂载谁决定缓存里是什么）。
- **看板任务**：`useBoardTasks(projectId)` 统一「查询 + 订阅项目房间 + `agent-board:board-task:changed` 写缓存 + 断线重连后失效一次」，项目页、看板面板、我的待办共用。任务增删改有推送；但卡片进度文案（`runtime_description` / `runtime_state`）是服务端读列表时按会话历史现算的，没有推送，所以 10s 刷新只在「有任务在跑」时保留，空闲项目不再轮询。订阅期间按 `SOCKET_MAINTAINED` 处理，未订阅的页面（项目列表）仍按默认 30s。
- **项目详情**：`project-refresh.ts` 的「拿不到数据就每 2s 无限轮询」改为有限重试（5 次、间隔 2s），删除该文件。
- **预览会话**：`AppDevPreviewPanel` 的 `getSession` 8s 轮询只在会话流式期间进行，流式结束补拉一次（预览地址只会在智能体执行命令时登记，没有推送）；服务端可达性探测保留 5s（无推送，且两处同 key 已合并为一个轮询）。
- **项目列表页**：每个项目各拉一次 board-tasks 用于卡片摘要，需要后端按项目聚合的摘要接口才能消除，本 PR 不做（开 issue 记录，见 PR「不做什么」）。

## 4. 组件统一

- 手写下拉 `BranchSwitcher`（点外关闭、手写 Esc）→ Popover + Command；看板任务弹窗（`fixed inset-0` 遮罩）→ Dialog（路由详情页仍是页内布局）；侧栏两处直接用 `@radix-ui/react-alert-dialog` → `@blade-hq/ui` AlertDialog；`MobileFactoryPanelDrawer` 直接用 Radix Dialog → Sheet；原生 `<select>` → Select；`window.alert` → toast。
- 移动端抽屉内打开的模态（任务弹窗）经 `OverlayRootProvider` 挂到抽屉内部，保持 `.factory-mobile-panel` 下的移动端样式。
- 版本记录详情栏的手写 pointermove 拖拽与项目页、草稿页的 v2 `PanelGroup` → `@blade-hq/ui` Resizable（v4）；软件工厂侧栏保留自写拖拽：它有收起 rail、悬浮展开层和跨阈值折叠，放进 v4 Panel 会被裁切，且三个宿主页面都要改布局结构。
- 颜色：`[hsl(var(--x))]` 在主题里有同名语义色的改成语义类（codemod + 抽查）；`--swf-*` 产品色没有语义类，保持原写法。

## 5. 验收

本地 typecheck / lint / vitest、`dist:check`、e2e-sdk、插件构建；box 上截图基线（本 PR 第一个提交在 main 上补录了软件工厂七个页面）与请求基线 S1–S3、S5–S6 对比。
