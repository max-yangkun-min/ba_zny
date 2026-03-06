# 技术设计: LLM Provider 适配层 (LiteLLM 集成)

## 架构概览

在现有 `AsyncOpenAI` 调用上方引入两层：**LiteLLM 适配层**负责 provider 路由和参数标准化，**补丁层 (PatchRegistry)** 负责修正特定 provider/model 的非标准行为。

```
Engine
  │
  ├── EngineConfig (增加 litellm_params 配置)
  │
  └── agent_loop()
        │
        └── chat_completion()  ← 重构入口
              │
              ├── PatchRegistry.transform_request()   ← 请求补丁
              │
              ├── litellm.acompletion(stream=True)     ← LiteLLM 路由
              │     │
              │     └── Provider (OpenRouter / vLLM / DeepSeek / ...)
              │
              ├── PatchRegistry.transform_delta()      ← 流式响应补丁
              │
              └── 现有 streaming 回调 (on_delta / on_tool_call_created / on_reasoning_delta)
```

**核心设计原则**: `chat_completion()` 的函数签名和返回格式保持不变，调用方 (`agent_loop`、`compaction`) 零改动。

## 技术选型

| 方面 | 现有方案 | 新方案 |
|------|---------|--------|
| LLM 客户端 | `AsyncOpenAI` SDK 直连 | `litellm.acompletion()` (底层仍用各 provider SDK) |
| Provider 路由 | 无 (单 base_url) | LiteLLM model 前缀路由 |
| 参数适配 | 硬编码 `extra_body` | `drop_params=True` + 补丁层 |
| Reasoning 字段 | `getattr` + `model_extra` 猜测 | LiteLLM `reasoning_content` 标准化 + 补丁修正 |
| 多模态 | 仅 compaction 估算 token | LiteLLM 自动转换 image content block |

## 核心组件设计

### 1. LLM 适配器 (`core/llm.py` 重构)

将 `chat_completion()` 内部从 `AsyncOpenAI` 切换到 `litellm.acompletion()`。函数签名保持不变，但内部实现变更：

```python
# 变更前
stream = await client.chat.completions.create(**kwargs)

# 变更后
import litellm
stream = await litellm.acompletion(**kwargs)
```

**关键变更点:**

- **移除 `client: AsyncOpenAI` 参数**: LiteLLM 自行管理客户端实例，改为通过 `api_base`/`api_key` 参数传入
- **移除硬编码 `extra_body`**: 由补丁层按需注入
- **Reasoning 字段解析简化**: LiteLLM 标准化到 `reasoning_content`，但保留补丁层兜底

**函数签名变更:**

```python
# 变更前
async def chat_completion(
    client: AsyncOpenAI,
    model: str,
    messages: list[dict[str, Any]],
    ...
) -> dict[str, Any]:

# 变更后
async def chat_completion(
    model: str,
    messages: list[dict[str, Any]],
    *,
    api_base: str = "",
    api_key: str = "",
    extra_headers: dict[str, str] | None = None,
    patch_registry: PatchRegistry | None = None,
    ...
) -> dict[str, Any]:
```

**调用方影响**: `agent_loop()`、`compaction.compact()`、`fork.py`、`engine.py` 中的 `client` 参数需替换为 `api_base`/`api_key`。因为这些调用点都是内部代码，属于可控范围。

### 2. 补丁注册表 (`core/patches.py` 新增)

```python
from typing import Any, Protocol

class ProviderPatch(Protocol):
    """针对特定 provider/model 的行为补丁"""

    def match(self, model: str) -> bool:
        """此补丁是否适用于给定的 model 标识"""
        ...

    def transform_request(self, model: str, kwargs: dict[str, Any]) -> dict[str, Any]:
        """修改发送给 LiteLLM 的请求参数"""
        ...

    def transform_delta(self, model: str, delta: Any) -> Any:
        """修改 streaming 中的每个 chunk delta"""
        ...

    def transform_response(self, model: str, result: dict[str, Any]) -> dict[str, Any]:
        """修改最终返回的完整响应"""
        ...


class PatchRegistry:
    """管理和应用 provider 补丁"""

    def __init__(self) -> None:
        self._patches: list[ProviderPatch] = []

    def register(self, patch: ProviderPatch) -> None:
        self._patches.append(patch)

    def apply_request(self, model: str, kwargs: dict[str, Any]) -> dict[str, Any]:
        for p in self._patches:
            if p.match(model):
                kwargs = p.transform_request(model, kwargs)
        return kwargs

    def apply_delta(self, model: str, delta: Any) -> Any:
        for p in self._patches:
            if p.match(model):
                delta = p.transform_delta(model, delta)
        return delta

    def apply_response(self, model: str, result: dict[str, Any]) -> dict[str, Any]:
        for p in self._patches:
            if p.match(model):
                result = p.transform_response(model, result)
        return result
```

### 3. 内置补丁 (`core/patches.py` 内置实现)

#### 3.1 VLLMReasoningPatch

修复 LiteLLM 已知的 vLLM streaming reasoning 丢失问题 (issue #20246)。vLLM 返回 `reasoning` 字段，但 LiteLLM 的 Delta model 只认 `reasoning_content`。

```python
class VLLMReasoningPatch:
    """修复 vLLM streaming 中 reasoning 字段名不匹配的问题"""

    def match(self, model: str) -> bool:
        return "hosted_vllm/" in model or "vllm/" in model

    def transform_request(self, model, kwargs):
        return kwargs  # 无需修改请求

    def transform_delta(self, model, delta):
        # vLLM 返回 reasoning 而非 reasoning_content
        if not getattr(delta, "reasoning_content", None):
            extra = getattr(delta, "model_extra", None) or {}
            if reasoning := extra.get("reasoning"):
                delta.reasoning_content = reasoning
        return delta

    def transform_response(self, model, result):
        return result
```

#### 3.2 OpenRouterReasoningPatch

OpenRouter 使用 `include_reasoning: true` 请求参数，reasoning 在 `model_extra.reasoning` 返回。

```python
class OpenRouterReasoningPatch:
    def match(self, model: str) -> bool:
        return "openrouter/" in model

    def transform_request(self, model, kwargs):
        kwargs.setdefault("extra_body", {})["include_reasoning"] = True
        return kwargs

    def transform_delta(self, model, delta):
        if not getattr(delta, "reasoning_content", None):
            extra = getattr(delta, "model_extra", None) or {}
            if reasoning := extra.get("reasoning"):
                delta.reasoning_content = reasoning
        return delta

    def transform_response(self, model, result):
        return result
```

#### 3.3 StrictValidationPatch

对严格校验参数的 provider (部分 vLLM 部署)，确保不发送未知字段。

```python
class StrictValidationPatch:
    """移除可能被严格校验后端拒绝的非标准参数"""

    def match(self, model: str) -> bool:
        return "hosted_vllm/" in model

    def transform_request(self, model, kwargs):
        kwargs.pop("extra_body", None)
        kwargs["drop_params"] = True
        return kwargs

    def transform_delta(self, model, delta):
        return delta

    def transform_response(self, model, result):
        return result
```

### 4. 配置变更 (`core/config.py`)

```python
class EngineConfig(BaseSettings):
    model: str = Field(default="", validation_alias=AliasChoices("MODEL_ID", "model"))
    api_key: str = Field(validation_alias=AliasChoices("API_KEY", "api_key"))
    base_url: str = Field(default="", validation_alias=AliasChoices("BASE_URL", "base_url"))
    helicone_api_key: str = Field(
        default="",
        validation_alias=AliasChoices("HELICONE_API_KEY", "helicone_api_key"),
    )

    # 不再创建 AsyncOpenAI client，改为向 chat_completion 传递 api_base/api_key
    # create_client() 方法删除
```

**Engine 变更**: `self._client` 字段移除，所有调用 `chat_completion` 的地方改为传 `api_base=self._config.base_url, api_key=self._config.api_key`。

### 5. Helicone 集成

LiteLLM 支持通过 `extra_headers` 传递自定义 headers。现有的 Helicone headers 通过 `extra_headers` 参数直接传入 `litellm.acompletion()`：

```python
headers = {}
if helicone_api_key:
    headers["Helicone-Auth"] = f"Bearer {helicone_api_key}"
if session_id:
    headers["Helicone-Session-Id"] = session_id
    headers["Helicone-Session-Path"] = session_path
    headers["Helicone-Session-Name"] = session_name

kwargs["extra_headers"] = headers
```

### 6. 多模态数据流

LiteLLM 原生支持 OpenAI 格式的 `image_url` content block。无需在 `llm.py` 层做格式转换，LiteLLM 会自动适配目标 provider 的格式。

需要变更的部分:
- `_sanitize_messages()`: 已支持 `content` 为 list 的情况 (不需要改)
- `compaction.py`: 已有 image token 估算逻辑 (不需要改)
- Web 前端 & Server: 需要支持用户上传图片并构造 content block (后续 issue)

## 文件结构变更

```
core/src/blade_agent/core/
  ├── config.py          # 移除 create_client()，保留配置字段
  ├── llm.py             # 重构: AsyncOpenAI → litellm.acompletion + PatchRegistry
  ├── patches.py          # 新增: ProviderPatch 协议 + PatchRegistry + 内置补丁
  ├── engine.py          # 移除 self._client，传递 api_base/api_key/patch_registry
  └── executor/
      ├── agent_loop.py  # 参数变更: client → api_base/api_key
      ├── compaction.py  # 参数变更: client → api_base/api_key
      └── fork.py        # 参数变更: client → api_base/api_key
```

## 依赖变更

```toml
# core/pyproject.toml
dependencies = [
    # 移除 (LiteLLM 内部管理 openai SDK)
    # "openai>=...",  -- 保留为间接依赖，不直接使用

    # 新增
    "litellm>=1.63.0",  # reasoning_content 标准化需要 1.63.0+

    # 保留
    "pydantic-settings>=2.11.0",
    "httpx[socks]>=0.28.1",
    "mcp>=1.26.0",
    "rich>=13.0.0",
    # ...
]
```

注意: `openai` SDK 仍作为 litellm 的间接依赖存在，`compaction.py` 等文件中的 type import (`CompletionUsage`) 仍可使用。

## 测试策略

1. **单元测试**: Mock `litellm.acompletion` 验证请求参数转换和响应解析
2. **补丁测试**: 验证各 Patch 的 match/transform 逻辑
3. **集成测试**: 用真实 vLLM 端点测试 streaming reasoning (CI 中可跳过)
4. **回归测试**: 确保现有的 `agent_loop` 行为不变 (tool call 解析、task reminder 注入等)

## 迁移风险与缓解

| 风险 | 影响 | 缓解措施 |
|------|------|---------|
| LiteLLM streaming 行为与 AsyncOpenAI 有差异 | streaming callback 异常 | LiteLLM 返回的 chunk 格式与 OpenAI SDK 一致，但需验证 `tool_calls` delta 格式 |
| LiteLLM 引入新的 regression | 生产不稳定 | Pin 版本 + 补丁层兜底 |
| `extra_headers` 传递方式不同 | Helicone 追踪中断 | LiteLLM 支持 `extra_headers` 参数，已验证 |
| compaction 中 `CompletionUsage` type 引用 | import 报错 | `openai` 作为 litellm 的间接依赖仍可 import |
| vLLM 模型前缀命名约定 | 用户配置困惑 | 保持 `BASE_URL`/`MODEL_ID` 兼容，支持无前缀回退到 `openai/` |

## Model 标识兼容性

为了向后兼容，当 `MODEL_ID` 不包含 `/` 前缀时，自动加上 `openai/` 前缀（假设连接的是 OpenAI 兼容端点）。如果配置了 `BASE_URL`，则使用 `hosted_vllm/` 前缀。

```python
def _resolve_model(model: str, base_url: str) -> str:
    """将用户配置的 model ID 转换为 LiteLLM 格式"""
    if "/" in model:
        return model  # 已经是 litellm 格式
    if base_url:
        return f"hosted_vllm/{model}"  # 自定义端点默认当 vLLM
    return f"openai/{model}"  # 默认 OpenAI
```
