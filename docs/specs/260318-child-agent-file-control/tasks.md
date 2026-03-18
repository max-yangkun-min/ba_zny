# 实施计划

- [x] 1. 删除 `createChildAgentExtension()` 函数及其调用
  - 删除 `agent-manager.ts` 中的 `createChildAgentExtension()` 函数定义（第 551-589 行）
  - 删除 `#createAgentRecord()` 中调用 `createChildAgentExtension` 的代码（第 407-409 行）
  - 清理不再需要的辅助函数：`extractToolResults()`、`isWriteTool()`、`toolResultTargetsFile()`
  - _需求：需求 1_

- [x] 2. 在子智能体提示词中添加文件白名单和终止指令
  - 在 `prompts.ts` 的 `makeChildAgentPrompt()` 的"执行规则"部分添加文件白名单限制
  - 添加终止指令：完成后立即结束，禁止生成额外文档
  - _需求：需求 2_

- [ ] 3. TypeScript 编译验证
  - 运行 `cd pi-prototype && pnpm build` 确保无类型错误
  - _需求：需求 2, 需求 3_

- [ ] 4. 实际运行子智能体验证
  - 启动一次子智能体任务，检查输出文件是否符合白名单
  - _需求：需求 3_
