# 对抗性审查结论

## 总体结论

设计主线可行：headless 作为 `chat:send` 的请求级开关、在 host `_run_chat` 装配动态 `submit_result`、core 增加 terminal tool 出口与自然结束软重试，整体能贴合现有架构。

但设计中存在若干事实错误和链路缺口，必须修正后再进入实现，重点是：动态工具注册方式、`chat:end.result` 的 emit 点、`submit_result` 工具名/provider 归属、历史复原来源、以及失败兜底结果的落库一致性。

## 逐条核实

### 1. core/runtime/loop.py

- 断言：`agent_loop` 存在「无 tool_calls 自然结束分支」，且已有「Stop hook deny -> 追加 user 消息 -> continue」软重试范式。
  核实结果：成立。当前分支在 `core/src/blade_agent/core/runtime/loop.py` 约 622-643；`check_stop(...).decision == "deny"` 时会 `_append_entry` 一条 `role=user` reminder，然后 `turn_index += 1` 并 `continue`。
  是否需要修正：设计无需大改。
  建议：`on_no_tool_call` 可插在 Stop hook deny 之后、background follow-up 之前或之后；若要保证 headless 催交付优先，建议放在 Stop hook 之后、background follow-up 之前，并同样通过 `_append_entry(..., on_entry)` 落库。

- 断言：`_apply_tool_result` 的 pause 检查附近可插入 `terminal_tools` 判定，`not tool_result.is_error` 能避免校验失败也终止。
  核实结果：成立。`_apply_tool_result` 当前先 append tool message、emit `tool:result:done`，再检查 `tool_result.pause` 与 `pause_on_tools`。在这两个 pause 检查前后均可插入 terminal 判定；使用 `not tool_result.is_error` 可避免校验失败终止。
  是否需要修正：需要补充顺序要求。
  建议：terminal 判定应放在 append/emit 之后、pause 检查之前；这样成功的 `submit_result` 既会落库/投影，又不会被误当作 pause。

- 断言：terminal 出口可拿到工具入参变量 `exec_arguments`。
  核实结果：成立。`_execute_tool_call` 返回的 item 中包含 `"exec_arguments"`，`_apply_tool_result` 当前已在 pause_on_tools 分支读取它。
  是否需要修正：无需修正。
  建议：terminal payload 直接取 `item["exec_arguments"]`，并要求非 `None`。

- 断言：`AgentLoopResult` 加字段安全。
  核实结果：基本成立。`AgentLoopResult` 是 `@dataclass(frozen=True, slots=True)`，新增带默认值字段不会破坏现有构造点；当前构造点均使用关键字或只传 `output/turns_used`。
  是否需要修正：无需修正。
  建议：字段放在末尾，默认 `None`，避免位置参数兼容风险。

- 断言：`loop.py` 当前约 1049 行，改后安全小于 1500。
  核实结果：成立。当前 `wc -l` 为 1049 行。
  是否需要修正：无需修正。

### 2. host

- 断言：`ChatOrchestrator._run_chat` 能拿到 `ChatRequest.headless/output_schema` 并在工具注册表、`agent_loop`、`PromptBuilder` 三处装配。
  核实结果：当前还拿不到，因为 `ChatRequest` 无这两个字段；但加字段后 `_run_chat` 是正确装配点。当前 `_run_chat` 已集中构建 `mode_registry`、`prompt`，并在内部 `_call_agent_loop` 调 `agent_loop`。
  是否需要修正：设计表述应改为“加字段后可在此装配”，不是现状已有。
  建议：同时修改 `ChatService.__call__`、`Engine._chat` 入口透传，否则 server 到 orchestrator 会断链。

- 断言：mode 工具注册表支持运行时追加动态工具，类似 `load_dynamic_tools`。
  核实结果：成立但设计的 provider 归属假设不准确。`MutableLoopToolRegistry` 确有 `load_dynamic_tools(entries: list[DynamicToolEntry])`，用于 loop-local 注入。但动态 entry 需要明确 `runtime_name`、`llm_name`、`local_name`、`spec`、`provider`，不能只在 `BuiltinToolProvider` 上新增 `build_submit_result_spec` 就自动出现。
  是否需要修正：需要修正。
  建议：最小做法是新增一个小型 provider（例如 `SubmitResultToolProvider`，`name="headless"` 或独立类），然后构造 `DynamicToolEntry(runtime_name="headless:submit_result", llm_name="submit_result", local_name="submit_result", provider=provider, spec=...)` 注入。若坚持 `builtin:submit_result`，要确认 base registry 没有 builtin 同名，并用动态 entry 的 provider 执行；不要修改全局 `BuiltinToolProvider` 造成非 headless 暴露风险。

- 断言：工具裁剪名为 `builtin:AskUserQuestion` / `fork:Agent` / `builtin:submit_result`，`tool_filter.exclude` 按 runtime 名。
  核实结果：前两者成立，第三者不成立或至少未实现。`AskUserQuestion` runtime 名是 `builtin:AskUserQuestion`，LLM 名是 `AskUserQuestion`；`Agent` runtime 名是 `fork:Agent`，LLM 名因 fork 属 builtin provider 集合而暴露为 `Agent`。`ToolFilter.include_names/exclude_names` 和 `ToolRegistry.subset(exclude_tools=...)` 都按 runtime 名过滤。
  是否需要修正：需要修正。
  建议：`terminal_tools` 也必须用 `resolve_from_llm` 后的 runtime 名匹配。若动态注入采用 `headless:submit_result`，则 terminal set 应是 `{"headless:submit_result"}`，不是 `{"submit_result"}` 或未经注册的 `builtin:submit_result`。

- 断言：`AutoApproveToolApproval` 当前在 server/scheduler.py，下沉到 host 可行，且避免 host import server。
  核实结果：成立。host 当前没有 import server；server/scheduler.py 定义了 `AutoApproveToolApproval` 并 import host `Engine`，所以下沉到 host 可避免反向依赖。
  是否需要修正：需要明确落点。
  建议：放到 `host/src/blade_agent/host/tool_approval.py` 或 `host/src/blade_agent/host/orchestrator/tool_approval.py`，server scheduler 和 socket handler 均从 host import。

- 断言：`PromptBuilder.build_prompt` 参数与 `_join_parts` 顺序支持在日期提醒前插入 headless 约束。
  核实结果：成立。`build_prompt` 当前末尾顺序是 runtime context、env keys hint、date reminder；插入 date reminder 前可行。
  是否需要修正：无需修正。
  建议：同时修正 `DEFAULT_BASE_PROMPT_COMMON` 和 skill guidance 中鼓励 AskUserQuestion/Agent 的冲突，只靠末尾约束可能不够；headless 可通过工具裁剪保证硬约束。

- 断言：`ChatResult` 加 `structured_result` 安全。
  核实结果：成立。`ChatResult` 是 frozen slots dataclass，加末尾默认字段安全；当前返回构造使用关键字。
  是否需要修正：无需修正。

### 3. server

- 断言：`ChatSend` 加 `headless/output_schema`、`ChatEnd` 加 `result` 可行，`ChatEnd` 是 `_AllowExtraModel`。
  核实结果：成立。`ChatSend` 当前无字段；`ChatEnd` 继承 `_AllowExtraModel`，可以额外携带 `result`，但显式字段更利于 SDK schema 生成。
  是否需要修正：建议显式加字段。

- 断言：`chat_send -> engine.chat` 链路可透传；headless 时在 server 设置 `AutoApproveToolApproval` 位置合适。
  核实结果：透传可行但链路不完整。当前 `chat_send` 调 `engine.chat(...)` 后不接收返回值；`engine.chat`/`ChatService` 当前也无 headless/output_schema 参数。server 设置 auto approve 可行，但更一致的最小改法是在 host `_run_chat` 内根据 `request.headless` 覆盖 approval 和 pause，避免 server 和其他入口行为分叉。
  是否需要修正：需要修正。
  建议：server 只解析并透传 `headless/output_schema`；host 统一决定 `tool_approval`、`pause_on_tools`、terminal_tools。

- 断言：`chat:end` 是最后一个事件，且可在 server 把 `structured_result` 并入 payload。
  核实结果：设计有缺口。正常路径的 `chat:end` 是 orchestrator 内通过 `emit(handler, "chat:end", ...)` 发出，再由 `SocketBridge` 转发；`socketio_handlers` 只在取消/异常等 fallback 路径直接 emit。当前 `chat_send` 不使用 `engine.chat` 返回值，所以不能“engine.chat 返回后再把 result 并入已发出的 chat:end”。
  是否需要修正：必须修正。
  建议：`structured_result/result` 必须在 host orchestrator 构造 `end_payload` 时加入并 emit；`ChatResult.structured_result` 只是给调用者/测试用，不能作为 socket 正常路径的唯一来源。异常 fallback 若要携带 headless 失败结果，也要在 socket handler 自行合成或让 host 捕获并 emit。

- 断言：`chat:end` 是最后一个事件。
  核实结果：对 socket 控制流基本成立，但不是所有后台副作用都结束。orchestrator 在 `chat:end` 后会启动 exit auto compaction 后台任务，可能产生 compaction 事件；对 headless SDK 等待结果而言，`chat:end` 仍可作为结束信号。
  是否需要修正：需要在设计中限定“本次 chat 主流的终止事件”。

### 4. 流式/历史一致性

- 断言：结构化结果可从 `submit_result` 的 tool-call entry(arguments) 在 REST 历史侧复原，且 submit_result 会经 `on_entry` 正常落库。
  核实结果：部分成立。assistant message 的 `tool_calls` 会先 `_append_entry`，tool result message 也会 `_append_entry`；因此成功调用 `submit_result` 的 arguments 会进入历史。历史投影里的 tool call arguments 来自 assistant `tool_calls.function.arguments`，不是 tool result entry。
  是否需要修正：需要修正文案。
  建议：历史侧复原应从最后一个 `tool_calls` 中 `function.name` 对应 `submit_result` 的 assistant message arguments 解析，而不是从 tool result message。还要注意历史投影显示的是 LLM 名 `submit_result`，若要按 runtime 名判断，需要复用 registry 解析或同时接受 LLM 名。

- 断言：失败兜底结果也能保持流式/历史一致。
  核实结果：当前设计不足。软重试耗尽、max_turns、异常时如果只在 `chat:end.result` 合成 `{err_msg: ...}`，历史里没有对应 `submit_result` tool-call arguments，REST 历史无法同源复原。
  是否需要修正：必须修正。
  建议：失败兜底要么追加一个明确的历史事件/entry 保存 `structured_result`，并让 REST 投影读取；要么接受“未交付失败”无法从 submit_result 历史复原，并更新一致性设计。

### 5. 其他事实错误与最小改法

- 断言：`submit_result` runtime 名是 `builtin:submit_result`。
  核实结果：当前不存在。若作为 dynamic tool 注入，其 runtime 名由 `DynamicToolEntry.runtime_name` 决定；LLM 名可以是 `submit_result`。
  是否需要修正：必须修正。
  建议：采用独立 runtime 名如 `headless:submit_result` 更清晰，避免污染 builtin 全局 provider。

- 断言：terminal_tools 匹配语义。
  核实结果：必须匹配 runtime 名。`agent_loop` 先 `resolve_tool_name(llm_tool_name)`，pause_on_tools 当前也是用 resolved runtime name 判断。
  是否需要修正：必须明确。
  建议：terminal 判定只使用 `resolved_tool_name in terminal_tools`，不要匹配 LLM 名。

- 断言：`submit_result` 校验失败不终止的职责划分自洽。
  核实结果：成立，前提是 `call_tool` 对校验失败返回 `ToolResult(is_error=True)`，loop terminal 判定加 `not tool_result.is_error`。但 post hook deny 也会把成功结果改为 error，从而不终止。
  是否需要修正：无需大改。
  建议：测试覆盖“参数校验失败 -> tool result error -> 继续下一轮”和“参数校验成功 -> terminal_tool -> end_payload.result”。

- 断言：`ChatEnd` result 可以只靠 `_AllowExtraModel`。
  核实结果：运行时可行，但 SDK 类型生成会漏字段。
  是否需要修正：建议修正。
  建议：显式添加 `result: Any | None = None`、必要时添加 `finish_reason`。

## 建议的最小修正版方案

1. core：在 `AgentLoopResult` 末尾加 `terminal_payload`；`agent_loop` 加 `terminal_tools` 和 `on_no_tool_call`；terminal 判断使用 resolved runtime name，放在 tool result append/emit 后、pause 前。
2. host：`ChatRequest/ChatService/Engine._chat` 全链路加 `headless/output_schema`；`_run_chat` 统一处理 auto approve、清空 pause、工具裁剪、动态注入、prompt 参数和 `chat:end.result`。
3. dynamic submit_result：优先用独立 per-request provider + `DynamicToolEntry(runtime_name="headless:submit_result", llm_name="submit_result")`，不要依赖全局 builtin provider 自动注册。
4. server：`ChatSend/ChatEnd` 显式加字段；socket handler 只透传 headless/output_schema，不在正常路径等待 `ChatResult` 后补发 result。
5. 一致性：成功结果可从最后一次 `submit_result` assistant tool call arguments 复原；失败兜底需要新增历史可复原来源，不能只放 socket `chat:end.result`。
