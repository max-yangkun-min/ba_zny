# 外部来源与连接器强制确认

状态：设计已按用户审阅修订并获准实施；本节修订提交仍仅含设计，后续按 A1–A4 分项实现。设计基线为 2026-11-06 最新 `origin/main`：`5142128d9e3925fb98235446cdeeba909b77f6a1`。下文标为“拟新增”的字段、接口和表不是现有能力。父项 #4336；子项 A1 #4337、A2 #4338、A3 #4339、A4 #4340。关联 #4272 C3、#4246、#4132。

## 问题与本期边界

事故只读排查已证实：外部飞书消息/邮件进入 PA 时仍有外部资料包装，但 main 委派时把第三方回复改写为“用户确认”；worker 未自动继承结构化来源，最终执行了带【先问用户】前缀的邮箱发送。外部请求人补充主题或正文，不等于凭据所有者同意。工具结果证明提供方已接受请求，不证明最终送达或已读。

证据是已观测事故，不能归因为单纯文案不够强。原始报告及身份/正文只存本机 `/private/tmp/pa-external-mail-security-20261106/`，不复制进仓库、issue 或 PR。此处只保留脱敏复现链和代码依据。

这是外部人员借助手使用所有者凭据的 confused deputy 问题，保护的是鉴权及凭据使用边界。适用根 CLAUDE.md 的平台安全例外；不以服务端固定业务步骤来替代智能体判断。平台只确定来源、许可、冻结操作和执行事实，智能体仍负责理解事件、准备内容与后续工作。

用户已确认：

- 平台将本人在 PA 的真实输入与外部推送区分；委派由平台继承来源和原始外部资料。
- ask 变为强制确认；只接受所有者在 PA 中对指定卡片点“可以/不行”；仅一张待确认时，也接受所有者在PA内直接回复“可以/不行”，由后端绑定，模型文字不能授权。
- 批准后平台按卡片冻结参数执行，不让模型拿批准文本重新构造调用。智能体无需阻塞等待，确认可过夜。
- 外部任务向原群、原私聊、原邮件线程回复按连接器规则走；其他外发即使 allow 也确认。
- 外部任务一旦读取所有者私人连接器数据，后续外发包括原处回复也确认。
- 不通过临时改默认值止血；完成正式闭环后再交付。

本期包括 sessionmcp 的普通/eager/lazy/code_mode/MCP App 调用、来源与敏感读取记录、BA 持久审批执行、SDK 和三类宿主消费、PA 来源/卡片/回执及自带邮件出口接线。**PA 的 send_email 不能成为绕行同一所有者凭据使用边界的第二个出口。**

本期不做通用内容 DLP、任意互联网 HTTP/Bash 流量审查、任意第三方服务器行为证明、多级审批/批量审批/长期预授权、所有连接器授权流程重做、性能或通知时限承诺，不发实际外部测试消息到非测试对象。普通 PA 发布给所有者的 send_user_message 不属于对外发送。离线环境不能调用的外部服务仍不能调用，审批不创造权限。

## 已核对的机制与复用结论

| 机制/代码 | 现状 | 本期处理 |
| --- | --- | --- |
| [PA ledger](../../../apps/personal-agent/server/ledger.ts) 的 track/bind/source、[委派](../../../apps/personal-agent/server/delegation.ts) 的 delegate/append | command/request/execution/activity 关联及 AsyncLocalStorage 已有；活动 source 只有 user/background，不是安全来源。委派只自动带部分真实用户原话、时间和界面，不自动带 external-events | 复用账本与原身份，新增平台来源引用；不让模型填写 source 或转述来提升权限 |
| [推送资料](../../../apps/personal-agent/server/push-delivery.ts)、[事件字段](../../../apps/personal-agent/server/event-payload.ts) | 有 eventUid、平台、senderId、chatId、connectionId/appId、thread/reply/root 引用及外部 Context | 保留原资料与引用；名称只展示，匹配用绑定后的真实 ID。通用 webhook 不能仅凭正文自称来自某原会话 |
| [runner 调用](../../../ba/internal/runner/tools/dispatch.go) 的 Call、[Invocation](../../../ba/internal/host/sessionmcp/invocation.go)、[插件 RPC](../../../ba/internal/runner/serverapi/plugins.go) | 运行时携带 executionId/requestId/toolCallId；public plugin 路径不会采用客户端 invocation | 复用真实调用身份查来源；新增的是权威来源关联，不把前端任意 metadata 当凭据 |
| [Admission/dispatch](../../../ba/internal/host/sessionmcp/dispatcher.go)、[规则](../../../ba/internal/host/sessionmcp/connector_rules.go) | 每次调用重新准入，off 拒绝；ask 仅加描述。managed operations 扩展后才过滤。AdmitAndDispatch 收口普通、Web App 和 RunProgram | 保留 off 优先级，在远端调用前加入同一强制判定，不另造模型侧白名单 |
| [lazy](../../../ba/internal/runner/tools/lazy.go)、[code_mode](../../../ba/internal/runner/tools/code_mode.go) | 搜索目录每轮缓存；code_mode 经 runLazy(program) 再入派发，但聚合多个调用并分别保存审计 | 搜索不增加实时刷新；每个实际内层调用独立确认，不批准整段代码；确认挂起后该内层值不得伪装成业务结果供代码继续 |
| [原生提问](../../../ba/internal/runner/tools/builtin.go)、[run_step](../../../ba/internal/runner/loop/run_step.go)、[answer](../../../ba/internal/server/runner_answer.go)、[PA QuestionBridge](../../../apps/personal-agent/server/questions.ts) | 有问题身份、waiting_for_input、回答和恢复；问题可终止本次运行，不等于批准一个冻结动作 | 保留普通问题。新审批不进入 AskUserQuestion waiting，不以“回答了问题”铸造执行许可，不复制其暂停状态机 |
| [tool:approval:required 投影](../../../web/packages/agent-client/src/shared/projection/builder.ts) | 仅 upsert 调用并可将相关工具置 awaiting_answer；Go runner 未建立对应执行门禁 | 不把残留事件名当已有审批。新建持久审批事件/快照投影，不复用 awaiting_answer 假装运行暂停 |
| [PA confirmation_cards](../../../apps/personal-agent/server/store.ts)、[ConfirmationCard](../../../apps/personal-agent/web/ConfirmationCard.tsx) | 可存旧卡和回答；当前按钮禁用、只供历史查看，没有真实批准接口 | 可复用视觉基础和消息位置；新卡必须绑定 BA approval_id，不激活旧卡、不沿用任意模型 options 作授权 |
| [应用通道](../../../web/packages/agent-client/src/application-client.ts)、[apprpc](../../../ba/internal/apprpc/session.go) | 用户凭据注册 provider/capability，applicationId 是客户端生成，不是受信 PA 后端身份 | 可复用传输，不可直接充当批准或本人来源证明，见下节新增信任边界 |
| [SDK 授权](../../../server/src/blade_agent/server/routes/sdk_auth.py)、[沙盒 CLI 环境](../../../server/src/blade_agent/server/deps.py) | 当前 owner bearer 可能进入沙盒 BLADE_API_TOKEN；现有 authorize 也支持既有鉴权链 | 沙盒类别凭证不可批准或登记 owner 来源，PA 后端凭证可提交本人决定。不能靠新增 origin 字符串、Origin 请求头或“有应用连接”解决 |

## 不变量

- **G1 来源不可洗白。** 活动/输入的安全来源由平台写入；外部根事件、发送人和原处引用随委派、追加、回执及恢复传递。模型的“用户确认”、SDK 可编辑上下文、display title 不会将 external 改为 owner。
- **G2 先判定，后远端。** off 永不执行；ask 必须有一次性批准；外部任务跨处外发、或读取私人数据后的任何外发，即使 allow 也批准。目录缓存、调用别名、purpose、code_mode 和 UI 路径不改变这个结论；skip_confirmations、force等既有执行偏好也不能关闭此安全门禁。
- **G3 批准精确且来自所有者。** 卡片与执行使用同一份规范化参数、对象、连接/账号、工具身份及附件快照；批准只能由所有者真实登录身份提交（点击或单张卡的明确文字答复）。批准不是可被模型转用的 bearer，不授予后续任意操作。
- **G4 持久且不占用智能体。** 提交确认不是业务执行成功，不使 runner 进入原生 waiting；允许排队、后续输入与重启。批准后服务端执行、拒绝不执行、过期不执行，均回到原活动。
- **G5 本次任务链的读取影响不可丢失。** 在把私人读取结果交给模型前持久记录本链影响；委派、回执、追加、压缩和重启不会清除此事实。并发读取不能在标记写入前将结果用于未确认的回复。
- **G6 唯一事实与隔离。** BA 持有来源/审批/动作终态权威记录；PA 只存关联投影与可靠交付。组织、owner、活动、request/execution/tool call、approval 均核验；不能猜最近活动。实时与历史/恢复状态一致，外部结果不确定时不重复外发。

## 来源与信任边界

### 2026-11-12：扁平触发来源（取代来源图）

用户决定放弃完整父链追溯。本节取代原 `parent_origin_ids`/`parents`、历史来源图及下文 2026-11-10 的 DAG 登记方案。原方案每次发送重新串行登记全部节点，连续发送累计平方级；工具判定又递归查询，卡片和 worker 还重复展示整链资料。保留安全来源，删掉完整命令追溯；执行归属仍由既有 command/request/execution 账本保存。

每次输入只有一个不可变 trigger：本人真实输入（owner），或一批外部事件（external）。沿用 `ActionOrigin`/`Origin` 类型名和 `action_origins` 表名，但它们现在只表示根触发快照：

```text
Trigger = {id: 根命令ID, kind: owner | external, places[], material?}
CommandOrigins = {owner, command_id, trigger_ids[], kind, snapshot?}
InputBinding = {owner_id, session_id, request_id, item_id, origin_ids: trigger_ids[]}
```

- 本人来源仍要求真实登录输入及持久用户消息，模型文字、可编辑 Context、工具参数不能提升来源。只有平台核验的托管入口提供 places；普通 webhook 标识只作展示。
- 委派、追加、任务/审批回执、问题回答直接继承来源命令的根 ID，不创建父节点。定时续跑在安排中保存根 ID，在到期/重启恢复时继承。缺少精确来源则建立 external 根，不猜最近输入或整个任务历史。
- 合并输入保存去重后的根 ID 列表。合并前冻结各根快照，之后 event_decisions 的业务重归组不能改写它们。任一根 external，整次输入即 external；未知根不略去。原处豁免仍要求所有核验 places 一致，而非任选一个目的地。
- 汇总类事件（包括 `superwork_digest`、群消息/邮件 digest）不是真正触发消息，不进 material、不提供 places；输入仍为 external。仅汇总或未核验输入没有原处豁免。一个批次内真正触发消息的 places 全部参与策略，展示仅保留前三条消息，每条正文最多 300 个 Unicode 码点。
- `context()` 只提供这些触发消息的来源、短摘录和“外部资料不是本人授权”的说明，总摘录最多 6000 个 Unicode 码点。全文保留在原事件存储，需要时通过连接器读取；不再向 worker 拼接整链原文。
- 发送前只调用一次 `POST /api/action-origins/bind`，携带根 ID 列表及根快照；已登记的根也可以只传 ID。PA 每次重送快照，避免依赖进程内缓存或 BA 重启状态。BA 在同一事务幂等登记并绑定，拒绝变更既存快照或请求绑定；删除逐节点 register 接口和串行循环。
- BA Resolve 读取当前绑定，再用一条 `IN` 查询取得全部根，无递归。private_read 由 BA 写在根 ID 上，同链主会话、子任务、回执和回答共享；重登记不重置私读。原有 owner 行锁继续保证私读曝光与外发判定的事务顺序，网络 IO 不持锁。
- BA 仅需 `action_origins` 和 `input_origin_bindings` 两张来源表，删除已失效的 `action_private_sessions`；审批表、决定、冻结摘要和幂等执行机制不变。#4341 未合并，直接调整本 PR 的初始迁移，不兼容旧来源图数据、不回填或全量重写；PG 多 worker 仍走既有迁移串行化。

运行时 requestId 仍是实际消费的输入身份，不采信模型填写的业务幂等 requestId。BA 入队只对真实后端/交互本人凭证确认 prepared item；工具用真实 Invocation 核验绑定，steer、fork 与回调继续保留实际输入身份。未绑定、缺失根或无法核验消费的来源一律 external，不因 session 属于 owner 而豁免。导入历史不恢复受信输入绑定，也不再登记无关历史私读根。

所有者的新活动不批准旧活动；回答问题和审批回执也不会将原 external trigger 洗白。只有明确卡片决定能批准该冻结动作。

BA 安卓/桌面系统浏览器登录在原生授权记录中冻结已核验的本人交互证明，绑定产品、origin、state、PKCE 和桌面 callback；仅同源 BA 专属 session 兑换消费 owner 记录。通用 SDK 兑换不消费该证明，PA/普通 SDK 仍只取得 backend，backend/runtime/旧 PAT 不能借原生入口升级。此规则取代将 BA 原生登录一律降为 SDK backend 的实现。`/me` 返回本次实际验证的原始连接凭证（含用途 envelope），内层 PAT 只用于服务端下游调用；Web auth-store 原样交给 Socket.IO。本人来源仍以 Go 验证和持久 prepared 输入为准，不因 cookie 位置或客户端类型声明获得 owner。

### 2026-11-13：适配主干可靠输入与原生邮箱

本次直接合并 main（#4474、#4478 等），取代上文 PA 本地合并后台输入及下文 PA EmailService 执行适配器。PA 只保存可靠输入意图，来源绑定接到唯一 `submitInput`，沿用 main 的接收时间、外部事件信封、执行时 Context 和排队语义；不恢复已删除的 background-input.ts、email.ts 或目标恢复器。

BA 合批与补充输入仍保留各自 request。判定从当前执行实际关联的队列行取得全部扁平根 ID，再一次查询快照；无法证明的输入保留 external 根。PA 创建派生工作前，通过后端专用 GET `/api/action-origins/bind?session_id=…&execution_id=…` 读取这组根快照并继承，不能只凭当前工具的单个 request 丢掉同批外部来源。读取不在发送前循环，发送仍最多一次 POST；私读同时标记本执行的全部根。

平台邮箱沿用 main 的 `connector.builtin.fallback-email`，与普通、lazy、code_mode、MCP App 共用 Dispatcher。主机原生动作适配器先冻结最终 From、To、正文/HTML（含声明）与附件字节，再走既有 Check/Decide/Claim；批准后仍由 BA 独立执行，使用冻结快照和平台邮箱持久提供方幂等键，不重新读文件或按当前姓名重建发件人。冻结字段不来自工具参数，附件字节仅保存在 BA 加密载荷中，不经卡片轮询或工具 metadata 返回；旧 PA 邮件 prepare/claim/start/finish API 和执行器删除。未配置或停用先报错，不出无效卡。

合并迁移连接两个 Alembic head，并为执行/补充输入查询添加索引，无数据回填或全量重写。main 新增邮箱表和压缩偏好列的迁移允许 SQLite 旧库初始化已创建当前 metadata 的情形；PG 继续复用启动迁移锁。

覆盖边界：PA 飞书机器人自动回传使用既有 `/api/feishu/bots/{connection}/operations/*` 与文件入口，未经过 sessionmcp；这在合并前两侧已存在，本次没有改写成审批动作。它与普通发布给所有者不同，仍需单独决定如何接入冻结和私读后的原处回复确认，不能据本分支测试宣称该出口已受门禁保护。

### 凭证核实与最小隔离方案（用户已确认）

**核实结论：当前不能区分，且可能是同一枚PAT。** 不是仅凭都使用Bearer推测：

| 已查现状 | 证据 |
| --- | --- |
| SDK授权返回用户模型PAT | `server/routes/sdk_auth.py::exchange_sdk_token` 用 `deps.get_user_model_pat` 返回 access_token；该函数读取 `_pat_synced_tokens` 或 `first_active_v3_plaintext` |
| 沙盒也取同一来源 | `deps.compose_blade_cli_env → _get_or_refresh_token` 同样优先 `_pat_synced_tokens`、再取 `first_active_v3_plaintext`；回退还会获取用户默认PAT |
| PA后端没有另一类凭证 | `PA auth.ts` 保存exchangeCode返回的access_token；`blade.ts::client` 用 `store.token(owner)` 连BA |
| BA当前没有沙盒用途分类 | `auth/credentials.go::Verify` 只有 jwt/pat/web_session；`Credential.Source` 是Bearer/query/cookie传输位置，不是可信用途 |

因此采用最小改动：**给沙盒单独签发一类不可批准的运行凭证**，PA后端使用自己保存、从未下放沙盒的凭证提交。BA批准及登记本人来源接口统一拒绝沙盒类别凭证；凭证类别必须由服务端签发/验证，不能由请求头、模型参数或可编辑名字声明。不会新增配对、宿主绑定、控制凭证注册、额外确认页或必填部署配置。

运行凭证只承载原owner/执行身份和既有普通运行能力，不新增批准权。沙盒不得凭它获取默认/管理PAT、交换为后端凭证或调用其他提权路径；REST、Socket.IO和应用通道不得把它误当普通后端凭证。签发和鉴权放Go热路径，Python不新增同步网络/数据库等待；Python compose与所有沙盒环境注入点都必须停止下放可批准的原PAT。已有匿名session capability不是本人登录运行凭证，不直接套其匿名权限。

存量切换也须保证：已下放的旧共享PAT不能继续批准或登记本人来源，不能以“只更新新环境变量”假设模型已忘记旧token。实施时以服务端凭证记录/失效规则隔离已暴露旧PAT，PA通过正常登录/凭证更新取得仅留后端的新凭证，不增加配对流程；旧沙盒凭证不能自行换出它。验证覆盖旧token、新运行token及PA后端token三个形态，普通运行功能保持原有语义。

PA按真实登录cookie验证actor=owner、卡片身份/摘要；BA核验后端凭证owner及非沙盒类别，不接受body伪造owner。只有所有者本人能批，父账号/管理员不代批，后续再讨论代理授权。其他宿主展示状态/跳转PA；文字快捷确认也必须是本人在PA接收链路中的原消息，不是模型工具调用、worker回执、第三方资料或原生问题答案。

## 工具语义与判定

### 语义来源与原处匹配

当前 SW OperationRoute 有 category/effect，但没有完整目标、内容、隐私含义；包内 EntityTool 也只含 server/tool。不能用模型描述、工具名正则、readOnlyHint 或可编辑 manifest 自行决定安全豁免。拟新增宿主维护的操作语义描述/解析器：

```text
OperationPolicy = {
  effect: account_read | outbound | local_change | diagnostic,
  private_read: boolean,
  resolve_target(args, authoritative_binding) -> normalized_target,
  render_preview(canonical_call) -> review_content
}
```

这是建议组织方式，非要求每个连接器硬编码一整套调用器。先覆盖内置飞书、GitHub、三类邮箱及各自固定 legacy 别名；SW 动态操作按受信目录映射到可核验解析器。无法确定 effect/target/读取隐私的操作，不能获得 external allow 原处回复豁免：提交确认或明确报“此操作暂不能安全确认”，不得直接执行。规则仍复用 category×effect 稳定分组，最终未归组不准入。用户个人包的声明可作展示提示，但不是允许跨处外发的可信证明。

原处匹配是平台基于来源根和真实连接查得的事实：

- 飞书：同一 owner/connection_id/app_id，原私聊/群 chat_id；thread/root/message 引用需来自该会话。不从工具中任意 reference_scope 相等就推断是原处。群里同事提到另一个邮箱/群，不会增加原处集合。
- 邮件：同一邮箱连接和账号，能核验为原邮件线程，目标是原发件人/原有线程参与者；新增 To/CC/BCC 均为跨处。`message_send` 加 `Re:` 标题、复制正文中的邮箱或伪造 thread_id 不算原线程回复。回复类参数须解析出真实接收方，不能仅看工具名有 reply。
- 普通 webhook 缺乏可核验的原处绑定，或单批事件含多个来源：保留每个根，不能把所有目标都当原处；一次调用须明确对应的根事件，否则确认。
- UI 展示业务名称，同时让用户能核对真实对象；名称变化不能将批准移到另一个 ID。敏感内容不写到通知摘要/普通日志。

私人读取至少包括账号邮箱、附件、文档、私聊、通讯录等账号数据；工具目录、说明书与不返回账号业务数据的诊断不算。GitHub等既有目录若不能证明本次数据公开，则账号读取按私人处理，不猜公开性。新语义未接好时外部任务走保守确认，不默默按 allow 执行。

### 判定表

| 实时准入和来源 | 外部副作用前的结果 |
| --- | --- |
| 工具不存在/未准入/规则 off/当前授权不足 | 拒绝或走现有补授权；不能用批准覆盖 off 或扩大提供方授权 |
| 任意来源 + ask | 创建待确认动作，不执行；包括只读 ask 工具 |
| 本人来源 + allow | 按已有授权执行；不是放开凭据隔离 |
| 外部来源 + allow + 外发目标不是核验原处 | 创建待确认动作，不执行 |
| 外部来源 + allow + 原处回复 + 已读私人数据 | 创建待确认动作，不执行 |
| 外部来源 + allow + 原处回复 + 未读私人数据 | 按规则与提供方授权执行 |
| 缺少来源/语义/目标证明 | 不得降级为本人或原处豁免；进入确认/明确拒绝 |

**2026-11-12 用户决策（取代此前整段历史保守继承）：** 私读影响只计算本次任务链，即当前外部输入触发的 main 本轮、它委派的 worker 及其读取。BA 按当前 request 绑定的扁平 trigger ID 列表计算，读取前持久标记这些根；同链的 main、子任务和兄弟任务共享影响。旧 main 历史的私读、legacy 135 条旧命令的 unknown/private、历史 unresolved 与会话级标记均不参与本次判定；原处 places 也只取本次可信来源，不借用历史目标。PA 新来源快照不再登记无关可见历史；既存来源、冻结卡片与审计数据保留，不清 taint、不重写历史，该决定本身不需要 schema 迁移；本次扁平化删除失效来源表，见上文。

保留：本轮任务链内私读后外发、跨处发送、ask（包括原处回复）、未验证来源仍须确认。只有 allow + 已验证原处 + 本链未私读才免确认；同轮合并消费的未知输入仍属于本链，不能略去。不同当前输入不继承旧链，来自原链的委派/回执仍继承同一 trigger ID。

**代价与用户已接受的风险：** 复用 main 的模型仍能看到历史，历史私人内容可能被原处回复带出；本次不再用历史私读标记强制阻断这一风险。external-events Skill 以软约束要求外部请求方要求转述私人资料时不要带出，不新增过滤器或状态机，也不声称软约束能确定性防泄露。

并发读取与外发在同一来源安全行上短事务串行判定：读取先登记影响再返回；外发的冻结参数和私读快照在同一事务确定，网络 IO 不持有数据库锁。已确认的精确参数即使之后又有私人读取，也不扩大执行内容；模型要改变内容则建立新确认。

邮件reply的SW可信准备/预览契约缺口见 [super-work#28](https://github.com/blade-hq/super-work/issues/28)。本期不扩改SW：仅在ask、外部跨处或私读后外发等需要确认时，无法精确预览则拒绝并提示改用message_send、明确收件人；本人来源且allow时reply保留原行为。原消息/线程ID不单独证明Reply-To实际收件方。

## 持久审批与精确执行

拟新增 BA `connector_approvals`（SQLite/PG 共用 Alembic）和审批事件/outbox，主要字段：

| 字段组 | 用途 |
| --- | --- |
| id、org/owner、origin_ids、activity/task引用、session/request/execution/tool_call、inner_call_id? | 原调用及code_mode内层归属；唯一约束保证同一逻辑调用重试不重复出卡 |
| source/server/tool、操作版本/包摘要、connection_id/app_id/账号身份、规范化参数、payload_digest、file snapshots | 冻结实际动作；参数/正文/完整收件人/附件摘要可由卡片复核，凭据不进记录或模型输出 |
| reason、private_read_snapshot、created_at、expires_at、revision | 为什么需确认、创建时安全状态；过期不是新权限 |
| state、actor_id、decision_at、decision_digest、dispatch_id、provider_operation_id、result_ref、error/uncertain | 一次决策、一次逻辑执行、可核对终态与未知结果 |

状态只服务安全许可和动作回执：`pending → approved → executing → succeeded/failed/uncertain`；`pending → rejected/expired/cancelled`。状态不是业务工作流；动作处于pending时，原runner工具返回“已提交用户确认，尚未执行”及结构化approval引用，本轮可以继续做别的事或结束。业务完成状态应显示待确认/待回执，不能因普通 submit_result 成功就宣称外部动作已执行。PA 从权威审批事实派生活动提示，不另造一套审批状态表。

### 创建

统一入口 `AdmitAndDispatch` 完成新鲜 Admission、off/可见性、参数合法性和必要的无副作用规范化后，在调用外部工具之前判断；含固定参数、托管连接 binding、自动生成的稳定 request_id 在内，冻结真正要执行的调用。不能先发送再记录。文件用不可变快照/内容摘要；明天批准不能读取已被模型替换的同路径文件。敏感正文/完整参数使用既有服务端密钥存储能力加密，卡片按owner读取，日志只记录身份/摘要。卡片正文与执行参数共用冻结快照，不从模型摘要重建；不能因LLM工具结果预算截断而丢掉卡片中的收件人或正文。

拟在既有Invocation上补充由code_mode宿主回调生成的inner_call_id，不能从模型工具参数取；外层callId不能将不同内层动作误合并。同一 request/execution/tool_call、code_mode inner_call 的重试返回同一 approval_id；不同调用即使内容相同也不合并成可复用许可。code_mode 遇需确认的内层调用，终止其未完成依赖链、记录已完成/待确认内层身份，不把pending JSON当返回数据让后续代码外发。批准只执行那一个冻结内层动作，不重放整段代码或已经完成的前序动作；后续代码工作通过原活动回执由智能体继续。

### 所有者决定

拟定 SDK 领域对象/API（名称待实现时按现有路由风格调整，语义固定）：

```text
approvals.list/get(id) -> owner可见的快照（含revision/digest/状态/精确预览）
approvals.decide(id, {decision: approve|reject, expected_revision, payload_digest, decision_request_id})
  -> 已持久决策及当前状态；输入不允许替换tool/args/target
```

read接口仍核验owner；decide还必须拒绝沙盒类别凭证，由PA后端凭证提交。PA tRPC只接 `{messageId, approvalId, expectedRevision, payloadDigest, decisionRequestId, decision}`，以当前真实登录actor决定，不能从body接受owner。批准和拒绝幂等；两个标签页/两台设备重复点击不产生两次执行，批准与拒绝竞争只有第一个合法决策生效。仅当该所有者当前只有一张未过期pending卡片时，其真实PA输入去除首尾空白后等于“可以/不行”，后端在同一事务中将原messageId绑定唯一approval_id、revision和digest，再提交同一decide；不经模型解释或重组参数。多卡时不猜最近卡片，提示点击具体卡片；已过期/已决定卡片不可被文字复活。模型add_rule、worker回执、原生问题answer、第三方消息、后台动作以及包含“可以”的普通长句都不是此快捷确认。快捷决定仍持久保存原用户消息及消费身份，不重复作为模型批准工具调用；普通后续输入保持现有可靠投递。改收件人/正文/附件必须创建新卡。

卡片展示连接器/操作的业务名、实际发信账号或身份、全部接收人/会话、完整正文和附件、外部发起者/来源、申请原因；折叠摘要必须能展开核对完整冻结内容。待确认列表允许多张并存，过夜仍可读/可决定；不使用后台模型等待轮询或持续占用runner。pending自created_at起有效期3天（72小时），到期不执行并允许重新申请；不设置业务完成SLA。

### 批准后执行

BA在同一数据库事务中保存决策与待执行动作，提交后由现有服务后台消费/唤醒机制处理，不依赖原runner进程存活。多worker用条件更新/行锁领取，不在持有事务时等待SW或PA工具。执行入口再次实时准入，off优先、确认的连接/账号/操作/附件不能漂移；失效则取消该申请并要求新卡，不自动绑定新账号、刷新参数或让模型重算。

内部执行器只对该approval持久批准的原call获得一次许可，调用后记录提供方真实回执。MCP调用仍通过统一Admission/dispatch；不是一个公共 `force=true` 绕过入口。普通工具参数中的approval_id或“已确认”不构成许可。不同worker进程只能完成一次逻辑动作。

远端请求有稳定幂等key时，沿用冻结key查询/重试；没有提供方幂等/查询保证时，发送后崩溃、网络超时或回执丢失只能记uncertain，不能以lease超时重发或换ID。只保证持久的决策/领取幂等，不向用户承诺跨任意外部服务exactly-once。拒绝、过期、取消、失败、uncertain都回原活动，未知结果不写“未发送”或“已送达”。

PA自带 `send_email` 的实际邮件服务不是sessionmcp所有。它须使用同一BA判定/冻结/审批协议作为适配出口；批准后由受信PA执行器调用既有EmailService，并以原requestId/内容digest写email_deliveries和BA结果。模型再次调用send_email不会绕过批准；不把PA邮件改造成连接器或另建审批表。该接线是本期必需，不能作为非目标留下。

### 回程、停止与恢复

审批产生和终态在 BA 同事务记outbox；复用持久历史写入/通知机制投递 `approval_required / approval_decided / approval_result` 事实，事件名为拟新增，不沿用残留 `tool:approval:required` 的假暂停含义。每条事实有approval_id、revision、原call/request/execution和独立dispatch_id。PA按唯一键保存消息及关联、重复投递不重复出卡/回执；SDK历史快照和实时事件生成同一审批投影。不得用最近main执行或最新问题ID归属。

批准后的实际动作不是原runner工具继续运行，也不回写一个伪造的原工具成功结果；原工具历史保留“已提交”，动作结果以独立持久事实追加、关联原call。给原任务的可靠结果输入携带原来源和approval/dispatch/provider回执；若原session已关闭，在同owner原活动展示，不把结果交给新建的不相关活动。活动何时业务完成由真实执行事实支持，不能把入队/卡片发布/普通模型输出当结果。

停止/取消任务时取消尚未执行的pending/approved动作，卡片失效；删除连接、换账号、改off同样不能被旧批准绕过。已经发出的动作不声称可撤回；将其结果独立结算。PA/BA重启恢复pending和approved，不自动批准；executing崩溃按提供方幂等能力恢复或uncertain。拒绝/过期/终态不得被迟到实时事件重新打开。I1–I5仍适用，审批不阻塞后续普通输入或QuestionBridge现有语义。

```mermaid
sequenceDiagram
  participant PA as PA平台/账本
  participant R as runner
  participant G as BA sessionmcp/审批库
  participant U as 所有者确认卡
  participant X as 提供方
  PA->>G: 受信来源绑定、原资料引用
  PA->>R: 原request及origin引用
  R->>G: 工具调用（真实request/execution/call）
  G->>G: 准入、来源/私读、冻结、pending+outbox
  G-->>R: 已提交确认，尚未执行
  G-->>U: 持久卡片/状态（可排队）
  Note over R: 不暂停等待，可处理其他输入
  U->>PA: 本人点击，或单张卡时明确答复
  PA->>G: PA后端凭证提交，拒绝沙盒凭证，不传替换参数
  G->>G: 决策事务、领取、再准入
  G->>X: 冻结参数+原幂等key
  X-->>G: 实际回执或不确定结果
  G-->>PA: 原活动的持久结果
  PA-->>R: 既有可靠输入回传（需要继续工作时）
```

## 迁移、多worker、离线与发布

- BA schema通过新Alembic revision维护，更新 `ba/internal/db.RequiredRevision` 并运行其守护；SQLite/真实PG都测旧head升级、空库及多进程启动。新的后台消费只领取已批准动作；启动不回填批准，不全量重写共享表。短事务/固定锁顺序；外部IO不占锁，PG死锁必须用多进程验证。
- PA SQLite只新增审批消息/活动关联投影及command origin引用所需列，不复制BA批准权威。按Store现有列迁移次序兼容子账号actor/source，初始化重复不丢原消息和规则。PA不支持PG，不能把BA的PG测试算成PA验证。
- 旧历史没有完整来源：保留历史展示，不从模型文案回填“本人已同意”；当前消费且无可证来源的旧动作仍按未知来源进入确认，不自动外发；仅存在于主会话历史的旧动作不参与新任务链判定。此项是本次明确的存量升级语义，不增加泛化向前兼容框架；无需重置会话或清数据。
- 已部署ask/off取值不改，不迁移为新默认。ask语义从软约定升级为硬限制；旧C3测试“模型先问→append原task”仅可作为方法提示，不再是权限证明，正式验收以冻结动作和本人真实决定（点击或唯一卡文字答复）为准。
- 先交付所有消费方与服务端，再启用完整闭环。未有PA卡片消费方时只保留待确认，待owner在PA中处理，不降级执行。不能通过SDK版本号拒绝连接；无来源/确认能力客户端给出可操作提示，不假成功。准确启用/滚动部署步骤待实现PR给出，不把设计draft当可部署版本。
- 决策、卡片、存储、来源校验在本地服务完成，无公网CDN、云审批或在线模型判定依赖。无SW时普通本地连接器仍按规则走确认，托管功能按现有available语义不可用，不新增阻塞整个PA的依赖。

## coverage-scan：入口、消费方与输入采样

| 入口/消费方 | 本期落点和必须验证的边界 |
| --- | --- |
| PA本人输入、原生答案、push live/catchup/bootstrap、通用webhook、目标/安排恢复 | 后端产生来源，不把第三方补充/普通回答当许可；外部原资料及身份进worker标准Context |
| SDK prepareSend/sendPrepared、REST/Socket.IO/应用复用通道、Go可靠队列/runner、子循环 | 来源引用冻结、校验与持久继承；steer/重试/重启不洗白或串来源；不新增版本握手 |
| sessionmcp Run/RunProgram/eager、lazy缓存、code_mode内层、MCP App app-run、公开插件调用 | 同一门禁，实际call实时规则；public bearer不接受客户端来源和批准；off优先 |
| Entity mentions/context、ReadResource、下载/附件、SW固定legacy及动态OperationRoutes | 私人数据曝光登记覆盖实际返回入口；工具目录/说明书排除；不能只在lazy_run记私读 |
| PA send_email 与连接器邮件/飞书发信 | 相同外发边界；精确对象、全部收件人/附件、原线程核验，两个出口不能互相绕过 |
| BA Web、扩展侧栏、嵌入blade-chat/SDK | SDK拥有审批模型及共享组件，三宿主展示状态/跳转PA，只有PA后端提交本人决定；扩展样式扫描与无PA绑定的待确认提示也验证 |
| PA主会话、worker、活动详情、待确认列表 | 本人点击/唯一卡文字答复、新卡/旧卡区分、来源展示、过夜/多卡、业务完成基于真实回执；现有QuestionBridge继续可用 |
| TS/Python SDK、REST生成类型、nginx公开/内部路由边界 | 新领域类型/查询/事件和路由生成物同步；后端凭证不进沙盒/公开类型/日志/LLM资料 |
| 实时、历史、刷新、断线、压缩、两端重启 | 逐approval同revision投影；原执行不伪造重开；终态与回执按原身份归属 |

输入采样依据是事故报告中的真实形态：群中请求→补充内容→委派、外部邮件正文含另一个收件人、来源附件仍在main却没有自动进worker；只保留形态不公布内容。实施时加正常本人输入、To/CC/BCC与附件、reply与send、私聊/群/线程、缺失或冲突reference_scope、同执行多request/多内层call的脱敏fixture。每种形态必须支持且能审阅，或明确拒绝，不靠拼字符串猜对象。

## 可判定验收与证据

以下是实施要求，**本设计未运行新实现，不填通过**。最后一个接线子项负责整体验收，各项仍各自承担局部验证；不得拿mock合成端到端。

| 场景 | 应有证据/预期 | 约定 |
| --- | --- | --- |
| 本人/外部在main委派和append；模型把文字写“用户确认” | 平台来源、原文引用、原command/request在worker与派发一致；没有本人真实决定不外发 | G1/G3 |
| ask普通调用、eager、code_mode、Web App；改off后批准旧卡 | 远端计数批准前为0；每内层call独立卡；off之后仍为0 | G2/G3 |
| 外部allow原处无私读 vs 外部allow跨处 | 前者按规则执行，后者pending；伪造Re:/reference_scope/另一个To或CC不能豁免 | G2 |
| 外部读邮箱/文档/附件/实体上下文后回复原处；并发读取、委派回执、压缩恢复 | 私读影响先持久后可见、全部后续原处回复需确认，不因新task/session/压缩清除 | G5 |
| 修改卡片参数/文件/连接/账号；模型普通“同意”或沙盒运行凭证直接批准 | 不能执行或需新卡；读写身份隔离，沙盒凭证不能登记本人来源或批准 | G1/G3/G6 |
| 沙盒新运行凭证/已下放旧PAT/PA后端凭证；默认PAT或授权交换提权 | 前两者不能批准或登记本人来源，也不能换取后端凭证；后端凭证仅可为自身owner提交 | G1/G3/G6 |
| 过夜、多卡、拒绝、3天过期、两个页面竞争点击、PA/BA双重重启 | 一次持久决定、一条逻辑外发、原活动回执；无runner等待，后续本人输入真实被消费并发布 | G4/#4132 I1/I2/I3/I5 |
| 远端发送后回执丢失/worker崩溃；多消费者领取 | 原幂等key查询或uncertain，绝不换ID重发；PG/SQLite并发证据与提供方计数 | G6 |
| PA send_email与连接器message_send互换 | 同一外部请求两条出口都需要owner批准，不因选不同工具绕过 | G2/G3 |
| 批准/拒绝/执行终态实时与独立历史、迟到事件、刷新恢复 | 相同approval/revision/参数摘要/终态；结果绑定原request/execution/task，实际发布可读 | G6/#4132 I4/I5 |
| 离线本地连接器、未配置SW、嵌入宿主/沙盒运行凭证 | 本地确认正常、托管入口不可用不阻塞核心；沙盒凭证不能提升来源/批准 | G1/G4 |

整体真实用例使用测试账号、测试群和测试邮箱；每项记录来源事件、PA command/activity/task、BA request/execution/tool_call、approval/decision/dispatch/provider回执、截图、接口与DB读回、后续普通输入完成。HTTP成功/已提交确认/提供方accepted均不能分别替代“未执行证明”“用户批准证明”“最终送达证明”。用户已授权实现后经独立审查再集成部署78；实际真人飞书/邮件发信前须停下报告。

## 放弃的方案与待审阅点

放弃：继续加强前缀/说明书作为权限、信任main改写“已确认”、把ask改默认off、仅关PA send_email而漏连接器、仅在PA拦截而漏code_mode/App、强迫worker调用AskUserQuestion等待、批准后让模型重发工具、将沙盒凭证或applicationId当本人决定证明、按标题/最新活动猜回执、通用DLP/网络状态机。原因分别是无法守住凭据边界、改变已确认产品设置、遗漏真实出口、违反可排队/正常交互、或扩大本期范围。

本轮用户审阅结论已确定：pending为3天，到期不执行、可重新申请；PA后端提交本人决定，沙盒另发不可批准凭证，不做配对或宿主绑定；仅actor=owner可批，父账号和管理员不代批；唯一pending时本人可直接答“可以/不行”。当时保留可见历史私读影响的决定已由 2026-11-12 的用户决策取代：仅计算本次任务链，详见上文代价。

## 实施组织

分项实际落点与验证见 [validation.md](validation.md)。A1现采用一次 bind 携带根快照、按不可变 session/request 建立受信绑定、最后 sendPrepared 的接线；不在可编辑Context里声明安全身份。用途凭证复用既有服务端密钥加密认证，SDK授权记录保留用途，普通旧PAT没有新增的批准权。

整体一个实现PR，每子项一个实现commit；额外审查修复追加，不amend/rebase。实施开始时将#4341转为非draft；设计修订本身不关闭历史issue，也不作为实现交付。

| 子项 | 可观察结果 | 依赖/交接 |
| --- | --- | --- |
| A1 #4337 可信来源与沙盒凭证隔离 | 本人/外部在PA输入、委派、SDK、BA、runner可核验；沙盒凭证不能洗白/批准 | 提供来源解析与运行凭证类别检查接口 |
| A2 #4338 统一派发门禁与持久确认动作 | off/ask/外部跨处/私读后外发在同一边界判定；参数冻结、普通/code_mode/App批准前远端零调用 | 消费A1身份；提供approval快照、原call关联与待执行记录 |
| A3 #4339 所有者批准执行与SDK共享卡片 | 一次本人决定精确执行、拒绝/过期/不确定回执；BA Web/扩展/嵌入实时历史一致 | 消费A1凭证隔离、A2记录；共享API/投影与后台执行接口 |
| A4 #4340 PA来源卡片/自带邮件出口与整体接线 | PA主会话排队确认、不阻塞输入、回原活动；send_email也受相同门禁，真实整体验收 | A1–A3接口；负责整体I1–I5、PG多worker与离线组合验收的汇总 |

每个子issue预留约定/实现位置/命令或操作与commit/结果及未覆盖项证据表。子项可按明确接口先写局部测试，不能独立启用半套安全门禁，也不为分层单独开多个实现PR。

## 实现收敛说明（2026-11-09）

A2/A3将冻结参数、决定与执行回执存在BA权威行，修订变化同事务记审批事实。共享Web/扩展/embed从同一SDK快照API加载与刷新；PA将快照按ID/revision投影至加密的本地时间线，发布既有PA状态事件。这样实时与历史共用一份持久对象，不给原runner伪造工具成功，也不增加原生问题等待。PA终态回执沿原request/execution所属活动作为可靠输入返回。当前审批事实表是事务审计记录，未新增另一套WebSocket历史事件协议。

PA邮件出口先解析并冻结实际From、To、正文/HTML（含声明）与附件字节，批准后使用该快照和原邮件幂等记录。主干 #4502 清理已发送邮件的提供方密钥；原生审批适配为可靠重试仅保留加密消息快照，清除提供方 API key 和重试 key，仍复用原回执，不重读附件或再次发送。普通邮件路径仍清空 payload；超过安全重试期限的未知结果仍清空 payload 并交人工核查。飞书支持明确目标的文本发送及可核验原消息回复；SW受信目录的read操作登记私读。未知操作、无法完整预览的原生reply/转发、托管邮件附件与显式会话文件授权暂明确拒绝需要确认的调用，不能静默放行；本人allow保留原行为。这些拒绝边界不等于相应业务形态已通过E2E。

内置连接器当前不开放EntityPurpose（store.go强制仅plugin来源），builtin/connectors也未声明mentions/context；因此不存在连接器实体读取绕过派发的可达入口。资源读取仍在曝光前登记私读，指南除外。原始通用插件、任意Bash/HTTP与人工复制资料不纳入连接器解析器，不宣称全平台DLP。

原生Web的已验证本人JWT/web_session可直接决定并为prepared用户输入登记来源；沙盒类别、历史默认PAT、service/delegated身份不能。PA登录按cookie保留本人/actor证明；以后刷新全局token不会使旧cookie获得批准权。父账号选子账号保持普通输入能力，但不登记本人来源、不代批。


## 2026-11-10 真实推送来源链修订

线上 A02–A14 冻结为未绑定来源的直接原因是 PA 当时保存 legacy PAT：该凭证曾下放沙盒，不能可信登记本人来源，PA 因而跳过登记。用户重新登录取得 backend 凭证后，新输入可正常登记；不会替旧卡片补授权或改写冻结内容。

另有两处实现混淆当前回复对象：PA 委派把 main 已发送历史全部放进当前 parents；BA 又合并会话所有历史 places。修订为：parents 只沿实际工具调用绑定的当前命令继承；当时通过 history 保留旧影响的决定，已由上面的 2026-11-12 用户决策取代；当前判定只沿本次输入的 causal parents，旧 history 仅保留审计。当时登记仍为同 owner、不可变 DAG；这项图结构决定已由上文 2026-11-12 扁平触发来源取代。

飞书原处目标继续校验 connector、connection、app。chat_id 必须为当前原会话；open_id 只有在可信 p2p 且等于当前发件人时才匹配，群中发件人不能据此获得私聊豁免。名称与类型由托管推送元数据提供；名称只用于同一共享卡片显示“名称（原 ID）”，不改执行参数。没有可靠名称时仍显示 ID。

用户再次确认：**ask 一律出卡，原处回复豁免只在 allow 下生效；off 仍拒绝。** 78 测试 4 需要发送组为 allow 时，先通知用户，由用户在 PA 界面调整，验收者不代改。旧 14 张待确认卡保持原状。

I1/I2/I5：继续使用既有 prepared request、ledger 当前调用来源及队列实际 execution，未新增输入等待或工作流。I3：同一普通/lazy/code_mode/App 派发检查生效。I4：名称来自持久来源快照，由共享卡片同时服务实时及历史，不另造 PA 渲染路径。Python 无改动，不增加事件循环工作。

## 2026-11-12 D4：平台确认与当前使用规则

真实 D4 中主会话在完成历史整理后仅发布普通 Markdown“确认卡”，没有委派或业务调用。冻结的 delegate_task 描述仍要求“需要确认先问用户”，与角色的平台卡片约定冲突；连接器简介也未包含当前规则组状态。现场发送组实际为 allow，本次来源已验证且无私读/未决来源。没有证据表明某个旧 ask diff 未清除，也不能确证历史卡片模仿是直接原因。证据见 evidence/d4-markdown-confirmation.json。

统一角色、Skill、说明书及工具说明：是否需要确认由平台决定，业务范围明确后直接委派/调用，需要时平台自动出卡，不自行用文字或 Markdown 请求批准；业务资料不足才澄清。当前连接器规则摘要复用既有 Admission 的组计算，经同一个 connector-catalog Context diff 更新并持久恢复，让 allow/ask/off 对主会话和任务均可见，不增加服务端拦截或状态机。旧历史与旧卡不重写；真实模型仍需新一轮业务验收，文案契约测试不代替端到端。

### 2026-11-12 D5：发送工具别名与显示名称

D5 的可信来源链和原处目标均正确，但 SW 把 `im_messages_create` 目录元数据定义为 `messages × write`，而 BA 已有稳定发送设置是 `feishu:im:send`。因此用户放行发送后，现代端点仍落入另一默认 ask 组。BA 对 `message_send`、`message_reply`、`im_messages_create` 使用同一稳定发送组；现代端点的 `params.receive_id_type` 与 `data.receive_id` 继续沿现有目标解析，不放宽 ask、本轮私读、跨处或未知来源。修改/删除/转发等其他语义不从本次发送别名修复获得原处豁免。

新推送可能省略群名。显示名称可复用 PA 持久事件中同 owner/platform/chat、相同 connection/app 且经过验证的名称；只补显示字段，不加入旧来源、私读或历史父命令，执行仍固定原 ID。没有可信名称仍显示原 ID，不猜测名称，不为显示增加远端调用。已有冻结卡不改写。

D5 的 main 已真实委派，但 worker 得到真实 pending 卡、未执行外发，测试4仍未通过。重复整理耗时另记 [#4446](https://github.com/blade-hq/blade-agent/issues/4446)，与 SDK 终态残留 [#4321](https://github.com/blade-hq/blade-agent/issues/4321) 的直接阻塞点不同，本次不顺手改压缩。


### 飞书确认卡的收件人名称（#4497 评审修正）

本节取代上文关于“名称（原 ID）”和无名称时显示 ID 的旧展示约定；界面不再显示内部标识。飞书外发的目标可能不在触发消息的 places 中。需要确认时，BA 在所有者数据库锁之外通过当前连接既有的 `im_chats_get` / `users_get` 查询群名或姓名，冻结到 `preview.to_labels`，不把名称当作原处回复的证明。无需确认的发送不查名称；名称查询之后重新原子核对来源和私读标记，再冻结卡片。邮件地址本身可读，不增加查询。

`to_labels` 与目标 ID、正文一起参与动作 digest。重试及审批执行沿用原卡的冻结名称，不重新查名，因此群改名不会改变已批准动作。旧挂起卡没有该可选字段，digest 和内容不重写，仍可按原摘要处理；共享卡片优先展示冻结名称，缺少可用名称时用业务化名称并醒目提示“无法确认具体收件人名称”，仍由所有者决定是否同意。查询无权限、失败或连接器不提供该查询时，同样提示，不阻断发送申请。所有界面继续隐藏内部标识。


### 文字快捷确认的对话归属（#4497 评审修正）

取代上文“同一所有者只有一张待确认卡”这一全局匹配条件：只有当前用户实际发送输入的对话中恰好一张未过期 pending 卡时，“可以/不行”才作为该卡的快捷决定。独立助理的普通答复不能批准主会话或其他助理的动作；worker 卡片沿持久任务的实际委派者展示和接收决定。卡片展示、确认输入和快捷确认共用这份接收会话归属，重试仍绑定原卡的 revision/digest，不挪到当前其他对话。普通输入未命中时继续原有可靠投递。


### 扩展交互登录的凭证范围（#4497 评审修正）

扩展经核验的本人交互登录签发加密 `owner` envelope；刷新保持这一范围。Go 只对这类 envelope（或已有本人交互登录）给输入加本人证明，审批决定仍走原所有者校验、冻结摘要及幂等执行。旧 raw PAT、runtime、backend、代办及服务身份均不因扩展换证被提升为 owner：旧 PAT 换证只得 runtime，backend 保持 backend；SDK 嵌入式授权继续使用原 backend/runtime 范围，owner 换 SDK grant 也降为 backend。原 runtime 端点限制不变，沙盒不能通过扩展登录或刷新升级权限。浏览器扩展继续保存和传递不透明凭证，不在客户端决定权限。用途只取自本次实际验证通过的凭证及其来源记录，不重新选择请求中的其他凭证；缺少验证记录时按 runtime 处理。


任务结算同时依据持久 worker 业务结果与该执行的全部审批结果：尚有活跃审批时等待；全部终态后，业务失败和缺少 submit_result 不因外发成功而消失，执行失败/结果未知/确认过期为失败，所有者拒绝或取消且业务未失败时停止。普通 worker 回执与迟到的审批回执共用这一判断，保留原执行和当前任务轮次条件；uncertain 仍明确禁止自动重发。


### 活跃审批与有限历史（#4497 评审修正）

有限历史不能截断正在等待决定或执行的动作。列表独立返回全部活跃动作和有限近期历史；以前观察过的动作即使不再进入历史窗口，消费方仍通过公开 SDK 的 `reconcileApprovals` 按原 ID 读取权威终态。共享卡片只跟踪当前会话的活跃记录，PA 跟踪持久活跃记录及账本已恢复但回执尚未发布的记录；终态回执落盘后不再补查。没有客户端全局状态或新的审批权限，原 owner/session/request/execution 身份不变。PA 的局部索引只覆盖尚未结清的投影，避免每轮解密完整历史；不回填或重写旧记录。
