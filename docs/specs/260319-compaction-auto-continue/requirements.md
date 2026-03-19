# 需求文档

## 简介

修复 pi-prototype 中 auto-compaction 后 agent 停止执行的问题。pi-mono 的 threshold compaction（`willRetry=false`）完成后，如果没有 queued messages，session 会直接 idle 等待用户输入。pi-prototype 需要在 extension 层监听 `auto_compaction_end` 事件，自动注入 continuation prompt 使 agent 恢复执行。

## 背景

- pi-mono 的 `_runAutoCompaction()` 有两种模式：
  - **Overflow**（`willRetry=true`）：LLM 请求因 context overflow 失败，compaction 后自动 `agent.continue()` 重试 — 此场景已正常工作
  - **Threshold**（`willRetry=false`）：context 达到阈值主动压缩，仅在有 queued messages 时才 `continue()`，否则 idle — 此场景需要修复
- pi-prototype 目前没有监听任何 `auto_compaction` 事件
- 修复层级：在 pi-prototype 的 extension 层，不修改 pi-mono

## 需求

### 需求 1 - Compaction 后自动继续执行

**用户故事：** 作为 pi-prototype 的用户，我想要在 threshold compaction 完成后 agent 能自动恢复执行，以便长任务可以无中断地完成。

#### 验收标准

1. 当 auto-compaction 完成且 `willRetry=false` 时，pi-prototype 应该自动向 session 发送 continuation prompt（如 `session.prompt("继续执行未完成的任务")`），使 agent 继续执行
2. 当 `willRetry=true` 时（overflow 场景），不需要额外处理，因为 pi-mono 已自动重试
3. continuation prompt 的内容为固定文本
4. 无论是用户主动对话还是 agent 自主执行长任务，compaction 后的行为应保持一致：始终自动继续
5. 自动继续行为不应影响 pi-mono 已有的 compactionQueue 机制
