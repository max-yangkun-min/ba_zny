# S1 Provider 契约审计

## 不变量与所有权

Provider 迁移沿同一个边界收口：Python 解析有效 profile/dialect，RunSpec 冻结非敏感 provider policy，Go 的所有 LLM 调用统一消费 policy。Go llm 拥有一次逻辑请求内的流累积、有限重试与请求 transport；业务 loop 不重新解释 provider 策略，也不重放已经执行过的工具。

| 契约 | Python 原实现 | Go 迁移缺口 | 本轮收口 |
| --- | --- | --- | --- |
| 结构化推理 | `compat.replay_reasoning_details`；按 index 合并原始 details；历史存 `_reasoning_details` | RunSpec、流解析、历史到请求白名单、root 内存消息均丢失 | 原始块进入 Message/历史；统一 NormalizeMessages 按 dialect 回放；有原始块不再用纯文本 reasoning 替代 |
| TLS | `get_ssl_verify()` 消费已加载 `.env`/环境变量 | Go transport 始终验证 | RunSpec 明确传验证策略；只有显式 false/0/no/off 关闭；独立复用的 transport，不修改共享默认配置 |
| 完成空响应 | 正常完成但无 content/tool 时进入同一 3 次重试 budget | Go 将 DONE/finish + 空内容判成功 | llm.Complete 判空；reasoning-only 也无有效回答；与 429/5xx/断流共用 4 次总 attempt |
| 超时 | profile 接收 `LLM_REQUEST_TIMEOUT_SECONDS`（默认 300s） | Go 只有 15min idle | RunSpec 传 timeout；每 attempt 独立 deadline；父取消立即停止，仍保留 idle 检查 |

TLS 默认有意与旧 Python 不同：旧 Python 未设置时默认 false；Go 未设置、true 或不可识别值仍保持证书验证，不能以恢复兼容为由新增弱默认。已有 `.env` 明确写 false 视作显式配置。实现不修改部署环境或任何实际安全设置。

## 请求构建完整对照

以保留的 Python `_build_request_kwargs` 为基线；同一 `Provider.Request` 被 root、child、plan review 和 compaction 消费，不分别解释配置。

| 旧请求字段/配置 | Go 请求入口与语义 |
| --- | --- |
| model、messages、tools、stream | 有效模型、规范化消息和当次工具；无工具时省略 tools，沿用 SSE 请求 |
| supports_stream_usage | supports_stream_usage → stream_options.include_usage；显式 false 省略 |
| max_tokens、max_tokens_field | 正数才发送；auto/空值按 compat 选择 max_tokens 或 max_completion_tokens，显式配置优先 |
| tool_choice、send_tool_choice | omit 默认省略；旧 send_tool_choice=true 转 auto；仅有工具且方言支持时发送，DeepSeek 等保持省略 |
| temperature、top_p | 未配置省略，显式 0 保留 |
| thinking 参数 | 继续由现有 compat.build_thinking_params 编译，包含启用/关闭和显式 reasoning 映射 |
| PROVIDER_ORDER | credential 按旧 openrouter.ai 条件合成 provider.order；root 和 plan 各自使用有效 profile |
| extra_body | credential 传递管理员自由覆盖，最终 body 对所有键 last-wins，不静默跳过 model/messages/tools/stream；不新增非流式响应实现或承诺矛盾配置可用 |

消息转换继续只修改请求副本：tool_result_image_mode 经 Provider.MessageOptions 进入 NormalizeMessages，user_message 在完整工具结果批次后追加图片观察，inline 保留多模态工具结果，disabled/无视觉能力保留文本；tool_call_id、文本/图片顺序和持久历史不变。工具 name 仅供历史展示，请求侧 role=tool 只保留 role/content/tool_call_id，真实 root/child HTTP 严格校验该边界。

unsupported reasoning 的恢复也在同一请求边界完成：Python 用旧 compat 编译有限候选及档位距离，Go 仅从 HTTP 400 明示的 valid levels 中选最近候选、等距偏高。每次 Complete 最多修正一次，计入既有三次重试预算；取消立即停止后续发送，不改冻结 Provider，不执行工具或重新查询配置。未知错误、未广告的档位和 thinking 关闭不降级。

`tests/test_runner_provider_process.py` 用旧 Python builder 生成预期，真实 Go Provider.Request/LLM HTTP 请求逐字段比对普通/无工具、采样零值、字段/工具选择、OpenRouter、管理员覆盖，以及 reasoning fallback。`s1_image_provider_test.go` 以严格 HTTP provider 验证 root/child 工具图片和历史续跑；消息单测覆盖 user_message/inline/disabled × vision、有多个工具及缺失结果的批次、请求副本不污染历史。旧 builder 的所有请求字段均在以上矩阵覆盖，保留的有意策略差异仅为前述 TLS 安全默认。

## 数据边界

运行归属通过内存 `CallIdentity` 传递 session/user/run/loop/parent/source/call_role，不塞入静态凭据或新增历史事件。root 沿现有 headless→sdk、其他→ui 规则；child 保留当前 run、使用自己的 loop 和父 agent，plan/compaction 保留 agent 身份、分别使用 meta:plan/compaction。每次实际 provider attempt 集中生成旧 eval headers 和 session_id/x-session-affinity/x-session-id 别名，x-client-request-id 每次重新生成；运行归属按不区分大小写覆盖静态同名头，内部 X-Trace-* 不出站。配置 map 与父 context 不变，Root/child/plan/compaction 均用真实 HTTP 验证。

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
