# 实施计划

- [x] 1. 工作区变更记录改由 runner 追加，消除死锁
  - `from-session` 停止直接 append 历史，改在响应体返回 `workspace_change` 数据
  - `platformRun` 的 `project` 分支构造 `AppendRecords`，移除直接 `CommitWorkspace`
  - `request_sync` 由无限等待改为有限超时
  - 补 Go 与 Python 回归测试，覆盖成功、写入被拒、超时、回滚
  - _需求：1_

- [x] 2. 非软件工厂会话先征得用户同意
  - `platform:project/create` 增加 `upgrade_solution` 参数并在 Go catalog 声明
  - `from-session` 对未同意返回可判定的 `solution_upgrade_required`
  - 更新 `project-management` Skill 走 `AskUserQuestion` 征询
  - 工具描述改为与实现一致
  - _需求：2、4_

- [x] 3. 同意后升级会话身份并进入项目壳
  - `from-session` 升级成功后调用 `replace_session_solution_snapshot` 绑定内置 `app-dev`
  - 失败回滚恢复原 Solution、技能快照与会话历史
  - 前端消费 `session:updated` 后按新身份进入工厂壳
  - 端到端验证流式与历史两条通道一致
  - _需求：3_

## 验证证据

| 约定/场景 | 实现位置 | 验证证据 | 结果 |
| --- | --- | --- | --- |
| 记录由 runner 追加、不再直接切 CWD | `ba/internal/runner/tools/platform.go` | `go test ./internal/runner/tools/...`（`TestPlatformOperationsKeepCLIRequestSemantics/project-create`） | 通过 |
| 未同意返回可判定结果 | `server/.../agent_board.py` `SOLUTION_UPGRADE_REQUIRED_CODE` | `tests/test_flexible_workspace.py::test_plain_conversation_needs_consent_before_creating_a_project` | 通过 |
| 同意后身份升级、同 ID 保留历史 | `_upgrade_session_to_app_dev` | `tests/test_flexible_workspace.py::test_plain_conversation_upgrades_after_consent` | 通过 |
| 端点不再写历史、返回 workspace_change | `create_project_from_session` | `tests/test_flexible_workspace.py::test_agent_created_project_copies_files_and_switches_same_session` | 通过 |
| 前端按新身份切路由 | `web/apps/web/src/components/layout/ChatRouteBridge.tsx` | `ChatRouteBridge.visits.test.tsx`（升级/仍为 general_chat 两例） | 通过 |
| 失败回滚保留 pending members | `agent_board.py` 回滚分支 | `tests/test_agent_board_members.py::test_create_project_from_session_keeps_pending_members_when_create_fails` | 通过 |
