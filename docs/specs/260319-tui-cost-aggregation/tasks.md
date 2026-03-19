# 实施计划

- [x] 1. 在 pi-shim.ts 中导出 SessionStats 类型
  - _需求：需求 1_

- [x] 2. 在 types.ts 中定义 AgentStats 和 AggregatedStats 接口
  - _需求：需求 1_

- [x] 3. 在 AgentManager 中新增 getAggregatedStats() 方法
  - 遍历所有 agent session，汇总 stats
  - _需求：需求 1_

- [x] 4. 在 index.ts 中注册 /cost TUI 命令
  - 调用 manager.getAggregatedStats()
  - 格式化输出汇总和 per-agent 明细（含 cache 信息）
  - _需求：需求 1_
