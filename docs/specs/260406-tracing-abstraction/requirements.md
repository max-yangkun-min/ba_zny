# 需求文档：LLM Tracing 抽象层

## 简介

当前项目通过 HTTP Header 硬编码方式集成 Helicone，缺乏统一的 tracing 抽象。本需求引入可插拔的 tracing 抽象层，支持多后端（Helicone、Langfuse 等）并存，覆盖完整的 Agent 生命周期，确保即使 LLM 返回格式异常也不丢失 tracing 数据。

## 关键决策

- **D-01**：tracing 抽象定义在 core 模块（协议），具体实现在 host 模块。core 保持零上游依赖
- **D-02**：采用两种集成模式并存：Header 注入模式（Helicone）+ SDK 异步上报模式（Langfuse）。抽象层必须同时支持这两种模式
- **D-03**：tracing 数据捕获点在 LLM 原始响应解析之前——即使后续解析失败，原始请求和响应也已被记录
- **D-04**：通过环境变量驱动后端选择（如 `TRACING_BACKENDS=helicone,langfuse`），零代码切换
- **D-05**：tracing 层的任何异常不得影响主业务流程（fail-open 语义）
- **D-06**：复用现有 EventHandler 体系作为数据源，新增 TracingProvider 协议作为数据消费端

## 需求

### 需求 1 - TracingProvider 协议

**用户故事：** 作为开发者，我想要一个统一的 tracing 接口，以便可以自由切换或组合不同的 tracing 后端

#### 验收标准

1. core 模块定义 `TracingProvider` 协议，包含以下生命周期方法：
   - `on_chat_start(session_id, metadata)` — 创建顶层 trace
   - `on_chat_end(session_id, metadata)` — 关闭顶层 trace
   - `on_llm_start(session_id, request)` — 记录 LLM 请求（含完整的 messages、tools、config）
   - `on_llm_end(session_id, response)` — 记录 LLM 原始响应（在解析 tool call 之前）
   - `on_llm_error(session_id, error)` — 记录 LLM 调用错误
   - `on_tool_start(session_id, tool_name, arguments)` — 记录工具调用开始
   - `on_tool_end(session_id, tool_name, result)` — 记录工具调用结果
   - `get_extra_headers(session_id)` — 返回需要注入到 LLM 请求中的 HTTP headers（用于 Helicone 等代理模式）
   - `flush()` — 强制刷新缓冲区（用于进程退出前确保数据发送）
2. 所有方法均为异步，且必须在内部捕获所有异常（fail-open）
3. 提供 `CompositeTracingProvider` 实现，将事件广播给多个后端

### 需求 2 - Helicone TracingProvider 实现

**用户故事：** 作为运维人员，我想要保留现有的 Helicone 监控能力，且不需要修改任何代码

#### 验收标准

1. 当 `HELICONE_API_KEY` 环境变量存在时，Helicone 后端自动启用
2. `get_extra_headers()` 返回 `Helicone-Auth`、`Helicone-Session-Id` 等 header
3. Helicone 后端仅通过 header 注入工作，不依赖任何 Helicone SDK
4. 移除 `EngineConfig.create_profile()` 中的 Helicone 硬编码逻辑，改由 TracingProvider 提供 headers

### 需求 3 - Langfuse TracingProvider 实现

**用户故事：** 作为开发者，我想要使用 Langfuse 进行细粒度的 Agent trace 分析

#### 验收标准

1. 当 `LANGFUSE_PUBLIC_KEY` 和 `LANGFUSE_SECRET_KEY` 环境变量存在时，Langfuse 后端自动启用
2. 支持自定义 `LANGFUSE_HOST` 用于自部署实例
3. 使用 Langfuse SDK 的 `trace` + `generation` + `span` 模型：
   - chat → trace
   - agent_loop turn → span
   - LLM 调用 → generation（含 input/output/model/usage）
   - 工具执行 → span
4. 即使 LLM 返回的 tool call arguments 不是合法 JSON，generation 也必须记录完整的原始响应
5. Langfuse SDK 调用失败不影响主流程

### 需求 4 - 原始响应捕获保证

**用户故事：** 作为开发者，我想要在 LLM 返回异常数据时也能事后排查，不丢失任何调用记录

#### 验收标准

1. `on_llm_end` 在 `_parse_arguments` 之前被调用，接收的是 LLM 返回的原始 message 对象
2. 如果 `_parse_arguments` 失败（返回 ToolResult error），tracing 层已经记录了完整的请求和响应
3. 对于流式响应，tracing 层记录的是累积后的完整消息，不是单个 delta

### 需求 5 - 环境变量驱动的后端配置

**用户故事：** 作为运维人员，我想要通过环境变量控制启用哪些 tracing 后端，无需改代码

#### 验收标准

1. 当以下环境变量存在时，对应后端自动启用：
   - `HELICONE_API_KEY` → Helicone
   - `LANGFUSE_PUBLIC_KEY` + `LANGFUSE_SECRET_KEY` → Langfuse
2. 多个后端可同时启用
3. 所有后端的环境变量都为空时，tracing 功能完全不加载（零开销）
4. `.env.example` 更新，包含所有 tracing 相关环境变量及注释说明

### 需求 6 - 解析容错增强

**用户故事：** 作为开发者，我想要 LLM 响应解析链路对私有化模型的异常返回有更强的容错能力

#### 验收标准

1. 当 tool call 的 `arguments` 字段是截断的 JSON 时（流式传输中断），尝试修复常见截断模式（如缺少闭合引号/括号）
2. 当 `arguments` 包含 JSON 前后的多余文本时（如 markdown 代码块包裹），自动提取其中的 JSON
3. 所有修复尝试失败后，fallback 到现有的错误处理（转为 ToolResult error）
4. 修复逻辑添加日志记录，便于排查私有化模型的兼容性问题
