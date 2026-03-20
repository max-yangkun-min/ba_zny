# 技术设计

## 架构概览

TS Server（Hono + Socket.IO）的核心事件流和 REST API 已与 Python Server 高度一致。本次改动聚焦在 TS Bridge 层补齐两类缺失事件：

```
AgentSession events (pi-mono)
  ↓
bridge.ts  ←── 改动集中在这里
  ↓
Socket.IO → Web 前端（零改动）
```

## 需要修改的文件

| 文件 | 改动 | 说明 |
|------|------|------|
| `pi-prototype/src/server/bridge.ts` | 新增 | `tool_execution_start` 监听 + artifact 事件发射 |
| `pi-prototype/src/server/app.ts` | 小改 | `planning:phase` 事件中追加 `task:synced` |

## 改动 1：Artifact 事件（bridge.ts）

### 机制

pi-mono 的 `AgentSession.subscribe()` 会发出：
- `tool_execution_start` — 包含 `toolCallId`, `toolName`, `args`（工具参数）
- `tool_execution_end` — 包含 `toolCallId`, `toolName`, `result`, `isError`

**方案**：在 bridge 中用 `Map<toolCallId, args>` 缓存 `tool_execution_start` 的 args，在 `tool_execution_end` 时查找匹配的 args，根据 `toolName` 判断是否为 Write/Edit 工具，成功时发出 artifact 事件。

### Artifact 事件 payload

```typescript
// artifact:created (Write 工具)
{
  session_id: string
  file_path: string          // args.file_path
  content_type: string       // 根据扩展名推断
  title: string              // basename(file_path)
  content: string            // 文本文件: args.content; 二进制: ""
}

// artifact:updated (Edit 工具)
{
  session_id: string
  file_path: string
  content_type: string
  title: string
  content: string            // 文本文件: 完整文件内容（需读取）或 ""; 二进制: ""
  old_string: string         // args.old_string
  new_string: string         // args.new_string
}
```

### content_type 推断逻辑

```typescript
function inferContentType(filePath: string): string {
  const ext = extname(filePath).toLowerCase()
  if (ext === ".md") return "markdown"
  if (ext === ".html" || ext === ".htm") return "html"
  if ([".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp"].includes(ext)) return "image"
  if (ext === ".pdf") return "pdf"
  return "file"
}
```

### 工具名匹配

pi-mono 的内置工具名需确认。根据代码分析，Write 工具名为 `"Write"` 或 `"write"`，Edit 工具名为 `"Edit"` 或 `"edit"`。使用 case-insensitive 匹配。

## 改动 2：task:synced 事件（app.ts）

### 机制

`planning:phase` 事件在 `app.ts:handleSessionManagerEvent()` 中处理。当 `phase === "executing"`（规划退出）时，读取 session workspace 下的 `plan.yaml`，解析为 PlanStep[]，映射为前端 Task 格式，发出 `task:synced` 事件。

### PlanStep → Task 映射

```typescript
// PlanStep (pi-prototype)
{
  id: string
  title: string
  skill: string
  skillId?: string
  status: "pending" | "running" | "completed" | "failed"
  dependsOn: string[]
  steps: PlanStep[]  // 递归嵌套
}

// Task (前端期望)
{
  id: string           // step.id
  goal: string         // step.title
  skills: string[]     // [step.skill]
  depends_on: string[] // step.dependsOn
  status: "pending"    // 固定为 pending（暂不追踪）
  result_summary: ""   // 空字符串
  number: string       // 序号如 "1", "1.1"
}
```

需要展平嵌套的 steps 并生成层级编号（如 "1", "1.1", "1.2", "2"）。

### 触发位置

在 `app.ts` 的 `handleSessionManagerEvent()` 中，当 `event.type === "planning:phase"` 且 `event.phase === "executing"` 时：

```typescript
// 现有: emit planning:exit
// 新增: 读取 plan.yaml → 发出 task:synced
```

## 测试策略

- 手动测试：启动 TS Server + Web 前端，执行一次包含文件操作的对话，验证 Artifact 面板
- 手动测试：执行一次规划模式流程，验证 Task 面板
- 现有 `server-socket.test.ts` 可扩展覆盖新事件
