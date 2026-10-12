# Personal Agent

PA 是 BA 的独立产品应用：React UI、Node 服务、SQLite、solution 与镜像都由本目录拥有。PA 用户时间线只有用户输入和 `send_user_message` 发布内容；BA 普通输出只进 Debug。消息发布、委派与投递幂等由 PA 持久化，不把 BA 会话历史当作用户时间线。

后端通过 `@blade-hq/agent-client` 使用公开 BA API，workspace 直接消费本仓库 SDK。查 SDK 方法沿 `web/packages/agent-client/src/resources/` 和 `src/session/`；继续追查 BA 路由/runner 时看仓库根 AGENTS.md 与对应 `ba/internal/server`、`ba/internal/runner`、`server/src/blade_agent/server/routes`、`host/src/blade_agent/host`。通用能力在 BA/SDK 实现，PA 只接产品语义；不要直接导入 BA 内部代码或恢复 vendored SDK。

PA 需要真实可达的 MCP 回调地址；本地新建会话不能把 MCP 指向另一实例的数据库。默认仍连接 BA 预览环境，本次迁移不改变部署拓扑。配置同步必须保留会话 ID/历史/文件，运行中等待 BA 准入，不能为升级停止任务或重发业务动作。

启动、构建和测试命令见 README。从现有 web workspace 使用包名过滤，pnpm 会把命令工作目录切到 PA；服务按工作目录读取 config、solution、dist 与 data。独立生产包必须先构建 SDK/PA，再运行 package:production；SDK 源码 exports 不能直接交给生产 Node。数据库与加密 key 一起保留，迁仓库不重置用户数据。

PA 与 BA 独立年月版本、独立发布：Git tag 和镜像 tag 均用 `pa-vYYMM.M.N`，可带 `-beta.N` / `-rc.N`，不得要求 PA 和 BA 同版。发布通过 GitHub Release/Pre-release 触发 `personal-agent-image-release.yml`，仅向 GHCR/阿里云发布 `personal-agent` 双架构镜像；SDK 从同一 source SHA 构建进镜像，不另外发布 npm/PyPI 包。开发镜像走同一 workflow 的手动分支入口，tag 为 `dev-<分支 slug>-<短 SHA>`，可选 amd64/arm64/both。不得用普通分支推送自动发布、浮动 latest 或手动 push tag；发布完整约定读根 `.claude/skills/release/SKILL.md`。
