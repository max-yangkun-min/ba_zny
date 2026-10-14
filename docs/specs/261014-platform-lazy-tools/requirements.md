# 平台 lazy 工具

本期提供 memory、history、kanban、room、topic、ports、project、background 和 ui 能力域，覆盖第一批 CLI 能力及 UI 展示。智能体通过 platform_inspect 查看参数，通过 platform_run 调用；schema 不进入每轮 function list。

1. 主会话、子智能体及续跑使用相同能力目录；当前冻结工具集合和执行模式决定入口准入。
2. 平台工具不通过 Bash/CLI 包装 API；记忆、历史、看板等无运行环境依赖的纯平台调用不启动当前沙盒。端口监听探测、后台停止等运行环境操作沿用现有领域语义。用户凭据、当前用户和会话身份来自运行上下文。
3. 历史读取复用 Go 历史投影；后台任务复用 BgBash 创建的任务，不另建生命周期。
4. 看板读取不能顺带创建空看板；创建任务明确指定负责人，来源会话由平台注入。
5. 项目创建保留已存在的工作区切换与持久历史事实，后续文件操作使用新工作区。
6. UI 支持 URL 或工作区 HTML、inline/preview；流式与历史使用同一 tool_ui 投影。
7. 相关内置 Skill、角色和运行时提示指向原生入口，不再要求执行本期 CLI 命令。

不迁移浏览器、远程电脑、资源凭据、应用上线、Hub、文件传输、PocketBase 或 daemon 专有能力；不发版、不部署，不新增环境变量。已迁移 CLI 的退出见 ../261014-retire-platform-cli/design.md；未迁移命令继续保留，不扩展 daemon 兼容范围。
