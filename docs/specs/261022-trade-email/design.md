# Trade Agent 邮件发送

用户要求仿照 PA 为 Trade Agent 增加发邮件能力。基线：`4a36c3854`。

## 范围与选择

沿用 PA 的 Resend 发信域名、固定用户身份、自动声明、加密投递快照和 requestId 重试语义。Trade Agent 独立拥有配置、数据和发布，按其既有 V2Store 加密密钥实现；不依赖 PA 服务或导入 PA 内部代码。本期不抽取跨产品通知平台，不修改 PA，不新增环境变量。

管理员在配置中心开启发信并填写 Resend Full access 密钥；普通用户只看到自己的发件身份和开关状态。默认关闭，邮件服务不可用不阻断应用启动或行情研究。不支持收信、SMTP、自定义 From、自动给所有研究发送通知或自动下单。

## 接线与权限

- `/api/email/identity`：应用登录用户读取自己的地址与启用状态。
- `/api/email/settings` GET/PATCH：每次按应用当前管理员身份授权；仅返回 enabled/keyConfigured/domain，密钥留空保留。
- 当前 `ResearchRuntime.setApplicationTools` 提供 get_email_identity / send_email / get_email_delivery，覆盖策略创作连续对话、研究、复盘、解释与观察任务；已归档的 CLI/旧侧栏不恢复。
- owner、研究和 BA 会话来自现有 provider 绑定，不接受模型指定；每次操作及异步附件读取后检查授权、会话和取消状态。
- 附件支持当前研究私有 fileId、当前 BA 会话 path 或短文本 content，沿用 ArtifactFiles 的限量读取与所属检查，总量不超过 20 MiB。path 通过公开 BladeClient 读取，不向模型暴露服务商密钥。
- 所有新研究安装 email Skill；续聊沿用已有 solution 时，工具 description 也保留授权和重试规则，避免依赖新会话才可使用。

## 持久化与重试

新增 email_settings、email_identities、email_deliveries，按用户外键级联删除；配置与待发送完整快照使用既有 v2-encryption.key 加密，备份需同时保留该 key。

requestId 在用户内唯一；摘要使用现有 stable 序列化并包含附件描述，忽略 JSON 对象字段顺序，变更参数明确拒绝。同一请求并发串行，已有 provider_id 直接返回接受回执。prepared 首次发送前持久化 uncertain；网络不确定重试使用相同服务商幂等键，23 小时后拒绝不确定重发。明确拒绝且此前无不确定结果时，允许修复配置后原 ID 重试。重启后记录与身份保留，不自动重新发送或重新执行研究。

accepted 仅代表服务商接受，delivered 仅代表收件服务器接受，不能称为已读。邮件发送依据用户明确要求或已授权任务；否则先通过 send_user_message 展示草稿请求确认。

## 验收

验证管理员权限、密钥不回显/加密、固定身份跨重启、多用户隔离、同请求去重与变更拒绝、网络不确定/明确拒绝后的重试、会话伪造与取消、文件归属和附件内容、真实 Runtime 工具注册、Skill 接线。运行 Trade Agent 类型检查、构建及相关回归。无生产密钥时不发送真实邮件，真实 Resend 接受/投递与 BA 沙盒全链路作为验证缺口记录。

## 本期验证结果

关联 #3835。已验证：

- `pnpm --filter @agent/trade-advisor... build`：SDK 与应用生产构建通过；后续应用 build 同样通过，包含 tsc 检查。
- `pnpm exec tsx --test --test-concurrency=2 tests/email.test.ts tests/research.test.ts tests/research-runtime.test.ts tests/file-artifacts.test.ts tests/creation-conversations.test.ts tests/research-review.test.ts tests/observations.test.ts tests/workspace-api.test.ts`（在应用目录运行）：28 项通过。受控 Resend 与 BA 边界，真实应用数据库、HTTP 权限、Runtime 工具注册、附件读取和取消逻辑参与执行。
- Chrome 加载生产 dist 的配置中心：发件身份、禁用提示、管理员开关、密码输入与保存按钮正常呈现；已修正开关换行与面板间距。临时预览数据库已清理。
- email Skill 加行号约710字符，低于20000字符阈值。

未使用生产邮件密钥、未向外部收件人发信，未跑真实 BA 模型/沙盒全链路。未发版或部署。新增默认仅为关闭邮件开关；没有新增环境变量、收信兼容或额外任务状态机。

Review 修正：复用 `market/contracts.ts` 的 stable 序列化计算请求摘要，避免模型重试时仅改变 JSON 字段顺序就误判为另一封邮件；回归包含顶层与附件字段换序、跨重启及 uncertain 重试。
