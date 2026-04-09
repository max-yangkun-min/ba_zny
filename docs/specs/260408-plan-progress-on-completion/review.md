# 设计审查

## 已确认

- `AGENT_MAX_TURNS` alias 放在 `host/src/blade_agent/host/llm/config.py`，不会把环境变量读取下沉到 core。后续实现仍应只通过 `EngineConfig` / 构造参数把值注入 `ChatOrchestrator`、`spawn_fork_agent`、`agent_loop`，不要在 `core` 内增加读 env 的兜底逻辑。

## 主要问题

### 高优先级

#### 1. `max_turns` 的语义和设计文档描述不一致

- 设计把 `max_turns` 写成“超过 N 次工具调用”并用 `(turn, tool_name, args_summary)` 记日志（`design.md:121-149`），但现有 `agent_loop()` 实际限制的是 `while turn_index < turn_limit` 的 LLM 轮次，不是工具调用次数（`core/src/blade_agent/core/runtime/loop.py:341-343`）。
- 同一轮里可以执行多个 `tool_calls`（`core/src/blade_agent/core/runtime/loop.py:457-646`），所以摘要里的 `#` 列会重复，文案“超过 {max_turns} 次工具调用”也会失真。
- `background follow-up` 还会把 `turn_limit` 继续向后延长 5 轮（`core/src/blade_agent/core/runtime/loop.py:447-453`），它也不是严格上限。
- 这个问题不先定清楚，需求 3 的“100 次工具调用后自动摘要”无法被当前设计满足。要么把用户可见语义改成“执行轮次”，要么新增独立的 `tool_call_count` / `tool_call_limit`，不要复用现有 `turns_used/max_turns`。

#### 2. `default_max_turns` 覆盖 `mode.max_turns` 会破坏现有模式层契约

- 设计让 `ChatOrchestrator` 用 `_default_max_turns` 直接替代 `mode.max_turns`（`design.md:76-101`），但当前根 loop 明确消费的是模式值（`host/src/blade_agent/host/orchestrator/chat.py:314-339`）。
- `ModeSpec.max_turns` 已经是模式定义的一部分（`host/src/blade_agent/host/sessions/modes/_types.py:21-28`），测试也锁定了这个行为（`tests/test_orchestrator_chat.py:364`、`tests/test_host_modes.py:49-59`）。
- 这样改会把 host 级默认值硬压到所有 mode，上线后如果规划模式、执行模式、模板模式需要不同限制，会被悄悄吞掉。
- 更稳妥的做法是把“默认值”注入 `ModeSpec` 构造链路，或者只在 `mode.max_turns` 没有显式配置时兜底，不要在 orchestrator 层无条件覆盖。

#### 3. fork agent 的 `max_turns` 传递链路仍然不完整

- 设计只写了“Engine 调用时传入 `config.max_turns`”（`design.md:103-113`），但当前子智能体链路实际依赖的是 `ForkRequest`、`ToolCallContext` 和 `spawn_fork_agent()`（`host/src/blade_agent/host/_engine_helpers.py:143-236`），这里没有“当前有效 `max_turns`”这个字段。
- 如果根智能体后续支持 mode 级覆盖、session 级覆盖或 request 级覆盖，子智能体会退回 Engine 全局默认值，和父智能体的实际限制不一致。
- 设计里还把“子智能体超限已自动处理”落在 `return ToolResult(output=result.output)` 上（`design.md:154`），但这会丢掉 `finish_reason` 这类结构化信号；父智能体和上层事件系统只能靠解析摘要文本判断是否超限。
- 建议把“当前有效 `max_turns`”挂到 `ForkRequest` 或 `ToolCallContext` 上，沿着 `Engine -> ChatOrchestrator -> fork tool -> spawn_fork_agent -> agent_loop` 透传，同时把 `finish_reason="max_turns"` 通过 `ToolResult.metadata` 继续往上传。

### 中优先级

#### 4. `_summarize_args` 只写“截前 80 字符”不够，巨型参数会在摘要阶段放大内存和 CPU

- 设计只给出了“`_summarize_args(parsed_arguments)`，截取前 80 字符”（`design.md:125-140`），但没有说明如何在不复制整段文本的前提下做截断。
- 真实高频场景里的 `Write`、`Edit`、补丁类工具参数经常直接带文件内容。如果实现方式是先 `json.dumps(parsed_arguments)` 再切片，单次调用就会把整份文件内容复制一遍；100 次调用的常驻日志未必大，但摘要阶段的瞬时内存和序列化成本会明显放大。
- 如果日志项 hard cap 在 128 到 256 字节，100 条记录本身是可控的；现在的设计没有把这个边界写死。
- 还需要明确处理换行、`|`、反引号等 Markdown 特殊字符，否则表格渲染会被参数内容打坏。更安全的方案是结构化截断并输出无表格的列表格式。

#### 5. “每次工具执行后记录”会漏掉失败分支，摘要不完整

- 设计把日志记录点放在“每次工具执行后”（`design.md:125-129`），但当前 loop 中存在一批不会真正执行工具的分支：未知工具、参数解析失败、pre-hook deny、approval deny、approval ask-user 直接返回（`core/src/blade_agent/core/runtime/loop.py:471-529`）。
- 这些分支依然是 LLM 发出的真实 `tool_call`，而且恰恰是排查“为什么没继续执行”时最有价值的信息。
- 如果记录点不前移到“拿到 tool_call 后、进入审批/执行前”，max_turns 摘要会天然漏项。
- 同时，摘要的序号也应该是单独的 `call_index`，不能直接复用 `turns_used`。

#### 6. plan 进度审查触发频率缺少节流，顺序循环里会稳定增加 tracker LLM 调用

- 新设计会在每个“无 tool call 且长文本”的出口点触发 `schedule_update()`（`design.md:16-37`）。
- 现有 `_worker` 的去重只会合并“同一个 loop、还没开始处理的队列尾请求”（`host/src/blade_agent/host/orchestrator/plan_progress.py:134-161`），它只能消化突发 burst，不能抑制跨轮次的连续触发。
- 一旦 agent 进入“长总结 -> Stop hook deny -> 再总结”或“长总结 -> background follow-up -> 再总结”的循环，每轮都会额外打一轮 tracker LLM，再叠加 `finalize()` 的 `_final_pass()`，调用次数会明显上升。
- 设计里需要补一个节流条件，例如：只在“最后一条 assistant 文本自上次审查后发生变化”时触发，或者只有 plan 中仍存在 `running` step 时才允许触发。

#### 7. `_final_pass` 仍然没有显式标注“最终输出”，需求 2.2 还没真正落地

- 需求要求在最终审查时显式标注“agent 已完成本轮对话，最终输出如下：...”。
- 当前设计只是把提示语改长了（`design.md:45-59`），没有把最后一条 assistant 输出单独包成标记消息。
- 结合现有 `PlanProgressTracker._call_llm()` 只保留最后 40 条消息（`host/src/blade_agent/host/orchestrator/plan_progress.py:291-313`），tracker 仍然只能“猜”哪一条是最终总结，而不是读到一个明确的最终输出锚点。
- 建议在 `_final_pass()` 里追加一条显式消息，把最终 assistant 输出单独包装出来，而不是只补一段泛化提示词。

#### 8. 与现有 `schedule_update` 合并逻辑的兼容性没有定义，`trigger_tool` 会被 `text_output` 覆盖

- 现有 `_worker` 同 loop 合并逻辑只保留最新请求（`host/src/blade_agent/host/orchestrator/plan_progress.py:141-158`）。
- 如果某次文件修改刚触发了 `workspace_changed` 更新，随后同一 loop 又立刻命中了 `text_output` 更新，worker 最终只会处理后一条请求，持久化的 `plan_status.trigger_tool` 也只剩 `text_output`。
- 这不会影响 plan 状态本身，但会改变历史记录的可审计性：后续很难区分“状态变化是由哪个实际工具落盘触发”还是“由总结文本触发”。
- 如果 `trigger_tool` 后续会被 UI、日志或分析脚本消费，需要定义合并策略，例如保留“最近一次非 `text_output` 触发原因”或持久化多个触发来源。
