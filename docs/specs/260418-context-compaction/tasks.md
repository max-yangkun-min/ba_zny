# 实施计划

对应文档：[`requirements.md`](./requirements.md) · [`design.md`](./design.md) · [`review.md`](./review.md)

按垂直切片拆分为 6 个任务。每个任务应**独立完成 + 独立验证 + 独立 commit**，Codex 按 `design.md` 自主实现细节。

---

- [ ] 1. 前置依赖修复：`checkout(turn_end)` 语义 + `ContextLengthExceeded` + 孤儿 temp 清理
  - **文件**：`host/src/blade_agent/host/sessions/history.py`、`host/src/blade_agent/host/llm/client.py`、`host/src/blade_agent/host/engine.py`
  - **做什么**：
    - 修正 `JsonlHistoryStore.checkout(position="turn_end")` 的语义为"该 checkpoint 所属 turn 的尾节点"（下一条 user message 之前），不再使用 `_deepest_descendant` 走最深后代
    - 在 `LLMClient`（`host/llm/client.py`）中新增 `ContextLengthExceeded` 异常；所有 OpenAI-兼容 400 错误中符合"context length"语义的一律抛出此异常
    - 在 `Engine` 初始化（`host/engine.py`）增加扫描 `{sessions_root}/*/archive/.tmp-*` 的孤儿目录清理
  - **完成标准**：
    - 新增测试 `tests/test_history_checkout_turn_end.py` 覆盖"回到压缩前节点不穿越后续 compaction"
    - 新增测试 `tests/test_llm_client_context_overflow.py` 覆盖错误识别
    - 启动孤儿清理在 engine 单测中可见
    - 所有既有测试通过
  - **关联决策**：D-11（rewind 正确性）、D-13（context_length_exceeded 路径）
  - **关联需求**：需求 10 全部条款、需求 1.2

- [ ] 2. 压缩核心包 `compaction/`：7 个子模块 + 单元测试 + 效果测试
  - **文件**（全部新增）：
    - `host/src/blade_agent/host/sessions/compaction/__init__.py`
    - `host/src/blade_agent/host/sessions/compaction/types.py`
    - `host/src/blade_agent/host/sessions/compaction/token_budget.py`
    - `host/src/blade_agent/host/sessions/compaction/cut_point.py`
    - `host/src/blade_agent/host/sessions/compaction/archive.py`
    - `host/src/blade_agent/host/sessions/compaction/summarizer.py`（**按 design.md §2.6 完整嵌入 pi-mono 风格 prompt 常量**）
    - `host/src/blade_agent/host/sessions/compaction/compactor.py`
    - `tests/compaction/conftest.py`（FakeLLMClient + InMemoryHistoryStore + fixtures）
    - `tests/compaction/test_token_budget.py`
    - `tests/compaction/test_cut_point.py`
    - `tests/compaction/test_archive.py`
    - `tests/compaction/test_summarizer.py`（严格断言 prompt 文本不被误改）
    - `tests/compaction/test_compactor.py`
    - `tests/compaction/fixtures/conversation_refactor.json`
    - `tests/compaction/fixtures/conversation_debug.json`
    - `tests/compaction/fixtures/conversation_long_tool.json`
    - `tests/compaction/test_compactor_structure.py`（离线，FakeLLM 回放）
    - `tests/compaction/test_compactor_fidelity.py`（在线骨架，标 `@pytest.mark.compaction_online`）
    - `tests/compaction/test_compactor_roundtrip.py`（在线骨架）
    - `tests/compaction/test_compactor_metrics.py`（基准，离线）
  - **做什么**：按 `design.md` 第 2 节实现整个压缩包。注意：
    - `cut_point.py` 的保留段起点**对齐到 user 消息**，不做 split-turn
    - `archive.py` 的事务模型为 `write → summarize → append → commit`，`commit` 是 rename 操作
    - `summarizer.py` 内部重试 3 次 LLM 失败后抛特定异常；**跨压缩尝试的 3 次失败**由 Compactor 持久化到 `compaction_state.json` 并触发 truncation fallback
    - `summarizer.py` 的 `SUMMARIZATION_SYSTEM_PROMPT` / `SUMMARIZATION_PROMPT` / `ARCHIVE_HINT_TEMPLATE` 必须**逐字照抄 design.md §2.6.1** 的 prompt 原文。改 prompt 是有风险的，需要用户许可（见 CLAUDE.md "修改提示词需要用户的明确许可"）
    - compaction 条目 `message.role = "user"` + `<compaction-summary>` 标签（D-14）
    - `token_budget.py` 两级估算，基线从 entries 逆序读 `_usage.prompt_tokens`，不改 core
    - planning 活跃时 `Compactor.should_run` 返回 False
    - `Compactor` 构造函数注入所有依赖（history_store / context_builder / archiver / summarizer / llm / config / event_handler），不允许构造内部再 new 任何外部服务，保证可独立测试
  - **完成标准**：
    - 所有子模块 ≤300 行
    - 对外 API 仅通过 `__init__.py` 暴露
    - 单元测试覆盖：happy path、取消、write 失败、summarize 失败、append 失败、planning 活跃跳过、历史太短跳过
    - `test_compactor_structure.py` 对 3 个 fixture 通过：压缩后 token 下降 ≥ 40%、所有 section 头存在、归档文件落盘
    - `uv run pytest tests/compaction/ --cov=blade_agent.host.sessions.compaction --cov-fail-under=90`（**行覆盖 ≥ 90%**）
    - `uv run pytest -m compaction_online tests/compaction/` 能运行（骨架可执行，具体断言可容错）
    - `uv run ruff check core/src/ host/src/ tests/compaction/` 无错误
  - **关联决策**：D-07、D-09、D-10、D-12、D-14、D-15
  - **关联需求**：需求 3（策略）、需求 4（归档）、需求 6（失败回滚）、需求 8（模块组织）

- [ ] 3. Orchestrator 集成：入口 / 出口 / 错误兜底 + `ContextBuilder` 折叠扩展
  - **文件**：
    - `host/src/blade_agent/host/sessions/context.py`（扩展折叠逻辑）
    - `host/src/blade_agent/host/orchestrator/chat.py`（三处集成点）
    - `host/src/blade_agent/host/engine.py`（装配 Compactor）
    - `host/src/blade_agent/host/llm/config.py`（新增 `compaction_ratio` 配置）
    - `tests/test_context_builder_compaction.py`（新增）
    - `tests/test_orchestrator_compaction.py`（新增）
    - `tests/test_orchestrator_compaction_retry.py`（新增）
  - **做什么**：
    - `ContextBuilder` 两阶段折叠：先 planning 折叠、再 compaction 折叠（最新 compaction 覆盖其前所有 intermediate 条目）
    - `_run_chat` 入口检查（`build_llm_context` 之后、append user message 之前）
    - `_run_chat` 在捕获 `ContextLengthExceeded` 时走 forced_retry 流程（最多重试一次）
    - `_run_chat` 出口检查（agent_loop 返回后）
    - `EngineConfig` 读取 `COMPACTION_RATIO`，非法值回退默认 + warning
  - **完成标准**：
    - 集成测试：入口触发 / 出口触发 / 错误兜底重试成功 / 错误兜底重试仍失败抛错 / planning 活跃跳过
    - `test_context_builder_compaction.py` 至少 3 个组合顺序：compaction 在 planning 结束后、compaction 在 planning 进行中（被跳过）、多次 compaction 只保留最新
    - `uv run pytest tests/test_context_builder_compaction.py tests/test_orchestrator_compaction*` 全绿
  - **关联决策**：D-13、D-16
  - **关联需求**：需求 1（自动触发）、需求 3（策略）、需求 9（配置）

- [ ] 4. 手动 `/compact` + 并发控制 + 中断协议 + rewind 集成测试
  - **文件**：
    - `host/src/blade_agent/host/orchestrator/chat.py`（新增 `run_manual_compaction`、`_compaction_tasks` 字典、扩展 `stop()`）
    - `server/src/blade_agent/server/routes/sessions.py`（新增 `POST /api/sessions/{sid}/compact`）
    - `server/src/blade_agent/server/socket_bridge.py`（接收 `chat:compact`，广播 `compaction:*`）
    - `tui/src/blade_agent/tui/commands.py`（新增 `/compact`）
    - `tests/test_compaction_manual.py`（新增）
    - `tests/test_compaction_abort.py`（新增）
    - `tests/test_compaction_rewind.py`（新增）
    - `tests/test_compaction_failure_counter.py`（新增）
  - **做什么**：
    - 手动触发 API（REST + socket.io + TUI），`COMPACTION_RATIO=0` 时返回"压缩已禁用"（不调 LLM）
    - 并发：chat 运行中的 session → 409；`_compaction_tasks` 重复进入 → 409
    - `stop(session_id)` 同时能取消 chat 任务和独立 compaction 任务
    - rewind 场景覆盖：回到 compaction 前 / 回到 compaction 后 / rewind 后再次压缩
    - 失败计数跨压缩尝试，持久化 `compaction_state.json`，3 次后 truncation fallback
  - **完成标准**：
    - `tests/test_compaction_manual.py`：禁用提示、409 并发拒绝、happy path
    - `tests/test_compaction_abort.py`：write / summarize / 出口压缩三个阶段分别取消
    - `tests/test_compaction_rewind.py`：三个 rewind 场景
    - `tests/test_compaction_failure_counter.py`：连续 3 次失败 → fallback、成功后计数重置
    - `uv run pytest tests/test_compaction_*` 全绿
  - **关联决策**：D-11、D-16
  - **关联需求**：需求 2（手动触发）、需求 5（中断）、需求 6.5（失败降级）、需求 10（rewind）

- [ ] 5. Projection 渲染 + 事件广播 + 流式/历史一致性
  - **文件**：
    - `host/src/blade_agent/host/projections/builder.py`（新增 `TurnKind.COMPACTION` 渲染、移除/统一旧 `system:compaction:*` 投影分支）
    - `host/src/blade_agent/host/projections/types.py`（新增 payload 类型）
    - `server/src/blade_agent/server/socket_bridge.py`（事件转换）
    - `tests/test_projection_compaction.py`（新增）
    - `tests/test_compaction_event_consistency.py`（新增：流式 vs REST 渲染对比）
  - **做什么**：
    - `ProjectionBuilder` 把 `kind=compaction` 条目渲染为 `TurnKind.COMPACTION` 类型的 TurnProjection，payload 含 `compaction_id / summary_preview / archived_count / tokens_before / tokens_after / saved_ratio / trigger`
    - 移除 `builder.py:170-195` 的遗留 `system:compaction:*` 分支，统一为新事件名
    - `SocketBridge` 把 Engine 事件 `compaction:start/progress/end/abort/error` 转成 `turn:patch` 广播到 `session:{sid}` 房间
  - **完成标准**：
    - 流式加载与 REST 历史加载产生完全相同的 `TurnProjection` 序列（新测试用同一份历史分别走两条路径比对）
    - `uv run pytest tests/test_projection_compaction.py tests/test_compaction_event_consistency.py` 全绿
  - **关联需求**：需求 7（流式/历史一致性）

- [ ] 6. 前端 UI：token 压力条 + 压缩卡片 + Web `/compact` + ESC 中断
  - **文件**：
    - `web/packages/core/src/hooks/use-token-pressure.ts`（复用/增强 PR #450 已有版本）
    - `web/packages/core/src/components/chat/CompactionCard.tsx`（新增）
    - `web/packages/core/src/components/chat/ProgressCircle.tsx`（压力指示）
    - `web/packages/core/src/stores/chat-store.ts`（监听 `compaction:*` 事件）
    - `web/packages/core/src/api/socket.ts`（发送 `chat:compact`、接收事件）
    - `web/apps/web/src/components/chat/...`（按钮、菜单项）
    - `tui/src/blade_agent/tui/commands.py`（`/compact` 已在任务 4 中；此处增补状态栏显示与 ESC 行为）
  - **做什么**：
    - Web token 压力条：占用 ≥ `ratio - 10%` 黄色、≥ `ratio` 红色
    - 压缩中卡片：含 `compaction_id` 简写、压缩前 token、取消按钮；`compaction:end` 后变为"对话已整理"历史条目
    - `/compact` UI 入口（菜单或命令）
    - TUI：压缩中状态栏 "正在整理对话历史..."；ESC 触发取消
  - **完成标准**：
    - 手动端到端验证（browser / TUI）：长会话 → 自动触发 → 显示卡片 → 结束 → token 下降
    - 手动触发 → 卡片显示 → ESC/取消按钮中断 → 回滚到原状态
    - `COMPACTION_RATIO=0` 时压力条始终不变红、`/compact` 返回禁用提示
    - `cd web && pnpm lint && pnpm typecheck` 通过
  - **关联需求**：需求 5（可见性）、需求 9（配置）

---

## 验证顺序

1-2-3 必须严格串行（依赖关系）。4-5-6 理论可以并行，但建议 4 → 5 → 6 顺序，因为 5/6 要对齐 4 中定义的事件 payload。

## Codex 调用约定

每个任务独立调用一次 Codex，prompt 模板：

```
读取以下文档后完成 tasks.md 中的任务 {N}：
- docs/specs/260418-context-compaction/requirements.md
- docs/specs/260418-context-compaction/design.md
- docs/specs/260418-context-compaction/review.md
- docs/specs/260418-context-compaction/tasks.md

自行阅读相关源文件，按 design.md 的架构意图实现。完成后运行验证命令。
只输出代码、diff 或测试结果。不要解释、不要总结。
```

任务完成后：
- `uv run ruff check core/src/ host/src/ server/src/ tui/src/ tests/`
- `uv run pytest <本任务相关测试>`
- `cd web && pnpm lint && pnpm typecheck`（仅任务 6）
- Python 单文件行数检查：`find . -name "*.py" -path "*/src/*" -exec wc -l {} + | awk '$1 > 900'`（应无输出）
- 通过后原子 commit，commit message 格式 `feat(compaction): {任务简述}` 或对应 scope
