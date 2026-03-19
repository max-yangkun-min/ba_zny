# 实施计划

- [ ] 1. 在 `pi-prototype/src/index.ts` 中添加 `auto_compaction_end` 事件监听
  - 在 `session` 创建后添加 `session.subscribe()` 调用
  - 当 `willRetry=false && !aborted && result` 时调用 `session.followUp("继续执行未完成的任务")`
  - _需求：需求 1_

- [ ] 2. （可选）在 `pi-prototype/src/pi-shim.ts` 中导出 `AgentSessionEvent` 类型
  - 用于类型安全
  - _需求：需求 1_
