# 通知按应用归属投递（#3546）

## 确认范围

Personal Agent 和其他 SDK 应用的运行提醒由各自宿主处理，不在 BA 内置 Web 弹出或跳转普通 chat。BA 自身提醒保持现有展示位置、开关、类别（完成、等待回复）、去重和前台查看规则，只修正归属与业务入口。不建设消息中心、通知存储或跨设备已读同步；旧通知允许丢弃，不回填或迁移。原有业务会话、任务不删除。邮件由 #3549 负责，定时任务新 Solution/单次运行入口由 #3535 负责，本期不提前实现其路由。

## 代码基线与根因

基线 bfd574066。`AppEventRouter.handleRunEnded` 将 Hub 的主运行终态交给 Web 的提醒模块。SDK 的 `SessionHub` 保持单一 socket 监听，既不弹 toast 也不决定 Web URL。

服务端已有 `sessions.initiator`，但运行入口曾按 headless 推断 ui/sdk。PA 用普通 `sendPrepared`，因此可能记成 ui；不能只过滤现有字段而不修正来源。Web 也不能从当前页面、列表是否包含会话或标题前缀推断归属。

## 设计

- 创建 API 的 `initiator` 为 ui/sdk，默认 sdk；TS SDK 传递此字段，Python SDK 暴露相同类型。内置 Web 的两个创建封装统一显式传 ui，首页/分组新建与软件工厂项目对话也统一调用该封装，不直接 POST /api/sessions，PA 和外部 SDK 无需改调用代码。主题任务的内部创建请求显式声明 ui（SDK 分组仍按所属应用抑制），配置更新只复用创建模型解析 Solution、不创建新会话；看板后台任务在已有 worker-thread hook 中继承来源会话及来源分组的有效 ui/sdk 归属（任一归 sdk 就继承 sdk，派生会话不依赖携带原分组 ID），无来源会话的 BA 项目任务归 ui，避免 headless 被误当成应用归属。已声明的来源对话或分组删除/不可读时，复用已有 unknown 归属并跳过 BA 提醒，不猜测 ui 或 sdk，不阻断任务执行。其他内部业务直接调用引擎创建会话保留现有行为。
- 在已有会话创建 `pre_init_hook` 中通过 `record_initiator` 记录归属，广播和首轮执行之前即可查询。沿用现有只写空值的语义，后续 headless/交互运行不会覆盖明确归属。无需 schema 迁移或新配置；此来源用于展示策略，不是授权凭据。
- Web 在真正投递前用 BladeClient 读取当前会话详情，sdk 来源不产生任何 Web 提醒；关联分组时同样核对服务端分组归属，sdk 分组下的普通交互会话仍由应用拥有（覆盖 PA 持续使用的工作空间）。无 Solution 信息或查询失败不兜底跳普通 chat。每个可提醒的主运行终态增加一次 Go 详情查询；不增加 Python token/event 热路径 IO。有分组的非 sdk 会话增加一次已有分组只读查询，该路由为同步 handler，由 FastAPI 线程池执行。软件开发提醒额外走已有、带成员权限校验的项目只读查询。
- 普通聊天目标为 /chat；Solution 目标为 /sol；app-dev 有项目关联时复用 factoryProjectSessionPath。项目未创建（404）仍打开 app-dev Solution。普通会话自己的任务容器不冒充软件工厂项目。
- toast 和浏览器通知共用解析好的目标。身份改变后，在途归属查询不得投递，旧提醒点击不得导航。保留原有前台抑制及去重规则。

## 消费方与通道

Web 只在宿主提醒模块调整消费策略；SessionHub、AgentSession、扩展侧栏与嵌入式 SDK 继续接收原有运行事件，不增加监听、版本握手或 Web 固定路由。历史/重连的 replayed、queued 终态仍由既有桥接过滤，不生成新提醒。PA 无需改运行或通知代码，新创建会话自动归 sdk；不回填升级前的错误归属。

## 验证

- SDK 创建请求来源与 Web 创建封装；服务端创建完成后归属在首轮之前持久存在。
- 真实 SessionHub 的主运行/子任务、queued/replayed 通道保留既有测试。
- 无缓存时 SDK/PA 被抑制，普通聊天、Solution、软件开发项目目标正确。
- toast/系统通知点击同一目标；身份切换期间的异步结果和旧提醒点击无效。
- 提醒偏好加载失败、HTTP/系统通知不可用仍沿用现有降级。
- 类型检查、相关 lint、生产构建和真实浏览器验证记录于 PR；未完成项明确列出，不能用单测冒充浏览器验收。

## 本地验证记录（2026-10-14）

- Python 创建/主题任务 46 项、会话路由/分组工作空间 62 项、看板任务 45 项通过；创建归属写入在已有 worker-thread hook 内，无 event loop 同步 IO。
- Web 全量 1023 项通过（含通知/目标/真实 SessionHub 桥接、首页与项目创建）；SDK 全量 657 项通过、2 项跳过。Web/SDK 类型检查、ruff、相关 Biome lint、公共 API 与生成 Socket 类型校验通过。
- 生产构建及 dist/首屏依赖门禁通过，没有新增重库或取消按需加载。
- 本机 Chrome 使用真实通知模块、真实 BladeClient、固定 API 响应的临时页面验证：PA 既有 sdk 分组和 SDK 普通会话不弹提醒；BA 普通聊天、Solution、软件开发项目正常弹出，点击分别进入 /chat/chat、/sol/acme%2Flegal/sess/sol、/p/42/chat/project。临时页面已删除，不进入产品。
- 浏览器未连接真实模型/沙盒或运行完整 PA 端到端流程；系统通知使用回归测试中的 Notification 替身验证，未请求或更改本机通知权限。
