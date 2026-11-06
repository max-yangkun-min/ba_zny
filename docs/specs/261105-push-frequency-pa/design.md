# PA 推送频率设置（S6）

状态：本地实现与验证完成；真实联调待 S5 合并部署。关联 [#4276](https://github.com/blade-hq/blade-agent/issues/4276)、父项 [#4272](https://github.com/blade-hq/blade-agent/issues/4272)。

## 基线与边界

- 本 worktree 为 `feat/push-frequency-pa`，HEAD 与本地 `origin/main` 均为 `ece4c85de06ae9c64e75c2ee0852421cc639a5f5`，开始时工作区干净；没有 fetch 更新远端快照。
- 契约以 [SW PR #26 分支文档](https://github.com/blade-hq/super-work/blob/feat/push-frequency/docs/push-settings.md) 为准，本次经 `gh api` 读取；PR head 为 `9b035abcfc416e202435baa89c804d6633885258`。2026-11-05 查询仍为 OPEN、未合并；未查服务器部署。真实联调依赖 S5 合并部署。
- SW 拥有频率、可选档位、窗口与调度；BA 只提供鉴权转发；SDK 提供公开客户端；PA 拥有页面和主会话工具。不在 PA/BA 另存频率或调度计时器。
- 本项不改授权、连接器规则、订阅暂停/恢复、机器人实时事件、执行循环或普通推送地址管理。不添加版本校验、环境变量、兼容分支和公网资源。

## BA 与 SDK

在 Go 的 `connectorHandler` 增加 `GET/PUT /api/connectors/{name}/push-settings`，同时登记 `server.go` 的方法表和 Go 路由分流表，避免 PUT 落到普通配置写入或 Python。复用 `managedconnectors.Broker`、`SuperWorkClient` 和当前用户/组织身份。

1. 校验连接器包确为部署允许的托管连接器，SW 地址已配置，当前用户存在可用绑定；不能只凭名字前缀。覆盖飞书、QQ 邮箱、网易邮箱。
2. 从 BA 绑定读取连接 ID，沿用托管连接器的 PAT 解析与凭据存储边界，转发至 `/v1/connections/{id}/push-settings`。调用方不能指定任意 SW URL、PAT 或目标连接 ID。SW 凭据不返回 PA、SDK、模型或日志。
3. PA 写入附带 BA 查询参数 `expected_connection_id`，与当前用户绑定不符时在转发前返回 409，避免旧条目误改新连接；该参数不转发给 SW。PUT body 沿用 SW 的扁平部分更新对象，例如 `{"group_digest":"1h"}`。未知项、非字符串、无效档位返回 400 且不改状态；档位校验权归 SW，不复制一份可选值表到 BA。限定 JSON 请求体大小，拒绝无效 JSON。
4. 成功只返回契约公开字段：`connection_id`、`items[{id,description,default,value,options[{value,label,interval_seconds}],next_push_at}]`；按白名单投影，避免上游额外字段泄露。保留数值毫秒时间戳与 null，不补造时间或默认值。
5. BA GET/PUT 统一返回能力结果：成功为 200 `{available:true, connection_id, items}`；未配置 SW、非托管连接或没有绑定时为 200 `{available:false, reason}`，reason 为中文业务说明，不把正常缺少能力表示为服务故障。无绑定时也不解析 PAT。真正的 SW 上游 5xx 保留，连接/传输或无效上游响应映射为 502；鉴权、参数和绑定冲突仍沿用对应 4xx。此 BA 外层能力字段不改变 SW 契约。不存在/跨用户绑定沿用隔离语义，不泄露其他用户连接。超时、鉴权失败和服务故障与“未提供能力”区分，不能伪装成成功或删除本地推送地址。响应 `Cache-Control: no-store`，保留现有鉴权和 Cookie 防护。

SDK 在 `web/packages/agent-client/src/resources/connectors.ts` 增加公开类型及方法：

```ts
connectors.pushSettings(name, init?): Promise<ConnectorPushSettingsResult>
connectors.setPushSettings(name, changes: Record<string, string>, init?): Promise<ConnectorPushSettingsResult>
```

使用 `BladeClient` 的认证传输，支持取消信号；类型从 SDK 根入口导出。沿用现有类型生成边界并运行 `gen:types:check`，不把 Go 接口塞进 Python 生成源。PA 服务端只经 SDK 访问 BA，浏览器只访问 PA 的认证 tRPC。

## PA 公共服务与主会话工具

在 `server/managed-push.ts` 收敛读取和修改，由 `router.ts` 与 `tools.ts` 共用。以 owner 和本地托管 token 的连接身份定位；普通地址不读取 SW。按连接去重、并行且有界地读取频率，失败只影响对应条目，不拖垮整个地址列表。保留既有规则：只有权威断开/替换证据才清理托管 token，超时不能清理。

- `managedPushEndpoints` 给托管条目附加 `push_settings`；能力不可用时省略，临时故障返回独立的可读状态。`pushTokens` 查询和 `list_push_endpoints` 消费同一投影。
- tRPC 新增频率写入方法，输入为连接器、设置项、档位；核验当前用户托管条目后通过 SDK PUT，仅修改指定项，返回完整设置。读取与写入结果的 `connection_id` 必须对应本条目，连接变化时提示刷新，不把新连接结果写到旧条目。
- 新增 `set_push_frequency`，参数为 `requestId`、`connector`、`item`、`value`。描述要求先从 `list_push_endpoints` 读取当前项与可选值；不让模型猜档位。加入 `PUSH_TOOLS`/`MAIN_TOOLS`，worker 不新增权限；主会话无需 lazy 工具或委派即可修改。
- 复用现有工具执行来源绑定与动作回执：同请求/同参数读取原回执，参数不同报错。外部 PUT 结果未知时不报告成功、不盲目重放，先读取当前值核对；相同值无需重复写入。该接口是目标值赋值，不增加跨系统事务或后台重试队列。
- 成功返回完整当前设置和窗口截止时间，通知 PA 现有 `push` 事件，使打开的页面失效重取。失败保留原值。正式答复仍通过 `send_user_message` 持久发布；工具结果或普通模型输出不能代替时间线消息。
- 扩展推送 Skill 的路由和工具说明，区分“频率不推送”和“停用推送地址”。普通地址停用、重置、删除仍仅在设置页操作。保留现有 URL 脱敏，新工具结果不含 URL 或凭据。

## 推送接口页

沿用 `web/SettingsPanel.tsx` 的 `PushPane`、`settings.css` 的主题变量和现有卡片布局，参考本地 `pa-onboarding-push.html` 的「③ 推送接口」。托管条目下可展开频率区，保留「前往连接器管理」。不引入整页预加载或外部字体。

| 条目 | 显示行 | 行为 |
| --- | --- | --- |
| 飞书 | 机器人收到的消息 | 固定“实时”，说明不受频率设置影响 |
| 飞书 | 私聊和 @ 我、其他群消息 | 按 SW 返回的 options 渲染分段单选按钮 |
| QQ / 网易邮箱 | 新邮件、群发邮件 | 按 SW 返回的 options 渲染分段单选按钮 |
| 普通推送地址 | 现有地址操作 | 不显示频率区 |

采用仓库已有 Radix/shadcn 单选组件并结合 PA 样式，支持键盘和窄屏换行。修改期间显示处理中并禁用该条目操作；成功采用 SW 返回值，失败回退原值并提示重试。组件关闭/身份切换后不让旧结果覆盖新用户；重新打开、刷新及主会话修改后重取服务端状态。

实时档只说明“收到即推送”，不显示或向助手建议汇总时间，暂停/未接入/待核验时说明对应推送状态。SW 实时档的 `next_push_at` 也不能当作汇总时间。汇总档中，SW 返回的 `next_push_at` 是窗口截止时间，可能已过期，实际执行还受授权、订阅与重试影响。页面/答复拟用“预计下一次汇总时间”，过期时用“将在后续检查时尝试推送”，null 时不显示时间；暂停时明确标注已暂停，不承诺送达。`off` 说明“继续接收和保存，恢复后不补推”，不调用暂停接口。参考 HTML 邮箱群发漏掉的默认“每 5 分钟”以 SW 返回值补齐，绝不复制 HTML 的档位表。

未配置 SW 时不出现频率入口、不因频率加载报全页错误；工具允许明确返回“当前无法设置此连接的推送频率”。已权威断开的条目沿现有清理逻辑处理；临时失败保留条目并提供局部重试。

## Coverage-scan 与 I1–I5

本次按源码与现有 `managed-push.test.ts` 夹具采样；worktree 未发现可用运行数据，不读取服务器或把夹具当真实业务证据。

| 入口/消费方 | 覆盖要求 |
| --- | --- |
| Go 公网 GET/PUT、路由归属、Broker → SW | 认证/用户组织隔离、三种托管连接、未配置/非托管/断开、无效更新原子失败、超时与取消、公开字段及凭据隔离；不经过 Python |
| SDK REST 与公开导出 | GET/PUT 路径编码、认证头、部分更新、取消、错误、类型生成检查；Python SDK 当前无连接器资源，本项不新增第二套入口 |
| PA tRPC / 主会话 MCP | 共用服务、白名单实际可发现、owner/连接归属、回执重试、未知结果核对、普通地址不受影响；检查 `tools.ts`、工具目录断言和推送 Skill 的所有写死工具名 |
| PA 设置页 / 已打开页 / 刷新 | 飞书三行、两种邮箱两行、SW 返回档位、保存与失败回退、处理中、对话修改后 `App.tsx` 的 push 事件刷新、窄屏与键盘、离线不出现入口 |
| 内置 Web / 扩展 / 嵌入宿主 | 共享 SDK 导出可用；本项只增加 PA 产品界面，不改共享聊天行为或这三类宿主的设置入口；检查生产构建首屏增量，保持已有重能力按需边界 |
| 实时 / 历史 / 重连恢复 | 正式修改答复通过原 `send_user_message` 发布和既有账本关联；刷新、恢复后同一消息与设置一致，不新增 Socket.IO 协议或历史投影分支 |

I3（主会话工具路由、持久发布）和 I5（owner、原请求/执行、连接归属）是直接触达项。I1（用户请求被 runner 实际消费且重试不重复）、I2（设置期间后续输入继续）、I4（实时/历史/恢复一致）作为 A5 主会话组合验收覆盖；不改这些运行时机制，不能因此免掉接线验证。文件/附件不涉及新增处理，但保留既有发布行为。

## 实施切片与验证

拍板后，每个可观察结果先写失败测试，确认失败，再写实现并提交；建议三片：① SDK 可经 BA 读取/修改当前用户频率且凭据不泄露；② 主会话直接修改并持久答复；③ 页面设置与对话修改同步、离线入口隐藏。每片包含其接线与测试，不按语言机械拆 commit。

- Go：`cd ba && go test ./internal/host/managedconnectors/... ./internal/server/...`，并单独 `go test ./internal/db`；构建 Go 入口。测试使用本地 httptest 上游与临时数据库，不访问真实 SW。
- SDK：在 `web/packages/agent-client` 跑 `pnpm test`、`pnpm typecheck`、`pnpm build`、`pnpm gen:types:check`。
- PA：在 `apps/personal-agent` 跑 `pnpm test`、`pnpm typecheck`、`pnpm build`；生产构建后浏览器检查展开、保存、错误回退、刷新和窄屏。
- A5/C7：需后续明确授权的环境，真实 PA 持久存储 → BA runner → 主会话工具 → SW → PA 时间线，记录 request/execution/tool call/发布消息身份；页面读回 `1h`，SW 下次摘要按新窗口执行，机器人实时事件不变，下一条用户输入仍被消费。邮箱改 `15m` 后刷新保留并观察真实合并推送。mock 测试不能代替该证据。
- A6/C8：本地无 SW 配置下普通地址仍可用，频率入口不出现，直接调用工具明确不可用；不依赖公网。无数据库 schema 改动；BA 绑定查询仍需生产 PostgreSQL 验证，未取得环境证据时明确列为缺口。

本地实现与验证结果见 [验证记录](validation.md)。真实 runner/SW 链路待 S5 合并部署后验证，未宣称整体验收通过。本轮不登录/改动服务器，不 push、开 PR 或 rebase。

## 已确认决策（2026-11-05）

1. 允许先按 SW PR #26 的固定契约本地实现；真实联调等待 S5 合并部署，后续 PR 正文明确列出该验证缺口。
2. 页面与助手回复统一写“预计下一次汇总时间”；暂停或已过期时说明实际状态，不承诺送达。档位一律按 SW 返回 options 渲染。

## 78 验收后的时间文本修正（2026-11-05）

78 真实模型把正确的 SW 毫秒时间戳换算成了错误的本地时间。按用户决定，PA 在 list_push_endpoints / set_push_frequency 的工具结果中，为每个设置项增加 `next_push_at_text`，原始 `next_push_at` 保留。文本由同一个服务端格式化函数按 PA 进程部署时区生成（Node/系统时区，沿用既有 TZ 约定，不新增产品配置），包含年份、日期、分钟及明确时区；Asia/Shanghai 使用“北京时间”，其他时区使用 Intl 的中文时区名。SW 没有截止时间时文本为 null，不猜测。

此字段只在 PA 工具呈现层增加，不改变 BA、SW、SDK 或页面的时间契约。两处工具描述与推送 Skill 要求直接引用该文本、禁止模型换算时间戳；实时档仍不报告汇总时间，暂停/未接入/已过期的状态约束不变。set 工具将格式化结果一同保存进既有幂等回执，原动作重试复用同一结果。现场 78 PA 时区为 UTC，因此部署此修正后按 UTC 标注；不以验收为由改其容器时区。

## 2026-11-06：飞书网关先回表情（#4315）

此调整取代#4272原A1/C6中“先回表情存成普通规则、修改工具组、智能体执行”的部分。SW持有连接级 ack_reaction 布尔偏好和只读 ack_reaction_available 授权能力，均为顶层飞书专用字段，频率items/options不变。PUT可只写开关或混合频率，省略保留；无授权仍可保存true，执行时由SW再检查。BA保留凭据与用户隔离，代理公开白名单字段和布尔更新；SDK保留相同形状。邮件不显示开关，SW拒绝写入。

PA推送接口页与集成分支的详情消息推送页复用PushFrequencySettings及同一读写状态；忙时禁用，失败读回实际状态，不乐观承诺送达。set_push_frequency允许仅ack_reaction或同时指定频率。complete_connector_guide yes开启/no关闭/skip省略，不修改表情工具组；失败保留pending，既有请求回执与归属不变。PR-A仅维护说明书，不依赖#4285；#4285合入PR-A后提供handler接线。

Coverage：公开REST经SDK到PA tRPC/工具，两处UI、list结果、问卷完成和Skill；非托管/无SW正常不可用。没有新增Socket事件/历史投影。触达I3工具路由与持久回执、I5原请求归属；I1/I2输入处理及I4实时/历史协议不改，UI通过既有push事件刷新。SW负责外部私聊/群@本人OnIt回应的去重、授权和先于PA推送顺序，最终78真实验收由本项集成人执行。


### 2026-11-06：先回表情限定为机器人来信

用户更正取代上节与SW#27此前“个人私聊/群@本人、用户grant回应”的语义。字段形状不变：ack_reaction偏好仍可在不可用时保存，ack_reaction_available改为当前连接机器人im_reactions_create能力可用（已选择、应用及机器人有效、bot scope满足），不看用户grant。仅私聊机器人/群@机器人，由SW以tenant bot身份先回OnIt再交PA；个人采集不回应、机器人自发消息和未@机器人的普通群消息不回应。持久去重、失败不阻推送仍归SW。

两处PA页面复用组件，统一为“有人找机器人时先回个表情”，解释对象和机器人身份；工具、问卷完成描述及Skill保持一致。BA/SDK字段类型与写入形状不改，仅修正SDK字段注释。问卷yes/no/skip接线不变，说明书由PR-A6bfa5d64f提供。真实验收改用另一账号私聊机器人或群@机器人，不能用个人采集消息证明此开关生效。历史78读写截图只证明当时开关持久化，不能代替新语义部署验收。

### #4301合main后的回流决策（2026-11-06）

详情页已由#4301进入main，按integration merge-notes将其消息推送区的宿主插槽接入本PR。两个页面共同消费ConnectorPushFrequency，统一PA查询缓存和SW返回状态/options，频率及机器人表情偏好通过同一写入口，暂停/恢复后失效共享缓存。SDK只提供pushFrequency展示插槽，不承担PA数据查询。原先“详情嵌入仅在integration、之后需补入”的等待事项已在本PR合main时完成；main的首连最终能力、诊断及老绑定目录修复均保留。
