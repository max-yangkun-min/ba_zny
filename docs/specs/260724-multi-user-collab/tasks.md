# 实施计划

按"数据层 → 权限层 → API 层 → 触发链路 → 前端 → CLI → 测试"自底向上推进，每组任务可独立提交、单独验证。

## 阶段一：数据模型与迁移

- [ ] 1. 新增成员表、绑定历史表与任务字段
  - `db_models.py` 新增 `AgentBoardProjectMember`（project_id/user_id/role/added_by/added_at/is_favorite）
  - `db_models.py` 新增 `AgentBoardTaskBinding`（task_id/session_id/bound_by/bound_at/unbound_at）
  - `agent_board_task` 加 `assignee_user_id` 列
  - 领域模型 `agent_board/models.py` 的 `AgentBoardTask` 加 `assignee_user_id`
  - store 启动迁移：建表 + ALTER 补列（参考 `store.py:254-266` 模式）
  - 存量项目回填 `role="owner"` 成员行；`is_favorite` 从 project 行迁到 member 行
  - _需求：3, 4.1_

- [ ] 2. store 成员与绑定访问层
  - `store.py` 新增 `add_member / remove_member / list_members / is_member / is_owner / get_for_member`
  - `store.py` 新增 `bind_task_session（原子解绑旧活跃行+插新行+更新 task.session_id+追改绑事件）/ list_task_bindings`
  - `create()` 事务内插入 owner 成员行
  - `list_projects` 改成 JOIN member 的成员维度查询
  - `set_favorite_for_user` 改写 member 行
  - _需求：2.1, 3.1, 3.3, 4.5, 4.6_

## 阶段二：权限收口

- [ ] 3. 项目级权限改造
  - `agent_board.py:_get_project_or_404` 换用 `is_member`
  - `delete_project` 保持 `is_owner`；`list_projects` route 走成员维度
  - 会话列表/任务列表/项目详情路由统一走成员判定
  - _需求：2.2, 2.4, 3.5_

- [ ] 4. 跨用户会话只读放宽
  - `sessions_helpers.py` 抽 `can_read_session(session, user_id)`：owner/shared 或 `session→project→is_member`
  - 放宽 L339/346/392 读判定与 `_serialize` 的 viewer_role/is_owner
  - **写路径不动**：`chat:send` 保持 owner-only
  - socket `session:subscribe` 放宽为成员只读
  - _需求：2.3, 7.3_

## 阶段三：REST API

- [ ] 5. 用户列表接口
  - `server/auth.py` 加批量 `get_users(ids)`
  - 新增 `GET /api/agent-board/assignable-users`（骨架参考 `prod_users.py`），预留 `scope` 参数
  - 更新 OpenAPI 类型 `web/packages/agent-client/src/types/rest.ts`
  - _需求：8_

- [ ] 6. 成员管理接口
  - `GET/POST /projects/{id}/members`（member 权限）、`DELETE /projects/{id}/members/{user_id}`（owner，禁移创建者）
  - `POST /projects` body 增加 `member_user_ids`，事务内批量插入
  - _需求：1.4, 3.1, 3.2, 3.3, 3.4_

- [ ] 7. 任务发起/接管接口（弱关联）
  - `POST /projects/{id}/board-tasks/{task_id}/start`：仅校验 `is_member`（不校验被指派人）→ 建交互式 session → 登记 → `bind_task_session` 写绑定行 + 置 running
  - `GET /projects/{id}/board-tasks/{task_id}/bindings`：返回绑定历史
  - 交互式首条消息构造（复用 `_agent_board_messages` 上下文思路）
  - 已有活跃绑定时走改绑（旧绑定保留历史）
  - _需求：4.4, 4.5, 4.6, 6.4_

- [ ] 8. 任务指派解析
  - `create_board_task`/`update_board_task` 落 `assignee_user_id`
  - username→user_id 解析 + 项目成员校验（非成员拒绝）
  - user 任务保持 `todo` 不自动执行（现状已具备，补 assignee_user_id 分支）
  - _需求：4.1, 4.2, 4.3_

## 阶段四：前端

- [ ] 9. MemberPicker 组件
  - 复用 `QuoteChip` 可删除 chip + `SkillCombobox` 搜索选择器 + `ui/popover`
  - 数据源 `GET /assignable-users`
  - _需求：1.1, 1.2, 1.3, 1.5, 1.6_

- [ ] 10. 创建流接入成员
  - `AppDevPage.tsx:1622` 的 `<ChatInput slotAboveTextarea={<MemberPicker/>}>`
  - 选中 user id 穿过 `handleComposerSend→ensureFactorySession→createAppDevProject` 塞 `member_user_ids`
  - _需求：1.4_

- [ ] 11. 项目内成员管理 UI
  - `AgentBoardProjectPage.tsx` 顶部成员头像组 + 加成员入口；移除按钮仅创建者可见
  - _需求：3.1, 3.2_

- [ ] 12. 对话列表展示协作会话
  - 放开 `FactoryWorkspaceSidebar.tsx:71` 的 `sessionIsVisible` 对 `agent_board_task` 的过滤
  - 会话项标注归属人 + 关联任务；对齐 `isWorkerTaskSession`/`isManagerConversationSession`
  - 非本人会话只读打开（禁用发送）
  - _需求：7.1, 7.2, 7.3_

- [ ] 13. 看板发起/接管与"我的待办"
  - 看板卡片：无活跃会话显示"开始"、已有活跃会话显示"接管"（二次确认）→ start endpoint
  - "我的待办"列表按 `assignee_user_id==我` 过滤做提示，列表项标注任何成员均可发起
  - 卡片可展开查看绑定历史（bindings）
  - 发起/接管成功跳转会话
  - _需求：4.4, 4.5, 4.7_

## 阶段五：CLI

- [ ] 14. blade kanban 指派用户
  - `kanban.go` 的 `kanbanTask` 加 `AssigneeUserID`
  - `--human <name>` 语义改为传 username，后端解析
  - `origin_session_id` 注入不变
  - `cd cli && make build && make test`
  - _需求：4.3, 6.1_

## 阶段六：测试与验证

- [ ] 15. 后端测试
  - 权限：非成员 404、非创建者删项目/移成员被拒、非被指派人认领被拒、非 owner 成员可读不可写
  - 成员 CRUD、`list_projects` 成员维度、username 解析与成员校验
  - `uv run pytest` + `uv run ruff check`
  - _需求：2, 3, 4, 8_

- [ ] 16. 流式/历史一致性与端到端
  - 成员只读打开他人会话：REST 历史 == WebSocket 流式渲染
  - E2E（Factory V3）：加协作者 → 指派用户 → 认领建会话 → 派生子任务 → 看板树 → 对话列表
  - `cd web && pnpm lint && pnpm typecheck`
  - _需求：6.3, 7, 4_
