# PA 同仓库迁移需求

关联 #3492。PA 来源：blade-hq/personal-agent main `2637ee4962e86720368cab934fbc4bd2c80381f9`；BA 基线 `913271b49cba9734738d90ed9aa6c9fd78ab8f39`。

作为 PA/BA 开发者，我希望 coding agent 能在一次 checkout/PR 中追查与修改完整调用链，避免跨仓库遗漏接口与消费方。

1. 当开发者检出 BA 时，应在 `apps/personal-agent` 获得完整 PA 应用、solution、资产、现有测试及部署定义，并能从文档追溯源仓库与 commit。
2. 当 workspace 安装与定向构建运行时，PA 应消费同仓库 agent-client，退出 vendored SDK 与独立 npm lock。
3. 当独立生产包脱离源码 checkout 时，应通过 Node 24 加载编译后的 SDK 与 PA 服务并提供 health 接口；独立容器保留现有端口、数据和配置挂载。
4. 当只修改 PA 时，应运行 PA 定向验证；修改 SDK、workspace、锁文件或 PA workflow 时也应覆盖 PA 消费链。
5. 当 agent 开发 PA 时，根文档和局部 AGENTS.md 应说明产品与平台职责、公开 SDK 边界及常见上游查找入口。
6. 迁移不得修改 PA 业务/公开协议或线上数据，不自动部署、发版、合并服务/数据库或归档旧仓库。

7. PA 与 BA 应独立年月版本、独立发布。PA Release tag 为 `pa-vYYMM.M.N`，可带 beta/rc；独立入口仅发布 PA 镜像到 GHCR/ACR，正式双架构、开发入口可按分支/架构构建，同一 SHA 构建 SDK。AGENTS.md 与 release Skill 应记录完整策略。修改流水线不实际创建 Release/tag 或部署。
