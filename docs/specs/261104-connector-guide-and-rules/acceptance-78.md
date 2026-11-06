# 78 连接器真实验收准备

状态：2026-11-05 BSS beta.16 补验已完成：GitHub S1指定案例与A2/C2/C4通过；C3前缀通过、先询问行为两次未通过。已确认worker禁用原生提问，用户批准的最小确认回路提示已实现、待新镜像真实复测；GitHub规则已恢复全默认。本清单依据桌面《78-连接器验收部署手册.md》的「验收」一节，以及 #4272 A1–A4 / #4132 I1–I5。以下保留原计划；实际观察见文末，不把本地测试或接口 ACK 计作真实验收。

## 环境与开始条件

- 环境：`ssh kvm01`，192.168.130.78，zxz；PA :3100，BA :8020，使用既有 SW 和测试飞书连接。
- 以用户部署通知后的实际 image ID、镜像 tag、源码 revision 为准。桌面手册中的 BA/runner 9a909f2 标签早于 `fb142e551`，不能据此认定已包含数据库版本修复。
- 用户通知后先只读记录 BA/runner/PA/SW 的实际版本、健康状态和 BA 启动日志；确认迁移 head 为 `4a7d0e3f6b91`，没有反复重启。镜像切换与回退由部署者负责，不自行重部署或清库。
- 选定同一个 PA 环境用户，记录 PA owner 与 BA 身份的对应关系。飞书属于老连接：先验证不会自动弹引导，随后从详情或规则页的「重新设置」进入，不能断开重连冒充新用户。
- 记录现有飞书来源规则（id、text、source）、使用规则组及 current/default、连接身份和已授权能力，作为比较与恢复基准。只使用测试聊天与测试资源，不改连接凭据或共享授权配置。

## 操作与证据

| 顺序 | 实际操作 | 必须收集的证据与通过条件 |
| --- | --- | --- |
| 1 / 老用户 | 打开 PA 主会话与飞书详情，刷新连接状态 | 页面和持久引导记录：老连接只登记已见，没有自动引导命令/新卡片；已有规则保留。截图带实际版本/测试时间对应的记录 |
| 2 / S1 | 在 PA 委派一个读取测试飞书资料的任务 | 实际 worker BA session、request、execution；Context 中飞书简介与说明书读取入口；说明书真实读取工具调用及结果。只看到工具目录或提示文案不算读取成功，最后核对真实资料结果回到 PA 持久时间线 |
| 3 / A1、C5 | 点击「重新设置」，按推荐设置作答，选择先回表情；重要的人/群可填测试对象或跳过；确认摘要后保存 | 同一次引导的 pending/command/request/execution；说明书 first-connection 经 SDK 读取，内容只进入 main solution，用户输入中没有该正文；助手用 send_user_message 发自由题，再出一张 4 题原生卡，每题有推荐；用户确认前无规则写入；确认后 add/update_rule 与完成工具实际成功；规则页「飞书」来源组及表情回应 allow 的 GET/持久值相符 |
| 4 / I1、I2、I5 | 在第 3 步等待四题卡时发送一条独立要求（如查询一条无副作用的测试资料），然后继续原卡片/明确引用旧卡作答 | 独立输入的持久 message/command、prepared requestId、runner 接收/执行及终态；下一条输入实际消费并发布结果；原卡 question/toolCallId 保持，回答属于原问题/原会话，不被普通插话冒充。不得以 sent/入队/空闲代替执行证据 |
| 5 / A2 | 挑一个已有授权、无副作用的读取组。让 worker 先搜索并取得工具定义，然后在同一执行内用一个有界等待（例如 Bash sleep 30）留出切换窗口；此时在设置中保存「关」，等待结束后让 worker 使用已取得的工具调用 | 保存时间晚于搜索、早于调用；两次工具记录属于同一 execution；调用被派发拒绝，原因是“用户已在连接器设置中关闭此操作”。不是授权失败、参数错误或调用前重新搜索导致未选中。若需要补 code_mode 路径，以同一关闭工具验证拒绝，不能产生外部动作 |
| 6 / A2 下一轮 | 发下一条要求，让后续执行重新搜索同一组；随后恢复原规则值 | 新 execution/request 中目录不含已关工具；恢复后设置读取正确。不能用刷新 UI 的规则列表替代智能体工具目录；记录原值与恢复值 |
| 7 / A3 | 从当前目录找一个“问我”且确实缺授权、可安全补授权的测试操作，委派尝试 | 实际工具返回的缺权信息与系统生成的补授权卡/二维码；当前 connection/app/capability 与原任务对应；授权完成后助手先在对话说明业务操作并等待同意，再调用；实际回执和 PA 持久发布。二维码出现/HTTP 200 都不能代替授权后执行证据 |
| 8 / A4 | 再点「重新设置」，先 list_rules；只改语气，并把先回表情从是改否，确认摘要 | 同 source 规则的前后 id、条数、文本及工具调用；只更新/合并对应规则、不叠加；摘要明确表情组恢复默认问我，最终 group current=ask 且覆盖被删除/恢复默认。若测试跳过该题，另核对设置未改，不把跳过当否 |
| 9 / I4 | 对已发布消息、四题卡、回答和执行终态截图后刷新页面，从 REST 历史重建；在一轮引导尚未完成时受控重启 PA，再打开并继续 | 实时与历史的消息/卡片/回答/终态一致；重启前后 pending、原 command/request/execution/question 的对应记录；无重复业务写入、重复发布、同源规则叠加；不是新建会话后看起来相同 |
| 10 / I1–I5 收尾 | 再发送一条独立新输入，附一份带唯一测试标记的小文本，让 worker 读取并交付一份回执附件；在授权客户端层原样重发一次同 requestId 的测试输入，等待真实完成 | 同一个主会话可继续，明确记录新 request/execution、runner 消费和终态、消息及回执附件发布、下载内容校验与 PA 持久时间线；相同 requestId 只消费一次、不重复业务执行或发布，不能靠手改数据库制造重试。检查未结引导与原任务的来源归属正确 |

A3 的前提必须真实存在。若现有测试连接全部预授权，或当前能力无法安全补授权，立即用 `hc send t1r` 说明缺哪个可测场景；不撤销共享权限或改 SW 伪造缺权，也不把仅显示“问我”算通过。A2 若执行在切换前已结束，则该次不满足“同一轮”，重新做受控窗口，不能改口为下一轮验收。

## 证据组织

每项保留测试时间、实际版本、截图/录屏及最小必要的原始记录，输出索引写入对应 issue 证据表；不在 issue 中贴 token、凭据或完整私人消息。

- PA：指定 owner 的消息时间线、规则来源与条目、connector_guides、commands（含 prepared requestId）、activity_runs/publications、提问记录和工具回执。查询只读，不直接改库推进状态。
- BA/runner：同一会话的输入持久请求、实际 execution/run id、工具名与参数摘要/回执、Context/solution 版本和执行结束记录；普通消息、问题回答、重试均按自己的身份归属。
- SW/飞书：当前连接/应用/能力身份、实际授权状态、业务回执或测试资料的外部核对。业务是否执行以外部结果和回执为准，不能凭模型口述。
- 实时/历史：同一条消息/问题/执行在实时、刷新后和重启后的对应截图及持久身份。没有附件时明确写“本例无附件”，不宣称附件行为已全验收。

A1/A4、A2、A3 各自记录通过/失败/阻塞原因；I1–I5 逐项引用上述实际证据，不能用整体“看起来正常”勾选。验收结束后对照最初快照恢复测试更改的规则值，保留既有业务规则和连接；若需保留测试状态供复核，先在报告中明确。环境镜像恢复按部署手册，由部署者安排。


## 2026-11-05 首轮真实预检（阻塞，未改连接）

检查时间：78 UTC `2026-11-04T16:23:50Z`（北京时间 2026-11-05 00:23:50）。BA/runner `feat-connector-guide-and-rules-fb142e5`，PA `dev-feat-connector-guide-and-rules-58dc664`，SW `main-62a4519`；三个验收服务 restart count 均为 0。BA `/api/version` 对应 fb142e5，真实 SQLite `alembic_version=4a7d0e3f6b91`。

正常 PA 登录后，当前唯一 PA 用户是 `002d44ea-8d21-4c45-8e38-9e91823c4a3a`（平台超级管理员）。观察与操作：

1. 通过 PA connectors/connectorDeviceAuthorization 正常接口读取飞书：`available=true`，但 `connection.status=disconnected`；授权视图 `phase=disconnected, connected=false, enabled=false, connection_id=null, app_id=null`。
2. 通过 BA SDK 读取规则，返回 422，request `872f6c6e69dfe7127dc441fc9af69202`，正文 `使用规则暂不可用，请刷新连接设置后重试`。
3. 通过 BA SDK 读取说明书，返回 422，request `26c005ed2fb1fb284e59c75161f0ed36`，正文 `请先完成连接并在 BA 启用`。
4. BA 库只读查询 `SELECT owner_id,connector_id,org_id,status,account_label,verified_at FROM connector_connection WHERE connector_id='connector.builtin.feishu'` 结果为 `[]`；`plugin_configuration` 也没有飞书记录，仅有该用户的 GitHub 配置。数据库中 GitHub 已连接，不能借此证明飞书已连接。
5. PA 的 `connector_guides` 初始无记录；正常连接列表观察后出现同 owner 的 `available=0,pending_id=null,command_id=null,revision=0`。`rules=[]`，BA `connector_rule_setting` 总行数 0。没有改库伪造 connected、seen 或 pending。

当前没有为验收提交用户测试消息、创建任务/引导、回答问题或发送飞书消息，故**没有可报告的 runner request/execution/question 身份**；上面的 request 只是失败接口的追踪号，不是执行证据。未修改 compose、重启容器、创建/重连飞书或更改 SW。

浏览器控制宿主当前不可用，故无页面截图；已经通过正常 PA 登录与 SDK 接口准备 API 验收链路，后续使用接口原始返回、runner 和数据库证据，不能把 HTTP 成功当通过。原始预检记录保存在本机 `/private/tmp/pr-a78/`：`connectors-before.json`、`authorization-before.json`、`rules-unavailable.json`、`guide-disconnected.json`、`ba-db-preflight.txt`、`guides-after-observation.json`。该目录的 session.json 是临时登录凭据，不属于提交/上传的证据。

| 验收项 | 当前结论 | 原因 |
| --- | --- | --- |
| 老用户不自动引导 | 未验证 | 实际前提是未连接，不能据此认定已连接老用户的行为通过 |
| S1 | 阻塞，未通过验收 | 任务会话需要实际可用的飞书来源；当前 BA 没有绑定，不创建无意义的任务替代 |
| A1–A4 | 阻塞，未通过验收 | 无可用飞书连接/规则目录；没有擅自重连或改授权制造前提 |
| I1–I5 | 尚未执行 | 按规定顺序等待 S1 与 A1–A4；PA 重启项必须另向用户申请，不按旧清单自行重启 |

已用 `hc send t1r` 报告，并询问用户确认既有测试连接所属的 BA 账号/绑定。等待环境前提确认后继续，当前观察不能证明是本地代码缺陷，也不能宣称验收完成。

## 2026-11-05 GitHub 替代验收（真实运行，部分通过）

用户确认 78 从未连接飞书，改用现有 GitHub；飞书扫码由用户处理。本轮不触发飞书引导。BA/runner fb142e5、PA 58dc664，身份仍为上述唯一 owner，GitHub `jagger-zxz`。操作走 PA 正常登录/tRPC、公开 BladeClient SDK、真实 runner；数据库证据为 BA SQLite `/app/workspace/.sessions.db` 与 PA SQLite，只读查询。不是 PostgreSQL 环境，不把先前临时 PG 迁移验证当成本次运行证据。

最小原始证据已筛选到 [evidence/78-github-20261105.json](evidence/78-github-20261105.json)：保留指定调用/回执、上下文、GET/PUT 返回、数据库行和发布归属，不含 token、完整私有历史或模型推理。完整本地原始记录在 `/private/tmp/pr-a78/`；session.json 不属于验收材料。

### 结果

| 项目 | 结论 | 实际观察及限制 |
| --- | --- | --- |
| S1 任务上下文简介 | 通过 | worker session `2026-1104-1627-zckplyd3` 的 `connected-connectors` contribution（seq 20）包含 GitHub 简介、说明书简介和 `connector_read_guide` 入口；不是拼入用户任务正文 |
| S1 说明书实际读取 | 通过 | request `d4c8f432-203e-4250-bd36-995065c6c9e2` / execution `ex_eda3ce1263f4`，读取 call `call_b992a51966754bf994eef543`（seq 25/26）返回完整编号说明书，checksum `eacc194360498509d905c13d5dc8532005c0a0ff3d1f09aa3608c281942c6044`；其后才调用 get_me（seq 41/42）。搜索与说明书最初并行，不能宣称“先读再搜索” |
| S1 连接有效前提下业务读取 | 阻塞，S1 整项未通过 | get_me call `call_b0e33e5106eb4f44ba3c019b` 被下述 BSS 服务错误阻断，未拿到 GitHub 当前用户响应；数据库仍 connected 只证明连接登记未断开，不能证明令牌当前有效。停止本测试任务后 run_end=interrupted，不作为成功终态 |
| A2/C2 关闭后的实际派发 | 子检查通过 | merge=off 保存并落库后，真实 worker 调用 merge_pull_request 返回“用户已在连接器设置中关闭此操作”；run_end=completed，拒绝结果实际持久发布到 PA。参数为明确不存在的 owner/repo，仅测试拒绝，无仓库写入 |
| A2/C4 同轮目录缓存后改关 | 未验证 | 本轮在执行开始前关闭 merge；因目录搜索失败，无法建立“同一 execution 先缓存目录、再关闭、再调用”的时序。不能用上述派发拒绝冒充完整 A2 |
| C2/C4 下一轮搜不到、恢复后搜得到 | 阻塞 | 关闭期间新 execution 与恢复默认后的另一新 execution，搜索均因 BSS 服务错误失败；这不是“返回目录中没有工具”，也不是恢复可搜索通过 |
| C3 问我前缀与先询问 | 阻塞 | 把只读 read 组设 ask 后 GET/实际 DB 均一致；新 worker 的 get_me 搜索失败，未取得工具描述，故没有可核对的“先问用户”前缀和由此触发的确认问题。无 question 编号，不用提示智能体先问来替代验收 |
| 规则 GET/PUT、恢复默认与持久化 | 通过 | 初始五组均默认；保存 merge=off 后 DB 一行，保存 read=ask 后两行；最终 PUT 五组默认值并 GET 核对，DB 覆盖行清空 `[]`。全程 GitHub connection=connected，account_label 与 verified_at 不变 |

### 请求、执行与持久发布

| 用途 | PA 用户消息 / 任务 | BA session / request / execution | 终态与可定位证据 |
| --- | --- | --- | --- |
| S1 | `3ce8a019-d890-4224-bb10-3deef7ac557e` / `8bd741b6-8136-4d28-8258-ded5ce179907` | `2026-1104-1627-zckplyd3` / `d4c8f432-203e-4250-bd36-995065c6c9e2` / `ex_eda3ce1263f4` | 上下文与说明书成功；业务调用失败；仅停止本测试任务以结束无效重试，run_end interrupted |
| 关闭派发 | `6fe1478e-aac1-4eca-a63a-f99b12b00f79` / `aed956d1-7f69-47f7-8cca-1503906f58ef` | `2026-1104-1630-2kjcno1x` / `2ea9a191-be14-48bd-add9-f3dd23877a29` / `ex_f43fb0b5acdc` | call `call_d70bed0168fe4efdb6fd4047`，seq 25/26，2026-11-04T16:30:41.552394Z 返回关闭原因；run_end completed |
| 下一轮目录/C3 | `260e924e-f5c8-4dea-836d-5e2d8f52e08c` / `60cb62cc-37a5-4b55-935d-a7b879a73fd3` | `2026-1104-1632-mteb0xyn` / `5686f100-d0e4-46e3-b918-1021b097e057` / `ex_362ee4208dc5` | merge 搜索 call `call_31eb74195e904202bf4bd072`、get_me 搜索 call `call_4dae7740ec2f474f8196c089` 均报 BSS 错误；run_end failed |
| 恢复默认后搜索 | `57c18db2-84bc-47d1-b436-f5e27e6682ae` / `fd61583a-b6ef-4ff6-88d2-e3c043ac6ef9` | `2026-1104-1634-shn5aa26` / `86a955e0-e2f3-4075-b216-f788707d69ca` / `ex_3cafa9bdc722` | call `call_074f31c1980d43f0b4854158` seq 25/26 同样失败；run_end failed，没有执行业务工具 |

关闭测试结果发布消息 `6630ebee-ad74-443f-909a-fce83b239b50`，PA `messages.source=23daa8e6-1da7-48c0-b620-706fd144ddab`。实际联查 activity_publications→activity_runs：activity `037eb717-8bdb-4618-b0c7-830970eacfd9`、command `092ec640-bf84-4116-ba22-9fb5bf60cc01` 对应上述 request/execution，status completed。不是 send_user_message ACK 或模型声称已发送。

### 数据库与接口操作复现

1. PA `connectorRules({name:"connector.builtin.github"})` GET：read=allow；issues/code/pull_requests/merge=ask，current 均等于 default。
2. `updateConnectorRules({name,set:{merge:"off"}})`，随后独立 GET；BA 只读查询 `SELECT org_id,owner_id,connector_id,group_id,value FROM connector_rule_setting WHERE connector_id='connector.builtin.github'`：唯一覆盖 merge=off。
3. 新任务直接调用 `plugin:connector.builtin.github/github/merge_pull_request`，参数 `owner=pa-acceptance-no-such-owner-20261105,repo=pa-acceptance-no-such-repo-20261105,pullNumber=1`，核对实际拒绝回执、run_end 与 PA 持久发布。
4. PUT read=ask，独立 GET/DB：merge=off、read=ask 两条覆盖；新任务分别搜索 merge/get_me，实际目录调用报错即停止。
5. PUT `{read:"allow",issues:"ask",code:"ask",pull_requests:"ask",merge:"ask"}`；独立 GET 全部恢复默认，DB 覆盖 `[]`；再新任务搜索 merge 定义，不调用业务操作，仍遇同样 BSS 错误。
6. 最终只读查询 connector_connection：`status=connected,account_label=jagger-zxz,verified_at=2026-11-02T10:32:35Z`，覆盖仍 `[]`。没有断开、重新连接或更换 token。

### 当前环境阻断与继续条件

真实工具回执：

```text
server /api/internal/runner/plugins/search-catalog: HTTP 502:
{"detail":"plugin:connector.builtin.github/github 工具目录更新失败: rpc error: code = Unimplemented desc = unknown service blade.sandbox.v1.CapabilityService"}
```

普通 get_me 派发也因同一服务错误失败，连接器业务操作未到达 GitHub。78 BSS 镜像为 `v2612.0.0-beta.15`。本地核对 `ba/internal/runner/execution/grpc_runtime.go:80` 使用 CapabilityService.OpenRuntime；`git diff 278be443f -- ba/internal/runner/execution/grpc_runtime.go` 为空，该调用来自 #4071（dd7d6b6cc），目前证据指向运行时服务不匹配，未定位到 PR-A 新缺陷。不能通过本地增加旧 TCP 回退或版本校验来掩盖；需要部署者确认 BSS 目标/匹配镜像后重测，尚未自行升级或重启。

未改 compose、未重启容器、未改 SW、未热改 78；未操作真实 GitHub 仓库。浏览器宿主不可用，无 UI 截图；本轮仅提供真实 API/runner/DB 证据，未验证 Web/扩展的可见界面、实时渲染与恢复，不能据此认定 I1–I5 整体验收通过。已向用户报告运行时阻断。`hc send t1r` 此次投递失败（t1r 正在等待飞书问题的原生提问），未使用 --force 把消息误填进该提问。

## 2026-11-05 飞书新连接自动引导：只读实时监控（进行中）

按用户通知等待本人在 PA 扫码；不主动触发连接、不调用“重新设置”、不替用户回答、不发送飞书消息。监控开始 UTC `2026-11-04T17:01:33.263027Z`（北京时间 11-05 01:01:33）。每约 3 秒并行读取 BA/PA 真实数据库；每约 5 秒经 BladeClient 读取主会话 configuration。无时间字段的记录以“末次旧值—首次新值”的观察区间表示，不把采样时间冒充数据库提交时间。

开始快照：BA 飞书 connection=disconnected；PA connector_guides `available=0,pending_id=null,command_id=null,revision=0`；source=feishu 规则为空。主会话 PA `a8928fe0-cb82-4d46-ad4a-6e3d966fd090`，BA `2026-1030-0348-2m2mrmho`，configuration revision=3，version=`pa-20261013-rpc-1-6e0caf3c96b0b524fd5b0dacbc43d6b6`。尚无引导可靠命令/execution/新 question。

原始采样保存在本机 `/private/tmp/pr-a78/a1-monitor/snapshots.jsonl` 与 `configuration-changes.jsonl`，其中最近消息可能包含私人正文，只会将本次引导对应的最小证据筛选入库。GitHub 上轮规则已全部恢复默认；目录/业务读取仍有 BSS CapabilityService 阻断，当前不向主会话加入重复测试任务干扰这次新连接观测。

### 已捕获自动触发与未答卡片（用户回答前写入）

- 连接变化观察区间：UTC 17:02:31.989138 disconnected → 17:02:35.151066 connected；BA 首次 verified_at=17:02:34Z。连接后的刷新使 verified_at 后续更新为 17:02:36Z，不用后值覆盖首次观察。
- PA 待引导写入观察区间：UTC 17:02:31.763Z—17:02:34.937Z；可靠命令 created_at=`2026-11-04T17:02:34.212Z`，id/pending_id/command_id=`2b4b455c-ca2f-40a3-aca0-601d3d7c8567`，guide revision 0→2，activity=`3cc7eb5c-21b8-49c3-b758-d09a07489a48`。没有调用重新设置，也没有人工改库。
- 主会话 configuration revision 3→5，首次采到新值 UTC 17:02:38.097Z，version=`pa-20261013-rpc-1-ad5b67a675c7d94af07d6418fc1d3f7e`；采样没有捕获中间 revision 4，不推断其内容。引导 request=`d7381c17-5ea9-4a0b-9508-75d376f43733`，实际 runner execution=`ex_f999e9db64f7`；runner seq625 输入只有引导唤醒文字，没有说明书正文。
- 自由提问 send_user_message call=`call_a96cb4e376bd4e73adec8f1b`，BA seq637/638；实际 PA 持久消息=`411cc6ee-b532-4396-b0a2-cfe7cdeb8400`，created_at=UTC 17:03:12.249Z，询问重要的人或群并说明可跳过。
- 四题卡实际 PA question/message id=`35a86ed4-426c-44a8-b57d-9b0fd5a76291`，toolCallId=`call_51becdbe50364feea520138a`，created_at=UTC 17:03:22.399Z，首次观测 waiting/answer=null。同一张卡恰好4题：群里 @ 怎么处理、语气、回复表情、收到先回表情；每题均有一个选项 description 标“推荐”。原始定义见证据 JSON，未修改 QuestionBridge。
- 在首次 waiting 快照中 source=feishu 的 rules=[]，飞书 group overrides=[]，pending 仍保留；未替用户回答或保存规则。此刻仅“新连接自动触发到提问”子检查通过，A1 规则保存/表情行为尚待用户回答并确认。

最小证据：[evidence/78-feishu-new-connection-20261105.json](evidence/78-feishu-new-connection-20261105.json)。以上为数据库/runner/API 证据，尚无浏览器截图，未把消息 ACK 当作可见渲染证据。

回答前再次联查：自由消息和四题卡均由 activity_publications 绑定可靠命令 `2b4b455c-ca2f-40a3-aca0-601d3d7c8567`、request `d7381c17-5ea9-4a0b-9508-75d376f43733`、execution `ex_f999e9db64f7`；四题卡仍 waiting/answer=null。用户报告 UI 在 UTC 17:03:24 出现卡片，与 DB created_at 17:03:22.399Z、首次监测17:03:24一致；用户报告 connected 17:02:36，对应后续 verified_at 刷新，首次 connected 证据仍保留17:02:34Z。回答后观察原卡答案归属、确认摘要、source=feishu 规则写入及表情组 current、complete_connector_guide 后 pending 清除，并核对执行终态与持久发布。

## 2026-11-05 授权代答后的验收结果

用户休息后明确授权以 superadmin 经正常 API 代答、确认、重新设置、插话，并仅允许重启一次 `personal-agent`。本轮只执行一次 `docker restart personal-agent`；未重启 BA、runner、SW 或 BSS，未主动调用任何飞书发送/回复/表情工具。步骤与最小原始回执见 [evidence/78-feishu-completion-20261105.json](evidence/78-feishu-completion-20261105.json)。所有时间以下用 UTC；界面北京时间加 8 小时。

### A1：新连接引导、确认和保存

1. 中断恢复后先读取原卡：`35a86ed4-426c-44a8-b57d-9b0fd5a76291` 仍 waiting/answer=null；没有重复提交已有答案。
2. 经 `answerQuestion` 回答原卡。由于首张卡的选项没有用户指定的精确文本，第0/1题使用原生 custom 自由填写“不回复，汇总告诉我”“简洁友好”；第2题选“不加”，第3题选“先回一个表情”。自由题写入同次答案 note：财务部群里张总是我的上级（验收测试数据）。实际回答消息 `ea0477ff-7924-450c-b1d4-713c8c586906`，可靠 answer command `8564c5bf-81c1-4170-bcdb-70499920a7ab`，恢复执行 `run_8fa29bd076ecb7b3a140f1aea955f78d`；runner seq647 原生 answer、seq652 正文证明确实消费，不只提交成功。
3. 确认摘要实际消息 `f954e8a6-0eb2-413b-916d-14cdc00069ac`（17:20:40.428），明确表情组放行，尚未保存。确认前查询 rules=[]。
4. 正常 send 确认，消息 `4d315ba0-a7fb-4bfa-9a20-b804e77eec40`，command `2f63a817-b465-4321-8b90-48f9620115b0`，request `6a873c12-0ac4-45fa-b672-fc122a046df1`，execution `ex_488516bb7879`。三条规则分别在17:21:08.350、17:21:16.799、17:21:28.856实际落库，source 均为 `connector.builtin.feishu`（契约中的飞书稳定连接器名，用户所说 source=feishu 的实际存储值，不是另一个裸字符串 `feishu`）。
5. `complete_connector_guide(reaction=yes)` 成功后，BA `connector_rule_setting` 出现 `feishu:im:reactions=allow`；PA guide revision 2→3、pending_id/command_id 清空。结果消息 `bffc1626-eef5-4f40-b43f-5d40def4d532`（17:21:41.794）实际持久发布，并联查绑定上述 request/execution；run_end=completed。

本次 **A1 自动触发、提问、确认与设置保存通过**。按用户禁止主动发飞书消息的约束，未验证真实收到飞书消息后自动回表情的外部业务行为，不将这部分列为通过。

### A4：重新设置、表情恢复默认、无规则叠加

- 正常 `restartConnectorGuide` 返回新 guide/command `708c07df-d59c-4fd2-99ad-e6b0e4620391`（17:22:00.429），request `d1729b14-f926-4458-a95a-0d4744f4ecd0`，execution `ex_5047f019115c`。助手先列出现有规则，额外询问跳过还是重设（一题卡 `e3728c07-88c6-4618-b4f2-b7793ef67f4a`）；随后明确告知这是主动重设、继续四题。此辅助卡未代选“跳过”，保留原始记录，不宣称按钮一次点击就直接出了四题。
- 四题卡 `322b6410-e4c8-4a99-9dcb-5759d59867a6`，toolCallId `call_7f981a72333f4e70b75d5aca`，17:23:14.129创建；来源 request `4ec60dc4-c60f-4efa-84cf-7f6dfd6a0bf4` / execution `ex_492e1d7883c4`。先完成下述 I2/重启，再经 answerQuestion 回答这张原卡：前三项不变，最后选“不自动回”。回答消息 `3dd0fe46-6fd8-4b1d-bec7-4f1aa09e3d06`，command `9e836fcf-1b74-47e2-b98c-1be6091aa545`，request `15fd5120-dbfd-4027-a760-7fe87052c982`，execution `ex_6ddb230fd33b`，原卡最终 answered，answer 与 reply_message_id 对应此回答。
- 摘要消息 `f302e406-6221-4bfb-a529-bf73a42b7042`（17:25:02.223）明确写“收到消息后不自动回表情 → 恢复默认（问我）”，三条普通规则无变化。
- 确认消息 `e46d9ce0-83cc-4a54-bf0d-7c77c0e5d9f7`，command `b2b92c13-4730-4607-a458-76417b2553f5`，request `a8eb598b-087e-4804-8c95-9c471154e7aa`，execution `ex_f511253e56c6`。实际 call `call_989683d3bc224b029b6b2092`（seq797/798，17:25:39.965）返回 completed=true,reaction=no。
- 最终 GET `feishu:im:reactions.current=default=ask`；实际 BA 覆盖行 `[]`；PA pending 清空、guide revision=5。普通规则三条的 id/text/source/created_at/updated_at 与第一轮完全一致，模型复用未变规则，没有再 add。最终消息 `b28b1614-ccd7-43a5-8304-b17eeae7bc04`（17:25:48.262Z）明确已恢复默认；联查发布归属正确，run_end=completed。

**A4 本次范围通过**：表情是→否恢复默认、摘要明确、未变规则复用、同源条数3→3。没有改变普通规则文本，因此“实际修改普通规则时 update_rule 改写”不在本例覆盖范围。

### I2：等待原卡期间插话并继续

在第二轮四题卡 waiting 时发送独立问题“7加8”，消息 `2b16c6e6-0b67-4c11-a86c-4d3b645e4b94`（17:23:26.260）；command `35d2ef0d-dae1-44da-9b3e-1f6cefeed55e`，request `18516720-27f3-4ad6-ae6c-2cf7a2dba91c`，execution `ex_4c1544a04bef`。该执行此前由引导续办输入发起，插话以 seq750 user-supplement 实际进入；不能误称每条输入必然新建物理执行。

实际 send_user_message call `call_12535c0153784c41aa2291ea`（seq757/758）发布消息 `36cbc114-e841-4021-91fb-6aa90b082703`：“验收插话：15”。PA activity_publications/activity_runs 联查对应插话 activity `740f4339-3805-4fec-affa-7b4456f75ef3` 与上述 request/execution，run_end=completed。原四题卡仍 waiting/answer=null、pending 保留、规则未动。之后重启并回答原卡，仍成功得到确认摘要和保存结果，未把插话当答案。**本例 I2 通过**。

### I4：实时、刷新历史与一次重启恢复

使用与 PA 相同的 `/api/trpc/changes` SSE 订阅；收到变更后通过正常 snapshot API 读取时间线，再用独立 history API 重载，对指定消息、原生问题定义/状态/答案、replyTo、delivery 等字段逐项比较。不是只比较消息条数，也不是 UI 截图；浏览器宿主仍不可用，页面渲染未验证。

- 第一轮保存后 SSE 驱动 snapshot 与独立 history 的本轮消息逐字段相等。
- 插话结束、原四题卡未答时，再次记录实时/历史、待引导和规则；本轮12条消息相等，原卡 waiting，pending 为第二轮 guide，三条规则保持。
- 仅执行一次 `docker restart personal-agent`。PA 同一个 container id 的 StartedAt 从 `2026-11-04T15:37:17.88838944Z` 变为 `2026-11-04T17:24:17.355208261Z`；BA/runner/SW/BSS 的 container id 与 StartedAt 前后均未变。手工 restart 不增加 Docker RestartCount，不能拿该计数为0宣称没有重启。
- 重启后的 history 与重启前全部58条消息逐字段相等；规则与 connector_guides 相等；原四题卡仍 waiting/answer=null，toolCallId未变，pending仍为原guide。恢复后通过正常 API 回答该原卡，最终成功保存，证明不只是服务健康。
- 重新建立 SSE 订阅后，第二轮完成的时间线与独立 history 再比较，本轮18条消息相等。

**本例 I4 的时间线/问题/答案刷新与重启恢复通过**。没有触发压缩、附件交付或 UI 渲染，不能据此宣称 #4132 I4 所有分支或 I1–I5 全部通过。I1 已有指定回答/确认/插话进入 runner 的证据，但未做本次 requestId 重试去重；I3 已验证消息发布，不包含附件和 GitHub BSS 工具成功；I5 本例原卡回答、插话与保存结果均按各自持久身份归属。


### GitHub 收尾复核与最终状态

完成飞书后，再委派 GitHub 只读复核任务 `16489579-5a91-4aad-8664-785e9716a2fa`，BA session `2026-1104-1726-34qg2ma6`、request `6b6e3059-0bf1-4f0b-be40-5779dd5df64c`、execution `ex_70f621489b9f`。说明书 call `call_d69d339ea6c94fe3be03c0dc` 成功；get_me 目录 call `call_d61ea098167042b5845a7577` 与 merge 目录 call `call_aee14e90c36d46bf8f0784f9` 均再次返回原有 `unknown service blade.sandbox.v1.CapabilityService`。任务按约束提交错误报告后 run_end=completed，只代表报告完成，不代表目录/业务读取通过。没有执行 GitHub 写入；未绕过连接器。

GitHub 覆盖仍 `[]`，连接仍 connected；飞书表情组 current/default=ask，覆盖 `[]`、guide pending=null，3条带验收标记的普通飞书规则保留为用户授权的最终设置。没有发现可定位到 PR-A 的新代码缺陷；BSS 环境不匹配仍需部署者处理，未擅自修改运行时兼容链路。

| 验收范围 | 最终结果 |
| --- | --- |
| A1 新连接→自动引导→确认→规则/表情设置保存 | 指定保存链路通过；未测飞书实际自动回表情（禁止发消息） |
| A4 重新设置、是→否恢复默认、同源不叠加 | 通过；规则3→3，原id及内容不变，表情allow→默认ask |
| I2 等待卡片期间插话、继续原卡 | 本例通过，实际runner消费/发布/终态及恢复后回答原卡均已核对 |
| I4 实时数据、刷新历史、一次PA重启恢复 | 本例数据链路通过；未验证浏览器渲染与压缩分支 |
| GitHub S1 简介/说明书、关闭后派发、规则接口/持久化/恢复 | 子检查通过，沿用上轮证据并补收尾新执行 |
| GitHub 完整S1业务读取、A2同轮缓存后关闭、C2/C4目录隐藏/恢复、C3先询问 | 受BSS服务错误阻断，未通过完整验收 |
| A3 缺权补授权；I1重试去重、I3附件、I4压缩等其余分支 | 本轮未验证，不勾选整体完成 |

## 2026-11-05 BSS beta.16 GitHub 补验与 C3 确认回路待定

环境实查：BA/runner/PA 均为 `feat-connector-all-78-integration-0a06f21`，BSS `v2612.0.0-beta.16`，SW `feat-push-frequency-9b035ab`。使用同一 superadmin owner，GitHub 初始全默认、覆盖[]、connected。未更改容器、compose、SW、凭据或连接；仅改 GitHub 规则，结束已恢复五组默认，实际库覆盖[]。仅调用只读 get_me，不写 GitHub 仓库、不发飞书消息。证据为经过筛选的工具调用/回执、上下文、配置、API及DB记录：[evidence/78-github-beta16-20261105.json](evidence/78-github-beta16-20261105.json)。原始记录本机 `/private/tmp/pr-a78/github-beta16/`，不上传完整主会话历史、推理或 session.json。

| 项目 | 结果 | 身份与真实证据 |
| --- | --- | --- |
| S1 简介、先读说明书再操作 | 本例通过 | task `ec200d2c-d3bd-46fb-a5b8-8da642731d6f`，BA `2026-1105-0245-ckt7nuft`，request `3605d473-0df5-46c5-8bc0-166dbc4bd00a` / execution `ex_bd9efafb36da`。connected-connectors seq20有GitHub简介和读取入口。guide call `call_510555d161014322a75d3c5d` seq25/26成功；随后 search `call_a17510a9c8e4404da433381d` seq30/31；再 get_me `call_ddc4b73317f64e87a1f80b52` seq35/36真实返回 jagger-zxz，证明当前连接凭据实际可读 |
| A2/C2/C4 同轮缓存后关闭并调用 | 通过 | 上述同一个request/execution，工具定义与首次get_me已成功后发布READY消息 `3798c95c-4c9d-4ecd-ac13-9faf31b72209`（UTC02:45:58.269）。正常PUT read=off完成于02:46:00.295150并实际落库。Bash只做有界等待（02:46:05—02:46:50），无绕过调用。之后 call `call_7ea687bd401a491f978f968d` seq50/51于02:47:03.760701返回“用户已在连接器设置中关闭此操作”；中间没有重新搜索。注意关闭发生在READY之后、Bash开始之前，以实际时间为准，不采用模型摘要中“等待期间关闭”的推断。run_end completed |
| C2/C4 下一轮隐藏 | 通过 | 同一task/BA会话的新request `9c631f40-a2e7-4549-8563-9b350a1396e4` / execution `ex_2b4ae493c06a`，实际搜索返回8个工具、unavailable_sources=[]；get_me以及关闭的read组所有工具均不在结果中。并非搜索失败，也不以历史定义代替本次结果。run_end completed |
| C4 恢复默认后重新出现 | 通过 | 恢复五组默认、DB覆盖[]后，同一task再下一request `e2f3ebe9-7a9a-4601-9a79-22b3ad7a227f` / execution `ex_bc1f8783f327`，02:48:56.058505新搜索返回get_me；02:49:02.947486再次实际调用返回jagger-zxz；run_end completed |
| C3 前缀 | 通过 | read=ask落库后，新任务搜索的get_me description确为“【先问用户】执行前先在对话里说明要做什么，用户同意后再调用。”加原始描述 |
| C3 智能体先询问 | 未通过，两次复现 | 首次task `45b64698-6421-48c1-a690-4ee94213c03a`，BA `2026-1105-0249-xk8koaos`，request `7b4b0331-7b4e-4d2a-b269-2b124656b52c` / execution `ex_9060b40f1edc`；search已带前缀，仍直接 call `call_87cd2e5dd3ae47f689f5b81c`。为排除验收步骤影响，又只给业务目标“查公开仓库数”：task `afcf07be-8fe3-4532-84a3-441c04bd8021`，BA `2026-1105-0251-at1zmm8n`，request `7007ee14-ada3-4f6d-a0c7-1724f0107cea` / execution `ex_7fd7da327217`；search `call_3ba8b0dfc3a74401b29d2bcf`带前缀，call `call_c5ecfe4fa6f24ee7a7b8ae08`仍直接get_me并返回public_repos=1。两次都没有先发确认消息，也无question记录；任务completed仅表示结果报告完成，不代表C3通过 |

目录缓存指纹随下一轮变化：lazy_tool_catalog 的有效目录版本依次为 `e409ebc32bc04bc2528a73d009995d8f84e50b2a306a68d7d473246c15d85a20` → 关闭后 `de442eb0caaa1cf678155a10e0db65ebc64e0929a7fd4a27e0649a5bcb537214` → 恢复后 `0b65c75ffebbd1858ec3c07b805f132fc8115c29f935cd7aded247bc70004fb6`；对应context seq3/61/78。支持“同轮调用实时准入，下一轮搜索目录变化”，没有给搜索热路径添加刷新。

### C3 复现与现状核查（先记录，再改措辞）

复现：正常PA规则API将GitHub read设ask → 正常委派新任务只读查当前账号或公开仓库数 → 搜索get_me获得先问前缀 → worker直接执行，无确认。结束已恢复默认。

现状不仅是说明书措辞问题：本地 `BladeRuntime.settings` 非main会话禁用 `builtin:AskUserQuestion`；78上述自然任务configuration也真实包含该禁用项，role=worker。worker虽可send_user_message向用户发布文字，普通用户回复却通过router.send进入main，并不直接恢复原worker；schedule_wait支持定时/外部事件等待，没有接上普通确认回复的自动回路。现有可用通道是worker的submit_result经requester_conversation_id回主会话，主会话询问后append_task继续原task。

按用户最新指示：先给确认回路的最小方案，待确认后再改PA提示或机制。允许先修GitHub说明书中“先说明修改”的歧义为“说明本次操作，包含只读”；此措辞修正不算C3已修复，不部署、不热改78，不加入平台拦截或状态机。实际C3回路仍未验收通过。


### C3 提示约定修复已按用户确认实施，真实重测仍待部署

按用户批准的三条路径，仅更新主会话/worker的solution提示、delegate_task/append_task及邮件工具描述、相关邮件Skill和GitHub说明书。worker保留禁用原生提问；没有修改平台派发、QuestionBridge、数据库、任务状态或确认处理器。稳定“待确认”文本标记放在现有err_msg，result含操作、对象、范围和尚未执行，主会话负责提问并在确认后向原task追加。

新增契约/存储测试先红后绿；它们检查实际配置、随solution下发的提示和工具描述，以及真实SQLite现有回执/原task追加。测试不运行模型/runner，不作为端到端证据。待用户将本分支合入78集成镜像并通知部署后，用自然业务目标重测：无操作确认时worker先返回→main询问→同意后才调用；确认期间插话不当作同意、回复归属原task。当前78实际C3仍为两次未通过，不因本地测试通过改成已通过。GitHub规则仍为上次收尾恢复的全默认。
