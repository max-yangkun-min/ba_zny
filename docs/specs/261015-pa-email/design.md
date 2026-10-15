# 设计

初始基线：`2b2638a649a71dffe11d734bb50a8407a95c812f`；实现后同步 main `daaa92bd8` 的定时任务、用户规则和新版设置页，复用 MAIN_TOOLS/WORKER_TOOLS 集中白名单，邮件入口位于设置 → 邮件。PA 已有通过 SDK `connectToolProvider` 提供 MCP 的服务端通道，没有 BA Hub 插件包的安装配置生命周期。本功能作为 PA 自有的邮件 MCP 模块接入该通道，不另建平行插件管理系统。外部服务商适配集中在 `server/email.ts`。

## 所有权和接口

- 本期部署级配置沿用 PA 统一模型设置的管理员权限：每次读写由 BA `auth.getMe()` 校验。配置在 PA SQLite 加密保存；界面只返回启用状态和 key 是否存在。不是跨组织的 BA 全局插件配置。
- `email_identities` 按 PA 用户持久化随机地址，不公开用户内部 ID。PA 读取用户名称形成显示名；工具不接受 From、用户 ID、服务商 key。主助手和任务通过已校验的 conversation.owner 获取同一身份。
- `send_email(requestId,to,subject,body,html?,attachments?)` 与 `get_email_delivery(requestId)` 提供给两种角色；收件人仅接受邮箱地址。复用已有附件 path/fileId/content 语义，fileId 校验用户所有权，path 通过当前 BA 会话的 BladeClient 读取。文件不接受远程 URL。附件合计最多 20 MiB，最多 10 个。
- 邮件设置入口展示当前助手的固定发件地址；管理员可启停服务、替换 key。没有用户确认过的 Reply-To 地址，首期不擅自设置，明确提示不接收回复。
- 发送许可写入 solution email Skill，两种角色提示词仅负责路由；不新增服务端审批状态机。

## 持久化与失败窗口

新增 `email_settings`、`email_identities`、`email_deliveries`，只增加表，不修改已有用户与会话。沿用数据库 key 加密配置以及冻结的邮件正文/附件/服务凭据。绑定与投递记录不随对话重置删除。

发送先按 owner + requestId 保存参数摘要、不可变发送快照、随机服务商幂等键及创建时间，再调用 Resend。进程内合并同一请求的并发调用；服务重启后同一 ID 使用原快照与原凭据继续提交。已获服务商 ID 时持久保存并返回 accepted，不等价于 delivered 或已读。停止/重置后到达的已接受回执仍保存，避免丢失事实。

Resend 的幂等窗口为 24 小时。结果不确定的无回执请求超过 23 小时停止重新提交，返回结果待确认并要求人工核查；不自动更换幂等键。网络失败保留请求，调用者以原 ID 重试；首期没有后台自动发送队列。服务关闭时禁止新的提交；配置轮换不改结果不确定的已冻结请求。查询必须按 owner 取记录，用管理员当前密钥查询服务商事件，以允许补齐权限或轮换 key 后恢复查询；设置页明确要求 Full access，查询 403 返回权限提示，不触发重新发送。

提交前持久化 uncertain，避免崩溃后误认尚未提交。只有从 prepared 开始、且收到明确未接受的 400/401/403/404/405/413/422/429 时记录 rejected；此时原 ID 的下次调用可使用修正后的配置和新幂等键，正文与附件快照保留。此前有 unknown/超时/5xx 尝试时，即使后续收到明确拒绝，仍保留原幂等键和截止期，不推断先前没发出。HTTP 408/409 等不作为确定拒绝。prepared 从未提交，不做过期阻断，首次提交时开始计算幂等期限。rejected 后修订正文/收件人/附件是新邮件，使用新 requestId，不改写旧记录。

API 错误只暴露稳定业务提示与 HTTP 状态，不回显第三方响应或 key。首次未配置与离线网络失败均有明确工具反馈，不影响其他 PA 能力。没有生产 Python 热路径改动。

## 覆盖面与验证

核对主助手/worker 的 MCP 工具白名单、新建及配置同步、工具 RPC 身份校验、reset/stop、附件权限、管理员撤权及设置 UI。现有 BladeClient 负责会话文件读取，不新增裸 BA fetch。针对跨用户/伪造来源、重试/重启/不确定结果、过期、footer、附件做回归；配置/文案不机械逐项加测试。运行 PA 类型检查、构建、全套 PA 测试；通过实现模块进行真实 Resend 投递与回执查询，不把此前裸 API 测试视为实现验收。线上端到端 agent 调用与部署需另列证据，不擅自部署。

服务商参考：https://resend.com/docs/api-reference/emails/send-email 、https://resend.com/docs/dashboard/emails/idempotency-keys 。通过 Context7 核对 HTTP API、base64 附件和 24 小时幂等期。

## 实现验收（2026-10-15）

- PA 全套测试 93/93（合入最新 main 后）；新增六个业务回归覆盖管理员撤权/密钥不回显、身份跨重置重启、伪造来源与附件隔离、冻结重试/重启/幂等过期、并发及停止后的真实回执保留、确定拒绝后修正配置与未知尝试的区别。
- `pnpm --filter @agent/personal-agent... build` 通过，包含 SDK 构建、PA TypeScript 校验及生产构建；新模块/界面/回归 Biome lint 通过。旧文件全文件 lint 有现存 any、参数赋值等诊断，本项未扩大清理。
- solution-structure 的 validate_solution.py 通过，两种角色均引用同一 email Skill。
- 本机 Chrome 对生产构建验证管理员保存、密钥清空、普通用户只读，检查桌面/390px 界面；本地临时库与测试凭据已清理。
- 使用本实现 `conversationTools` 的 send_email handler 向经用户授权的收件邮箱发送文本/HTML/文本附件邮件，ID `01a13e53-df92-7f3f-a8e8-83dd9051b117`，get_email_delivery 查询为 delivered；相同参数再次调用返回同一 ID，不再发送。真实服务 key 仅存在于临时验收脚本和临时加密库，验收后删除，未入库。
- 未执行线上 PA 部署、真实 BA 智能体端到端发送或用户侧本轮附件收件确认；本机浏览器的 BA 身份/模型目录为假服务。先前域名验证测试由用户确认收到，不代替本期实现证据。
