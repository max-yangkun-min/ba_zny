# 连接器说明书、使用规则与连接后引导

状态：设计已通过，第二阶段按 S1 → S4 实施。基线：`278be443f0a5748ce33f3a1d28eca78dfd8fcbab`（2026-11-04 核对远端 main 一致）。

需求以 [BIG #4272](https://github.com/blade-hq/blade-agent/issues/4272)、[S1 #4273](https://github.com/blade-hq/blade-agent/issues/4273)、[S2 #4246](https://github.com/blade-hq/blade-agent/issues/4246)、[S3 #4274](https://github.com/blade-hq/blade-agent/issues/4274)、[S4 #4275](https://github.com/blade-hq/blade-agent/issues/4275) 为准。本文纳入本轮已确认的两项调整：C4 分为实时派发和下轮搜索；引导采用一张卡片 4 题加正文 1 个自由填写的问题。

## 范围与所有权

PR-A 只做 S1 → S2 → S3 → S4，每项一个实现 commit，设计单独一个 docs commit。Go 拥有包校验、说明书读取、规则接口和执行准入；公开 SDK 拥有接口与共享规则组件；PA 拥有引导标记、偏好规则和主会话触发。

不做 S5/S6 推送频率、SW 授权模型改造、平台审批/确认卡片、新连接器、上游工具新增策略、版本校验或历史接口兼容层。授权不因“放行”扩大；“问我”仅软提示；“关”由派发硬限制。第二阶段每项完成后更新对应 issue 证据表并报告；不 push、不建 PR、不部署。

## S1：说明书是来源的只读资源

选择**来源只读资源**，不接入沙盒 Skill 文件投影。现有 `ReadSkill` 面向沙盒路径；连接器包由 BA 持有，直接复用会引入复制和断开清理，并且 PA main 禁用了 Skill/lazy 工具。本方案复用 SKILL.md 的 frontmatter 语义与长度口径，不将连接器注册成可安装 Skill。

- `ConnectorDefinition.guide` 是相对包根的文件路径；包加载时读取并校验 UTF-8、frontmatter 的 name/description、文件存在及路径不得越出包根。沿用 Go 包路径安全边界，不接受任意路径或外部 URL。
- 上限按真实 Read 输出计算：Unicode 字符、逐行 `%6d\t` 前缀、换行及 checksum 后缀合计不超过 20000；超限拒绝包，不截断。读取输出复用同一格式/计算规则，测试覆盖中文、多行和边界。说明书随包摘要更新。
- 在连接器来源上提供固定 URI 的只读 guide 资源；Go host 从当前用户的已校验包读取，不启动 MCP、不拷贝沙盒。给任务智能体提供来源内的合成读取工具，经现有 `lazy_tool_search` / `lazy_tool_run` 访问该资源；不新增 CLI 或另一套 Skill 注册。合成名称固定且校验不与包工具冲突，不转发到连接器服务。
- 资源 URI 和读取工具绑定规范 source id，读取时重新校验当前用户、包摘要和连接可用性。它是平台说明资源，不属于可写业务操作组；即使全部业务组被关，连接可用时仍可读。不得用 `len(IncludeTools)>0` 代替“连接可用”来决定简介是否存在。
- 复用 [`connectorAtom`](../../../ba/internal/runner/serverapi/connectors.go) 的标准 Context contribution，加入 description 和“用之前先读说明书”的入口；稳定来源身份，交给 ContextProjector 去重和撤销，不拼进用户输入。连接断开后下一轮不再列出，并投影更新/移除记录；已缓存的读取入口立即拒绝。历史已发生的注入和读取记录保留，不能改写历史来模拟删除。
- 增加鉴权的 `GET /api/connectors/{name}/guide` 与 `agent-client.connectors.guide(name, section?)`；`section` 使用明确的小节标识 `first-connection`，映射 Markdown 二级标题「首次连接引导」，读取至下一个同级标题。省略时读全文，小节缺失明确报错。PA 服务端与任务读取共用同一领域读取函数，PA 不解析副本。无需已加入聊天的 plugin_selection，但必须是当前用户可用的连接。

飞书、GitHub、QQ/网易邮箱在包内交付 CONNECTOR.md；邮箱共用内容来源但每包自包含。飞书保留 reference_scope、request_id、结果 unknown 不盲目重发等参数/执行约束；只迁走工具描述中纯引导的长文。S1 不删除 GitHub CONFIRM，留给 S2 同时迁移默认规则。

## S2：用户规则与执行

### 存储与迁移

选**新表 `connector_rule_setting`**，不复用 plugin_configuration。后者保存凭据并影响 config_revision/连接有效性，且断开会删除个人配置；使用规则必须断开后保留，修改也不能让连接失效。

建议列为 `(org_id, owner_id, connector_id, group_id, value)`，前四列联合主键，value CHECK 为 allow/ask/off。仅存偏离包默认值的覆盖；设回默认即删除该行。所有查询使用服务端身份限定 org/owner，不接收客户端传来的 owner。按组 UPSERT，部分更新在一笔事务内完成，不以整份 JSON 覆盖其他组。

在 `server/src/blade_agent/server/db_models.py` 登记 schema，在 `server/alembic/versions/` 当前 head 上新增迁移；复用 `host/db.py::_run_alembic_upgrade` 的 PostgreSQL advisory lock 串行迁移，不另做启动回填，不逐用户插入默认值。SQLite 走同一迁移与 prepare_once。Python 只参与 schema 准备，不增加请求热路径、同步 IO 或 event loop 工作。

S2 必须在真实 PostgreSQL 验证旧 head → 新 head、空库升级、重复启动、约束、跨用户隔离、部分更新、恢复默认、断开重连后保留；测试库里验证 downgrade/再升级及其丢失覆盖值的语义。SQLite 单元测试不能代替 PG 证据。回滚应用版本可留下新增表，不自动删用户设置。

### 契约、默认值与接口

`connector.rules` 校验组 id 唯一、工具属于 operations、同一工具不能跨组重复。工具名必须能唯一定位包内操作；多 server 同名而字符串无法定位时明确拒绝，不猜 server。无 rules 的普通包沿用现状；声明了 rules 的未归组操作以“其他操作”组展示并默认 ask，不能只在后台默认为 ask 而界面无法设置。

GitHub 五组和邮箱三组按 S2 定义交付，去掉 server.py 的 CONFIRM；“问我”由 Go 在公开工具描述统一加前缀，避免重复叠加，不修改上游 schema。allow↔ask 也须影响工具定义版本/目录指纹，不能仅依赖 IncludeTools（两者白名单相同）。规则值与组映射的稳定摘要加入 Admission 的规则指纹，进入缓存键；tool description 的最终版本也进入 ToolsVersion。

`GET /api/connectors/{name}/rules` 返回组 id、名称、说明、业务分类、工具名称/中文名、default/current、授权展示信息；`PUT` 接受按 id 的部分更新，返回完整视图，未知组/非法值不写入。恢复默认提交对应默认值，服务端删除覆盖。两个接口都在 Go，`agent-client` 加类型与方法。授权状态取当前授权视图，只作展示，不把它保存为规则或准入权限；失败显示未知，不能误报已授权。

### 唯一过滤位置与 C4

顺序固定为：**包 operations 白名单 → managedConnectorAdmission / broker.Tools 扩展 → 应用用户规则，减去 off 工具 → 发布最终 Admission**。过滤放在 `Store.pluginSourcesFromPackage` 托管 hook 之后；ConnectionPurpose 的连接/验证/断开入口维持原权限边界，不受业务规则阻断。不能在后续再用包白名单覆盖已过滤结果。

列表与派发共用最终 Admission：`Dispatcher.inspectAdmitted` 与 `dispatch` 都用 visibleTool；调用经 `AdmitAndDispatch` 每次重准入，锁等待后也重读。`catalogKey` 已包含 include/disabled，新增规则指纹覆盖 ask/allow 变化。空白名单必须保留为非 nil 空切片；nil 在 visibleTool 中表示不限制，不能把“全关”变为放行。

核查发现 `session_tools.go` 是会话 MCP 的 eager 目录投影，读取 sessionSource 的 IncludeTools，并非内置/个人连接器的唯一列表入口；`lazy.go` 则在一次执行内缓存来源。不能只修改这两个文件之一声称全部生效。实现时覆盖当前连接器 Inspector/lazy 列表与派发，核对 eager/代码模式最终仍经同一派发。

**本轮确认后的 C4**：

1. 保存 off 后，下一次派发立即按新 Admission 拒绝；即使本轮搜索缓存中还留有工具，也返回“用户已在连接器设置中关闭此操作”。该提示仅用于确实被当前规则关闭的工具，其他失败保持原语义。
2. 搜索结果与 ask/allow 描述从下一轮执行开始反映新设置；不在每次搜索刷新来源。这样避免搜索热路径增加存储/目录开销，硬限制由派发保证。关闭后改回放行也按此两层时序处理。
3. 托管飞书用例：SW 目录扩展出 im_reactions_create/delete，关闭表情组后，最终 IncludeTools 不含两者；本轮缓存可搜到但调用被拒；下一轮搜不到；改回放行后派发可用、下轮搜索恢复。普通邮箱同样验证，额外验证全部关闭和 code_mode_run。

### 飞书自动分组

普通组 id 为 `feishu:<category-id>:<effect>`，组件使用 SW 稳定 category id，按组成段编码，不用中文名、排序或 catalog_revision。显示名可变不会改变覆盖值归属。read 默认 allow；write/send/delete 默认 ask。先按精确工具名抽出 im_reactions_create、im_reactions_delete，固定为 `feishu:im:reactions`，默认 ask，再对其余操作做 category × effect，避免重复归组。

BA 的固定 legacy 别名显式归组，不能依赖 SW 目录恰好包含它们：message_send/message_reply → `feishu:im:send`；messages_search/get/list、message_resource_download、messages_read_status → `feishu:im:read`；contacts_search → `feishu:contacts:read`。operations_get 与 connections_get_capabilities 为诊断读取，跟随「连接信息查看」业务组 `feishu:connection:read`，默认 allow，同样可以关闭，不设规则豁免。映射在 feishu/catalog.go 与 legacy 白名单共用唯一出处。最终白名单中仍没有规则归属的工具排除出业务准入；声明 rules（含空数组）时，全部 operations 的工具名必须唯一，未声明时保持原行为。

扩展 `managedconnectors.State` / `feishu.UpdateCatalog` 的目录快照：保留 tool_name（或明确的 operation id）、capability_id、category、effect，以及列表显示所需操作名和分类名；保留 CatalogRevision。只缓存公开目录/路由字段，不缓存 schema、平台凭据或有效授权。当前授权另行查询，原有 BA 绑定/PAT 存储不因本项改变。旧快照缺 category/effect 时，通过现有目录刷新获得字段，不能从中文名推断或静默给新默认；目录不可用时明确显示规则目录暂不可用，保留已存覆盖，不扩大权限。旧目录迁移与新工具策略不在本期擅自添加。

## S3：共享规则界面

`agent-react` 提供展示/切换组件，数据与操作来自 S2 SDK，宿主注入主题；复用已有 Radix/shadcn 控件及 PA connectors/settings 样式。BA ConnectorsPage 和 PA ConnectorDetailLayout 接入；飞书放在 DeviceConnection 之后，核对 SDK 通用 ConnectorConnection 的独立消费，避免只接 PA。

提供三档计数、展开工具、业务分类、恢复默认、修改项默认值和授权说明。按已认可预览，所有规则在一块 settings-surface 内按行分隔；授权状态是名称旁标签，修改说明与操作展开入口同一行。选中档位和计数用放行/问我/关三种颜色，PA 深色沿用 settings-success/#ddb37d/settings-danger，浅色使用 #2f8f62/#a8671c/#c4414b；桌面切换在行右侧，窄屏换行。PA “N 项 · M 条规则”的 M 指可设置的使用规则组数，不是 PA 行为偏好条数。请求中禁用对应切换，失败显示错误并恢复服务端值；验证深浅主题、窄屏和触屏，不用悬停才可见的操作，不为规则面板把重库静态拉入首屏。

## S4：PA 引导时序与规则来源

PA SQLite 的 rules 新增 nullable source；空值显示「我的规则」，连接器来源用完整规范名 `connector.builtin.feishu`，显示「飞书」。工具、tRPC、类型和规则页贯通 source，省略 update_rule.source 时保留原来源；注入的规则正文仍是普通规则，不因分组改变优先级。

新增按 `(owner, connector_name)` 保存的简单引导记录：首次检测记录、pending 标记、当前引导请求标识；不保存五题答案或问卷步骤。PA 原库按列存在检查升级，不清库。pending 的职责仅为是否还需引导，投递状态继续由 commands/ledger 拥有。

1. 在 PA 服务端归一化后的连接成功结果观察首次进入 connected（涵盖设备轮询/完成、普通连接、列表对账，不依赖前端按钮回调）。首次建立 pending 与可靠 instruction 命令在同一 SQLite 事务；重复轮询不重复入队。“重新设置”也走同一领域入口，已有 pending 则复用。断开保留偏好与 pending，暂不注入或发起引导，重连再继续。
2. PA 服务端通过 S1 SDK 读取 first-connection 小节；只向 main 的 solution 文件加入本次引导内容，合并到现有 AGENTS.md.j2，连同规则和 pending/内容摘要参与 configurationVersion。更新既有 BA 会话配置，不重建会话。不能塞进 user.content、改写原输入、让 main 开启连接器 lazy 工具或复制说明书。
3. solution 同步成功后再交付已持久的后台 instruction，内容仅表示“有待处理的连接后设置”，具体方法来自 solution。复用 engine 的后台输入让路、prepareSend/requestId、receipt 与恢复；冻结请求重试沿用原身份/内容，不临时重新拼装配置。用户忙时等既有安全发送点，配置或说明读取失败保留 pending，显示可重试错误，不在重试中新增命令。
4. main 先用 send_user_message 询问“有哪些重要的人或群”（可跳过），随后用原生提问卡一次给出四道选择题：被 @ 时怎么处理、回复语气、回复里是否加表情、收到消息是否先回表情，每题标推荐答案。自由问题与卡片允许分开发送，不修改 QuestionBridge，不按引导身份做特殊渲染。用户可直接填写、跳过自由题或说“都用推荐设置”；不改平台四题上限或问题协议。
5. 助手整理结果并请用户确认，再用 list_rules/add_rule/update_rule/delete_rule 保存同一 source 的普通规则；重新设置先查同源条目并改写/合并，不叠加。选先回表情时，PA main 的应用工具通过 S2 SDK 将固定表情组设为 allow，不把通用连接器业务执行能力交给 main。
6. 提供轻量的 main 应用工具结束引导（可同时提交表情组选择）：经 SDK 写规则设置成功后清除 pending，推进 solution 修订；完成结果通过 send_user_message 持久发布。它不决定答案、不代替用户确认，不增加问卷状态机。规则已写而 BA 设置失败时不回滚用户规则，不报完成、不清标记，重试复用既有工具幂等回执与同源规则。不能在 sent、卡片展示、用户关闭页面或一次执行终止时清 pending。
7. 中断/切换话题不阻塞新输入；pending 保留，下一次打开主会话可再次提醒一次，复用未结请求，按现有 ledger 恢复，不做定时强迫问答。连接已断开时撤下引导小节；历史卡片与已保存规则仍可见。

触达 #4132 **全部 I1–I5**：I1 是引导和回答的可靠消费；I2 是等待问题时的插话/继续；I3 是 main 应用工具、SDK 配置更新、问题和 send_user_message 持久发布；I4 是实时、历史、恢复的一致终态；I5 是 owner/source、command/request、execution、question/toolCallId 的正确归属。虽然没有新增附件格式，I3/I5 仍不能标为不涉及。

## 覆盖入口与验收证据计划

依据 coverage-scan 枚举；下表是待执行计划，不是已通过证据。本 worktree 没有 workspace 运行库/会话 JSONL，已采样包声明、SDK 目录类型、Go 测试中的 SW operations 形态；真实目录 category/effect 和运行输入需第二阶段补采样，不能将 fixture 当作生产证据。

| 入口/消费方 | 必须覆盖的路径和可观察结果 |
| --- | --- |
| BA 网页 | 列表与直接打开详情；普通/飞书专用面板；SDK 带 token 的规则读写；刷新保留；接口失败回退；S1 简介/读取/断开撤销 |
| PA | 设置详情、聊天连接卡、设备/普通授权、重新设置、规则来源分组；主会话 solution 更新，任务会话读取全文；深浅主题、触屏、窄屏 |
| 扩展与嵌入宿主 | 扩展 sidepanel 和 blade-chat 消费共享 SDK/agent-react；本期不新增扩展设置页，但验证连接器任务、提问卡、结果显示、主题和构建无回归 |
| SDK | agent-client 类型/接口、agent-react 组件、生成 REST 类型检查；Python agent-kit 的公共 payload 对照；通用 ConnectorConnection 与 DeviceConnection 独立消费；不引入版本握手 |
| 工具执行 | lazy 搜索、按名直接派发、code_mode_run、继续/子运行；普通邮箱和托管飞书；全关空切片；本轮旧目录拒绝、下轮更新；ask 未授权仍走既有补授权 |
| 实时/历史/恢复 | REST 历史与 Socket.IO 实时：Context 注入/撤销、读取记录、原生问题回答和执行终态一致；压缩后正确重建当前目录；PA 重启恢复同一请求，无重复引导/同源规则 |
| 身份/失败 | 两用户隔离、连接失效、读取超限/越界、目录不可用、部分保存失败、关闭页面、引导中插话、停止后继续；不假造授权或成功 |
| 离线/跨机 | 无 SW：本地 GitHub/邮箱包说明资源与规则可用，托管入口按既有部署配置隐藏；BA 读取资源不依赖沙盒本地文件。真实 sandbox 跨机验证仍走已有公网服务地址链 |

每个实现 commit 前跑受影响 Go 编译/测试；S1 补包校验与 Context 投影测试；S2 补 PG 迁移及准入/缓存测试、GitHub/邮箱契约检查；S3 跑 SDK/Web/PA 类型与生产构建、真实浏览器主题/触屏操作；S4 跑 PA 持久存储/配置/可靠投递针对性测试和真实主链路。修改 Python 时检查同步 IO/event loop，schema 声明不增加运行热路径。

S4 承担 PR-A 整体验收 A1–A4 与本地离线部分 A6：真实可靠存储 → runner → 原生四题卡/自由问题 → 用户确认 → 同源规则与表情 allow → PA 持久时间线；重新引导不增条数；等待期间下一条用户输入确实消费；刷新/重启后结果一致。保留 request/execution/question 身份与操作记录。HTTP 200、入队、sent、idle 或两端 mock 不算端到端证据。按最新 C4 验 A2，不再要求本轮旧搜索目录立即消失。

## 已确认的产品语义（2026-11-04）

1. 上线前已连接的用户只登记已见，不自动引导；只有新连接成功或用户点“重新设置”才发起。列表首次观察到已有 connected 不能当作新连接，连接操作须有实际状态转换证据。
2. 重新设置将“先回表情”从是改为否时，将该组恢复默认 ask，并在确认摘要中明示；跳过或未选不修改现有设置。
3. 自由问题由 send_user_message 单独发布，再出四题卡；不修改 QuestionBridge 或增加引导专用渲染。

设计确认后追加本 docs commit，接着按 S1 → S2 → S3 → S4 实施，各项验证并提交后填证据和报告。


## S4 实现与本轮验收边界

引导小节仅在内存中按 pending id/连接观察修订复用；重启后经 SDK 重读。PA 的列表、详情、设备授权及聊天连接卡归一化结果共用连接观察入口；首次观察旧连接只登记。待引导输入不参与后台批量合并，以保留自己的持久请求身份；读取作为独立异步准备，未就绪时只跳过引导，不阻塞普通输入、回答或它们的配置同步；内容就绪后唤醒既有引擎，应用含引导的配置再投递。读取带 1500ms 超时及 AbortSignal，超时保留标记，按 owner + pending_id + revision 记录下次重试时间，失败从 30 秒起翻倍、最多 10 分钟；身份或连接观察修订变化、用户更新认证或显式重试配置/重新设置时可立即重试。成功后清除退避；关闭时取消在途读取。错误保留在规则页供重试。已有在途引导复用，显式“重新设置”遇到已完成/中断的执行才新建可靠输入；普通轮询不会重发。

按用户 2026-11-04 的部署安排，本轮只完成代码、真实 SQLite 迁移/持久化和 SDK 边界测试、生产构建；A1–A4 与 #4132 I1–I5 的真实端到端验收待用户推送、构建 BA/runner/PA 镜像并部署 78 后单独执行。指定环境是 kvm01 / 192.168.130.78 / zxz，使用环境已有测试飞书连接。本轮不登录或改动该环境，局部 fake SDK 证据不计作真实主链路通过。

### 2026-11-05 C3 确认回路补充方案（用户已确认，提示约定已实现）

beta.16真实验收显示：worker收到正确的【先问用户】描述仍直接执行。核对部署配置后确认，PA worker禁用builtin:AskUserQuestion；send_user_message只发布消息，普通回复进入main；schedule_wait没有接上用户确认后自动恢复worker的回路。已有submit_result→requester main→append_task可承接确认，无需增加平台拦截或状态机。

建议：已知需要确认且操作范围清楚时，main先向用户确认，委派带用户原话和明确同意的对象/动作/范围；委派本身不等于同意。main目前list_connectors不含规则组或工具描述，不能在尚未查到具体工具时假定已问全：worker先查当前工具定义，遇【先问用户】且授权范围未覆盖时不调用，submit_result写明待确认操作及范围、已完成与尚未执行部分，结束本轮。main收到回执后用现有原生问题或普通用户消息询问；用户同意后append_task原task，带明确确认范围继续。未回复/拒绝不执行；不创建用户回复订阅、轮询等待或新状态字段，不让worker和main各发一遍同一确认。

需要修改的仅是main/worker职责提示及必要的委派工具说明，继续使用现有可靠输入/结果/原task追加链路，不改禁用工具列表、QuestionBridge、数据库或确认协议。用户确认后已按上述提示约定实现；部署后仍需在真实PA验证“worker回传未执行→main询问→同意后原task继续”的request/execution/question归属、插话与历史恢复；当前C3不判通过。GitHub说明书“先说明修改”的歧义可先独立改为“说明本次操作，包含只读”，该措辞更新不能替代回路修复。


实现沿用现有 submit_result 的 result/err_msg 形态：err_msg 以“待确认”开头，result 明确“要做什么、对谁、范围多大、尚未执行”及已有准备；不增加返回类型或解析分支。主会话提示显式识别该标记，询问用户并在确认后append_task原task。由于现有账本将非空err_msg记为未成功，本轮不会被显示为业务成功完成；主会话须把该回执解释成等待用户决定，不宣称操作已完成或仅因内部状态向用户报业务失败。主会话无法事先知道工具规则时，仍可先委派查定义；已有明确确认不重复询问。邮件Skill和工具描述同步交接职责，避免继续要求worker自行问用户。
