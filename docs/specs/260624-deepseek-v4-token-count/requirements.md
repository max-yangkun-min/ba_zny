# 需求文档

## 简介

为 DeepSeek V4 会话提供可复现、可验证的本地 prompt token 计数能力，并让自动压缩使用更接近模型端的 token 估算结果。同时调整 reasoning 历史字段，使本地 token 计算口径与 provider 返回的 prompt token 口径保持一致。

## 需求

### 需求 1 - DeepSeek V4 Tokenizer 支持

**用户故事：** 作为系统维护者，我想要 Blade Agent 能识别 DeepSeek V4 模型并使用官方 encoding 计数，以便本地 token 统计更接近 provider 返回值。

#### 验收标准

1. 当模型 ID 包含 `deepseek-v4` 或 `deepseekv4` 时，系统应该选择 `deepseek-v4` tokenizer 目录。
2. 当使用 DeepSeek V4 tokenizer 时，系统应该加载 `encoding/encoding_dsv4.py` 渲染 prompt，而不是使用 Jinja chat template。
3. 当本地 tokenizer 文件存在时，系统应该校验 `tokenizer.json` 的 SHA256。
4. 当 `tokenizer.json` SHA256 不匹配时，系统应该拒绝继续使用该 tokenizer。

### 需求 2 - Compaction 精确 Token 计数

**用户故事：** 作为长会话用户，我想要系统基于更准确的 token 统计判断是否需要压缩，以便减少过早压缩或过晚压缩导致的上下文风险。

#### 验收标准

1. 当 compaction 检查上下文长度时，系统应该优先使用 `TokenizerClient` 计算当前模型的 prompt token。
2. 当会话模型和默认模型不一致时，系统应该按会话模型初始化 tokenizer。
3. 当 tokenizer 初始化或计数失败时，系统应该回退到粗略估算，不应该阻断会话执行。
4. 当模型上下文窗口可以从 `.env` 的 `CONTEXT_WINDOW` 获取时，系统应该优先使用该值。
5. 当 `.env` 未配置 `CONTEXT_WINDOW` 且 provider metadata 提供窗口信息时，系统应该使用 metadata 中的上下文窗口。
6. 当上下文窗口无法解析时，compaction 应该使用默认窗口 `128000`。

### 需求 3 - Reasoning Details 不进入历史和请求

**用户故事：** 作为系统维护者，我想要会话历史和后续请求不包含 `reasoning_details`，以便本地 DeepSeek V4 token 计算结果与 provider 返回的 prompt token 保持一致。

#### 验收标准

1. 当 provider 流式响应包含 `reasoning_details` 时，系统不应该保存 `_reasoning_details`，避免本地 tokenizer 计入 provider prompt token 不计入的字段。
2. 当 provider 流式响应包含 reasoning 文本时，系统仍应该保存 `_reasoning`。
3. 当构造下一轮 LLM 请求时，系统不应该发送 `_reasoning_details` 或 `reasoning_details`。
4. 当前端监听 thinking 流式输出时，系统仍应该发送 reasoning 文本增量。

### 需求 4 - 文档和测试

**用户故事：** 作为代码审查者，我想要清楚看到本次变更范围、配置优先级和测试覆盖，以便判断该分支是否可以合并。

#### 验收标准

1. 当查看 tokenizer 文档时，文档应该说明 DeepSeek V4 支持范围、SHA256、计数入口和上下文窗口来源。
2. 当查看 spec 文档时，文档应该说明本次包含和不包含的变更范围。
3. 当运行相关测试时，DeepSeek V4 tokenizer、model metadata、compaction token budget 和 reasoning details 行为应该有测试覆盖。
