# 技术设计

## 架构概览

本次变更仅涉及前端消费工具结果，不新增后端事件类型。链路如下：

```mermaid
flowchart LR
    ToolResult["tool result JSON"] --> Parse["_meta.ui.resourceUri 解析"]
    Parse -->|命中| SocketSideEffect["socket.ts 副作用"]
    SocketSideEffect --> Push["pushArtifact({ type: 'url' })"]
    Push --> Preview["PreviewPanel / IframePreview"]
    Parse --> ToolHeader["ToolCallBlock 预览按钮"]
```

## 设计要点

### 1. 协议字段

- 资源 URI：`_meta.ui.resourceUri`
- 可选标题：`_meta.ui.title` 或 `_meta.ui.resourceTitle`

### 2. 解析入口

新增纯函数 `extractToolResultPreview(result?: string | null)`，负责：

- 解析工具结果字符串为 JSON
- 兼容常见外层包装（顶层 / `result` / `data`）
- 从候选对象里读取 `_meta.ui.resourceUri`

### 3. 自动打开逻辑

在 `web/packages/core/src/api/socket.ts` 的 `_applyProjectionSideEffects()` 中：

- 遍历当前 turn 的 tool calls
- 如果某个 tool result 提供 `_meta.ui.resourceUri`，则调用 `pushArtifact({ type: "url" })`
- 使用 `tool-preview:${toolCall.id}` 作为 key
- 用 `Map` 记录同一 tool call 最近一次打开过的 URI，避免流式 patch 重复开标签

### 4. 手动打开逻辑

在 `ToolCallBlock` 中：

- 如果 tool result 含 `_meta.ui.resourceUri`，显示“预览”按钮
- 点击后复用同样的 `pushArtifact({ type: "url" })` 逻辑

## 涉及文件

| 文件 | 变更 |
|------|------|
| `web/packages/core/src/lib/tool-result-preview.ts` | 调整为 `_meta.ui.resourceUri` 协议解析 |
| `web/packages/core/src/api/socket.ts` | 自动打开 preview iframe tab |
| `web/packages/core/src/components/chat/ToolCallBlock.tsx` | 增加手动“预览”按钮 |

## 测试策略

- `cd web && pnpm -r run typecheck`
- `cd web && pnpm exec biome lint packages/core/src/api/socket.ts packages/core/src/components/chat/ToolCallBlock.tsx packages/core/src/lib/tool-result-preview.ts`
- `cd web && pnpm -r run build`

## 风险

- 外部 URI 可能被目标站点的 iframe 安全策略拦截，这属于资源源站限制，不属于前端协议解析错误。
- 当前仅实现 URI 预览，不包含 `_meta.ui.resourceHTML` 的交互桥接能力。
