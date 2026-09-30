# R2 历史写入准备与 S1 接线清单

Related to #3149、#3161。依据 design §4.3 与 P9-plan §6。准备阶段不注册生产入口、不启动扫描、不替换 Python writer；以下「S1」均是切换时必须完成的工作，不能据此关闭 issue。

## 写规则与消费接口

`runner.HistoryWrites.Open` 非阻塞取得旁路文件锁，先 `Drain` 命令流积压；成功后返回必须 Close 的 `sessions.Writer`。`Submit` 使用同一 `HistoryWrite` 处理直写和 AppendRecord/Truncate；锁忙只投递，不看 Redis lease。返回空 Entry 表示尚未执行；调用方不得把它当成已写日志。请求方提供稳定 command_id，重试时复用。

`HistoryWrite.BranchTip` 的 nil 表示会话级操作，空字符串指针表示空分支。收尾注解允许原 tip 仍处于当前祖先链上；会改变分支的记录要求原 tip 等于当前 tip。RunID 可指向已结束的来源 run，但必须有其 run_start。校验失败写 `history_write_result(status=stale_target)` 后确认，不静默把旧操作放到新分支。AppendRecord 接受已规范化 Entry（调用者准备 id、时间、父节点、loop_name、图片资产），不重新实现 Python 业务归一化。

`TruncateWithCommand` 将 command_id 与 epoch/high-water 放在同一次原子替换中。`DrainRunCommands` 在配对边界处理历史命令，Truncate 停止当前推进；`WatchStop` 在自动压缩期间先取消压缩。未接生产的 `RewindRunnerSession` 使用同一服务，等待命令回执并补处理释放锁之后的积压。`SubmitRunnerAnswer` 先 Open 排积压再检查待答问题，忙时让调用方重试（回答需要同步完成校验，不能作为未经校验的通用记录投递）。

运行起点的「选择」与「有效性」是两条规则，统一在 StartClaim 排空后、打开新运行工具和任何分支写入前处理，普通运行和手动整理不各自打补丁：默认起点与后台通知使用新活跃 tip；显式起点保留调用方选择（包括仍存在的非活跃分支），但非空 tip 必须存在于排空后的日志。已删除起点立即报错，沿用已有 interrupted run_end 收尾，不追加用户/Context/压缩记录；手动整理的 run_end 保持 compaction_run，不能改业务运行状态。handoff 仍由 StartClaim 校验冻结 tip 属于活跃链，再经过同一存在性检查。矩阵回归覆盖普通/手动整理 × AppendRecord/Truncate/rewind_marker × 默认/有效显式/已删除显式起点，以及清空历史和锁/租约释放。

`DrainIdle(ctx,sid)` 是 R4 daemon worker 扫描器的单会话工作函数：忙则跳过，无持有者则持锁处理；本 PR 不创建扫描器。非历史命令保留给其目标 run。扫描候选由 R4 从 Redis 积压获得，不能用 lease 决定可写性。Redis 读取失败时新持锁者不跳过积压直写；已持锁 run 的正常日志追加仍不依赖 Redis 发布成功。

R4 消费者遇到 truncate 沿用 `consumer.Consumer.RebuildTx` 重建派生数据；收尾提交时传来源 run_id、原分支 tip、稳定业务 command_id。删除/回收/重建/导入须在同一把非阻塞锁里执行，不能先探锁、放锁、再删除。替换文件不能删除旁路锁文件。

## 写入调用关系与切换去向

路径缩写：H = host/src/blade_agent/host，S = server/src/blade_agent/server，C = core/src/blade_agent/core，B = ba/internal。行号以准备基线 51c285823 为参考，接线时以符号为准。

| 类别与当前入口/调用链 | 会话/持有者 | S1 去向 |
|---|---|---|
| H/sessions/manager.py:947 → create_header；_engine_session_create.py:489 初始 mode_change | 新会话，无 | 先创建目录，再 Open 持锁 header/模式；完成后才投 StartRun |
| H/_engine_skills.py:304、S/routes/_solution_test_session.py:69 → create_header | 测试重建；可能有 | 停止并确认无持有者；锁内重建，保留旧高水位/新纪元，失效缓存与重建派生数据 |
| C/runtime/loop.py:_append_entry → on_entry → chat_history._persist_runtime_entry；H/orchestrator/open_step.py:81/96、chat_history.py:222、chat.py:1420、chat_hooks.py:184 | 根/子 run，有 | 删除 Python 循环写；Go loop/child/context/hooks → RunHandle.Append 共用顺序 writer |
| H/engine.py:991；fork_resume.py:214/314 回答；:445/507 父结果；_engine_fork_helper.py:672 child_pause；_engine_helpers.py:1412 | 根/子暂停；有/无 | 根/子回答由 SubmitRunnerAnswer 排积压、校验并落盘再投递；子循环和父结果由持有者写 |
| H/engine.py:1037/1073 mode_change；_engine_helpers.py:1470/1480 finalize_planning；orchestrator/plan_progress.py:628 | 模式/计划，有/无 | 主动模式操作 Submit；计划工具/进度由 runner，PLAN.yaml 仍经会话执行环境 |
| H/engine.py:1299 checkout、:1346 switch_branch → checkout；:1279 isolated.truncate_to | 分支/线性 rewind，有/无 | marker 为规范化 AppendRecord；线性截断为 Truncate，持有者先取消自动压缩；后续 consumer 重建 |
| H/engine.py:1424 turn_error、:1625 post_chat_followup；S/socketio_chat_handlers.py:1440 附近触发收尾；房间/看板完成调用 | 收尾竞争下一轮 | R4 持久待收尾；按原 run/分支 Submit，不依赖 take_pending_* 进程内缓存 |
| H/_engine_memory.py 的提取业务 | 提取/搜索/业务表 | 当前提取没有独立历史 append；若产生记录仍 Submit；业务状态与消费进度按 R4 事务收敛 |
| S/bridge.py:314 turn_timing；H/orchestrator/run_timing.py:39、chat.py:1818 run_timing；H/sessions/console_selection.py:29 | 注解，有/无 | server 注解 Submit；runner timing 自己 Append；不推进会话分支 |
| S/session_guards.py:100 回收提示；session_service/manager 删除及 sandbox reaper 清理 | 回收，有/无 | 提示 Submit；删除/回收必须无持有者持锁执行，忙则跳过/既有停止语义 |
| H/orchestrator/whatif_rerun.py:107/127 → engine.mark_deprecated/restore_deprecated → history | what-if，有/无 | mark/restore 为追加记录，Submit，保留原业务事务/回滚 |
| H/orchestrator/replay.py:179/209/228/244 | 回放目标，有/无 | 规范化消息/Context/结果通过 Submit；回放完成与停止语义不变 |
| H/sessions/compaction/compactor.py:288/475/634；orchestrator/chat_compaction.py:260/264 | 压缩，有 | Go compaction 使用持有者 writer；自动压缩位于 run_end 后释放锁前；删 Python 路径 |
| H/tool_host/workspace.py:316 → session_manager.history_store(...).append（CD） | 平台工具，有 | internal_runner 已返回 workspace_change；runner 在 tool_result 前 Append；S1 删除旧直写分支 |
| S/socketio_chat_handlers.py:335/353/419/1082；socketio_daemon.py:574/595 → history.append | native 输入/回答/电脑 Context/模型/工具结果，有/无 | 保留 native，使用 Submit；每次持锁分配序号，不启动 runner；流式 bridge 仍保留 |
| S/routes/_session_import_export.py:_import_session_zip_file → 解包 .blade/history；测试/历史复制 | 导入目标，无 | 锁内解包与图片转换；拒绝覆盖持有会话；排除包内锁文件；保留高水位、失效缓存/重建派生数据 |
| H/history.load → image_migration.migrate_locked；B/server/history_handlers.go:354 → MigrateImages | 读取隐含写 | 切换同时移除；读接口只读；存量停机 migrate-images，导入复用同一转换函数 |
| H/solutions/builtin/smart_bid/solution.yaml → role.yaml → bid_generate/tools.py:288/560 → paths_io.py:_strip_persisted_child_image_parts | 活动日志直接 write_text | 替换两个调用为请求持有者追加 model_image_filter 或平台工具返回 pending record；不得再原地删除图片；新记录只过滤模型上下文，历史仍显示图片 |

底层覆盖：JsonlHistoryStore 的 create_header/_persist_raw/_rewrite_session_file、append/append_annotation/checkout/truncate_to/mark_deprecated/restore_deprecated；HistoryStore protocol 与 on_entry 回调最终到上述入口。检索 history_store(...) 的读方（checkpoint/board 文件/搜索/index/internal_runner 查询）在读时迁移退出后不再隐含写。

排除误命中：plugin_mcp_runtime.py:history.append(revision) 为内存列表；room append_message 为房间消息表；operations_analytics/prepare.py:_copy_history 为分析副本而非源日志。导出仅读取，导入目标创建后才写；新服务不提供任意绝对路径参数。

Go 写入链：runner owner.StartClaim/FailClaim → HistoryWrites.Open；loop/child/workflow/compaction/background → 已持锁 Writer.Append；background_scan.ScanBackground → HistoryWrites.Open。server/runner_answer 和 runner_rewind 未注册生产路由。生产历史 GET 仍保留 MigrateImages，CLI migrate-images 仍为显式离线命令。

## 验证与剩余接线

定向 Go 回归覆盖同类 Entry 有/无持有者结果一致，命令分页且保留非历史命令，释放后无新 run、命令重试、收尾与下一轮分支保护、截断高水位和原子命令回执。现有 Python history/图片/checkout/what-if 回归作为行为基准；不双写实际用户日志。

S1 还须逐入口规范化并接线，R4 启动 daemon 单点扫描、收尾事务与清理锁约束；导入/重建实际路由、投标实际工具到平台服务的通道与 UI live/history 全字段对照留切换验收。Linux 跨进程锁、真实旧日志、PG 消费/重建和 box 活跃持有者组合不能用本机 miniredis 单测冒充已通过。

本 PR 不删除旧循环、不接生产、不启动扫描、不关闭 issue，不更改业务分类或部署范围，不新增环境变量。

## 导入与投标替代实现

`Writer.ImportHistory` 只能在已持锁 writer 上调用，session_id 由 OpenWriter 固定路径绑定，不接受另一个会话 ID。输入为根 JSONL 与 agent-*.jsonl 的字节，不接受包内路径/锁文件。复用 `convertImageHistory`（从既有 migrateImageFile 原样提取的转换体），同时转换根与旧子日志；原读取迁移的触发、锁和原子写策略保持不变。导入只替换目标 JSONL/子日志，不删旁路锁；追加 truncate 纪元记录，序号高水位取目标旧水位、导入记录与物理行号的最大值。损坏完整行原样保留，残缺尾行按 writer 规则丢弃；已完整但无换行的末行补换行。错误后不允许启动部分导入目标，由导入路由按原失败清理语义处理。

`ChildImageFilter` 从当前记录生成 model_image_filter(entry_ids)，重复请求只包含尚未过滤的图片。`RunHandle.FilterChildImages` 由持有者追加记录，平台工具也可返回同一记录到 pending_history_entries。`FilterModelImages` 只在 Go 的 modelHistory/modelChildHistory 构造模型输入时运行，按原投标函数的图片类型、子 loop 前缀与 tool role 过滤，保留文本和原提示；只作用于明确列出的记录，未来图片不受影响。UI/REST 历史和图片资产不变，这是监工允许的历史显示差异（原实现会让历史图片消失，新实现保留显示）。

图片过滤注解按目标 entry_ids 生效，不按注解自身的 loop_name 或子循环暂停序号限界。子循环回答恢复时，先保留完整会话中的过滤注解，再切出暂停点以前的子循环交互，由同一模型投影应用；暂停后追加的过滤同样生效，不新增持久状态，也不改变子分支尖端或原始图片。回归覆盖 root 注解在暂停前/后写入、无 loop_name/子 loop 注解在暂停后写入，以及恢复后新读图片仍可进入模型。

S1 替换 smart_bid 的两个脚本调用时，通过已授权的内部平台工具请求或工具 pending record 调用上述函数，脚本不读取/写回 session.jsonl。当前两个调用保留是准备阶段的硬边界，不能在准备阶段把原业务效果提前取消。S1 导入路由锁内调用 ImportHistory 后失效 history cache 并触发 RebuildTx；读取路径删除 lazy migration。离线命令与导入使用同一个转换体，不恢复读时写文件。
