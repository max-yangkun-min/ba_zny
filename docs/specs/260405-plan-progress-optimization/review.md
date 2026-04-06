# 代码审查结论

## 已修复问题

### 1. `Engine` 的 plan tracker 生命周期原本是全局单例，跨 session 会串联

- 原实现使用单个 `_current_plan_tracker` 保存当前 tracker。
- 当两个 session 并发执行时，后启动的 chat 会覆盖前一个 session 的 tracker；任一 session 结束时清理 `None` 还会把另一个 session 的 tracker 一并清掉。
- 这会导致 fork 子智能体拿到错误的 tracker，或在执行中途丢失 tracker 引用。
- 已修复为按 `session_id` 维护 tracker 映射，并在 `delete_session()` 时同步清理。

### 2. `ChatOrchestrator` 的 tracker 注册/清理范围原本不覆盖 pre-loop 异常

- 原实现先创建并 `start()` tracker，再在 `agent_loop()` 外注册到 `Engine`。
- `update_status()`、`emit(chat:start)` 等前置步骤如果抛异常，`finally` 不会执行，`Engine` 中残留 tracker 引用，且 worker 可能空转泄漏。
- 已修复为：
  - 移除 eager `start()`，改为首次 `schedule_update()` 时懒启动 worker；
  - 将 `set_plan_tracker(session_id, tracker)` 与清理放进更外层 `try/finally`，覆盖所有 pre-loop 异常路径。

### 3. `Edit PLAN.yaml` 校验失败原本不会回滚，能把无效 plan 留在工作区

- 原实现先写入，再校验；一旦 YAML 语法或 schema 校验失败，仅返回错误，不恢复原文件。
- 这会让 planning 模式后续读取到无效 `PLAN.yaml`，与 `Write PLAN.yaml` 的强校验语义不一致。
- 已修复为校验失败时回写编辑前内容；若回滚本身失败，会在错误信息中明确报告。

### 4. `PlanProgressTracker` 原本会用旧版 plan 快照整文件覆盖较新的 `PLAN.yaml`

- 原实现先读取 `PLAN.yaml`，随后在持有旧内存快照的情况下等待 tracker LLM 返回，再把整份 `plan_data` 回写到磁盘。
- 如果这段时间 agent 又执行了新的 `Write/Edit PLAN.yaml`，worker 返回后会把较新的结构改动覆盖掉，只保留旧 plan + 新状态。
- 已修复为先基于快照做状态判断，真正落盘前重新读取最新 `PLAN.yaml`，再仅把状态更新回填到最新版本上。

## 重点检查结论

### `plan_progress.py` 队列 / worker

- 当前实现未发现死锁路径。
- 单 worker + poison pill 的退出顺序正确：`finalize()` 先停止接收新请求，再等待 worker 退出，最后执行 final pass。
- 移除 eager `start()` 后，pre-loop 异常不再留下空转 worker，资源泄漏风险已消除。

### `engine.py` 中 tracker 生命周期

- 修复后为 session 级生命周期，不再受其他 session 并发 chat 影响。
- fork 工具现在按 `context.session_id` 获取 tracker，接口语义与会话隔离一致。

### `chat.py` 中 `set_plan_tracker` 清理路径

- 修复后 `set_plan_tracker(..., None)` 覆盖了 `agent_loop()` 调用前的异常、运行时异常和取消路径。
- 未发现遗漏分支。

### `loop.py` 中 finalize 的 conversation 快照时机

- 增量更新触发点位于 tool message 追加之后，能够包含最新工具结果。
- root loop 在 `finally` 中传入当前 `conversation` 快照，时机正确；子 loop 不做 finalize，仅共享同一 tracker 入队更新，职责边界清晰。

## 安全 / 性能 / 接口一致性

- 未发现本次 diff 引入注入、XSS 或敏感信息泄露问题。
- plan progress 新接口在 `chat -> engine -> fork -> child agent_loop` 调用链上已对齐，测试覆盖通过。
- 本轮未发现剩余阻塞问题。

## 验证

- `uv run pytest tests/test_tool_providers.py`
- `uv run pytest tests/test_orchestrator_chat.py`
- `uv run pytest tests/test_core_loop.py tests/test_plan_progress.py`
