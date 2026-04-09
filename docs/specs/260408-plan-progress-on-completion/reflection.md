# 实现反思

## 检查范围

- `docs/specs/260408-plan-progress-on-completion/requirements.md`
- `docs/specs/260408-plan-progress-on-completion/design.md`
- `git diff main`

## 已修复问题

### 1. `max_turns` 默认值被意外收窄

`core.runtime.agent_loop()` 的默认 `max_turns` 被改成了 `30`，这会让绕过 Host 配置直接调用 runtime 的路径提前中断，和 D-07 及 `ModeSpec.max_turns=100` 的既有约定不一致，属于隐性缩 scope。

已修复：

- 将 `agent_loop(..., max_turns=100)` 恢复为和模式默认值一致
- 补充 `AGENT_MAX_TURNS` 配置测试，确保默认链路从环境变量到 EngineConfig 生效

### 2. 子智能体上下文没有继续透传 `max_turns`

当前实现只把 `max_turns` 放进了 `ForkRequest`，但 `spawn_fork_agent()` 在创建子智能体 `ToolCallContext` 时漏传了该字段。结果是第一层子智能体虽然拿到了 `max_turns`，但它再次 fork 时会退回默认值，D-06 只覆盖到一层，没有完整覆盖“所有通过 Agent 工具唤起的子智能体”。

已修复：

- 在 `spawn_fork_agent()` 创建子智能体 `ToolCallContext` 时显式写入 `max_turns=request.max_turns`
- 补充测试，校验 `request.max_turns` 和 `context.max_turns` 两条链路都正确

### 3. Loop 只识别字符串输出，遗漏结构化 text content

本次实现原先只在 `assistant_message["content"]` 是 `str` 时更新 `last_output`。如果模型返回的是 text block 数组（例如 `[{type: "text", text: "..."}]`），会出现三个问题：

- Loop 内长文本完成信号不会触发 plan 审查
- Stop hook deny / background follow-up 场景不会命中 D-03 的补偿更新
- 最终 `_final_pass` 拿不到稳定的输出锚点

这会让 D-01 / D-03 / 需求 2 只在最窄的字符串路径上成立。

已修复：

- 在 runtime loop 内新增 `_extract_message_text()`，统一提取字符串和 text block 列表
- 将 no-tool 分支的三处额外审查入口收敛到同一个局部调度函数，减少重复分支
- 补充 text block、Stop hook deny、background follow-up 三类测试

## 代码质量

- 当前变更仍保持在 runtime loop、plan tracker、fork 链路三个既有边界内，没有引入新的跨层抽象。
- 重复的 plan review 调度参数组装已经收敛，避免同一逻辑在 no-tool 分支出现三份近似代码。
- 文本提取逻辑从“只支持字符串”收敛为统一 helper，避免后续在更多出口点继续复制 `content` 判定。

## 架构合理性

- `max_turns` 的职责现在保持一致：Host 负责配置来源，runtime context 负责在 agent/fork 链路上传递，loop 负责执行与摘要生成。
- 计划进度追踪仍然由 runtime 负责触发、由 Host `PlanProgressTracker` 负责判定与落盘，模块边界和现有架构一致。
- 这次修复没有新增额外的全局状态，也没有把 plan 逻辑塞进 tool provider 或 session manager，扩展性仍然可控。

## Scope Reduction 核对

| 决策 | 结果 | 核对 |
| --- | --- | --- |
| D-01 | 已实现 | Loop 内仍使用“长度 > 200 且末尾不以 `?` / `？` 结尾”的启发式，并补齐了 text block 输出路径。 |
| D-02 | 已实现 | 触发点仍直接在 `agent_loop` 的 no-tool 分支调用 `schedule_update()`，没有引入 hook 链路。 |
| D-03 | 已实现 | Stop hook deny、background follow-up、正常 return 三个出口都保留额外审查；新增测试覆盖前两者。 |
| D-04 | 已实现 | 工具调用记录仍在 loop 执行过程中增量收集，不依赖历史回放。 |
| D-05 | 已实现 | `max_turns` 超限时返回摘要文本作为 `AgentLoopResult.output`。 |
| D-06 | 已补齐 | 原实现只把 `max_turns` 传到第一层 `ForkRequest`，现在已继续写入子智能体 `ToolCallContext`，确保后续 fork 不丢失限制。 |
| D-07 | 已补齐 | `AGENT_MAX_TURNS` 已接入配置；runtime 默认值恢复为 `100`，不再出现默认值被意外降到 `30` 的偏差。 |

## 新增验证

- `tests/test_core_loop.py`
- `tests/test_orchestrator_engine.py`
- `tests/test_host_llm.py`

重点补充了以下行为验证：

- text block 输出也能触发 plan review
- Stop hook deny 继续前会先触发 plan review
- background follow-up 继续前会先触发 plan review
- fork 子智能体会继续携带 `max_turns`
- `AGENT_MAX_TURNS` 环境变量生效
