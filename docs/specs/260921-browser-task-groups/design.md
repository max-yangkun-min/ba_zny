# 浏览器任务标签组

基线 b8507b1f9；承接人工接管 PR #2917。用户已确认：一个任务会话对应一个有任务名称的浏览器标签组，可见成员即会话范围。

## 需求与不变量

1. 从任意成员打开的子标签（人工或助手、继续派生、延迟导航）加入同组；独立新建标签不加入。原组暂停时新成员保持暂停。
2. 手动拖入加入，拖出退出，两个任务组之间移动只属于目标组。关闭成员仅移除该成员；最后一个成员离开后解除浏览器关联，服务端聊天记录保留。
3. 人工接管与继续作用于整个任务组。结束会话解除整个组的浏览器关联并取消浏览器分组，保留网页与历史。
4. 浮层和侧栏显示任务名、成员数、控制状态以及可展开成员列表。当前页面不属于任务时不得沿用前一页面的聊天发送目标。任务名称取第一条请求，用户重命名组后跟随浏览器名称。
5. 浏览器原生分组是成员事实来源，内部映射是执行/恢复索引。移出后旧命令不能继续操作该页面，重新加入不能让移出前的多步命令继续。

## 代码设计与覆盖面

- background.js：统一处理 tabs.onCreated、webNavigation.onCreatedNavigationTarget、tabs.onUpdated(groupId)、tabs.onRemoved、tabGroups.onUpdated/onRemoved。事件顺序通过同一串行队列处理，按 tabs.get 最新状态同步。删除只识别助手操作的 pendingNavigationActions 时间窗。
- ensureGroupAssistantContext、bindSessionToTab、popup/侧栏/浮层复用同一个归属索引；已绑定 session 只能有一个任务组。已有普通组启动任务时仅把发起页建立为新任务组。
- 保持现有服务端单活动页 bind/register 协议；成员变化后切换到仍在组内的活动页。未被服务端处理的 group_tabs_changed 消息退出。成员清单不等于同时向多页下发操作。
- 输入暂停、网页刷新与 WebSocket 重连继续使用原有 controlPaused；本期不扩展跨浏览器重启恢复。
- 受限浏览器页面可以是组成员，但执行层仍明确拒绝不可操作页面；不扩展 Chrome 权限。

### 普通新标签与页面派生的边界

用户反馈：选择浏览器「打开新的标签页」仍被并入当前任务，和「在当前组中新增标签页」无法区分。根因是 tabs.onCreated 仅凭 openerTabId 就继承任务；该字段只表示来源关系，不能证明页面发起了开页。

- tabs.onCreated 只同步 Chrome 已明确指定的 groupId，不再从 openerTabId 自动归组。普通「＋」、新标签菜单和快捷键不会因来源关系被插件拉入任务。
- 页面链接、window.open 和先打开空白后延迟导航的子页由 webNavigation.onCreatedNavigationTarget 识别；助手 open 沿用 handleExecute 的显式归组。均复用 inheritTaskGroup。
- 「在当前组中新增标签页」、手动拖入/拖出仍以原生 groupId 为准；没有额外的 URL 白名单、时间窗、后台新状态或后端协议变更。
- 回归覆盖带 opener 的普通创建事件、真实 MV3 普通新标签再导航、显式加入组、空白弹窗延迟导航、链接子页/孙页及助手 open。测试使用独立 Chromium profile；原生菜单点击需在已安装插件中另行验收。

## 验收

真实 MV3 Chromium 扩展 + 测试 BA 服务：人工子页与孙页继承、独立新标签不加入、暂停继承、拖入拖出/跨组移动、关闭当前成员后剩余页继续、结束后网页与历史保留且分组消失、名称/数量/成员列表同步。覆盖助手开页与真实服务端 unbound/bound 顺序，不以 stub 忽略旧绑定通知来掩盖错误。继续运行已有人工接管、恢复、取消与 auth 测试和构建/typecheck。

非目标：服务端多活动页协议、跨浏览器重启恢复、发布版本或服务器部署。浏览器聊天适配接口新增 resume_browser 续跑标志，需要与插件同步更新后端；旧后端拒绝空消息时插件保留暂停，不降级为伪造用户消息。

## 验证结果

- `node --test browser-extension/tests/*.test.mjs`：34 项通过。原生 MV3 用例覆盖上面的成员变化及 UI 场景，额外验证服务器 unbound/bound 时序、助手 open 必须先回结果再重绑、外部会话首次 open 建组。
- `pnpm --dir browser-extension typecheck`、`pnpm --dir browser-extension build`、侧栏 Biome 与 `git diff --check` 通过。
- 成员变更使用真实 Chrome tabs.group/ungroup API 触发原生事件；BA HTTP/WS 为测试替身，未宣称真实模型端到端验收。

### 审查补充

任务进度轮询以 sessionId 持有，与发起 tab 解耦。发起页关闭/移出后，剩余活动成员继续收到进度、完成和待确认问题；同一确认问题换页后重新展示。暂停、最后成员离开、退出登录和切换服务器停止相应轮询。暂停状态下重新登录只恢复身份和会话显示，显式「助手继续」才重新绑定并恢复执行。

真实扩展测试验证：确认卡片已出现在发起页时关闭该页，同一问题重新送达剩余成员，随后完成提示仍可收到；后台测试验证暂停后退出/恢复鉴权仍保留原会话，并可通过继续恢复绑定。

### 标准运行上下文与窗口归属

复核发现既有 /send 适配器把 browser_safety_context 拼进用户消息。本次改为透传到现有 engine.chat(app_runtime_note=...)，由标准 application-runtime Context contribution 与 ContextProjector 处理。新增 resume_browser 标志仅允许 message=null、提供运行上下文且没有 askuser_answer 的请求；engine.chat(None, app_runtime_note=...) 续跑不会写入 user turn。普通任务保留原始用户消息，AskUser 续答维持原契约。接口保留原鉴权及所有权检查；没有新增 IO、同步阻塞、数据库或引擎状态。

助手 open 读取源 tab.windowId 后在同一窗口创建子标签。单元与真实双窗口 Chromium 用例覆盖来源窗口未聚焦的场景。

验证补充：扩展 34 项通过；`tests/test_extension_chat_resume.py` 12 项通过，覆盖普通用户消息不被改写、无用户消息的上下文续跑、非法混合请求拒绝；agent-client 生成类型检查和 Python Ruff 通过。


### 发送所有权与队列交接

不变量：所有能启动或续跑浏览器任务的插件请求，必须由后台持有至服务端确认；暂停先关闭本地操作门，再停止、等请求结束、最后再次停止。侧栏的首条 REST、后续 Socket.IO 消息、AskUser 回答、回放重发、排队/继续/补充均纳入同一 runWithControl；关闭侧栏不会丢掉正在发送的请求。只读订阅和队列查询仍留在侧栏。

SDK 提供可选 commandTransport，第一方 AgentSocket 与 SDK SessionHub 共用 requestCommand；默认传输保持原样。扩展宿主把上述写命令交给后台，后台校验当前组/session、通过 MV3 支持的 WebSocket 发送并收取原始 ack。后台 socket 只存活于请求期间，不持有订阅或额外会话状态。运行协议只在后台维护一份。

浏览器继续先占有现有 bg 运行槽再恢复队列；该轮收尾释放运行槽后把真实终态交给现有队列 on_run_finished。完成才调度下一条，取消或失败继续暂停，不新增队列状态机。复用现有队列服务，不改变模型生成或浏览器逐步执行的热路径。

回归：实际 MV3 侧栏发出 Socket.IO 消息、在 ack 前关闭侧栏、人工接管、最后延迟 ack 后第二次停止；后台首条 REST 延迟与暂停竞争；共享聊天 follow-up/AskUser 传输；Python 继续与队列恢复/收尾时序及取消终态。共享 event-bridge 套件中 session-list invalidation 次数、compaction pending 标记两项失败在修改前 HEAD 同样复现，保留为既有问题。

本轮验证：扩展 34 项、Python 路由 14 项、SDK 完整 362 项通过；共享聊天宿主传输定向用例通过，扩展/SDK typecheck 与插件生产构建通过。
