# 需求文档：resourceHTML 与智能体交互桥

## 简介

工具返回的 `_meta.ui.resourceHTML` 渲染在 iframe 中，目前是纯展示。需要让 iframe 内的 HTML 能通过 postMessage 向主应用发送事件，实现与智能体的交互。

## 关键决策

- **D-01**: 通信协议使用 `window.postMessage`，iframe sandbox 为 `allow-scripts`（无 `allow-same-origin`），通过 `event.source` 校验消息来源
- **D-02**: 支持 4 种操作：`setInput`（替换输入框文本）、`appendInput`（追加文本）、`addContext`（添加纯文本上下文附件）、`sendMessage`（直接发送消息）
- **D-03**: `addContext` 仅支持纯文本形式，以 text content part 附加到消息中，不走文件上传流程
- **D-04**: 复用现有 session store 的 draft 机制处理 setInput/appendInput；新增 `pendingContexts` 队列处理 addContext
- **D-05**: `sendMessage` 通过 `getSocket().send()` 直接发送，不经过输入框

## 需求

### 需求 1 - postMessage 事件协议

iframe HTML 通过 `window.parent.postMessage(event, '*')` 发送事件，事件格式：

```typescript
interface ResourceBridgeEvent {
  __resourceBridge: true  // 标识符，用于过滤
  action: "setInput" | "appendInput" | "addContext" | "sendMessage"
  payload: {
    text?: string           // setInput / appendInput / sendMessage 的文本内容
    label?: string          // addContext 的显示标签
    content?: string        // addContext 的文本内容
  }
}
```

#### 验收标准

1. 当 iframe 发送符合协议的 postMessage 时，主应用应正确识别并处理
2. 当 postMessage 来源不是已注册的 resource iframe 时，应忽略该消息
3. 当 payload 缺少必要字段时，应静默忽略

### 需求 2 - setInput / appendInput

#### 验收标准

1. 当收到 `setInput` 事件时，输入框内容应被替换为 `payload.text`
2. 当收到 `appendInput` 事件时，`payload.text` 应追加到输入框现有内容之后
3. 操作完成后，输入框应获得焦点

### 需求 3 - addContext

#### 验收标准

1. 当收到 `addContext` 事件时，一条纯文本上下文应出现在输入框的附件区域
2. 上下文应显示 `payload.label`（或默认标签），用户可手动移除
3. 发送消息时，上下文内容应以文本形式包含在 MessageContent 中

### 需求 4 - sendMessage

#### 验收标准

1. 当收到 `sendMessage` 事件时，消息应直接发送给智能体，不需要用户手动点击发送
2. 发送的消息内容为 `payload.text`
3. 当会话处于 streaming 状态时，应忽略 sendMessage 请求
