# 实施

- [x] 核对实际 PAT 与 BO 身份；原 SW 拒绝该 PAT，根因是 JWT-only guard。
- [x] SW 接受真实 BO PAT，验证与 SSO 工作空间一致及撤销。
- [x] SW 用户目录内的机器人凭据、接收、消息、管理和删除。
- [x] BA 用户级接入及双向撤销接线，退出全局快照。
- [x] 双用户与重启回归，界面管理验证。
- [x] 提交 BA/SW PR，部署 226 保留已有授权并提供测试入口。

验收记录（2026-10-26）：BA feishu/server、Go vet、workspace TypeScript、SW server/managedfeishu race、Go vet、前端构建通过；SW CI verify 通过。SW Core 全量测试在 226 Linux 容器通过（本机 Python RLIMIT_AS 限制导致既有用例失败）。226 实际普通 PAT 与 SW SSO subject 一致，原授权迁入一个正常用户机器人连接，配置公开接口无密钥，PA Hook 已启用；SW 重启后恢复通过。浏览器验证 A 能看到连接、管理设置和删除入口。未删除真实授权或给同事诊断性发送消息，部署后的真人收发待用户测试。旧通道历史目录保留归档。
