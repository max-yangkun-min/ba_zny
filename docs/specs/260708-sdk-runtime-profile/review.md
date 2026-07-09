# 代码审查结论

## 审查范围

- 已按要求先运行 `git diff` 和 `git diff --stat`。
- `git diff --stat` 显示 22 个已跟踪文件变更：Python SDK、host/session compaction、server session/session asset、Web SDK。
- `git status --short` 还显示以下新增文件未被默认 `git diff` 覆盖，但已被当前变更引用并纳入审查：`agent-kit-python/src/blade_agent_kit/types.py`、`host/src/blade_agent/host/session_asset_store.py`、`server/src/blade_agent/server/routes/session_assets.py`、`web/packages/agent-kit/src/client/resources/runs.ts`、`web/packages/agent-kit/src/client/types/sdk-profile.ts`、相关测试文件。

## 已修复问题

1. Bug - Python SDK `run()` 吞掉 `system:error`
   - 位置：`agent-kit-python/src/blade_agent_kit/client.py:345`
   - 问题：新增 `_collect_run_result()` 在收到 `SystemError` 后 `break`，随后返回 `RunResult(result=None)`，调用方会把服务端明确拒绝或运行错误当成成功返回。
   - 修复：`agent-kit-python/src/blade_agent_kit/client.py:353` 在没有 `chat:end` 的 `system:error` 后抛出 `BladeChatError`。
   - 回归测试：`agent-kit-python/tests/test_run.py`。

2. 安全/性能 - session asset 上传一次性读取不受信任文件
   - 位置：`server/src/blade_agent/server/routes/session_assets.py:31`
   - 问题：`await file.read()` 会先把整个上传读入内存，再交给 store 检查 100MB 上限；超大请求会在限制生效前造成内存压力。
   - 修复：`server/src/blade_agent/server/routes/session_assets.py:45` 增加分块读取 helper，超过 `MAX_ZIP_SIZE_BYTES` 立即返回 413。
   - 回归测试：`tests/test_session_asset_routes.py`。

## 未发现新的明确问题

- Bug/边界条件：session asset zip 解压已检查路径穿越、绝对路径、Windows drive、重复目标、非普通文件、文件数和解压总大小；`load_solution()` 会拒绝过期 asset。`compaction_ratio` 的 run/session/global 优先级使用 `is not None`，显式 `0` 不会被误吞。
- 安全：prepared solution 按 `user_id/asset_id` 定位，asset id 和 user id 都经过路径片段校验；Web SDK 新增上传继续走 `BladeClient.formData()`，没有新增原生 `fetch` 调后端 API。
- 性能：asset cleanup 是周期任务，解压有总大小和文件数上限；未发现 N+1 查询或明显重复重计算。
- 类型安全：Python 新增 dataclass/export 链路、SessionIndex row 序列化、Socket schema 字段、TS SDK profile/resource 映射已对照检查；未发现确定类型错位。

## 验证结果

- `UV_CACHE_DIR=/private/tmp/blade-agent-uv-cache uv run pytest tests/test_session_asset_routes.py tests/test_session_asset_store.py tests/test_compaction_override.py`：21 passed
- `UV_CACHE_DIR=/private/tmp/blade-agent-uv-cache PYTHONPATH=agent-kit-python/src uv run pytest agent-kit-python/tests/test_run.py`：2 passed
- `UV_CACHE_DIR=/private/tmp/blade-agent-uv-cache uv run ruff check agent-kit-python/src/blade_agent_kit/client.py agent-kit-python/src/blade_agent_kit/types.py agent-kit-python/tests/test_run.py host/src/blade_agent/host/_engine_compaction.py host/src/blade_agent/host/session_asset_store.py server/src/blade_agent/server/routes/session_assets.py tests/test_session_asset_routes.py tests/test_session_asset_store.py tests/test_compaction_override.py`：All checks passed
- `git diff --check`：passed
- `cd web && pnpm typecheck`：未完成，`web/node_modules` 缺失导致 `tsc: command not found`。
- `cd agent-kit-python && UV_CACHE_DIR=/private/tmp/blade-agent-uv-cache uv run pytest tests/test_run.py`：未完成，子包 build isolation 需要联网拉取 `hatchling`，当前环境 DNS/网络不可用；已改用根仓库环境加 `PYTHONPATH=agent-kit-python/src` 验证通过。
