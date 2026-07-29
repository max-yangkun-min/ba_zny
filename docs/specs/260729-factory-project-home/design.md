# 技术设计

## 架构概览

本次仅调整 Web 模块。现有项目详情、Git 状态、会话、看板任务和发布应用接口已经足够，不新增数据库字段或服务端聚合接口。

```mermaid
flowchart LR
    A[项目名称或项目卡片] --> B[/p/:projectId]
    B --> C[项目首页]
    D[会话名称] --> E[/p/:projectId/chat/:sessionId]
    E --> F[现有会话工作台]
```

## 路由与导航

- 将 `/p/:projectId` 从重定向改为渲染 `AgentBoardProjectPage`。
- `AgentBoardProjectPage` 识别项目根路由，并在现有软件工厂侧栏框架中渲染项目首页。
- `FactoryWorkspaceSidebar` 的项目名称和搜索结果统一导航到项目根路由。
- `AppDevPage` 的项目卡片入口统一导航到项目根路由。
- 会话入口和 `/p/:projectId/chat` 的现有行为保持不变。

## 页面组合

项目首页继续复用 `ChatPanel` 已具备的项目侧栏、项目会话查询、新建会话和移动端抽屉能力。项目根路由不选择默认会话，也不渲染会话面板，而是在主内容区渲染项目概览：

- 项目名称、描述与新建对话按钮。
- 对话、任务、发布和文件修改统计。
- Git 远端地址、当前分支及异常/空状态。
- 工作目录和创建时间。

## 数据来源

| 信息 | 现有来源 |
|---|---|
| 项目基础信息 | `GET /api/agent-board/projects/{projectId}` |
| Git 地址、分支、修改 | `GET /api/agent-board/projects/{projectId}/git/status` |
| 对话统计 | `GET /api/agent-board/projects/{projectId}/sessions` |
| 任务统计 | `GET /api/agent-board/projects/{projectId}/board-tasks` |
| 发布统计 | `GET /api/agent-board/projects/{projectId}/published-apps` |

Git 状态接口只在项目首页正常加载时复用现有 React Query 缓存，不增加高频轮询。

## 测试策略

- 为项目首页与会话路径增加纯导航测试。
- 为项目概览统计和 Git 状态文案增加单元测试。
- 运行 Web Vitest、Biome lint、TypeScript typecheck 和生产构建。
- 页面级验证项目名称、搜索结果、项目卡片、会话名称及移动端侧栏的导航语义。

## 安全考虑

- 所有接口继续使用 `apiFetchResponse`，不新增原生 `fetch`。
- Git 地址继续使用服务端脱敏结果，不在前端解析或展示凭证。
- 不改变项目 owner-only 权限和会话鉴权逻辑。
