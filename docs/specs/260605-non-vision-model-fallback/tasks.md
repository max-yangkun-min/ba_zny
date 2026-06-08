# 实施计划

- [x] 1. 增加模型能力解析基础设施
  - 在后端新增模型能力数据结构，表达 `input_modalities`、`output_modalities`、`supports_image_input`、`context_window` 等字段
  - 抽取 provider `/models` 响应解析函数，支持 `input_modalities`、`architecture.input_modalities`、`input`、`architecture.input`、`modality`、`architecture.modality`
  - 缺少模态字段时默认回退为 `text`
  - 保留 `SUPPORTS_VISION=false` 作为强制关闭图片输入的覆盖
  - 添加单元测试覆盖 OpenRouter 新旧格式、自建模型格式和缺省格式
  - _需求：需求 1_

- [x] 2. 扩展 `/api/config/models` 返回模型能力
  - 将当前模型列表缓存从纯 ID 扩展为模型能力缓存
  - API 响应中的 `models[]` 增加可选字段 `inputModalities` 和 `supportsImage`
  - 保持现有 `id`、`label`、`default` 行为兼容
  - 前端模型类型 schema 增加可选字段
  - 添加后端 API 测试和前端 schema 测试
  - _需求：需求 1、需求 2_

- [ ] 3. 为聊天请求生成请求级多模态策略
  - 在 chat orchestration 中根据本次请求模型解析 `MultimodalPolicy`
  - 策略包含 `supports_image_input`、单图字节、总图片字节、上下文安全比例；不包含单轮图片张数上限
  - 当用户临时选择模型时，以请求模型为准；否则使用 session 模型或默认模型
  - 将策略传入用户 message 图片降级和工具上下文，避免各模块重复读取 `.env`
  - 添加测试覆盖默认模型、session 模型、请求模型优先级
  - _需求：需求 1、需求 5_

- [ ] 4. 统一图片准备函数
  - 抽取 `prepare_image_for_prompt()`，统一 MIME 判断、尺寸读取、缩放、编码和元数据返回
  - 将最大边、JPEG 质量、单图字节上限改为配置项，默认最大边使用 `2048`
  - 小图优先保留原始 PNG/JPEG/WebP 字节
  - GIF 默认取首帧或返回明确不支持说明
  - 替换现有 `host/llm/client.py` 和 `_artifact_helpers.py` 中重复的图片缩放逻辑
  - 添加图片缩放、格式保留、过大降级测试
  - _需求：需求 4_

- [ ] 5. 改造输入框图片 message 处理
  - 用户在对话框直接上传、拖拽或粘贴的图片应作为 `message.content` 的多模态 part 发送到后端
  - 支持图片模型时，后端保留 message 中的图片 part，不再依赖附件路径文本二次注入
  - 文本模型时，构建 LLM 请求前移除图片 part，并在消息文本中保留“图片未发送给模型”的占位说明
  - 单图过大、总 payload 超限或上下文预算不足时，预算外图片转为文本说明；不按单轮图片张数限制
  - 持久化历史时保留用户原始展示内容，LLM 可见内容按策略降级
  - 添加测试覆盖用户上传单图、多图、文本模型、payload 预算超限
  - _需求：需求 2、需求 4、需求 5_

- [ ] 6. 改造 `read_file` 图片读取
  - `FileOpsToolProvider` 读取图片时使用请求级 `MultimodalPolicy`
  - 文本模型或 `TOOL_RESULT_IMAGE_MODE=disabled` 时只返回文本占位，不返回图片 part
  - 支持图片模型时使用统一图片准备函数返回图片内容
  - 图片过大或无法解码时返回明确文本错误，不让 LLM 请求失败
  - 不限制单轮 `read_file` 读取图片的张数；只控制单图大小、总 payload 和上下文预算
  - 添加测试覆盖视觉模型、文本模型、禁用图片模式、图片过大
  - _需求：需求 3、需求 4、需求 5_

- [ ] 7. 增加历史图片降级和 provider 错误兜底
  - 构建 LLM 请求前，根据当前模型能力处理历史中的 `image_url`
  - 文本模型下历史图片替换为文本占位
  - 支持图片模型下历史图片仍经过总 payload 和上下文预算限制，不按张数限制
  - 用户 message 和工具图片结果持久化时记录图片 part 位置，例如 `_image_part_indices`
  - 文本模型请求准备阶段优先按图片位置索引替换历史图片，避免每次发送都全量扫描历史
  - 视觉模型请求准备阶段保留图片 part，但移除 `_image_part_indices` 等内部字段，避免泄漏给 provider
  - 旧历史或缺少索引的消息继续使用内容扫描作为 fallback
  - 捕获 OpenRouter “No endpoints found that support image input”等图片能力错误，转换为业务错误
  - 当捕获到图片能力错误时，在进程内临时标记该模型不支持图片，避免连续失败
  - 添加历史回放、模型切换、图片位置索引和 provider 错误测试
  - _需求：需求 5、需求 6_

- [ ] 8. 前端展示模型图片能力和附件提示
  - `ModelSelector` 读取并展示 `supportsImage` 信息
  - `ChatInput` 在文本模型下添加图片时显示提示
  - 用户已添加图片后切换到文本模型时，保留附件并提示“图片不会被模型看到”
  - 图片总 payload 或上下文预算可能超限时在发送前提示
  - 保持允许继续发送文本说明，不强制阻止发送
  - 添加组件测试或交互测试覆盖模型切换和图片提示
  - _需求：需求 2、需求 5_

- [ ] 9. 明确图片 URL 行为
  - 保持普通粘贴 URL 为纯文本，不静默下载
  - 在文档和前端提示中说明图片 URL 不等同于图片附件
  - 预留显式“添加图片链接”入口的后端处理接口设计，但本阶段不实现下载
  - 添加测试确保粘贴 URL 不会被转换为图片附件
  - _需求：需求 7_

- [ ] 10. 预留 OCR 降级接口但不默认启用
  - 增加配置项设计和接口占位，例如 `BLADE_IMAGE_FALLBACK_OCR=disabled`
  - 定义 `ImageTextExtractor` 协议或服务边界
  - 文本模型图片占位文案中不默认声称已 OCR
  - 不接入具体 OCR provider，不改变运行时行为
  - _需求：需求 8_

- [ ] 11. 补充环境检查和诊断信息
  - 调整 `vision` 和 `image_mode` 环境检查，使其优先参考模型元数据
  - 模型元数据声明不支持图片时，检查跳过并给出明确说明
  - 模型元数据声明支持图片但实际失败时，给出切换模型或关闭图片输入的建议
  - 调试日志记录图片处理决策：模型能力来源、发送图片 payload、省略原因
  - _需求：需求 1、需求 6_

- [ ] 12. 完成端到端验证
  - 使用 OpenRouter 文本模型验证 message 图片不会触发 provider 404
  - 使用 OpenRouter 视觉模型验证 message 图片可正常进入模型
  - 使用自建 `/models` 返回 `text` 和 `text+image` 的模型验证能力解析
  - 验证 `read_file` 在文本模型和视觉模型下表现不同且不中断 agent loop
  - 验证上传 10 张图片时系统不按张数拦截，但会按总 payload 和上下文预算降级并保留未发送说明
  - 运行 `uv run pytest` 中相关后端测试和 `cd web && pnpm typecheck`
  - _需求：需求 1、需求 2、需求 3、需求 4、需求 5、需求 6_
