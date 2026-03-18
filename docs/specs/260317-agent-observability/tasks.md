# 实施计划

- [x] 1. 重构 Langfuse extension — trace 树结构
  - 共享 session ID（per AgentManager）
  - 根 agent 创建 trace，子 agent 在父 trace 下创建 span
  - 传递 parentObservationId 实现嵌套
  - _需求：需求 2_

- [x] 2. 修复 LLM input 捕获
  - 使用 `context` 事件获取完整 messages 数组
  - `before_provider_request` 作为 fallback
  - 确保 generation 记录 input + output + usage + model
  - _需求：需求 3_

- [x] 3. 修改系统提示词 — 强制 spawn
  - ROOT_AGENT_PROMPT 中增加"多阶段任务必须 spawn 子智能体"指令
  - _需求：需求 1_

- [ ] 4. 端到端验证
  - 用三阶段五步骤 prompt 运行
  - 验证 Langfuse 中 trace 树结构
  - 验证 LLM input/output 完整性
  - _需求：需求 1, 2, 3_
