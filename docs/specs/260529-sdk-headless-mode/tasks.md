# 实施计划 — SDK 干活模式（Headless）

垂直切片，自底向上、每片可独立验证。逐任务调 Codex 编码，每任务完成后跑验证并原子 commit。

- [x] 1. core：terminal tool 出口 + 自然结束软重试钩子
  - **文件**: `core/src/blade_agent/core/runtime/types.py`、`core/src/blade_agent/core/runtime/loop.py`
  - **做什么**:
    - `AgentLoopResult` 末尾新增 `terminal_payload: dict[str, Any] | None = None`。
    - `agent_loop` 新增参数 `terminal_tools: set[str] | None = None`（接 `pause_on_tools` 后）、`on_no_tool_call: Callable[[str], str | None] | None = None`（接 `on_entry` 后）。
    - `_apply_tool_result`：在 tool message append / `tool:result:done` emit 之后、`pause` 与 `pause_on_tools` 检查之前，插入 terminal 判定（`resolved_tool_name in terminal_tools and not tool_result.is_error`，runtime 名），命中则返回 `finish_reason="terminal_tool"` + `terminal_payload=item["exec_arguments"]`。
    - 无 tool_calls 自然结束分支：在 Stop hook deny 之后、background follow-up 之前插入 `on_no_tool_call(last_output)`，返回 str 则 `_append_entry` 一条 `role=user` 提示并 `continue`，返回 None 维持原行为。
  - **完成标准**: 新增单测覆盖——terminal 命中即终止并带 payload；`is_error` 不终止；`on_no_tool_call` 返回 str 续跑、None 结束、闭包上限生效。`uv run pytest` 相关用例通过；`uv run ruff check core/src/` 通过；loop.py < 1500 行。
  - **关联决策**: D-03、D-09

- [x] 2. host：AutoApprove 下沉 + submit_result 动态工具 + _run_chat headless 装配 + 提示词约束
  - **文件**: `host/src/blade_agent/host/tool_approval.py`(新)、`host/src/blade_agent/host/tool_host/`(新 SubmitResultToolProvider)、`host/src/blade_agent/host/orchestrator/chat.py`、`host/src/blade_agent/host/orchestrator/prompt.py`、`host/src/blade_agent/host/_chat_service.py`、`host/src/blade_agent/host/fork_resume.py`、`server/src/blade_agent/server/scheduler.py`(改 import)
  - **做什么**:
    - 新建 `host/tool_approval.py` 放 `AutoApproveToolApproval`；`server/scheduler.py` 改为从 host import（消除依赖倒置）。
    - 新建 per-request `SubmitResultToolProvider`（`name="headless"`）：`build_spec(output_schema)` 动态生成入参 schema（有 schema：output_schema.properties + err_msg；无 schema：result+err_msg；err_msg 始终注入）；`call_tool` 做轻量校验（必填+类型），失败返回 `ToolResult(is_error=True)`，成功返回普通 ToolResult。
    - `ChatRequest` 加 `headless`/`output_schema`；`ChatResult` 加 `structured_result`；`_ChatService.__call__`、`fork_resume._chat` 透传。
    - `_run_chat`：headless 时派生 `effective_tool_filter`（exclude `builtin:AskUserQuestion`、`fork:Agent`）；`mode_registry.load_dynamic_tools` 注入 `DynamicToolEntry(runtime_name="headless:submit_result", llm_name="submit_result", local_name="submit_result", provider=..., spec=...)`；设 `tool_approval=AutoApproveToolApproval()`、`pause_on_tools=set()`、`terminal_tools={"headless:submit_result"}`、`on_no_tool_call=带上限的软重试闭包`；prompt build 传 headless/output_schema；返回前写 `structured_result=loop_result.terminal_payload` 并按状态映射；构造 `chat:end` 的 `end_payload` 时加入 `result`（成功取 terminal_payload，失败合成 `{err_msg, ...}`）。
    - `PromptBuilder.build_prompt` 加 `headless`/`output_schema` 参数 + `_build_headless_constraint`，在 `_join_parts` 日期提醒前插入。
  - **完成标准**: 单测覆盖——`build_spec` 两分支 + err_msg 注入 + required；headless 装配（工具裁剪、自动审批、terminal_tools、structured_result 映射、失败兜底）；`_build_headless_constraint`。`uv run pytest` 通过；`uv run ruff check host/src/ server/src/` 通过；host 不 import server；各文件 < 1500 行。
  - **关联决策**: D-02、D-04、D-05、D-06、D-08

- [x] 3. server：socket schema 字段 + 透传 + chat:end.result 下发 + 一致性
  - **文件**: `server/src/blade_agent/server/socket_schemas/__init__.py`、`server/src/blade_agent/server/socketio_handlers.py`
  - **做什么**:
    - `ChatSend` 加 `headless: bool=False`、`output_schema: dict|None=None`；`ChatEnd` 显式加 `result: Any|None=None`（必要时 `finish_reason`）。
    - `chat_send` 解析两字段并**仅透传**给 `engine.chat`（不在 server 设审批/不补发 result——由 host 决定）。
  - **完成标准**: 单测覆盖——ChatSend 解析、chat_send 透传、headless 会话 `chat:end` 携带 `result`。**一致性测试**：一次 headless 会话，断言流式 `chat:end.result` 与 REST 历史回放（最后一条 assistant `tool_calls[submit_result].arguments`）结果一致。`uv run pytest` 通过；ruff 通过；回归：headless=false 时事件序列/工具集/提示词不变。
  - **关联决策**: D-01、需求 3、需求 7

- [x] 4. web TS SDK：socket-events 字段 + HeadlessResource.run
  - **文件**: `web/packages/agent-kit/src/client/types/socket-events.ts`、`web/packages/agent-kit/src/client/resources/headless.ts`(新)、`web/packages/agent-kit/src/client/blade-client.ts`、`web/packages/agent-kit/src/client/index.ts`、必要时 `package.json`
  - **做什么**:
    - `ChatSendPayload` 加 `headless?`、`output_schema?`（类型与后端接收对齐）。
    - 新增 `HeadlessResource.run(prompt, { schema?, model?, timeoutMs? })`：createSession → socket emit `chat:send`(headless=true, output_schema) → 等 `chat:end` → 取 `result` → 校验 `err_msg`（非空抛错）→ 返回结构化（剔除 err_msg）/ 文本；超时/`system:error`/`status=failed` 抛错。
    - `BladeClient` 挂 `headless` 属性；`index.ts` 导出。
  - **完成标准**: `cd web && pnpm lint && pnpm typecheck` 通过；helper 的有/无 schema、err_msg 非空、超时路径覆盖（单测或示例脚本可跑通）。
  - **关联决策**: D-07、需求 6

- [x] 5. Python SDK：payloads 字段 + HeadlessRunner.run
  - **文件**: `agent-kit-python` 下 `payloads.py`、`headless.py`(新)、`client.py`、`__init__.py`
  - **做什么**:
    - chat:send payload 加 `headless`、`output_schema`。
    - 新增 `HeadlessRunner.run(prompt, schema=?, model=?, timeout_secs=?)` + `HeadlessError`：逻辑同 TS，从 `chat:end.result` 取结果，按 `err_msg` 抛错/返回。
    - `client.py` 挂 `headless` property；`__init__.py` 导出。依赖：`python-socketio` 已有，无需新增。
  - **完成标准**: 包内 lint/类型检查通过；示例脚本可跑通（有/无 schema、err_msg、超时）。
  - **关联决策**: D-07、需求 6
