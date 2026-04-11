# 技术设计：resourceHTML 与智能体交互桥

## 架构概览

```
iframe (resourceHTML)
  │ window.parent.postMessage({ __resourceBridge: true, action, payload })
  ▼
ResourceHtmlIframe / ResourceHtmlPreview
  │ message event listener (校验 event.source === iframeRef.contentWindow)
  ▼
resourceBridgeDispatch(sessionId, action, payload)
  │
  ├─ setInput    → sessionStore.setRewindDraft(sessionId, text)
  ├─ appendInput → sessionStore.appendDraftText(sessionId, text)
  ├─ addContext   → sessionStore.addPendingContext(sessionId, {label, content})
  └─ sendMessage  → getSocket().send(sessionId, text)
```

## 关键设计

### 1. 消息分发函数 `resourceBridgeDispatch`

**文件**: `web/packages/core/src/lib/resource-bridge.ts`（新建）

纯函数，接收 `sessionId`、`action`、`payload`，调用对应 store 方法。不含任何 React 逻辑，方便 inline iframe 和 preview iframe 共用。

```typescript
export function resourceBridgeDispatch(
  sessionId: string,
  action: string,
  payload: Record<string, unknown>,
): void
```

校验逻辑：
- `setInput`/`appendInput`/`sendMessage`: `payload.text` 必须是非空字符串
- `addContext`: `payload.content` 必须是非空字符串，`payload.label` 可选
- `sendMessage`: 额外检查 `isStreaming` 状态，streaming 时忽略

### 2. session store 扩展

**文件**: `web/packages/core/src/stores/session-store.ts`

新增状态和方法：

```typescript
// 新增状态
pendingContexts: Record<string, PendingContext[]>

// 新增类型
interface PendingContext {
  id: string       // crypto.randomUUID()
  label: string
  content: string
}

// 新增方法
addPendingContext(sessionId: string, ctx: { label?: string; content: string }): void
removePendingContext(sessionId: string, contextId: string): void
clearPendingContexts(sessionId: string): void
```

### 3. ChatInput 集成

**文件**: `web/packages/core/src/components/chat/ChatInput.tsx`

- 订阅 `pendingContexts[activeSessionId]`
- 在附件区域渲染 pending contexts（pill 样式，显示 label，可移除）
- `handleSubmit` 时将 pending contexts 转为 `MessageContentPart[]`（`{ type: "text", text: "[上下文: label]\ncontent" }`），合并到 message content 中
- 发送后清空 pending contexts

### 4. iframe 消息监听

**文件**: `web/packages/core/src/components/chat/ResourceHtmlIframe.tsx`（已存在，修改）

在现有 `handleMessage` 中增加 `__resourceBridge` 消息的处理，校验 `event.source` 后调用 `resourceBridgeDispatch`。需要从 props 或 context 获取 `sessionId`。

**文件**: `web/apps/web/src/components/preview/ResourceHtmlPreview.tsx`（已存在，修改）

同样添加 message listener + dispatch。preview iframe 需要知道当前 sessionId（从 `useSessionStore` 获取）。

### 5. Props 变更

`ResourceHtmlIframe` 需要新增 `sessionId` prop：

```typescript
// 之前
export function ResourceHtmlIframe({ html }: { html: string })

// 之后
export function ResourceHtmlIframe({ html, sessionId }: { html: string; sessionId: string })
```

`ToolCallBlock` 已有 `resolvedSessionId`，传递即可。

## 涉及文件清单

| 文件 | 变更类型 |
|------|---------|
| `web/packages/core/src/lib/resource-bridge.ts` | 新建 - 分发函数 |
| `web/packages/core/src/stores/session-store.ts` | 修改 - 添加 pendingContexts |
| `web/packages/core/src/components/chat/ResourceHtmlIframe.tsx` | 修改 - 添加 bridge 监听 + sessionId prop |
| `web/packages/core/src/components/chat/ToolCallBlock.tsx` | 修改 - 传递 sessionId 给 ResourceHtmlIframe |
| `web/packages/core/src/components/chat/ChatInput.tsx` | 修改 - 消费 pendingContexts，渲染 + 发送 |
| `web/apps/web/src/components/preview/ResourceHtmlPreview.tsx` | 修改 - 添加 bridge 监听 |

## 安全考虑

- iframe sandbox 保持 `allow-scripts`（无 `allow-same-origin`），iframe 无法直接读取父页面 DOM/localStorage
- 所有 postMessage 通过 `event.source === iframeRef.contentWindow` 校验来源
- `sendMessage` 在 streaming 时被忽略，防止重复触发
- payload 字段做类型校验，无效消息静默忽略
