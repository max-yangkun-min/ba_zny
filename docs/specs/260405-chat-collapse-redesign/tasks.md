# 实施计划

- [x] 1. Bash/BgBash description 必填
  - `host/src/blade_agent/host/tool_host/bash.py`: Bash 的 required 从 `["command"]` 改为 `["command", "description"]`
  - 同文件 BgBash 的 required 从 `["command"]` 改为 `["command", "description"]`
  - 修复所有因 description 必填导致的测试失败（补充 description 参数）
  - _需求：需求 5_

- [x] 2. display-utils 工具展示文案和摘要平铺
  - `getToolDisplayLabel`: RunSkillTool 改为 `调用技能：{display_name}`；Bash 改为 `执行命令行操作：{description}`；BgBash 改为 `后台执行：{description}`
  - `summarizeToolCalls`: RunSkillTool/Bash/BgBash 不聚合，每个生成独立 tag；Agent 类型跳过
  - _需求：需求 2、需求 3_

- [x] 3. MessageList 计算 isLastTurn 并传递
  - 计算 lastTurnKey：从后往前扫描 renderBlocks，遇到 assistant_turn 返回其 key，遇到 user message 返回 null
  - 将 `isLastTurn={block.key === lastTurnKey}` 传给 AssistantTurnBlock
  - _需求：需求 1_

- [x] 4. AssistantTurnBlock 折叠逻辑重写
  - 新增 `isLastTurn` prop
  - autoExpanded 新逻辑：`forceExpanded || hasErrorTool || hasQuestionTool || (isLastTurn && sessionStatus === "waiting_for_input") || isLastTurn`
  - 折叠态渲染 summaryAgentToolCalls（从 summaryMessages 中提取 Agent 工具调用，渲染 AgentLoopBlock）
  - _需求：需求 1、需求 2_

- [x] 5. AgentLoopBlock 卡片重新设计
  - 运行中：卡片样式，标题行（🤖 + description）+ 操作列表（✓ 已完成 / ⟳ 运行中）
  - 完成：紧凑卡片，标题行（✅ + description）+ 操作摘要（inline 平铺，· 分隔）
  - 错误/中断：⚠️ + description + 状态文字，红色/琥珀色边框
  - 点击展开保持现有展开逻辑
  - 操作名称使用 getToolDisplayLabel() 获取
  - _需求：需求 4_

- [x] 6. Lint + TypeScript 检查 + Python 测试
  - `cd web && pnpm lint && pnpm typecheck`
  - `uv run pytest tests/`
  - _需求：全部_
