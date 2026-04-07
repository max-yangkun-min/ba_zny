# 审查结论

## 严重问题

### 1. 仅靠 `TracingEventBridge` 无法完整覆盖 LLM request/response/error

- 设计把 tracing 数据源限定在 `EventHandler`（`docs/specs/260406-tracing-abstraction/design.md:21`, `docs/specs/260406-tracing-abstraction/design.md:64`），但当前 `agent_loop` 只会在 `llm.complete()` 成功返回后发 `llm:response:done`，失败路径直接冒泡到 `ChatOrchestrator`，没有任何 `llm:error` 事件可供桥接（`core/src/blade_agent/core/runtime/loop.py:237`, `core/src/blade_agent/core/runtime/loop.py:271`, `host/src/blade_agent/host/orchestrator/chat.py:289`）。
- 当前 `llm:response:done` 已经发生在 `_parse_arguments()` 之前（`core/src/blade_agent/core/runtime/loop.py:271`, `core/src/blade_agent/core/runtime/loop.py:303`），因此新增 `llm:response:raw` 不是“是否能记录解析前响应”的必要条件；真正缺的是失败事件和更完整的响应字段。
- 即使补 `llm:request:start`/`llm:response:raw`，事件仍然拿不到真正发给 SDK 的 payload 和 header，因为 `OpenAICompatLLMClient.complete()` 会再次 `_prepare_messages_for_request()`、补 `extra_body`/`provider_order`，并在 client 层附加 `default_headers`（`host/src/blade_agent/host/llm/client.py:195`, `host/src/blade_agent/host/llm/client.py:198`, `host/src/blade_agent/host/llm/client.py:216`, `host/src/blade_agent/host/llm/client.py:222`）。
- 还有多处 LLM 调用完全绕过 `agent_loop`：计划追踪（`host/src/blade_agent/host/orchestrator/plan_progress.py:301`）、标题生成（`host/src/blade_agent/host/_engine_helpers.py:106`）、记忆提取（`host/src/blade_agent/host/memory/store.py:242`）。
- 影响：transport/model error、compat 层改写后的真实请求、以及 loop 外 LLM 调用都不会被完整追踪，`TracingEventBridge` 方案达不到“完整捕获 llm request/response”的目标。

### 2. `TracingProvider` 的 async API 与当前同步事件系统不兼容，设计缺少调度与 flush 语义

- 当前 `EventHandler.on_event()`/`emit()` 是同步调用（`core/src/blade_agent/core/events.py:24`, `core/src/blade_agent/core/events.py:37`），但设计把 `TracingProvider.on_*` 全部定义为 async（`docs/specs/260406-tracing-abstraction/design.md:37`）。
- 设计没有说明 `TracingEventBridge` 在同步 `on_event()` 中如何驱动这些 async 方法，是阻塞等待、`asyncio.create_task()`，还是队列化串行。
- 这不是实现细节，而是语义缺口：它决定了事件顺序、chat 结束前是否已写完 trace、provider 异常如何回收、进程退出时 `flush()` 在哪里调用。
- 影响：如果桥里阻塞等待，tracing 会进入热路径；如果 fire-and-forget，则会出现 `chat:end` 先于 `llm:response` 真正落盘、退出前丢事件、以及后台 task 未处理异常的问题。

### 3. `dynamic_headers_fn(session_id)` 在现有 LLM API 下拿不到 session，且会在多条 profile clone 路径静默丢失

- `LLMClient.complete()` 和 `LLMRequestConfig` 都没有 `session_id`（`core/src/blade_agent/core/protocols/llm.py:13`, `core/src/blade_agent/core/runtime/types.py:48`），但设计要求 `dynamic_headers_fn: Callable[[str], dict[str, str]]`（`docs/specs/260406-tracing-abstraction/design.md:101`）。
- `LLMProfile` 用 `frozen dataclass` 并不是核心问题；真正的问题是当前有多处手动重建 `LLMProfile`。`OpenAICompatLLMClient._resolve_profile()` 在 backend 为空时直接重新 new 一个 `LLMProfile`（`host/src/blade_agent/host/llm/client.py:160`），`EngineConfig.create_profile()` / `fast_profile()` 也都手动 new（`host/src/blade_agent/host/llm/config.py:156`, `host/src/blade_agent/host/llm/config.py:179`）。
- 如果新增字段只依赖 dataclass `replace()` 自动保留，上述路径会把它静默丢掉；如果字段没有默认值，还会直接构造失败。
- `Engine.__init__` 当前先创建 `profile` 和共享 `_llm`，同时把 `config.fast_profile()` 交给 plan tracker（`host/src/blade_agent/host/engine.py:104`, `host/src/blade_agent/host/engine.py:110`, `host/src/blade_agent/host/engine.py:151`）。如果 dynamic headers 只绑到 root profile，fast model / 计划追踪路径依旧不会带 tracing headers。
- 结论：`frozen dataclass` 本身可兼容 callable 字段，但当前 API 形状不兼容 session-scoped header。更稳妥的入口是把 session 相关 header 放进 `LLMRequestConfig.extra_headers`，或者把 `session_id` 显式加入 `complete()` / `LLMRequestConfig`。

### 4. Langfuse 的 trace/span/generation 方案没有覆盖 `chat_run_id`、`turn`、`tool` 三个必要维度

- 设计要求 `chat -> trace`, `agent_loop turn -> span`, `LLM -> generation`, `tool -> span`（`docs/specs/260406-tracing-abstraction/design.md:126`），但示例实现只维护 `_traces[session_id]` 和 `_generations[session_id]`（`docs/specs/260406-tracing-abstraction/design.md:135`），没有 turn span，也没有 tool span 的 end。
- 当前事件里确实已有 `loop:turn`（`core/src/blade_agent/core/runtime/loop.py:201`），但 `TracingProvider` 接口和 `TracingEventBridge` 路由都没有消费它（`docs/specs/260406-tracing-abstraction/design.md:37`, `docs/specs/260406-tracing-abstraction/design.md:64`）。
- 当前 `tool:result:done` 事件只带 tool 名和 output，不带 `arguments`、`is_error`、`duration_ms`；runtime 也没有 `tool:start` 事件（`core/src/blade_agent/core/runtime/loop.py:298`, `core/src/blade_agent/core/runtime/loop.py:415`）。这意味着 Langfuse 即使收到 tool 事件，也没法正确补全 span 输入、状态和耗时。
- `chat:start` / `chat:end` 在每次 `Engine.chat()` 时都会触发（`host/src/blade_agent/host/orchestrator/chat.py:244`, `host/src/blade_agent/host/orchestrator/chat.py:320`），但 provider 接口只有 `session_id`，没有 chat-run 级别的唯一标识。按设计示例 `trace(id=session_id)` 会把同一 session 的多次对话轮次写进同一个 trace id，和“每次 chat 一个 trace”的语义不一致。
- 影响：Langfuse 树会退化成“一个 session 上挂若干 generation”，既不满足文档里的层级，也不利于回溯单次对话。

### 5. fork agent 的 tracing 传播会和 root loop 混淆

- 子 agent 复用同一个 `session_id`，只靠 `loop_name=agent:<uuid>` 区分（`host/src/blade_agent/host/_engine_helpers.py:145`, `host/src/blade_agent/host/_engine_helpers.py:195`）。
- 设计里的 `TracingProvider` 方法只接收 `session_id`，`TracingEventBridge` 也只计划路由 `chat:*` / `tool:*` / 新增 `llm:*` 事件（`docs/specs/260406-tracing-abstraction/design.md:37`, `docs/specs/260406-tracing-abstraction/design.md:64`）；没有 `agent:start` / `agent:end` 的 provider 钩子。
- 结果：child agent 的 generation/tool span 无法稳定绑定到父工具调用，也无法表达 parent-child 关系；如果状态仍然只按 `session_id` 存储，还会直接覆盖 root loop 的“当前 generation”。
- 这类问题本质上是并发安全问题而不是 `dict` 原子性问题：共享 provider 上的生命周期状态只有 session 维度，遇到 child loop、辅助 LLM 调用、同 session 多次 chat 时都会交叉覆盖。

## 高风险问题

### 6. 截断 JSON 修复策略过宽，容易把本应 fail 的非法输入修成“可执行但错误”的参数

- 当前 `_parse_arguments()` 对非法 JSON 会直接返回错误，不会执行工具（`core/src/blade_agent/core/runtime/loop.py:43`）。
- 设计的修复方案会先盲提 fenced code block，再枚举 suffix 把字符串补成任意可解析 dict（`docs/specs/260406-tracing-abstraction/design.md:210`, `docs/specs/260406-tracing-abstraction/design.md:218`）。
- 这会误修正很多非“尾部截断”的输入，例如中间缺逗号、字段值被截断、解释文本里夹了多个代码块，最终让工具在错误参数下继续执行。对高权限工具尤其危险。
- 建议至少收紧触发条件：只在 `JSONDecodeError.pos` 接近尾部、括号/引号统计满足“像截断”时才尝试修复；并把修复前原文与修复后结果同时记到 tracing / log。

### 7. `CompositeTracingProvider` 只处理“异常”，没有处理“阻塞”

- 设计只要求“任意一个后端抛异常不影响其他后端”（`docs/specs/260406-tracing-abstraction/design.md:58`），但没有规定广播模型。
- 如果 `CompositeTracingProvider` 顺序 await provider，一个慢 provider 仍会拖慢后续 provider；如果 `get_extra_headers()` 也顺序合并，阻塞会直接落在 LLM 请求热路径（`docs/specs/260406-tracing-abstraction/design.md:45`, `docs/specs/260406-tracing-abstraction/design.md:51`, `docs/specs/260406-tracing-abstraction/design.md:101`）。
- 这在多 session 并发时会扩大成全局抖动：Engine 共享同一个 `_llm` / provider 实例给所有会话（`host/src/blade_agent/host/engine.py:104`, `host/src/blade_agent/host/engine.py:110`），而 `ChatOrchestrator` 允许不同 session 同时运行（`host/src/blade_agent/host/orchestrator/chat.py:110`, `host/src/blade_agent/host/orchestrator/chat.py:120`）。
- 建议对每个 provider 使用独立队列或 `asyncio.gather(return_exceptions=True)` + 超时；同步 header provider 与异步 SDK provider 分离，避免让无关 provider 参与 `get_extra_headers()` 热路径。

## 本轮复审追加（已修复）

### 8. `TracingLLMClient` 仍可能把 provider 生成的 `X-Trace-*` header 泄露到真实 LLM API

- 原实现只移除了调用方传入的 `X-Trace-*` header，然后直接 `update(provider_headers)`；如果 provider 自己返回了 `X-Trace-*`，这些内部 header 仍会带到 OpenAI 兼容请求。
- 已修复：`core/src/blade_agent/core/tracing.py` 统一对调用方 header 和 provider header 做 `X-Trace-*` 过滤，只允许非 tracing header 出站。
- 已补测试：`tests/test_tracing.py::test_tracing_llm_client_drops_provider_trace_headers_from_outbound_request`

### 9. 工具 tracing 协议已定义但没有真实接线，Langfuse/后续 provider 拿不到 tool span

- 变更前只有 `tool:start` / `tool:result:done` 事件，没有任何地方调用 `TracingProvider.on_tool_start/on_tool_end`，实际运行时不会产出工具级 tracing。
- 已修复：`core/src/blade_agent/core/runtime/loop.py` 直接在真实工具执行前后调用 tracing provider，并覆盖成功路径和异常路径；工具抛异常时也会补 `on_tool_end(..., is_error=True)` 后再继续抛出。
- 已补测试：
  - `tests/test_core_loop.py::test_agent_loop_reports_tool_tracing_with_trace_context`
  - `tests/test_core_loop.py::test_agent_loop_reports_tool_tracing_when_tool_raises`

### 10. fork agent / plan progress / memory extraction 会丢 tracing 上下文，Helicone 从“全量请求生效”退化为“只覆盖主 chat”

- 移除 `EngineConfig.create_profile()` 里的 Helicone 硬编码后，只有主 chat 路径通过 `TracingLLMClient` 注入 header；fork agent、PlanProgressTracker、memory extraction 的独立 LLM client 会失去 Helicone/tracing 能力，属于兼容性回退。
- 已修复：
  - `ToolCallContext` 新增 `trace_context`，root chat 会把 `(session_id, chat_run_id, loop_name)` 传入上下文。
  - `host/src/blade_agent/host/_engine_helpers.py` 中 fork agent 继承父 chat 的 `chat_run_id`，只重写子 `loop_name`，保证多 agent 并发仍归属于同一次 chat run。
  - `host/src/blade_agent/host/orchestrator/plan_progress.py` 现在通过带 tracing 的 `llm_factory` 建 client，并按当前 `loop_name` 注入 trace header。
  - `host/src/blade_agent/host/memory/store.py` 的 `extract_memories()` 支持复用 Engine 包装后的 `_llm`，恢复 Helicone/tracing 覆盖。
  - `host/src/blade_agent/host/tracing/helicone.py` 仅在值非空时发送 `Helicone-Session-*`，避免向旧路径额外注入空 header。
- 已补测试：
  - `tests/test_orchestrator_chat.py::test_chat_orchestrator_injects_tracing_headers_and_callbacks`
  - `tests/test_orchestrator_chat.py::test_chat_orchestrator_passes_tracing_context_into_plan_progress_tracker`
  - `tests/test_plan_progress.py::test_plan_progress_tracker_injects_trace_headers_per_loop`
  - `tests/test_orchestrator_chat.py::test_engine_queues_and_finalizes_title_and_memory`

### 11. 当前剩余关注点

- `ChatOrchestrator` 仍会在 chat 结束时同步调用 `tracing_provider.flush()`；这不在 token/tool 热路径上，但会增加尾部时延。当前测试覆盖未发现功能性问题，后续如果 Langfuse flush 真实耗时明显，建议改成后台 flush + 进程退出前统一 drain。
