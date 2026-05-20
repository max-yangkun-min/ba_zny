# React SDK 集成示例

可运行的 **React + TypeScript** 工程，仅依赖 `vendor/*.tgz` 中的 `@bladeai/agent-kit`。

**对接思路与打包说明**见上级文档：[`../README.md`](../README.md)。

## 快速启动

```bash
# 在 blade-agent 仓库根目录
pnpm --dir web run examples:pack

cd examples/react-sdk-example
cp .env.example .env
# 填写 VITE_BLADE_AGENT_TOKEN
pnpm install
pnpm dev
```

浏览器打开 http://localhost:5930。本地开发建议 `VITE_BACKEND_URL` 留空（走 Vite 代理到 8020）。

验收：顶栏 **Socket: connected**，能新建会话并流式对话。

## 能力矩阵（手工验收）

| 能力 | SDK 入口 | 示例中的位置 |
|------|----------|--------------|
| 凭证 + Socket | `AgentKitProvider` | `src/main.tsx` |
| 会话列表/新建 | `SessionList`, `setActiveSession` | `SessionSidebar.tsx` |
| 流式对话 | `ChatView`, `useChat` | `ChatColumn.tsx` |
| 规划模式 | `togglePlanningMode`, `PlanVisualization` | `HeaderBar.tsx`, `ChatColumn.tsx` |
| 工作区 | `WorkspaceFilesPanel` | `InspectorColumn.tsx` |
| 历史回溯 | `SessionDetail` | `InspectorColumn.tsx` |
| 上下文整理 | `getSocket().compact()` | `HeaderBar.tsx` |
| 后台任务 | `useBackgroundTasks` | `InspectorColumn.tsx` |
| 任务树 | `sessionsApi.getSessionTasks` | `InspectorColumn.tsx` |
| 导出会话 | `sessionsApi.exportSession` | `HeaderBar.tsx` |

## 样式说明

- `src/app.css` 与主站主题一致，含 `@source` 扫描 `@bladeai/agent-core`
- `index.html` 使用 `data-theme="light"`

修改 SDK 后请重新 `examples:pack` 并 `pnpm install`。
