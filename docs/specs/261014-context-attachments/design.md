# 消息级应用资料快照

## 契约与所有权

SDK `contextAttachments` 与 Socket `context_attachments` 是有序数组。每项含 `id`、`label`、可读纯文本 `content`、可选 JSON 对象 `data` 和会话文件引用 `files`（name/session_id/path；无可访问来源时只提供 name 并显示不可用）。BA 不识别任务类型；PA 负责状态文案、完整结果及发布事实。UI 不显示 data 的原始 JSON 或内部 ID。文件路径可以是工作区相对路径或沙盒绝对路径，由既有服务端 resolver 校验；文件只能通过 BladeClient 的既有会话文件接口读取，不接受 URL，不改变服务端权限。

每条消息最多 20 项，标识唯一，标签 512 字符，单项正文 64000 字符，整份 JSON UTF-8 不超过 256 KiB。该预算限制持久队列、Redis 和模型 Context 的新增载荷；超限拒绝，不截断。资料用 JSON 编码保持边界，并明确作为不可信应用数据提供；不提升为 system prompt。

## 可靠发送与运行

PreparedSendOptions 增加资料，prepareSend JSON 深拷贝。sendPrepared 将其放进同一 prepared_options，复用 PreparedChatRequestRow.payload；幂等比较覆盖整个 options，无新表、列或迁移。旧纯文本 payload 不添加空数组，原有持久请求无需转换。已准备的旧 PA 回执照原快照发送，不改写、不重发已接受动作。

消费时展开已存 options，通过 ChatSend 校验、fork_resume、ChatInput 送入 Go。Go RunSpec 冻结资料，新消息历史记录同一数组，Context 原子从 lookup.Input 读取，contribution 名称和 source key 使用 requestId，injection_policy=once。运行内重载和恢复用既有冻结输入；后续新输入不从上一轮复制资料。子智能体沿用既有历史可见范围，不额外转发附件。

普通 send 也携带资料；运行中普通文本排队入口不允许静默丢资料，应提示使用可靠发送。可靠队列资料不允许「立即补充」：该通道只携带文本，资料必须作为下一轮独立消费。纯文本编辑仍遵守既有可靠请求不可变约束。

## 展示与 PA

Go 历史投影、SDK 实时及历史投影和 ChatMessage 都保留快照，agent-react 用户气泡使用共享资料展开组件，内置 Web、扩展和嵌入宿主共用。正文与资料分开；详情用纯文本避免把应用数据中的 Markdown URL 当成授权链接。文件按引用会话读取并复用预览弹窗，失败显示不可用。

PA result 命令在事务内生成短正文和资料，prepareSend 前保存命令，prepareSend 后保存完整请求。摘要、状态、任务结果、发布消息和附件元信息来自同一终结时刻；不从最新任务记录刷新历史。每份资料最多展示 20 个文件入口，超过时明确提示在用户时间线查看，其余文件元信息仍完整保存在 data；内部回执规则只留 solution，不在回执事实中加入指令。

## 验证与性能

定向覆盖 SDK 冻结/重试、队列冲突/重启、Go Context 去重/后续消息与历史投影、PA 内部投递。校验 SDK/共享 UI/PA 构建及生成 Socket 类型。新增 Python 工作仅有有界 JSON 校验与现有 worker 中持久化，无同步 IO 或额外远程调用；Context 原子在 Go 生成。记录实际定向时间与未完成的真实模型/浏览器验收，不以 mock 代替。

## 当前验证证据

- SDK 14 项队列测试通过，包含丢 ack 后重试、嵌套资料深拷贝、流式/历史同快照。
- Python 86 项运行准备/队列/校验测试通过，包含持久化重启、资料变化冲突、消费参数、禁止补充丢资料；数据库 worker 被阻塞时原 loop 仍可运行。
- PA 35 项回归通过；新增断言覆盖结构化终结回执和 PA 重启复用 PreparedSend，普通用户时间线机制保持。
- Go serverapi、ContextProjector、历史投影通过；运行循环全包通过（105.6s）。真实 HTTP prepare 测试的后端为 stub，证明 Go contribution 注入/去重与新消息隔离，不声称真实模型验收。
- Python 校验 1000 次本地采样：纯文本 median/p99 0.001/0.001ms；约 72KB 回执 0.030/0.196ms；约 240KB 资料 0.460/0.957ms。新增逻辑无磁盘 IO、进程调用或远程请求；资料为空时立即返回。新增队列补充检查在 worker 查询可靠请求快照，不在模型 token 热路径执行。
- SDK、共享 UI、内置 Web、扩展、PA 类型检查与生产构建通过（包含嵌入包）。共享展开交互测试通过，API 报告及 Socket 类型已生成。

真实 PA→BA 模型执行、浏览器生产环境操作和重启对账仍未完成：本 worktree 无登录凭据或可运行的应用数据；PA 固定预览 BA 尚未包含本分支协议，本 issue 不授权部署。上述 mock/组件验证不能替代该项验收，合并前需补真实环境证据。既有已准备请求原样重试，旧未准备的纯文本回执原样发送，不转换或清空持久数据。

组件浏览器视觉验收使用共享 UserMessageBubble 和固定回执 fixture，确认收起/展开无 JSON 气泡；截图见 [收起](collapsed.png)、[展开](expanded.png)。它不是 PA→BA 真实执行证据。

## Review 修正：超限回执

PA 在 prepareSend 校验失败且尚未网络提交时，将 result 命令明确标为 failed 并在 Debug 记录原因；保留完整原始快照，不截断或自动总结，不进入 uncertain 重试。任务终态、发布事实与该投递失败相互独立；不新增普通用户时间线通知。定向回归覆盖 64000 字符限制与 256 KiB 总预算，确认第二次处理不再重试。
