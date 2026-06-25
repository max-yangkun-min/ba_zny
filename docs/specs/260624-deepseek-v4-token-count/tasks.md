# 实施计划

- [x] 1. 添加 DeepSeek V4 tokenizer 识别和加载能力
  - 在 `TokenizerClient` 中增加 DeepSeek V4 模型 ID 匹配规则
  - 支持加载 `data/deepseek-v4/encoding/encoding_dsv4.py`
  - 增加 DeepSeek V4 `tokenizer.json` 下载入口
  - 增加 tokenizer SHA256 校验
  - _需求：1_

- [x] 2. 添加 DeepSeek V4 token 计数测试
  - 覆盖带工具调用和工具结果的消息计数
  - 覆盖 tools schema 计数
  - 覆盖本地 tokenizer SHA256 不匹配时拒绝使用
  - _需求：1, 4_

- [x] 3. 让 compaction 使用精确 token 计数
  - 新增精确计数和粗略估算的统一接口
  - compaction 构建时按会话模型初始化 `TokenizerClient`
  - 在 tokenizer 不可用时回退粗略估算
  - 保留 compaction 默认窗口 fallback `128000`
  - _需求：2_

- [x] 4. 支持模型上下文窗口 metadata
  - 从 provider `/models` 响应中解析 `context_length` / `context_window`
  - `.env` 的 `CONTEXT_WINDOW` 显式配置优先
  - 增加 model metadata 解析测试
  - _需求：2, 4_

- [x] 5. 停止保存和发送 reasoning details
  - 删除 LLM 响应解析中的 `reasoning_details` 累积逻辑
  - 不再写入 assistant message 的 `_reasoning_details`
  - 请求构造时剔除 `_reasoning_details` / `reasoning_details`
  - 保留 `_reasoning` 文本和前端 thinking 流式输出
  - _需求：3_

- [x] 6. 补充文档
  - 更新 `host/src/blade_agent/host/tokenize/README.md`
  - 新增 `docs/specs/260624-deepseek-v4-token-count/design.md`
  - 新增需求和任务文档
  - _需求：4_

- [x] 7. 验证变更
  - 运行 ruff 定向检查
  - 运行 tokenizer、model metadata、LLM reasoning、compaction 相关测试
  - 确认未带入 payload log/local token DB/消融实验脚本
  - _需求：1, 2, 3, 4_
