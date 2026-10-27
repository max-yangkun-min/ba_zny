# Personal Agent

PA 是 BA 的独立产品应用：React UI、Node 服务、SQLite、solution 与镜像都由本目录拥有。PA 聊天时间线包含用户输入、`send_user_message` 发布内容和 BA 原生 `AskUserQuestion` 的提问/回答投影；BA 普通输出只进 Debug。消息发布、委派与投递幂等由 PA 持久化，不把 BA 全量会话历史当作用户时间线。PA 发送到 BA 的普通消息作为 steer：运行中补充当前执行，空闲时启动，不等待当前任务完成。可靠投递的持久化不能改变这一产品语义。原生回答通过公开 SDK 的专门参数恢复发起问题的会话和工具调用，不能走普通文本队列或统一送主助手。

后端通过 `@blade-hq/agent-client` 使用公开 BA API，workspace 直接消费本仓库 SDK。查 SDK 方法沿 `web/packages/agent-client/src/resources/` 和 `src/session/`；继续追查 BA 路由/runner 时看仓库根 AGENTS.md 与对应 `ba/internal/server`、`ba/internal/runner`、`server/src/blade_agent/server/routes`、`host/src/blade_agent/host`。通用能力在 BA/SDK 实现，PA 只接产品语义；不要直接导入 BA 内部代码或恢复 vendored SDK。

PA 由后端主动建立到 BA 的应用工具连接，工具来源绑定当前实例与用户。连接配置见 [README](README.md)。配置同步必须保留会话 ID/历史/文件，运行中等待 BA 准入，不能为升级停止任务或重发业务动作。

启动、构建和测试命令见 README。从现有 web workspace 使用包名过滤，pnpm 会把命令工作目录切到 PA；服务按工作目录读取 config、solution、dist 与 data。独立生产包必须先构建 SDK/PA，再运行 package:production；SDK 源码 exports 不能直接交给生产 Node。数据库与加密 key 一起保留，迁仓库不重置用户数据。

PA 与 BA 独立发布。PA 镜像使用同一源码提交的 workspace SDK。
具体版本、tag、镜像与发布步骤只维护在根 [release Skill](../../.claude/skills/release/SKILL.md)，构建定义见
[personal-agent-image-release.yml](../../.github/workflows/personal-agent-image-release.yml)。

四个角色的职责与展示所有权见 [README 的智能体分工](README.md#智能体分工)。交互提问由 main 负责；worker 保持 BA headless 执行，缺少信息时通过 submit_result 交回原因，由 main 澄清，proactive 和 display 不向用户提问。已有 worker 提问的历史与回答仍按原来源恢复，不能因此启用新 worker 提问。目标由 main 管理；proactive 可直接发布已核查观察，确需处理时才请求 main 行动。actionId 通过内部 Context 附件及用途 hint 传入，main 委派/追加显式携带，PA 沿 taskId + generation 的真实回执写回目标，main 提交业务结论。display 不重复整理这些观察和已关联行动；未发布的内部探索仍不是展示内容。
