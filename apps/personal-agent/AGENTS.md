# Personal Agent

PA 是 BA 的独立产品应用：React UI、Node 服务、SQLite、solution 与镜像都由本目录拥有。PA 聊天时间线包含用户输入、`send_user_message` 发布内容和 BA 原生 `AskUserQuestion` 的提问/回答投影；BA 普通中间输出只进 Debug；正式 run_end.output 与 worker submit_result 进入对应活动。消息发布、委派与投递幂等由 PA 持久化，不把 BA 全量会话历史当作用户时间线。PA 的新用户要求创建独立活动，并直接进入 main 的原生 steer，不能在 PA 等主助手或后台唤醒执行结束；同一物理执行内的工具按输入请求归属，已委派的 worker 继续运行并归属原活动。主助手的事件推送和其他 instruction 与用户输入一样直接通过可靠 steer 投递，何时消费由 BA 决定，不依赖 SDK 缓存的忙闲或压缩状态阻塞发送。内部结果回执仍等 main 空闲后处理，不能 steer 到无关活动。普通输入不自动回答或引用待答问题。主助手未答卡片独立于原生执行等待状态保留，允许乱序作答；原生调用仍在等待时通过公开 SDK 的专门参数回答来源工具。主助手已处理其他消息时，旧题回答按同一来源会话的显式引用输入继续处理，不恢复过时执行。任务来源的原生回答仍只恢复原任务，不能统一送主助手。

后端通过 `@blade-hq/agent-client` 使用公开 BA API，workspace 直接消费本仓库 SDK。查 SDK 方法沿 `web/packages/agent-client/src/resources/` 和 `src/session/`；继续追查 BA 路由/runner 时看仓库根 AGENTS.md 与对应 `ba/internal/server`、`ba/internal/runner`、`server/src/blade_agent/server/routes`、`host/src/blade_agent/host`。通用能力在 BA/SDK 实现，PA 只接产品语义；不要直接导入 BA 内部代码或恢复 vendored SDK。

PA 由后端主动建立到 BA 的应用工具连接，工具来源绑定当前实例与用户。连接配置见 [README](README.md)。配置同步必须保留会话 ID/历史/文件，运行中等待 BA 准入，不能为升级停止任务或重发业务动作。

启动、构建和测试命令见 README。从现有 web workspace 使用包名过滤，pnpm 会把命令工作目录切到 PA；服务按工作目录读取 config、solution、dist 与 data。独立生产包必须先构建 SDK/PA，再运行 package:production；SDK 源码 exports 不能直接交给生产 Node。数据库与加密 key 一起保留，迁仓库不重置用户数据。

PA 与 BA 独立发布。PA 镜像使用同一源码提交的 workspace SDK。
具体版本、tag、镜像与发布步骤只维护在根 [release Skill](../../.claude/skills/release/SKILL.md)，构建定义见
[personal-agent-image-release.yml](../../.github/workflows/personal-agent-image-release.yml)。

角色职责见 [README 的智能体分工](README.md#智能体分工)。main 负责交互；worker 保持 BA headless 执行，缺少信息时通过 submit_result 交回原因，由 main 澄清。原生问题和后续引用回答遵循上面的来源及生命周期边界。proactive 围绕已有目标调研，标题通过 SDK 单次 LLM 调用生成短标题并判断是否列为事项，不创建 BA 会话。display 已移除，平台按执行来源记录活动与步骤、消息和文件，不另调模型整理。

目标观察由 proactive 直接记录，目标行动按 actionId 显式关联。执行账本把对应物理命令的结果写回 task/generation，再由 main 通过 goal_action_resolve 提交业务结论，不能借移除 display 下线这些能力。

## 主链路开发与 review

修改前按根目录的 I1–I5 标明影响范围。输入投递改动验证原持久请求及来源在重试/恢复后不变；提问与停止改动验证 runner 已退出后的原生等待真实解除，普通消息不自动作答且旧卡片仍按原来源回答；发布改动验证目录发现到 handler、正文/附件持久发布及 ACK 丢失后的幂等，不以活动关联或标题成功为发布前提。生命周期与归属改动验证迟到事件不重开执行/压缩终态，旧执行在新输入及重启后仍按自己的持久结果结算；保留真实压缩准入、身份、取消/停止和文件校验。

按触达链路运行现有回归并记录命令、结果和未覆盖项；PA 局部回归入口及证据边界见 [基线核对](../../docs/specs/261030-pa-main-chain/baseline.md)。涉及跨层行为时补真实路径的故障注入证据，允许控制模型、网络和事件顺序，不能 mock stop/getDelivery 直接伪造已中断或已接收。该基线核对尚未完成 #4132 的跨层验收。
