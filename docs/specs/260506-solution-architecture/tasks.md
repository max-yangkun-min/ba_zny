# 实施计划

> 本文中“AGENTS.md.j2 进入 system prompt”的部分已被 [Prompt / Context Assembly](../260817-prompt-context-assembly/) 取代；当前渲染正文进入 `agent-instructions` User Context。Solution 架构的其余历史决策保留不变。

> 5 个垂直切片，按依赖顺序实施。每完成一个任务：运行验证命令 → 原子 commit → 进下一任务。
> 决策编号 D-XX 与需求编号引用 [requirements.md](./requirements.md)；架构细节见 [design.md](./design.md)。

- [ ] 1. 后端 `host/solutions/` 模块骨架 + 内置 Solution 资源 + 单元测试
  - **文件（新增）**:
    - `host/src/blade_agent/host/solutions/{__init__,model,manifest,prompt_renderer,skill_sync,init_runner,legacy_resolver,registry}.py`
    - `host/src/blade_agent/host/solutions/builtin/skill_editor/{solution.yaml,AGENTS.md.j2}`（如需私有 skills 一并放入）
    - `host/tests/test_solution_registry.py`
    - `host/tests/test_solution_prompt_renderer.py`
    - `host/tests/test_skill_sync.py`
    - `host/tests/test_init_runner.py`
    - `host/tests/test_legacy_resolver.py`
  - **做什么**: 把 design.md §3 中所有"新增模块"的代码与单元测试落地。**这一步不改现有路径**，只新增。完成后 `pytest host/tests/test_solution_*.py host/tests/test_skill_sync.py host/tests/test_init_runner.py host/tests/test_legacy_resolver.py` 全绿。
  - **完成标准**:
    - `from blade_agent.host.solutions import SolutionRegistry, Solution, sync_solution_skills, ...` 可导入
    - 内置 `skill_editor` Solution 能通过 `SolutionRegistry.scan_builtin()` 成功注册，且不注册 `default` Solution
    - 所有新增单元测试通过
    - Solution 编译失败仅记录，不影响普通 chat
    - 不影响现有 `pytest` 套件
  - **关联决策**: D-01, D-04, D-05, D-06, D-08, D-13, D-16

- [ ] 2. Session / Engine 集成 + DB 迁移 + 移除 SessionTemplate 中 default / skill_editor
  - **文件（修改）**:
    - `host/src/blade_agent/host/sessions/index.py` —— `_migrate_add_solution_id`、CREATE TABLE、`create()`/`_row_to_info()`/`list/count`/`_session_to_dict()` 全部带 `solution_id`；写入互斥断言；读出两者非空抛 `CorruptedSessionError`
    - `host/src/blade_agent/host/sessions/_types.py`（或 SessionInfo 所在文件）—— `solution_id: str | None`，`template_id` 改 `Optional`
    - `host/src/blade_agent/host/sessions/manager.py` —— create / load 走 `LegacyResolver.resolve_for_*`；Solution 路径调 `sync_solution_skills` + `init_runner.run()`
    - `host/src/blade_agent/host/sessions/templates/_registry.py` —— 移除 `DEFAULT`、`SKILL_EDITOR` 条目；保留 `VIBE_CODING` / `SHIP_ATTACK`
    - `host/src/blade_agent/host/sessions/templates/__init__.py`（若有 re-export）—— 同步移除
    - `host/src/blade_agent/host/orchestrator/prompt.py` —— 加 Solution 分支：仅替换 `template.prompt` 部分；其余拼接（base/mode/skills/memory/cwd/date/compaction）保留
    - `host/src/blade_agent/host/orchestrator/chat.py` —— 移除硬编码 `TEMPLATES[TemplateId(str(session_info.template_id))]`，改用 `LegacyResolver.resolve_for_db` 后分发；Solution 路径 `extra_tools = frozenset()`
    - `host/src/blade_agent/host/_engine_helpers.py`（如适用）—— `_build_mode_tool_registry` 在 Solution 路径不暴露 `SearchSkillsTool`
    - `host/src/blade_agent/host/engine.py` —— 装配 `SolutionRegistry`；`create_session` 加防御性互斥断言
  - **新增测试**: `host/tests/test_session_index_migration.py`、`host/tests/test_chat_orchestrator_solution.py`、`host/tests/test_prompt_builder_solution.py`
  - **做什么**: 让"通过 `solution_id` 创建 session 并发一条消息"端到端跑通；同时让历史 `template_id=default/skill_editor` 的 session 通过 `LegacyResolver` 兜底加载。
  - **完成标准**:
    - `uv run pytest host/tests/` 全绿（含新老测试）
    - 删除 `DEFAULT` / `SKILL_EDITOR` 后，`from blade_agent.host.sessions.templates import TEMPLATES; assert "default" not in TEMPLATES; assert "skill_editor" not in TEMPLATES`
    - 历史 `template_id=default` 行通过 `resolve_for_db` 映射到 Solution 路径，不抛 KeyError
    - `init/run.sh` 不存在时跳过；存在但非零退出时 session 创建失败
  - **关联决策**: D-02, D-03, D-04, D-08, D-09, D-10, D-11

- [ ] 3. Server 层：互斥校验 + `GET /api/solutions` + 事件 payload
  - **文件（修改）**:
    - `server/src/blade_agent/server/routes/sessions.py` —— `CreateSessionRequest` 加 `solution_id`；pydantic `model_validator` 校验 `solution_id ⊥ template_id`、`solution_id ⊥ primary_skill_id`；不传任何 ID 时创建普通默认 chat（D-03，需求 5.3）；`GET /api/sessions/:id` 返回字段含 `solution_id` 与 `solution`（manifest 子集）
    - `server/src/blade_agent/server/socket_bridge.py`（或 ProjectionBuilder 所在）—— turn 事件 payload 同时含 `solution_id` 与 `template_id`（其一为空）
  - **文件（新增）**:
    - `server/src/blade_agent/server/routes/solutions.py` —— `GET /api/solutions` 返回 `SolutionRegistry.list_all()` 的 manifest 子集（id/name/version/description/layout_type）
    - `server/tests/test_create_session_route.py`（如已有则补充）
    - `server/tests/test_resume_session_route.py`
    - `server/tests/test_solutions_route.py`
    - `server/tests/test_session_event_payload.py`
  - **做什么**: 完成后端 API 契约，使前端可以查询 Solution 列表、按 `solution_id` 创建 session、通过事件流恢复 session 时拿到正确字段。
  - **完成标准**:
    - `uv run pytest server/tests/` 全绿
    - `curl http://localhost:8020/api/solutions` 返回 skill_editor 等真实 Solution，不返回 default
    - `curl -X POST /api/sessions -d '{}'` 创建普通默认 chat，返回 session 的 `solution_id` 为空
    - 同时传 `solution_id` 与 `template_id` 返回 4xx
    - 同时传 `solution_id` 与 `primary_skill_id` 返回 4xx
  - **关联决策**: D-02, D-12, D-14

- [x] 4. 前端：Launcher 区块 + 路由 + Layout 分发 + ChatInput 判断
  - **文件（修改）**:
    - `web/apps/web/src/App.tsx` —— 新增 `/sol/:solutionId/sess/:sessionId` 路由；现有 `/chat/:sessionId` 不动
    - `web/apps/web/src/pages/HomePage.tsx` —— 输入框下方新增 Launcher 区块，分两组：Solution 卡片（default / skill_editor）+ SessionTemplate 卡片（vibe_coding / ship_attack，弱视觉提示）
    - `web/apps/web/src/components/chat/ChatInput.tsx`（或对应判断处）—— `template_id === "skill_editor"` 改为 `solution_id === "skill_editor" || template_id === "skill_editor"`
    - `web/packages/core/src/api/sessions.ts`、`web/packages/core/src/api/schemas.ts`（含 arktype）—— `CreateSessionRequest`、`SessionInfo` 加 `solution_id`
  - **文件（新增）**:
    - `web/apps/web/src/layouts/SolutionShell.tsx` —— 路由壳子，按 `session.solution.layout_type` 分发到 DefaultLayout / SkillEditorLayout，未识别 `reportError` + fallback default
    - `web/apps/web/src/layouts/DefaultLayout.tsx` —— 复用 `ChatRouteBridge` 现有 AppShell/ChatView 链路的薄包装
    - `web/apps/web/src/layouts/SkillEditorLayout.tsx` —— 复用同一套组件，差异仅在 ChatInput 能力开关
    - `web/packages/core/src/types/solution.ts` —— `Solution` 类型 + `LayoutType` 枚举
    - `web/packages/core/src/api/solutions.ts` —— `fetchSolutions()` Wrapper
  - **做什么**: 让用户从首页 Launcher 选择 Solution 卡片，进入 `/sol/<id>/sess/<id>`，按 layout_type 渲染对应布局。
  - **完成标准**:
    - `cd web && pnpm typecheck && pnpm lint` 全绿
    - 浏览器手测：HomePage 默认输入框 → 创建普通 chat → 发消息成功
    - 浏览器手测：HomePage → 点 skill_editor Solution → SkillEditorLayout 中 ChatInput 启用"添加上下文"
    - 浏览器手测：HomePage → 点 vibe_coding 卡片 → 进入 `/chat/<id>`（行为不变）
    - mock 一个未知 layout_type，`reportError` 被调用，仍渲染 DefaultLayout
  - **关联决策**: D-14, D-15, D-16

- [ ] 5. 文档约束（CLAUDE.md / AGENTS.md）+ 端到端验证 + 录 GIF
  - **文件（修改）**:
    - 项目根 `CLAUDE.md` —— 在"关键约定"块加入"`SessionTemplate` 已废弃，仅保留 `vibe_coding` / `ship_attack`；禁止再新增 `SessionTemplate`，新顶层包必须以 Solution 形态实现"
    - 项目根 `AGENTS.md` —— 同步同样约束
  - **做什么**:
    - 文档落地（D-17 / 需求 9）
    - 端到端冒烟：`uv run pytest`、`cd web && pnpm typecheck && pnpm lint && pnpm build`
    - 浏览器录 GIF：HomePage 默认输入框 → 发消息成功 → 返回 → 点 skill_editor → 发消息成功 → 返回 → 点 vibe_coding → 行为不变
    - 检查 ruff / line-count 等 CI 钩子全绿
  - **完成标准**:
    - 全套 lint + test + build 通过
    - GIF 在 PR 描述中提供
  - **关联决策**: D-17

## 串行依赖

```
1 (新增 solutions/ 不影响他人) → 2 (Session/Engine 集成) → 3 (Server) → 4 (前端) → 5 (文档+E2E)
```

## 验证命令速查

```bash
# 后端单元测试（任务 1、2）
uv run pytest host/tests/ -v

# 服务端（任务 3）
uv run pytest server/tests/ -v
uv run uvicorn blade_agent.server.app:create_app --factory --port 8020

# 前端（任务 4）
cd web && pnpm typecheck && pnpm lint
cd web && pnpm dev   # 5927 端口浏览器手测

# 全量
uv run pytest
uv run ruff check core/src/ host/src/ server/src/ tests/
cd web && pnpm typecheck && pnpm lint && pnpm build
```
