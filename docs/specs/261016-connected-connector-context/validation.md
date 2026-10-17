# 验证记录

日期：2026-10-16。关联 #3679。

## 本地检查

- Python：225 项通过，覆盖新增连接器 Context、默认目录过滤、root/child 接线、提示词装配、记忆及其他既有 Context、daemon 与 Skill 契约。
  - `uv run pytest -q host/tests/test_connector_context.py host/tests/test_prompt_assembly.py host/tests/test_builtin_prompt_contexts.py host/tests/test_context_recall_migration.py tests/test_runner_child_memory_policy.py tests/test_orchestrator_prompt.py tests/test_daemon_builtin_skills_prompt.py tests/test_runner_skill_contract.py --tb=short`
- Go：`internal/server`、`internal/host/sessionmcp` 全套通过；`internal/runner/tools`、`internal/runner/context`、`internal/runner/loop` 全套通过。新增配置版本用例后再运行 `TestSandboxConnectorsWithoutHub` 通过。
- Ruff 与 `git diff --check` 通过。`scripts/check_native_extensions.sh` 通过，548 个模块原生编译成功。

## 功能与边界

`TestSandboxConnectorsWithoutHub` 使用真实包解析、SQLite 状态、加密配置、工具缓存、目录和准入，仅替代 ERP 网络与沙盒传输：

- 两个新沙盒对话均为 `plugin_selection=[]`，可获得有效连接器目录、搜索业务工具并调用成功，连接不写入对话选择。
- 搜索复用持久工具目录，不启动额外 stdio；生命周期工具不进入工具搜索结果。
- 其他用户和无权访问的会话无法读取连接器；daemon 不获得连接器 Context。
- 已断开、配置版本变化、包内容变化均撤回目录并拒绝业务调用；断开后缓存目录也不能恢复调用。
- 现有 `TestPluginDispatchReadsCurrentInstallationSelectionAndDigest` 仍验证普通插件取消选择后不能调用。

`test_connector_context.py` 验证异步领域来源接线、稳定排序、转义、仅输出公开字段、空集合与读取失败、默认目录只隐藏目标条目。`test_runner_child_memory_policy.py` 同时验证 child 保留连接器来源及既有记忆策略。

## 226 真实模型与业务调用

没有替换或重启线上 BA/runner。使用当前改动编译的隔离 Go 验收程序，在既有 BA 容器旁路运行当前 Store、内部 handler、lazy 工具 dispatcher 和沙盒 MCP 通道；Python 使用当前新增的 connector Context 模块生成目录及系统指引。服务身份、模型配置、用户连接状态和私有凭据从既有通道读取，不写入日志或文档。

首次验证：新会话 `connector-context-probe-20261016-073148`，`plugin_selection=[]`；真实模型 `deepseek-4.1-flash`，仅提供 lazy 搜索和调用两个工具。

用户消息：

> 查一下我当前的 GPU 实例列表。只查询，不开机、不关机，也不租用机器。

模型自主执行：

1. `lazy:search`：成功，返回工具说明和参数。
2. `lazy:run` → `plugin:connector.personal.autodl-gpu/autodl/my_instances_list`：成功，业务结果 542 bytes。

整体耗时 11.53 秒；选择列表结束时仍为 `[]`。测试会话记录和生成目录清理，不更改账号连接或 GPU 实例。

完整工具集合复验：新会话 `connector-context-probe-20261016-073526`，同样的用户消息，模型可见实际配置的 16 个工具，并提供原有各类 present Context；只对旧进程的技能目录应用本轮已独立验证的目标条目过滤，再加入新增连接器 Context。模型再次自主选择 `lazy:search` → `lazy:run`，业务调用成功，返回 542 bytes，耗时 11.24 秒；没有指定 tool_choice，也没有在用户消息中提供连接器名称或 ID。测试只允许执行只读实例列表，未执行开机、关机、租机。

最终程序输出：

```text
available_tool_definitions=16
step=0 tool=lazy:search is_error=false result_bytes=3434
step=1 tool=lazy:run is_error=false result_bytes=542
LIVE_BUSINESS_TOOL=plugin:connector.personal.autodl-gpu/autodl/my_instances_list
LIVE_SUCCESS session=connector-context-probe-20261016-073526 selection=[] model=deepseek-4.1-flash
PASS (11.24s)
```

性能修订后再次以完整 16 工具集合实测：会话 `connector-context-probe-20261016-074815`，模型先搜索，第一次调用含多余参数被既有参数校验拒绝；收到工具反馈后自行修正并成功调用同一只读实例列表，业务结果 543 bytes，耗时 14.09 秒，选择仍为 `[]`。没有放宽通用工具参数校验；会话和生成目录已清理。

## 包快照性能审查

处理 P2 审查：原有 Local.Resolve 每次都会边哈希边复制整个包，即便最终复用旧摘要，也产生临时文件。现在仍按当前内容计算摘要，命中私有快照后直接返回；新摘要复制时再次哈希，以复制的实际字节发布，不用旧数据库摘要或 mtime 代替内容校验。

- `TestUnchangedConnectorResolveDoesNotStageAnotherCopy`：已有快照后将缓存根设为只读，重复解析仍成功，证明未创建 staging。root 进程下该权限用例按环境跳过。
- `TestLocalConnectorSnapshotIsolationAndUpdates`：保持文件大小和 mtime 的内容修改仍改变摘要；跨用户、旧快照不可变和链接拒绝继续通过。
- Apple M1 Pro / Go 1.26.4，24 MiB 包，已存在快照，每次 5 轮、运行两次：原逻辑 32.5–36.9 ms/op；新逻辑 14.6–15.4 ms/op。仍有与包字节数成比例的内容读取，减少的是重复临时目录及全包写入，不声称零 IO。
  - `go test ./internal/host/sessionmcp -run '^$' -bench BenchmarkConnectedPackageResolve -benchtime=5x -count=2`

以上为部署前隔离验证；部署后的正常聊天验收见下节。


## 226 部署与正常聊天验收

用户明确要求部署后，于 2026-10-16 将 BA 切换为 `blade-agent:connected-context-3d5320629`；`/api/version` 返回 `codex-connected-context-3d5320629`，健康检查通过。

为兼容 226 当前数据库，构建使用既有 `615a970bb` 运行时和 `a16166391` 连接器管理增量，再应用本 PR 的生产代码改动；镜像派生自既有 `connectors-overlay-8a115b768`，保留现有前端与其他补丁。7 个变更 Python 模块以源码覆盖对应原生模块，并在切换前通过镜像导入检查。数据库通过 SQLite backup API 备份，版本仍为 `c58a16d09e72`，未迁移；runner 无本轮代码变化，继续使用现有 `connector-runtime-615a970`。仅重建 BA 服务，BH、BO、BSS、PA、用户沙箱未重建。

通过正常公开 `POST /api/sessions` 创建 sandbox 会话，再经正常 Socket.IO `session:subscribe` 和 `chat:send` 发消息，经过线上 BA、Python Context 装配和现有 runner 完成完整循环。没有旁路调用模型或手动调用连接器。

两个会话均使用以下消息，未传连接器名称、ID 或插件选择：

> 查一下我当前的 GPU 实例列表。只查询，不开机、不关机，也不租用机器。

- `2026-1016-0807-hdpi36x3`
- `2026-1016-0807-87muwap3`

两者均核验真实持久历史：

- `plugin_selection` 为 NULL，等价于未选择任何连接器。
- `skill-catalog` 不含“资源调度入口”；新增 `connector-catalog` 含 `<available_connectors>` 和当前已连接的 AutoDL 来源。
- 模型自主调用 `lazy_tool_search` → `lazy_tool_run`，实际业务工具为 `plugin:connector.personal.autodl-gpu/autodl/my_instances_list`。
- 两次业务调用均成功返回 2 台实例；模型正常生成回复，历史包含 `run_end`。没有调用开机、关机、租机工具，没有读取“资源调度入口” Skill。

部署清单、回滚 compose、数据库备份和去业务数据的验收结果保存在 226 的 `/home/jige/connector-runtime-test/releases/connected-context-3d5320629/`。两个正常验收对话保留供用户核对。

## 2026-10-17 主干适配

五个替代 PR 已全部合入后，按原功能增量重新接入主干，没有带回 #3494 的旧基础实现。移除已被 main 删除的 runtime_type/session_runtime 与 Python path_namespace 检查，智能体沿用当前固定沙盒模型。已连接目录继承共用快照预算并限制记录总量，业务准入从已验证快照构造。

部署前：Python Context/提示词/root-child 49 tests passed。Go 回归及实际 226 部署证据在执行后补充；此前文档中的旧镜像和两个对话仅是历史验收，不能代替本轮部署证明。

本轮部署前已对 226 的 SQLite backup 副本运行当前主干的真实 `prepare_sqlite_schema`：迁移由 c58a16d09e72 到 e62a9f4c108b，integrity_check=ok。users=10、sessions=181、connector_connection=14、plugin_configuration=5，迁移前后计数相同。旧 pending_chat_messages 表仅报告额外历史表，保留未删除。

Go sessionmcp/server 全套通过，另单独覆盖超过 4096 条连接记录时拒绝继续枚举。本轮镜像固定生产源码 e27f7f334；此处后续提交仅补文档，不改镜像中的生产代码。
