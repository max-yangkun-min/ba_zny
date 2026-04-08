# 实施计划

- [x] 1. Core 层：TracingProvider 协议 + TracingLLMClient 装饰器 + loop.py 增强
  - **文件**: core/src/blade_agent/core/protocols/tracing.py (新建), core/src/blade_agent/core/tracing.py (新建), core/src/blade_agent/core/runtime/loop.py (修改), core/src/blade_agent/core/runtime/types.py (修改)
  - **做什么**:
    - 定义 TracingProvider Protocol + CompositeTracingProvider
    - 实现 TracingLLMClient 装饰器（包裹 LLMClient，拦截 complete()）
    - LLMRequestConfig 添加 with_extra_headers() 便捷方法
    - loop.py 新增 tool:start 和 llm:error 事件 emit
    - loop.py _parse_arguments 增加 markdown 代码块提取和收紧的截断修复
  - **完成标准**: `uv run pytest tests/` 全部通过；`uv run ruff check core/src/` 无错误
  - **测试**: 为 _parse_arguments 容错逻辑写单元测试
  - **关联决策**: D-01, D-03, D-05, D-06

- [x] 2. Host 层：Helicone + Langfuse 实现 + Engine/Orchestrator 集成
  - **文件**: host/src/blade_agent/host/tracing/__init__.py (新建), host/src/blade_agent/host/tracing/helicone.py (新建), host/src/blade_agent/host/tracing/langfuse.py (新建), host/src/blade_agent/host/llm/config.py (修改), host/src/blade_agent/host/engine.py (修改), host/src/blade_agent/host/orchestrator/chat.py (修改), .env.example (修改)
  - **做什么**:
    - 实现 HeliconeTracingProvider（header 注入）
    - 实现 LangfuseTracingProvider（SDK 异步上报，三元组状态管理）
    - create_tracing_provider() 工厂函数（环境变量驱动）
    - Engine.__init__ 中用 TracingLLMClient 包裹 LLM client
    - ChatOrchestrator._run_chat() 中生成 chat_run_id 并注入 tracing context headers
    - 从 EngineConfig.create_profile() 移除 Helicone 硬编码
    - .env.example 添加 Langfuse 环境变量说明
  - **完成标准**: `uv run ruff check host/src/` 无错误；配置 HELICONE_API_KEY 后启动 server 不报错；tracing headers 正确注入
  - **测试**: 工厂函数单元测试（验证环境变量驱动的 provider 创建）
  - **关联决策**: D-02, D-04, D-05, D-06
