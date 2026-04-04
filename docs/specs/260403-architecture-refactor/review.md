# 审查结论

## 已修复问题

### 1. `core` 包残留静态反向依赖 `host`

- 文件：`core/src/blade_agent/core/executor/plan_progress.py`
- 问题：`blade-agent-core` 已拆包，但 `plan_progress.py` 仍直接依赖 `blade_agent.host.llm`。在 workspace 内测试可通过，单独以 `PYTHONPATH=core/src` 导入时会触发 `ModuleNotFoundError: No module named 'blade_agent.host'`。
- 修复：
  - 移除 `core -> host` 静态 import。
  - 改为通过 `importlib` 延迟加载 host LLM 实现，并允许注入 `llm_factory`。
  - 增加独立导入回归测试，确保 `blade-agent-core` 单独可导入。

### 2. Session 读取接口缺少 owner 校验

- 文件：`server/src/blade_agent/server/routes/sessions.py`
- 问题：`GET /api/sessions/{session_id}`、`GET /api/sessions/{session_id}/messages`、`GET /api/sessions/{session_id}/tasks` 未校验当前用户是否拥有该 session，存在越权读取风险。
- 修复：
  - 统一复用 `_get_owned_session()` 做鉴权。
  - 增加服务端 E2E 测试，验证非 owner 用户访问上述接口返回 `403`。

### 3. Socket bridge 丢失原始事件流

- 文件：`server/src/blade_agent/server/bridge.py`
- 问题：改造为 turn projection 后，仅向前端发送 `turn:start/turn:patch/turn:end`，导致 `chat:end`、`loop:turn`、`artifact:*` 等原始事件不再下发，运行态活动面板与工件更新通道被静默破坏。
- 修复：
  - 保留 projection 事件输出。
  - 同时恢复原始事件透传，维持现有 Web/TUI 客户端兼容性。
  - 增加 E2E 校验，确认 `loop:turn` 与 `chat:end` 在 socket 流中仍可收到。

### 4. `plan:status:update` 投影字段读取错误

- 文件：`host/src/blade_agent/host/projections/builder.py`
- 问题：投影构建器读取 `_statuses`，而实际事件负载使用 `statuses`，导致计划状态更新内容丢失。
- 修复：
  - 优先读取 `statuses`，兼容回退 `_statuses`。
  - 增加单元测试覆盖该字段映射。

### 5. 前端规划面板副作用重复触发

- 文件：`web/packages/core/src/stores/chat-store.ts`
- 问题：任意包含历史 `planning_enter` 的会话，只要后续 turn 更新，就会再次触发“自动打开规划面板”。即使该会话早已 `planning_exit`，仍会被错误拉回规划面板。
- 修复：
  - 改为只在“最近一个规划标记”为 `planning_enter` 时触发副作用。

## 删除残留与依赖检查

- 已删除模块的运行时代码残留引用：未发现。针对 `blade_agent.core.engine`、`blade_agent.core.llm`、`blade_agent.core.session`、`blade_agent.core.skill_registry` 等删除模块的代码级引用扫描结果为空，剩余引用仅出现在文档说明中。
- `core -> host` 静态边：已清理。当前 AST 扫描结果为 `0` 条。
- 本轮审查范围内未确认新的循环依赖问题。

## 校验结果

```text
$ uv run pytest
189 passed, 4 skipped in 11.90s
```

```text
$ uv run ruff check core/src host/src tui/src server/src tests
All checks passed!
```

```text
$ cd web && pnpm typecheck
packages/core typecheck: Done
apps/web typecheck: Done
```

## 本轮追加审查（PR #313 最新变更，2026-04-04）

### 已修复问题

#### 1. builtin skills 只在建会话时同步，旧 session 无法拿到最新内置技能

- 文件：`host/src/blade_agent/host/engine.py`
- 问题：`_sync_builtin_skills()` 仅在 `create_session()` 调用。已有 session 后续继续对话时，不会覆盖更新 `.agent/skills/builtin____*`，导致旧 session 看不到最新 builtin skills。
- 修复：
  - 在 `Engine.chat()` 开始前，对已存在 session 追加一次 builtin skills 同步。
  - 保留不存在 session 时不创建新 sandbox 目录的保护。

#### 2. skillcreator 相关 session 路由缺少 owner 校验

- 文件：`server/src/blade_agent/server/routes/sessions.py`
- 问题：`/check-skill-file`、`/skill-info`、`/init-skill-creator`、`/create-skill-test-session`、`/reset-skill-test`、`/init-skill-test` 未校验当前用户是否拥有目标 session。攻击者可读取他人 skill_data、初始化他人 skill creator，或对他人 session 生成/重置 skill test。
- 修复：
  - 为上述路由补充 `get_current_user_id` 依赖。
  - 统一在 source/target session 上调用 `_get_owned_session()`。

#### 3. AskUserQuestion 暂停态保留 streaming 后，等待输入 UI 被错误隐藏

- 文件：
  - `web/packages/core/src/components/chat/MessageList.tsx`
  - `web/packages/core/src/components/plan/PlanSummaryCard.tsx`
  - `web/packages/core/src/components/plan/PlanVisualization.tsx`
- 问题：前端在 `chat:end(status="paused")` 后不关闭 streaming，但上述组件仍用 `!isStreaming` 作为展示条件，导致：
  - `ExitPlanMode` 暂停后不显示计划确认卡片；
  - 规划态 `AskUserQuestion` 暂停后右侧面板不显示问题卡片。
- 修复：
  - 等待输入交互改为基于 `sessionStatus === "waiting_for_input"` 和 `lastPauseTool` 判定，不再依赖全局 `isStreaming`。

#### 4. session skill_id 外部暴露仍可能退回旧目录名 / 旧 name 概念

- 文件：
  - `host/src/blade_agent/host/skills/registry.py`
  - `tui/src/blade_agent/tui/commands.py`
- 问题：
  - `get_session_skills()` 仅用目录名推导 `skill_id`，忽略 `.skill_id`；旧布局或迁移中的 session skill 可能对外暴露错误 ID。
  - TUI `/skills`、`/skill` 仍保留 `skill.name` 回退，不符合“统一展示 skill_id”的改造目标。
- 修复：
  - session skill 元数据优先读取 `.skill_id`，没有时才退回目录名映射。
  - TUI 只展示 `skill_id`，去掉 `name` 回退。

### 重点区域检查结果

- `workspace:changed`：
  - 检查了 `core/src/blade_agent/core/runtime/loop.py` 与各 ToolProvider。
  - 当前事件触发已经由 `ToolResult.metadata["workspace_changed"]` 驱动，runtime loop 内未再按工具名硬编码触发。
- builtin skills 同步：
  - `_resolve_builtin_skills_dir()` 从 git root 查找逻辑有效，已补齐“旧 session 继续聊天时同步”缺口。
- AskUserQuestion 多轮交互：
  - 后端 paused 流程正常；本轮修复的是 paused 后前端等待输入面板被 `!isStreaming` 错误屏蔽的问题。
- `skill_id` 统一展示：
  - API / prompt 审查范围内未发现新的 `skill.name` 外露；
  - 本轮补齐了 session skill 列表与 TUI 展示的残留旧路径。
- main 合并集成（#310 / #312）：
  - 本轮关注文件中未发现对已删除旧模块的运行时引用；
  - skillcreator 合并带入的 session 路由鉴权缺口已补上。

### 交叉模型审查

- 按对抗审查流程尝试通过 `claude -p` 启动 Skeptic / Architect / Minimalist 三个 reviewer。
- `claude` CLI 在当前环境中未产出可读结果文件（`/tmp/adversarial-review-pr313.JuRRLb/*.md` 为空），因此本轮结论未采纳外部 reviewer 输出。

### 本轮校验结果

```text
$ uv run pytest tests/test_orchestrator_chat.py tests/test_host_skills.py tests/test_server_e2e.py
20 passed in 4.14s
```

```text
$ uv run ruff check host/src server/src tui/src tests
All checks passed!
```

```text
$ cd web && pnpm typecheck
packages/core typecheck: Done
apps/web typecheck: Done
```
