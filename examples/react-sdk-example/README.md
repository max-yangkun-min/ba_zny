# React SDK 快速上手示例

最小可运行的 **React + TypeScript** 工程，演示新 SDK 的标准接入方式，仅依赖 `vendor/*.tgz`：

- `@blade-hq/agent-client`：`BladeClient`（鉴权 + REST + 实时会话）
- `@blade-hq/agent-react`：`BladeProvider` + `ChatView` + `useAgentSession`

## 快速启动

```bash
# 在 blade-agent 仓库根目录生成 vendor/*.tgz
pnpm --dir web run examples:pack

cd examples/react-sdk-example
pnpm install
pnpm dev
```

浏览器打开 http://localhost:5930。本地开发不用配置后端地址（Vite 代理到 8020）；直连远端后端时设置 `VITE_BACKEND_URL=http://<主机>:8020` 再启动。

首次进入未登录，聊天区会显示登录按钮（弹窗授权），登录后即可对话；侧栏点"刷新列表"可拉取已有会话。

## 代码导读

| 能力 | SDK 入口 | 位置 |
|------|----------|------|
| 客户端与鉴权 | `BladeClient` + `BladeProvider` | `src/main.tsx` |
| 完整聊天界面 | `ChatView` | `src/App.tsx` |
| 会话列表 | `client.sessions.listSessions()`（REST，自己管状态） | `src/App.tsx` |
| 自建 UI 读状态 | `useAgentSession` | `src/App.tsx` 的 `StatusBar` |

完整 API 文档见两个包的 README（随 tgz 附带，或仓库内 `web/packages/agent-client/README.md`、`web/packages/agent-react/README.md`）。

修改 SDK 后请重新 `examples:pack` 并 `pnpm install`。
