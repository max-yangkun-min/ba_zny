# 本地验证

## Python 与事件循环

所有命令在本background worktree运行，显式 `UV_PROJECT_ENVIRONMENT=$PWD/.venv`。实际模块路径：

- `host/src/blade_agent/host/execution/bg_registry.py`
- `server/src/blade_agent/server/runner_adapter.py`

两者 `__file__` 均在 `/Users/yangliu35/.herdr/worktrees/blade-agent/worktree-brave-meadow-7b68-background/` 下，未使用其它worktree虚拟环境。

- `uv run pytest -q -n 0 tests/test_bg_registry.py tests/test_s1_lifecycle_guards.py tests/test_go_background_facade.py tests/test_host_execution.py --timeout=30`：90 passed、2 process默认skip。
- `uv run pytest -q -n 0 --run-process tests/test_host_execution.py -m process --timeout=30`：2 passed（后台创建与ID碰撞）。停止的真实Linux语义转移至Go+BSS验证，Python不保留第二套停止实现。
- `uv run pytest -q -n 0 tests/test_agent_board_task_runs.py tests/test_sandbox_service_provider.py tests/test_operations_background_paths.py --timeout=30`：80 passed、2环境skip。
- `uv run pytest -q -n 4 --dist loadfile tests/test_sandbox_engine.py tests/test_host_sessions.py tests/test_server_sessions_routes.py tests/test_engine_startup.py tests/test_runtime_query_dependencies.py tests/test_operations_runtime_binding.py --timeout=30`：115 passed、1环境skip。
- 删除旧signal primitive后重跑6组受影响Python回归：163 passed、3环境skip。
- `uv run pytest -q -n 0 --run-process tests/test_bg_wrapper_script.py tests/test_host_execution.py -m process --timeout=30`：9 passed，覆盖现有wrapper真实信号/等待/result顺序及创建/ID碰撞。
- 修改的Python文件与测试 `ruff check` 通过。
- `uv run --with cython --with setuptools python scripts/build_native_extensions.py --check --staged --jobs 4`：删除旧signal primitive后全部14个修改模块原生编译通过（12 host、2 server）。

冻结owner读取在线程中完成，取消会等待该线程收尾；日志、状态与停止均经异步HTTP，不在Python event loop增加磁盘扫描、日志计数或轮询等待。现有回归使用线程门闩验证此边界。保留的预算/通知代码没有新增热路径IO。

## Go 状态与协议

- `go test -race ./internal/runner -run 'TestBackground|TestCancelledTask|TestLostTask|TestMissingBackground|TestNotifiedBackground' -count=1`：通过，覆盖原通知路径。
- `go test -race ./internal/runner -run 'TestBackground(Python|Public|Stop|Log|Query)' -count=1`：通过。18组真实Python状态样本、无索引/已通知查询、TERM/真实result/KILL/identity mismatch/UNKNOWN/starting/cancel、持久化lost与迟到真result、日志UTF8替换/CRLF/Unicode换行/tail0/2MiB窗口。

- `go test ./internal/runner ./internal/runner/tools ./internal/runner/serverapi -count=1`：三个包通过。
- `go build ./cmd/ba ./cmd/runner`：通过。

## SDK 消费

使用本worktree离线缓存安装依赖，未下载新包，未修改lockfile。

- `pnpm --filter @blade-hq/agent-client typecheck`：通过。
- `pnpm --filter @blade-hq/agent-client exec vitest run tests/dual-channel.test.ts tests/blade-client.test.ts`：74 passed。
- `pnpm --filter @blade-hq/agent-client gen:types:check`：通过，无SDK公开类型变化。

SDK `SessionsResource` 的列表、日志详情和停止继续调用原公开URL；lazy工具仍经平台API调用同一路由。未变更Web/扩展/嵌入SDK的协议或渲染行为。

真实BSS/Linux与Go handler、权限、生成路由验证单独追加；本记录不宣称容量或正式部署验收。


## Go HTTP 与真实 BSS/Linux

- 独立 disposable BSS fixture：真实 Go owner-only HTTP → readonly Lookup → RunCommand（daemon 未连接时真实 Exec.Start/Attach）→ Linux 进程组；普通 TERM 确认约63ms，忽略 TERM 的进程在3秒等待后 KILL 确认约3.25s。查询返回日志与running，非owner停止403，两种最终均cancelled。
- 停止唯一测试容器后，相同HTTP stop返回`ok=false/reason=probe_unknown`，不伪造终态；随后docker inspect确认容器仍为false，没有唤醒。
- 权限与删除后受限teardown、query类型/作用域、tail0、公开container log_path契约测试已补。旧platform fallback夹具改用仍由Python承载的room-agent/files，避免迁移后的后台路由充当retained路由。
- 这是隔离功能/进程验证，不代表生产部署或容量验收。全Go受影响包、server race、vet/build、nginx生成和Python nginx断言见PR最终结果。
