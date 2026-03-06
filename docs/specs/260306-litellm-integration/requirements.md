# 需求文档: LLM Provider 适配层 (LiteLLM 集成)

## 简介

当前 `chat_completion()` 使用原生 `AsyncOpenAI` SDK，无 provider 抽象层。reasoning 参数硬编码 (`extra_body={"include_reasoning": True}`)，reasoning 响应字段靠 `getattr` + `model_extra` 运行时猜测。这在严格校验请求字段的 vLLM 后端或其他非 OpenRouter provider 上会导致请求被拒绝或 reasoning 内容丢失。

本需求旨在引入 LiteLLM 作为 provider 适配层，并在其上构建可插拔的补丁机制，以应对私有化部署 vLLM 模型的各种非标准行为。同时支持多模态输入 (图片)。

**关联 issue**: [#53](https://github.com/blade-hq/blade-agent/issues/53)

## 需求

### 需求 1 - Provider 统一适配

**用户故事:** 作为平台开发者，我想要通过统一接口调用不同 LLM provider (OpenRouter、DeepSeek、OpenAI、私有 vLLM 等)，以便不需要为每个 provider 写特定适配代码

#### 验收标准

1. 系统应该通过 LiteLLM 路由 LLM 调用，支持通过 model 前缀 (如 `hosted_vllm/xxx`、`deepseek/xxx`、`openai/xxx`) 自动选择 provider
2. 系统应该保持与现有 `EngineConfig` 的环境变量配置方式兼容 (`MODEL_ID`、`API_KEY`、`BASE_URL`)
3. 系统应该支持 `drop_params=True`，自动丢弃目标 provider 不支持的参数，避免请求被拒绝
4. 当 provider 不支持 `include_reasoning` 等非标准字段时，系统应该不发送这些字段，而非依赖 provider "忽略未知字段"

### 需求 2 - Reasoning/Thinking 内容标准化

**用户故事:** 作为平台开发者，我想要不同 provider 返回的 reasoning 内容统一到同一个字段，以便上层代码不需要关心 provider 差异

#### 验收标准

1. 系统应该将所有 provider 的 reasoning 输出统一映射到 `reasoning_content` 字段
2. 系统应该在 streaming 模式下正确传递 reasoning delta，包括 vLLM 返回 `reasoning` 字段名的情况
3. 当模型不支持 reasoning 时，系统应该不发送 reasoning 相关请求参数
4. 系统应该支持通过 `reasoning_effort` 参数控制 reasoning 行为 (low/medium/high)

### 需求 3 - 可插拔补丁机制

**用户故事:** 作为平台开发者，我想要能针对特定 provider/model 注册补丁来修正其非标准行为，以便快速适配新的私有化 vLLM 部署而无需修改核心代码

#### 验收标准

1. 系统应该提供 `ProviderPatch` 协议，支持在请求发送前和响应接收后进行转换
2. 系统应该支持基于 model 名称模式匹配自动应用对应的补丁
3. 系统应该内置 vLLM reasoning 字段映射补丁 (`reasoning` -> `reasoning_content`)，修复 LiteLLM 已知的 streaming reasoning 丢失问题
4. 当添加新补丁时，系统应该不需要修改核心 `chat_completion` 函数的代码
5. 系统应该支持补丁链 (多个补丁按优先级叠加)

### 需求 4 - 多模态支持

**用户故事:** 作为用户，我想要在对话中发送图片，以便利用视觉模型的能力

#### 验收标准

1. 系统应该支持 OpenAI 格式的多模态 content block (`image_url` type)
2. 系统应该支持 base64 编码和 URL 两种图片输入方式
3. 系统应该通过 LiteLLM 自动将 OpenAI 格式的图片内容转换为目标 provider 的原生格式
4. 当模型不支持 vision 时，系统应该在发送前过滤掉图片 content block 并记录 warning 日志

### 需求 5 - Streaming 兼容性

**用户故事:** 作为平台开发者，我想要 LiteLLM 集成后 streaming 行为与现有实现完全一致，以便前端不需要任何改动

#### 验收标准

1. 系统应该保持现有的 streaming callback 接口 (`on_delta`、`on_tool_call_created`、`on_reasoning_delta`) 不变
2. 系统应该继续支持 `stream_options={"include_usage": True}` 获取 token 用量
3. 系统应该保持现有的 tool call streaming 解析逻辑（增量累积 id/name/arguments）
4. 系统应该保持 `_sanitize_messages` 对内部元数据字段 (`_usage`、`_finish_reason`、`_reasoning`) 的清理逻辑

### 需求 6 - Helicone 可观测性

**用户故事:** 作为平台开发者，我想要 LiteLLM 集成后继续支持 Helicone session 追踪，以便不丢失现有的可观测性能力

#### 验收标准

1. 系统应该在 LiteLLM 调用中传递 Helicone 相关 headers (`Helicone-Auth`、`Helicone-Session-Id` 等)
2. 当配置了 `HELICONE_API_KEY` 时，系统应该自动注入 Helicone headers

## 参考

- [LiteLLM 文档](https://docs.litellm.ai/)
- [LiteLLM vLLM Provider](https://docs.litellm.ai/docs/providers/vllm)
- [LiteLLM Reasoning Content](https://docs.litellm.ai/docs/reasoning_content)
- [LiteLLM Custom Provider](https://docs.litellm.ai/docs/providers/custom_llm_server)
- [Issue #53](https://github.com/blade-hq/blade-agent/issues/53)
- [PR #51 review comment](https://github.com/blade-hq/blade-agent/pull/51)
