# PA 应用共享通道设计

## 基线与边界

基线 fabfa002a（#3673 已合并），交付 #3675。BA 的 Go 网关拥有共享传输与授权，公开 agent-client 拥有连接池与客户端适配，PA 只接线。普通 Socket.IO 与单来源工具 RPC 保留给现有独立消费者；PA 全面切换共享传输，不走失败回退。

应用票据只代表传输资格。每个逻辑用户仍用自己的凭据绑定，服务端从认证结果取得真实 user_id。会话 ACL、准入、租约、队列去重由原业务实现保证；不添加管理员代用户执行能力。

## 应用连接与授权

- `POST /api/app-channels`：后端携带现有用户 bearer 和随机 application_id，BA 验证授权后用现有服务密钥签发短期 HMAC 票据。票据包含应用 ID、随机 ID、到期时间，限定应用通道用途，无用户数据权限。
- `GET /api/app-channels/connect`：WebSocket subprotocol 携带应用票据；不把票据写 URL。该入口和票据接口只接受后端调用（无 Origin），使用已有 admission 与握手限制。
- `user/bind`：传 `{user, user_id, token}`；BA 验证 token 并匹配真实 user_id，绑定只属于当前物理连接。用户凭据更新时替换绑定并清理旧逻辑资源。
- SDK 每实例生成 application_id；首次实际使用时自动取得票据。每轮只选一个有连接需求的用户申请票据，失败后按通道整体退避并轮换候选凭据，不串行扫描全部用户。固定两条懒连接，按 user_id 稳定分配，同用户事件和工具在同一连接上；无部署配置。

用户生命周期不变量：连接只保留已鉴权的逻辑用户。首次鉴权在有界请求槽内完成，通过后才登记用户并启动队列；绑定失败不留登记，退出或重新绑定失败时删除登记、关闭并排空该用户队列。队列写入和移除共用一把锁，移除后的请求不能重新进入旧队列。绑定完成时由 SDK 确认仍有连接需求；已退出或所有来源已释放的晚到绑定立即解绑，过期的 socket connect 延续不再创建逻辑 peer。临时用户鉴权或逻辑连接失败（含准入等待超时）返回 `auth_busy`，由 SessionHub 已有重试处理；物理连接失败仍由应用通道重连。

## 消息与并发

协议层失败统一按回执语义发送：带请求 ID 返回 error，无 ID 的 socket/event 返回 system:error，覆盖过载、无效参数和未绑定等路径。

每个请求携带全局唯一 id、method、逻辑 user 和 params；响应携带原 id、user、result/error。服务端事件携带 user、event、args；需要确认的事件另带 ack_id，SDK 返回相同 user/ack_id。工具来源另有独立 handle，用于 open/close、请求、取消和结果分流。

- `socket/connect` / `socket/disconnect` 创建/释放该用户的逻辑 peer；`socket/event` 承载现有 SDK 事件与 ACK。
- peer 只抽取 emit、ACK、房间、可写与关闭动作；原 Socket.IO 保留原对象。两条传输复用 `Gateway` 的业务 dispatch、worker attach、Redis 输出、房间 ACL、runner 推流、历史游标与交付确认。
- 每用户事件按接收顺序进入原 dispatch；原 PendingBusiness 的等待继续并发，停止/取消可以及时进入。用户绑定和工具注册按用户串行处理，其他用户独立执行。
- 物理写入队列按字节有界，写 deadline 与原网关一致；慢连接重连后由 SessionHub 补数。逻辑 peer 的关闭只影响对应用户，物理断线清理该连接全部绑定。
- 现有 binary wire 编码用于事件参数，覆盖 Buffer/音频等形态；应用信封不解析或改写业务 payload。

应用连接、RPC 会话及其底层调用通道共用结束边界，底层写入失败会结束会话；来源已经取消时的发送失败只结束该次调用，关闭来源时先取消其调用，再移除回调映射。应用连接与其共享工具 RPC 会话共用结束边界：RPC 会话因 Redis 故障或续租失败终止时，关闭所属物理通道，SDK 统一恢复绑定与注册。事件回调按监听器隔离异常；只有无法解析的传输数据才关闭物理通道，单个消费方回调错误不影响其他用户。

## 工具 RPC

`apprpc` 把来源注册、租约和调用分发收敛为连接会话，原单来源 HTTP WebSocket 也消费同一实现。

同一应用物理连接的多个用户/来源共享一个 Redis PubSub 连接，来源仍各自拥有 `(user, provider, capability)` 注册键和独立 route。租约批量刷新；关闭某来源时撤销其注册、取消该来源在途调用并退订其 route，其他来源继续运行。跨实例 `Call` 的路由和幂等语义保持。

工具调用按来源并发，长调用不占用其他用户的读循环。取消和响应同时检查调用 ID 与来源 handle；断线只恢复注册，不重发动作。

## SDK 与 PA

公开新增后端应用客户端，按 owner 返回可复用的 BladeClient。逐用户 REST、SessionHub/AgentSession 保留；其 socket 和 ToolProvider 使用应用通道适配器。绑定、重连和待确认请求由共享传输管理，状态投影继续只由 AgentSession 拥有。应用传输为显式选择，普通 BladeClient 默认行为不变。

PA 的 BladeRuntime 用同一个应用客户端创建所有逐用户 clients；更新 token 同步清理旧会话持有，主助手与任务在原 BA ID 上重连。终态释放、重置和服务关闭同时归还 SDK 逻辑资源；物理池在实例关闭时清理。

## 覆盖面与验证

入口覆盖用户发送、后台任务、推送、定时、启动恢复、Debug/历史和工具回调；SDK 消费覆盖 PA、普通 BladeClient、内置 Web/扩展/嵌入式默认接线。Go 路由表及 nginx 生成产物、admission、ownership 样本、公开 API 报告同步。

测试重点是组合：同连接不同用户同名来源；跨用户会话 ACL；多用户同时订阅；慢调用期间其他用户请求和 stop；来源取消/注销/重注册；token 替换与断线恢复；历史与实时状态一致；关闭清理。使用真实 Go WebSocket/Redis 与 SDK 的跨语言集成，统计实际连接数，不用 mock 数量代替。

验证命令、压测样本与环境边界见 [验证记录](verification.md)。
