# 技术设计

## 问题根因

pi-mono 的 `AgentSession._runAutoCompaction()` 在 threshold compaction（`willRetry=false`）完成后，检查 `agent.hasQueuedMessages()`：
- 有排队消息 → 调用 `agent.continue()` → agent 自动恢复
- 无排队消息 → **什么都不做** → session idle → InteractiveMode 等待用户输入

pi-prototype 没有监听 `auto_compaction_end` 事件，因此无法在 compaction 后注入 continuation 消息。

## 修复方案

在 `index.ts` 中通过 `session.subscribe()` 监听 `auto_compaction_end` 事件，当 threshold compaction 成功完成时，调用 `session.followUp("继续执行未完成的任务")` 注入 continuation 消息。

### 时序分析

```
_runAutoCompaction():
  1. this._emit({ type: "auto_compaction_end", ... })   ← 同步调用所有 subscribers
     └─ subscriber 调用 session.followUp("继续...")      ← followUp 内部同步调用 agent.followUp() 完成排队
  2. if (this.agent.hasQueuedMessages())                 ← 此时已有排队消息 ✓
       agent.continue()                                  ← agent 自动恢复执行
```

关键点：`session.followUp()` 虽是 `async`，但 `_queueFollowUp()` 内部的 `agent.followUp()` 调用是同步的，消息在 `await` yield 之前就已入队。因此从 subscribe handler（同步）中调用 `session.followUp()` 是安全的——消息会在 `_runAutoCompaction` 的 `hasQueuedMessages()` 检查之前完成排队。

### 为什么用 `followUp` 而非 `prompt` 或 `steer`

- `session.prompt()`: 会启动新的推理循环，在 compaction 执行期间（agent 还在运行）调用会报错
- `session.steer()`: 会中断当前 turn，语义不匹配
- `session.followUp()`: 等待当前 turn 完成后执行，语义正确，且与 pi-mono 的 `hasQueuedMessages()` 机制天然配合

## 需要修改的文件

| 文件 | 修改内容 |
|------|---------|
| `pi-prototype/src/index.ts` | 在 session 创建后添加 `session.subscribe()` 监听 `auto_compaction_end` 事件 |
| `pi-prototype/src/pi-shim.ts` | 导出 `AgentSessionEvent` 类型（可选，用于类型安全） |

## 代码变更

### `pi-prototype/src/index.ts`

在 `createRootSession()` 之后、`InteractiveMode` 创建之前，添加：

```typescript
// Compaction 后自动继续执行
session.subscribe((event) => {
  if (
    event.type === "auto_compaction_end" &&
    !event.willRetry &&
    !event.aborted &&
    event.result
  ) {
    void session.followUp("继续执行未完成的任务")
  }
})
```

## 测试策略

由于 compaction 依赖 pi-mono 内部状态和 LLM 调用，不适合单元测试。验证方式：
1. 启动交互模式，执行长任务触发 compaction，观察是否自动继续
2. 确认 compaction 期间用户输入的消息仍能正常处理

## 风险与边界情况

- **compaction 失败**：`event.result` 为 `undefined` 时不注入 followUp，避免在异常状态下继续
- **compaction 被取消**：`event.aborted` 为 `true` 时不注入，因为用户主动取消了
- **overflow compaction**：`willRetry=true` 时不注入，因为 pi-mono 已自动处理
- **无限循环风险**：不存在。followUp 只是让 agent 继续当前任务，不会递归触发 compaction（除非 context 再次超限，那是正常的二次 compaction）
