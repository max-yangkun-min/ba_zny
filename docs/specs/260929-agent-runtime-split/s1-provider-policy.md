# S1 Provider 契约审计

## 不变量与所有权

本轮四条 review 指向同一个边界：Python 解析有效 profile/dialect，RunSpec 冻结非敏感 provider policy，Go 的所有 LLM 调用统一消费 policy。Go llm 拥有一次逻辑请求内的流累积、有限重试与请求 transport；业务 loop 不重新解释 provider 策略，也不重放已经执行过的工具。

| 契约 | Python 原实现 | Go 迁移缺口 | 本轮收口 |
| --- | --- | --- | --- |
| 结构化推理 | `compat.replay_reasoning_details`；按 index 合并原始 details；历史存 `_reasoning_details` | RunSpec、流解析、历史到请求白名单、root 内存消息均丢失 | 原始块进入 Message/历史；统一 NormalizeMessages 按 dialect 回放；有原始块不再用纯文本 reasoning 替代 |
| TLS | `get_ssl_verify()` 消费已加载 `.env`/环境变量 | Go transport 始终验证 | RunSpec 明确传验证策略；只有显式 false/0/no/off 关闭；独立复用的 transport，不修改共享默认配置 |
| 完成空响应 | 正常完成但无 content/tool 时进入同一 3 次重试 budget | Go 将 DONE/finish + 空内容判成功 | llm.Complete 判空；reasoning-only 也无有效回答；与 429/5xx/断流共用 4 次总 attempt |
| 超时 | profile 接收 `LLM_REQUEST_TIMEOUT_SECONDS`（默认 300s） | Go 只有 15min idle | RunSpec 传 timeout；每 attempt 独立 deadline；父取消立即停止，仍保留 idle 检查 |

TLS 默认有意与旧 Python 不同：旧 Python 未设置时默认 false；Go 未设置、true 或不可识别值仍保持证书验证，不能以恢复兼容为由新增弱默认。已有 `.env` 明确写 false 视作显式配置。实现不修改部署环境或任何实际安全设置。

## 数据边界

- Python `_runner_provider` 同时构建 root 和 plan policy，URL、headers、API key、free-form extra body 继续仅由 credential 接口提供，不进入 RunSpec。
- Go `Provider.Request` 统一 root、child、plan、compaction 的模型/采样/stream usage/TLS/timeout；`Provider.MessageOptions` 统一回放开关。Compaction 请求仍只接受整理好的文本。
- details 保留未知字段、加密块、格式与签名。仅按旧 Python 规则合并同 index 的 text/summary/data/signature 字符串片段；无 index 的块保持顺序，重复同值片段不重复追加。展示文字来自 text/summary，不能替代原始块。
- 失败 attempt 的内容/工具/details 只属于该 attempt；重试重置 overlay，不进入下一次请求，也不执行工具。最终失败保留现有中断历史路径。
- 不新增 provider 支持，不新增重试层、跨 provider fallback、配置变量、SDK 字段或历史格式迁移。

## 验证

真实红测：原实现 SSE 原始 details 丢失、RunSpec timeout 字段缺失；本地自签服务器显式 false 仍拒绝、请求无 deadline、完成空响应未重试。

回归矩阵：
- SSE 多块/分片 index/unknown fields/signature/encrypted → tool round → JSONL → history reload → 下次 payload 精确相等；strict dialect不转发 details
- root/child/plan/compaction均消费同一 policy；child工具后原始details回放
- TLS 默认/true拒绝本地自签，显式false成功，连接复用与并发策略隔离
- 每attempt deadline、默认300s、父取消、真实SSE body中断后重试、503/timeout/空完成共享有限budget、失败attempt内容/details/tool不串流
- Python RunSpec 不包含credentials，环境timeout及SSL配置矩阵
