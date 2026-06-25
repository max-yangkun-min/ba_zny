# DeepSeek V4 精确 Token 计数设计

## 背景

DeepSeek V4 的聊天模板不是普通 Jinja 模板。本地如果只按通用 `chat_template.jinja`
渲染，会在多轮工具调用、thinking 历史和工具结果合并时产生 token 统计偏差。

本设计的目标是让 Blade Agent 在 DeepSeek V4 会话中使用官方 encoding 进行本地 prompt
token 计数，并让 compaction 基于更接近模型端的 token 数判断是否需要压缩。

## 范围

本次保留的能力：

- 支持 DeepSeek V4 官方 `encoding_dsv4.py`
- 支持 DeepSeek V4 `tokenizer.json` 下载及 SHA256 校验
- `TokenizerClient` 根据模型 ID 选择 `deepseek-v4`
- compaction 优先使用 `TokenizerClient` 精确计算上下文 token
- tokenizer 初始化或计数失败时回退粗略估算
- 不再保存 `_reasoning_details`
- 不再向模型请求中发送 `reasoning_details`

本次不包含：

- 历史 session 数据迁移或清洗

## 上下文窗口规则

模型真实上下文窗口由 `EngineConfig` 解析，优先级如下：

1. `.env` 中显式配置的 `CONTEXT_WINDOW`
2. provider `/models` metadata 中的 `context_length` 或 `context_window`
3. 无法解析时保持为 `0`

compaction 构建时会使用该窗口；如果仍然没有可用窗口，则回退到默认 `128000`。

## Token 计数路径

```mermaid
flowchart TD
    A[Session history] --> B[ContextBuilder]
    B --> C[llm.prepare_history]
    C --> D[TokenizerMessageTokenCounter]
    D --> E{TokenizerClient 可用?}
    E -- 是 --> F[DeepSeek V4 official encoding]
    E -- 否 --> G[RoughMessageTokenCounter]
    F --> H[Compaction should_run]
    G --> H
```

## Reasoning 字段处理

模型响应流中的 reasoning 文本仍会通过 `llm:thinking:delta` 发送给前端，并在最终
assistant message 中保存为 `_reasoning`。

`reasoning_details` 不再作为会话历史和后续请求的一部分，目的是让本地 DeepSeek V4
token 计算口径与 provider 返回的 prompt token 口径一致：

- 响应解析时忽略 `reasoning_details`
- session 历史不写 `_reasoning_details`
- 请求构造时剔除已有的 `_reasoning_details` / `reasoning_details`

这样可以保留前端 thinking 文本展示，并避免本地 tokenizer 因额外字段产生与 provider
prompt token 不一致的结果。

## 测试

覆盖测试：

- `tests/test_tokenizer_client.py`
- `tests/test_model_metadata.py`
- `tests/test_host_llm.py`
- `tests/compaction/test_token_budget.py`
- `tests/compaction/test_compactor_factory.py`
- `tests/compaction`
