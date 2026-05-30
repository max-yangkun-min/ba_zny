# Headless 实现硬审结论

审查范围：`git diff main...HEAD` 全部改动。

## 结论

1. 问题：host 内部异常路径的 headless `chat:end` 未携带 `result.err_msg`。
   - 严重度：高
   - 是否修复：已修复，提交 `6a99d513 fix: 补齐 headless 异常结束结果`
   - 说明：`ChatOrchestrator._run_chat` 的通用 `except Exception` 分支只发 `system:error` 和无 `result` 的 `chat:end`，导致 SDK 无法按 headless 约定读取最终错误。现已在 headless 异常结束时补 `{err_msg: str(exc)}`，无 schema 时同时补 `result: ""`，并加定向单测。

2. 问题：`terminal_tools` 匹配语义。
   - 严重度：无问题
   - 是否修复：否
   - 说明：core 使用 `resolve_tool_name()` 后的 runtime 名匹配；host 传入 `{"headless:submit_result"}`，与动态工具 `runtime_name` 一致。

3. 问题：自然结束软重试上限与计数。
   - 严重度：无问题
   - 是否修复：否
   - 说明：计数闭包只在 headless 无 tool_calls 分支递增，最多返回两次提醒，第三次放行为正常结束并由 host 映射为缺少 `submit_result` 的失败结果。

4. 问题：`submit_result` 校验失败仍终止。
   - 严重度：无问题
   - 是否修复：否
   - 说明：terminal 判定在 tool message append/emit 后、pause 前，且带 `not tool_result.is_error`；provider 校验失败会继续 loop，不会 terminal。

5. 问题：`output_schema` 合并可能修改调用方原对象。
   - 严重度：无问题
   - 是否修复：否
   - 说明：`properties` 与 `required` 都是新容器，注入 `err_msg` 不会修改调用方传入的顶层 schema；嵌套 schema 对象是共享引用，但当前实现不写嵌套对象。

6. 问题：异常结构 schema（非 dict、`properties` 非 dict、`required` 非 list）。
   - 严重度：低
   - 是否修复：否
   - 说明：server 只透传 dict；host 对 `properties`/`required` 做类型降级。异常 schema 可能生成较弱工具约束，但不会破坏运行。

7. 问题：工具裁剪 runtime 名是否命中。
   - 严重度：无问题
   - 是否修复：否
   - 说明：`ToolRegistry.subset(exclude_tools=...)` 按 runtime 名过滤；`builtin:AskUserQuestion`、`fork:Agent` 是实际注册 runtime 名。

8. 问题：动态注入受 `narrow_mode_registry_to_session_mcp` 影响。
   - 严重度：无问题
   - 是否修复：否
   - 说明：MCP narrow 先执行，`headless:submit_result` 后注入到 `MutableLoopToolRegistry`；不会被 MCP provider 裁剪误删。

9. 问题：headless 自动审批绕过边界。
   - 严重度：中，设计风险
   - 是否修复：否
   - 说明：当前实现会自动审批剩余可见工具；`AskUserQuestion` 和 `fork:Agent` 已裁剪，但 Bash/File 等工具仍会自动执行。这符合“无人值守”设计意图，不是实现 bug；风险边界依赖调用方只对可信 headless 会话开放。

10. 问题：流式 `chat:end.result` 与历史复原同源同值。
    - 严重度：低，条件性风险
    - 是否修复：否
    - 说明：正常路径二者都来自同一次 `submit_result` arguments；若未来 hook/approval 修改 `submit_result` 入参，`terminal_payload` 会取修改后参数，而历史 assistant `tool_calls.arguments` 仍是模型原始参数，可能不同。当前 headless AutoApprove 不修改入参，未发现实际不一致。

11. 问题：重复调用 `submit_result`。
    - 严重度：低
    - 是否修复：否
    - 说明：第一个成功的 terminal tool 会结束 loop；同一非 fork batch 中后续工具不会再执行。若模型在 terminal 前先调用其他工具，会按现有 agent loop 顺序执行，这是既有机制。

12. 问题：TS SDK 事件订阅竞态/泄漏/session 过滤。
    - 严重度：低
    - 是否修复：否
    - 说明：监听器先注册，再 emit subscribe/send；cleanup 会 off 并 unsubscribe。`chat:end`/`system:error` 按 `session_id` 过滤；无 `session_id` 的 `system:error` 会终止当前 run，用于接住鉴权/校验失败。未发现会导致实际错误的泄漏。

13. 问题：Python SDK 超时/错误清理。
    - 严重度：无问题
    - 是否修复：否
    - 说明：`asyncio.wait_for` 取消 `_wait_for_chat_end` 后，底层 async generator 的 `finally` 会 close subscription 并 best-effort `chat:stop`/unsubscribe。

14. 问题：headless=false 回归。
    - 严重度：无问题
    - 是否修复：否
    - 说明：新增字段都有默认值；host 仅在 `request.headless` 为真时注入工具、裁剪工具、自动审批、terminal 和提示词约束。

## 验证

- `uv run ruff check host/src/ tests/test_orchestrator_chat.py`
- `uv run pytest tests/test_orchestrator_chat.py::test_chat_orchestrator_headless_exception_end_includes_result tests/test_orchestrator_chat.py::test_chat_orchestrator_headless_wires_tools_and_result tests/test_orchestrator_chat.py::test_chat_orchestrator_headless_fallback_result_on_missing_submit -q`
- `uv run ruff check core/src/ host/src/ server/src/ agent-kit-python/src agent-kit-python/tests`
- `uv run pytest tests/test_core_loop.py tests/test_orchestrator_chat.py::test_chat_orchestrator_headless_wires_tools_and_result tests/test_orchestrator_chat.py::test_chat_orchestrator_headless_fallback_result_on_missing_submit tests/test_orchestrator_chat.py::test_chat_orchestrator_headless_exception_end_includes_result tests/test_server_socketio_handlers.py::test_chat_send_schema_accepts_headless_fields tests/test_server_socketio_handlers.py::test_chat_send_passes_headless_fields_to_engine tests/test_server_socketio_handlers.py::test_headless_chat_end_result_matches_submit_result_history agent-kit-python/tests -q`
- `pnpm --dir web --filter @blade-hq/agent-kit typecheck`
- `pnpm --dir web --filter @blade-hq/agent-kit test -- tests/blade-client.test.ts`
- `pnpm --dir web lint`（通过，保留 4 个既有 warning）
- `pnpm --dir web typecheck`
