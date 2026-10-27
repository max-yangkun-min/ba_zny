# 设计

承接 261023-feishu-managed-connector，取代其全局服务令牌/全用户快照接入。身份边界由统一登录验证后的 OAuth subject 决定；BA 本地 user ID 仅用于 BA 自己的加密状态。

## 鉴权

SW 的 Bearer API 支持官方 sk-blade-v3 不透明 PAT，使用已配置 BO 的 /api/v1/pat/userinfo 在线验证。PAT 不承载 JWT aud/iss，不把它当 JWT 解析；不透明凭据的归属只来自可信 BO 返回的 sub。BO 当前 introspect 不支持普通不透明 PAT，因此 PAT 每请求在线验证，JWT 保留原有签名、issuer/audience、有效期和 introspect 校验。PAT 不作为 SW 浏览器 cookie 会话。

## 用户接入

BA 完成授权/绑定 PA 时，向配置好的 SW 用户接口发送当前用户 Bearer PAT 和该用户的机器人配置。SW 从鉴权上下文选择 A 的 Core，固定 ID 作为幂等连接标识；不接受 owner 作为归属输入。连接与常规账号共用列表、消息、同步、Hook/PA 队列和删除生命周期。

机器人凭据、回调及 BA 验证凭据在 A 的独立目录加密存储，密钥与数据库一同备份；凭据不进入公开配置、事件、工具输出或日志。原全局托管目录保留归档，停止全局拉取，防止重复接收或删除后复活。

## 生命周期

SW 的专属机器人 Adapter 直接运行官方长连接 SDK，配置开关和 Close 统一控制接收进程。后台以用户 PAT 回查固定 BA 地址的授权状态；断开、身份失效或无法续期会停止接收，不改投其他用户。BA 调用工具前检查该用户 SW 连接仍存在；SW 删除不被后台自动同步重新创建。重新接入是明确的完成连接操作。

BA 保留个人 OAuth/刷新能力。应用主凭据仍在 BA 加密 connection_state，同时 SW A 用户持有接收所需的加密应用凭据。A 的 PAT 只在服务器授权边界内使用，沙盒仍只拿飞书短期令牌。发送始终为专属机器人身份。

## 验证

覆盖 PAT 与 SSO 同 subject、PAT 失效/服务身份拒绝、A/B 列表/消息/管理/撤销隔离、重启恢复、密钥缺失不覆盖、错误与公开接口不泄密、BA/SW 双向撤销、旧快照不复活、现有本人 CLI 连接不受覆盖。部署先备份数据和密钥，再用实际 A PAT 验证 /auth/session、接入列表与 UI。禁止为诊断重发用户给同事的消息。

## 部署配置

BA 以 BLADE_SERVICE_SUPERWORK_URL 指向固定 SW 服务；SW 的 BLADE_CONNECTOR_URL 指向固定 BA 服务。两端使用同一 BO，用户 PAT 不通过请求体指定归属。原 BLADE_CONNECTOR_SERVICE_TOKEN 已退出，不再通过服务快照导出所有用户的密钥。SW 删除与 BA 状态同步在工具调用时确认；BA 断开优先清除本地授权并请求 SW 删除，接收器另每 20 秒校验 BA，超时上限 10 秒。

用户正常 SW 目录持有加密应用凭据及校验 BA 状态所需的委托 PAT。其密钥不存在时不新生成覆盖，必须恢复配套备份；SW 不持有飞书用户 OAuth 刷新令牌。旧全局托管消息保留在归档目录，新接入消息进入正常用户目录。本次 226 迁入通过已有用户 PAT 执行完成连接，不重新扫码。
