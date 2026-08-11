# 技术设计

## 架构概览

分三层：上层挑模式，两个下层各自说自己那套协议，展示层共用。

```mermaid
flowchart TD
    CV["ChatView（上层，默认 agent）"]
    CV -->|默认| AC["AgentChat"]
    CV -->|mode=llm| LC["LlmChat"]
    AC --> UAS["useAgentSession<br/>Blade 会话协议 + Socket.IO"]
    LC --> ULC["useLlmChat<br/>OpenAI Chat Completions"]
    UAS --> CS["ChatSurface<br/>消息流 + 输入框 + 状态条"]
    ULC --> CS
```

三个组件都对外导出：已经知道自己要哪种的，直接用 `<AgentChat>` 或 `<LlmChat>`；不确定或要
在同一处切换的，用 `<ChatView>`。

**「协议不破坏」有两层含义，都要成立：**

1. 智能体那条链路一行不动——会话协议、事件契约、投影逻辑、`ChatViewProps` 的现有属性全部
   原样保留，不指定模式时行为与升级前完全一致。
2. LLM 那条链路直接说**标准 OpenAI Chat Completions**，不发明第三种契约。任何 OpenAI 兼容
   实现（Blade 网关、vLLM、Ollama、OpenAI 本身、你自己的透传代理）都能直接接。

## 为什么不是「给 ChatView 加个 llm 属性」

先做过一版：`<ChatView llm={{ endpoint }} />`，后端按自定义的 `delta` / `step` / `note` /
`failed` / `done` 五个 SSE 事件回。它能跑，但有两个问题，所以推倒重来：

- **发明了第三种协议。** 使用方要为这个组件专门写一个后端；已经有的 OpenAI 兼容服务反而接不上。
- **分层混在一起。** 两套完全不同的传输塞进同一个组件里，后面每加一个能力都要判断两次。

新方案里 `LlmChat` 是独立组件，`ChatView` 只做分流。

## LLM 侧：协议就是 OpenAI 的协议

### 请求

```http
POST {baseURL}/chat/completions
Content-Type: application/json

{ "model": "...", "messages": [...], "stream": true, "tools": [...] }
```

`messages` 用 OpenAI 的原始形状（`role` / `content` / `tool_calls` / `tool_call_id`），按
`historyTurns` 截断后发出。系统提示词由 `system` 属性合成到最前面。

### 响应

标准 SSE：每行 `data: {...}`，以 `data: [DONE]` 结束。组件只读这几个字段：

| 字段 | 用途 |
| --- | --- |
| `choices[0].delta.content` | 追加到当前回答 |
| `choices[0].delta.tool_calls[]` | 按 `index` 累积 `id` / `function.name` / `function.arguments` |
| `choices[0].finish_reason` | `tool_calls` 触发下一轮；其余结束本轮 |
| `error` | 出错条 |

流式分片不保证按事件边界切开，解析要按 `\n\n` 缓冲——这是实测踩过的，一个事件可能横跨两个
网络分片。

### 工具调用：走标准多轮，不加扩展

模型返回 `tool_calls` → 组件调用使用方给的 `onToolCall` 执行 → 把结果作为
`{ role: "tool", tool_call_id, content }` 追加进 `messages` → 再请求一次。直到模型给出
最终回答，或达到 `maxToolRounds`（默认 4，防止死循环烧 token）。

这正是 OpenAI 标准的函数调用流程，所以：

- 不需要在协议里加"进度事件"——每一轮工具调用天然可见，界面用现有的工具卡片渲染。
- 工具在**浏览器**里执行，调的是应用自己的 API（同源），业务数据不必再经模型服务中转。

后端如果自己跑工具循环（透传代理不管、代理里做循环），前端只会看到最终文本——这是标准协议
的必然结果，不是缺陷。要看到过程就把工具声明放前端。

## 密钥放哪：三种形态，默认第一种

```mermaid
flowchart LR
    subgraph A["A 透传代理（默认推荐）"]
        A1[浏览器 LlmChat] -->|baseURL=/api/llm| A2[你的后端]
        A2 -->|补 Authorization| A3[模型服务]
    end
    subgraph B["B 前端直连"]
        B1[浏览器 LlmChat] -->|带 apiKey| B3[模型服务]
    end
```

- **A 透传代理（默认）**：`baseURL` 指向自己后端的一个路径，后端只做一件事——补上
  `Authorization` 再转发，请求体和响应流原样。密钥不进浏览器，与「浏览器只经手一次性 code」
  的既有做法一致。因为协议是标准的，这个代理是纯转发，十几行。
- **B 前端直连**：`apiKey` 直接传给组件。只适合受控内网、演示、或密钥本身就是用户自己的
  场景。文档标注风险，不设默认。
- 模型服务地址与可选模型**不要写死**：用 `client.models.list()` 的 `baseUrl` 与 `models`
  （见 `docs/specs/260811-app-llm-zero-config/`），网关端口各部署不同。

## 消息映射

内部维护 OpenAI 形状的 `messages`（要原样发回去），渲染前映射成 SDK 的 `ChatMessage`：

| OpenAI | ChatMessage | 说明 |
| --- | --- | --- |
| `{role:"user", content}` | `{role:"user", content, status:"completed"}` | |
| `{role:"assistant", content}` | `{role:"assistant", content, status}` | 流式时 `streaming`，收尾改 `completed` |
| `delta.tool_calls[]` | `tool_calls[]` | `status` 由本轮阶段决定：pending → done/error |
| `{role:"tool", ...}` | 不单独成条 | 结果并进对应的 `tool_calls[].result` |
| 请求失败 / `error` | 出错条 + 最后一条标 `failed` | |

`ChatMessage` 是纯数据结构，映射没有隐藏成本；`MessageList` 那套渲染（Markdown、代码高亮、
工具卡片）直接复用。

## 对外 API

```tsx
// 直接用（知道自己要哪种）
<LlmChat baseURL="/api/llm" model="deepseek-v3" />
<AgentChat sessionId={id} />

// 或者上层分流（默认 agent，一个字不传就是现在的行为）
<ChatView />
<ChatView mode="llm" llm={{ baseURL: "/api/llm", model: "deepseek-v3" }} />
```

```ts
interface LlmChatOptions {
  baseURL: string                 // OpenAI 兼容根地址，如 /api/llm 或 http://host:30000/v1
  model: string
  apiKey?: string                 // 前端直连才需要；默认形态不要传
  headers?: Record<string, string>
  system?: string                 // 系统提示词
  historyTurns?: number           // 默认 12
  temperature?: number
  extraBody?: Record<string, unknown>   // 透传给模型服务的额外字段
  tools?: ChatCompletionTool[]          // OpenAI 标准工具声明
  onToolCall?: (call: { id: string; name: string; arguments: string }) => Promise<unknown>
  maxToolRounds?: number          // 默认 4
  fetchImpl?: typeof fetch        // 测试与特殊环境
}

/** 纯 LLM 模式的操作句柄，对应智能体模式的 session.insertText() / send()。 */
interface LlmChatHandle {
  insertText: (text: string) => void
  send: (text: string) => Promise<boolean>
  reset: () => void
}
```

`ChatViewProps` 新增两个可选属性，其余不动：`mode?: "agent" | "llm"`（默认 `"agent"`）与
`llm?: LlmChatOptions`。`onLlmReady?: (handle) => void` 对应智能体模式的 `onSessionReady`。

`useLlmChat` 也导出，自己写界面的可以只要状态机。

## 展示层共用

把 `ChatView` 现在的那段 JSX 抽成内部组件 `ChatSurface`（消息列表 + 输入框 + 连接状态条 +
出错条），两种模式都用它，差别只在谁喂数据。这样两边的外观和交互不会再分叉——这是本仓库
反复出过问题的地方（内置 Web 与 SDK 的聊天组件分叉，见 CLAUDE.md）。

纯 LLM 模式没有"连接"这回事：不建会话也不连实时通道，状态条恒为已连接。

## 兼容性怎么保证（不是靠自觉）

分层重构最容易出的事，是"功能都对、但 DOM 变了"——接入方拿 `.blade-chat-*` 写了自己的样式，
结构一动页面就歪，而功能用例全绿。所以先立证据再动手：

| 保证 | 怎么验 |
| --- | --- |
| 默认模式 DOM 逐字节不变 | `chat-view-compat.test.tsx`：**重构前**录的三个快照（正常会话 / 登录引导 / classNames+slots 落点），重构后不改快照即通过 |
| 现有用例零改动 | `chat-view.test.tsx` 等 8 个用例一行不动 |
| 公共面只增不减 | `public-api.md` 的 diff 只有 `+` 行 |
| 智能体链路没被碰 | 改动的文件清单里不出现 `use-agent-session.ts`、`agent-client/`、任何服务端文件 |
| Web Component 不变 | `blade-chat-element.tsx` 不改，属性表不变 |
| 样式不变 | `style.css` / `style.full.css` 与 `.blade-chat-*` 类名不改 |
| 依赖不变 | 不新增必需 peer 依赖，纯 `fetch` 实现 |

快照已经在动手前提交（`46d67b1`），改动后它要是红了，说明重构越界了——这时候要把改动挪进
新模式里，而不是更新快照。

## 影响面（改了一个入口容易漏的地方）

| 入口 | 处理 |
| --- | --- |
| `src/index.ts` 导出 | 新增 `LlmChat` / `AgentChat` / `useLlmChat` 及类型 |
| `public-api.md` | `pnpm api:update` 重新生成，CI 校验 |
| `README.md` | 新增「纯 LLM 模式」一节；CI 校验每个公开声明在 README 有锚点 |
| `<blade-chat>` Web Component | **本期不加 LLM 模式**，见下面「不做什么」 |
| `builtin-skills/connect-blade-agent-frontend` | 本期不改：它讲的是接智能体，纯 LLM 不走那条流程 |
| `intelligent-app` 技能的模式3 示例 | 改用 `<ChatView mode="llm">`，后端从自定义 SSE 改成透传代理 |
| `examples/react-sdk-example` | 不改，它是智能体示例 |

## 测试策略

单元测试（vitest + testing-library，跟现有 `chat-view.test.tsx` 一套）：

- 一个 SSE 事件横跨两个网络分片时能正确拼出回答。
- `data: [DONE]` 收尾，消息状态从 `streaming` 变 `completed`。
- 返回 `tool_calls` 时按标准流程执行 `onToolCall` 并回喂，第二轮请求体里带
  `{role:"tool", tool_call_id}`；界面出现工具卡片。
- `maxToolRounds` 到顶后停下，不无限循环。
- HTTP 4xx/5xx、流中 `error`、`onToolCall` 抛错，三种都显示可读原因。
- 停止后不再追加内容，消息标记为 `interrupted`。
- 历史按 `historyTurns` 截断。
- 没有 `BladeProvider` 时纯 LLM 模式可渲染。
- **回归**：不传 `mode` 时仍走智能体模式，现有 8 个 `chat-view.test.tsx` 用例不改动即通过。

端到端：改造后的 `direct-llm` 示例在浏览器里点通（Chrome CDP），包括工具调用回调应用自己的
API 那条路径。

## 安全考虑

- 默认形态下浏览器不持有任何模型密钥；`apiKey` 属性存在但文档标注适用范围。
- `onToolCall` 由使用方实现，组件不执行任何模型下发的代码，只按名字回调。工具名不匹配时
  返回错误给模型，不做模糊匹配。
- 模型输出继续走现有 `MarkdownContent` 的消毒白名单，不接受任意 raw HTML。
- 工具参数是模型生成的不可信输入，示例里要明确校验后再用。

## 不做什么

- **不给 `<blade-chat>` Web Component 加 LLM 模式**。静态页面拿不到安全的密钥落点，加上去
  等于鼓励把密钥写进 HTML。等有真实需求且形态想清楚再说。
- **不包装 `openai` npm 包**。只用 `fetch` + SSE 解析，保持零依赖、离线可用；使用方要完整
  能力时自己在后端用官方 SDK。
- **不在 LLM 模式做会话持久化、文件上传、提问卡片、记忆、检查点**——那些是智能体协议的东西，
  需要它们就用智能体模式。
- **不动服务端**。本期纯前端包改动。

## 前置依赖

npm 上的 `@blade-hq/agent-react@1.1.1` 内容落后于仓库（见 #1630），新 API 发布前接入方装到的
不会有这个能力。所以：示例在仓库内用 workspace 版本验证；对外可用的时间点取决于重新发版。
