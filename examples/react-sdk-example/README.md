# React SDK 集成示例

可运行的 **React + TypeScript** 工程，仅依赖 `vendor/*.tgz` 中的 `@blade-hq/agent-kit`。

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

验收：能新建会话并流式对话。

## 能力矩阵（手工验收）

| 能力 | SDK 入口 | 示例中的位置 |
|------|----------|--------------|
| 凭证 + Socket | `bootstrapBladeClient` + `BladeClientProvider` | `src/main.tsx` |
| 会话列表/新建 | `useSession` | `SessionSidebar.tsx` |
| 流式对话 | `useChat` | `ChatColumn.tsx` |
| REST 调用 | `BladeClient` resource methods | `InspectorColumn.tsx` |
| 后台任务 | `useBackgroundTasks` | `InspectorColumn.tsx` |

## 样式说明

- `src/app.css` 只包含示例自己的 Tailwind 与主题变量
- `index.html` 使用 `data-theme="light"`

修改 SDK 后请重新 `examples:pack` 并 `pnpm install`。
