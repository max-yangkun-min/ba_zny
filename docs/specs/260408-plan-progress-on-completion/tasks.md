# 实施计划

- [ ] 1. 实现全部变更
  - **文件**: `core/src/blade_agent/core/runtime/loop.py`, `host/src/blade_agent/host/orchestrator/plan_progress.py`, `host/src/blade_agent/host/orchestrator/chat.py`, `host/src/blade_agent/host/engine.py`, `host/src/blade_agent/host/_engine_helpers.py`, `host/src/blade_agent/host/llm/config.py`, `host/src/blade_agent/host/tool_host/fork.py`
  - **做什么**:
    1. `loop.py`: 添加 `_should_trigger_plan_review()` 和 `_summarize_args()` 和 `_build_max_turns_summary()` 辅助函数；在 `not tool_calls` 分支三个出口点触发 plan 审查；在 tool_call 遍历前添加 `tool_call_log` 和 `call_index`，每次拿到 tool_call 后记录；max_turns 超限时返回摘要
    2. `plan_progress.py`: 增强 `_final_pass` prompt，包含最终输出锚点
    3. `chat.py`: `ChatOrchestrator.__init__` 新增 `default_max_turns` 参数，`_run_chat` 使用它
    4. `engine.py`: 传递 `config.max_turns` 给 ChatOrchestrator 和 spawn_fork_agent
    5. `_engine_helpers.py`: `spawn_fork_agent` 从 `request.max_turns` 传给 `agent_loop()`，返回时通过 metadata 传递 finish_reason
    6. `config.py`: max_turns 增加 `AGENT_MAX_TURNS` alias
    7. `fork.py`: ForkRequest 新增 `max_turns: int = 100` 字段
  - **完成标准**: `uv run pytest tests/test_core_loop.py tests/test_orchestrator_chat.py tests/test_host_modes.py` 全部通过
  - **关联决策**: D-01 ~ D-07
