# 实施计划

- [x] 1. 后端 `ask_user_impl` 增加类型校验和自动修正
  - 在 `core/src/blade_agent/core/executor/tools.py` 的 `ask_user_impl` 函数中，增加 `questions` 类型检查
  - 如果是字符串，尝试 `json.loads` 解析；如果不是数组，返回错误
  - _需求：需求 1_

- [x] 2. 前端 `parseAskUserQuestion` 增加双重解析容错
  - 在 `web/packages/core/src/components/chat/AskUserQuestionBlock.tsx` 的 `parseAskUserQuestion` 中，若 `questions` 为字符串则二次解析
  - _需求：需求 2_

- [x] 3. Plan 模式解析复用 `parseAskUserQuestion`
  - 在 `web/packages/core/src/components/plan/parse-plan-messages.ts` 中，替换内联解析为调用 `parseAskUserQuestion`
  - _需求：需求 2_
