# 代码审查结论

## 结论

本轮针对当前 `git diff` 的审查发现 3 个问题，均已修复；修复后未发现新的注入、XSS、敏感信息泄露、明显不必要重渲染或内存泄漏问题。

## 已修复问题

### 1. Bash/BgBash 只改 schema 未做运行时校验

- 问题：`host/src/blade_agent/host/tool_host/bash.py` 之前仅把 `description` 标记为 schema required，但运行时仍允许空值直接执行，导致 direct call 路径与前端展示契约分裂。
- 修复：在 [host/src/blade_agent/host/tool_host/bash.py](../../../host/src/blade_agent/host/tool_host/bash.py) 第 47-50 行新增 `_coerce_description()`，并在第 135-139 行为 `Bash` / `BgBash` 增加非空校验。

### 2. 折叠摘要统计口径与展示口径不一致

- 问题：`AssistantTurnBlock` 折叠摘要会在计数里包含 `Agent` / `FinishTask`，但标签行又把这两类工具跳过，出现“已执行 N 次工具调用”和可见标签不一致的错误。
- 修复：在 [web/packages/core/src/components/chat/AssistantTurnBlock.tsx](../../../web/packages/core/src/components/chat/AssistantTurnBlock.tsx) 第 64-80 行新增 `summaryDisplayToolCalls`，把 `Agent` / `FinishTask` 从摘要统计口径中排除，并在第 92-99 行改为基于该集合渲染摘要行。

### 3. 子智能体运行中卡片会把失败工具误显示为成功

- 问题：`AgentLoopBlock` 运行中列表原先只区分 pending / non-pending，子工具如果已 `error` 或 `cancelled` 会被渲染成绿色成功状态，误导用户判断。
- 修复：在 [web/packages/core/src/components/chat/AgentLoopBlock.tsx](../../../web/packages/core/src/components/chat/AgentLoopBlock.tsx) 第 121-147 行改为按 `pending` / `error` / `cancelled` / `done` 分别展示图标与文案，并在第 340-344 行新增 `getChildToolCallStatus()` 兜底解析结果状态。

## 安全检查

- 未发现本次 diff 新增的命令注入、XSS 或敏感信息泄露问题。

## 性能检查

- 未发现本次 diff 新增的明显不必要重渲染问题。
- 未发现本次 diff 新增的明显内存泄漏问题。

## 验证

- `uv run pytest tests/test_tool_providers.py tests/test_tool_registry.py tests/test_core_loop.py tests/test_projection_builder.py tests/test_server_e2e.py tests/test_memory.py`
- `uv run pytest tests/test_tool_providers.py`
- `uv run ruff check host/src/blade_agent/host/tool_host/bash.py tests/test_tool_providers.py`
- `cd web && pnpm typecheck`
- `cd web && pnpm exec biome lint packages/core/src/components/chat/AgentLoopBlock.tsx packages/core/src/components/chat/AssistantTurnBlock.tsx packages/core/src/components/chat/MessageList.tsx packages/core/src/components/chat/display-utils.ts`

## 备注

- `cd web && pnpm lint` 仍会失败，但失败项位于未改动的 `packages/collab-editor` 既有问题，不属于本次 diff。
