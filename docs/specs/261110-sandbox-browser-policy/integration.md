# 沙盒浏览器能力管理接线记录

总需求、设计和任务以 BSS `docs/specs/261110-sandbox-browser-policy/{requirement,design,task}.md` 为准，跟踪 [BSS #44](https://github.com/blade-hq/blade-sandbox-service/issues/44)。全局初始关闭，作为不可被下级覆盖的总开关；宿主机禁用同样限制其用户。管理员可在上级允许时配置下级，普通用户只读。不做在线迁移和按应用跨机调度。

BSS 是唯一策略源。本仓库新增只读 capability API/SDK 和终端禁用结果，browserd/Chrome CLI 在共享/私有启动、重试与常驻 daemon 入口执行策略；录屏先停止采集和 Chrome，再完成封盘。Web 隐藏整张浏览器 Tab 并卸载活动面板，PA 在卡片/预览/连接器/WS 前读取能力。模型通过标准 diff Context 获知禁用，不改用户输入或拦截通用 Bash 字符串。

生产路由及 go_schema 同步新增 capability，已生成 nginx include 和 SDK public-api。GitHub/SDK/BA 的身份校验与 PA 会话归属保留，BROWSER_DISABLED 不进入 token 修复、浏览器自愈或安装重试。

同步主线 OAuth `browser.use` 后，两类条件必须同时满足：平台授权有效，且 BSS 全局/宿主机/用户策略允许。browserd 保留本地授权 broker 校验，CLI 共享连接每次重查，`--fresh` 只请求 `/authorize`，不预热共享 Chrome；普通沙盒启动、文件和命令操作不调用 OAuth 或启动浏览器。Web 同时消费平台授权与 BSS 策略，确认任一禁用时清除浏览器选择。

247 已验证 Go browserd/server/sandboxcluster、CLI/Context、SDK、PA 浏览器测试与类型检查，真实共享/私有 Chrome 和长封盘退出；完整在线 PA→BA→runner 及 UI 动态隐藏场景未冒充通过。55 仅编辑、格式和轻量静态检查；本地 pre-commit 中会编译/全量类型检查的部分改在 247 执行。

组件源码不等于已发布物料。本次没有 tag/release 或生产升级；需先通过既有发版流程生成不可变 runtime-source，再由 BSS 引用真实 digest，存量实例走既有 upgrade。按用户要求将配套 PR 转为正式评审，交付及完整在线验收待办继续保留，不把 Ready for Review 视为可发布或已部署。
