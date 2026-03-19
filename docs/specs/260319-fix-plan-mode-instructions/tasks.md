# 实施计划

- [x] 1. 新增辅助函数：buildPhaseReminder、appendReminder、scanDownloadedSkills、mergeSkillIds、buildExecutionStartMessage
  - `buildPhaseReminder(phase, downloadedSkillIds)`: 根据阶段和已下载技能构建 system-reminder 文本
  - `appendReminder(message, reminder)`: 将 reminder 追加到 user message 的 content（兼容 string 和 ContentBlock[] 格式）
  - `scanDownloadedSkills(sessionDir)`: 扫描 skillsDir 目录，反推 skill_id 列表
  - `mergeSkillIds(existing, added)`: 合并去重 skill_id
  - `buildExecutionStartMessage(downloadedSkillIds)`: 构建执行开始的 user message 文本
  - _需求：需求 1, 需求 3_

- [x] 2. 修改 context hook：过滤旧消息 + 注入当前阶段指令
  - 保留现有的旧消息过滤逻辑，新增 PLAN_TRANSIENT_MESSAGE_TYPES 过滤一次性 steer 消息
  - 过滤后找到第一条 user message，调用 appendReminder 注入阶段指令
  - _需求：需求 1_

- [x] 3. 新增 downloadedSkillIds 状态变量 + 修改 confirm_plan 逻辑
  - 在 extension 闭包内新增 `let downloadedSkillIds: string[] = []`
  - confirm_plan 确认后更新 downloadedSkillIds
  - confirm_plan 结果文本列出实际下载的 skill_id
  - 新增 steer 消息引导模型结束当前轮
  - 新增 `pendingExecutionStart` flag，在 agent_end 事件中通过 sendUserMessage 触发全新 prompt 循环（不使用 followUp）
  - agent_end handler 检查 abort 状态，用户取消时不自动启动执行
  - _需求：需求 2, 需求 3_

- [x] 4. 修改 session_start：恢复已下载技能列表
  - 当 phase 恢复为 executing 时，调用 scanDownloadedSkills 填充 downloadedSkillIds
  - _需求：需求 3_

- [x] 5. 测试
  - 使用 tmux e2e 测试，提示词："帮我制定一个打击敌方舰队的多轴打击方案"
  - 验证 confirm_plan 后进入执行阶段，模型成功调用 list_skill_tools 和 run_skill_tool
  - 通过 debug log 确认 executingToolNames 包含 17 个工具（含 list_skill_tools、run_skill_tool）
  - _需求：需求 1, 需求 2, 需求 3_
