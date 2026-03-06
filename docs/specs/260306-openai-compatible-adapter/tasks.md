# 实施计划

- [x] 1. 建立 OpenAI-compatible compat 规则模型
  - 在 `core` 中定义 `OpenAICompat` 数据结构
  - 定义默认规则、模型族规则和单模型 override
  - 实现 `CompatResolver`
  - _需求：需求 1，需求 5_

- [x] 2. 重构 `chat_completion()` 为分层实现
  - 保留现有外部函数签名和返回格式
  - 拆分 request mapper、transport、stream response mapper
  - 为 streaming 状态增加 `reasoning_details` 和 raw chunk 收集
  - _需求：需求 1，需求 2，需求 6_

- [x] 3. 实现 thinking 请求映射
  - 支持 `openrouter_reasoning`
  - 支持 `zai_thinking`
  - 支持 `qwen_enable_thinking`
  - 支持默认 `reasoning_effort`
  - 不支持 thinking 的模型自动降级
  - _需求：需求 2，需求 5_

- [x] 4. 实现 thinking 流式响应映射
  - 按候选字段提取 reasoning delta
  - 支持 `reasoning_details`
  - 保留未知字段 raw 片段用于调试
  - 保持现有 `on_reasoning_delta` 回调可用
  - _需求：需求 2，需求 6_

- [x] 5. 实现多模态请求映射
  - 将统一 image block 映射到 OpenAI-compatible content blocks
  - 区分 URL 图片与 data URL 图片
  - 对不支持视觉的模型做前置拦截或降级
  - _需求：需求 3_

- [ ] 6. 实现 history replay transformer
  - 处理 thinking block 的 `keep` / `textify` / `drop`
  - 处理 tool call ID 归一化
  - 处理工具调用后的缺失 tool result 占位
  - 为多轮 tool use + thinking 续写提供稳定输入
  - _需求：需求 4_

- [ ] 7. 增补会话与前端数据结构
  - 评估并补充 `reasoning_details` 持久化
  - 保持现有前端 `reasoning` 展示能力可继续工作
  - 为后续无损 replay 预留 canonical blocks 字段
  - _需求：需求 2，需求 4_

- [x] 8. 编写映射层测试
  - request mapping 单测
  - stream mapping 单测
  - replay transformer 单测
  - _需求：需求 6_

- [x] 9. 编写真实模型或 fixture 验证
  - 补充 `minimax/minimax-m2.5` thinking 验证
  - 补充 `z-ai/glm-4.6/5` thinking 验证
  - 补充 `moonshotai/kimi-k2.5` thinking 验证
  - 补充 `qwen` thinking + vision 验证
  - _需求：需求 2，需求 3，需求 4，需求 6_

- [ ] 10. 回归验证
  - 运行 Python lint 和相关测试
  - 回归 web 端 thinking 展示、多模态输入、tool call 流式展示
  - 确认旧模型路径未出现功能倒退
  - _需求：所有需求_
