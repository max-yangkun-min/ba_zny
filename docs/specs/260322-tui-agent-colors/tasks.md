# 实施计划

- [x] 1. Core 层补全事件 loop_name
  - `agent_loop.py`：`llm:content:done` emit 补全 `loop_name=loop_name`
  - `fork.py`：`skill:start` 和 `skill:end`（成功/失败两处）补全 `loop_name=fork_loop_name`
  - _需求：需求 2, 5_

- [x] 2. 新增 LoopColorMap 类
  - 在 `event_bridge.py` 中新增 `AGENT_COLORS` 色板和 `LoopColorMap` 类
  - root loop_name（"root"/"agent"/""）返回 None，非 root 按顺序分配颜色
  - _需求：需求 1_

- [x] 3. Widget 增加 color 参数
  - `SystemNotice`：构造函数增加 `color` 参数，有 color 时用内联 `styles.color` 覆盖
  - `ToolCallBlock`：构造函数增加 `color` 参数，`on_mount` 中通过 `self._title.styles.color` 着色
  - `AssistantMessage`：构造函数增加 `color` 参数，`on_mount` 中设置 `styles.color`
  - _需求：需求 2, 3, 4_

- [x] 4. 引入 per-loop 渲染状态
  - 新增 `_LoopRenderState` dataclass（assistant_msg, stream_buffer, thinking_block, tool_blocks, tool_call_index, last_flush_time, flush_pending）
  - `AgentApp.__init__` 中添加 `_loop_colors`、`_loop_states`、`_active_loop`
  - 添加 `_get_loop_state()`、`_finalize_loop_state()`、`_finalize_all_loop_states()` 方法
  - 改造 `_flush_stream_buffer` → `_flush_loop_buffer(loop_name)` 支持 per-loop 刷新
  - 改造 `_handle_stream_chunk` → 接受 loop_name 参数
  - 改造 `_handle_reasoning_chunk` → 接受 loop_name 参数
  - 更新 `_add_notice` 签名增加 `color` 参数
  - _需求：需求 1, 2, 3, 4_

- [x] 5. 事件处理接入颜色和 per-loop 状态
  - `loop:turn`：提取 loop_name，finalize 上一个 active loop，查颜色，着色 notice
  - `llm:tool_call:created`：提取 loop_name，用对应 loop state 的 tool_call_index，传颜色给 ToolCallBlock
  - `llm:response:done`：提取 loop_name，用对应 loop state 更新 tool blocks
  - `tool:result:done`：提取 loop_name，用对应 loop state 查找 tool block
  - `llm:content:delta`：提取 loop_name，写入对应 loop state 的 stream_buffer
  - `llm:thinking:delta`：提取 loop_name，写入对应 loop state 的 thinking_block
  - `llm:content:done`：提取 loop_name，flush 对应 loop state
  - `skill:end`：提取 loop_name，finalize 该 loop state，显示彩色结束分隔线
  - `chat:end`：finalize 所有 loop states
  - _需求：需求 2, 3, 4, 5_

- [x] 6. 单元测试
  - 测试 `LoopColorMap`：root 返回 None、新 loop_name 分配新颜色、同 name 返回同色、循环复用
  - _需求：需求 1_
