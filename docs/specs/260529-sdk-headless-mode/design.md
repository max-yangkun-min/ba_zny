# 技术设计 — SDK 干活模式（Headless 一次性执行）

## 1. 架构概览

headless 干活模式不新增 mode/solution、不新增 REST 端点，而是把「一次性自动干活 + 结构化交付」做成一条贯穿 5 层的**请求级开关**，沿用现有 Socket.IO 链路：

```
SDK helper  run(prompt, schema?)
   │  REST 创建 session + socket emit chat:send(headless=true, output_schema)
   ▼
server  socketio_handlers.chat_send
   │  解析 headless/output_schema → headless 时挂 AutoApproveToolApproval
   ▼  engine.chat(headless=..., output_schema=...)
host  ChatOrchestrator._run_chat   ← headless 的全部装配点
   │  ① 工具裁剪(去 AskUserQuestion/Agent)  ② 动态注入 submit_result(schema=output_schema+err_msg)
   │  ③ AutoApprove + pause_on_tools 清空  ④ 提示词追加 headless 约束
   │  ⑤ terminal_tools={submit_result}     ⑥ on_no_tool_call=软重试闭包
   ▼  agent_loop(...)
core  agent_loop
   │  调用 submit_result → finish_reason="terminal_tool" + terminal_payload=入参
   │  无 tool call 且未交付 → on_no_tool_call 追加提示再跑一轮(软重试,带上限)
   ▼
host  terminal_payload → ChatResult.structured_result
server chat:end 携带 result=structured_result（最后一个事件）
SDK helper  收到 chat:end → 校验 err_msg → 返回结构化结果 / 抛错
```

**设计主线**：core 只做两件最小且通用的事——「某工具被调用即终止并带出入参」和「自然结束时允许外部决定是否软重试」；headless 的所有业务装配集中在 host 的 `_run_chat` 一处，server/SDK 只做参数透传与结果取用。

## 2. 核心机制设计

### 2.1 Terminal tool（调用 submit_result 即终止并带出结果）

现有 `agent_loop` 有三种出口：正常完成、`max_turns`、`paused`（工具返回 `pause` 或命中 `pause_on_tools`）。`paused` 语义是「会话挂起，等待恢复/审批」，**不适合**表达「干活完成并交付」。因此新增第四种出口 `terminal_tool`：

- core 新增参数 `terminal_tools: set[str] | None`（运行时工具名集合）。
- 在工具结果处理段（`loop.py` `_apply_tool_result`，现 ~874-958，pause 检查附近），命中规则：`resolved_tool_name in terminal_tools and not tool_result.is_error`，则立即返回，`finish_reason="terminal_tool"`，并把工具入参作为结构化结果带出。
- `AgentLoopResult` 新增字段 `terminal_payload: dict[str, Any] | None`（默认 None），承载 submit_result 的入参。
- `not tool_result.is_error` 这一条是关键：submit_result 自校验失败时返回 `is_error=True`，**不会**触发终止，loop 继续，智能体看到错误后修正重提（满足需求 2.6）。

> 为何不用 `pause_on_tools` / `ToolResult.pause`：那会被标记为 `paused`/可恢复，污染交互式语义，且 `pause_tool` 字段含义错位。独立 `finish_reason` 让 host/server/SDK 能明确区分「已交付」与「挂起」。

### 2.2 软重试（未交付就自然结束时，补一轮要求调用 submit_result）

需求 D-09：智能体产出纯文本（无 tool call）准备自然结束、但还没调用 submit_result 时，自动追加提示再跑一轮，带次数上限。

- core 新增参数 `on_no_tool_call: Callable[[str], str | None] | None`。在「无 tool_calls 的自然结束分支」（`loop.py` ~624-643，现有 Stop hook deny→append→continue 的同一处）调用它：
  - 返回 `str` → 把该字符串作为一条 `{"role": "user", ...}` 追加进 history（经 `on_entry` 落库），`continue` 再跑一轮。
  - 返回 `None` → 维持原行为，正常结束。
- **次数上限由 host 传入的闭包自己维护**（闭包持有计数器），core 不感知上限，保持通用。
- 注意执行顺序：若已调用 submit_result，loop 早在 2.1 处以 `terminal_tool` 退出，根本不会进入本分支；所以进入本分支即「未交付」，闭包据此决定是否催。

> 复用语义而非复用 Stop hook 实例：现有 Stop hook（`hook_runner.check_stop`）是 engine 级共享装配，per-request 注册不便；`on_no_tool_call` 是 per-call 闭包，天然随请求构造，最干净。两者在同一分支顺序执行，互不冲突。

### 2.3 submit_result 工具与动态 schema

> **审查修正**：不复用/污染全局 `BuiltinToolProvider`（否则非 headless 也会暴露该工具）。改用 per-request 注入一个**独立的小型 provider**。

- headless 下，在 `_run_chat` 内 per-request 构造一个 `SubmitResultToolProvider`（`name="headless"`），并通过 `MutableLoopToolRegistry.load_dynamic_tools([...])` 注入一个 `DynamicToolEntry`：
  - `runtime_name="headless:submit_result"`、`llm_name="submit_result"`、`local_name="submit_result"`、`provider=<该 provider>`、`spec=<动态 ToolSpec>`。
  - **runtime 名固定为 `headless:submit_result`**（不是设计初版误写的 `builtin:submit_result`，base registry 无此名）。terminal_tools / 工具裁剪一律以该 runtime 名为准。
- 入参 schema 由 `output_schema` 动态生成（provider 内 `build_spec(output_schema)`）：
  - **有 output_schema**：`properties = output_schema.properties + err_msg`，`required = output_schema.required + ["err_msg"]`。
  - **无 output_schema**：`properties = { result: string, err_msg: string }`，`required = ["result", "err_msg"]`。
  - `err_msg`（D-08）始终注入，工具 description 明确告知：成功写 `""`，失败/无法完成写原因。
- 执行 `submit_result` 时（provider 的 `call_tool`）：
  - 若有 output_schema，对入参做**轻量校验**（必填字段 + 顶层类型）；不通过 → 返回 `ToolResult(is_error=True, output=校验错误说明)`，触发智能体重提（不终止）。
  - 通过 → 返回普通 `ToolResult(output="result submitted")`；终止动作由 2.1 的 `terminal_tools` 机制完成（call_tool 本身不负责终止）。
- 校验实现：优先用项目已有依赖（pydantic 可由 JSON Schema 动态构造校验，或引入轻量 `jsonschema`）；最终选型由编码阶段确认，校验范围限定「必填 + 类型」，不追求完整 JSON Schema 语义。
- **职责划分自洽性**（审查确认）：`call_tool` 负责「校验 + 返回 is_error」，loop 的 terminal 判定带 `not tool_result.is_error`——两处职责分离，校验失败不终止、校验成功才终止；需测试覆盖两条路径。

### 2.4 工具裁剪（禁问用户 + 禁子智能体）

headless 下从工具集移除两类工具（D-06）。在 `_run_chat` 构建 mode 工具注册表前，基于 `mode.tool_filter` 派生一个 `effective_tool_filter`，把以下 **runtime 名**并入 `exclude_names`（审查确认 `ToolFilter`/`ToolRegistry.subset` 均按 runtime 名过滤）：
- `builtin:AskUserQuestion`（LLM 名 `AskUserQuestion`）
- `fork:Agent`（LLM 名 `Agent`，fork 归属 builtin provider 集合）

非 headless 完全走原 `mode.tool_filter`，零影响。
> **审查补充**：`DEFAULT_BASE_PROMPT_COMMON` 与 skill guidance 中可能有鼓励使用 AskUserQuestion/Agent 的文案，仅靠 §2.6 末尾约束段不足以阻止；硬约束由本节的工具裁剪保证（智能体根本看不到这些工具）。

### 2.5 自动审批 + 不暂停

- `tool_approval`：headless 时使用 `AutoApproveToolApproval`。该类现位于 `server/scheduler.py`，审查确认 **host 当前没有 import server**（server/scheduler.py 反向 import host Engine），因此把它**下沉到 host**：新建 `host/tool_approval.py`（落点），`server/scheduler.py` 与 `server/socketio_handlers.py` 均改为从 host import。
- **审查修正——审批/暂停/终止由 host 统一决定，server 不参与**：approval、`pause_on_tools=set()`、`terminal_tools` 全部在 `_run_chat` 内根据 `request.headless` 设置，**不在 server 层设 AutoApprove**（否则 socket 入口与其他入口行为分叉）。server 只透传 `headless`/`output_schema`。
- `pause_on_tools`：headless 时传 `set()`（空集，显式覆盖 mode 的 `pause_on_tools`），保证一路跑到完成或交付。

### 2.6 提示词 headless 约束段

`PromptBuilder.build_prompt` 新增 `headless: bool`、`output_schema` 参数；新增 `_build_headless_constraint(output_schema)`，插入位置在所有上下文信息之后、日期提醒之前（让约束靠近末尾，权重更高）。约束内容（D-04）：
- 当前为执行模式，无人交互；
- 禁止向用户提问、禁止产出面向用户的对话式回复；
- 禁止派生子智能体；
- 干完（或确认无法完成）**必须**调用 `submit_result` 交付：成功填业务字段、`err_msg=""`；失败把原因写入 `err_msg`。

> 提示词修改属敏感项：本段为新增的、仅 headless 生效的独立片段，不改动任何现有 mode/solution 提示词；交由用户在确认设计时一并审阅文案。

### 2.7 结果下发与一致性

> **审查关键修正**：`chat:end` 由 **host orchestrator** 通过 `emit(handler, "chat:end", end_payload)` 发出、再经 `SocketBridge` 转发；`socketio_handlers.chat_send` **不接收 `engine.chat` 返回值**。因此「engine.chat 返回后在 server 把 result 并入已发出的 chat:end」行不通——`result` 必须在 host 构造 `end_payload` 时就带上。

- host：`agent_loop` 返回后，把 `terminal_payload` 写入 `ChatResult.structured_result`（新增字段，供调用者/测试用）；**同时**在 `_run_chat` 构造 `chat:end` 的 `end_payload` 时加入 `result=structured_result`（这才是 socket 正常路径的唯一来源）。`finish_reason="terminal_tool"` 映射为对外 `status`（见 2.8）。
- server：`ChatEnd` schema **显式新增** `result: Any | None = None`（虽 `_AllowExtraModel` 运行时已兼容，但显式字段才能让 SDK 类型生成不漏）；必要时加 `finish_reason`。server 不再「补发」result。
- `chat:end` 是本次 chat **主流的终止事件**，满足「最后一个事件吐出结果」（需求 3.1）。注意 orchestrator 在 `chat:end` 后可能启动 exit auto-compaction 后台任务（产生 compaction 事件），但对 headless SDK 而言 `chat:end` 仍是可靠的结束信号——SDK 收到 `chat:end` 即 resolve。
- **流式 / 历史一致性**（需求 3.4 / 7.2）：
  1. **成功结果**两条来源同值——流式 `chat:end.result`；历史从**最后一条 assistant message 的 `tool_calls` 中 `function.name == "submit_result"` 的 `arguments`** 解析（审查修正：来源是 assistant message 的 tool_calls，**不是** tool result entry）。历史投影显示 LLM 名 `submit_result`，按 LLM 名匹配或复用 registry 解析。这条经 `on_entry` 正常落库，审查已确认。
  2. **失败兜底结果**（软重试耗尽 / max_turns / 异常）是**系统合成物、非智能体交付**，历史里不存在对应的 submit_result tool-call。一致性要求在此**降级**为「失败信号两通道皆可得」：流式 `chat:end.result={..., err_msg}` + `status=failed`；历史侧从会话终态（`finish_reason` + 最后 assistant 文本）复原失败与原因。**不向历史塞入伪造的 submit_result entry**（保持历史真实）。SDK helper 对失败统一抛错，不依赖历史复原。

### 2.8 状态与失败语义

`finish_reason` → 对外结果的映射：
- `terminal_tool`：已交付。再看 `err_msg`：**空=成功，`status=completed`、session `COMPLETED`**；**非空=智能体自报失败，`status=failed`、session `FAILED`**（结果仍照常写入 `chat:end.result`，便于 SDK 取 `err_msg` 与依赖 `status` 的 socket 消费者/job monitor 都得到正确信号）。即「交付」不等于「成功」——`err_msg` 决定成败。
- 软重试耗尽 / `max_turns` / 自然结束且从未交付：`status` 标记失败，host 合成一个带 `err_msg` 的兜底结果（说明「未通过 submit_result 交付」+ 最后文本），写入 `chat:end.result`，使 SDK 始终能拿到结构化失败信号（需求 5.2 / 5.3）。
- 异常：沿用现有异常→`chat:end(status=failed)` 路径，附 `err_msg`（需求 5.4）。

## 3. 分模块改动清单（扩展点 file:line）

### core（最小、通用）
- `core/runtime/types.py`
  - `AgentLoopResult` 新增 `terminal_payload: dict[str, Any] | None = None`（现 ~73-80）。
- `core/runtime/loop.py`（现 1049 行，改后 ~1100，安全）
  - `agent_loop` 签名新增 `terminal_tools: set[str] | None = None`（接 `pause_on_tools` 后）与 `on_no_tool_call: Callable[[str], str | None] | None = None`（接 `on_entry` 后）。
  - `_apply_tool_result`（~874-958）：terminal_tools 判定放在 **tool message append / `tool:result:done` emit 之后、`pause` 与 `pause_on_tools` 检查之前**；判定用 `resolved_tool_name in terminal_tools and not tool_result.is_error`（**resolved runtime 名**）；payload 取 `item["exec_arguments"]`（要求非 None）；返回 `finish_reason="terminal_tool"` + `terminal_payload`。
  - 无 tool_calls 自然结束分支（~622-643）：在 **Stop hook deny 之后、background follow-up 之前**插入 `on_no_tool_call(last_output)` → 返回 str 则经 `_append_entry(..., on_entry)` 追加一条 `role=user` 提示并 `continue`，返回 None 维持原行为。

### host（headless 全部装配）
- `host/orchestrator/chat.py`
  - `ChatRequest`（~85-93）新增 `headless: bool=False`、`output_schema: dict|None=None`。
  - `ChatResult`（~96-110）新增 `structured_result: dict|None=None`。
  - `_run_chat`（~526+）：派生 `effective_tool_filter`（2.4）；通过 `mode_registry.load_dynamic_tools([DynamicToolEntry(runtime_name="headless:submit_result", llm_name="submit_result", ...)])` 注入（2.3）；headless 时设 `tool_approval=AutoApprove`、`pause_on_tools=set()`、`terminal_tools={"headless:submit_result"}`、`on_no_tool_call=软重试闭包`；prompt build 传 headless/output_schema；返回前 `structured_result=loop_result.terminal_payload`、按 §2.8 映射 status；**在构造 `chat:end` 的 `end_payload` 时加入 `result`（成功取 terminal_payload；失败合成 `{err_msg, ...}`）**。
- `host/tool_host/`（或就近）新增 `SubmitResultToolProvider`（per-request，`name="headless"`）：`build_spec(output_schema)` + `call_tool`（轻量校验 → ToolResult）。**不改全局 `BuiltinToolProvider`**。
- `host/orchestrator/prompt.py`
  - `build_prompt` 加 `headless`/`output_schema` 参数；新增 `_build_headless_constraint`；在 `_join_parts` 日期提醒前插入约束段。
- `host/_chat_service.py`（~27-50）、`host/fork_resume.py`（~36-160）
  - `__call__` / `_chat` 透传 `headless`、`output_schema` 至 `ChatRequest`（否则 server→orchestrator 断链）。
- 新建 `host/tool_approval.py`：`AutoApproveToolApproval`（2.5），`server/scheduler.py` 与 `server/socketio_handlers.py` 改引用此处，消除 host→server 依赖倒置。
- ModeSpec 相关（`host/sessions/modes/`）：**不改**，复用 executing。

### server（仅透传，不决定行为）
- `server/socket_schemas/__init__.py`
  - `ChatSend`（~22-30）新增 `headless: bool=False`、`output_schema: dict|None=None`。`ChatEnd`（~49-52）**显式新增** `result: Any | None = None`（必要时 `finish_reason`）。
- `server/socketio_handlers.py`
  - `chat_send`（~578-590）解析两字段；engine.chat 调用处（~873-882）**仅透传** `headless`/`output_schema`。**不在 server 设 AutoApprove、不补发 result**（审查修正：审批/暂停/终止/结果下发全部由 host `_run_chat` 统一处理，避免入口分叉）。
  - `scheduler.py` 原本对 `AutoApproveToolApproval` 的 import 改为指向 host 新落点。
- `server/bridge.py`：无需改（`chat:end`（含 `result`）由 orchestrator emit、经现有 `SocketBridge` 转发机制透传下发）。

### web TS SDK（@blade-hq/agent-kit）
- `src/client/types/socket-events.ts`：`ChatSendPayload` 加 `headless?`、`output_schema?`（string|object，按后端接收类型对齐）。
- 新增 `src/client/resources/headless.ts`：`HeadlessResource.run(prompt, { schema?, model?, timeoutMs? })` → createSession → socket emit chat:send(headless) → 等 `chat:end` → 取 `result` → 校验 `err_msg` → 返回结构化/文本 / 抛错。
- `src/client/blade-client.ts` 挂 `headless` 属性；`src/client/index.ts` 导出；`package.json` exports 如需补充。

### Python SDK（agent-kit-python）
- `src/blade_agent_kit/payloads.py`：chat:send payload 加 `headless`、`output_schema`。
- 新增 `src/blade_agent_kit/headless.py`：`HeadlessRunner.run(prompt, schema=?, model=?, timeout_secs=?)`，逻辑同 TS；`HeadlessError`。
- `client.py` 挂 `headless` property；`__init__.py` 导出。
- 依赖：`python-socketio[asyncio_client]` 已在 `pyproject.toml`，**无需新增**。

## 4. 关键决策映射

| 决策 | 落点 |
|---|---|
| D-01 纯 Socket.IO + SDK helper | §1、§3 server/SDK；不新增 REST 端点 |
| D-02 chat:send 一次性参数，不新建 mode/solution | ChatSend 加字段；复用 executing |
| D-03 submit_result terminal tool | §2.1 / §2.3 |
| D-04 executing + 自动审批 + 提示词约束 | §2.5 / §2.6 |
| D-05 output_schema 可选 | §2.3 两分支 |
| D-06 裁剪问用户/子智能体工具 | §2.4 |
| D-07 两端 SDK | §3 web TS / Python |
| D-08 强制 err_msg | §2.3 |
| D-09 软重试带上限 | §2.2 |

## 5. SDK helper 返回与错误语义

- 有 schema：从 `chat:end.result` 取 payload；`err_msg` 非空 → 抛错（`HeadlessError`/`Error`，消息=err_msg）；为空 → 返回业务字段（剔除 `err_msg`）。
- 无 schema：payload 为 `{result, err_msg}`；`err_msg` 非空 → 抛错；为空 → 返回 `result` 文本。
- 超时（默认 300s）、`system:error`、`status=failed` → 抛错，错误信息取自 `err_msg`/事件。
- helper 不暴露 socket 细节；session 由 helper 创建，结束后是否清理由后续迭代决定（首版保留 session 供追溯）。

## 6. 测试策略

- core：单测 `agent_loop` 的 `terminal_tools`（命中即 `terminal_tool` + payload；`is_error` 不终止）与 `on_no_tool_call`（返回 str 续跑、None 结束、闭包上限）。
- host：单测 `build_submit_result_spec`（两分支 + err_msg 注入 + required）、`_run_chat` headless 装配（工具裁剪、自动审批、terminal_tools、structured_result 映射、失败兜底）、`_build_headless_constraint`。
- server：单测 ChatSend 解析、chat_send 透传与 headless 自动审批、`chat:end.result` 下发。
- 一致性：构造一次 headless 会话，断言流式 `chat:end.result` 与 REST 历史回放（submit_result entry.arguments）结果一致（项目「流式/历史一致性」约定）。
- SDK：TS/Python helper 的 run() 在有/无 schema、err_msg 非空、超时下的返回与抛错。
- 回归：headless=false 时所有现有事件序列/工具集/提示词不变（需求 7.1）。

## 7. 边界与风险

- **CI 行数**：loop.py 改后 ~1100 < 1500；其余文件改动均小（需求 7.3）。
- **依赖倒置**：`AutoApproveToolApproval` 下沉 `host/tool_approval.py`，消除 host→server 依赖（§2.5）。
- **工具名准确性**：裁剪用 `builtin:AskUserQuestion`/`fork:Agent`（runtime 名）；submit_result 用动态注入的 `headless:submit_result`（runtime 名），terminal_tools 按此 runtime 名匹配。编码阶段以 `ToolRegistry` 实际注册为准。
- **schema 校验范围**：首版限「必填+类型」，不做完整 JSON Schema；LLM 已按 tool schema 生成，校验为兜底。
- **terminal_tools 与历史**：成功 submit_result 的 assistant tool-call arguments 须正常落库（`on_entry`）以支撑历史复原（§2.7）；失败兜底不要求历史同源（一致性降级，见 §2.7）；测试覆盖。
- **提示词文案**：headless 约束段为新增、仅 headless 生效；请用户确认文案。

## 8. 任务拆分预告（详见 tasks.md）

垂直切片，自底向上、每片可独立验证：
1. core：terminal_tools + on_no_tool_call + terminal_payload（含单测）。
2. host：submit_result 动态工具 + _run_chat headless 装配 + 提示词约束 + AutoApprove 下沉（含单测）。
3. server：ChatSend/ChatEnd 字段 + chat_send 透传 + 结果下发（含单测 + 一致性测试）。
4. web TS SDK：socket-events 字段 + HeadlessResource.run（含示例）。
5. Python SDK：payloads 字段 + HeadlessRunner.run（含示例）。
