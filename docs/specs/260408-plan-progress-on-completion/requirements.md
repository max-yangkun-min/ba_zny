# 需求文档

## 简介

两个 agent loop 体验问题：

1. Agent 完成 plan 中的任务步骤后，plan 节点仍显示"转圈"（running 状态），直到 loop 完全结束后的 `_final_pass` 才有机会更新——且该最终审查不够可靠。需要在 agent 输出总结性文本时（loop 内）额外触发一次 plan 进度审查，并增强 loop 结束时的最终审查可靠性。

2. Agent 超过 100 次工具调用（max_turns）时，静默结束，无任何日志或摘要，之前 100 次调用的信息全部丢失。需要在超限时自动生成包含中断原因和全部工具调用记录的摘要文本。

## 背景

当前 `PlanProgressTracker` 的进度更新仅在以下两个时机触发：

1. **工具执行后**（`schedule_update`）：仅当工具结果标记 `workspace_changed=True` 时触发
2. **Loop 结束时**（`finalize` → `_final_pass`）：做最终状态判断

缺失的场景：agent 在 loop 中完成一个 plan 步骤后输出总结性文本，然后被 Stop hook deny 继续执行下一步骤，或因后台任务继续循环——此时 plan 节点状态不会更新。

## 需求

### 需求 1 - Loop 内文本输出触发 plan 进度审查

**用户故事：** 作为用户，我希望当 agent 完成一个 plan 步骤并输出总结文字后，plan 节点能及时从"转圈"变为"完成"，而不是等到整个对话结束。

#### 关键决策

- **D-01**：完成信号的启发式判定为"长文本（>200 字符）且末尾不以问号结尾"
- **D-02**：直接在 `agent_loop` 的"无 tool call"分支调用 `schedule_update()`，不走 hook 系统
- **D-03**：触发点在 Stop hook 检查之后、background follow-up 检查之后，以及 loop 正常返回之前

#### 验收标准

1. 当 agent 输出文本长度 > 200 字符且末尾非问号时，如果存在 `plan_progress_tracker`，那么系统应该调用 `schedule_update()` 触发进度审查
2. 当 agent 输出短文本（≤200 字符）或以问号结尾时，系统不应触发额外的进度审查
3. 当 loop 因 Stop hook deny 继续时，在 continue 之前如果满足完成信号条件，应先触发进度审查
4. 当 loop 因后台任务 follow-up 继续时，同样在 continue 之前触发进度审查
5. 当 loop 正常返回（completed）时，在返回前触发进度审查（与 `_final_pass` 形成双保险）

### 需求 2 - 增强 loop 结束时的最终审查

**用户故事：** 作为用户，我希望当整个对话结束时，plan 的所有已完成步骤都能准确反映为"完成"状态。

#### 验收标准

1. `_final_pass` 的 prompt 应该更明确地指导 LLM 审查所有 step 的状态，而不仅仅是"做最终状态判断"
2. `_final_pass` 在传入对话上下文中应包含对 agent 最终输出的标注（如"agent 已完成本轮对话，最终输出如下：..."），帮助 LLM 更准确地关联输出与 plan 步骤

### 需求 3 - max_turns 超限时生成工具调用摘要

**用户故事：** 作为用户，当 agent 因超过 100 次工具调用而被中断时，我希望看到中断原因和所有工具调用的记录，而不是信息丢失。

#### 关键决策

- **D-04**：在 loop 执行过程中累积记录每次工具调用的名称和意图（description / 参数摘要）
- **D-05**：超限时生成的摘要文本作为 `AgentLoopResult.output` 返回，替代原来的 `last_output`
- **D-06**：适用于根智能体和所有通过 Agent 工具（fork）唤起的子智能体。子智能体超限时，摘要文本作为该子智能体的 `ToolResult.output` 返回给父智能体
- **D-07**：max_turns 通过环境变量 `AGENT_MAX_TURNS` 配置，默认 100

#### 验收标准

1. 当 agent（根或子）达到 max_turns 限制时，系统应该生成一段摘要文本作为输出，包含：
   - 中断原因说明（"因超过 {max_turns} 次工具调用，执行被中断"）
   - 所有工具调用的列表，每条包含：序号、工具名称、调用意图/描述
2. 摘要文本应该在前端正常渲染为 agent 回复（markdown 格式）
3. 工具调用记录应在 loop 执行过程中增量收集，不依赖回溯 conversation history
4. 子智能体超限时，摘要文本应作为该子智能体的工具结果返回给父智能体，使父智能体知道子任务因超限中断
