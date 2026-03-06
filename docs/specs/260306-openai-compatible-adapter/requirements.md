# 需求文档

## 简介

当前仓库已经接入流式对话、工具调用、多模态消息和 thinking 展示，但 LLM 适配层仍然偏向单一路径实现。不同 OpenAI-compatible 模型在以下方面存在差异：

- thinking 请求参数格式不同，例如 `reasoning`、`reasoning_effort`、`thinking`、`enable_thinking`
- thinking 响应字段不同，例如 `reasoning`、`reasoning_content`、`reasoning_details`
- 多模态输入支持范围和 block 约定不同，例如仅支持 `image_url`、支持 data URL、支持更严格的 file/image 结构
- 流式 chunk 中 reasoning、tool call、usage 的字段稳定性不同
- 带工具调用的多轮续写时，部分模型要求回放原始 reasoning block 或签名信息

本需求旨在建立一个仅面向 OpenAI-compatible API 的统一适配层，覆盖 `minimax/minimax-m2.5`、`z-ai/glm-4.6/5`、`moonshotai/kimi-k2.5`、`qwen3.5` 等模型族的 thinking 与多模态差异，同时保持规则可读、易维护。

## 需求

### 需求 1 - OpenAI-compatible 统一传输层

**用户故事：** 作为平台开发者，我想要所有 OpenAI-compatible 模型都通过同一条传输链路调用，以便减少 provider 级分叉逻辑

#### 验收标准

1. 当系统调用 OpenAI-compatible 模型时，系统应该通过统一的 HTTP/SDK 传输层发送 `/chat/completions` 请求
2. 当模型使用相同的 OpenAI-compatible 基础协议时，系统不应该为每个模型编写独立的 provider 实现文件
3. 当调用链路切换到新传输层后，系统应该保持现有 `chat_completion()` 对上层调用者的签名和返回格式兼容
4. 当模型不支持某个可选字段时，系统应该根据兼容规则自动降级或移除字段，而不是让请求直接失败

### 需求 2 - Thinking/Reasoning 标准化

**用户故事：** 作为平台开发者，我想要不同模型返回的 thinking 内容统一为稳定的内部结构，以便前后端展示层不关心具体 provider 差异

#### 验收标准

1. 当模型返回 thinking 内容时，系统应该统一映射到内部 `reasoning` 文本字段
2. 当模型返回结构化 reasoning 信息时，系统应该保留原始 `reasoning_details` 或等价信息，供后续续写和调试使用
3. 当系统使用 streaming 模式时，系统应该正确识别并转发 reasoning delta，而不是只处理正文 delta
4. 当模型不支持 thinking 时，系统应该不发送 thinking 相关请求字段，并继续返回正常正文

### 需求 3 - 多模态输入标准化

**用户故事：** 作为用户，我想要给不同视觉模型发送相同格式的图片消息，以便不需要针对模型切换输入协议

#### 验收标准

1. 当用户发送图片消息时，系统应该接受统一的内部 content block 结构
2. 当模型支持视觉输入时，系统应该将统一内容块映射为目标模型接受的 OpenAI-compatible 请求格式
3. 当模型仅支持 URL 图片或对 data URL 有限制时，系统应该按兼容规则选择允许的编码方式
4. 当模型不支持视觉输入时，系统应该在请求前阻止或降级图片内容，并给出明确日志或错误信息

### 需求 4 - 历史回放与工具调用兼容

**用户故事：** 作为平台开发者，我想要 thinking 模型在工具调用后的续写行为保持稳定，以便 agent loop 在多轮执行时不丢上下文

#### 验收标准

1. 当 assistant 消息包含 thinking 和 tool call 时，系统应该将这两类内容作为独立内容块保存
2. 当工具结果回放到下一轮请求时，系统应该根据模型兼容规则决定是否保留 reasoning block、reasoning details 或签名信息
3. 当跨模型族切换或模型不接受历史 thinking block 时，系统应该按规则将其降级为纯文本或剔除
4. 当工具调用 ID 或工具结果结构存在兼容差异时，系统应该在回放前进行标准化

### 需求 5 - 半配置化兼容规则

**用户故事：** 作为交付人员或平台维护者，我想要模型差异可以通过简单规则对象维护，而不是埋在大量分支判断里，以便新增模型时不必深入核心代码

#### 验收标准

1. 系统应该提供一套可读的兼容规则结构，字段命名应能让非核心开发者理解
2. 当新增模型族时，系统应该优先通过新增或覆盖 compat 规则完成接入，而不是修改主流程逻辑
3. 当 compat 规则未显式配置某项能力时，系统应该回退到默认规则
4. 当存在单模型例外时，系统应该允许在模型族默认规则之上做少量 override

### 需求 6 - 可测试性与可观察性

**用户故事：** 作为平台开发者，我想要 thinking、多模态和回放差异可以被稳定测试和排查，以便升级模型或网关时快速发现回归

#### 验收标准

1. 系统应该为 request mapping、stream response mapping、history replay 三个层次提供测试
2. 当模型返回未知 thinking 字段时，系统应该能记录原始字段信息，便于排查
3. 当流式响应无法解析为标准结构时，系统应该保留原始 chunk 片段用于调试
4. 当切换 compat 规则后，系统应该能通过 fixture 或 mock 测试验证预期映射结果
