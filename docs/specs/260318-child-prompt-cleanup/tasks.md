# 实施计划

- [x] 1. 新增 `makeChildAgentUserMessage()` 函数
  - 接收 `task` 和 `skillContent` 两个参数
  - skill 非空时用 `<system-reminder>` 包裹，前缀引导语
  - skill 为空时只返回 task
  - _需求：需求 2, 需求 3_

- [x] 2. 精简 `makeChildAgentPrompt()` 签名
  - 移除 `task` 和 `skillContent` 参数，只保留 `workDir`
  - 移除 `## 你的任务` 和 `## 技能参考` 段落
  - _需求：需求 2, 需求 3_

- [x] 3. 修改 `createChildAgent()` 调用链
  - 更新 `makeChildAgentPrompt()` 调用，只传 `workDir`
  - 用 `makeChildAgentUserMessage()` 构造 user message 传入 `#runAgent()`
  - _需求：需求 2, 需求 3_

- [x] 4. 禁止 AGENTS.md 注入
  - 在 `#createAgentRecord()` 的 `DefaultResourceLoader` 配置中添加 `agentsFilesOverride: () => ({ agentsFiles: [] })`
  - 对根智能体和子智能体同时生效
  - _需求：需求 1_

- [x] 5. 构建验证
  - `pnpm build` 通过
  - _需求：所有_
