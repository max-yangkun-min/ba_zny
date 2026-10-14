# PA 附件发布使用当前会话

关联 #3541。新建主助手或任务时，PA 必须先注册工具 provider，再创建 BA 会话。注册时的 ConversationRow 是数据库快照，ba_id 为空；创建后的数据库更新不会改变工具闭包，因此 path 附件读取持续报「执行会话尚未创建」。

## 设计与边界

工具注册保留稳定的 PA 身份与角色。每次 RPC 调用由公共入口查询当前记录，校验 owner、BA sessionId 与取消信号，然后把该记录作为调用参数传给业务 handler。send_user_message 读取 path 附件使用这份已校验记录，不再用注册时快照。

主助手和 worker、首次连接和重启恢复共用 conversationTools；顶层 attachments、messages 中的文件和消息附件最终共用同一读取点。fileId 和 inline content 不涉及 BA 文件读取。委派/追加/停止使用稳定的 PA owner/task 身份，无需改变。

不修改共享闭包对象，不增加查询、延时、配置或状态机；不改变 RPC/API/SDK 协议、数据库、BA 会话创建、来源权限和配置同步。既有停止、取消及重置后检查继续阻止在途动作提交，成功回执仍与消息原子提交。

## 验证

回归测试在 ba_id=null 时注册同一工具，之后写入 BA ID，通过实际 BladeRuntime.file（仅替换 HTTP 客户端）确认请求正确地址、附件字节入库、重复 requestId 不重复读取或发布、后续发布成功；错误来源和重置后的旧工具拒绝调用。现有在途重置、停止、取消和批次发布测试共同验证原语义。

上线预览 PA，保留 data/key/config、原 BA ID 与运行任务，不停止或重发 BA 业务动作。部署前备份数据与旧 compose，按固定源码 SHA 构建开发镜像；健康检查并核对原会话与附件发布结果。部署失败恢复原 compose/镜像，保留当前数据。

本 PR 不做 PPT 生成、RPC 重设计、历史迁移、BA/runner 发版或自动补发用户业务消息。
