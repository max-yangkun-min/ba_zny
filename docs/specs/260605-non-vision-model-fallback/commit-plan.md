# Commit 实施计划

本文档是本功能的个人协作计划，用于在一个统一 PR 中按提交分段组织开发、审查和回滚边界；不属于项目标准 `requirements.md` / `design.md` / `tasks.md` 交付结构。

## 总体策略

由于拆成多个 PR 会增加审核等待时间，本功能改为一个统一 PR 提交。开发仍按“能力数据 → 后端降级 → 图片处理 → 前端体验 → 可选增强”拆成多个可独立审查的 commit。每个 commit 都应保持测试可运行，并尽量只触达一个明确行为面。

## Commit 1 - 模型能力数据与 API 扩展

目标：先建立模型能力事实来源，不改变聊天和读图运行行为。

包含任务：

- 任务 1：增加模型能力解析基础设施
- 任务 2：扩展 `/api/config/models` 返回模型能力

主要文件范围：

- `server/src/blade_agent/server/routes/config.py`
- `server/src/blade_agent/server/model_options.py`
- `web/packages/agent-kit/src/client/resources/models.ts`
- `web/packages/agent-kit/src/client/types/rest.ts`
- 相关后端和前端 schema 测试

不做内容：

- 不改 `chat_history.py`
- 不改 `read_file`
- 不改 LLM 请求构造
- 不改图片 resize 行为

验收：

- OpenRouter 和自建 `/models` payload 能解析出 `supportsImage`
- 旧前端字段兼容
- 纯文本模型不会从模型列表中消失，除非不支持 `text`

## Commit 2 - 请求级多模态策略与后端附件降级

目标：先解决用户输入框图片 message 导致文本模型 provider 报错的问题。

包含任务：

- 任务 3：为聊天请求生成请求级多模态策略
- 任务 5：改造输入框图片 message 处理
- 任务 7 中的 provider 图片能力错误兜底部分

主要文件范围：

- `host/src/blade_agent/host/orchestrator/chat.py`
- `host/src/blade_agent/host/orchestrator/chat_history.py`
- `host/src/blade_agent/host/llm/client.py`
- 可新增 `host/src/blade_agent/host/llm/capabilities.py` 或 `host/src/blade_agent/host/orchestrator/multimodal_policy.py`
- 相关 Python 测试

不做内容：

- 不改 `FileOpsToolProvider` 的图片读取
- 不改图片 resize 最大边
- 不改前端 UI 提示

验收：

- 文本模型下用户 message 图片 part 不会发送给 LLM
- 视觉模型下用户 message 图片 part 保持
- OpenRouter `No endpoints found that support image input` 被转成可理解错误

## Commit 3 - read_file 图片读取降级

目标：解决智能体通过已有文件读取图片时，文本模型仍可能收到图片的问题，并为历史图片降级打基础。

包含任务：

- 任务 6：改造 `read_file` 图片读取
- 任务 7 中的历史图片降级基础逻辑

主要文件范围：

- `host/src/blade_agent/host/tool_host/file_ops.py`
- `host/src/blade_agent/host/tool_host/_artifact_helpers.py`
- `host/src/blade_agent/host/orchestrator/chat.py`
- `host/src/blade_agent/host/llm/client.py`
- 相关 Python 测试

不做内容：

- 不调整前端
- 不引入新的图片尺寸策略
- 不做 OCR

验收：

- 文本模型下 `read_file` 图片返回文本占位
- 视觉模型下 `read_file` 图片仍能返回图片
- `TOOL_RESULT_IMAGE_MODE=disabled` 优先级不变

## Commit 3.5 - 历史图片索引与文本模型请求降级

目标：解决用户从多模态模型切换到纯文本模型后，历史上下文中仍携带 `base64` 图片的问题。

包含任务：

- 任务 7 中的历史图片位置记录
- 任务 7 中的文本模型请求前历史图片替换

主要文件范围：

- `host/src/blade_agent/host/orchestrator/chat_history.py`
- `host/src/blade_agent/host/sessions/context.py`
- `host/src/blade_agent/host/llm/client.py`
- 相关 Python 测试

不做内容：

- 不改变前端上传链路
- 不做图片缩放策略调整
- 不做 OCR

验收：

- 历史消息包含 `_image_part_indices` 时，文本模型请求按索引移除图片 part
- 视觉模型请求保留图片 part，但不向 provider 发送 `_image_part_indices`
- 旧历史缺少索引时仍通过 fallback 扫描移除图片
- 切换到纯文本模型后 provider 请求体不包含历史 `data:image/*;base64`

## Commit 4 - 统一图片准备与预算控制

目标：统一图片缩放、编码和 payload 限制，降低上下文和请求体报错。

包含任务：

- 任务 4：统一图片准备函数
- 任务 5 中的多图 payload 预算
- 任务 6 中的图片预算
- 任务 7 中的历史图片预算

主要文件范围：

- 新增 `host/src/blade_agent/host/images/` 或 `host/src/blade_agent/host/llm/images.py`
- `host/src/blade_agent/host/llm/client.py`
- `host/src/blade_agent/host/tool_host/_artifact_helpers.py`
- `host/src/blade_agent/host/orchestrator/chat_history.py`
- `host/src/blade_agent/host/sessions/compaction/token_budget.py`
- 相关 Python 测试

不做内容：

- 不改变模型能力 API
- 不改前端模型选择器
- 不做 OCR

验收：

- 图片最大边、质量、单图字节、总图片字节可配置
- 上传 10 张图片时不按张数限制，但总 payload 或上下文超限的图片以文本说明保留
- 缩放逻辑不再在多个模块重复实现

## Commit 5 - 前端模型能力展示与交互提示

目标：把后端已有能力暴露给用户，改善上传图片时的预期。

包含任务：

- 任务 8：前端展示模型图片能力和附件提示
- 任务 9：明确图片 URL 行为中的前端提示部分

主要文件范围：

- `web/packages/agent-kit/src/react/components/model/ModelSelector.tsx`
- `web/packages/agent-kit/src/react/components/chat/ChatInput.tsx`
- `web/packages/agent-kit/src/react/hooks/use-model-preferences.ts`
- `web/packages/agent-kit/src/client/resources/models.ts`
- 相关前端测试或 typecheck

不做内容：

- 不改后端策略
- 不做 URL 下载
- 不做 OCR

验收：

- 文本模型添加图片时有明确提示
- 切换模型后附件草稿保留
- 普通图片 URL 仍按文本处理

## Commit 6 - 环境检查、诊断和 OCR 预留

目标：完善诊断工具和后续扩展点，不影响主路径稳定性。

包含任务：

- 任务 10：预留 OCR 降级接口但不默认启用
- 任务 11：补充环境检查和诊断信息
- 任务 12：完成端到端验证中的文档化记录

主要文件范围：

- `server/src/blade_agent/services/env_checks/check_vision.py`
- `server/src/blade_agent/services/env_checks/check_image_mode.py`
- 可能新增 OCR protocol 占位文件
- 相关测试和文档

不做内容：

- 不接入具体 OCR provider
- 不改变默认运行行为

验收：

- 环境检查能区分“模型元数据不支持图片”和“元数据支持但实际失败”
- 日志能说明图片被发送或省略的原因
- OCR 默认为 disabled

## 推荐提交顺序

```text
Commit 1 → Commit 2 → Commit 3 → Commit 3.5 → Commit 4 → Commit 5 → Commit 6
```

Commit 之间可以在同一分支连续开发，但应保持每个 commit 的 diff 可独立阅读、可独立回滚。统一 PR 的描述按完整功能写，commit 信息按各阶段实际变更写。

## 冲突控制原则

- `chat.py`、`chat_history.py`、`file_ops.py` 是高冲突文件，每个 commit 只触达一个明确行为面。
- 图片通用代码优先新增小模块，再逐步替换调用点，避免在一个 commit 中大面积移动代码。
- 前后端能力字段先做可选字段，前端 commit 不阻塞后端主路径实现。
- OCR 只预留接口，不混入主路径 commit。
- 每个 commit 都必须有独立测试和回滚边界。
