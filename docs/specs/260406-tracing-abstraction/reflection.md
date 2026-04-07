# 实现反思

## 本轮直接修复的问题

### 1. Langfuse Provider 与真实 SDK 版本不兼容

- 变更前实现假定 Langfuse 提供 `trace()` / `trace.generation()` / `trace.span()` 风格 API。
- 当前工作区实际安装的是 Langfuse 3.x，真实可用的是 `start_span()` / `start_generation()` / `update_trace()` / `update()` / `end()`。
- 这不是风格问题，而是运行时会直接失效的功能性缺陷。
- 已修复：
  - 改为基于 Langfuse 3.x API 创建 root span / turn span / generation / tool span
  - 用 `create_trace_id(seed=chat_run_id)` 生成合法 trace id，避免把 UUID 直接塞进 Langfuse trace context
  - generation 现在记录 input/output/model/usage
  - tool span 现在记录 input/output/error/duration
  - chat 结束时显式更新 trace 元数据并关闭 root span

### 2. `TRACING_BACKENDS` 决策落地不完整

- 变更前只能通过各后端密钥“自动启用”，无法在多套密钥同时存在时显式选择只启用某个 backend。
- 这会把 D-04 从“环境变量选择后端”悄悄收窄成“环境变量存在即全部启用”。
- 已修复：
  - `create_tracing_provider()` 新增 `TRACING_BACKENDS` 解析
  - 支持 `helicone,langfuse` allowlist
  - `.env.example` 已补充说明

### 3. 对话后置 LLM 调用会丢失 tracing 上下文

- 变更前主 chat 已注入 trace context，但标题生成、记忆提取这两条后置 LLM 路径没有继承 chat run 上下文。
- 结果是 Helicone header 仍可能生效，但无法稳定归属于同一次 chat run；Langfuse 更无法继续挂到同一 trace。
- 已修复：
  - `ChatResult` 回传 `trace_context`
  - Engine 在排队 `pending_title` / `pending_memory` 时一并保存 `trace_context`
  - `maybe_generate_session_title()` 和 `extract_memories()` 现在都会注入同一 `chat_run_id`，分别使用 `meta:title` / `meta:memory` loop name

### 4. 参数解析容错只覆盖 fenced code block，未覆盖“JSON 前后夹杂文本”

- 需求 6 明确要求在 JSON 前后有多余文本时尝试提取其中 JSON。
- 变更前只处理 markdown code block，没有处理常见的“说明文字 + JSON + 尾注”场景。
- 已修复：
  - `_parse_arguments()` 新增 wrapped-text JSON 提取
  - 保持原有“中间结构损坏不修复、尾部截断才修复”的收紧策略
  - 新增单测覆盖：
    - 包裹文本中的 JSON 提取
    - 尾部截断 JSON 修复
    - 中段损坏 JSON 继续报错，不执行工具

### 5. `flush()` 被 `on_chat_end()` 异常短路

- 变更前 `on_chat_end()` 和 `flush()` 包在同一个 `try` 里，前者抛异常时后者不会执行。
- 这违背了 fail-open 语义下“尽量 flush”的目标。
- 已修复：
  - `ChatOrchestrator` 中拆成两个独立 `try`

## 代码质量与架构反思

### 代码质量

- Langfuse 状态管理从“伪 v2 trace 对象”改成了明确的 root span / turn span / generation / tool span 四层状态，状态命名和清理路径更直白。
- `trace_id` 生成集中在 provider 内部，不再把非法 ID 传播到各处。
- 后置 LLM tracing 透传改成 `ChatResult.trace_context -> pending task -> helper` 的单向数据流，避免再次硬编码 header。
- `_parse_arguments()` 的增强保持了“先提取、再解析、最后只对尾部截断做修复”的顺序，避免把修复策略放宽成危险的“任意坏 JSON 都尝试修补”。

### 架构合理性

- D-01 / D-02 / D-03 / D-04 / D-05 当前实现已经闭环，且关键逻辑分别留在 core 协议层、core LLM 装饰器层、host provider 层、host orchestrator 层，没有再次把 tracing 逻辑回灌到 profile 配置里。
- Langfuse provider 现在对真实 SDK 版本有明确适配，避免“测试可过、运行即坏”的假集成。
- 后置任务沿用同一 `chat_run_id`，但使用独立 loop name，既保留归因，又不污染主 loop。

### 关于 D-06

- 原始需求中的 D-06 是“复用现有 EventHandler 体系作为数据源”。
- 这一点在设计 v2 已显式调整为：
  - LLM request/response/error 走 `TracingLLMClient`
  - chat/tool 事件继续发到 EventHandler，供前端和日志使用
  - tool tracing 由 runtime 直接调用 provider
- 因此当前实现**没有**把 tracing 完全建立在 EventHandler 之上，但这次调整是设计文档里公开写明的架构改动，不属于“悄悄简化”。
- 本轮未再继续把实现拉回纯事件桥接模式，因为那会重新引入“拿不到真实请求 payload / header / transport error”的问题。

## 决策核对

| 决策 | 结果 | 结论 |
| --- | --- | --- |
| D-01 | core 定义协议，host 提供实现 | 已完成 |
| D-02 | 同时支持 Header 注入 + SDK 上报 | 已完成 |
| D-03 | 原始响应在解析前记录 | 已完成 |
| D-04 | 通过环境变量选择 backend | 已完成，本轮补齐 `TRACING_BACKENDS` |
| D-05 | tracing 异常不影响主流程 | 已完成，本轮补齐 `flush` 不被短路 |
| D-06 | EventHandler 作为 tracing 数据源 | 已在 design v2 中显式改造为“LLM 装饰器 + 事件补充”，非静默缩 scope |

## 本轮验证

- `uv run pytest tests/test_tracing.py tests/test_host_tracing.py tests/test_core_loop.py tests/test_orchestrator_chat.py tests/test_plan_progress.py tests/test_host_llm.py tests/test_core_types.py`
- `uv run ruff check core/src/blade_agent/core/runtime/loop.py host/src/blade_agent/host/_engine_helpers.py host/src/blade_agent/host/memory/store.py host/src/blade_agent/host/engine.py host/src/blade_agent/host/orchestrator/chat.py host/src/blade_agent/host/tracing/__init__.py host/src/blade_agent/host/tracing/langfuse.py tests/test_core_loop.py tests/test_host_tracing.py tests/test_orchestrator_chat.py`
