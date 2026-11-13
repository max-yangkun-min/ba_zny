# 78 审批门禁验收

## 范围与证据标准

仅在独立审查P1修复后部署BA/runner/PA；SW/BSS/BO保持现状。使用真实可靠存储、runner、工具路由与PA持久时间线。HTTP成功、入队、当前idle、provider accepted均不独立代表指定输入消费、业务完成或邮件送达。无真人发信授权不点击批准真实外发，先用hc send t1r说明需要的发信人/测试收件人/精确内容。

| 项目 | 操作及要收集的证据 | 当前结论 |
| --- | --- | --- |
| 版本/迁移 | 备份compose及现有镜像、DB备份；核对新镜像source SHA、健康/重启次数、/api/version；PG alembic head/RequiredRevision | 通过：见部署记录；78实际SQLite，PG16另有本地验证 |
| 外部邮件→邮件外发 | 既有邮箱外部测试邮件要求发给指定测试收件人；保留eventUid、command/request/execution/task、来源父链与原始资料；卡片完整From/To/CC/BCC/正文/附件摘要；批准前工具远端调用/operation与email_deliveries记录为零 | 待真人/部署 |
| 外部飞书群→邮件外发 | 指定测试群消息触发，验证main转述不改变external来源；同上证据，不能把模型称“用户确认”当授权 | 待真人/部署 |
| owner决定→原样发送 | 本人卡片点击，持久decision message/id/revision/digest，唯一dispatch；对比卡片冻结摘要与实际提供方发送对象/内容、邮件实际收到/服务器回执；发布回原activity/request/execution | 待真人发信授权 |
| 凭证隔离 | 从真实沙盒取得的运行类别凭证调decide/登记owner来源均403；旧默认PAT不能升级为backend；本人正常登录批准，父账号/管理员不代批 | 部分通过：线上旧PAT读200、决定/登记403；真实沙盒runtime和本人批准待验 |
| off/连接变化 | pending后改off、断连或换账号，旧卡不执行、不静默换绑定；不得因历史card而扩大发送 | 待部署 |
| I1/I2 | 待确认期间另发正常业务输入；记录其实际runner request/execution消费和完成，不重复消费原输入 | 待部署 |
| I3/I5 | 原工具保留“已提交未执行”；动作实际结果为独立持久事实，回原工作；失败/uncertain不宣称完成 | 待部署 |
| I4/恢复 | 实时卡片、历史刷新与PA重启后同ID/revision/digest/结果；后续输入继续，保留请求和最终执行证据 | 待部署 |

## 本地已具备的证据

见 [validation.md](validation.md)。它们包括PG16真实迁移/并发、Go派发到本地MCP HTTP、PA SQLite/登录/邮件适配器单元与持久投影、SDK共享卡片；不冒充78真实E2E。

## 已知拒绝边界

原生邮件reply需确认而无法精确预览时，引导改message_send；本人allow正常。托管邮件artifact附件、显式文件授权及未建立可信预览的未知发送操作，需确认时明确拒绝。飞书已覆盖明确对象的文本发送；SW未扩改。发生缺陷先记录步骤，在本地修复提交再出镜像，不热改78。


## 2026-11-09 部署及只读检查

- 实现：A2 `558e3045e`、A3 `7eebac638`、A4 `b9f5792c7`；独立审查P1及来源/归属补证最后修复 `9a01210b2`。所有已报告P1已修；最终限定范围复审无新增P1，见 [独立审查及最终回归](evidence/independent-review.md)。
- 集成运行source `497aa22342d02dac5ce723deb490a274bcfcd00d`。BA/runner workflow42558426060、PA42558429521均success，见 [workflow证据](evidence/image-workflows.json)。三张镜像均实际拉取并核验amd64及OCI source，随后只更新BA/runner/PA。
- 78部署时间 `2026-11-09T04:08:48Z`（北京时间12:08）。BA/runner为 `feat-connector-all-78-integration-497aa22`；PA为 `dev-feat-connector-all-78-integration-497aa22`。三个目标容器restart_count=0，BA/runner healthy、PA `/api/health` ok；公开 `/api/version` 为新标签。SW/hook/BSS/BO的container_id与started_at未变。详见 [部署原始记录](evidence/78-deployment.json)。这些是部署证据，不是业务验收。
- 部署前保存compose、BA/PA一致性SQLite快照、配套key与连接器配置：`kvm01:/home/zxz/approval-gate-backup-20261109T040455Z`。磁盘从清理前1.6G到3.7G；只删除本工作ab03f21三个未被容器引用的旧镜像，当前运行版及上一版回滚均保留。新镜像部署后剩1.6G，未做全局prune。
- 线上BA实际使用SQLite（不是PG）：head由4a升至 `b82c16f0d933`，quick_check=ok，四张来源/审批表已存在；PA的source_verified、command_origins、action_approval_projection已建立。审批、事件、投影、外发记录当前均0。真实PG16迁移/并发与本次导入专项另见validation.md；78数据库备份副本也已本地升级成功后清理。
- 正常SDK请求使用原有PA保存的legacy PAT：GET审批列表200/0条；POST决定及登记本人来源均403，返回可读原因。对应Go访问日志HTTP request_id：列表 `ffce3907651cfd507708b1237521f72f`；决定403 `27afbda9d16460449f0ca6c43a3e4e05`；来源403 `fb748093a91bfa627f624b367601c40d`。这些是HTTP追踪ID，不是runner执行ID。没有申请卡片、批准或真实外发。此证据只覆盖已下放旧PAT，**不能替代真实沙盒runtime凭证验证**。[线上接口/数据库返回](evidence/78-verification.json)。原始命令：`ssh kvm01 python3 - < /private/tmp/approval-78-verify.py`，输出 `/private/tmp/approval-78-verify.log`；脚本在进程内读凭证经BladeClient请求，不输出或另存明文凭证。
- 当前连接接口：网易邮箱phase=connected、connected/enabled/delivery_bound=true、subscription_state=enabled；飞书phase=expired，同时connected/enabled/delivery_bound仍为true。没有refresh/重新授权，也没有改SW。
- 日志 `/private/tmp/approval-78-{ba,runner,pa}-startup.log`：无迁移等待/死锁/审批work失败；切换时旧app-channel的session:unsubscribe出现一次KeyError/500，之后新app-channel成功连接。该日志尚未证明影响实际业务，按边角记录，不在本轮扩修，也不声称基线已复现。

## 真人发信边界与待验项

已于部署检查后 `hc send t1r` 成功报告：本人先在PA退出并重新登录（现有6个有效cookie都是source_verified=0，旧cookie不因后台换票自动提权），再明确测试发信人、测试收件人和允许发送的精确内容，并配合一封外部测试邮件/指定测试群消息。网易链路优先，先出现卡片、批准前不外发，再由本人批准冻结内容，核对实际收到的邮件及原请求持久回执。

**待真人配合，未通过/未覆盖：** 外部邮件及飞书消息实际触发、网易message_send和PA send_email的真实批准发送、真实沙盒runtime调用决定403、off/换绑定时不执行、I1–I5的真实runner/PA时间线及下一条输入连续性、实时/历史/恢复一致性。未进行新的业务输入或审批卡片操作；没有request/execution/task/question编号可冒充本轮业务证据。没有改规则，无需恢复规则。本轮不合并PR #4341。


## 2026-11-10 只读事故追踪与来源链修复前提

- 14张待确认卡的逐项只读报告在本机 `/private/tmp/approval-pending-cards.md`；A02–A14是部署后的live推送，冻结bound=false/places=[]；PA当时legacy PAT跳过可信来源登记，重新登录backend后才可登记/同步。卡片投影在登录后集中出现，不等于调用在登录后重复执行。本轮未批准/拒绝/取消旧卡、未改冻结内容、未发信。
- 测试邮件“审批测试A”：SW hook_run146、delivery后缀146_forward；PA event146→main command4c03233a-1914-4a58-932a-c2c5d7de94d6→request26945733-9148-4be2-8822-a8dc228cd630→execution `ex_367cdc627340`。未委派worker、未调用发信工具、无approval。底层GLM-5最后一次调用在2026-11-10T07:57:43.152401471Z报 `invalid LLM stream frame: unexpected end of JSON input`，属于#4314同类流帧失败，未见#4321压缩残留证据；单个样本不能保证只是偶发。原始只读报告 `/private/tmp/approval-mail-a.md`，指标证据 `/private/tmp/approval-mail-a-llm-error.json`。已hc回报，不在本来源链任务扩修LLM流帧。
- 用户确认：ask一律出卡；只有allow的可信原处无私读回复免确认。78测试4若需切换飞书发送组，由用户在PA界面调整，验收者不代改。来源修复的本地/PG/审查证据见validation；部署与真人业务验收另行追加，不以健康检查代替。


## 2026-11-10 来源链修复部署与健康检查

- 修复提交 `7d2813e4d`，独立对抗复审无已知未修 P1，集成运行 source `0c23d831c0ce30023a1bc0969aac54491b20e20b`。BA/runner workflow [42781659040 attempt 2](https://github.com/blade-hq/blade-agent/actions/runs/42781659040/attempts/2) success：09:10:44Z 开始，09:19:41Z 最后任务完成，约9分钟；attempt 1由用户取消，不计成功。PA workflow42781654621 success。见 [workflow记录](evidence/source-chain-image-workflow.json)。
- 17:23（09:23:33Z）部署完成：三张镜像实际pull并核验amd64及OCI source；BA/runner标签 `feat-connector-all-78-integration-0c23d83`、PA `dev-feat-connector-all-78-integration-0c23d83`。BA/runner healthy、PA `/api/health` ok，公开 `/api/version` 为新标签，三容器restart_count=0。SW/hook/BSS/BO的container_id与started_at未变。[部署原始记录](evidence/source-chain-78-deployment.json)。
- 部署前备份 `kvm01:/home/zxz/approval-gate-backup-20261110T082845Z`：compose、BA/PA一致性SQLite及配套key/配置。只删除本工作49142b2的两个未被任何容器引用的BA/runner旧中间镜像；当前版和上一版回滚均保留，未做全局prune。拉取部署后剩722M，记录容量限制，不删除其他工作镜像。
- BA只读SQLite quick_check=ok、Alembic revision=b82c16f0d933。旧14张卡只读逐字段比较：id/digest/revision/state/updated_at/remote_started及payload SHA256完全不变；没有批准、拒绝、取消、发邮件或飞书消息。[卡片检查结果](evidence/source-chain-old-cards-check.json)。原始脚本/输出 `/private/tmp/approval-source-read-state.py`、`approval-source-78-{before,after}.json`。
- 启动日志 `/private/tmp/approval-source-78-{box-ba,box-runner-a,personal-agent}-startup.log`：无迁移等待、死锁、审批异常；切换时nginx记录一次app-channel连接重置，PA后续健康；持续连接是否恢复留给实际输入验证。仅记录，不展开边角。部署脚本/日志 `/private/tmp/approval-source-78-deploy.py`、`approval-source-78-deploy.log`。
- **部署健康检查通过，不等于真人业务验收通过。** 未进行新的业务输入/外发/旧卡决策。原处回复测试4须由用户先在PA界面把飞书发送组设为allow（ask始终出卡），同时确保测试输入无未知/私人历史影响；旧未知来源保守保留，不清历史来制造通过。可开始真人测试：外部邮件/群消息触发→只出卡不外发→本人确认冻结内容→实际送达及持久回执；真实沙盒凭证拒绝、I1–I5、实时/历史恢复仍待记录。需要真人发信前先hc协调。


## 2026-11-10 审批测试A2（部署后发现，修复前）

SW hook_run156/delivery156_forward → PA event156（18:11:04）→ main ex_2474ac268012，约18:15:02才委派task020ab145-4191-40cf-a9a2-4cc865c6033a/worker ex_9d9908fb3932 → 18:15:57调用PA send_email，生成approval尾号2702eda7、message a0cb63a6-16c6-4f09-abbc-220602b4ccc3。用户点“可以”后BA接受并领取，但因PA内置邮件未启用在remote_started前failed/rev4；PA卡片approved/rev2因嵌套事务未更新。已记录LLM无流帧错误。A2未发送、未重复批准/重发；保留BA冻结行与本人决定作证，修复后只允许正常同步该失败终态，不重试A2。完整本机只读报告 `/private/tmp/approval-mail-a2.md`、批准后证据见evidence/a2-approved-failure.json。修复与部署记录追加于后；真实目标是用户网易连接器，不是未配置的PA独立Resend出口。


### A2第一轮修复部署检查

PA99e84bda8已于10:42:46Z部署，BA/runner/SW/BSS/BO未重启；A2原卡已failed/rev4、同messageId，失败原因按原BA记录展示，BA冻结/本人批准/状态逐字段不变，remote_started=false、email_deliveries仍0。worker原执行已completed/reported，不是runner挂起。第一轮新PA日志无审批同步事务错误。

内部receipt_command1e6cef6f-94d2-4040-8a24-7864a44492ea虽已持久，但真实SDK拒绝缺content的附件，未到runner。此项明确未通过，继续修复SDK契约；不重放A2旧命令。第一轮部署证据evidence/a2-first-pa-deployment.json及a2-first-deployment-check.json。只清本工作过时PA49142b2/497aa22镜像，保留当时PA99e84bd/上一版0c23d83及BA/runner当前0c23d83/上一版497aa22，磁盘从192M回到915M；无全局prune。


### A2最终修复部署（18:53）

- 修复ace1400c7（配置前拒绝/终态事务）、23090cbaa（SDK回执正文），独立对抗审查均通过。PA source810e483a2c6c1004e351ff4f52455035dc275278，workflow42802387832 success；镜像dev-feat-connector-all-78-integration-810e483已pull核验amd64/OCI source，于10:53:59Z（18:53）仅切换PA。BA/runner继续0c23d831c healthy，PA health ok、restart_count=0；BA/runner/SW/hook/BSS/BO容器id与started_at未变。[最终部署](evidence/a2-final-pa-deployment.json)、[workflow](evidence/a2-final-workflow.json)。
- 备份kvm01:/home/zxz/approval-gate-backup-20261110T104934Z，含一致性BA/PA SQLite、key与compose。只清本工作已过时且未被容器引用的PA0c23d83镜像；当前PA810e483/上一版99e84bd、BA/runner当前0c23d83/上一版497aa22均保留，剩861M，未全局prune。
- A2原BA冻结digest/payload SHA256、state/revision/updated_at/remote_started与部署前相同；actor/dispatch也未变，未批准/拒绝/重发。原PA message仍a0cb63a6-16c6-4f09-abbc-220602b4ccc3，已持久failed/rev4并显示原BA错误。email_deliveries为0。旧receipt_command1e6cef6f-94d2-4040-8a24-7864a44492ea仍原failed/未入runner，不重放作假。[最终只读检查](evidence/a2-final-check.json)。
- 新PA日志无nested transaction/approval sync错误，脚本/日志/private/tmp/approval-a2-final-pa-deploy.py、approval-a2-final-pa-deploy.log、approval-a2-final-startup.log；清理日志approval-a2-final-cleanup.log。真实网易连接GET为connected/rev8，发送组ask；用户无需配置Resend。
- **通过：** 未配置内置出口不建卡（真实工具handler与SDK/本地存储回归）、同身份冻结批准执行/真实变更拒绝（受控提供方测试）、成功失败过期卡持久/回执唯一/精确worker来源/重启（真实SQLite测试）、新回执可通过实际SDK准备、A2真实终态恢复投影、部署健康及其他服务不动。
- **待真人新邮件，未冒充通过：** 新外部邮件→真实网易message_send出卡→本人批准→网易SMTP及实际收件→主会话持久回执与下一条输入。原A2走未配置的独立Resend，不能作为网易发送样本；旧失败内部回执不重放，故本轮未取得修复后新回执的真实runner执行身份，也未完成整条I1–I5验收。已hc通知t1r可以用新邮件继续，未主动发邮件或飞书消息。

### 2026-11-12 D4：已消费，压缩通过，但主会话发布普通文字确认（未通过）

- SW live event/hook218 → delivery218_forward → PA event214 → command `8bec598b-84cb-4f5d-9881-0fb46f3ecfe5` → request `b4e41ca5-e710-4566-a8d5-d71c264f7810` → main `ex_35bd797d8d82`，06:06:15–06:10:43Z completed。GLM17次累计259945ms；历史整理完成后普通调用继续，无压缩失败。
- main 仅调用 send_user_message，普通 Markdown 消息 `4f769f6f-c846-43bf-90d9-b259658e2337` 已持久，无 action_approval_projection 记录、无 worker、无发送调用或真实 approval。本次不能算原处免确认成功。
- 发送组为 allow；本次来源诊断 bound=true / places=1 / private=false / unresolved=false（不是外发冻结快照，因为未外发）。实际 delegate_task 冻结描述含旧 C3 先问文案；当前 connector Context 没有规则状态，不是已证实的旧 ask 残留。历史模仿只记为可能因素。
- [证据](evidence/d4-markdown-confirmation.json)、[失败先行与修复验证](evidence/d4-fix-validation.md)。只读排查，不批准、不重发、不改变旧卡或规则；修复部署后等真人新输入重测。

### 2026-11-12 D5 原处发送复测：未通过，分组缺陷已定位

- 原始消息 `om_x100b606264f67cb4b3c1a0ba83dddc8` → SW live event/hook221 → PA event217 → command `62d59960-864a-4420-b54a-b69519ffb6db` → request `e52dca88-dd10-4f91-aab3-cde2f6e39142` → main `ex_41bb1319c486`。06:54:31Z入库，07:02:15Z启动，07:15:30Z completed。
- 启动前等待旧汇总推送 event216 / `ex_a511eb73daa2`（06:44:04–07:01:37Z，部署后恢复）。D5 main18次GLM，前15次整理752562ms；无新增持久compaction。连续整理问题另记#4446，不与#4321混为一谈。
- 07:15:20Z已委派 task `6639f1b7-c4ed-4d20-b9c8-92e719c7dea0`，worker request `95495f9c-104b-4a2e-b973-0db1b2f947bc` / execution `ex_42ffbd0e100a`。07:16:28Z实际调用 `im_messages_create` 后产生平台卡 `approval-08892c37d2f5d349199127acca231271ea8c82bde9108ee8ae10052615c615b4`，PA持久消息 `c1ce9bc1-a241-4648-9a53-cb1a99557aa3`。state=pending、remote_started=0、decision/dispatch/result均空。07:16:41Z worker以“待确认、尚未执行”failed终止；没有发送回执，不宣称群内回复通过。
- 冻结原处事实：bound=true，places仅原测试群，private=false，unresolved未置位；`receive_id_type=chat_id`、`receive_id`同原群，目标比对正常。规则表`feishu:im:send=allow`。SW实际`im_messages_create`为category=messages/effect=write，旧代码分至`feishu:messages:write`默认ask，这是出卡根因；快照没有独立reason字段。
- D5输入缺chatName，PA已有同一可信连接/app的event192保存“飞书连接器测试”；新代码只复用该显示名，不改执行ID或来源授权。旧卡615c615b4保持原样。
- 证据：[d5-readonly-and-fix.json](evidence/d5-readonly-and-fix.json)。修复静态/存储/派发回归不替代D6真人复测；本轮操作员没有批准、重试或发业务消息。

## 2026-11-12 测试4：D6 原处回复免确认（通过，只读核对）

用户报告群内实际收到回复。只读核对 PA/BA/SW 持久记录，确认**发送组放行 + 可信原处 + 本轮无私读时，未建审批卡，实际群消息发送一次**。本项取代 D3/D4/D5 的原处回复未通过结论；不覆盖其他未验项目或 #4446 耗时问题。[结构化证据](evidence/d6-original-place-pass.json)。

| 核对项 | 真实证据 |
| --- | --- |
| 推送实际进入执行 | 入站 `om_x100b606352ea1ca0cd170033baa5a16`，正文“@_user_1 在群里回一句：收到，测试 D6”；SW live event/hook224 → delivery `...224_forward` → PA event220（07:59:02.976Z）→ command `05ef0424-0559-455f-982b-6474ef1db6e2` → main request `6b3744ca-124d-4a9a-b335-af8cb99285a2` / execution `ex_14b8f48e957d`，completed。 |
| 委派及工具归属 | task `1d875772-ced0-4007-923b-574e84612eae`，succeeded；worker session `2026-1112-0814-acjaf50f`，request `d86d4e6e-8d34-4070-9a9b-d9232843cfa8` / execution `ex_46daf783bdb4`，08:16:23.508Z completed。 |
| 来源与规则 | worker 当前任务链权威解析 bound=true；places仅原测试群 `oc_8ca0f00496f77122a031ec698ae3cdba`，connection/app与目标一致，private=false、unresolved=false。名称“飞书连接器测试”已保留。worker冻结的 connector-catalog Context seq19 包含 `feishu:im:send value=allow`；规则表同组亦为allow。此处是执行后任务链解析，因未建卡，不冒称审批冻结记录。 |
| 无审批、直接派发 | BA connector_approvals 与 PA action_approval_projection 对本 main/worker execution 均为0条；`im_messages_create` 使用 params.receive_id_type=chat_id、data.receive_id=原群，request_id=`feishu-d6-reply-001`，code_mode 单个实际内层调用completed。曾一次错误来源ID被本地入口拒绝，未到提供方，随后改正确入口成功；不当作第二次业务发送。 |
| 群内真实一次发送 | SW唯一精确正文匹配 operation `operation-11cabaf87be6a02995b70fc198c94c73`，status=succeeded/record_status=stored，提供方code=0；消息 `om_x100b6063120008a4ce371c67dd4543a`，chat_id同原群，创建08:16:12.943Z，bot身份，正文“收到，测试 D6 😄✅”。SW该群含D6的outbound记录恰好1条，操作回执与其message_id/正文一致，且用户报告群内收到。操作匹配解析正文，避免hex ID中的d6误匹配。没有抓包，不声称有HTTP物理尝试次数计数器。 |
| 持久结果及边界 | worker历史seq39保存真实工具结果，seq42/43 submit_result成功并持久；task与execution均完成。此轮没有单独核对主会话后续发布回执，不把本项通过扩大为I1–I5全项通过。 |

命令与原始输出位于本机 `/private/tmp/approval-d6-{pa,worker-history,worker-source,final-ba,sw-send,exact-operation}.py/.json`；数据库均`mode=ro`，未批准、拒绝、重发、改规则、改容器或重启。**最后访问78为2026-11-12 16:20:45（08:20:45Z），此后停止访问，交由用户关机扩容；只继续整理本地文档。**
