# 删除 Python 事件投影

## 结果与边界

基线 `b542de94ab75ab7a2f9fa33ef197b3ee87976251`，#3264 已将会话历史、轮次目录与命令查询交给 Go。删除 `host/projections`，不改变 Go/TS 投影、公开接口、raw Socket.IO、会话统计、后台任务状态或看板 partial 节流。无新增 env、版本校验、fallback 或 CI job。

## 存续能力

`visible_history_entries` 原样移到 `host/sessions/history_view.py`，仍由统计快照读取一次主分支，并按相同 parent/loop 规则补入子循环；没有增加 IO、分支或兼容格式。`background_task_status` 原样移到 bridge 作为私有函数；bridge partial 的 0.05 秒常量归 bridge 所有，raw 事件 0.2 秒节流保持不变。删除 host 懒加载表里的五个投影类型。

bridge 生产路径一直转发原始事件，不调用 Python builder。测试中的 Context emitter 改为本地构造 `context:entry` Event；涉及内部字段时使用仍存续的 Context sanitizer，不重建生产 emitter。业务 Context、主题、回放测试保留模型输入/持久记录/Go live 快照断言；Python UI 投影断言由 Go/TS 承担。现有跨语言测试继续执行真实 Go REST、local/routed bridge 和 SDK，turns 定位继续逐字段比较 #3264 的旧 Python 固定输出。

## 删除测试的语义归属

| 删除的测试文件 | 原语义 | 已存在的承担者 |
|---|---|---|
| test_projection_builder.py | turn/工具结果/Context/流式与历史归一 | Go TestProjectionBuilderHistoryAndLiveOrdinaryShapeMatch、TestProjectionBuilderProjectsContextEntryLiveAndHistory、TestProjectionBuilderHistoryReconstructsToolResultAndMemory |
| test_projection_streaming.py | delta、终态、子循环、暂停/恢复 | Go TestSharedEventTerminalChildFixture、TestDurableChildLifecycleAndTimingMatchHistory、TestDurableChildPauseAndResumeMatchHistory；TS contract-fixture.test.ts |
| test_projection_bootstrap.py | reload恢复、最新turn、子循环恢复 | Go TestBootstrapKeepsCompactionOutOfMutableLatestIndex、TestBootstrapKeepsHistoryMarkersOutOfMutableLatestIndex、TestBootstrapChildAnswerAfterCompactionUpdatesAssistantTurns |
| test_projection_builder_tool_bridge.py | 工具bridge/UI及归属 | Go TestHistoryToolBridgeAndUITurns、TestToolBridgeAttachmentRequiresOwner、TestBuilderPreservesMCPAppAcrossLiveAndHistory |
| test_compaction_event_consistency.py | 压缩开始/结束/失败与历史一致 | Go TestDurableCompactionRecordsMatchHistory、TestRunnerCompactionLiveHistoryFieldsMatch、TestCompactionTrackerPreservesFailureAcrossEnd |
| test_projection_child_pause.py | 子循环暂停、回答后恢复 | Go TestChildPauseUpdatesBothSidesAndClearsByID、TestChildPauseKeepsModelCallAndRestoresJSONAfterAnswer、TestDurableChildPauseAndResumeMatchHistory |
| test_projection_compaction.py | compaction字段及独立turn | Go TestCompactionSummaryAndTurnNormalization、TestBuilderHistoryRetainsMetadataOnlyFailedCompaction |
| test_projection_context.py | Context流式/历史及字段红线 | Go TestProjectionBuilderProjectsContextEntryLiveAndHistory、TestSharedEventTerminalChildFixture；TS contract-fixture.test.ts；现有 SDK context-parity-artifact |
| test_server_projected_turn_pagination.py | native折叠、followup/timing、工具error、compaction一致 | Go TestProjectionBuilderRestoresDetachedAnnotationsAfterNativeFold、TestProjectionBuilderFoldPrefersReportedTimingAndKeepsEarlierDuration、TestDurableCompactionRecordsMatchHistory；TS tool-call/history 用例 |
| projection_fixtures.py（helper） | builder专用FakeStore/strip_turn及Event工厂 | builder测试删除后无消费者；存续测试直接使用 core Event |

部分删除：delta_throttle 的 builder 用例由 Go TestProjectionBuilderDeltaFlushDistinguishesDefaultAndExplicitZero / TestSharedEventTerminalChildFixture 和 SDK 流式测试承担，bridge用例保留。context_contract_fixture 的 Python UI 半边由 Go/TS 相同 `event_terminal_child.json` 承担，Context半边保留。context_injection_policy 的 Python UI 等价用例由 Go Context parity承担，其注入策略测试保留。

## 验证与回滚

删除前 Python shared fixture 6项通过。固定 `event_terminal_child.json` SHA256 为 `106f6f96e31d5958256e3478a77e91794d8f5b0fc64e39cbb5f3dc1aef0a8105`，turns_locate 亦保持原内容；不从新实现生成预期。Go/TS继续消费共享样本并在原CI链验证，未新增删除守护测试。

本 PR 合并后 **#3264 不能单独回滚**：需要先回滚 #3265，恢复其删除路由依赖的 Python 包，再回滚 #3264。未实测生产Linux容器、实际daemon/sandbox整链；本项不复制新的运行时能力到daemon。最终命令、结果和未覆盖组合以PR证据表为准。

进程验证 80 项通过、1 项失败：回放转自主 Context 基线对比在改动前的 `b542de94a` 完整源码快照上同样失败（#3295），不调整既有业务断言。该组合尚未验证通过。
