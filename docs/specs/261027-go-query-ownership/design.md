# Go 查询所有权收口

基线 `05d686cc1`，关联 #3991、#2201。本期是四个顺序 PR 的第一项。

## 边界

连接器目录由 Go sessionmcp 拥有，原先 root/child prepare 经 Python 的 Context fetcher 再请求 Go。改为 serverapi 在补充其他 Go Context 时读取同一内部目录接口并生成原名称、order、source/display 的原子；Python 只保留 system guidance。空目录为 absent，读取失败为 unavailable，排序和 HTML 转义沿用原值。标准 ContextProjector 继续负责去重、移除和失败保留。源失败不阻断其他 Context。

持锁准入保留会话存活/所有权复查，改为受 service-key 保护的 Go 内部校验，直接读取 sessions。删除/归属不符404，数据库异常503。取消和临时故障沿用已有 preclaim 语义，不提交 run_start，不释放未提交的输入。BSS 容器绑定由首次真实执行时的 prepare-sandbox 提供；删除始终返回空 binding 的 Python 查询和旧 Docker 绑定竞争夹具。

## 入口与消费

root、恢复重新 prepare、child spec 共用 Go connector atom；Python 不再返回同名空原子，避免一次 remove 后一次 present。Web、扩展、嵌入 SDK、Python SDK 仍消费已有持久 Context/投影，不新增事件或公开接口。HTTP 内部端点沿用 service-key 与公开 internal 阻断。

## 不做什么

不改其它 Prompt/Context、模板、记忆、模型配置、SDK、数据库结构、部署和资源准备。不用兼容分支保留旧 binding API。不宣称真实容量提升。

## 验证

定向覆盖真实 root/child HTTP 路径、连接器Unicode/转义/凭据不泄露、空目录/失败/更新，Go Context 投影去重/移除/失败保留；持锁删除/归属校验及故障保留输入、释放锁/租约。运行受影响 Go/Python 回归和 lint；结果交付时补充。

### 本地结果

- `go test ./ba/internal/runner/serverapi ./ba/internal/runner/tools ./ba/internal/server -count=1` 通过（同次 loop 初次编译发现旧夹具依赖后已清理）。
- `go test ./ba/internal/runner/loop ./ba/internal/runner/context -count=1` 通过，loop 125.6s。
- `go test -race ./ba/internal/runner/serverapi ./ba/internal/server -run 'TestConnectorContext|TestPluginCatalog|TestRunnerSessionAccess' -count=1` 通过。
- `go build ./ba/cmd/ba ./ba/cmd/runner` 通过。
- 两组定向 Python：49 passed、1 skipped（原有可选环境用例）。受影响 Python ruff 通过，`git diff --check` 通过。
- 未运行真实模型、BSS部署或并发容量压测；本项没有数据库写入/schema变更，新所有权SQL已覆盖SQLite正确账号/其他账号/删除/DB故障。

## Review 后的组合语义补充

Python 的冻结续跑通过原始历史重建 Context，即使注册表已移除连接器 loader，仍可能返回冻结的连接器目录。因此 prepare 内部响应携带 assembly 的 `contexts_frozen` 事实；Go 在该事实成立时保留返回集合（包括空集合），不再次查询或追加连接器。分组工作目录变化导致重新装配时该事实为 false，连接器与其他新请求来源一起刷新。不根据 start_reason 独立推断冻结，避免与 Python 的实际 thaw 判断分叉。

Go 原子显式声明 `unavailable_retention="baseline"`，复用 Python 已有来源策略概念。投影器只有遇到声明该策略且没有显式 retained_value 的失败原子时，才在原始分支中恢复该来源最后的 full_content；可见性仍以压缩折叠后的历史判断。最后一次事实为 removed 时不恢复；未声明 baseline 的原子不从不可见历史恢复。这样目录读取失败发生在压缩之后时仍能恢复旧完整目录，又不会把明确移除当成临时失败。

目录来源保持原来的 5 秒独立加载预算，失败后返回 unavailable，不采用插件实际执行的 150 秒预算。验证覆盖冻结目录/空集合不重查、工作目录变化 thaw、压缩后失败恢复、移除不复活、visible-only 不恢复，以及预算检查；不使用长 sleep。

Review 修复验证：`go test -race ./ba/internal/runner/serverapi ./ba/internal/runner/context -count=1` 通过；`uv run pytest -q -n 0 --timeout=30 host/tests/test_context_load_run.py tests/test_runner_child_memory_policy.py tests/test_s1_prechat_resource_sync.py` 为 20 passed、2 个 process 用例默认跳过；随后以 `--run-process` 单独补跑 `test_continuation_reuses_frozen_contexts_without_loading`，真实 Python 查询服务与 Go 子进程链路的 present/empty 两例通过。相关 ruff、`go build ./ba/cmd/ba ./ba/cmd/runner` 与 `git diff --check` 通过。未改 loop 逻辑，不重复全量 loop 回归；未做部署和现场容量压测。
