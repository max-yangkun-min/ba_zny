# 实施计划

- [x] 1. 后端：SessionInfo 扩展 entry_type 字段
  - `host/sessions/index.py`: SessionInfo 增加 `entry_type: str | None` 字段
  - `host/sessions/index.py`: SessionIndex SQLite 增加 `entry_type` 列（ALTER TABLE 迁移）
  - `host/sessions/manager.py`: `create_session()` 接受并传递 `entry_type` 参数
  - `host/engine.py`: `create_session()` 接受 `entry_type`，当 `entry_type.startswith("skill_editor:")` 时自动执行 skill_data 初始化
  - _需求：需求 1.3, 需求 2.2_

- [x] 2. 后端：PromptBuilder 新增 skill_editor_guidance 层
  - `host/orchestrator/prompt.py`: `_LAYER_CONFIG` 新增 `"skill_editor_guidance": (45, False, False)`
  - `host/orchestrator/prompt.py`: 新增四种入口的提示词常量 `_SKILL_EDITOR_PROMPTS`
  - `host/orchestrator/prompt.py`: 新增 `build_skill_editor_guidance(entry_type)` 方法
  - `host/orchestrator/chat.py`: `_build_prompt()` 中根据 `session_info.entry_type` 注入 guidance 层
  - _需求：需求 3_

- [x] 3. 后端：BuiltinToolProvider 新增 ListSessions / GetSessionHistory 工具
  - `host/tool_host/builtin.py`: 新增 ListSessions 工具（列出当前用户会话，支持 limit/offset，user_id 隔离校验）
  - `host/tool_host/builtin.py`: 新增 GetSessionHistory 工具（读取指定会话历史，返回 user/assistant/tool_call/tool_result/ask_user_answer，user_id 隔离校验，tool_result 超长截断）
  - `host/orchestrator/chat.py`: `_run_chat()` 中非 `skill_editor:` 会话排除这两个工具
  - _需求：需求 4_

- [x] 4. 后端：REST API 扩展
  - `server/routes/sessions.py`: `POST /api/sessions` 接受 `entry_type` 参数，传递给 engine.create_session()
  - `server/routes/sessions.py`: `GET /api/sessions` 支持 `entry_type_prefix` 查询参数过滤
  - `server/routes/sessions.py`: 初始化失败时回滚（删除已创建的 session 记录）
  - _需求：需求 1.3, 需求 6_

- [x] 5. 前端：路由迁移与 schema 更新
  - `web/apps/web/src/App.tsx`: 移除 `/skill_creator` 路由，在顶层新增 `/studio/skill-editor/:id` 路由
  - `web/packages/core/src/schemas/session.ts`: SessionInfo schema 增加 `entry_type` 字段
  - `web/packages/core/src/api/sessions.ts`: `createSession()` 接受 `entry_type` 参数，`listSessions()` 支持 `entry_type_prefix` 过滤
  - _需求：需求 6_

- [x] 6. 前端：技能编辑器落地页（SkillEditorLanding）
  - `web/apps/web/src/components/studio/skills/SkillsPage.tsx`: 重写为 SkillEditorLanding
  - 四张卡片 UI（2×2 网格，按原型图样式）
  - 卡片点击：调用 createSession(entry_type) → 导航到 /studio/skill-editor/:session_id
  - 下方「开发中技能」列表：调用 listSessions(entry_type_prefix) + 兼容旧 with-skill-data 会话
  - _需求：需求 1_

- [x] 7. 前端：技能编辑页（SkillEditorPage）重构
  - `web/apps/web/src/pages/SkillCreatorPage.tsx`: 重构为 SkillEditorPage
  - 移除 seed message 发送逻辑，改为 mount 时发送 "开始" 触发消息
  - 移除 useSkillCreatorStore.getSkillInfo() 相关逻辑
  - `web/apps/web/src/stores/skill-creator-store.ts`: 移除 pendingSkills，重命名为 skill-editor-store.ts
  - _需求：需求 2_

- [x] 8. 前端：主界面 Header 新增「编辑技能」入口
  - 找到 AppShell Header 组件，新增「编辑技能」按钮/链接
  - 点击导航到 `/studio/skills`
  - _需求：需求 5_

- [x] 9. 测试与验证
  - 单元测试：PromptBuilder skill_editor_guidance 层注入、ListSessions/GetSessionHistory 用户隔离
  - 集成测试：创建 session（带 entry_type）→ chat → 验证 system prompt 包含引导词
  - Lint + TypeScript 类型检查
  - _需求：全部_
