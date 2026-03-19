# 需求文档

## 简介

修复 pi-prototype 中 MiniMax-2.5 模型在规划/执行模式下的三个行为异常（Issue #160）。根因是阶段指令被 context hook 过滤、confirm_plan 后同轮工具集未切换、以及已下载技能信息缺失。

## 需求

### 需求 1 - 阶段指令可见性

**用户故事：** 作为使用 MiniMax-2.5 的用户，我想要模型在规划阶段明确知道目标是写 plan，以便它不会跳过规划直接执行。

#### 验收标准

1. 当处于规划阶段时，LLM 收到的 messages 中应该包含规划阶段指令（"使用 write_plan 写入计划"、"最终目标是调用 confirm_plan"等）
2. 当处于执行阶段时，LLM 收到的 messages 中应该包含执行阶段指令（"使用 list_skill_tools 查看可用工具"等）
3. 阶段指令应以 `<system-reminder>` 标签包裹，注入到第一条 user message 的内容之后
4. 旧的阶段指令消息（来自前几轮 before_agent_start）仍应被过滤，避免上下文膨胀

### 需求 2 - confirm_plan 后轮次切换

**用户故事：** 作为用户，我想要 confirm_plan 确认后模型立即开始用执行工具工作，而不是在同一轮内用规划工具做无效操作。

#### 验收标准

1. 当 confirm_plan 完成且用户确认后，系统应该通过 steer 消息引导模型结束当前回复
2. 当 agent loop 结束后，系统应该通过 `agent_end` 事件 + `sendUserMessage` 触发全新的 prompt 循环（不使用 followUp，因其在同一 runLoop 内执行，tools context 不刷新）
3. 新 prompt 循环中模型应该拥有完整的执行工具集（包括 list_skill_tools、run_skill_tool 等）
4. 当用户 abort 了当前轮（ESC / chat:stop）时，系统不应该自动启动执行阶段

### 需求 3 - 已下载技能信息

**用户故事：** 作为使用多技能方案的用户，我想要模型知道哪些技能已被下载，以便它不会重复搜索或下载。

#### 验收标准

1. 当处于执行阶段时，阶段指令中应该列出所有已下载的 skill_id
2. 每个已下载技能应该附带使用提示：`list_skill_tools("skill_id") 查看可用工具`
3. confirm_plan 的结果文本中应该列出实际下载的 skill_id 列表（不仅仅是数量）
