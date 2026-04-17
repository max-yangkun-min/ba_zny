# 技术设计：`_meta.ui` 协议复活

> 本文档与实现保持同步，反映最终落地版本（PR #487）。

## 架构总览

工具返回结果中的 `_meta.ui` 通过**结构化事件流**驱动前端渲染，路径与 `planning_enter / planning_exit` 一致：host 层剥离为独立历史 entry 与独立事件，前端作为 `ContentBlock(type="tool_ui")` 分发渲染，中间完全不经过字符串解析。

> **分层约束**：`core` 严格保持"协议 + 纯 agent loop"，不识别任何业务协议字段。`_meta.ui` 的剥离与投影完全在 `host` 层完成。

```
工具返回 dict（含 _meta.ui）→ core/runtime/loop.py 将其 json.dumps 成 ToolResult.output，
                              调用 on_entry 回调写入 conversation + history
        │
        ▼  host/orchestrator/chat.py::_record_interaction_message
拿到 tool message entry（on_entry 回调里）
  ├── 正常持久化 tool message（_persist_runtime_entry 推进 branch_tip）
  └── _maybe_persist_tool_ui_entry：
      ├── host._tool_ui_meta.extract_tool_ui_payload 扫描 top/.result/.data 层 _meta.ui
      ├── 原地 mutate entry["message"]["content"] = sanitized
      │     （conversation 里的 tool message 被同步修改，下一轮 LLM 看不到 _meta）
      ├── 追加 history entry：{kind:"tool_ui", data:{tool_call_id, ui}}
      │     （正常推进 branch_tip，parent 自动为上一条 tool_message_id，保持链完整）
      └── emit("loop:tool_ui", tool_call_id, ui)  ← 先于 core/loop.py 随后的
                                                     emit("tool:result:done")
        │
        ▼  ProjectionBuilder.on_event / .from_history
ContentBlock(type="tool_ui", tool_call_id, content=UiMeta) 追加到对应 assistant turn 的 blocks
        │
        ▼  chat-store.projectionToMessage
ChatMessage.blocks = turn.blocks（tool_ui block 直通前端）
        │
        ├── AssistantTurnBlock：遇到 type="tool_ui" && target="inline" → <ResourceIframe> 在消息流常驻
        │
        ├── ToolCallBlock：当对应 tool_call 的 tool_ui block target="preview"
        │                   → 工具头条渲染低调链接式"标识条"（像 FilePathLink），点击 pushArtifact
        │
        └── socket.ts side effects：扫 tool_ui block，target="preview" 时自动 pushArtifact
                                     （用 bridgeSessionId 绑定会话）
        │
        ▼  PreviewPanel → ResourceHtmlPreview / ResourceUriPreview （均复用 ResourceIframe 内核）
        │
        ▼  iframe postMessage bridge
{ __resourceBridge: true, action, payload }   ← iframe → 父
{ __resourceBridge: true, direction:"host-to-iframe", event:"theme" }   ← 父 → iframe
        │
        ▼  resourceBridgeDispatch（校验 event.source + sessionId + action 白名单）
        │
        ├─ addContext   → ui-bridge-store.addPendingContext
        ├─ appendInput  → ui-bridge-store.addDraftAppend
        └─ sendMessage  → 必须 navigator.userActivation.isActive && !isStreaming
                          → ui-bridge-store.addSendRequest → ChatInput 订阅 submit
```

## 关键设计决策

### D-01 独立 block type 而非 tool_call 字段

`tool_ui` 与 `planning_enter/exit`、`mode_change`、`plan_status` 同为 `ContentBlockType`。这样：

- 前端按 block type 分发，零解析
- TUI 等其它客户端可选择降级（只打印 title 或完全忽略）
- `tool_ui` 不进 `LLM_CONTEXT_KINDS`，LLM 天然看不到 HTML / URL 负载

### D-02 core 零知识

`core` 完全不识别 `_meta` / `_meta.ui` 字段。工具返回值字符串由 host 层的 `extract_tool_ui_payload` 解析。这保证：

- core 可被其它领域（非 UI）的 agent 复用
- UI 协议演进不牵动 core
- core 文件行数不必因 UI helper 膨胀

### D-03 tool_ui entry 走正常 branch_tip 推进

tool_ui entry 走标准 `_persist_runtime_entry`，parent_id 自动取当前 `branch_tip`（即刚写入的 tool_message_id）。这样 `HistoryStore.entries()` 沿链回溯能依次走到 `assistant → tool_message → tool_ui → next_assistant`，`from_history` 能为 tool_call attach result 并注入 tool_ui block。

### D-04 emit 顺序：tool_ui 先于 tool_result

`chat._record_interaction_message` 在 on_entry 阶段 emit `loop:tool_ui`，**早于 core/loop.py 随后的 `emit("tool:result:done")`**。

**为什么重要**：`tool:result:done` 在 ProjectionBuilder 里可能触发 `_should_finalize_after_tool_results` 并把 state 从 `_active_turns` pop。如果先 emit 它，再 emit `loop:tool_ui`，后者到达时 state 已不存在，block 被丢弃（流式看不到，直到刷新走 history 路径才复活）。

### D-05 builder 流式路径二次 sanitize

`core/loop.py` emit `tool:result:done` 时传递的 `content` 是原始 `ToolResult.output`（未剥离 `_meta`）。ProjectionBuilder 收到该事件时先跑 `extract_tool_ui_payload` 丢弃 ui 返回值、只取 sanitized content 喂给 `_apply_tool_result`，保证流式投影的 `tool_call.result` 和 `tool_result` block 不含 HTML 负载。（此函数幂等，on_entry 已 mutate 过的 content 再 sanitize 也是零开销。）

### D-06 inline 与 preview 的渲染分工

| target | AssistantTurnBlock | ToolCallBlock 工具头条 | socket side effects |
|---|---|---|---|
| `inline` | 渲染 `<ResourceIframe>`，消息流常驻 | **不显示**任何标识条 | 跳过（不推 artifact） |
| `preview` | 不渲染 iframe | 显示 `PanelRightOpen` 小图标 + title 的链接样式，点击 pushArtifact | 自动 pushArtifact（仅一次） |

inline 时 iframe 已常驻可见，再加标识条是冗余噪音。preview 面板可被用户关闭，标识条承担"随时唤回"的入口。

### D-07 bridge 状态独立 store

`ui-bridge-store` 独立于 `session-store`，持 `pendingContexts` / `draftAppends` / `sendRequests` 三类 keyed-by-sessionId 的信号队列。切会话时显式 `clearSession(prevSessionId)`，避免跨会话串线（历史 R-01 问题）。

### D-08 sendMessage 用户激活门槛

iframe 派发 `sendMessage` 时 `resourceBridgeDispatch` 检查 `navigator.userActivation.isActive`，false 则静默忽略。防止 iframe 在加载时自动替用户发消息（历史 R-02 问题）。

## `_meta.ui` 协议字段

| 字段 | 类型 | 可选 | 默认 | 说明 |
|---|---|---|---|---|
| `_meta.ui` | object | 是 | — | 不声明时走默认渲染，零回归 |
| `_meta.ui.resourceUri` | string | 否* | — | 与 resourceHTML 互斥 |
| `_meta.ui.resourceHTML` | string | 否* | — | 与 resourceUri 互斥；存在时以它为准 |
| `_meta.ui.target` | `'inline'\|'preview'` | 是 | `'preview'` | 渲染位置 |
| `_meta.ui.height` | number (px) | 是 | 240 | 仅 target=inline 生效 |
| `_meta.ui.title` | string | 是 | 工具名 | preview 标识条 / inline 卡片标题 |

`*` 两者必须至少有一个。

`_extract_tool_ui_payload` 支持三级候选扫描（top-level / `.result` / `.data`），命中后从对应层 `pop("_meta")` 再 re-dump，保证 sanitized output 不含 `_meta`。

## postMessage bridge 协议

### iframe → 父页面

```ts
{ __resourceBridge: true, action: "addContext" | "appendInput" | "sendMessage", payload }
```

| action | payload | 校验 |
|---|---|---|
| `addContext` | `{ label: string, content: string }`（均必填非空） | 任一缺失静默丢弃 |
| `appendInput` | `{ text: string }`（非空） | 为空丢弃；追加到输入框末尾 |
| `sendMessage` | — | 需 `navigator.userActivation.isActive` 且非 streaming |

所有动作共同校验：`event.source === iframe.contentWindow` + `sessionId === activeSessionId` + action 在白名单。

### 父页面 → iframe

```ts
{ __resourceBridge: true, direction: "host-to-iframe", event: "theme", payload: { theme: "light" | "dark" } }
```

ResourceIframe 在 iframe onLoad 时和 ui-store.theme 变化时广播；iframe 内脚本自行订阅并切换 `data-theme` 属性实现响应式主题。

## 涉及文件清单

### 后端新建

| 文件 | 职责 |
|---|---|
| `host/src/blade_agent/host/_tool_ui_meta.py` | `extract_tool_ui_payload` 纯函数（扫 top/.result/.data 三层 `_meta.ui`，剥离并规范化） |
| `host/src/blade_agent/host/projections/_tool_ui.py` | `attach_tool_ui_block` / `attach_tool_ui_to_projection` / `find_history_projection_for_tool_call` / `apply_history_tool_ui_entry` |

### 后端修改

| 文件 | 变更 |
|---|---|
| `core/runtime/loop.py` | **未改动**（core 零知识） |
| `host/orchestrator/chat.py` | `_record_interaction_message` 拦截 tool message：mutate content + 追加 tool_ui entry + emit loop:tool_ui |
| `host/projections/types.py` | `ContentBlockType` 加 `"tool_ui"` |
| `host/projections/_state.py` | `VISIBLE_HISTORY_KINDS` 加 `"tool_ui"` |
| `host/projections/builder.py` | `on_event` 处理 `loop:tool_ui`、`tool:result:done` 前先 sanitize、`from_history` 委托给 helper |
| `host/tool_host/skill.py` | `RunSkillTool.display_name` 描述强制中文 |
| `host/sessions/templates/_skill_editor_guide/SKILL.md` | 新增"工具返回值的可视化能力"章节 |

### 前端新建

| 文件 | 职责 |
|---|---|
| `web/packages/core/src/components/chat/ResourceIframe.tsx` | 统一 iframe 组件（inline 与 preview 复用内核），postMessage 监听 + 主题广播 |
| `web/packages/core/src/lib/resource-bridge.ts` | `resourceBridgeDispatch` 纯函数，session 隔离 + 白名单 + 激活门槛 |
| `web/packages/core/src/lib/ui-meta.ts` | `UiMeta` 类型 + `isUiMeta` 运行时校验 |
| `web/packages/core/src/stores/ui-bridge-store.ts` | Zustand store：pendingContexts / draftAppends / sendRequests + clearSession |
| `web/apps/web/src/components/preview/ResourceHtmlPreview.tsx` | preview 面板 HTML 渲染器（包 ResourceIframe） |
| `web/apps/web/src/components/preview/ResourceUriPreview.tsx` | preview 面板 URL 渲染器（包 ResourceIframe） |

### 前端修改

| 文件 | 变更 |
|---|---|
| `schemas/projection.ts` | `ContentBlock.type` 加 `"tool_ui"` |
| `schemas/message.ts` | `ChatMessage.blocks?: ContentBlock[]` |
| `stores/ui-store.ts` | `PreviewTarget.type` 加 `resource-html \| resource-uri`，新增 `bridgeSessionId` |
| `stores/chat-store.ts` | `projectionToMessage` 透传 `blocks` |
| `api/socket.ts` | side effects 扫 tool_ui block（非 tool result 解析）；切会话清 bridge store |
| `components/chat/AssistantTurnBlock.tsx` | 按 block type 分发 inline iframe |
| `components/chat/ToolCallBlock.tsx` | preview 标识条（FilePathLink 风格） |
| `components/chat/ChatInput.tsx` | 订阅 pendingContexts / draftAppends / sendRequests，合并发送 |
| `components/preview/PreviewPanel.tsx` | switch 加 `resource-html` / `resource-uri` |
| `index.ts` | 导出新类型与组件 |

### 已删除

- `web/packages/core/src/lib/tool-result-preview.ts`（旧前端解析路径，被 block type 分发取代）

## 测试策略

### 单测（pytest）

- `tests/test_tool_ui_meta.py`：`extract_tool_ui_payload` 的多层 `_meta` 扫描 + 非法输入 fallback
- `tests/test_host_history.py`：tool_ui entry 正常推进 branch_tip，链完整（assistant → tool → tool_ui → next_assistant）
- `tests/test_projection_builder.py`：`loop:tool_ui` 早于 `tool:result:done` 到达时，finalize 的 turn 仍含 tool_ui block

### 前端

依赖 `pnpm typecheck` + `pnpm lint` + `pnpm build` 三层静态校验 + 手动 QA。本项目 web 端不跑单元测试。

### 手动冒烟

1. 不声明 `_meta.ui` 的工具 → 默认渲染零变化（D-09 零回归）
2. `target=inline` → iframe 流式出现；无标识条
3. `target=preview` → 自动打开右侧；关闭面板后工具头条标识条可唤回
4. iframe 点击三按钮 → addContext pill 出现、appendInput 追加、sendMessage 提交
5. 切主题 → iframe 内容响应
6. 切会话 → 旧 iframe 不再影响新会话

## 安全边界

- iframe `sandbox="allow-scripts"`（不加 `allow-same-origin`、不加 `allow-forms`）
- 所有 postMessage 三重校验（event.source / sessionId / action 白名单）
- `sendMessage` 强制 `navigator.userActivation.isActive`
- `_meta` 在 host 层 sanitize（on_entry mutate conversation + jsonl；on_event 二次 sanitize 给流式投影），LLM 和历史存储都不含 HTML 负载
- 切会话清理 `ui-bridge-store` 的 per-session 状态

## 遵守的 CLAUDE.md 约束

- Zustand selector 拆原子，禁止返回新对象（ChatInput、AssistantTurnBlock 均原子订阅）
- Python 单文件 < 900 行（`_tool_ui.py` helper 专为此拆出）
- 文案业务语言，避免暴露协议细节给终端用户
- React 禁止滥用 `useEffect`/`useRef`，iframe message 监听用 `useEffectEvent` 读取最新闭包值
