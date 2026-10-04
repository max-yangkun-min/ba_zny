# R01 验收与旧断言归属

## 迁移映射

| 旧断言 / 场景 | 保留或迁移后的 owner |
| --- | --- |
| `test_real_prompt_contributor_changes_publish_on_next_user_input` 的真实说明文件/skill/cwd 输入 | 改名 `test_real_prompt_contributor_reports_source_changes`，保留实际 contributor assemble 单测；写入决策由新增 query+Go lifecycle 测试验证 |
| rewind 当前说明文件、选中 parent chain、不回读废弃分支 | `test_rewind_reprojects_current_instruction_file_from_selected_branch` 直接验证仍存活的 Python historical/child projector，不再调用 root opening |
| `test_open_step_persists_contexts_before_direct_user_on_real_parent_chain` 的三个 Context 排序/父链/model/投影一致 | `test_go_writer_orders_multiple_contexts_before_user` 与原有 `test_chat_orchestrator_opens_contexts_before_user_on_real_jsonl_chain`，均真实 Go writer |
| `test_open_step_projects_and_builds_history_off_event_loop` | 删除：断言仅约束已退役 Python opening 的线程分派，没有生产行为；生产 query 沿用既有 worker 边界，本项无新增热路径 |
| `test_open_step_continuation_adds_no_context_entries` | 删除旧入口形式；保留 `test_continuation_reuses_frozen_contexts_without_loading` 两个参数及 `test_ask_user_resume_applies_explicit_kb_clear`；它们调用真实 runtime services |
| `test_once_injects_only_after_a_successful_load` | 保留 Python assembler + live child projector 单测；Go initial/Unavailable 行为由 `TestProjectPresentRetainedThenRemoved` 与新增 query+Go lifecycle 覆盖 |
| `test_once_holds_the_first_value_across_loads_and_removal` | 保留 child projector 直接单测；新增 query+Go lifecycle 的 once 参数覆盖真实 root |
| `test_failed_load_restores_a_folded_out_value_and_keeps_the_error` | 保留 child projector retained_value/errors 单测；新增 query+Go lifecycle 两个参数覆盖压缩后失败完整恢复 |
| `test_cancelled_load_writes_no_context_entry` | 保留 assembler CancelledError 向上传播/no history 单测，不复活 opening |
| `test_once_injection_has_one_projection_for_stream_and_history` | 保留有效 Python historical projector/emit 脱敏一致性单测；Go 对应 `TestProjectionBuilderProjectsContextEntryLiveAndHistory`，新增多 Context 测试覆盖真实 writer/catch-up |
| `test_agent_instructions_tool_change_waits_for_next_user_input` | 保留 contributor 与历史 projector 单测（工具写文件后历史尚无新 Context、重新 assemble 读新值、changed）；根写入顺序由 query+Go 测试承担 |
| `test_compactor_folds_context_but_excludes_it_from_summary_input` | 保留 Python Compactor summary 排除、历史不可见与 child projector 重建完整值/历史投影断言；Go owner 为 `TestProjectRehydratesContextAfterCompaction`、`TestProjectRehydratesSnapshotAtCompactionBoundary` |
| 两个 forced rehydrator tool/archive-tip 场景 | 保留现有桥接到 `TestS1FrozenContextKeepsToolChain` 的 Go 测试 |
| once forced compaction 不重新 load | 保留桥接到 `TestS1CompactionReusesFrozenOnceContext` 的现有测试 |
| MCP repeat/order-change/restart/late-result/diff/remove/retry/Unavailable/secret | 全部保留 root `test_plugin_mcp_prompt_projection.py` 的 contributor/Python child-projector 断言，helper 明确为 `_project`；新增 `test_mcp_secrets_stay_out_of_go_model_and_durable_history` 通过真实 Go writer 验证 secret |

## 已执行检查

- 锁定依赖 `UV_CACHE_DIR=/tmp/blade-uv-cache uv sync --frozen`：成功
- 官方 Go 1.24.13 安装并运行 `go version`：成功，仓库要求 Go 1.24.0
- 五个迁移文件 focused pytest（`-m 'not process'`）：93 passed，7 deselected
- 六个 affected suites 完整 focused pytest（`--run-process`，含新增真实 query+Go 测试）：104 passed，2 个上游 websockets deprecation warnings
- 保留的 historical/topic suites（`-m 'not process'`）：19 passed，10 deselected
- 默认全仓 `pytest --collect-only -q`：7,837 tests collected，0 errors；不再加载退役符号
- Native Go `go test ./internal/runner/context ./internal/runner/loop ./internal/host/projections -count=1`：三个 package 全通过
- 变异检查：临时禁用 Go projector 的 unchanged/once 去重分支，新增 refresh query+writer 用例在第二次输入检测到 2 条 Context 而应为 1 条，按预期失败；随后完整恢复生产源码并重跑 focused suite
- 受影响 Python 文件 Ruff：通过；`git diff --check`：通过
- 全仓 production/tests 符号检索：删除的三个模块与 factory/drainer 没有 import/消费残留（说明文档可记录历史名字）

## 执行限制

首次 Go 构建被私有 OAuth SDK 的公开下载渠道阻塞。随后使用授权获取的官方 `sdk/go/v0.4.22` 精确源码（21 个文件，Git blob hash 均核对官方 tag），通过临时外部 modfile 的 replace 加 `GOWORK=off` 成功运行真实集成；仓库 go.mod/go.sum/go.work 均未修改，没有伪造 SDK 或绕过认证。官方 Go 为 1.24.13，public dependencies 保持原有锁定版本。

原有集成断言曾把 provider 消息当作未经 normalize 的历史消息；真实运行证实 Go 会合并相邻 user-role 内容。修正测试验证 durable Context/user entry 仍分别持久化、model 内容按原顺序精确合并，未改变生产行为。

未执行全量 pytest、Docker 或线上模型测试；fixture 使用确定性 no-tool model，Python query/Go projector/Go writer/history/catch-up 都是真实实现。
