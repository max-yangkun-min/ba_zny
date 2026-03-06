# 技术设计

## 架构概览

本设计只覆盖 OpenAI-compatible API，不尝试抽象 Anthropic、Google 等非兼容协议。目标不是“万能 provider 框架”，而是构建一层稳定、可读的中间层，专门解决 thinking、多模态、流式 chunk 和 history replay 的差异。

设计借鉴 `pi-mono` 的三个关键思路：

- 用统一的内容块模型表示 text、thinking、tool call、image
- 用统一事件流表示 `text_delta`、`thinking_delta`、`tool_call`
- 把“历史回放转换”作为独立阶段，而不是夹在主流程里

与 `pi-mono` 不同的是，本仓库不引入大量 provider 文件，也不追求完全配置化 DSL，而是采用“代码中的固定逻辑 + 可读的 compat 规则对象”。

```mermaid
flowchart TD
    A["agent_loop / compaction"] --> B["chat_completion()"]
    B --> C["CompatResolver"]
    C --> D["RequestMapper"]
    D --> E["OpenAI-compatible Transport"]
    E --> F["StreamResponseMapper"]
    F --> G["Canonical blocks/events"]
    G --> H["HistoryReplayTransformer"]
    H --> I["Conversation log / frontend events"]
```

## 设计目标

### 目标

- 统一 OpenAI-compatible 模型的 thinking 请求和响应
- 统一多模态输入的内部表示
- 保持现有 `agent_loop`、前端 Socket 事件和消息存储结构尽量少改
- 让大部分模型接入只需要补一条 compat 规则

### 非目标

- 不支持 Anthropic、Google 原生协议
- 不在第一阶段引入复杂 DSL 或外部规则解释器
- 不在第一阶段支持 audio/video/file 全部模态，只优先覆盖 text + image

## 统一内部模型

### 1. 统一内容块

内部 assistant 消息从“正文字符串 + 补充 reasoning 字段”提升为“可序列化内容块集合”，但为兼容现有上层逻辑，第一阶段仍然保留聚合后的 `content` 和 `reasoning` 视图。

建议的 canonical block：

```python
class CanonicalTextBlock(TypedDict):
    type: Literal["text"]
    text: str


class CanonicalThinkingBlock(TypedDict, total=False):
    type: Literal["thinking"]
    thinking: str
    signature: str
    details: list[dict[str, Any]]


class CanonicalToolCallBlock(TypedDict, total=False):
    type: Literal["tool_call"]
    id: str
    name: str
    arguments: str


class CanonicalImageBlock(TypedDict):
    type: Literal["image"]
    url: str
```

### 2. 统一流式事件

`chat_completion()` 内部应先把 provider chunk 映射成标准事件，再回调现有接口：

- `text_delta`
- `thinking_delta`
- `tool_call_created`
- `tool_call_arguments_delta`
- `usage`
- `done`

这样上层仍然可以继续使用：

- `on_delta`
- `on_reasoning_delta`
- `on_tool_call_created`

但底层逻辑会更清晰，也方便后续把更多事件暴露给前端。

## Compat 规则设计

### 1. 结构原则

compat 规则不是通用 DSL，而是少量固定字段的 Python 数据结构。目标是让交付人员看得懂，也能被代码直接消费。

```python
@dataclass(frozen=True)
class OpenAICompat:
    thinking_request_format: Literal[
        "none",
        "openai_reasoning_effort",
        "openrouter_reasoning",
        "zai_thinking",
        "qwen_enable_thinking",
    ] = "none"
    reasoning_fields: tuple[str, ...] = ("reasoning", "reasoning_content")
    reasoning_details_fields: tuple[str, ...] = ("reasoning_details",)
    content_fields: tuple[str, ...] = ("content",)
    max_tokens_field: Literal["max_completion_tokens", "max_tokens"] = "max_completion_tokens"
    supports_developer_role: bool = True
    supports_stream_usage: bool = True
    supports_image_input: bool = False
    image_input_format: Literal["openai_image_url"] = "openai_image_url"
    allow_data_url: bool = True
    requires_reasoning_replay: bool = False
    replay_reasoning_mode: Literal["keep", "textify", "drop"] = "keep"
    normalize_tool_call_id: bool = False
```

### 2. 规则分层

规则分成三层：

1. 默认规则
2. 模型族规则
3. 单模型 override

示例：

```python
DEFAULT_COMPAT = OpenAICompat()

FAMILY_COMPAT = {
    "openrouter-default": OpenAICompat(
        thinking_request_format="openrouter_reasoning",
        reasoning_fields=("reasoning", "reasoning_content"),
        reasoning_details_fields=("reasoning_details",),
        supports_image_input=True,
    ),
    "zai-glm": OpenAICompat(
        thinking_request_format="zai_thinking",
        reasoning_fields=("reasoning", "reasoning_content"),
        supports_image_input=True,
        supports_developer_role=False,
        requires_reasoning_replay=True,
    ),
    "qwen-thinking": OpenAICompat(
        thinking_request_format="qwen_enable_thinking",
        reasoning_fields=("reasoning", "reasoning_content"),
        supports_image_input=True,
        requires_reasoning_replay=True,
    ),
}

MODEL_OVERRIDES = {
    "minimax/minimax-m2.5": {"requires_reasoning_replay": True},
    "moonshotai/kimi-k2.5": {"requires_reasoning_replay": True},
}
```

### 3. 解析方式

新增 `CompatResolver`：

- 输入：`model_id`, `base_url`
- 输出：生效后的 `OpenAICompat`

优先顺序：

1. 明确匹配单模型 override
2. 命中模型族规则
3. 回退默认规则

模型族判定不要靠复杂正则，优先用简单可读规则：

- `model_id.startswith("z-ai/glm-")`
- `model_id.startswith("qwen/") and "thinking" in model_id`
- `model_id == "moonshotai/kimi-k2.5"`
- `model_id.startswith("minimax/")`

## 核心组件

### 1. Transport

新增一个仅面向 OpenAI-compatible 的 transport 模块，负责：

- 发送 `/chat/completions`
- 支持 streaming
- 保留原始响应和原始 chunk
- 传递 `api_key`、`base_url`、`extra_headers`

建议实现：

- 优先使用 `httpx`
- 如需更快接入，也可以暂时使用 `openai-python` 的 `base_url` 模式

但无论采用哪种客户端，transport 层都不负责 thinking 语义，只负责把请求发出去、把原始 chunk 读回来。

### 2. RequestMapper

根据 `OpenAICompat` 将统一输入映射为目标请求：

- system prompt 角色选择
- thinking 参数写法
- `max_tokens` 字段名
- image block 格式
- unsupported 参数裁剪

示例映射：

- `openai_reasoning_effort` -> `reasoning_effort=...`
- `openrouter_reasoning` -> `reasoning={"enabled": True}`
- `zai_thinking` -> `thinking={"type": "enabled"}`
- `qwen_enable_thinking` -> `enable_thinking=True`

### 3. StreamResponseMapper

职责：

- 从每个 chunk 提取 text delta
- 从候选字段中提取 thinking delta
- 提取 `reasoning_details`
- 解析 tool call 增量
- 收集 usage
- 保留原始 chunk 以便调试

thinking 字段提取规则：

1. 按 `compat.reasoning_fields` 遍历
2. 若字段不存在，则检查 `reasoning_details_fields`
3. 若仍不存在，则保留 raw chunk 供日志输出

### 4. HistoryReplayTransformer

这个模块参考 `pi-mono` 的 `transformMessages()`，但简化为 OpenAI-compatible 版本。

职责：

- 将历史 assistant 消息中的 thinking block 按规则回放
- 在必要时将 thinking block 降级为文本
- 在必要时删除不兼容的 reasoning details
- 归一化 tool call ID
- 补齐工具调用后缺失的 tool result 占位

回放策略：

- `keep`: 原样保留 thinking block 和 details
- `textify`: thinking 转纯文本
- `drop`: 丢弃 thinking，仅保留 text/tool call

## 与现有代码的集成方式

### 1. `core/llm.py`

保留 `chat_completion()` 入口，但内部拆出四个阶段：

1. `compat = resolve_compat(profile.model, profile.api_base)`
2. `payload = map_request(profile, messages, tool_defs, compat, ...)`
3. `async for chunk in transport.stream_chat(payload): ...`
4. `result = finalize_stream_state(...)`

现有 `_sanitize_messages()` 和 `_strip_images()` 可保留，但要改成 compat 驱动：

- 是否允许图片
- 是否降级图片

### 2. `agent_loop.py`

接口尽量不动，只让 `chat_completion()` 返回更完整的信息：

- `_reasoning`
- `_reasoning_details`
- `_blocks`
- `_raw_provider`

其中前两项先用于现有 UI，后两项用于未来 replay 和 debug。

### 3. `session.py` / 存储层

第一阶段建议最少保存：

- `reasoning`
- `reasoning_details`
- `loop_name`

如果希望后续无损 replay，再进一步持久化 `_blocks`。

## 测试策略

### 1. Request mapping 测试

每个模型族验证：

- thinking 参数映射正确
- image block 映射正确
- unsupported 字段被裁剪

### 2. Stream mapping 测试

用 fixture 或 mock chunk 验证：

- `reasoning`
- `reasoning_content`
- `reasoning_details`
- tool call 增量
- usage 终态

### 3. Replay 测试

重点覆盖：

- 有 thinking + tool call 的多轮对话
- 不同 replay mode 的转换结果
- tool call id 规范化

### 4. 真实模型抽样验证

至少抽样验证：

- `minimax/minimax-m2.5`
- `z-ai/glm-4.6` 或 `glm-5`
- `moonshotai/kimi-k2.5`
- `qwen` 的 thinking + vision 模型

## 安全与稳定性考虑

- 对未知字段保持透传日志，但默认不直接暴露到前端
- 对流式 JSON 解析失败的 chunk 保留截断样本，避免完全丢失排查线索
- 对图片 data URL 长度设置上限，避免超大请求压垮后端
- 对不支持视觉模型的图片请求给出明确错误，不做静默吞掉

## 迁移策略

### 阶段 1

- 在 `core/llm.py` 内引入 compat resolver、request mapper、stream mapper
- 保持现有上层接口不变
- 先支持 text + thinking + image

### 阶段 2

- 把 replay transformer 接入多轮工具调用
- 持久化 reasoning details / canonical blocks

### 阶段 3

- 将更多模型族规则沉淀为 family compat
- 增加自动探测和 fixture 更新工具
