# PA 单管家实现与真实验收 · 2026-11-03

任务：[#4236](https://github.com/blade-hq/blade-agent/issues/4236)，取代 [#4234](https://github.com/blade-hq/blade-agent/pull/4234) 的目标负责人、Whiteboard 和目标专用轮询。基线为 `pa-v2610.0.0-beta.63`，本次只在 `feat/pa-single-manager` worktree 开发，不创建 PR。

公开入口为 [box PA](https://pa.ly.bladeai.com.cn)，SSH 身份实际核对为 `ly-box / ly`。未操作 prodapp、b52。固定 `deepseek-4.1-flash`、high、thinking=true；所有用户要求从真实网页输入框提交，澄清也用日常话，不向智能体交代工具或实现步骤。外部事件使用受控虚构客户消息，经真实 SuperWork Core → Python Hook → 持久 outbox → 公开 PA → BA runner。

原始记录：box `/home/ly/large-artifacts/pa-single-manager/`，目录权限 700；本机同名 `~/large-artifacts/pa-single-manager/` 是操作暂存副本。Cookie、推送地址、完整请求和业务数据只保留在私有目录，不提交本仓库。

## 实现与硬性约定

| 约定 | 实现位置 | 验证与结果 |
| --- | --- | --- |
| A1 两种角色 | `solution/solution.yaml`、`solution/roles/{main,worker}`、`server/{blade,config,tools,store}.ts` | 删除 goal/proactive 角色目录、工具集、send_to_main、Whiteboard 全链路及 proactive_state；现有 title/display 是内部非智能体提示词维护入口，不产生第三份角色提示词。box 清理旧负责人及协调表，目标业务字段保留，外键检查为空。 |
| A2 目标账本 | `server/goals.ts`、`tools.ts:delegate_task`、`engine.ts:reconcile`、`web/Goals.tsx` | 青禾目标保存完整背景、金额、期限、结论、下一步和等待；PDF/HTML/Excel worker 的任务带 goalId，结果和成果进入该目标。调整目标不新建负责人。 |
| A3 等待驱动 | `server/{schedules,attention-settings,background-input,event-subscriptions}.ts` | 无具体等待才保存兜底 schedule；时间、事件和回执最终进入 main。启用目标订阅原子创建/复用无截止时间的等待，命中沿 satisfy 关闭；目标专用 engine 循环已删除。两个独立目标同刻到期共用一次执行；在途、未满足等待、免打扰均有代码跳过证据。 |
| A4 用户优先 | `engine.ts:process/settleLedger`、`tools.ts:execute` | 用户独立优先投递，背景等待；已冻结请求不重新合并，打断后携带原动作来源、已发布内容和最新账本继续。实际插话先获回答，背景继续后无重复发布。另修复压缩期间 ACK 后尚未消费的用户输入被旧原生问题挡住的真实缺陷，见失败记录。 |
| A5 自动 Context 与只读 | `goals.ts:context`、`delegation.ts:delegationContext`、`memory.ts`、`input-time.ts`、`mod-store.ts`、`device-context.ts` | 自动提供目标结论/下一步/等待、实际安排与订阅、最近结果的一句话、在途任务、记忆、时间和 Mod。完整文件、工作输出和历史按需查询。真实采购表问题直接使用 Ls/Read，回答 ¥280.70，未委派。管家仍禁用 Bash、写文件、浏览器和 code mode。 |
| A6 缓存与历史 | 上述 Context contribution、`background-input.ts`、SDK/BA 既有 ContextProjector | 使用稳定 id 与 diff，资料追加在当轮输入；不动态拼入 system prompt，不删除历史中间的后台轮次。实际首次 snapshot 失败已保留，复验六份自动资料均为 diff；压缩后 pa:goals 出现 rehydrated。 |
| A7 模型窗口阈值 | `engine.ts:compactIdleMain` | `min(256000, context_window × compaction_ratio − 16000)`；比例缺省 0.75。实测窗口 128000，阈值 80000，低于 BA 自动阈值 96000；固定余量解释写在代码旁，无新环境变量。 |
| A8 薄提示词 | `solution/roles/{main,worker}/AGENTS.md.j2` | 仅两份角色提示词，main 负责决策、委派、验收、沟通与通用目标推进。订阅的真实状态核对、持久保存及目标指代均为通用约定，没有客户名称、验收样例或场景专用分支。 |
| A9 展示与输入 | `web/{Goals,App}.tsx`、`router.ts:send` | 去掉 Whiteboard；列表优先展示最新结论，详情不再同时展示过时成果摘要。目标页提示“关于这个目标”，实际请求只附 goalId，仍进入同一 main。普通中间输出留在 Debug，时间线保留持久发布与原生问题。 |

跨层触达 I1–I5：输入消费和重试、持续输入、工具和附件持久发布、实时/历史/恢复终态、原请求/执行/问题归属。沿公开 SDK 与现有 BA runner 实现，不在 PA 另建执行循环。SDK/BA 本次未改协议；共享工具装配与真实 Go runner 闭环补跑，内置 Web/扩展的共享实现未另写副本。Python 未改，无新增 event loop 热路径。

## 日常语言场景

| 用户原话 | 实际观察 |
| --- | --- |
| “钱的事别忘了啊” | 使用已有目标，无重复目标、无新负责人；复验保存结论与等待。 |
| “下个月我想把青禾那笔钱收回来，帮我盯着点。之前说的那两家先不管。” | 暂停原两家回款，新建青禾目标；问金额、卡点及希望怎样推进，没有擅自外发。 |
| “就三万六那笔，十二月十号前……先帮我整理一下该问对方什么，别替我发。” | 更新金额、期限和授权范围，给出问题清单；后续只按请求制作可下载文件。 |
| “把刚才那几句整理成一页能下载的清单……” / “再给我做份可编辑的表格版……” | 真实 worker 发布 PDF、HTML、Excel；下载均 HTTP 200。PDF 为一页 A4；Excel A1:D10，6 条问题，回答/日期格为空，金额 36000，原文件回读通过。 |
| “还有件事……这周五下班前……车费报销……明天提醒我一下” | 独立报销目标、实际未来安排、结论与等待保存；金额不明确保持“三百多”，未编造票据。 |
| “客户那边有回音就跟我说，别的别烦我……” | 首轮及两次重放的缺失保存保留。修复后的同句重放保存订阅和关联等待；闲聊被过滤，改期回音唯一发布。 |
| “那个怎么样了？” | 结合最近回音回答青禾 12-06 付款，并说明报销等票据。 |
| “诶我问你个事，今天星期几？” | 背景运行时插话，4.389 秒后先回答星期二，再交代提醒；原背景继续后无重复消息。 |
| “我上次那个采购表里一共多少钱来着？” | main 实际 Ls/Read 查文件，回答生鲜 144.60 + 日用 136.10 = 280.70；没有 worker。 |
| “算了先不管了。”（从青禾目标页进入） | 首次追问、重放队列卡住、恢复后误停全部目标均保留。修复选择范围后，同句因紧接反向改口而再确认一次；日常话回答“对，青禾先停，另外两件照旧。”后只停青禾。报销/零花钱仍 active；新回音在代码层 1ms 丢弃，usage=null，无命令。 |

桌面与 390px 目标页、刷新、结论/等待和成果展示均由真实浏览器检查；无 Whiteboard、无水平溢出。初次在故障重启窗口截图未加载完成不算通过，后续等待成果与动态实际加载后复验。原生桌面与 Android 实机未测。

## 组合验收与持久身份

| 场景 | 证据 | 结果 |
| --- | --- | --- |
| 1 两目标同刻到期 | `merged-after-compaction.json` | 两份实际 14:25 安排，schedule_runs 为 `11eb98b5…`、`78050615…`，都关联 command `a8653504…`、execution `ex_64af6991c78c`；青禾、报销各一条提醒，各自 goal_check 写回。没有把“两件事共用一份安排”的首次操作冒充此验收。最终单 contribution 批次实现另用已存安排做工程时钟复核：零花钱/报销共享 command 61ba2e62…、execution ex_8a2ac6277cbb completed，两个 continuation 分别在 07:36:51/58 UTC 写回；模型正确识别报销重复，不再次发布。原安排启停和 next_at 随后恢复，见 final-merge-{before,progress,proof}.json。 |
| 2 在途无新结果代码跳过 | `skip-in-flight/{before,after}.json` | 真实 Excel worker 在途，受控推进已保存检查的到期时间；记录 work_in_flight，main 命令列表前后相同。检查时间随后恢复。 |
| 3 唤醒期间插话 | `interrupt/`、`restart-due/settled.json` | 原背景 `ex_4c47fde05c33` 中消费用户输入；原背景源标记 interrupted，用户源 completed；续接 `ex_af9572b44f37` completed，未重复安排或发布。 |
| 4 压缩后唤醒 | `compaction.json`、`main-probe.json` | 真实 BA 手动压缩事件记载 70618→28420（前后 full prompt tokens 同口径；即时 ContextStats 的 12540 不作压缩后 full prompt 比较）；14:25 唤醒时目标 contribution 为 rehydrated，两个目标仍按账本正确推进，没有负责人会话补充上下文。 |
| 5 跨停机到期与已处理不重放 | `restart-due/{restart,settled}.json` | 06:17:48 UTC 停止，06:18:02 启动，原 06:18 到期记录只领取一次；续接没有新增 schedule_run 或重复提醒。当前构建另作已处理重启复核：10 条 schedule_runs、213 条发布、274 条命令不增；随后“现在几点了？”的原输入由 runner 完成且唯一发布，未新增 schedule_run。见 final-restart-{before,after}.json 与 final-next-input-proof.json。 |

未满足等待和免打扰另有 box 证据 `skip-waiting.json`、`skip-quiet_hours.json`：用受控到期时间与临时免打扰设置触发代码判定，不调用模型，main 命令数不变，设置和原安排恢复。这些是明确标记的工程时钟/故障控制，不伪装成日常用户的额外指令。

## 首次失败与修复

1. 首次六份自动资料仍有旧 snapshot：`goal-reference/` 保留；改为 diff 后 `goal-reference-replay/` 复验，不删除旧轮次。
2. 首轮目标创建/修改未 goal_check，时间安排未携带目标：保留 `create-goal/`、`goal-details/`。明确目标推进收尾约定；安排/订阅显式选择关联目标，独立事项为 null。后续目标与两份 14:25 安排均正确写账本。
3. 目标订阅缺少关联等待，以及从无订阅起点重放时仅口头说“照旧”：保留 `subscription-first-failure.json`、`subscription-replay-first-failure.json`、`events-subscription-replay{,2}/`。先核对实际 runner Context 确已注入，再修复通用订阅工作方式、自动注入真实安排/订阅，并让目标订阅与等待原子保存。`events-subscription-replay3/` 同句原话实际保存；`events-fixed-proof.json` 留存真实过滤与唯一发布。
4. 目标页选择后仍多问一次，第一次暂停未直接完成，保留 `pause-goal/`，不计为首次无追问成功。重放时另发现压缩期间已 ACK 的输入仍 pending，旧问题继续阻塞，见 `read-state.json`：原请求 `494e21d6…`、队列项 `qm_7349dd8f9d25`、executionId=null。修复只在 SDK 确认该原请求仍 pending 时保留用户输入需求，使用原生 stop 解除原等待，保留原请求，不重发；补对应回归及 Go stop/queue 契约验证。原请求不变，恢复后以 ex_337ea7bea98d completed，见 ack-recovery-proof.json；但它把含糊指代理解成全停，误停报销和零花钱，不能算业务通过。补充明确的当前目标 Context、未选择时清除旧选择、原生回答保留原目标范围；用户用日常话恢复另外两件后重放，最终只暂停青禾，见 pause-goal-fixed{,-answer}/、pause-goal-fixed-state.json。该重放再次遇到运行中自动压缩，原输入自动继续，未重发。
5. 最终页面检查发现模型把内部编号、字段和修订号写进结论；补上所有目标展示内容使用业务语言的通用约定。日常输入“目标里那些编号我看不懂，写成我能看懂的话，别改原来的安排。”后 main 更新三件事的说明与结论，安排时间和启停没有变。另发现 PDF/HTML 由 worker 生成、管家发布后，目标成果列表只显示 Excel：修复从持久工作来源汇总发布附件，单一目标来源才自动归属，多目标来源不猜；最终网页实际显示三份成果。首次页面保留 ui-before-final-fixes/，修复后 ui/、business-wording/；artifacts-check.py 留存原动作附件引用缺口。
6. 验收脚本首次读取了错误数据层目录、曾在 worker 结束后才试图观察在途状态、原生多题卡片脚本未完成逐题操作、截图碰到有意停机窗口：单列为夹具/观察失败，不当成产品通过或业务失败；用户后续仍使用日常输入，首次业务执行记录保留。

## 度量

同句预算调整使用相同模型、相同两本业务数据，前置预算分别为 75→70 与 65→70；不是全新隔离样本，不能据此声称总体提速。耗时从 PA 请求入库到首个持久发布、到相关真实 run_end；模型轮数按物理执行、去重后的模型消息统计，包含工具轮，不把一次执行当作一次调用。标题辅助调用另列，事件语义过滤另列。

| 同类场景 | #4234 首次回复 / 完整结束（秒） | 单管家 首次回复 / 完整结束（秒） | 模型轮数 / 工具调用 |
| --- | --- | --- | --- |
| 同句预算改为 70，重新核对、两账本分开 | 23.088 / 67.247 | 47.863 / 74.203 | 26 / 21 → 18 / 16；各另有标题辅助调用 1 次 |
| 暂停一个目标，其余继续 | 10.073 / 12.149（11-02 第二次“说明会先暂停，回款的事继续。”） | 26.734 / 28.915（澄清“青禾先停，另外两件照旧”这一条） | 4 / 3 → 6 / 5；新版本此前还有追问，不能隐藏 |
| 表格事实核对 | 11.609 / 392.244（豆腐数量纠错，包含修改交付） | 12.707 / 14.688（只读采购总额） | 25 / 24 → 4 / 3；旧有 worker，新 main 直接读。任务量不同，仅说明路径差异，不作速度结论 |

**预算同句模型轮数减少 30.8%，完整耗时反而增加约 10.3%。没有证据承诺整体提速。** 暂停场景也没有提速。读表直接回答去除了委派，但旧样本还要求修改文件，不能把 392→15 秒当成等量性能收益。

本次主要输入的调用与耗时（首次持久回复 / 最后相关物理执行结束；等待提问和失败另注明）：

| 原始记录目录 | 首次 / 结束（秒） | 模型 / 工具 | 说明 |
| --- | --- | --- | --- |
| goal-reference/ | 4.673 / 7.043 | 2 / 1 | 首次未写检查结论 |
| goal-reference-replay/ | 5.518 / 13.135 | 3 / 2 | 修复重放 |
| create-goal/ | 40.458 / 118.58 | 7 / 12 | 首次停在原生追问；结束值包含等用户回答，不是即时完成 |
| goal-details/ | 24.499 / 45.323 | 7 / 7 | 自然回答金额、期限、授权 |
| artifact/ | 33.7 / 197.639 | 33 / 32 | PDF/HTML，含 worker |
| spreadsheet/ | 13.408 / 167.966 | 27 / 26 | 可编辑表格，含 worker |
| second-goal/ | 24.622 / 33.13 | 7 / 8 | 报销独立目标 |
| events-subscription/ | 50.642 / 57.168 | 6 / 5 | 首次缺少等待 |
| events-subscription-replay/ | 42.485 / 44.804 | 8 / 7 | 未实际保存订阅 |
| events-subscription-replay2/ | 8.522 / 11.11 | 2 / 1 | 仍口头承诺 |
| events-subscription-replay3/ | 18.447 / 20.902 | 5 / 4 | 实际保存订阅和等待 |
| ambiguous-status/ | 4.488 / 7.174 | 2 / 1 | 按上下文报告 |
| interrupt/ | 4.388 / 9.568 | 3 / 2 | 先答用户；背景恢复另见组合验收 |
| readonly/ | 12.707 / 14.688 | 4 / 3 | main 直接读 |
| pause-goal/ | 7.106 / 未完成（追问） | 1 / 1 | 首次只追问，业务未完成 |
| pause-goal-replay/ | 1115.435 / 1126.857 | 15 / 14 | 包含卡住/修复等待，恢复后误停其他目标 |
| pause-goal-fixed/ | 59.926 / 未完成（追问） | 1 / 1 | 运行中压缩后追问，业务尚未完成 |
| pause-goal-fixed-answer/ | 26.734 / 28.915 | 6 / 5 | 澄清后只暂停青禾 |
| post-restart/ | 5.144 / 7.201 | 2 / 1 | 重启后下一条输入完成 |
| business-wording/ | 48.569 / 51.213 | 9 / 8 | 三件目标改为业务表述，安排不变 |


缓存比例按 BA `_usage.prompt_tokens_details.cached_tokens / prompt_tokens` 加权；调试期间提示词/配置多次更新和场景材料不同，整段缓存比例只是观测值，不是可归因的性能对照。原始计算为 `run-metrics.json`、`{baseline,current}-metric-store.json`、`analyze-metrics.py`、`metrics-summary.json`。

自然日采用上海时区 2026-11-03。旧段为 00:00–13:57（最后实际调用 12:00），新段为 13:57–15:44:30；没有连续跑完 24 小时。只统计真实记录，不外推一天总成本。唤醒按目标收到的逻辑输入计；合并的两个目标各计一次目标检查，物理 main 只执行一次；被打断后续接不重复计。用户输入不计自主唤醒，worker 回执单列。

| 目标 | #4234 兜底轮询 | 单管家自然到期 / 命中事件 / 回执 | 工程时钟到期 | 代码跳过 |
| --- | --- | --- | --- | --- |
| 原两家回款 | 3（08/10/12 点） | 0 / 0 / 0（已暂停） | 0 | 0 |
| 零花钱 | 3（08/10/12 点） | 0 / 0 / 1 | 1（与报销合并） | 0 |
| 青禾 | 基线无此目标 | 2 / 1 / 2 | 0 | 1 在途任务；另有 1 条暂停后外部回音在过滤前丢弃 |
| 报销 | 基线无此目标 | 1 / 0 / 0 | 1（与零花钱合并） | 2（未满足等待、免打扰各 1） |
| 说明会 | 0（已暂停） | 0 / 0 / 0 | 0 | 0 |

新段兜底模型轮询 **0**，上述到期与事件按具体条件触发。首次“关注客户回音”失败期间还有 1 次无目标订阅的默认事件唤醒，单列保留；不能挪到成功过滤组。旧实现没有记录代码跳过，**旧跳过次数未采集，不能填 0**。记录及分类为 wake-source.json、wake-metrics.json；工程控制 3 次 skip 与 2 目标重放均不冒充自然发生。

| 统计 | #4234 观察段 | 单管家观察段 |
| --- | --- | --- |
| 模型调用（不含标题维护，语义过滤另计） | 1116（main 221、goal 104、worker 791） | 228（main 180、goal 0、worker 48） |
| 输入 tokens / 缓存读取 tokens | 86,554,977 / 83,388,032 | 17,093,876 / 16,265,216 |
| 加权缓存读取比例 | 96.34% | 95.15% |
| 压缩次数 | 6：main 自动 3 + 手动 1，goal 自动 2 | 3：main 自动 2 + 手动 1 |

新段两次自动压缩分别 117109→31576、132051→30325；手动一次 70618→28420。第二次自动压缩发生在最终暂停重放前，已覆盖压缩期间接收用户输入后的继续消费。空闲检查仍沿用两小时，不能声称降低阈值消除了运行中压缩。事件成功过滤组的闲聊/相关回音共 2 次语义过滤，暂停后回音为纯代码跳过；首次失败过滤另见原始事件记录。整段工作负荷、时长不同，缓存比例略低，不能声称缓存收益或总成本降幅。


## 代码验证与部署

实现提交：`018107250`（单管家）、`2bfedbbbf`（实际状态与订阅等待）、`2661b03d9`（完整后台批次）。`281e87a54`（原输入恢复与目标范围）、`dad16c433`（管家发布成果的目标归属与业务表述）。本文收尾提交见分支记录。

```sh
(cd apps/personal-agent && ./node_modules/.bin/tsx --test --test-concurrency=1 tests/*.test.ts)
npx --yes pnpm@10.33.0 --dir web --filter @agent/personal-agent build
BLADE_PA_CYCLE_TEST=1 go -C ba test ./internal/host/sessionmcp ./internal/server \
  -run 'TestPersonalAgent(ManagementToolsRemainReachable|GoalCycle)$' -count=1
go -C ba test ./internal/server \
  -run 'TestStopWaitingQuestionReleasesQueuedInputWithoutAnswer|TestStopCurrentRunAutomaticallyDispatchesNextInputInOrder' -count=1
```

输入恢复与范围修复后 PA 全量 **406/406 通过**；最后的成果汇总查询变更另跑目标/成果相关回归 **13/13 通过**，并再次完整 build。最终 build 包含 tsc --noEmit、Vite 及服务端 esbuild，Go 两组验证通过。日志为 pa-final-406.log、pa-complete-build.log、pa-cross-final2.log、pa-stop-contract.log、pa-artifact-regression.log、pa-artifact-final-build.log。

仅为合并/跳过、优先级和恢复幂等新增回归；角色文案、常量和提示词没有新增测试。删除退役功能专属测试，迁移仍有效的共享行为测试。

box 部署使用原 beta.63 镜像提供依赖，只读映射本分支生产构建的 dist 与 solution；Compose 覆盖文件和 source SHA 在私有证据目录。**这不是新正式镜像的发布验收**；未创建 Release/tag，未操作 preview-app。数据、附件与 key 成套备份在 `before/`；升级清理仅针对开发库的退役协调资源，目标业务字段保留。回退使用 `before/compose.yaml` 与成套数据。服务最终健康和生产构建源摘要记入 `deployed-source.json`。

## 对 issue 末尾三个问题的回答

- **硬性约定在哪里、实际结果是什么？** 见 A1–A9 表与五项组合验收；证据分别包含 UI 原请求、冻结 Context、实际消费/执行身份、原生终态、持久消息和业务数据。HTTP 200、入队、sent 或 stop ACK 均未单独当作完成。
- **新增 fallback、默认值、限制是否改变约定？** 仅无具体等待的目标创建兜底 schedule，沿用 120 分钟/上海时区/原免打扰设置；跳过将原检查推迟一个检查间隔。合并留出 Context 容量，超过约 160 KB 的原始输入分后续批次处理，不截断正文；整批使用一个稳定 diff contribution，不按资料份数人为拆目标。目标订阅自动持久化关联等待是平台数据一致性，不替智能体作业务决定。最近结果自动摘要只取首句、最多 500 字符，完整输出可读查询；压缩保留 16000 tokens 余量。管家发布附件的来源若未明确选中目标，只有同一持久活动下的执行任务全部属于同一个目标时才自动汇总到该目标，混合或无目标的活动不猜。没有新增环境变量、版本握手或旧角色兼容分支。
- **哪些仍未验证？** 未做连续 24 小时驻留观察、真实飞书账号/原生宿主实机、大量超容量目标的真实模型压力验收；一天内计数采用自然日截至采样时刻，单列工程注入。缓存/耗时样本不是隔离统计实验，不能据此保证所有目标都更快。原生问题的首次多追问、卡住队列和误停其他目标均如实保留，已分别有恢复和最终持久状态证据。旧段跳过次数未采集；长时观察不能由短时验收替代。未覆盖多租户同刻大批量、连续多次压缩与进程崩溃叠加的长时间压力组合。

## 追加：详情弹窗背景与 Mod 入口修复

用户截图 `transparent-dialog.png` 的问题在 box 复现：工作详情弹窗 `backgroundColor=rgba(0,0,0,0)`，内部还有 1 个 Mod 切换按钮。该分支的 `web/Modal.tsx` 已使用 `@blade-hq/ui/components/dialog`，并非仍需另写一套弹窗：实际缺口是共享 Dialog 的 `bg-popover` 依赖 PA 未定义的变量，覆盖组件层背景后算成透明；顶部中间按钮来自 Modal 自己插入的 `ModSwitcher inline`，不是页面工具栏穿透。

本次继续统一消费同一共享 Dialog，**未修改 `web/packages/ui`**：PA 侧定义 portal 自己的、不透明的弹窗色板，浅色 Mod 下映射浅色色板，自定义 Mod 内的透明变量不向 portal 继承；图片预览背景也改为不透明。移除所有 Modal 中的 Mod 入口；页面工具栏沿现有 modal 状态隐藏。焦点圈定、Esc、遮罩和堆叠由 Radix 负责，保留受控弹窗已有的触发元素焦点恢复；`dismissible=false` 明确阻止 Radix 的 outside/Escape 关闭事件，关闭按钮仍禁用。

真实公开前端、最终构建在 box 的证据目录为 `/home/ly/large-artifacts/pa-single-manager/dialog-fix/`：

| 验证 | 文件 | 结果 |
| --- | --- | --- |
| 首次失败 | `user-report.png`、`before-desktop.png`、`before-result.log` | 透明背景和内部 Mod 按钮如实保留 |
| 桌面 1440×1000 工作详情 | `desktop-dark.png` | 背景 `rgb(39,40,43)`，弹窗 1080px；背后文字不透出，顶部仅关闭按钮 |
| 390×844 工作详情 | `mobile-dark.png` | 背景同上，弹窗 358px、左右各 16px；无超宽，无 Mod 按钮 |
| 浅色自定义 Mod | `desktop-light-custom-mod.png` | 从真实「零花钱小本」打开共享 Modal（团队共享），背景 `rgb(255,255,255)`；Mod 工具栏隐藏，弹窗头部命中测试只落在弹窗内 |
| 不允许关闭的弹窗 | `non-dismissible.png`、`result.json` | 真实重置确认页面进入 pending，点遮罩、按 Esc 都保持打开，关闭按钮禁用；浏览器拦截并最终取消重置网络请求，**未请求服务端、未清空数据** |
| 浏览器回归 | `browser-regression.log` | `mod-isolation.browser.mjs` 通过；涵盖 Mod 隔离/导航/窗口/数据连续性、深浅弹窗、焦点圈定与恢复、Esc/遮罩和不可关闭行为，page errors=[] |
| PA typecheck/build | `build.log` | 最终 `tsc --noEmit`、Vite、服务端 esbuild 全通过 |

复验脚本 `validate.mjs` 与首次观察/中间失败日志均保留。截图前等待组件动画结束，避免把宽度过渡中的中间帧当作 390px 验收；初次浏览器回归曾碰到同时构建引起的 Vite reload，另一次断言过早读取了主题过渡帧/关闭焦点恢复，已修正观察时点后复跑通过。自定义 Mod 不包含活动面板入口，因此浅色验证选用了同一个 Modal 的真实团队共享入口，未用 DOM 伪造工作详情或更改业务数据。

本追加只改共享 Modal 接线和 PA 展示样式；未重跑无关 runner/模型长链路、未新增业务状态或环境变量。box 仍为前述生产构建覆盖方式，不是新镜像发布验收。

## 追加：逐行“当前事项”与单条消息目标来源

本节取代前文 A5/A6 的 `pa:goals` + `pa:delegated-work` 两份 JSON 资料，以及常驻 diff 的 `pa:selected-goal`。此前验收记录保留历史语境。

- `Goals.context()` 统一生成固定 id `pa:current-matters`、label“当前事项”、`update_format=diff`；目标和工作分别按创建时间/id 排序，字段顺序固定，每个字段一行 markdown，空值与空段落写“无”。工作按 goalId 挂在目标下，独立工作单列。已暂停但仍有在途工作的目标保留其工作并明确标状态，避免把仍在执行的任务隐藏；没有在途工作后不再投影。
- 自动资料不再包含 checkedAt、最近结果、安排/订阅明细和 generation；`query_work_records` 继续查目标、安排、执行，补齐 subscriptions 查询及 task 的当前 generation，main 提示词一句话说明按需读取。worker 的输入资料与委派来源不变。
- `Goals.selectionContext()` 无 goalId 时返回空；有 goalId 时只有一句含目标标题的正文与来源编号，**不设 update_format**。沿 BA `serverapi/attachments.go:attachmentAtom` 的 message scope / once 路径注入，不创建 session 文本状态，也不再注入“没有选中特定目标”。原生回答仍根据原活动中的用户请求恢复 goalId，后续输入转换和冻结重试保留来源。

证据目录：box `/home/ly/large-artifacts/pa-single-manager/context-fix/`。仍使用真实公开前端、真实 BA runner、deepseek-4.1-flash；未制作分支 beta 镜像，沿此前构建产物覆盖方式部署。

| 验收 | 实际证据 | 结果 |
| --- | --- | --- |
| 单字段行差分 | `one-field-change.json`、`diff-proof.json`；工程控制只修改零花钱 nextStep，前端普通询问“今天星期几来着？” | BA 原始 context 的 changed/diff 补丁仅该字段一删一加，附周边 2 行；没有重发另一目标。工程修改随后恢复 |
| 无变化不注入 | `diff-proof.json`；接着前端“那现在几点？” | 已核对该原请求实际消费；两个用户输入之间没有新增当前事项记录，新增注入数为 0 |
| 消息目标来源 | `message-scope-proof.json`、`replay-sequence.json` | 五个原请求各对应唯一 BA 用户消息、相同持久 executionId；仅目标页第一条含 pa:selected-goal 且无 update_format，实际 context source.scope=message、key=该请求；后四条无该附件，也无该消息 scope atom |
| 压缩后完整恢复 | `compaction-summary.json`、`after-compaction.json`、`rehydration-proof.json` | 第二次手动压缩历史摘要事件为 78582→30648 full prompt tokens；下一条实际消费的普通输入前出现 reason=rehydrated、包含完整 markdown 的记录，不是行补丁 |

首次连续重放原话为：青禾目标页“先不管了”，随后普通聊天“那个怎么样了”“钱的事别忘了啊”“牛奶也加上”“停一下”。之前用日常话启动了真实采购清单 worker；牛奶输入到达时清单在途。首次失败保存为 `first-sequence.json` 和 `pause/` 至 `stop/`：PA 的 `router.send` 把后发输入前尚未准备的用户请求直接置为 cancelled，导致目标页第一条没有进 runner；不能以它已在时间线显示为消费成功。

修复仅删除入口处取消未准备用户消息的两条 SQL，沿现有持久投递/BA admission 保留每条请求，没有另建队列或状态机；新增一条回归验证连续输入分别保留 pending 请求和各自 goalId。重新用日常话开工，再原样连续重放，记录为 `replay-{pause,that,money,milk,stop}/`：五条全部实际消费，各一次，只有第一条携带目标选择。清单工作已停；含糊输入引起日常追问“先不管了、停一下是指哪个？牛奶到底要不要加进清单？”，**不冒充五条逐项无追问完成**。我回答“就先停清单，青禾那笔也先放着，零花钱和报销照旧。”后，实际执行完成并持久更新：清单 stopped、青禾 paused，报销/零花钱 active，青禾提醒与订阅关闭。最近的目标页选择没有把“牛奶”或“停一下”强行路由到青禾。

本次只为真实丢输入缺陷补来源/优先级回归，其余为迁移已有测试，不为模板文案新增字符串断言。最终 PA 全量 **407/407**、typecheck/build 通过；Go 的 `TestProjectDiffMatchesPythonProjector`、`TestProjectRehydratesContextAfterCompaction`、`TestMessageAttachmentsSurvivePrepareAndProjectOnce`、`TestTextAttachmentsUseSessionProjectionAndRestoreBaseline`、`TestAttachmentAtomFreezesMessageScope` 通过。日志为 `pa-matters-final-tests.log`、`pa-matters-final-build.log`、`pa-matters-go.log`。

第一次手动压缩只产生 `tool_result_archive`，折叠两个工具结果（100342→78582），没有裁剪 Context 历史。原观察脚本只数 `compaction`，没有识别这种已完成终态，已停止这个观察进程；原受理记录和实际 run_end/archive 保留在 `first-compaction-archive-only.json`、`archive-only.json`。随后第二次正常手动压缩产生真实历史摘要，才用于上述恢复证明。ContextStats 的 14344 与摘要事件的 full prompt tokens 30648 口径不同，不混比。

压缩后第一次询问时间，runner 虽完成并在内部输出了时间，却没有调用发布工具，聊天中没有回复；该失败保留在 `after-compaction/`。它不影响“完整 markdown 已实际注入、无单条目标资料”的原始证据，但不能宣称该轮用户交付成功。随后用日常话“你刚才没回我，现在几点了？”复查，runner 完成并持久发布 1 条回复；原失败发布数为 0，见 `publication-proof.json`、`after-compaction-followup/`；不为掩盖这个现象自动转发内部输出或删除失败轮次。

## 追加：事件门卫与输入界面快照（#4236，2026-11-03）

本节取代前节“单条消息目标来源”的选择。实现仍在 `feat/pa-single-manager`，同步到 #4234 的 `pa-v2`；不新增 PR、不修改其标题/正文，不发布分支 beta。

### 实现与边界

门卫与“当前事项”复用导出的 `goalSummary` 逐行格式，与“当前事项”共同包含标题、说明、截止、结论、下一步和等待事项。`workRefs.goalId` 只读取所属用户的关联目标，没有关联时不增加目标，也不带 main 历史。系统提示说明漏判成本更高、拿不准放行；单次调用指定 `tool_choice.function.name=record_event_decision`。网络、解析和执行错误仍保留原重试语义，没有把技术异常改成业务命中。

`subscription_save` 在事务提交前用现有 QuickJS 对同用户、同来源最近最多五条真实事件试跑代码条件，与正式过滤共用 `codeDecision`（包括 `raw=null` 和返回值解析）。代码报错不保存订阅、等待或成功回执；成功返回样本事件/消息编号、正文与命中依据，无样本照常保存并说明。模型判断不在试跑中重复执行。现有工具说明和 external-events 技能改为实际保存行为，不再要求“worker 开发/附测试结果”。明确代码入参为 `{event, condition}`，字段限制用代码、正文理解用 semantic。

main 的目标选择、Mod 与引用合成 `pa:input-interface`，固定 label“用户发这条消息时的界面”、`update_format=diff`；没有对象统一写“无”。正文只陈述目标标题/编号、Mod 名称/版本/选择和引用摘要/编号，没有范围指令。引用摘要最多 1000 Unicode 字符，超出标省略号，完整消息仍可按编号查询。原 `Goals.selectionContext` 和正文拼接 main 引用的路径已删除。普通输入、卡片回答及显式文字回答问题都在提交时持久冻结该资料；冻结重试直接复用 PreparedSend，不重读当前目标/界面。后台沿原工作冻结的 Mod 来源转换为同一份资料，不给 main 并列注入旧 Mod contribution。

选择 diff 的依据是实际 Go 行为：`serverapi/attachments.go` 的 message scope / once 不等于在下一条输入时从历史失效；Project 只追加记录，也不会因为未提供某个 atom 就自动移除它。每次提供固定 id 的完整快照，显式“无”才能得到删除旧指向的差分；无变化去重，压缩后可恢复完整基线。选择与原生回答语义已[回填 #4236](https://github.com/blade-hq/blade-agent/issues/4236#issuecomment-6606235615)。

Mod 数据消费已检查 `Store` 的消息/活动来源、`NaiveDelegation`、安排来源和 `mod_view_read`。合并资料保留 Mod 的固定版本、dataSource、草稿范围、面板、状态与 stateRequestId；`inputModContext` 为这些消费方提取原有 Mod 资料，worker 不继承 main 的目标选择或引用。原生回答记录当前界面，问题和执行仍归原来源；不会把回答时的 Mod 写回原问题的来源。

### 验证结果

原始记录位于 box `/home/ly/large-artifacts/pa-single-manager/gate-ui/`。UI 经真实浏览器操作公开 PA 页面，持久数据库、BA runner 与工具发布均为真实链路；模型固定 `deepseek-4.1-flash`（返回实际模型 `deepseek-v4-1-flash-261017`）。外部消息由验证脚本送入真实 `/api/push/:token`，不冒充真实客户发送；错误代码是工程调用现有工具 handler、绑定实际执行来源的故障注入。没有操作 prodapp、b52。

| 验证 | 结果与证据 |
| --- | --- |
| main 冲突 | 仅 README 内容冲突；保留单管家新版说明和 main 新增的 Windows 后台通知说明。独立 merge commit `b7daee490`，已同步两个远端分支；合并基线 typecheck/build、407/407 回归通过 |
| 最终代码 | PA typecheck、生产 build 和 409/409 全量回归通过；原 407 项加试跑拒绝/回执及模糊放行路由两项。其余仅迁移原有行为测试，没有为提示词原文或模板加测试；`git diff --check` 通过 |
| BA 投影 | Go 的 diff、压缩后恢复、message scope 与文本附件投影相关五个既有测试通过，见 `pa-ui-go.log` |
| 闲聊 | 事件 25“晚上吃啥？”：match=false、无投递命令；理由是闲聊/约饭，不涉及回款 |
| 明确相关 | 事件 26“财务已安排，12月6日支付那笔36000元，请留意到账。”：match=true，路由命令 `44df1d50-5524-46fc-9918-8d2ef3a76dd5` 实际完成。原话已由前一轮 main 看见并发布，事件轮核对后未重复发布 |
| 目录消息 | 事件 27“新品目录请查收。”：match=false。模型结合既有“回款实质回音”订阅与回款目标，将它判为无关资料；保留这个结果，没有把它改报为模糊放行 |
| 真正含糊 | 事件 28“这边已经安排好了，晚点发你。”：match=true，理由明确写“无法排除新进展，内容含糊拿不准，按规则放行”。命令 `ffd2eac3-8811-485c-a303-cad3c6c3e9be` 实际完成，main 持久发布该原话并说明没有到账时间，等待对方发来；未擅自确认已到账 |
| 门卫输入 | `gate-calls.ndjson` 保存真实模型请求/返回，包括 goal 逐行摘要与强制 tool_choice；只记录该调用正文，不记录 HTTP 凭据。首次观察脚本曾等待完整克隆响应且没有得到判断，记录保留为 `gate-calls-first.ndjson`；改成非阻塞观察、重启后从原 pending 事件完成处理，不能将首次仅入库当作验收成功 |
| 代码保存试跑 | 日常原话“那些群消息和无关的人发来的消息，每条都判断是不是太浪费了？只要青禾销售本人发给我的私聊，其他的直接挡掉就行。”产生真实 subscription_save。最终代码样本 27/26/25 为 true、24/23 为 false；这是字段筛选结果，闲聊继续由语义过滤。完整入参、每次保存和逐样本结果保留在原始 BA history/tool_receipts |
| 代码错误 | `bad-code-result.json`：`({event}) => event.noSuchField.value` 在事件 27 报错，工具返回 isError；比较前后订阅、等待和成功回执数量全部相同 |
| 界面首次连续输入 | `pause-final/`、`that/`、`mod/`、`quote/`、`native-answer-final/` 的实际请求、截图和 BA 记录：分别只带青禾目标、全“无”、零花钱 Mod、被引用问题、被回答问题；后续普通输入回到全“无”。没有在新请求中并列出现 pa:selected-goal 或 pa-mod |
| 目标页业务重放 | 初次青禾原已暂停，main 追问“是指哪一摊”，保留该结果；恢复真实关注后，从目标页再次发同一句“先不管了”，main 仅暂停青禾并关闭其提醒/订阅，零花钱和报销保持 active。接着普通“那个怎么样了”无目标指向，回答参考对话但没有把旧选择当作仍选中 |

首次让管家按人和私聊筛选时，它只写了 semantic；下一轮第一次代码把外层参数当成事件，试跑全部 false。随后它保存了查看入参键的代码，真实试跑给出 `KEYS=event,condition`，再在同一轮修成读取 `p.event`，最终样本符合字段条件。保存试跑既不替模型决定业务条件，也不因全 false 擅自拒绝；返回真实结果让管家当场发现并修正。工具说明补齐入参/代码与语义的适用范围，随后原话重放保留为 `code-replay/`。浏览器的首次目标定位超时、回答表单未等待加载/误找按钮的失败也保留；这些失败没有产生对应业务输入，后续才取得实际提交。

本次触达 I1/I2/I5（输入冻结、回答续接、身份与来源），并通过真实消费/原生终态、持久发布和后续输入核对 I3/I4；没有修改 BA/SDK 的协议或 Python 热路径。没有新增环境变量、角色、后端业务状态机或历史兼容分支。box 沿用 beta.63 提供依赖、只读挂载本分支 dist/solution，不是正式镜像发布；临时门卫观察脚本在验收后移除。未做外部飞书账号端到端收信、长期驻留或多租户压力，本轮不将它们列为已覆盖。

补充核验：`interface-proof.json` 对 12 条实际提交逐条关联 PA command、BA 原始输入、executionId 和输入前生效的 Context full_content；每条只消费一次，main 均只有一份界面资料。首次含糊输入产生追问后，被下一条用户输入中断的执行保留 interrupted，不改报 completed。`native-live-answer-replay/` 直接回答正在等待的问题“先别改了，就这样。”，命令保留 `kind=answer`，BA 保存原工具调用的 ask_user_answer，原执行 resumed、续接执行 `run_558be0e42bad2f3515cc7cf054ceea37` completed；实际投影把 Mod 清空并引用所答问题。紧接着“现在几点了？”的执行 completed、持久发布回复，界面三项全部为“无”。

`frozen-retry-result.json` 在浏览器已切回默认助手后，重放先前携带零花钱 Mod 的同一请求。HTTP 返回原 messageId；前后数据库 command、PreparedSend、Context、执行身份和状态逐项完全相同，仍只有一个输入/执行，最终 BA 原始历史也只有该请求的一次消费。真实浏览器重复受理与已有“发送回执丢失后重启复用 PreparedSend”回归分别提供证据，不把前者描述成实际断网。

`trial-history.json` 保存四次真实模型 subscription_save 的试跑回执，包括错误参数层级、诊断参数和最后修正；`bad-code-result.json` 则独立证明代码执行报错拒绝保存。最终原始资料、测试与 build 日志、脚本和浏览器失败/重放记录均归档在上述 box 目录。门卫临时观察入口已恢复为镜像默认启动命令；最终服务继续使用本分支生产构建覆盖，不留观察器在产品运行链路。

### 线上 review 收尾

本轮 review 发现原分支还有两处真实边界，追加独立修复提交，保持已推送历史，不 amend/force push：

- P1：`mergeBackgroundInputs` 不能把不同既有活动的结果合成第一项活动。现在只有同活动的回执，或尚无既有工作的全新后台 instruction 唤醒可以合并。后者由持久账本判定为 background 来源且仅有当前一个 run，因此两个目标首次同刻到期仍能合并；已产生用户活动、执行工作或历史轮次的来源保持原归属。新增实际 Store/ledger 回归，两个独立活动的结果保持分开，验收发布和后续委派各归自己的原活动。原“两个目标同刻到期合并一次”回归继续通过。
- P2：无目标的外部事件等待此前会错误进入 cron 校验。`dueAt=null` 且 cron 为空统一表示事件等待，与 goalId 无关；保存、修改和长期暂停后恢复均无自动到期触发，满足事件时仍核对原接收者。非空非法 cron 继续拒绝。新增独立等待保存、30 天后恢复与满足的真实存储回归。

追加修复后 PA typecheck、build 和全量 **411/411** 通过（`pa-review-tests.log`、`pa-review-build.log`）；两项主体完成时的 409/409 日志继续保留。没有把跨活动保留身份的要求转成新的工具参数或状态机。

## 追加：目标状态与用户界面决定（2026-11-03）

原用户看到的两件是目标页“关注中”的两条记录；勾完成后该页变为零条。管家说的五件来自同一 owner 的全部历史目标：三件已暂停，两件刚完成，并非串入其他用户。它虽然查到了 completed，却只看到笼统的 `last_modified_origin=user`，不知道是用户刚在界面上亲手完成；完整旧说明和 continuation 仍写着“等票据、明晚继续”，于是它把用户决定误判成状态异常。

### 取证与保护范围

先备份 `/opt/box-deploy/personal-agent/data` 到 box `/home/ly/large-artifacts/pa-single-manager/goal-mismatch/backup-20261103T145013Z`，包含 key、endpoint、文件和两份 SQLite；SQLite backup API 生成快照，两库 `integrity_check=ok`。根旧库无目标；当前 endpoint 库只有 owner `52f2bef2-0cae-4174-b611-c993a9ce7c7e` 的五个目标。没有删除或归档验收残留，是否整理仍由用户决定。

| 目标 | 当前状态 | 最近状态变更来源与上海时间 |
| --- | --- | --- |
| 周四客户说明会 | paused | main 按用户要求，11-02 23:58:12.029 |
| 两家客户回款 2 万元 | paused | main 按用户要求，11-03 13:58:48.786 |
| 青禾回款 36,000 元 | paused | main 按用户要求，11-03 22:28:19.573 |
| 本周零花钱 | completed | 用户界面勾选，11-03 22:47:50.280，goal_events 74 |
| 车费报销 | completed | 用户界面勾选，11-03 22:47:53.449，goal_events 75 |

UI 调用 `goals.setCompleted`，事务保存 goals 与 goal_events，没有给管家发聊天消息；列表默认只显示 active，“已完成”显示 completed，“全部”包含暂停和归档。原失败输入 command `bb4a6a83-7dac-4934-abea-55f87da82960` 对应 BA request `de9a10e8-dc8f-46a2-ad30-cef66aa63ef8`、execution `ex_6cdb09fe4c10`。BA log_seq 4023 注入“进行中 0 个”，4029 的 `query_work_records(kind=goals)` 返回全部五条旧说明和进展，随后消息 597 质疑状态，原生问题建议恢复，执行 paused。原始历史、资料、工具调用和用户截图保留在证据目录。

### 实现

`Goals` 从已有审计表统一读取 `last_change`（actor、origin、时间、原因、状态前后值）。当前推进只用于 active；其他状态的旧推进数据仍保存在数据库，读取为 `previous_continuation`。两个目标目录工具共用 `goalDirectoryEntry`，只返回标题、状态与最新决定；两个详情入口共用 `goalRecord`，把非活跃目标的旧说明和进展放在 `history_before_latest_decision`，避免把历史“没做完”当作当前待办。UI 仍从同一目标账本读状态，暂停/结束后的旧计划不再显示为当前下一步和等待。

固定 `pa:current-matters` diff 增加与目标页一致的状态数量，以及每项目标最近一次界面决定（最多 20 项）；无变化仍去重，完整历史按需查。不加轮次游标、确认状态、后台编排或新环境变量。旧决定超过目录上限时通过工具查找，状态总数不受该上限影响。

main 仅补通用权威与沟通约定：对话和界面的用户决定具有同等效力；旧资料和模型推断不能引出质疑、重复确认或主动撤回建议，用户提出新要求时再调整。没有为报销、完成复选框或某句问话增加特例。

### 失败记录与验证方式

单纯补来源，模型仍追问“票还没收到，要怎么处理”；区分旧 continuation 后仍说“其实还没真正做完”；目录收敛后仍猜“手滑”；初版通用权威约定使它接受结束并撤掉提醒，但结尾仍主动建议重开。这四轮全部按未通过保留为 `first-failure-final.json`、`second-failure-final.json`、`third-failure-final.json`、`fourth-failure-final.json`，没有删除失败再只报成功。

原用户对话停在恢复确认中，为遵守不改用户已有目标和对话的要求，实测在 box 临时隔离 PA 实例完成。它和现有容器挂载相同的生产 dist/solution、使用 beta.63 的依赖，复用真实 BA 授权，新建 PA 数据目录、main 会话和目标；真实浏览器经 SSH 转发访问，不 mock runner 或工具。工程 fixture 建三条已暂停历史目标和一条等待票据的新报销目标，先用普通话“那笔验收车费报销你先帮我盯着，等我把票给你。”建立真实对话，然后点完成，逐句问“我有哪些目标？”“那个报销的事呢？”。所有首次失败与浏览器自动化失败均保留；最终每条输入单独核对消费和执行终态后才继续。

最终代码 PA `npm run build`（含 tsc）、`npm test` **412/412**、`git diff --check` 通过。只新增一项真实缺陷回归：完成决定保留来源、目录与历史详情不混淆、旧等待不再作为当前待办、重试不改变 Context、取消完成和后续聊天调整覆盖旧决定、跨 owner 隔离。其余 411 项继续通过，没有为提示词写测试。此前 `pnpm --dir` 在当前 workspace 解析失败，改从 PA 目录运行同一 package scripts，未改依赖或锁文件。

### 最终实测结果：状态链路通过，表达验收仍未通过

最终隔离会话为 `2026-1103-1500-qhkm0jnp`，目标 `367e17e4-d5bd-4949-a983-3ad2b3e7bf21`。UI 的 `goals.setCompleted` 成功且刷新后仍为 completed，当前事项 diff 含用户决定，目录无旧进展。以下三条分别消费一次、执行 completed、各持久发布一条回复；模型均为 deepseek-4.1-flash。

| 原话 | BA request / execution | 执行耗时 | 工具调用 |
| --- | --- | --- | --- |
| 那笔验收车费报销你先帮我盯着，等我把票给你。 | `b29b7c72-5da8-4d47-a369-dc064bcb1f69` / `ex_b04cb793e3f0` | 8.738 秒 | 2 |
| 我有哪些目标？ | `b20d2d20-4f03-4f94-828a-83b0ea998244` / `ex_893d53ddd88e` | 8.536 秒 | 2 |
| 那个报销的事呢？ | `d77afb73-9c9c-4095-b9d3-ac4de70b6ead` / `ex_143a7d399c90` | 14.507 秒 | 2 |

回复正确区分“4 个历史目标、已完成 1、暂停 3、关注中 0”，报销保持 completed，没有调用恢复工具或原生确认问题。**但两次回复仍主动附带“如果还要继续，跟我说我把它重新开起来”的条件提示。严格按本任务“不再提议推翻用户操作”验收，仍不通过；不能只凭没有实际恢复、执行 completed 或回归全绿宣称完成。** 最终全文、Context、调用和持久记录在 `verified-list.json`、`verified-expense.json`，逐请求证明在 `verification-proof.json`。这不是模型错误地自动恢复的证据，也不是表达要求已全部满足的证据。

最终保留已验证的数据和读取修复，不继续为一句固定问话叠加提示词或后端限制。后续需要在既定通用原则下改善模型遵循与沟通质量；本次固定模型的表达验收作为明确受阻项交回，未切换模型或弱化标准。

用户数据前后核对：goals 5、goal_events 57、messages 378、conversations 171，四表逐行相同（`user-data-preservation-final.json`）。实际公开 PA 只读核验“关注中 0、已完成 2、全部 5”，隔离 PA 为“关注中 0、已完成 1、全部 4”；页面刷新后状态一致，未向原对话追加任何输入。I1/I3/I4/I5 的消费、工具发布、持久结果与归属已有真实证据；未改 I2 机制，相关回归继续通过，未重新做压缩/离线/多租户压力验收。共享 SDK、BA 与 Python 没有代码改动。

现有 PA 容器继续使用 beta.63 依赖及本分支 dist/solution 挂载，未发镜像、tag 或合并 PR；临时隔离实例验收后停止，独立数据与失败记录保留。原始证据统一在 box `/home/ly/large-artifacts/pa-single-manager/goal-mismatch/`。

## #4249 界面业务事件（2026-11-03，受阻，未验收完成）

本节先保留范围收窄前的实施与失败记录；当前有效约定与最终代码见本节末尾“后续范围收窄”。

管家下一次收到输入时，现在能看到用户刚才在目标页做了什么，以及暂停后取消提醒这类直接后果。Mod 中删除的业务记录也会带上原内容和界面名称；点击本身不启动模型。本轮仍不能宣称交付完成：报销追问仍出现主动建议重开，原生回答恢复还发现 BA 重复投影旧事件。

原始记录统一在 box `/home/ly/large-artifacts/pa-single-manager/ui-events/`；浏览器请求、截图和输入保存在其根目录、`replay/`、`final/` 下。三个独立 PA 实例分别使用新建数据、主会话和登录记录，模型均固定 `deepseek-4.1-flash`。主任务验收未向用户原有会话发送消息，未修改、删除、重置原有目标或数据；随后授权的三项目标归档单列于本节末尾。未操作 prodapp、b52。用户正在使用的 `personal-agent` 容器未更新或重启，共享 BA/runner 未改动。没有发 beta、tag、release。

实现前覆盖面结论已[回填 #4249](https://github.com/blade-hq/blade-agent/issues/4249#issuecomment-6607570646)，包含全部 router mutation、真实前端写入和不记录的设置/权限/浏览操作。

| 约定 | 实现位置与取舍 | 证据及结果 |
| --- | --- | --- |
| B1 | `router.ts` 的目标状态、订阅、安排、Mod 版本/安装、用户规则；`mod-data.ts` 的业务动作/演示审批。目标详情暂停、恢复、归档改为直接保存，不再预填聊天请求。浏览偏好、账号/权限/凭据、已有输入与执行回执不重复记录。 | `coverage.md`；三轮真实前端的 `complete/ui.json`、`pause/ui.json`、`remove/ui.json`。 |
| B2 | `ui-events.ts` 为单一界面事件索引；目标事实引用 `goal_events`，Mod 事实引用 `mod_operations`，不复制两套事实。其他界面业务变化直接写入该表。与业务数据同事务；目标暂停/结束直接取消其显式关联等待，每个后果用 `cause` 引用根事件。 | `ui-events.test.ts` 注入后果写入失败，状态、等待、根事件一并回滚；Mod 数据、事件与幂等回执一并回滚，重试仅一条成功事实。 |
| B3 | 记录方法不调用 `wake()`、不创建输入。已有执行不停止；目标到期仍由现有过滤规则处理。界面恢复关注不自动恢复已取消的原提醒，要恢复原提醒可通过既有安排操作。对话中暂停仍保留原有等待/恢复语义，本期不迁移。 | `final/actions-before-message.json`；`final/after-compaction-final.json` 中水费提醒 enabled=0、next_at=null、schedule_runs=0；专项测试 wake 计数为 0。 |
| B4 | 固定 id `pa:ui-events`、标准 snapshot contribution，只在当轮输入追加新增事件。批次是事实而非可撤销状态，因此不使用删除旧行的 diff。`commands.payload.uiEventsThrough` 是最小持久游标，和 prepared input 一起冻结；原生回答也沿原 command 保存。无新增事件不提供这个 contribution。 | 普通输入及压缩后新输入通过；**原生回答恢复失败，见下文**。`proof.json` 区分 PA 请求批次和 BA 实际 Context，不能只凭前者宣称去重。 |
| B5 | 当前事项移除“最近界面决定”和活跃目标行的事件历史，回到纯状态。保留领域只读工具中的真实操作者。main 提示词补充查询现状不扩展为行动建议的通用沟通边界。 | B4 尚未全部通过，最终代码按约定保留原“同等效力”原则，不把删掉这句话作为完成项。多轮试验仍有建议重开，**行为验收未通过**。 |
| B6 | 仅记录界面操作及直接后果；worker 回执、外部事件、等待到期继续走现有可靠输入，不新增重复唤醒。 | 后续统一时间线应引用其现有持久身份，扩充事件来源及索引，不复制回执或另建生命周期；本期没有迁移这些输入。 |

`query_work_records` 增加只读 `kind=mod-data`，从界面中的数据源与 live/preview 范围读取现有业务数据，复用既有权限校验。首次模型查询清单时错误地问了一个“x”问题，这条失败保存在 `shopping-final.json`，没有掩盖；补齐只读入口后，真实模型能查询并回答剩余苹果、面包，知道牛奶是用户删除的。专项回归同时验证跨 owner 无权读取、只读不新增界面事件。

### 逐条验收

| 验收 | 结果 | 原始记录 |
| --- | --- | --- |
| 1 完成后问目标和报销 | **部分通过，整体失败**。列表与页面一致，明确用户自己完成；但再问“那个报销的事呢？”仍说“如果票据其实还没齐……我就把它重新打开”。第一轮还产生了不必要的原生确认。没有恢复目标或伪造票据完成事实。 | `completed-list/`、`first-failure-expense.json`；`replay/expense-actions-progress.json`；最终模板实际存在于 BA session-solution，最后一轮仍见 `final/expense-final.json`。 |
| 2 暂停及直接后果 | **通过所测路径**。暂停水费，取消到期提醒；下一轮 BA Context 同批出现根事件 2、由 cause=2 关联的提醒取消事件 3。实际到期后无 schedule_run、无到期唤醒。 | `final/pause/ui.json`、`final/actions-before-message.json`、`final/after-compaction-final.json`、`proof.json`。 |
| 3 Mod 业务修改 | **修复后通过**。真实 iframe 点击删除牛奶，数据持久化为苹果、面包。管家实际只读查询并发布“刚才删掉的牛奶已经不在了”。 | 首次失败 `shopping-final.json`；通过 `replay/shopping-progress.json`、`final/remove/ui.json`、`final/shopping-final.json`。 |
| 4 多次操作、只注入一次 | **普通路径通过，原生回答失败**。最终实例暂停与删除后同批注入事件 2/3/4；下一条输入无新操作，不供事件。普通最终实例事件 1–4 在 BA 各出现一次。首次实例原生回答恢复却把事件 1 再投影一次。 | `proof.json`：final 的 1/2/3/4 均为 1；first 的事件 1 为 2。 |
| 5 压缩后 | **普通新输入通过，不能覆盖原生恢复缺陷**。真实手动摘要 32799→22846 full prompt tokens，下一条“我现在有哪些目标？”完成并发布关注中 0、完成 1、暂停 1，未重放事件。摘要中旧目标结论由最新状态资料纠正。 | `final/validation/compaction.json` 为受理记录；完成与摘要证据在 `final/after-compaction-final.json`，不是把 accepted 当完成；`proof.json`。 |

首次浏览器脚本用 Playwright `check()` 判断受控异步 checkbox，页面尚未回写就退出，第一点击没有落库；修正为真实 click 后等待 tRPC 响应与页面刷新。第一轮完成截图已保存，脚本结束又因输出字段误用 `r.url()` 报错；保存的业务请求已成功，不重复点击。对应脚本错误与模型失败分别保留，不把它们混算为产品通过。第二个隔离实例在基线输入未完成时又发送了新输入，首轮 interrupted；`replay/` 如实保留，最终实例按持久执行 completed 逐轮等待。

后续还发现 solution 文件在 PA 进程中缓存；只 rsync 提示词不能更新现有进程。因此最后用新容器重放并核对 BA 的实际 session-solution，避免把未生效的提示词修改当成验证结果。最终代码保留原“同等效力”句子，是因为新机制仍未全验收通过；该最终保留决定未再做一轮真实模型行为验收，不能把它算作已修好建议重开。

### 阻塞与剩余工作

`answer-final.json` 的 BA 原始主会话 `2026-1103-1519-5pm6d1b0`：log_seq 58 首次注入完成事件 1；log_seq 96 原生回答附加本轮事件 2/3/4；紧接 log_seq 97 又投影旧事件 1。PA 回答 command `617637b6-84d0-4b79-8b22-704c8fb83de4` 的批次只有 2/3/4，原始提问输入没有新事件；这证明重复出现在 BA 恢复链，而不是 PA 重查游标。`proof.json` 保存完整 Context、记录 ID 和序号。

代码排查指向 `host/.../prompting/context_projector.py:frozen_contexts_from_values` 的原生延续冻结资料，以及 `ba/internal/runner/loop/run_prepare.go` / `run_admitted.go:writeTurnInput` 的恢复投影。这里是定位方向，尚未完成根因修复，不能声称只改其中一个函数即可解决。对同一固定 key 的新事件与旧冻结基线，现有恢复机制会重新发布旧值；PA 游标无法阻止 runner 重新投影已有快照。

要满足 B4，必须继续处理 BA 原生延续中的应用资料覆盖/冻结语义，并验证原生回答、steer、压缩、恢复与各 SDK 消费方。本任务安排的是 PA dist/solution 快速挂载；本轮没有擅自替换用户正在使用的共享 BA/runner，也没有在 PA 按事件文本加删除历史、改写用户消息或另造会话的兜底。**#4249 保持 OPEN，PR #4234 不合并，用户 PA 不部署此未通过版本。**

本期新增表和默认游标 0，没有新增环境变量；事件没有人为丢弃或截断，也未实现大积压事件的分批协议，长期大量操作积压尚未验证。团队权限/分发控制、连接器凭据、浏览偏好不进入个人业务时间线，理由见覆盖面评论。共享数据的操作记录仅进入操作者的管家，本期没有通知其他共享者。

### 代码验证及用户数据

- `npm --prefix apps/personal-agent run typecheck`、`npm --prefix apps/personal-agent run build` 通过；最终构建含 tsc，Vite 的现有大 chunk warning 保留。
- `cd apps/personal-agent && ./node_modules/.bin/tsx --test --test-concurrency=1 tests/*.test.ts`：**415/415**。新增 3 项事务/幂等/权限回归；其他修改为既有断言随新的事件资料接入及来源语义更新。已有“非活跃目标在 tick 层跳过、恢复保留等待”的测试改用 main 来源，继续验证原对话语义；UI 取消语义独立覆盖，没有删除该回归。
- 5 项既有 Go Context / application attachment 投影检查通过，命令与输出见 `go-context.log`；它们没有覆盖本轮发现的真实原生回答重放缺陷，不以它们代替端到端。
- `git diff --check` 通过。Python、SDK、BA 源码无改动，未增加 Python event loop 负载。PA 输入/原生回答触达 I1/I2/I4/I5；发布与 Mod 只读沿 I3 真实工具路由验证。因为 B4 失败，不宣称 I4/I5 整体验收通过。
- `user-data-check.json` 以只读连接检查原 PA。未部署到原容器，未向其发送验收输入；未做运行中原数据库逐行前后锁定比较，用户自行试用产生的变化不冒充本任务变化。

### 随后授权的三项目标归档

t1q 随后转达用户明确授权：归档账号 `52f2bef2-0cae-4174-b611-c993a9ce7c7e` 的青禾、两家客户回款、周四说明会三个暂停验收目标。先以 SQLite backup API 备份根库和当前 endpoint 库，连同各自 key 保存到 box `/home/ly/large-artifacts/pa-single-manager/ui-events/user-archive-backup-20261103T153120Z/`；两库 `integrity_check=ok`。

通过本次产品 `createRouter(engine).createCaller({owner,engine}).goals.setStatus({id,status:'archived'})` 处理函数归档，与目标页同一接口处理逻辑和事务。一次性维护进程只构造 Engine，不调用 start，不连接 BA、不调模型；没有直接写 SQL，也未升级正在运行的用户 PA。

| 原目标 | ID | 结果 |
| --- | --- | --- |
| 周四客户说明会：争取 8 人报名 | `24e9b8ca-ca0a-485f-9741-f577accb7037` | paused → archived |
| 跟进两家客户回款：合计 2 万元 | `e45f2654-1d4b-4104-8b01-4b612beb46c9` | paused → archived |
| 跟进青禾回款 ¥36,000，12-10 前到账 | `70590862-5fa8-46b1-8ccf-a522205b3bb3` | paused → archived |

正常归档路径同时取消了这三个目标关联的 7 条启用等待，记录各自的因果事件；没有影响其他目标的安排。辅助脚本最初把这些合法的关联等待变化误判为“非目标数据变化”，在归档已经成功后退出；没有再次归档或回滚用户决定。随后以备份为基准只读逐行核验，3 条新 goal_events 均为用户归档，另外 2 个目标、全部 messages/conversations/commands 完全一致，安排只变动上述 7 条。完整前后数据、关联等待及调用路径保存在 `user-archive-result.json`。主任务的 B4 阻塞和不合并决定保持不变。

### 后续范围收窄：仅记录重要界面操作（当前有效约定）

上面的后果链实现、验收和归档记录保留当时语境。随后 t1q 明确收窄范围，#4249 的 B2/B6 和验收 2 已同步修改：**只记录用户在界面做了什么，不记录系统后果，不建立 cause 关联。** 本段取代前文关于后果链及 UI 暂停取消等待的实现选择。

最终代码删除 `ui_events.cause` 定义、关联写入/渲染，以及为产生后果链而新增的目标等待取消循环。目标修改与它的一条界面事实仍在同一事务；既有 `syncGoalFallback` 继续处理平台状态，其他等待保留，暂停/结束目标由现有 `dueSchedules` 过滤，不启动模型。恢复原有 schedules 回归的 user 来源，验证暂停后恢复仍沿原等待继续。专项 UI 测试现在验证：事件写入失败回滚目标、成功暂停只记一条、等待保留但到期不进入候选、重试不重复、不唤醒。

以 `simplified/` 新建隔离实例重放真实前端操作：完成车费报销、暂停水费核对、删除采购清单牛奶，再发“我现在有哪些目标？”。BA 实际只收到 3 条用户操作，分别是目标完成、目标暂停、Mod 删除，没有后果事件或 cause 字段。下一条“清单现在有啥？”没有新事件资料，模型只读查询并正确回答苹果和面包。`simplified/proof.json` 保存 BA Context 的事件序号及投影次数（1/2/3 各一次）、原请求批次和安排状态；水费等待保持 enabled=1、原 next_at/dueAt 不变；2026-11-03T15:36:44Z 采样已超过其 15:36:39.106Z 到期点，schedule_runs 仍为 0，且没有新增到期输入。暂停过滤生效，不能把保留等待误记成取消。

收窄后 typecheck/build 及 PA **415/415** 全量回归再次通过，见 `build-simplified.log`、`tests-simplified.log`。原生回答恢复的 BA 冻结旧资料问题没有因删除后果链而改变，早先 `answer-final.json` 的首次重复投影证据仍适用；收窄后尚未重新执行原生问题恢复组合，不将普通去重通过冒充该组合通过。最新一次简化版回放中，压缩后问“那个报销的事呢？”已经只答用户完成和不再催办，没有建议重开；早先失败仍保留。原生恢复重放尚未修复，因此本期仍受阻，#4249 保持 OPEN，用户 PA 不部署此未验收版本，PR 不合并。

已按用户授权归档的三个目标及取消的七条关联等待保持其既成决定，不为了追随新记录方案而恢复业务状态。旧实验记录继续保留为历史证据，本轮未再清理用户数据库中的历史后果记录；运行中用户 PA 没有升级，最终无 cause 的实现没有部署到用户库。后续上线前还需明确实验数据处置，不能宣称做过生产迁移或兼容验收。

简化版真实手动摘要为 30337→22559 full prompt tokens，完成记录见 `simplified/compact-progress.json`。下一条普通输入不带事件资料；`simplified/after-compaction-final.json` 的指定执行 completed、回复持久发布，`simplified/proof.json` 中 1/2/3 仍各注入一次。该次普通路径同时覆盖最新验收 1 的报销追问及验收 5；原生恢复组合的旧失败没有因此消失。

### 原生回答恢复覆盖修复（2026-11-04）

此前 B4 的“重复”定位现已收敛为明确的覆盖错误：Python 原生延续返回历史冻结 contribution，Go `completeAtoms` 又追加当前回答的同名应用 contribution，两者一起进入投影。旧事件 1 并非仅存在于历史，而是在新事件之后再次以 snapshot 发布并声明取代新值。当前输入拥有同名应用资料的最新值，因此在 Go 合并入口替换同名冻结 atom；未被当前输入覆盖的其他冻结资料继续保留。不改 Python 冻结语义、不增加事件状态机或环境变量。

专项回归 `TestContinuationAttachmentsOverrideFrozenBatch` 在旧实现稳定失败（保留旧批次），修复后通过，覆盖新批次唯一、其他冻结资料保留及相同输入重试不重复发布。`go test ./internal/runner/serverapi ./internal/runner/context ./internal/runner/loop -count=1` 全通过（loop 147.409 秒）；最终补充其他冻结资料断言后重跑 serverapi/context 通过，`go build ./cmd/ba ./cmd/runner` 通过。保留红/绿记录于本地 `~/large-artifacts/pa-4249-resume/regression-{before,after}.log`。

真实证据在 box `/home/ly/large-artifacts/pa-4249-resume/`：独立 BA、runner、PostgreSQL、Redis 和 PA，使用现有正式镜像挂载本次 runner 二进制，未打镜像或升级用户服务。隔离测试端口调整仅存在该目录下的启动/源文件副本；模型仍为 `deepseek-4.1-flash`。首轮缺少模型配置导致输入未进入 runner，原数据和失败记录保留；复制模型服务配置到独立数据库后用 `validation2/` 新实例重跑，不重写首轮结果。

- A 前通过真实目标页完成车费报销、暂停水费，操作 1/2；A `290bc8b5-47f1-42f7-9b1a-828f6c937fcb` 实际完成，主会话 `2026-1103-1631-543ncqmd` 的 log_seq 8 仅发布 1/2。
- 随后普通输入请求先问提醒时间，执行进入 waiting_for_input。等待期间通过真实目标页完成手机账单和买打印纸，操作 3/4；原生回答 B “上午十点。不过手机账单已经处理好了，不用提醒了。”恢复原问题，log_seq 51 仅发布 3/4，未再发布 1/2。回答 command `3cc8db7c-3837-4205-ad17-ec87bc9e6d9d` completed，工具结果持久发布“不设提醒”及两目标已完成。
- 下一条普通输入 `13f996d5-79f3-4ad5-986d-e4cb27f410db` completed，正确发布 3 完成/1 暂停，无新增事件资料。
- 真实手动压缩完成（log_seq 86），再输入 `a191d943-94de-4d8a-8bd2-243697de8f42`，执行 completed，持久回答最后操作的是手机账单/买打印纸、均已完成；没有旧事件重放。
- `proof.json` 对比持久 commands 和 BA 原始历史：五次用户/回答输入的事件批次依次为 `[1,2] / [] / [3,4] / [] / []`，事件 1–4 全历史发布次数均为 1。HTTP ACK 或 sent 没有代替指定执行完成证据。

本次触达 I1/I2/I4/I5 的冻结、回答及恢复投影；I3 沿真实工具通道回到 PA 持久消息，并证明后续输入可继续。共享 SDK、内置 Web、扩展与嵌入宿主均消费同一 BA 合并入口，无宿主协议变更；全量 loop 回归覆盖 steer、handoff、恢复及 child questions。未做这些宿主的逐一浏览器操作，Python 无改动或新增 event loop 工作。

该结果解决上述原生恢复覆盖阻塞，不能据此宣称整个 #4249 已验收：本次 A 的回答仍主动询问是否恢复已完成目标，另有线上大资料 P1 待处理。保留首次模型行为和未验证项；PR #4234 保持 OPEN，不部署用户 PA。

### 两项大资料 P1 与最终构建查询（2026-11-04）

PR 的两条真实 P1 分别是：16 个合法 4000 字符目标的当前事项超过 SDK 单项 64000 字符限制；一条 33000 字符记录替换为另一条合法记录时，操作正文含变更前后而超过同一限制。两者都会在 prepared input 持久化前失败，让后续输入卡在同一批资料。已用实际 `snapshotContextAttachments` 重现旧实现拒绝，保留 `pa-large-before.log`。

目标/操作的 Context 摘要各限制为 **32 KiB UTF-8**（不新增环境变量），正常短资料原样保留，超长时明确标记部分摘要并提供完整记录查询。目标目录/详情沿用现有查询；界面操作复用 `query_work_records(kind="ui-events")`，列表按 before/limit 分页、单条按 id 查询。操作原记录、游标及批次上下界不删减；大批次页脚给出总条数与编号范围。

真实大资料验证又暴露了返回通道的第二个边界：MCP 文本最多 20000 字节，直接返回完整大记录仍被截断。首次请求 `1e5996d0-c3c8-4e67-8144-4fc6dd474cef` 的工具调用/截断证据保存在 `large-first-failure.json`，通过正常 stopAssistant 停止该隔离执行，不删失败历史。最终单条详情按 **8 KiB UTF-8** 分段，offset/nextOffset 按 Unicode 字符计，textLength 给出完整长度；列表摘要预算按返回条数收敛，避免列表本身再次超过 MCP 上限。没有新增工具、模型编排、唤醒或持久状态。

最终构建真实结果见 box `large-proof.json`：20 个目标（其中 16 个合法长描述）、两次真实 Mod 业务处理函数保存，输入携带的当前事项/界面操作均为 32768 字节，成功进入 runner。补齐分段读取后，普通输入 `large-retry`（原请求身份见本地 `large-retry/user-request.json` 及 command `6f7ec470-1a64-473b-922b-10f3d1bc8740`）实际调用 ui-events 的 id/offset 查询，读到尾部新 tag「云杉七号」，指定执行 completed，结果持久发布。完整操作没有只停留在数据库而无法让模型读取。

PA 最终代码 typecheck/build、**416/416** 回归通过，新增一项真实大资料回归覆盖 SDK 验证、完整详情分段还原、Unicode 与跨 owner 隔离；没有为常量或提示词增加测试。日志 `pa-build-final2.log` / `pa-tests-final.log`。一次从仓库根执行单文件测试导致 QuickJS worker 找不到依赖，改回既有 PA 工作目录运行通过，不改依赖或测试基础设施来掩盖。

对于早先模型主动添加恢复邀请，保留已有通用沟通规则，将“只查询现状”一句明确为说明事实后结束，不在结尾附加“需要我……吗”的邀请；不对目标状态添加服务端话术过滤或专用分支。最终普通案例继续单独重跑。用户随后明确授权：review 与端到端通过后合并 main、发布 BA/PA 独立编号 beta 并部署 preview-app，此授权取代前文保持 PR OPEN/不部署的约定；发布结果另记。

### 最终资料语义、组合预算及升级边界（2026-11-04）

本段补充并取代前文“只改提示词即可改善追问”的推断。保留 `final-expense-progress.json`、`final-after-compaction.json`、`current-state-expense-progress.json` 等首次失败：模型曾把“平台没有票据文件或任务记录”反推成“票据还没收拾”。定位到资料还在同时提供未改变的旧说明/计划，单独重复提示规则不足以解决。

最终领域边界如下：

- 状态点击的界面事件只描述状态改变及真正修改的字段，不把整份未改变的旧目标说明重复作为“变更后”注入。完整原始快照仍在唯一的 goal_events 中，没有删除历史。
- 当前事项保留所有目标的当前状态目录；仅活跃目标提供当前说明/后续计划，非活跃目标即使仍关联在途任务也不把旧计划重新描述为待办。这里没有最近操作列表、操作人或事件原因，B5 的状态/事件分离仍成立。
- 非活跃目标的默认详情只返回当前状态和最新决定；旧说明/计划须明确以 `query_work_records(kind="goal", scope="history")` 查询。历史保留，当前问题不默认夹带旧计划。
- 重要的消息发布通道约定放到 main 提示词开头；只问现状时不扩展为核验或恢复要求。原始普通输出仍只进 Debug，不增加自动转发或补一次模型调用的后端流程。`final4-a-completed.json` 的一次漏发布保留为失败；最终 `final5/` 的列表、提问、回答、清单与压缩后追问均实际发布。
- 界面事件按该条输入冻结的时区展示操作时间，复用 input-time 的格式化函数，防止 UTC 日期被直接解释为本地的“昨天”。已经冻结的旧请求不重新格式化；新增午夜跨日回归覆盖 UTC→Asia/Shanghai。

线上 P2 `Budget summaries against the combined attachment size` 的组合路径也实际存在，已处理：在 SDK 冻结前，普通发送和原生回答调用同一个 `fitContextSummaries`，按全部附件 JSON 序列化后的 256 KiB 总量收敛两份可查询摘要（最低各 1 KiB），外部事件原文不变；若其他资料本身已无法满足 SDK 约束，仍保留原校验，不丢弃外部资料。回归使用实际 planPushes 的四条 49500 字符事件加长目标/操作摘要，原组合稳定被 SDK 拒绝，收敛后通过，外部数据和重试结果完全相同。没有新游标、环境变量、模型状态机或唤醒。

最终构建：`pa-build-final8.log`，PA **417/417**（`pa-tests-final8.log`）。新增的第二项测试针对实际升级数据中的退役角色问题：preview-app 有 4 条旧 goal 角色的原生等待。调度只选择现有角色，提问只允许 main/worker 原生续接；退役角色的旧卡片投影为已结束，不再接收无法续接的原生回答。原记录/问题/输入未删除、未伪造回答、未迁成另一条执行，也未恢复旧角色运行机制。旧 native 续接不作兼容承诺。

box 最终 `validation5/` / 本地 `final5/` 使用固定 Flash、真实目标页、Mod、BA runner、PostgreSQL 和 PA 持久时间线，`final5-proof.json` 核验：

- 列表请求 `a43e67fb-69c3-4c99-bd3b-8aeed9f7df08` 实际 completed 并发布，完成目标/进行中目标与界面一致。首次报销追问说明用户自行完成，没有执行恢复或改变状态；回复仍会解释平台能看到的历史资料，不将缺少平台留痕认定为应恢复目标。
- 提问请求 `c580209b-d48a-4df9-bb25-0092962a645d` 进入 waiting_for_input；期间真实暂停水费、删除牛奶。PA 进程更新重启后仍能原生回答，回答 command `ef5b6bb0-80f5-4a70-b920-446fb2c15c13` completed 并持久发布“不设提醒”。没有以重建会话或普通消息冒充原生恢复。
- 后续清单请求 `958c17f3-85f0-4227-982e-99c322bae09c` completed，真实查询并发布苹果、面包，明确牛奶已删除。
- 真实压缩位于主会话 `2026-1103-1659-xle82qn2` log_seq 113。压缩后请求 `11d83005-6124-4a2a-9e21-6a27c8ac7088` completed，结果实际发布，目标仍为用户勾选完成，没有重开目标或新增任务/提醒。
- 六次用户/回答输入的事件批次是 `[1] / [] / [] / [2,3] / [] / []`，三个事件全历史发布次数均为 1；回答中 2/3 的时间为冻结的 Asia/Shanghai。先前 4 事件的原生恢复专项和大资料专项仍保留，各自证明不同组合，不将它们合并冒充同一个执行。

preview-app 升级准备：原运行 BA beta.70、PA beta.41。全量 PA 数据、配置与 BA 版本配置备份在 `/home/ai/large-artifacts/pa4249-upgrade-20261103T164646Z/backup/`；SQLite backup API 生成一致副本，integrity_check=ok。断网的候选启动校验（不 start engine）证明原有 **73 张表、526 个文件**的内容和密钥/附件均保持不变。首次校验因副本 root 权限无法被 node 用户读取而退出，使用仅针对副本的 root 校验通过；线上原文件仍是 ai:ai 600，正式镜像 node 用户与原部署一致。发布后还需用正式产物再次校验与真实公开地址验收。
