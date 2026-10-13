# Trade Advisor

独立股票交易辅助应用。与 Personal Agent 同样采用 React、Node/Fastify、node:sqlite；前端、业务存储、Python 行情网关归本目录。通过公开 agent-client / agent-react 使用 BA，不导入 BA 内部代码，不恢复 vendored SDK 或 PocketBase。

辅助分析与人工下单是当前边界；券商交易需要单独设计。应用账号与 BA 授权分别管理，业务 API 属于 Node/行情网关，不是 BA API。`data/` 是本应用私有状态，禁止提交真实凭据、数据库或账户数据。

命令见 README。所有业务记录归属由 Node 确定，前端不得决定 owner。Python 服务仅监听本机，额度及身份验证必须继续生效。改共享 SDK 时查对话面板和分析引擎；CLI 安装要求 BA 沙盒可访问本应用地址。未配置行情授权时应显式失败，不能用模拟行情冒充实时行情。
