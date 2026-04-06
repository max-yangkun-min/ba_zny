# Skill Editor 技术方案审查

## 1. 遗漏的 edge cases

1. [高] `docs/specs/260405-skill-editor/design.md:161-180,349-360` 未定义 `GetSessionHistory` 在有 branch/rewind 的会话里读取哪条分支。当前历史存储是 branch-aware（`host/src/blade_agent/host/sessions/history.py:76-153`），如果默认只读 active branch，会把被 rewind 掉但仍然重要的协作路径直接丢掉。

2. [高] `docs/specs/260405-skill-editor/design.md:172-180` 未处理 `ask_user_answer`、`planning_enter/exit`、`plan_status` 等对流程提取有意义的条目。当前这些事件已经进入统一历史投影（`host/src/blade_agent/host/projections/builder.py:323-421`），忽略后会丢失用户确认和规划决策。

3. [中] `docs/specs/260405-skill-editor/design.md:172-176,186` 未处理多模态/附件消息与超长 tool result。当前历史内容可能是 part list，`_extract_text()` 只抽取文本（`host/src/blade_agent/host/sessions/history.py:36-45`）；固定截断前 500 字既可能截断关键步骤，也可能保留敏感片段。

4. [中] `docs/specs/260405-skill-editor/design.md:229-233,271-275` 未定义 `POST /api/sessions` 自动初始化 `skill_data` 失败时的回滚策略。当前 `create_session()` 先落库再创建会话目录（`host/src/blade_agent/host/engine.py:187-202`），若初始化中途失败，会留下可见但不可用的脏会话。

5. [中] `docs/specs/260405-skill-editor/design.md:235-238` 未定义“开发中技能”列表是否要排除当前会话、空白会话、测试会话和历史遗留会话，最终列表很容易混入噪音项。

## 2. 架构设计问题

1. [高] `docs/specs/260405-skill-editor/design.md:79-120,245-247` 推荐的方案 B 无法触发首次 AI 回复。当前首轮对话只能由非空 `chat:send` 驱动（`server/src/blade_agent/server/socketio_handlers.py:80-90`），而设计又要求移除现有 mount 时发送 seed 的逻辑（`web/apps/web/src/pages/SkillCreatorPage.tsx:219-238`）。按该方案落地后，编辑页会直接静默。

2. [高] `docs/specs/260405-skill-editor/design.md:79-120,281-305` 方案 B 把 seed message 改成 system prompt，和需求里“以用户消息形式自动发送且对用户不可见”不一致（`docs/specs/260405-skill-editor/requirements.md:36-37,124-128`）。现有 `PromptBuilder` 已支持 `transient` 的 `user_message_injections`（`host/src/blade_agent/host/orchestrator/prompt.py:123-205`, `host/src/blade_agent/host/orchestrator/chat.py:186-190`），设计反而绕开了更契合的能力。

3. [高] `docs/specs/260405-skill-editor/design.md:13-18,185-209,297-315` 对“skill_editor 模式”与 `entry_type` 混用，边界不清。当前系统只有 `planning/executing` 两种 mode（`host/src/blade_agent/host/sessions/modes.py:35-56`, `core/src/blade_agent/core/runtime/types.py:39-45`），如果按 `if session_info.entry_type:` 实现（`docs/specs/260405-skill-editor/design.md:301-314`），未来任意非空 `entry_type` 都会误拿到 session 工具。

4. [高] `docs/specs/260405-skill-editor/design.md:190-209` 的 `SessionToolProvider` 示例接口与现有协议不兼容。`ToolProvider` 要求的是 `name` 属性（`core/src/blade_agent/core/protocols/tool_host.py:25-38`），不是 `namespace`；按文档示例实现会直接接不上 `ToolRegistry`（`host/src/blade_agent/host/tool_host/registry.py:56-67`）。

5. [中] `docs/specs/260405-skill-editor/design.md:148-176,358-360` 对 `GetSessionHistory` 返回结构自相矛盾。前文要求返回 `tool_call/tool_result`，安全章节又写“只返回 user/assistant 角色的消息内容”；如果不先统一 schema，实现和提示词会直接分叉。

6. [中] `docs/specs/260405-skill-editor/design.md:161-180` 计划新造一套“消息列表”历史模型，但仓库已经有统一的历史投影层（`host/src/blade_agent/host/projections/builder.py:311-459`），而且项目明确要求流式/历史一致性。重复建模很容易让前端看到的历史、REST 返回的历史、LLM 读到的历史三套结果不一致。

## 3. 潜在的兼容性风险

1. [高] `docs/specs/260405-skill-editor/design.md:213-247,335-347` 的路由迁移没有闭合到现有入口。顶层 `App` 先把所有 `/studio/:rest*` 交给 `StudioPage`（`web/apps/web/src/App.tsx:29-37`），而 `StudioPage` 目前只识别 `/studio/skills|tools|...`（`web/apps/web/src/pages/StudioPage.tsx:11-27`）。如果不明确新的路由归属，`/studio/skill-editor/:id` 很可能被 Studio 的兜底重定向吞掉。

2. [高] `docs/specs/260405-skill-editor/design.md:229-230,263-279` 与标题更新机制存在冲突。设计让前端在建会话时传默认 intent，而现有自动标题生成只在 `intent` 为空时才会运行（`host/src/blade_agent/host/engine.py:290-293,625-644`）；同时需求里反复要求调用 `UpdateSessionTitle`，但设计里没有对应工具和后端实现（`docs/specs/260405-skill-editor/requirements.md:55,75,97,119`）。

3. [高] `docs/specs/260405-skill-editor/design.md:235-238,277-279` 把“开发中技能”列表从 `skill_data` 实体检测改成 `entry_type_prefix` 过滤，会丢失现有开发链路和历史数据。当前已有基于技能市场创建开发会话的路径（`web/apps/web/src/components/studio/skills/SkillsLeftPanel.tsx:81-105`）以及 `with-skill-data` 文件系统检测接口（`server/src/blade_agent/server/routes/sessions.py:122-158`）；这些旧会话若没有 `entry_type`，迁移后会突然从列表消失。

4. [高] `docs/specs/260405-skill-editor/design.md:148-176,190-209` 的工具名与当前注册规则不兼容。若 provider 名叫 `session`，LLM 可见名称会是 `session:ListSessions` 而不是需求和提示词里的 `ListSessions`（`docs/specs/260405-skill-editor/requirements.md:87-89,136-140`, `core/src/blade_agent/core/runtime/types.py:13`, `host/src/blade_agent/host/orchestrator/prompt.py:233-238`, `host/src/blade_agent/host/tool_host/registry.py:220-223`）。不修正 provider 白名单或命名规则，模型会按文档调用一个不存在的工具名。

5. [中] `docs/specs/260405-skill-editor/design.md:323-340` 的改文件清单遗漏了前端 schema/查询层联动。`SessionInfo` schema 目前没有 `entry_type`（`web/packages/core/src/schemas/session.ts:8-15`），`listSessions/createSession` 也还不接受过滤和 `entry_type` 参数（`web/packages/core/src/api/sessions.ts:16-34`）。只改服务端会把类型、缓存 key 和前端 optimistic state 一起打穿。

6. [中] `docs/specs/260405-skill-editor/design.md:351-354` 的测试策略覆盖不到最容易回归的迁移点：首屏自动起聊、`/studio/skill-editor/:id` 路由命中、旧会话在新列表中的可见性、以及 `POST /api/sessions` 内聚初始化失败后的回滚。这些都属于上线后才会爆的兼容性问题。

## 4. 2026-04-06 代码审查补充

### 4.1 已修复问题

1. [高][Bug] `web/apps/web/src/pages/SkillCreatorPage.tsx`, `web/packages/core/src/stores/session-store.ts`, `web/apps/web/src/components/studio/skills/SkillsPage.tsx`, `web/apps/web/src/components/studio/skills/SkillsLeftPanel.tsx`
   旧会话重新打开时，页面在历史消息尚未回填前只根据 `messages.length === 0` 自动发送 `"开始"`，会给已有 skill editor 会话误追加一轮新对话。已改成仅对本次新建并标记为 fresh 的会话自动触发首轮回复，同时保留 fresh session 的历史回填保护，避免空历史响应覆盖掉刚发出的消息。

2. [高][Bug] `host/src/blade_agent/host/tool_host/builtin.py`, `host/src/blade_agent/host/sessions/history.py`
   `GetSessionHistory` 之前只读取 active branch。会话发生 rewind 后，被回退分支上的协作过程会直接从“历史提取技能”场景里丢失。已为 `JsonlHistoryStore` 增加 `all_entries()`，并让该工具返回全量历史链路。

3. [中][性能] `host/src/blade_agent/host/tool_host/builtin.py`
   `ListSessions` 之前先把全部会话拉到内存再按 `user_id` 过滤，用户量增大后会产生不必要的 SQLite 读取和 Python 层排序。已改为在 `SessionIndex` 层直接按 `user_id` 过滤。

4. [中][Bug/安全边界] `server/src/blade_agent/server/routes/sessions.py`, `host/src/blade_agent/host/engine.py`, `host/src/blade_agent/host/orchestrator/chat.py`, `host/src/blade_agent/host/orchestrator/prompt.py`
   `POST /api/sessions` 之前允许任意 `entry_type`，未知的 `skill_editor:*` 值会让 session 初始化、prompt 注入和工具白名单判断出现分叉。已将 API 收口到受支持的 `SkillEditorEntryType` 白名单，host 侧也同步改为按白名单启用 skill editor 初始化与会话工具。

### 4.2 安全检查结论

1. 本轮未发现新增注入、XSS 或跨用户会话读取漏洞。
2. `GetSessionHistory` 仍保留按 `user_id` 的所有权校验，跨用户读取会被拒绝。

### 4.3 验证结果

1. `uv run pytest tests/test_host_sessions.py tests/test_tool_providers.py tests/test_orchestrator_chat.py tests/test_orchestrator_prompt.py tests/test_server_e2e.py -k 'unknown_skill_editor_entry_type or full_history_across_rewinds or rejects_unknown_entry_type or skill_editor_guidance or session_index'`
   结果：`7 passed, 44 deselected`

2. `uv run pytest tests/test_tool_providers.py::test_builtin_tool_provider_lists_only_current_user_sessions tests/test_tool_providers.py::test_builtin_tool_provider_reads_filtered_session_history tests/test_orchestrator_chat.py::test_chat_orchestrator_runs_full_flow`
   结果：`3 passed`

3. `uv run ruff check host/src/blade_agent/host/engine.py host/src/blade_agent/host/orchestrator/chat.py host/src/blade_agent/host/orchestrator/prompt.py host/src/blade_agent/host/sessions/__init__.py host/src/blade_agent/host/sessions/entry_types.py host/src/blade_agent/host/sessions/history.py host/src/blade_agent/host/tool_host/builtin.py server/src/blade_agent/server/routes/sessions.py tests/test_host_sessions.py tests/test_tool_providers.py tests/test_server_e2e.py`
   结果：`All checks passed!`

4. `cd web && pnpm typecheck`
   结果：失败，报错来自现有前端环境/配置：`packages/collab-editor typecheck: error TS5070: Option '--resolveJsonModule' cannot be specified without 'node' module resolution strategy.`
