# 实施计划

## 阶段 1：core 内核（provisional 协议）

- [x] 1.1 创建 core 包骨架
  - 创建 `core/src/blade_agent/core/runtime/` 和 `core/src/blade_agent/core/protocols/` 目录
  - 创建 `__init__.py` 和 `py.typed`
  - 更新 `pyproject.toml` 确保包结构正确
  - _需求：1_

- [x] 1.2 定义核心类型 `runtime/types.py`
  - `ToolSpec`（name, display_name, description, parameters）
  - `ToolResult`（output, is_error, metadata）
  - `ToolCallContext`（session_id, loop_name, cwd, event_handler）
  - `LLMRequestConfig`（model, enable_thinking, extra_headers）— 不可变，per-request
  - `AgentLoopResult`（output, turns_used, pause_tool, finish_reason）
  - `BUILTIN_PROVIDERS` frozenset
  - _需求：2, 3, 7_

- [x] 1.3 迁移 `runtime/events.py`
  - 从现有 `events.py` 迁移 `Event`、`EventHandler`、`NullEventHandler`、`emit()`
  - 保持现有设计不变
  - _需求：1_

- [x] 1.4 定义执行能力协议 `protocols/execution.py`
  - `CommandRunner`（run_command, run_command_stream, run_background, get_background_status, stop_background, workspace_root）
  - `FileSystem`（read_file, write_file, edit_file, list_directory, grep）
  - `SkillRunner`（run_skill_tool）
  - 相关数据类型：`ExecuteResult`, `ExecChunk`, `ReadResult`, `WriteResult`, `EditResult`, `LsEntry`, `GrepMatch`
  - _需求：2_

- [x] 1.5 定义工具协议 `protocols/tool_host.py`
  - `ToolProvider`（name, list_tools, call_tool）
  - `ToolApproval`（check）
  - `ApprovalDecision` enum、`ApprovalResult` dataclass
  - _需求：2, 3_

- [x] 1.6 定义存储协议 `protocols/history.py`
  - `HistoryStore`（append, entries, list_checkpoints, checkout, get_pending_tool_calls, branches, active_branch）
  - 所有读 API 显式接收 `branch_tip` 参数
  - `CheckpointGranularity` enum
  - 不包含 build_llm_context / build_ui_context / infer_mode
  - _需求：2, 6_

- [x] 1.7 定义 LLM 协议 `protocols/llm.py`
  - `LLMClient`（complete, prepare_history, default_model）— 无状态，config 通过参数传入
  - 不包含 set_model / set_thinking / session_id 等
  - _需求：2, 7_

- [x] 1.8 迁移 hooks.py
  - 从现有 `hooks.py` 迁移到 core
  - 保持现有设计不变
  - _需求：1_

- [x] 1.9 改写 `runtime/loop.py` — agent_loop 纯函数
  - 从现有 `executor/agent_loop.py` 改写
  - 所有依赖通过参数注入（llm, llm_config, call_tool, resolve_tool_name, context, allowed_tools, pause_on_tools, tool_approval, hook_runner, event_handler, on_entry）
  - 内部全部使用全局唯一工具名
  - _需求：1, 2, 6_

- [x] 1.10 阶段 1 单元测试
  - `agent_loop` mock 测试：正常完成、max_turns 停止、pause 工具暂停、CancelledError 中断、ToolApproval deny/ask_user
  - 协议类型序列化/反序列化测试
  - `ToolSpec` 命名空间和 BUILTIN_PROVIDERS 测试

**阶段 1 验收标准：**
- [x] 所有协议类型可以正常导入和实例化
- [x] `agent_loop` 的 5 种终止场景全部有 mock 测试覆盖且通过
- [x] `uv run pytest tests/test_core_*.py` 全部通过

---

## 阶段 2：host 宿主能力层

- [x] 2.1 创建 host 包骨架
  - 创建 `host/` 顶层目录和所有子目录
  - 创建 `pyproject.toml`，声明依赖 `blade-agent-core`
  - _需求：1_

- [x] 2.2 实现 `host/execution/` — LocalExecutionRuntime
  - 从现有 `sandbox/` 迁移 SandboxProvider 协议、LocalSandboxProvider、DockerSandboxProvider、Sandbox 包装类
  - 从现有 `executor/background.py` 迁移 BackgroundManager
  - 保留 `langchain_runner.py`
  - 创建 `LocalExecutionRuntime` 组合实现 CommandRunner + FileSystem + SkillRunner
  - 能力驱动：根据 `isinstance` 检查决定注册哪些 ToolProvider
  - _需求：2, 9_

- [x] 2.3 实现 `host/sessions/` — SessionManager + JsonlHistoryStore
  - 从现有 `session.py` 拆分：`SessionIndex`（SQLite）→ `index.py`，`ConversationLog` → `JsonlHistoryStore`（纯存储）
  - `JsonlHistoryStore` 实现 `HistoryStore` 协议（纯存储，所有读 API 接收 branch_tip）
  - 创建 `ContextBuilder`（build_llm_context、has_marker、scan_markers）— 从 HistoryStore 中抽出的产品逻辑
  - 创建 `ModeManager`（get_mode、get_policy、resolve_loop_params）+ `ModePolicy` 定义
  - _需求：2, 5, 6_

- [x] 2.4 实现 `host/llm/` — LLMClient 实现
  - 从现有 `llm.py` + `openai_compat.py` 迁移
  - 实现无状态 `LLMClient` 协议（per-request LLMRequestConfig）
  - 保留 OpenAICompat 规则、provider 解析、reasoning 提取
  - _需求：2, 7_

- [x] 2.5 迁移 `host/skills/` — SkillRegistry
  - 从现有 `skill_registry.py` 迁移
  - 从现有 `tool_loader.py` 迁移
  - 从现有 `mcp_registry.py` + `mcp_client.py` 迁移
  - 保持渐进式发现完整链路（auto_search → search → resolve_skill → get_session_skills）
  - _需求：3_

- [x] 2.6 迁移 `host/memory/` — MemoryStore
  - 从现有 `memory.py` 迁移
  - _需求：1_

- [x] 2.7 阶段 2 单元测试
  - `JsonlHistoryStore`：append、entries(branch_tip)、checkout、branch 分叉、CheckpointGranularity
  - `ContextBuilder`：build_llm_context 过滤逻辑、marker 扫描
  - `ModeManager`：mode 推断、ModePolicy → loop 参数解析
  - `LLMClient`：provider 兼容规则、prepare_history reasoning replay、per-request config 覆盖
  - `SkillRegistry`：search、resolve_skill 三级解析、auto_search 触发条件

**阶段 2 验收标准：**
- [x] `JsonlHistoryStore` 的 branch/checkout 测试通过
- [x] `ContextBuilder` 能正确构建 LLM 上下文
- [x] `LLMClient` per-request config 测试通过（多 session 不互相污染）
- [x] `uv run pytest tests/test_host_*.py` 全部通过

---

## 阶段 3：tool host

- [x] 3.1 实现 `host/tool_host/registry.py` — ToolRegistry
  - 注册/注销、命名空间冲突检测
  - `to_llm_schema()`：内置去前缀、外部保留
  - `resolve_from_llm()`：LLM 返回名 → 全局唯一名
  - `call_tool()`：按全局唯一名分发
  - _需求：3_

- [x] 3.2 实现 `host/tool_host/bash.py` — BashToolProvider
  - Bash、BgBash 工具
  - 依赖 CommandRunner
  - _需求：3_

- [x] 3.3 实现 `host/tool_host/file_ops.py` — FileToolProvider
  - Read、Write、Edit、Ls、Grep 工具
  - 依赖 FileSystem
  - _需求：3_

- [x] 3.4 实现 `host/tool_host/skill.py` — SkillToolProvider
  - SearchSkills、GetSkillContent、ListSkillTools、RunSkillTool
  - 依赖 SkillRegistry + SkillRunner
  - _需求：3_

- [x] 3.5 实现 `host/tool_host/builtin.py` — BuiltinToolProvider
  - AskUserQuestion、Artifact、ExitPlanMode 等
  - _需求：3_

- [x] 3.6 实现 `host/tool_host/fork.py` — ForkToolProvider
  - Agent（子 agent）工具
  - 使用 ToolRegistry 子集
  - _需求：3_

- [x] 3.7 实现 `host/tool_host/langchain.py` — LangChainToolAdapter
  - 适配 skill_registry_data 中的 @tool 函数
  - 通过 langchain_runner.py 子进程执行
  - _需求：3_

- [x] 3.8 阶段 3 单元测试
  - `ToolRegistry`：注册/注销、冲突检测、to_llm_schema 内置去前缀+外部保留、resolve_from_llm
  - 各 `ToolProvider`：mock CommandRunner/FileSystem，验证参数转换和错误处理
  - `LangChainToolAdapter`：mock SkillRunner，验证 schema 提取

**阶段 3 验收标准：**
- [x] `ToolRegistry` 命名空间冲突检测测试通过
- [x] 内置工具 LLM schema 不带前缀、外部工具带前缀
- [x] 各 ToolProvider 的 mock 测试通过
- [x] `uv run pytest tests/test_tool_*.py` 全部通过

---

## 阶段 4：orchestrator + prompt

- [x] 4.1 实现 `host/orchestrator/prompt.py` — PromptBuilder
  - 7 层带优先级、cacheable/transient 标记
  - stable_prefix_length 计算
  - 空内容自动跳过
  - _需求：5_

- [x] 4.2 实现 `host/orchestrator/chat.py` — ChatOrchestrator
  - 完整编排：history 加载 → prompt 构建 → mode 解析 → tool 选择 → agent_loop → 结果返回
  - per-session running task + stop(session_id)
  - LLMRequestConfig 从 session 配置 + 用户选择构造
  - _需求：6, 7_

- [x] 4.3 实现 `host/engine.py` — Engine 装配入口
  - 组装所有 services（ToolRegistry + ToolProviders + SessionManager + ExecutionRuntime + LLMClient + SkillRegistry + MemoryStore + ChatOrchestrator）
  - 能力驱动注册 ToolProvider
  - 公共 API 纯委托
  - _需求：1_

- [x] 4.4 阶段 4 单元测试
  - `PromptBuilder`：层优先级排序、cacheable/transient 分离、stable_prefix_length、空内容跳过
  - `ChatOrchestrator`：mock 所有 services，验证编排流程
  - per-session stop 和 CancelledError 传播

**阶段 4 验收标准：**
- [x] `PromptBuilder` 测试通过
- [x] `ChatOrchestrator` mock 编排流程测试通过
- [x] `host/engine.py` 能正确装配并调用 `chat()`
- [x] `uv run pytest tests/test_orchestrator_*.py` 全部通过

---

## 阶段 5：projection + server + 前端

- [x] 5.1 实现 `host/projections/` — ProjectionBuilder + TurnProjection
  - `TurnProjection`（sequence, turn_id, loop_id, role, status, blocks, tool_calls）
  - `ContentBlock`（type 包含 planning_enter/planning_exit/plan_status）
  - `PatchEnvelope`（sequence, turn_id, loop_id, patch_type, data）
  - `ProjectionBuilder.on_event()`：事件 → TurnProjection/PatchEnvelope
  - `ProjectionBuilder.from_history()`：HistoryStore → TurnProjection 列表（只含最终态）
  - _需求：4_

- [x] 5.2 重构 `server/` — 传输层
  - 更新 `SocketBridge`：发射 turn:start/turn:patch/turn:end 投影事件
  - 更新 REST routes：历史 API 返回 TurnProjection 列表
  - 更新 `app.py`：使用 host/engine.py 装配
  - _需求：4_

- [x] 5.3 重构 `tui/` — 消费 Projection
  - TUI 通过 ProjectionBuilder 获取 TurnProjection
  - 移除直接访问 HistoryStore 的 build_ui_context
  - _需求：4_

- [x] 5.4 重构 `web/` — 前端 store 改造
  - 简化 socket.ts：监听 turn:start/turn:patch/turn:end
  - 简化 chat-store.ts：移除 delta 累积、tool call merge、消息归并
  - 消费 TurnProjection 渲染
  - _需求：4_

- [x] 5.5 阶段 5 测试
  - `ProjectionBuilder.on_event`：事件序列 → TurnProjection（text delta 累积、tool_call 状态流转、planning block、sequence 递增）
  - `ProjectionBuilder.from_history`：mock HistoryStore → 最终态 TurnProjection
  - **一致性测试**：同一操作走流式和历史通道，验证最终 blocks/tool_calls 结构一致（中间态除外）
  - PatchEnvelope 序号连续性
  - 前端 TypeScript 类型检查通过

**阶段 5 验收标准：**
- [x] `ProjectionBuilder` 流式/历史一致性测试通过
- [x] Socket.IO 只发射 3 种投影事件
- [x] 前端 `pnpm typecheck` 通过
- [x] 前端 `pnpm lint` 通过
- [x] **Freeze core 协议**（移除 provisional 标记）

---

## 阶段 6：清理 + 端到端验证

- [x] 6.1 删除旧代码
  - 删除旧 `core/` 中的 engine.py、executor/tools.py、session.py、skill_registry.py、memory.py、openai_compat.py、llm.py
  - 清理不再使用的导入
  - _需求：1_

- [x] 6.2 全量测试
  - `uv run pytest` 全部通过
  - `uv run ruff check core/src/ host/src/ server/src/ tests/`
  - `cd web && pnpm lint && pnpm typecheck`
  - _需求：8_

- [x] 6.3 端到端测试
  - 启动 server，通过 REST API 创建 session
  - 通过 Socket.IO 发送消息，验证收到 turn:start/turn:patch/turn:end 投影事件
  - 验证 TurnProjection 结构正确（sequence 递增、turn_id 存在）
  - 刷新页面后通过 REST 历史 API 加载，验证 TurnProjection 与流式结果结构一致
  - Planning mode：进入 → 执行 → 退出，验证 planning ContentBlock 存在
  - Stop 中断：发送消息后立即 stop，验证 interrupted 状态
  - 工具执行：Bash/Read 调用成功，ToolCallProjection 状态正确
  - _需求：8_

**阶段 6 验收标准（最终验收）：**
- [x] `uv run pytest` 全部通过（≥ 80% 新代码覆盖率）
- [x] `ruff check` 无错误
- [x] `pnpm lint && pnpm typecheck` 通过
- [x] 端到端测试全部通过
- [x] 旧代码已完全删除，无残留导入
