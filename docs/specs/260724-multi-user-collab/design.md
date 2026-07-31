# 技术设计文档

## 1. 架构概览

多用户协作在现有 agent_board（软件工厂）架构上做**增量扩展**，不引入新的编排层或状态机。核心思路：

- **成员是唯一的新持久化概念**：新增 `agent_board_project_member` 表，把项目从单 owner 扩展为成员集合。
- **子表零改动**：session/task 表不带 `user_id`，归属靠 `project_id` 间接推导；"项目内全部可见"天然复用这个结构。
- **权限收口到两个 helper**：`is_member`（读/写业务）与 `is_owner`（删项目/移成员），替换现有散落的 `WHERE user_id=?`。
- **任务指派加一个结构化字段** `assignee_user_id`，人任务不自动执行、由被指派人认领；智能体任务维持现有自动触发。
- **树状协作靠 `origin_session_id`** 现成字段，无需新增。
- **跨用户会话只读**是唯一触碰跨租户隔离防线的点，读放宽到成员、写严格保持 owner-only。

### 1.1 工作区模型（2026-07-24 用户拍板）

- **每个成员独立工作区**：不共享 runtime/沙盒。成员认领任务开 session 用他自己的 `default_project_runtime(user_id)`（自己的 home/沙盒）。**刻意不碰"每用户 home 隔离"安全边界**，避开最大平台改造。
- **代码合并靠 git**：成员各自 clone/push 合并结果。
- **共享目录 + 项目群公告**（后续子功能，agent-native）：聊天产生的、值得分享的文件除进 git `docs/` 外可入项目级共享目录；项目群公告是一块 agent-native 维护的项目级共享文本。二者实现为"项目级共享存储"（平台确定性保证：存储 + 项目隔离），通过 `blade` CLI 暴露给智能体读写，**不挂跨用户文件系统**。此子功能待单独设计后再实现。

```mermaid
graph TD
    P[agent_board_project<br/>创建者 user_id] -->|1:N| M[agent_board_project_member<br/>project_id,user_id,role]
    P -->|1:N| S[agent_board_session<br/>project_id,session_id]
    P -->|1:N| T[agent_board_task<br/>project_id,assignee_user_id,<br/>session_id,origin_session_id]
    T -.认领/自动触发.-> SESS[sessions 主表<br/>user_id=会话所有者]
    S -->|session_id| SESS
    T -.origin_session_id.-> SESS
```

## 2. 数据模型

### 2.1 新增成员表

`host/src/blade_agent/host/db_models.py`（在 `agent_board_project` 附近，约 L292 后）：

```python
class AgentBoardProjectMember(Base):
    __tablename__ = "agent_board_project_member"
    __table_args__ = (
        sa.UniqueConstraint("project_id", "user_id", name="idx_agent_board_member_uniq"),
        sa.Index("idx_agent_board_member_user", "user_id"),
    )
    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    project_id = sa.Column(sa.Integer,
                           sa.ForeignKey("agent_board_project.id", ondelete="CASCADE"),
                           nullable=False)
    user_id = sa.Column(sa.Text, nullable=False)         # FK users.id（跨库，逻辑外键）
    role = sa.Column(sa.Text, nullable=False, default="member")  # "owner" | "member"
    added_by = sa.Column(sa.Text, nullable=True)
    added_at = sa.Column(sa.DateTime, ...)
```

设计要点：
- **owner 也是一行**（`role="owner"`）。`project.user_id` 保留为创建者指针不动，避免大面积改动依赖它的代码。
- **成员判定** = `is_owner OR 存在 member 行`。为简化查询，创建项目时同时插入 owner 成员行，因此成员判定可统一为"存在 member 行"，`is_owner` 再单独看 `project.user_id`。
- 迁移：存量项目回填一行 `role="owner"` 成员（见 §7 迁移策略）。

### 2.2 任务表加字段

`agent_board_task`（`db_models.py` L377）新增：

```python
assignee_user_id = sa.Column(sa.Text, nullable=True)  # 指派给用户时的结构化标识
```

- `assignee_type` / `assignee_name` 保留：`assignee_type="user"` 时 `assignee_user_id` 存 user id、`assignee_name` 存 username 做展示；`assignee_type="agent"` 时 `assignee_user_id` 为 NULL。
- **`assignee_user_id` 是弱关联**：仅供通知与"我的待办"过滤，不做任何发起权限拦截。
- 领域模型 `AgentBoardTask`（`agent_board/models.py:91`）与 CLI 侧 `kanbanTask`（`cli/internal/cmd/kanban.go:14`）同步加字段。

### 2.3 新增任务绑定历史表

`task.session_id` 保留为"当前活跃会话"指针（现有自动执行回填逻辑不动）。改绑时不丢历史，另建一张历史表：

```python
class AgentBoardTaskBinding(Base):
    __tablename__ = "agent_board_task_binding"
    __table_args__ = (
        sa.Index("idx_agent_board_binding_task", "task_id", "bound_at"),
    )
    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    task_id = sa.Column(sa.Integer,
                        sa.ForeignKey("agent_board_task.id", ondelete="CASCADE"),
                        nullable=False)
    session_id = sa.Column(sa.Text, nullable=False)   # 绑定到该任务的会话
    bound_by = sa.Column(sa.Text, nullable=False)     # 发起绑定的成员 user_id
    bound_at = sa.Column(sa.DateTime, ...)
    unbound_at = sa.Column(sa.DateTime, nullable=True)  # NULL = 当前活跃；改绑时置时间
```

- 活跃绑定 = `unbound_at IS NULL`，与 `task.session_id` 保持一致（`task.session_id` 是冗余指针，便于现有代码直接读）。
- 改绑/接管：旧活跃行置 `unbound_at`（不删）、插入新行、更新 `task.session_id`、并向 `agent_board_task_event` 追一条改绑事件（带 actor）。
- 智能体自动执行路径（`_maybe_auto_run_task`）也写一条绑定行，历史统一。

### 2.4 store 层改动

`host/src/blade_agent/host/agent_board/store.py`：
- 新增 `add_member / remove_member / list_members / is_member / is_owner`。
- 新增 `bind_task_session(task_id, session_id, bound_by)`（原子完成：解绑旧活跃行 + 插新行 + 更新 `task.session_id` + 追改绑事件）、`list_task_bindings(task_id)`。
- `list_projects` → 从"我 owner 的"改成 JOIN member 表"我参与的"。
- `create()`（L473）事务内追加插入 owner 成员行。
- `create_task`/`update_task`（L866/L908）落 `assignee_user_id`。

## 3. 权限模型

### 3.1 两个判定 helper

替换现有 `store.get_for_user / update_for_user / set_favorite_for_user / delete_for_user` 及 `agent_board.py:_get_project_or_404` 的 owner-相等逻辑：

| 能力 | 判定 | 说明 |
|---|---|---|
| 查看项目/详情/会话列表/任务列表 | `is_member` | 需求 2 |
| 添加成员 | `is_member` | 需求 3.1，全员平权 |
| 建会话/建任务/指派任务/认领任务 | `is_member` | 需求 4/6 |
| 收藏项目 | `is_member`（个人偏好，各自记） | — |
| 删除项目 | `is_owner` | 需求 3.5 |
| 移除成员 | `is_owner`，且不能移除创建者 | 需求 3.2/3.4 |

改造点（探查已定位，均在 `store.py` + `agent_board.py`）：
- `store.get_for_user(project_id, user_id)`（L428，`WHERE id=? AND user_id=?`）→ `get_for_member`，改成 `JOIN member`。
- `_get_project_or_404`（`agent_board.py:285`）内部换用 member 判定。
- `delete_for_user`（L578）/ 新增 `remove_member` 保持 `is_owner` 校验。
- `list_projects`（route L647）改成成员维度。

### 3.2 收藏字段归属问题

`agent_board_project.is_favorite` 现在挂在项目行上（单 owner 时无歧义）。多用户下"收藏"是个人偏好，应下沉到成员行（`member.is_favorite`）或复用 `UserPreference`。**本期简化**：把 `is_favorite` 迁到 member 行，`set_favorite_for_user` 改写 member 行。

## 4. REST API 设计

前缀沿用 `/api/agent-board`（`server/src/blade_agent/server/routes/agent_board.py`）。

### 4.1 用户列表（新 route）

以 `routes/prod_users.py` 为骨架，新增 `GET /api/agent-board/assignable-users`：
- 鉴权：`Depends(get_current_user_id)`
- 实现：`UserDB.list_user_ids()` + 批量 `get_by_id()` 组装 `[{id, username, avatar_url}]`
- 预留 query `scope`（暂不实现过滤，仅占位），对应"先全部，预留过滤"
- 需在 `server/auth.py` 补一个批量 `get_users(ids)` 避免 N+1

### 4.2 成员管理（新 endpoints）

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/projects/{id}/members` | member | 列成员 |
| POST | `/projects/{id}/members` | member | body `{user_id}`，加成员 |
| DELETE | `/projects/{id}/members/{user_id}` | owner | 移成员，禁止移创建者 |

创建项目 `POST /projects`（L680）body 增加可选 `member_user_ids: list[str]`，事务内批量插入。

### 4.3 任务发起/接管（新 endpoint，弱关联）

`POST /projects/{id}/board-tasks/{task_id}/start`：
- 权限：**仅校验 `is_member`**，不校验是否被指派人（弱关联，需求 4.4）。`assignee_user_id` 只作提示，不拦截。
- 建**交互式**（非 headless）session：`engine.create_session(..., is_headless=False, workspace_path=..., solution_id/biz_role_id 按任务)`，owner = 当前用户
- `store.add_session(...)` 登记到 `agent_board_session`
- `store.bind_task_session(task_id, session_id, bound_by=current_user)`：原子解绑旧活跃行 + 插新绑定行 + 更新 `task.session_id` + 追改绑事件；同时 `status → RUNNING`
- 预填首条消息：复用 `_agent_board_messages.build_headless_message` 的上下文构造思路，产出交互式版本首条 message（任务标题/描述/来源）
- 返回 `{session_id}`，前端跳转到该会话

改绑/接管语义：若任务已有活跃绑定，本端点直接改绑（旧绑定保留历史）。前端在已有活跃会话时应二次确认"接管"。

绑定历史查询：`GET /projects/{id}/board-tasks/{task_id}/bindings` → `list_task_bindings`，返回历史会话列表（需求 4.6）。

与现有智能体自动执行的区别：发起走**交互式**、不注入 `submit_result`、不自动审批；`_maybe_auto_run_task`（L1819）路径不变，但也改为经 `bind_task_session` 写绑定行以统一历史。

### 4.4 跨用户会话只读放宽

关键防线在 `server/src/blade_agent/server/routes/sessions_helpers.py`：
- L339-340 `if session.user_id != user_id: raise 403` → 改为：`owner 或（经 agent_board_session 反查 project 且 is_member）`
- L346-348 owner-or-shared 判定、L392 文件访问、`_serialize` 的 `viewer_role`（L247）/`is_owner`（L208）同步放宽为 member 只读
- **写路径不放宽**：`chat:send`（socketio）保持 owner-only；非 owner 成员订阅 `session:subscribe` 只读收 `turn:patch`，发消息被拒

实现建议：抽一个 `can_read_session(session, user_id)` helper，内部先判 owner/shared，再判 `session → project → is_member`。写权限继续用 `session.user_id == user_id`。

```mermaid
sequenceDiagram
    participant U as 成员B(非owner)
    participant API as sessions_helpers
    participant AB as agent_board_session
    U->>API: GET /sessions/{sid}/history
    API->>API: session.user_id == B? 否
    API->>AB: sid 属于哪个 project?
    AB-->>API: project_id
    API->>API: is_member(project_id, B)? 是
    API-->>U: 200 只读历史
    U->>API: chat:send(sid)
    API->>API: session.user_id == B? 否 → 拒绝
```

## 5. 前端设计

### 5.1 创建时的成员选择器

- 新组件 `MemberPicker`：复用 `ship-attack/quote/QuoteChip.tsx` 的可删除 chip + `settings/SkillCombobox.tsx` 的搜索选择器 + `ui/popover.tsx`
- 挂载点：`AppDevPage.tsx:1622` 的 `<ChatInput>` 现成 `slotAboveTextarea` 插槽（`ChatInput.tsx:139/2083`），**不改 ChatInput 本体**
- 数据流：选中 user id 数组 → `handleComposerSend`（L1562）→ `ensureFactorySession`（L1527）→ `createAppDevProject`（L166）payload 增加 `member_user_ids`
- 数据源：新增 `apiFetch('/api/agent-board/assignable-users')`

### 5.2 项目内成员管理

- 项目页 `AgentBoardProjectPage.tsx` 顶部加成员头像组 + "加成员"入口，复用同一个 `MemberPicker` + 成员管理 endpoints
- 移除成员按钮仅对创建者显示

### 5.3 对话列表展示协作会话

- `FactoryWorkspaceSidebar.tsx:71` 的 `sessionIsVisible` 放开 `agent_board_task` 过滤（需求 7.1）
- 每条会话标注归属人（owner username/头像）与关联任务；`isWorkerTaskSession`/`isManagerConversationSession`（`AgentBoardProjectPage.tsx:203-208`）逻辑对齐
- 点击非本人会话 → 只读模式（隐藏输入框或禁用发送）

### 5.4 "我的待办"与看板认领

- 看板卡片：`assignee_user_id==我 && 无 session_id` 的卡片显示"开始"按钮 → 调 claim endpoint
- "我的待办"列表：项目内过滤同条件的任务，列表项也走 claim endpoint（两入口共用，需求 4.4）
- 认领成功 → 跳转新会话

## 6. CLI 设计（blade kanban）

`cli/internal/cmd/kanban.go`：
- `create`/`update` 的 `--human <name>` 语义从"存文本"改为"接 username → 后端解析 `assignee_user_id`"
- CLI 只传 username 文本（沙盒内智能体不知内部 user id），后端在 `create_board_task`（L2149）/`update_board_task`（L2244）解析 username→user_id 并校验项目成员（需求 4.3），非成员返回 400/403
- 树状：`origin_session_id` 继续从环境变量 `BLADE_SESSION_ID` 注入（kanban.go:164/238），无需改动

## 7. 迁移策略

- **建表**：`agent_board_project_member` 通过现有 store 启动时的建表/ALTER 迁移机制创建（参考 `store.py:254-266` 的列迁移模式）
- **回填 owner 成员**：迁移时对每个存量 `agent_board_project` 插入一行 `(project_id, project.user_id, role="owner")`
- **加列**：`agent_board_task.assignee_user_id`、`member.is_favorite` 用 ALTER 补列
- **兼容确认**：按 CLAUDE.md，本项目已发布但不默认要求向前兼容。存量单 owner 项目回填 owner 成员行后即天然纳入新模型，无需保留旧查询路径。**无历史数据丢弃风险**，故此迁移可直接做，不新增环境变量开关。

## 8. 安全考虑

- **跨租户隔离仍是平台不变量**：本设计只在"用户主动加入同一项目"的授权语义下放宽**读**，写严格 owner-only。放宽点集中在 `sessions_helpers.can_read_session` 单一 helper，便于审计。
- **socket 层**：`session:subscribe` 放宽为成员只读；daemon 捕获事件校验（`socketio_daemon._forward_capture_event`，commit aafceb304）不受影响，仍按 `daemon_id` 绑定校验。
- **任务发起/接管**：仅校验发起人是项目成员（弱关联，不校验被指派人）；改绑保留历史绑定行，可追溯。指派身份只是通知提示，不构成安全边界，符合 agent-native"约定优先于门禁"的原则。
- **username 解析**：users.username 全局唯一，解析无歧义；解析后必须校验目标为项目成员，防止把任务指派给项目外用户。
- **headless 自动审批**：智能体任务仍是 headless 自动审批，只对可信会话开放（现状），本设计不扩大其范围。

## 9. 测试策略

- **单元**：`is_member`/`is_owner` 判定、成员 CRUD、`list_projects` 成员维度、任务 `assignee_user_id` 落库与 username 解析。
- **权限**：非成员访问项目 404、非创建者删项目/移成员被拒、非被指派人认领被拒、非 owner 成员发消息被拒但可读历史。
- **流式/历史一致性**（CLAUDE.md 强约束）：成员只读打开他人会话时，REST 历史与 WebSocket 流式必须产生相同渲染。
- **端到端**：创建项目加协作者 → 指派任务给用户 → 该用户认领建会话 → 会话内派生子任务 → 看板树捕获 → 对话列表展示，全链路走 Factory V3 路径。
