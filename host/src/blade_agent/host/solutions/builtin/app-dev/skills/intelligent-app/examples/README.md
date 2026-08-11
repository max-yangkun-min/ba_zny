# 三种接法的示例

`components/` 下是**可以直接 copy 走的单文件组件**，每个都自带样式，copy 一个文件就能用：

| 文件 | 做什么 | 依赖 |
|---|---|---|
| `AgentChatPanel.tsx` | 助手对话面板（状态灯 / 设置 / 消息 / 干活过程 / 输入框） | 只要 react |
| `LlmAssistantPane.tsx` | 模型助手面板（登录 / 密钥 / 选模型 + 官方聊天组件的纯 LLM 模式） | `@blade-hq/agent-react` |
| `llm-chat.tsx` | 直接调模型的后端（配置存服务端、模型请求原样转发只补密钥） | 无 |
| `agent-bridge.tsx` | 把 Blade 智能体接到自己后端（会话复用、连接等待、并发闸、超时、过程转发） | `@blade-hq/agent-client` |
| `AssistantPane.tsx` | 浏览器直连 Blade 的助手面板（ChatView + 建会话带 Skill + 页面双向联动） | `@blade-hq/agent-client` + `@blade-hq/agent-react` |

三个子目录是把它们拼起来的完整应用，`src/components/` 下是组件的副本（示例演示的就是"copy 进来用"）：

- `direct-llm/` = `llm-chat.tsx` + `LlmAssistantPane.tsx`
- `agent-frontend/` = `AssistantPane.tsx`
- `agent-backend/` = `agent-bridge.tsx` + `AgentChatPanel.tsx`

模式3 的模型请求是原样转发的标准 OpenAI 协议，所以前端直接用官方 SDK 的
`<ChatView mode="llm">`，不用再写一套聊天界面。模式2 的桥接层用自己的一套 SSE 事件
（`delta` / `step` / `note` / `failed` / `done`）喂给 `AgentChatPanel`。

## 三个示例都带了「AI 回调自己系统」的完整实现

业务数据和查询接口在各自的 `src/orders.tsx`（`GET /api/orders?status=&owner=&minAmount=`），
AI 只负责决定什么时候调、怎么传参：

| 示例 | 怎么回调 | 看这里 |
|---|---|---|
| `direct-llm` | OpenAI 标准的 function calling，模型决定要调，**前端执行**（调应用自己的同源接口） | `src/App.tsx` 的 `tools` / `onToolCall` |
| `agent-frontend` | 建会话时带 Skill，智能体在沙盒里 curl 你的接口 | `src/order-skill.tsx` |
| `agent-backend` | 同上，由后端在建会话时带上 | `src/order-skill.tsx` |

试这句就能看到效果：**「李航负责的单有几笔？金额合计多少？」**

智能体在自己的沙盒里，所以 Skill 里的接口地址必须是它访问得到的——前端用 `location.origin`，
后端用 `APP_PUBLIC_URL` 注入，写 `localhost` 它会去连自己那台沙盒。

## 跑起来

需要 Node 22+（后端直接 `pnpm server`，不用编译）。

```bash
cd direct-llm     # 或 agent-backend / agent-frontend
pnpm install
pnpm server &  # 后端，默认 3000，用 PORT 改
pnpm dev          # 前端，vite 把 /api 代理给后端
```

`agent-frontend` 的后端只提供业务接口（对话是浏览器直连 Blade 的），默认 3100。
三个示例的 `package.json` 里凡是 `<版本>` 的地方，都要换成 `curl <BA_URL>/api/version` 返回的号
（`direct-llm` 现在也用 SDK 的聊天组件）。

智能体要能回调你的接口，所以后端得监听它访问得到的地址：
`APP_PUBLIC_URL=http://<本机IP>:<端口> pnpm server`。

打开页面后在右上角「设置」里填服务地址和密钥/令牌，点「测试连接」确认通了再聊。
