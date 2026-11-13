本轮限定当前 diff，**未发现有把握的 P1/P2**。

- 新增 `content` 满足真实 SDK 与 BA 的附件契约。
- 已用真实 `AgentSession.prepareSend` 做无落盘校验：缺 `content` 时拒绝；使用生产模板后，6 种终态均通过。
- 新增回归直接校验持久回执经过 `prepareContextAttachments` 后的 SDK 接受能力，能捕获此次缺陷。

未运行会创建数据库文件的完整测试，未验证部署后端到端。未修改文件、操作 78、发信或重跑原失败命令。
