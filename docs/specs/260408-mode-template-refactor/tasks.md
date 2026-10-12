> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 实施计划

- [x] 1. 后端数据层：SessionTemplate + ModeSpec + DB 迁移 + engine 拆分
  - **文件**: `host/sessions/templates.py`(新建), `host/sessions/modes.py`(重写), `host/sessions/mode_helpers.py`(新建), `host/sessions/index.py`, `host/sessions/manager.py`, `host/sessions/entry_types.py`(删除), `host/sessions/__init__.py`, `host/sessions/context.py`, `host/engine.py`, `host/_engine_helpers.py`, `host/_engine_skills.py`(新建)
  - **做什么**:
    - 新建 `templates.py`：TemplateId 枚举、SessionTemplate dataclass、TEMPLATES 字典、init_skill_editor_workspace、4 个 skill editor prompt 文案（从 prompt.py 迁移）
    - 重写 `modes.py`：ModeId 枚举、ToolFilter、ModeSpec dataclass、MODES 字典、ModeManager 简化（get_mode 兼容新旧事件、get_spec）、PLANNING_MODE_PROMPT（从 prompt.py 迁移）
    - 新建 `mode_helpers.py`：is_planning_enter/is_planning_exit 帮助函数
    - 修改 `index.py`：新增 template_id 列、_migrate_entry_type_to_template_id 幂等迁移、SessionInfo.entry_type → template_id、查询/过滤改为 template_id_prefix
    - 修改 `manager.py`：create() 参数 entry_type → template_id
    - 删除 `entry_types.py`
    - 修改 `__init__.py`：导出更新
    - 修改 `context.py`：build_llm_context 用 mode_helpers 兼容新旧格式
    - 拆分 `engine.py`：技能相关方法移到 `_engine_skills.py`、planning 收尾和 post-chat 移到 `_engine_helpers.py`；engine 本体实现 create_session(template)、switch_mode、删除 enter/exit_planning_mode 和 _initialize_skill_editor_session；chat() 不再每次调 sync_builtin_skills
  - **完成标准**: `uv run pytest tests/test_host_sessions.py` 通过；`wc -l engine.py` < 900
  - **关联决策**: D-01, D-02, D-03, D-06, D-07

- [x] 2. 后端编排层：chat.py + prompt.py + tool filter + agent_loop + projections
  - **文件**: `host/orchestrator/chat.py`, `host/orchestrator/prompt.py`(重写), `host/orchestrator/__init__.py`, `host/projections/builder.py`, `host/projections/types.py`, `host/tool_host/fork.py`, `core/runtime/loop.py`, `server/routes/sessions.py`, `server/socketio_handlers.py`
  - **做什么**:
    - 重写 `prompt.py`：删除 PromptLayer/priority/_LAYER_CONFIG/stable_prefix_length、改为 PromptBuildResult(system_prompt, user_message_injections) + build_prompt 固定顺序拼接、删除 build_skill_editor_guidance/build_mode_constraint
    - 修改 `chat.py`：删除 is_skill_editor_entry_type 特判、工具过滤改为 _apply_tool_filter(registry, mode.tool_filter, template.extra_tools) 单层、不再传 allowed_tools 给 agent_loop、不再调 resolve_loop_params
    - 修改 `loop.py`：删除 allowed_tools 参数和对应检查逻辑
    - 修改 `fork.py`：子 agent 从 ToolCallContext.scoped_registry 继承裁剪后的 registry
    - 修改 `builder.py`：planning:enter/exit → mode:change 事件处理、from_history 兼容新旧格式
    - 修改 `types.py`：ContentBlockType 新增 mode_change
    - 修改 `routes/sessions.py`：entry_type → template_id、TemplateId 枚举验证
    - 修改 `socketio_handlers.py`：mode 切换调 engine.switch_mode()、事件名 mode:change
  - **完成标准**: `uv run pytest` 全部通过；`uv run ruff check core/src/ host/src/ server/src/`  通过
  - **关联决策**: D-02, D-03, D-04, D-05

- [x] 3. 前端全链路适配
  - **文件**: `web/packages/core/src/schemas/projection.ts`, `web/packages/core/src/schemas/session.ts`, `web/packages/core/src/api/sessions.ts`, `web/packages/core/src/api/socket.ts`, `web/packages/core/src/stores/session-store.ts`, `web/packages/core/src/stores/chat-store.ts`, `web/packages/core/src/components/plan/parse-plan-messages.ts`, `web/packages/core/src/components/plan/extract-plan-messages.ts`, `web/packages/core/src/components/chat/MessageList.tsx`, `web/apps/web/src/components/studio/skills/SkillsPage.tsx`
  - **做什么**:
    - projection.ts: ContentBlock type 新增 mode_change，保留旧类型
    - session.ts: entry_type → template_id
    - sessions.ts: API 参数 entry_type → template_id, entry_type_prefix → template_id_prefix
    - socket.ts: extractModeFromBlocks 统一函数，兼容新旧 block type
    - session-store.ts: mode 切换适配 + 历史加载时 mode 推导
    - chat-store.ts: projectionToMessage/applyPlanningSideEffects 适配 mode_change
    - parse-plan-messages.ts: planning_enter/exit → mode_change 边界检测
    - extract-plan-messages.ts: 同上
    - MessageList.tsx: 规划分隔线和 PlanSummaryCard 触发逻辑适配
    - SkillsPage.tsx: entry_type → template_id
  - **完成标准**: `cd web && pnpm lint && pnpm typecheck` 通过
  - **关联决策**: D-02, D-03

- [x] 4. 测试 + CI + 文档
  - **文件**: `tests/test_host_sessions.py`, `tests/test_server_e2e.py`, `tests/test_orchestrator_chat.py`, `.github/workflows/ci.yml`, `docs/diagrams/*.d2`, `CLAUDE.md`
  - **做什么**:
    - 更新测试：entry_type → template_id、ModeManager 新旧格式兼容、default_mode 落地、extra_tools 合并、prompt 固定顺序
    - CI：validate-python job 加 Python 文件行数检查（900 行上限）
    - D2 架构图：blade-arch.d2 sessions 描述更新、orchestrator.d2 移除 ModePolicy 加 ModeSpec、sessions.d2 移除 entry_types 加 templates
    - CLAUDE.md：更新架构描述、关键约定（StrEnum、900 行限制、mode_change 格式）、当前优先级
  - **完成标准**: `uv run pytest` 全部通过；CI workflow 语法正确；`d2` 命令生成 SVG 成功
  - **关联决策**: D-01, D-02
