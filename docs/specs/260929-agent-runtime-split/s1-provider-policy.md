# S1 Provider 契约审计

## 不变量与所有权

Provider 迁移沿同一个边界收口：Python 解析有效 profile/dialect，RunSpec 冻结非敏感 provider policy，Go 的所有 LLM 调用统一消费 policy。Go llm 拥有一次逻辑请求内的流累积、有限重试与请求 transport；业务 loop 不重新解释 provider 策略，也不重放已经执行过的工具。

| 契约 | Python 原实现 | Go 迁移缺口 | 本轮收口 |
| --- | --- | --- | --- |
| 结构化推理 | `compat.replay_reasoning_details`；按 index 合并原始 details；历史存 `_reasoning_details` | RunSpec、流解析、历史到请求白名单、root 内存消息均丢失 | 原始块进入 Message/历史；统一 NormalizeMessages 按 dialect 回放；有原始块不再用纯文本 reasoning 替代 |
| TLS | `get_ssl_verify()` 消费已加载 `.env`/环境变量 | Go transport 始终验证 | RunSpec 冻结共享 `get_ssl_verify()` 结果；Go 仅在收到明确的 `false` 时使用独立复用的 transport，不修改共享默认配置 |
| 完成空响应 | 正常完成但无 content/tool 时进入同一 3 次重试 budget | Go 将 DONE/finish + 空内容判成功 | llm.Complete 判空；reasoning-only 也无有效回答；与 429/5xx/断流共用 4 次总 attempt |
| 超时 | `httpx.Timeout(profile timeout, connect=10)`；read/write/pool 各自计时 | Go 原有总 attempt deadline 会中断持续输出 | RunSpec 传无进展超时；TCP/TLS 各限 10s；每 attempt 独立 watchdog；父取消立即停止 |

TLS 沿用 README、`.env.example` 与 Python LLM 的既有部署配置语义，不在切流时引入不同默认值：`get_ssl_verify()` 对 `true/1/yes/on`（忽略大小写与两侧空白）返回 true，未设置、空值及其他值返回 false。配置是部署级，没有 provider/model 覆盖；进程环境优先，已有 `.env` 加载不覆盖进程环境。生产环境仍建议显式设置 `SSL_VERIFY=true`。

Go 客户端本身的安全默认保持不变：`VerifyTLS` 未指定或为 true 时验证证书；仅在 RunSpec 冻结策略明确传入 false 时选择隔离的非校验 transport。实现不修改部署环境或任何实际安全设置。CD 复制与工作目录提交不属于本次 TLS 修复范围。

## 连接与无进展超时

`New()` 用标准 `net.Dialer.Timeout=10s` 和 `http.Transport.TLSHandshakeTimeout=10s` 分别限制 TCP/DNS 与 TLS 握手。它们不是合计 10s；代理 CONNECT 仍沿 Go transport 自身的限制。保留环境代理、连接复用和独立 TLS opt-out clone；显式 `ForceAttemptHTTP2=true` 防止自定义 DialContext 关闭已有 HTTP/2。

每次 attempt 复用一个可取消的无进展 watchdog，取 profile timeout（默认 300s）和原 IdleTimeout（默认 15min）的较短值。它在 `Do` 之前开始，request body 向 transport 提供字节、请求写入回调、首个响应字节、完整响应头，以及原始 response body 的每次非空读取都会刷新。SSE/JSON 解析缓冲之后不再单独刷新，持续收到半行 SSE 或不完整 JSON 也不会因总时长超过 profile timeout 而被重试。所有退出路径统一归一化超时，包括非 200 响应体；profile 限制返回 DeadlineExceeded，较短 IdleTimeout 返回 ErrIdle，父取消优先。过期回调在锁内重新核对最新进展时间，避免已排队的旧回调取消刚恢复的请求。

这仍是应用可观察进展策略，不宣称逐操作等同 httpx：上传读取及写入回调不是 socket 最终写完；响应头只有首字节和完整头两个进展点；解析和回调耗时计入 watchdog。profile timeout 小于 10s 时也可提前取消连接阶段。`MaxConnsPerHost=0` 不设置连接数上限，因此不新增 httpx 式 pool acquire timeout；不包装共享 HTTP/2 socket，不增加 transport cache。Go 保持同一 4 次 attempt budget，不复制 Python SDK 内嵌重试层。

验证使用本地 HTTP 持续分片 SSE、JSON 和 JSON fallback（总时长超过缩短后的 profile timeout）、停滞的响应头/响应体/400 错误体、真实 HTTP transport 加 net.Pipe 的上传背压、各阶段父取消，以及 root/child 中失败 attempt 的工具不执行、不入历史。TLS 停滞测试分别覆盖验证与显式 opt-out，构造器固定 10s，测试只缩短握手阶段以验证四次重试，保留代理/HTTP2/连接复用回归。

## Provider 重定向边界

旧 Python 显式提供 `httpx.AsyncClient`，其 `follow_redirects` 默认 false；AsyncOpenAI 保留该 client，BA 的 streaming/non-streaming `post` 未传重定向覆盖。Go `New()` 因此用标准 `CheckRedirect` 返回 `http.ErrUseLastResponse`，让 3xx 留在原有 provider 错误处理边界，不能把自定义认证头、会话标识或 307/308 的请求体转发到 Location。TLS opt-out 复制整个 http.Client，保留同一重定向策略。

验证仅用本地双服务器和合成标记：旧 Go 对 307/308 确实向不同端口转发自定义 API key 与完整请求体，原 Python SDK 对两种状态均返回原 3xx 且目标零请求；修复后的 HTTP、受信 TLS 和 TLS opt-out 也均为目标零请求，200 正常完成，HTTP/2 与代理回归不变。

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
| extra_body | credential 传递管理员自由覆盖，最终 body 对所有键 last-wins，不静默跳过 model/messages/tools/stream；显式 stream:false 直接解析 JSON，矛盾的管理员覆盖仍按原顺序处理 |

消息转换继续只修改请求副本：tool_result_image_mode 经 Provider.MessageOptions 进入 NormalizeMessages，user_message 在完整工具结果批次后追加图片观察，inline 保留多模态工具结果，disabled/无视觉能力保留文本；tool_call_id、文本/图片顺序和持久历史不变。工具 name 仅供历史展示，请求侧 role=tool 只保留 role/content/tool_call_id，真实 root/child HTTP 严格校验该边界。

unsupported reasoning 的恢复也在同一请求边界完成：Python 用旧 compat 编译有限候选及档位距离，Go 仅从 HTTP 400 明示的 valid levels 中选最近候选、等距偏高。每次 Complete 最多修正一次，计入既有三次重试预算；取消立即停止后续发送，不改冻结 Provider，不执行工具或重新查询配置。未知错误、未广告的档位和 thinking 关闭不降级。

`tests/test_runner_provider_process.py` 用旧 Python builder 生成预期，真实 Go Provider.Request/LLM HTTP 请求逐字段比对普通/无工具、采样零值、字段/工具选择、OpenRouter、管理员覆盖，以及 reasoning fallback。`s1_image_provider_test.go` 以严格 HTTP provider 验证 root/child 工具图片和历史续跑；消息单测覆盖 user_message/inline/disabled × vision、有多个工具及缺失结果的批次、请求副本不污染历史。旧 builder 的所有请求字段均在以上矩阵覆盖；TLS 配置统一使用旧 helper，超时/重试策略的已知差异见前述说明。

## 响应字段与工具关联

SSE 与 JSON 共用旧 OpenAICompat 的响应思考字段，按 reasoning、reasoning_content、reasoning_text、thinking 取首个非空字符串；没有配置过的别名不加入。原始 reasoning_details 的加密内容、签名及未知字段仍原样保留，展示字段与重放字段分别沿现有边界处理。

工具 ID 唯一性按旧 repair_messages 的当前请求历史范围处理：新响应的每个 stream index 首次取得非空 ID 时，若与该请求历史或本次其他调用冲突，就分配新 ID。后续同 index 分片保留已分配的 ID；UI created/arguments、blocks、assistant tool_calls 和实际执行/结果共用它。每个 attempt 使用独立临时集合，失败重试的调用既不执行也不占用后续 attempt 的 ID。child 按自己的请求历史应用相同逻辑；Qwen 已有 XML 工具补丁同样检查其生成 ID 的跨轮碰撞。唯一的原始 ID 不变，不新增跨 run 注册表或持久计数状态。

真实严格 provider + Engine 验证 root/child、SSE/JSON、同轮重复与跨轮复用、签名保留、工具结果一一配对；重复分片和 retry reset 的实时 ID 与最终历史一致。旧代码在四条 root/child 链路均被 provider 以 duplicate tool-call ID 拒绝，新增修复后完成，失败 attempt 的工具仍不进入执行或成功历史。

## 非流式恢复

实际响应为 JSON completion，或 provider HTTP/SSE 错误明确包含旧条件 `provider returned an empty response` 时，同一次 Complete 最多切换一次非流式模式。该次真实请求继续计入既有四次发送总预算，与 reasoning 修正和临时错误共用；无额外重试层，取消不再发起 fallback。普通完成但无内容的 SSE、未完成流、未知错误不触发格式切换。下一模型轮仍从配置的原模式开始。

fallback 对照旧 `_chat_completion_non_stream`：先设置 stream:false、去掉默认 stream_options，再应用管理员 extra_body 的最终覆盖；显式配置 stream:false 的首请求直接按 JSON 读取。非流式文本、reasoning/details、工具及 usage 复用现有响应累积器，形成相同 typed events/blocks 和持久历史。失败或被替换的首响应不执行工具；真实 Engine 回归验证工具只执行一次，续轮和历史中只有最终有效结果。每次 HTTP 仍恰好一条 payload/metric；实际 JSON/错误触发、共享预算、永久失败、取消与空 reasoning-only 均由本地 HTTP 回归覆盖。

## 数据边界

运行归属通过内存 `CallIdentity` 传递 session/user/run/loop/parent/source/call_role，不塞入静态凭据或新增历史事件。root 沿现有 headless→sdk、其他→ui 规则；child 保留当前 run、使用自己的 loop 和父 agent，plan/compaction 保留 agent 身份、分别使用 meta:plan/compaction。每次实际 provider attempt 集中生成旧 eval headers 和 session_id/x-session-affinity/x-session-id 别名，x-client-request-id 每次重新生成；运行归属按不区分大小写覆盖静态同名头，内部 X-Trace-* 不出站。配置 map 与父 context 不变，Root/child/plan/compaction 均用真实 HTTP 验证。

- Python `_runner_provider` 同时构建 root 和 plan policy，URL、headers、API key、free-form extra body 继续仅由 credential 接口提供，不进入 RunSpec。
- Go `Provider.Request` 统一 root、child、plan、compaction 的模型/采样/stream usage/TLS/timeout；`Provider.MessageOptions` 统一回放开关。Compaction 请求仍只接受整理好的文本。
- details 保留未知字段、加密块、格式与签名。仅按旧 Python 规则合并同 index 的 text/summary/data/signature 字符串片段；无 index 的块保持顺序，重复同值片段不重复追加。展示文字来自 text/summary，不能替代原始块。
- 失败 attempt 的内容/工具/details 只属于该 attempt；重试重置 overlay，不进入下一次请求，也不执行工具。最终失败保留现有中断历史路径。
- 不新增 provider 支持，不新增重试层、跨 provider fallback、配置变量、SDK 字段或历史格式迁移。

## 业务请求快照与指标

每个真实 provider attempt 完成后，Go LLM 边界用同一 CallIdentity 上报实际请求、响应摘要/usage、错误、开始结束时间和耗时。root、child、plan、compaction 共用；HTTP 失败、流中错误、取消及重试各自记录，不按 token 上报。根 runner 启动时注入现有 service-auth client，单次上报使用独立的 500ms deadline，无重试、无 Go 队列或持久 outbox；上报不可用、超时或服务升级只告警错误类型，不改变模型结果。500ms 是每 attempt 附加的 HTTP 等待上限，日志仍按旧契约 best-effort，不承诺零耗时或服务故障期间不丢观察记录。

Python 接收后在线程解析 JSON、验证所属用户并构造记录，仅在 event loop 向既有 PayloadLogStore 入队；原 worker 负责 SQL/文件事务。继续保持每 `(session, loop)` 一份最新 LlmPayload 和所有 LlmCallMetric，正文仅放 workspace/.payloads，数据库正文列保持 NULL，不写普通历史或沙盒挂载目录。API accepted 只表示受理，测试等待该 worker 完成后查询实际 debug API 和统计数据。

请求快照不包含 credential headers；URL 去除 userinfo/query/fragment，错误清洗已知模型 key、认证 header 值及 URL 中的凭据。正常图片复用原 `/api/sessions/{id}/media/{asset}?variant=model-v1` 引用并从公共媒体接口验证模型字节，不再上报或重复存 base64。实际 provider 请求不受日志引用替换影响。

验证包括：真实 Go root/child/plan/compaction 及 HTTP/SSE 失败、取消/重试共 10 个请求对应 10 条 metrics、5 个最新 payload；旧绕过观察的代码 overlay 产生 0 条 metrics 而失败。故障测试测得单次上报超时约 0.5s、两次 attempt 含既有 1s 退避共约 2s；授权准备受控阻塞时 asyncio 仍响应，SQL 和文件写均在线程执行。

## 验证

真实红测：原实现 SSE 原始 details 丢失、RunSpec timeout 字段缺失；本地自签服务器显式 false 仍拒绝、请求无 deadline、完成空响应未重试。

回归矩阵：
- SSE 多块/分片 index/unknown fields/signature/encrypted → tool round → JSONL → history reload → 下次 payload 精确相等；strict dialect不转发 details
- root/child/plan/compaction均消费同一 policy；child工具后原始details回放
- Go 客户端未指定策略/true 拒绝本地自签，明确 false 成功，连接复用与并发策略隔离；Python RunSpec 对未设置/空/未知/真假值及大小写/空白使用共享 helper，真实 loopback 自签名 TLS 对比验证请求效果
- 每 attempt 无进展超时、默认300s、持续半帧/JSON 不受总时长限制、父取消、真实SSE body停滞后重试、503/timeout/空完成共享有限budget、失败attempt内容/details/tool不串流
- Python RunSpec 不包含credentials，环境timeout及SSL配置矩阵

## Provider 拒图与上下文错误分类

沿用 Python 两条已存在的控制信号，不按 HTTP 状态粗略合并：

- 400 的结构化 `context_length_exceeded` 或旧 message 启发式，以及任意状态下同时包含 `invalid_request_error` + `context_length_exceeded` 的结构化错误，进入既有强制压缩与同 step 重试。非 400 的普通文字/孤立 code 不触发压缩。
- 只有 400/404 的旧「不支持 image input」文字将 endpoint/model 标记为 text-only，并立即结束当前请求；不盲重发同一图片 payload。下一次 root/child 消息规范化先应用该结论，再决定是否读取历史图片，历史及原图保持原样。

Python 现有 override clear 函数同时旋转非敏感 `vision_override_epoch`，稳定读取与 mark 不旋转；RunSpec 仅冻结 token，不包含 endpoint、凭据或 provider 正文。Go 负面观察按规范化 endpoint/model/token 隔离，跨同一进程内的 run/client 生效；同一 frozen root/child 共用结论。管理员配置重载和目录正向跃迁沿原有 clear 路径产生新 token，新 run 可重新发送图片，旧 run 的 snapshot 不被修改。Python worker 各有稳定 token，故与原有进程内 cache 一样不跨 Python worker 强制传播；反复读同一 worker 不会丢失降级。

Go 使用最多 256 条 FIFO 负面观察，限制长期运行和多次 reset 的内存；淘汰只使较旧模型重新尝试，不修改持久配置。没有新增网络 callback、缓存服务、持久能力注册表或重试层。已知 DeepSeek-v4 文本模型继续复用 Python 原有 fast guard 编译 policy。

验证：实际 HTTP → Engine 的 413 结构化错误在旧代码只有一次失败请求，修复后恰好 chat→summary→compacted chat；非 400 文字/孤立 code 不压缩。root/child 的 400/404 拒图在旧分类 overlay 下失败，修复后当次不重发，下个 run/client 去掉历史图片，模型/endpoint/token 隔离且 reset 恢复，持久图片仍保留。Python 测试覆盖稳定读取、mark 不旋转、全局/单模型 clear、无本地负面观察时 clear 仍旋转、DeepSeek guard 和 policy 无凭据。

## 相邻 provider 错误归一化

有限契约扫查同时恢复旧 Python 的错误类别优先级：authentication → billing → model_not_found → rate_limit → upstream_unavailable。识别 rate limit/cooldown 文字不限定于 429，故 400/403/422 也使用现有重试预算；普通 400/403/422 不重试，401/402/404 和余额/配额/模型永久错误仍优先，不增加发送次数或独立 retry 层。code/type/message 在一处解析，图片、上下文、重试分类复用解析结果。

运行终止与 headless `err_msg` 仅使用旧类别对应的固定安全提示；token 无效、管理员密钥无效、余额不足、模型不可用、频率限制、上游/连接失败及拒图可区分。非敏感 `model_auth_mode` 冻结在 policy，仅区分账号令牌与管理员密钥指导；原始 provider 正文、URL、key、认证 headers 均不拼接到用户提示。其他运行错误保持原来的兜底，不创建通用错误注册表。

真实 HTTP→Engine 覆盖 400/403/422 首次限流后恢复、持续限流最多四次、永久错误优先级、普通/headless 的认证/余额/模型/图片提示，以及原始诊断不进入任何持久历史。旧实现 overlay 对这些正例失败；新实现通过。既有 HTTP、SSE、reasoning/非流式 fallback 的共享预算回归一起执行。
