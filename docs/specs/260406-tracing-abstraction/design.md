# 技术设计：LLM Tracing 抽象层（v2，整合审查反馈）

## 架构概览

```
┌──────────────────────────────────────────────────────┐
│                      core 模块                        │
│  TracingProvider (Protocol)  — 纯协议，零依赖          │
│  CompositeTracingProvider    — 多后端广播              │
│  TracingLLMClient            — LLMClient 装饰器       │
│  loop.py 新增事件: tool:start, llm:error              │
└──────────────────────────────────────────────────────┘
                        ↑ 实现
┌──────────────────────────────────────────────────────┐
│                      host 模块                        │
│  HeliconeTracingProvider  (header 注入，无 SDK)        │
│  LangfuseTracingProvider  (SDK 异步上报)              │
│  create_tracing_provider()  环境变量驱动工厂           │
└──────────────────────────────────────────────────────┘
```

### v1 → v2 关键变更（回应审查问题 #1-#5）

| 审查问题 | v1 方案 | v2 修正 |
|----------|---------|---------|
| #1 EventBridge 无法捕获真实请求/错误 | TracingEventBridge 监听事件 | **TracingLLMClient 装饰器**包裹真实 LLMClient，在 `complete()` 内部拦截 |
| #2 async/sync 不兼容 | 未说明 | TracingProvider 方法全部 **同步**（Langfuse SDK 内部有后台 worker） |
| #3 dynamic_headers_fn 拿不到 session_id | 在 LLMProfile 上加 callable | 通过 **`LLMRequestConfig.extra_headers`** 注入，orchestrator 已有 session_id |
| #4 Langfuse 层级退化 | trace(id=session_id) | 用 **(session_id, chat_run_id, loop_name)** 三元组做状态 key |
| #5 fork agent 混淆 | 只按 session_id 存储 | loop_name 作为状态维度，子 agent span 挂在父 tool span 下 |

## 详细设计

### 1. TracingProvider 协议（core）

位置：`core/src/blade_agent/core/protocols/tracing.py`

```python
@runtime_checkable
class TracingProvider(Protocol):
    """可观测性后端协议。所有方法同步、fail-open。"""

    def on_chat_start(self, *, session_id: str, chat_run_id: str, metadata: dict[str, Any]) -> None: ...
    def on_chat_end(self, *, session_id: str, chat_run_id: str, metadata: dict[str, Any]) -> None: ...

    def on_llm_request(self, *, session_id: str, chat_run_id: str, loop_name: str,
                       messages: list[dict], tools: list[dict] | None, model: str) -> None: ...
    def on_llm_response(self, *, session_id: str, chat_run_id: str, loop_name: str,
                        response: dict[str, Any], duration_ms: float) -> None: ...
    def on_llm_error(self, *, session_id: str, chat_run_id: str, loop_name: str,
                     error: Exception, duration_ms: float) -> None: ...

    def on_tool_start(self, *, session_id: str, chat_run_id: str, loop_name: str,
                      tool_name: str, arguments: dict) -> None: ...
    def on_tool_end(self, *, session_id: str, chat_run_id: str, loop_name: str,
                    tool_name: str, result: str, is_error: bool, duration_ms: float) -> None: ...

    def get_extra_headers(self, *, session_id: str, chat_run_id: str) -> dict[str, str]: ...
    def flush(self) -> None: ...
```

关键设计决策：
- **所有方法同步**：Langfuse SDK 的 `trace()`/`generation()` 本身就是同步入口 + 后台 flush，不需要 async
- **三元组标识**：`(session_id, chat_run_id, loop_name)` 精确定位到每次对话中每个 agent 的每轮调用
- **`chat_run_id`**：每次 `ChatOrchestrator.chat()` 生成一个 UUID，区分同一 session 的多次对话
- 每个方法实现中必须 `try/except` 包裹（fail-open）

### 2. CompositeTracingProvider（core）

位置：同 `core/src/blade_agent/core/protocols/tracing.py`

```python
class CompositeTracingProvider:
    def __init__(self, providers: list[TracingProvider]) -> None:
        self._providers = providers

    def on_llm_request(self, **kwargs):
        for p in self._providers:
            try:
                p.on_llm_request(**kwargs)
            except Exception:
                logger.warning("Tracing provider %s failed", type(p).__name__, exc_info=True)

    def get_extra_headers(self, **kwargs) -> dict[str, str]:
        headers: dict[str, str] = {}
        for p in self._providers:
            try:
                headers.update(p.get_extra_headers(**kwargs))
            except Exception:
                logger.warning("Tracing provider %s.get_extra_headers failed", type(p).__name__, exc_info=True)
        return headers
    # ... 其他方法同理
```

- 顺序调用，每个 provider 独立 try/except
- `get_extra_headers` 合并结果；因为都是同步方法，不存在阻塞问题（Langfuse 不需要 header，Helicone 的 header 是纯内存操作）

### 3. TracingLLMClient 装饰器（core）

位置：`core/src/blade_agent/core/tracing.py`

**核心突破**：不再依赖 EventHandler 事件流，直接包裹 LLMClient。

```python
class TracingLLMClient:
    """装饰器：在 LLMClient.complete() 前后注入 tracing 回调。"""

    def __init__(self, inner: LLMClient, provider: TracingProvider) -> None:
        self._inner = inner
        self._provider = provider

    @property
    def default_model(self) -> str:
        return self._inner.default_model

    def prepare_history(self, messages, *, config=None):
        return self._inner.prepare_history(messages, config=config)

    async def complete(self, messages, *, tools=None, config=None, **kwargs):
        # 从 config.extra_headers 中提取 tracing context
        session_id = ""
        chat_run_id = ""
        loop_name = "root"
        if config and config.extra_headers:
            session_id = config.extra_headers.get("X-Trace-Session-Id", "")
            chat_run_id = config.extra_headers.get("X-Trace-Chat-Run-Id", "")
            loop_name = config.extra_headers.get("X-Trace-Loop-Name", "root")

        # 注入 provider headers（Helicone 等）
        provider_headers = {}
        try:
            provider_headers = self._provider.get_extra_headers(
                session_id=session_id, chat_run_id=chat_run_id)
        except Exception:
            pass

        if provider_headers and config:
            merged = dict(config.extra_headers or {})
            merged.update(provider_headers)
            config = config.with_extra_headers(merged)

        # on_llm_request（在 prepare_history 之后，但在 complete 之前）
        model = (config.model if config else None) or self._inner.default_model
        try:
            self._provider.on_llm_request(
                session_id=session_id, chat_run_id=chat_run_id, loop_name=loop_name,
                messages=messages, tools=tools, model=model)
        except Exception:
            pass

        # 调用真实 LLM
        t0 = time.monotonic()
        try:
            response = await self._inner.complete(messages, tools=tools, config=config, **kwargs)
        except Exception as exc:
            duration_ms = (time.monotonic() - t0) * 1000
            try:
                self._provider.on_llm_error(
                    session_id=session_id, chat_run_id=chat_run_id, loop_name=loop_name,
                    error=exc, duration_ms=duration_ms)
            except Exception:
                pass
            raise

        duration_ms = (time.monotonic() - t0) * 1000
        # on_llm_response（原始响应，解析前）
        try:
            self._provider.on_llm_response(
                session_id=session_id, chat_run_id=chat_run_id, loop_name=loop_name,
                response=response, duration_ms=duration_ms)
        except Exception:
            pass
        return response
```

**优势**：
- 拦截所有 LLM 调用（agent_loop、plan tracker、title gen、memory extraction 全覆盖）
- 捕获真实发给 SDK 的 messages（prepare_history 后的）
- 自然处理错误路径
- 不修改 EventHandler 体系

### 4. Tracing Context 传递机制

通过 `LLMRequestConfig.extra_headers` 传递 tracing context：

**在 ChatOrchestrator._run_chat() 中**：
```python
chat_run_id = str(uuid.uuid4())
# 构建 llm_config 时注入 tracing context headers
tracing_headers = {
    "X-Trace-Session-Id": request.session_id,
    "X-Trace-Chat-Run-Id": chat_run_id,
    "X-Trace-Loop-Name": "root",
}
llm_config = self._build_llm_config(request)
llm_config = llm_config.with_extra_headers({**(llm_config.extra_headers or {}), **tracing_headers})
```

**在 agent_loop 中**：fork agent 的 `ToolCallContext` 已有 `loop_name`，spawn_fork_agent 构建子 LLMRequestConfig 时更新 `X-Trace-Loop-Name`。

**在 TracingLLMClient.complete() 中**：从 `config.extra_headers` 提取这些 X-Trace-* header，传给 provider 后 **移除**（不发给 LLM API）。

### 5. LLMRequestConfig 变更（core）

为 `LLMRequestConfig` 添加 `with_extra_headers()` 方法（如果不存在）：
```python
def with_extra_headers(self, headers: dict[str, str]) -> LLMRequestConfig:
    return replace(self, extra_headers=headers)
```

### 6. agent_loop 变更（core）

在 `loop.py` 中新增两处 emit（用于前端展示和 EventFileLogger，不用于 tracing）：

1. **tool:start**（工具执行前）：
```python
emit(handler, "tool:start", session_id, loop_name=..., tool_name=..., arguments=...)
```

2. **llm:error**（LLM 调用异常时）— 在 `llm.complete()` 的 except 块中：
```python
emit(handler, "llm:error", session_id, loop_name=..., error=str(exc))
```

这些事件不是 tracing 的数据源（tracing 由 TracingLLMClient 装饰器负责），但对前端展示和调试日志有价值。

### 7. HeliconeTracingProvider（host）

位置：`host/src/blade_agent/host/tracing/helicone.py`

```python
class HeliconeTracingProvider:
    def __init__(self, api_key: str) -> None:
        self._api_key = api_key

    def get_extra_headers(self, *, session_id: str, chat_run_id: str) -> dict[str, str]:
        return {
            "Helicone-Auth": f"Bearer {self._api_key}",
            "Helicone-Session-Id": chat_run_id,
            "Helicone-Session-Name": session_id,
        }

    # 其他 on_* 方法均为 no-op pass
    def on_chat_start(self, **kwargs): pass
    def on_chat_end(self, **kwargs): pass
    def on_llm_request(self, **kwargs): pass
    def on_llm_response(self, **kwargs): pass
    def on_llm_error(self, **kwargs): pass
    def on_tool_start(self, **kwargs): pass
    def on_tool_end(self, **kwargs): pass
    def flush(self): pass
```

### 8. LangfuseTracingProvider（host）

位置：`host/src/blade_agent/host/tracing/langfuse.py`

状态管理用 `(session_id, chat_run_id, loop_name)` 三元组：

```python
class LangfuseTracingProvider:
    def __init__(self, public_key: str, secret_key: str, host: str | None = None) -> None:
        from langfuse import Langfuse
        self._client = Langfuse(public_key=public_key, secret_key=secret_key, host=host)
        self._traces: dict[str, Any] = {}           # chat_run_id → trace
        self._generations: dict[tuple, Any] = {}     # (chat_run_id, loop_name) → generation
        self._tool_spans: dict[tuple, Any] = {}      # (chat_run_id, loop_name, tool_name) → span

    def on_chat_start(self, *, session_id, chat_run_id, metadata):
        try:
            trace = self._client.trace(
                id=chat_run_id,
                session_id=session_id,
                name="chat",
                metadata=metadata,
            )
            self._traces[chat_run_id] = trace
        except Exception:
            logger.warning("Langfuse on_chat_start failed", exc_info=True)

    def on_chat_end(self, *, session_id, chat_run_id, metadata):
        try:
            trace = self._traces.pop(chat_run_id, None)
            if trace:
                trace.update(metadata=metadata)
        except Exception:
            logger.warning("Langfuse on_chat_end failed", exc_info=True)

    def on_llm_request(self, *, session_id, chat_run_id, loop_name, messages, tools, model):
        try:
            trace = self._traces.get(chat_run_id)
            if not trace:
                return
            gen = trace.generation(
                name=f"llm:{loop_name}",
                model=model,
                input=messages,
                metadata={"tools_count": len(tools) if tools else 0},
            )
            self._generations[(chat_run_id, loop_name)] = gen
        except Exception:
            logger.warning("Langfuse on_llm_request failed", exc_info=True)

    def on_llm_response(self, *, session_id, chat_run_id, loop_name, response, duration_ms):
        try:
            gen = self._generations.pop((chat_run_id, loop_name), None)
            if gen:
                usage = response.get("_usage")
                gen.end(
                    output=response,
                    usage=usage,
                    metadata={"duration_ms": duration_ms},
                )
        except Exception:
            logger.warning("Langfuse on_llm_response failed", exc_info=True)

    def on_llm_error(self, *, session_id, chat_run_id, loop_name, error, duration_ms):
        try:
            gen = self._generations.pop((chat_run_id, loop_name), None)
            if gen:
                gen.end(
                    output={"error": str(error)},
                    level="ERROR",
                    metadata={"duration_ms": duration_ms},
                )
        except Exception:
            logger.warning("Langfuse on_llm_error failed", exc_info=True)

    def on_tool_start(self, *, session_id, chat_run_id, loop_name, tool_name, arguments):
        try:
            trace = self._traces.get(chat_run_id)
            if not trace:
                return
            span = trace.span(name=f"tool:{tool_name}", input=arguments)
            self._tool_spans[(chat_run_id, loop_name, tool_name)] = span
        except Exception:
            logger.warning("Langfuse on_tool_start failed", exc_info=True)

    def on_tool_end(self, *, session_id, chat_run_id, loop_name, tool_name, result, is_error, duration_ms):
        try:
            key = (chat_run_id, loop_name, tool_name)
            span = self._tool_spans.pop(key, None)
            if span:
                span.end(
                    output=result[:2000],  # 截断避免过大
                    level="ERROR" if is_error else "DEFAULT",
                    metadata={"duration_ms": duration_ms},
                )
        except Exception:
            logger.warning("Langfuse on_tool_end failed", exc_info=True)

    def get_extra_headers(self, **kwargs) -> dict[str, str]:
        return {}  # Langfuse 不需要注入 header

    def flush(self):
        try:
            self._client.flush()
        except Exception:
            logger.warning("Langfuse flush failed", exc_info=True)
```

### 9. 工厂函数 + Engine 集成（host）

位置：`host/src/blade_agent/host/tracing/__init__.py`

```python
def create_tracing_provider() -> TracingProvider | None:
    providers: list[TracingProvider] = []

    helicone_key = os.environ.get("HELICONE_API_KEY", "")
    if helicone_key:
        providers.append(HeliconeTracingProvider(helicone_key))

    langfuse_public = os.environ.get("LANGFUSE_PUBLIC_KEY", "")
    langfuse_secret = os.environ.get("LANGFUSE_SECRET_KEY", "")
    if langfuse_public and langfuse_secret:
        host = os.environ.get("LANGFUSE_HOST")
        providers.append(LangfuseTracingProvider(langfuse_public, langfuse_secret, host))

    if not providers:
        return None
    if len(providers) == 1:
        return providers[0]
    return CompositeTracingProvider(providers)
```

**Engine.__init__ 集成**：

```python
tracing_provider = create_tracing_provider()
if tracing_provider:
    self._llm = TracingLLMClient(self._llm, tracing_provider)
    # fast_profile 的 LLM client 也要包裹（用于 plan tracker 等）
self._tracing_provider = tracing_provider
```

**ChatOrchestrator._run_chat() 集成**：
```python
chat_run_id = str(uuid.uuid4())
# 通知 tracing provider
if self._tracing_provider:
    self._tracing_provider.on_chat_start(session_id=..., chat_run_id=chat_run_id, metadata={...})

# 在 LLMRequestConfig 中注入 tracing context
tracing_headers = {
    "X-Trace-Session-Id": request.session_id,
    "X-Trace-Chat-Run-Id": chat_run_id,
    "X-Trace-Loop-Name": "root",
}

# ... chat 结束时
if self._tracing_provider:
    self._tracing_provider.on_chat_end(session_id=..., chat_run_id=chat_run_id, metadata={...})
    self._tracing_provider.flush()
```

### 10. EngineConfig 清理

从 `EngineConfig.create_profile()` 中 **移除** Helicone 硬编码：

```python
# 移除:
# if self.helicone_api_key:
#     headers["Helicone-Auth"] = f"Bearer {self.helicone_api_key}"
```

`helicone_api_key` 字段保留（但不再在 profile 中使用，由 TracingProvider 接管）。后续可清理。

### 11. 解析容错增强（收紧策略，回应审查 #6）

位置：`core/src/blade_agent/core/runtime/loop.py` 的 `_parse_arguments` 函数

```python
def _parse_arguments(raw_arguments: Any, *, tool_name: str) -> dict[str, Any] | ToolResult:
    if isinstance(raw_arguments, dict):
        return dict(raw_arguments)
    if raw_arguments is None:
        return {}
    if isinstance(raw_arguments, str):
        text = raw_arguments.strip()
        if not text:
            return {}

        # 1. 提取 markdown 代码块
        code_block = re.search(r'```(?:json)?\s*\n?(.*?)\n?```', text, re.DOTALL)
        if code_block:
            extracted = code_block.group(1).strip()
            try:
                parsed = json.loads(extracted)
                if isinstance(parsed, dict):
                    logger.info("Extracted JSON from code block for tool '%s'", tool_name)
                    return parsed
            except json.JSONDecodeError:
                pass  # fallthrough

        # 2. 直接解析
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError as exc:
            # 3. 收紧的截断修复：仅当错误位置在末尾 20% 且括号不平衡时尝试
            if exc.pos is not None and exc.pos > len(text) * 0.8:
                repaired = _try_repair_truncated_json(text, tool_name)
                if repaired is not None:
                    return repaired
            return _error_result(f"Invalid arguments for tool '{tool_name}': {exc.msg}")
        if isinstance(parsed, dict):
            return parsed
        return _error_result(f"Invalid arguments for tool '{tool_name}': expected a JSON object")
    return _error_result(f"Invalid arguments for tool '{tool_name}': expected a JSON object")


def _try_repair_truncated_json(text: str, tool_name: str) -> dict[str, Any] | None:
    """仅修复尾部截断：补全缺失的闭合括号/引号。"""
    open_braces = text.count('{') - text.count('}')
    open_brackets = text.count('[') - text.count(']')
    if open_braces <= 0 and open_brackets <= 0:
        return None  # 不像截断

    suffix = '"' if text.rstrip()[-1:] not in ('"', '}', ']', ',') else ''
    suffix += ']' * open_brackets + '}' * open_braces
    try:
        parsed = json.loads(text + suffix)
        if isinstance(parsed, dict):
            logger.warning(
                "Repaired truncated JSON for tool '%s': appended '%s'", tool_name, suffix
            )
            return parsed
    except json.JSONDecodeError:
        pass
    return None
```

## 需要修改/新建的文件

| 操作 | 文件 | 说明 |
|------|------|------|
| 新建 | `core/src/blade_agent/core/protocols/tracing.py` | TracingProvider 协议 + CompositeTracingProvider |
| 新建 | `core/src/blade_agent/core/tracing.py` | TracingLLMClient 装饰器 |
| 修改 | `core/src/blade_agent/core/runtime/loop.py` | 新增 tool:start / llm:error 事件 + 解析容错增强 |
| 修改 | `core/src/blade_agent/core/runtime/types.py` | LLMRequestConfig 添加 with_extra_headers() |
| 新建 | `host/src/blade_agent/host/tracing/__init__.py` | 工厂函数 |
| 新建 | `host/src/blade_agent/host/tracing/helicone.py` | Helicone 实现 |
| 新建 | `host/src/blade_agent/host/tracing/langfuse.py` | Langfuse 实现 |
| 修改 | `host/src/blade_agent/host/llm/config.py` | 移除 Helicone 硬编码 |
| 修改 | `host/src/blade_agent/host/engine.py` | 集成 TracingLLMClient + tracing_provider |
| 修改 | `host/src/blade_agent/host/orchestrator/chat.py` | 注入 chat_run_id + tracing context headers |
| 修改 | `.env.example` | 新增 Langfuse 环境变量说明 |

## 测试策略

- **单元测试**：TracingLLMClient 正常/异常路径、CompositeTracingProvider 广播隔离、_parse_arguments 容错
- **集成测试**：mock LLM 返回非法 JSON → 验证 tracing provider 仍然收到 on_llm_error
- **手动验证**：配置 Langfuse → 发送消息 → 在 Langfuse UI 查看 trace 树层级

## 安全考虑

- Langfuse secret key 仅通过环境变量传递，不记录到日志
- X-Trace-* header 在 TracingLLMClient 中拦截，不会发送到 LLM API
- fail-open 设计确保 tracing 后端故障不影响业务
- 截断 JSON 修复记录原始文本到日志，便于审计
