# 邮箱卡片凭据连接设计

## 选择与边界

用户要求与旧版体验一致，直接在卡片填写凭据。卡片不把凭据变为模型输入。仅 SW 保存授权码，BA 与 PA 只在当前请求中透传；不恢复旧网页，不新增兼容配置，不修改飞书设备授权，也不改变收信、推送及邮件操作协议。

链路为共享表单 → 宿主 → BladeClient → BA authorize → Broker → 用户 PAT → SW credentials → mail.Service.Connect。

## 接口与凭据处理

SW 新增 `PUT /v1/connections/{connection}/credentials`，复用连接 REST 的鉴权和按用户 core 隔离，额外只接受长期 PAT。JSON 仅有 `email`、`authorization_code`，限制 8 KiB，拒绝未知字段及多段 JSON。成功与详情返回同一个 View；公开协议业务码与安全文案，未知底层错误统一提示。移除模板、GET 网页、POST 表单、CSRF/HMAC、登录返回 cookie 分支及邮箱 View 的页面地址。

BA 新增 `credentials` 动作及两个瞬时字段。提交前核对已有 expected_connection_id。重填时使用 SW 的待验证连接：新连接验证成功前，当前绑定和邮箱保持有效；失败不保存新绑定、不启用。成功复用 finish 的本地启用语义。邮箱错误按已知业务码映射，禁止把上游响应正文拼入异常。State 仍只保存绑定、PAT、公开标签等已有字段。访问日志只记录请求元信息，不记录 body；以回归测试保护此约束。

PA 输入通过 zod 限长；业务错误转为不带 cause 的 tRPC 业务错误，未知异常使用固定提示，避免进入内部错误日志。Fastify 请求序列化仅保留请求元信息。普通卡片没有飞书补授权记录，校验所有者、原会话/任务、连接器与完成状态；飞书补授权继续走现有精确能力守卫。

## 入口覆盖

| 宿主 | 入口与消费链 | 凭据通道 |
| --- | --- | --- |
| 内置 Web | ConnectorsPage、聊天 ConnectorPanel → AccountConnectors → ConnectorConnection → ManagedConnection | BladeClient.connectors.authorize |
| 浏览器扩展 | chat-surface 富输入 → 共享 ConnectorPanel → AccountConnectors | 同一 BladeClient 回调，无动作白名单 |
| 嵌入式 SDK | 共享聊天面板、公开 ConnectorConnection | agent-client 公开选项 |
| PA 设置 | SettingsPanel → PA ConnectorConnection → 共享 ConnectorConnection | tRPC → 服务端 BladeClient |
| PA 对话 | ConnectorAuthorizationCard → PA ConnectorConnection（request=true、messageId） | 同上，并验证卡片归属 |

共享表单成功后清空状态。失败保留可重填入口，展示后端安全业务文案。首次状态读取不创建连接，点击提交才执行 credentials。已连接时可重新连接；停用后可单独启用。暂停订阅不会因提交或刷新隐式恢复。卸载后不继续更新宿主。

邮箱仍使用 SW 的新实例替换规则，因此重新连接会改变 connection_id，旧引用不被新身份接管。飞书的 authorization_url 继续用于官方设备授权，不能因邮箱退役网页而删除公共字段。

## 验证

按 requirements 的可观察结果补充 SW PAT/隔离/旧路由测试、BA HTTP 与访问日志测试、SDK 传输测试、共享组件及 PA 设置/对话测试。运行用户指定的 SW vet/race、BA host/server/vet、Web 安装/类型/lint/测试/构建。结果见同目录 tasks.md 与最终交付说明。所有测试默认离线，真实邮箱风控和实际授权不由假协议端替代。
