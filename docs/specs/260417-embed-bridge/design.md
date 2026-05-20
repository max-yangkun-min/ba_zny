# 嵌入式智能体双向通信协议 — 技术设计

## 架构概览

桥通道分为两段：

1. **后端剥离段（host 层）**：工具返回 JSON 中若含 `_meta.bridge`，沿用 `_meta.ui` 的同款处理模式——在 `on_entry` 回调拦截 tool message，extract + sanitize content，落一条独立 history entry（`kind: "tool_bridge"`），emit 一个事件（`loop:tool_bridge`），projection 把它 attach 到对应 assistant turn 的 blocks。
2. **前端分发段（web 层）**：收到含 bridge block 的 projection 时触发 side effect：若 `window.parent !== window`，向 `window.parent` postMessage 转发，同时把该 block 从 chat 渲染与 preview artifact 推送路径中排除。Inbound 监听挂到 `window`，消息同构到 resource-bridge 现有 `addContext/appendInput/sendMessage` 分发器。

```mermaid
sequenceDiagram
  participant Tool
  participant Host as host/on_entry
  participant Proj as projection/builder
  participant WS as SocketBridge
  participant Web
  participant Parent

  Tool->>Host: tool message content (含 _meta.bridge)
  Host->>Host: extract → sanitize content
  Host->>Host: 落 tool_bridge history entry
  Host-->>Proj: emit loop:tool_bridge
  Proj->>WS: turn:patch (含 bridge block)
  WS->>Web: turn projection
  Web->>Web: detect iframe
  Web-->>Parent: window.parent.postMessage({__bladeBridge, action, payload}, "*")
  Parent-->>Web: window.postMessage(同构消息)
  Web->>Web: resourceBridgeDispatch → UiBridgeStore
```

## 协议规格

### 方向与 action 空间（不对称）

| 方向 | direction 值 | action 空间 | 校验位置 | 非法 action 处理 |
|---|---|---|---|---|
| agent → host | `"agent-to-host"` | **开放字符串**，业务方约定 | 不校验 | 不适用（客户代码自行分发） |
| host → agent | `"host-to-agent"` | **白名单**：`addContext` / `appendInput` / `sendMessage` | web 入口监听器 | 静默忽略 |

**设计原则**：桥两端的消费方不同，约束强度也不同。outbound 消费方是客户代码（无法预知动作空间），inbound 消费方是本项目前端（每个 action 必须有对应实现）。这是 D-02 / D-02b 的核心不对称。

### 消息信封（双向同构）

```
{
  __bladeBridge: true,
  direction: "agent-to-host" | "host-to-agent",
  action: string,
  payload: unknown,
  meta?: { sessionId?: string; toolCallId?: string; timestamp?: number }
}
```

- **`__bladeBridge`**：magic flag，用于 `window.message` 监听器判别。
- **`direction`**：调试辅助，不参与分发。
- **`action`/`payload`**：完全由业务双方约定。
- 兼容性：保留 `__resourceBridge` 协议识别（现有 `ResourceIframe` 内嵌场景），但对外文档只推荐 `__bladeBridge`。

## 数据流细节

### Host 侧（新增 `_meta.bridge` 通道）

- 新增 `host/_tool_bridge_meta.py`：`extract_tool_bridge_payload(output: str) -> (sanitized, bridge_list | None)`。结构完全镜像 `_tool_ui_meta.py`，但输出是 list（一次调用允许返回多个 bridge 事件），字段仅校验 `{action: str, payload?: any}`。
- 改 `host/orchestrator/chat.py` 的 `on_entry`：在现有 `_meta.ui` 剥离之后再串一轮 `_meta.bridge` 剥离；每个 bridge payload 落一条 history entry `{kind: "tool_bridge", tool_call_id, bridge}`；emit `loop:tool_bridge` 事件。不推进 `branch_tip`（与 tool_ui 一致？不，tool_ui 已改为推进。对齐当前 tool_ui 行为：推进 branch_tip）。
- 改 `host/projections/builder.py` + 新增 `host/projections/_tool_bridge.py`：`on_event` 响应 `loop:tool_bridge`，attach `ContentBlock(type="tool_bridge", content=bridge)` 到对应 assistant turn。`from_history` 同构支持。
- `host/projections/types.py` 的 `ContentBlockType` 枚举增 `"tool_bridge"`。

### Web 侧

- 新增 `web/packages/core/src/lib/parent-bridge.ts`：
  - `isInsideIframe()`: `typeof window !== "undefined" && window.parent !== window`。
  - `postToParent(msg)`: 仅在 iframe 内时调用 `window.parent.postMessage(msg, "*")`，try/catch 静默失败。
  - `attachHostBridgeListener(getSessionState)`: 在 `window` 挂 `message` 监听器，识别 `__bladeBridge || __resourceBridge`（兼容），转 `resourceBridgeDispatch`。
- 改 `web/packages/core/src/api/socket.ts` 的 `_applyProjectionSideEffects`：扫 `tool_bridge` block → 组装信封 → `postToParent`。该 block 不走 artifact 推送路径。
- 改 `web/packages/core/src/components/chat/AssistantTurnBlock.tsx`：`tool_bridge` block 不渲染（return null）。
- 改 `web/apps/web/src/main.tsx`（或紧邻 App 根的入口）：启动时调用 `attachHostBridgeListener`。
- `web/packages/core/src/schemas/projection.ts`、`schemas/message.ts`：加 `tool_bridge` block 类型。

### 本地不渲染的剔除点

| 路径 | 动作 |
|---|---|
| `AssistantTurnBlock` block 分发 | `tool_bridge` 返回 null |
| `socket.ts` artifact 推送 | `tool_bridge` 不触发 `pushArtifact` |
| tool message content | host sanitize 已剥离 |

## 文件清单

新增：
- `host/src/blade_agent/host/_tool_bridge_meta.py`
- `host/src/blade_agent/host/projections/_tool_bridge.py`
- `web/packages/core/src/lib/parent-bridge.ts`
- `docs/embed-bridge-protocol.md`
- `examples/embed/host-demo.html`
- `tests/test_tool_bridge_meta.py`

改动：
- `host/src/blade_agent/host/orchestrator/chat.py`（on_entry 串 bridge 剥离）
- `host/src/blade_agent/host/projections/builder.py`（on_event 分发 loop:tool_bridge）
- `host/src/blade_agent/host/projections/types.py`（枚举新增）
- `web/packages/core/src/api/socket.ts`（side effects 转发）
- `web/packages/core/src/components/chat/AssistantTurnBlock.tsx`（tool_bridge 不渲染）
- `web/packages/core/src/schemas/projection.ts` + `schemas/message.ts`
- `web/apps/web/src/main.tsx`（挂 window listener）
- `web/packages/core/src/index.ts`（导出）

## 关联决策

所有实现决策索引见 requirements.md 的 D-01 .. D-09。

## 测试策略

- **host**：`tests/test_tool_bridge_meta.py` 覆盖 top-level / nested `.result` / nested `.data` 三种位置的提取、非法结构回退、剥离后 content 不含 `_meta`。
- **host 集成**：`tests/test_host_history.py` 扩展：tool message 同时含 `_meta.ui` 与 `_meta.bridge` 时两者互不干扰，jsonl 持久化后都被剥离。
- **web**：`parent-bridge.test.ts` 覆盖 `window.parent === window` 静默、postMessage 异常 catch、`__bladeBridge` 与 `__resourceBridge` 双识别。
- **端到端**：打开 `examples/embed/host-demo.html`（用 `<iframe src="http://localhost:5927/...">`），在 demo 里模拟"画圈送上下文"+"收 highlight"。

## 安全考虑

- 当前 `targetOrigin = "*"` 在 MVP 阶段可接受（工具返回值由我方 skill 作者产出，payload 不含敏感凭据；宿主页可能不可信但我们不暴露权限给它）。D-06 保留未来通过 URL 参数加白名单的演进路径。
- Inbound 端强制 action 白名单校验（见"方向与 action 空间"表），复用 `resource-bridge.ts` 的 `BRIDGE_ACTIONS`。白名单外消息静默忽略，防止宿主页误注入或未来协议歧义。
- 不透传任何浏览器凭据（无 cookie、无 token 下传）。

## 风险与边界

- **风险 1**：宿主页未实现监听时 postMessage 看似"丢失"，用户困惑。缓解：文档明确"fire and forget"语义，调试时通过浏览器 devtools 的 Event listeners 排查。
- **风险 2**：skill 作者滥用 bridge 做本应 UI 渲染的事。缓解：协议文档明确 `_meta.ui` 与 `_meta.bridge` 的职责边界。
- **边界外**：不做 request/response（RPC）语义，只做 fire-and-forget 事件。日后若需回执，再叠一层 correlationId。
